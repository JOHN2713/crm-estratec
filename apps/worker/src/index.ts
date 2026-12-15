import { Queue, Worker } from 'bullmq';
import { lt } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import {
  ConfigurableAiEngine,
  resolveAiProvider,
  buyerInsight,
  createDropiHook,
  createDropiMcp,
  quoteOrderShipping,
  syncDropiStatuses,
  LocalStorageDriver,
  notifyApprovers,
  RuleBasedBot,
  setWhatsAppHealth,
  syncTemplates,
  type ApprovalDeps,
} from '@crm/core';
import { createDb, webhookEvents } from '@crm/db';
import { createPublisher, OUTGOING_JOB_OPTIONS, QUEUES, WEBHOOK_EVENTS_RETENTION_DAYS } from '@crm/shared';
import { loadEnv, requireWhatsAppEnv, resolveFromRoot } from '@crm/shared/env';
import { WhatsAppApiError, WhatsAppClient } from '@crm/whatsapp';
import { createIncomingProcessor } from './processors/incoming';
import { createMediaProcessor } from './processors/media';
import { createOutgoingProcessor, outgoingBackoff } from './processors/outgoing';

const env = loadEnv();
const isProd = env.NODE_ENV === 'production';

const log = pino({
  name: 'worker',
  level: isProd ? 'info' : 'debug',
  ...(!isProd && {
    transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
  }),
});

const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const pubConnection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const { db, sql } = createDb();
const publisher = createPublisher(pubConnection);
const storage = new LocalStorageDriver(resolveFromRoot(env.STORAGE_LOCAL_PATH));

let whatsapp: WhatsAppClient | null = null;
try {
  const wa = requireWhatsAppEnv(env);
  whatsapp = new WhatsAppClient({
    graphApiVersion: wa.GRAPH_API_VERSION,
    accessToken: wa.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: wa.WHATSAPP_PHONE_NUMBER_ID,
    businessAccountId: wa.WHATSAPP_BUSINESS_ACCOUNT_ID,
  });
} catch (err) {
  log.warn((err as Error).message + ' — sending, media download and read receipts are disabled');
}

const mediaQueue = new Queue(QUEUES.media, { connection });
const outgoingQueue = new Queue(QUEUES.outgoing, { connection });
const maintenanceQueue = new Queue(QUEUES.maintenance, { connection });
const templatesQueue = new Queue(QUEUES.templates, { connection });

const enqueueOutgoing = (messageId: string) =>
  outgoingQueue.add('send', { messageId }, { ...OUTGOING_JOB_OPTIONS, jobId: messageId });

// Dropi (official MCP). Connected from Ajustes → Dropi; the session is shared with the API through the DB.
const dropi = createDropiMcp(db, { secret: env.BETTER_AUTH_SECRET, apiBaseUrl: env.BETTER_AUTH_URL });

const approvals: ApprovalDeps = {
  db,
  publisher,
  enqueueOutgoing,
  onApproved: createDropiHook(db, { dropi, countryCode: env.DEFAULT_COUNTRY_CODE }),
  buyerInsight: async (waId) => ((await dropi.isConnected()) ? buyerInsight(dropi, waId, env.DEFAULT_COUNTRY_CODE) : null),
  quoteShipping: async (orderId) => ((await dropi.isConnected()) ? quoteOrderShipping(db, dropi, orderId) : null),
};

// The AI agent only answers who the "ai_bot" setting allows (test numbers / everyone).
// Provider, model and key come from Ajustes → Integraciones (encrypted in the DB), read at message
// time; GEMINI_API_KEY in the environment is the fallback while nothing is saved there.
const aiEngine = new ConfigurableAiEngine(() =>
  resolveAiProvider(db, env.BETTER_AUTH_SECRET, {
    geminiApiKey: env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL,
    geminiFallbackModel: env.GEMINI_FALLBACK_MODEL,
  }),
);
log.info({ ai: (await aiEngine.describe()) ?? 'disabled (configure it in Ajustes → Integraciones)' }, 'bot engines');

