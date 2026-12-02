import type { FastifyInstance } from 'fastify';
import { webhookEvents } from '@crm/db';
import { verifyWebhookSignature } from '@crm/whatsapp';
import type { AppDeps } from '../app';

/**
 * WhatsApp Cloud API webhook.
 * Encapsulated plugin so the raw-body JSON parser only applies here.
 */
export async function webhookRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, env, incomingQueue } = deps;

  // Keep the exact bytes: the signature is computed over the raw body.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
      return reply.type('text/plain').code(200).send(q['hub.challenge'] ?? '');
    }
    req.log.warn('webhook verification failed');
    return reply.code(403).send('Forbidden');
  });

  app.post('/webhooks/whatsapp', async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const signature = req.headers['x-hub-signature-256'];
    const secret = env.META_APP_SECRET;

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      payload = undefined;
    }

    const valid =
      !!secret && verifyWebhookSignature(raw, typeof signature === 'string' ? signature : undefined, secret);

    if (!valid) {
      await db.insert(webhookEvents).values({
        payload: payload ?? { unparseable: true, bytes: raw.length },
        signatureValid: false,
        error: secret ? 'invalid signature' : 'META_APP_SECRET not configured',
      });
      req.log.warn('webhook rejected: invalid signature');
      return reply.code(401).send('Invalid signature');
    }

    if (payload === undefined) return reply.code(400).send('Invalid JSON');

    const [event] = await db
      .insert(webhookEvents)
      .values({ payload, signatureValid: true })
      .returning({ id: webhookEvents.id });

    try {
      await incomingQueue.add(
        'webhook',
        { eventId: event!.id },
        {
          jobId: event!.id,
          attempts: 5,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: 1000,
          removeOnFail: 5000,
        },
      );
    } catch (err) {
      // Not acknowledging makes Meta retry; message inserts are idempotent on wamid.
      req.log.error({ err, eventId: event!.id }, 'failed to enqueue webhook event');
      return reply.code(500).send('Queue unavailable');
    }

    return reply.code(200).send('EVENT_RECEIVED');
  });
}