const workers = [
  new Worker(
    QUEUES.incoming,
    createIncomingProcessor({
      db,
      log,
      publisher,
      mediaQueue,
      whatsapp,
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID ?? null,
      bot: whatsapp
        ? {
            db,
            engines: { rules: new RuleBasedBot(), ai: aiEngine },
            publisher,
            enqueueOutgoing,
            onOrderCreated: async (orderId) => {
              const r = await notifyApprovers(approvals, orderId);
              log.info({ orderId, ...r }, 'order approval requested');
            },
            onAiError: (err) => log.warn({ err: err instanceof Error ? err.message : err }, 'AI bot failed, rule-based fallback used'),
            onNotifyError: (err) => log.warn({ err: err instanceof Error ? err.message : err }, 'agent WhatsApp alert failed'),
            webUrl: env.WEB_URL,
          }
        : null,
      approvals: whatsapp ? approvals : null,
    }),
    // concurrency 1 keeps per-contact ordering simple at this scale
    { connection, concurrency: 1 },
  ),
  new Worker(QUEUES.outgoing, createOutgoingProcessor({ db, log, publisher, storage, whatsapp }), {
    connection,
    // 1 keeps messages to the same customer in order
    concurrency: 1,
    settings: { backoffStrategy: outgoingBackoff },
  }),
  new Worker(QUEUES.media, createMediaProcessor({ db, log, publisher, storage, whatsapp }), {
    connection,
    concurrency: 4,
  }),
  new Worker(
    QUEUES.templates,
    async () => {
      if (!whatsapp) return { skipped: 'whatsapp not configured' };
      try {
        const r = await syncTemplates(db, whatsapp);
        log.info(r, 'templates synced');
        return r;
      } catch (err) {
        if (err instanceof WhatsAppApiError && err.isAuthError) {
          log.fatal({ code: err.code }, 'WhatsApp token invalid or expired');
          await setWhatsAppHealth(db, { ok: false, code: err.code, title: err.title });
        }
        throw err;
      }
    },
    { connection },
  ),
  new Worker(
    QUEUES.maintenance,
    async (job) => {
      if (job.name === 'purge-webhook-events') {
        const cutoff = new Date(Date.now() - WEBHOOK_EVENTS_RETENTION_DAYS * 86_400_000);
        const deleted = await db
          .delete(webhookEvents)
          .where(lt(webhookEvents.createdAt, cutoff))
          .returning({ id: webhookEvents.id });
        log.info({ deleted: deleted.length }, 'purged old webhook events');
      }
      if (job.name === 'dropi-sync' && (await dropi.isConnected())) {
        const r = await syncDropiStatuses(db, dropi);
        if (r.changed) log.info(r, 'dropi order statuses synced');
      }
    },
    { connection },
  ),
];

// shipping progress from Dropi moves orders and the funnel (Enviado / Entregado / Rechazado)
await maintenanceQueue.upsertJobScheduler('dropi-sync-30m', { every: 30 * 60_000 }, { name: 'dropi-sync' });

await maintenanceQueue.upsertJobScheduler(
  'purge-webhook-events-daily',
  { pattern: '0 4 * * *', tz: env.BUSINESS_TIMEZONE },
  { name: 'purge-webhook-events' },
);
// every 30 min, and once right away on boot
await templatesQueue.upsertJobScheduler('sync-templates-30m', { every: 30 * 60_000 }, { name: 'sync' });
await templatesQueue.add('sync', {}, { removeOnComplete: 100, removeOnFail: 100 });

for (const w of workers) {
  w.on('failed', (job, err) =>
    log.error({ queue: w.name, jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, 'job failed'),
  );
}

log.info({ queues: workers.map((w) => w.name), whatsapp: !!whatsapp }, 'worker ready');

const shutdown = async () => {
  log.info('shutting down');
  await Promise.all(workers.map((w) => w.close()));
  await Promise.all([mediaQueue.close(), outgoingQueue.close(), maintenanceQueue.close(), templatesQueue.close()]);
  connection.disconnect();
  pubConnection.disconnect();
  await sql.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
