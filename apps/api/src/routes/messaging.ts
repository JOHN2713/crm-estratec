import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  buildTemplateComponents,
  createOutboundMessage,
  getWhatsAppHealth,
  OutboundRejectedError,
  renderTemplateText,
  setWhatsAppHealth,
  syncTemplates,
  TemplateVariablesError,
  templateVariables,
  uploadKey,
  whatsappMediaTypeFor,
} from '@crm/core';
import { conversations, messageTemplates } from '@crm/db';
import { OUTGOING_JOB_OPTIONS, SOCKET_EVENTS } from '@crm/shared';
import { LIMITS, WhatsAppApiError, type OutgoingContent } from '@crm/whatsapp';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';

const SendBody = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    body: z.string().trim().min(1).max(LIMITS.textBody),
    replyToWamid: z.string().optional(),
  }),
  z.object({
    type: z.literal('media'),
    key: z.string().regex(/^outbound\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.[a-z0-9]+$/),
    mime: z.string().min(3),
    filename: z.string().max(240).optional(),
    caption: z.string().max(LIMITS.caption).optional(),
    replyToWamid: z.string().optional(),
  }),
  z.object({
    type: z.literal('template'),
    templateId: z.uuid(),
    values: z
      .object({
        header: z.record(z.string(), z.string()).optional(),
        body: z.record(z.string(), z.string()).optional(),
      })
      .default({}),
  }),
]);

const MAX_UPLOAD = 100 * 1024 * 1024;

/** Sending, uploads, read state, templates and Meta connection status. Requires a session. */
export async function messagingRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, storage, outgoingQueue, publisher, whatsapp } = deps;

  // Raw binary uploads (no multipart dependency): the body is the file itself.
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD }, (_req, body, done) => done(null, body));

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    req.user = user;
  });

  const rejected = (reply: FastifyReply, err: unknown) => {
    if (err instanceof OutboundRejectedError) {
      const code = err.reason === 'not_found' ? 404 : 409;
      return reply.code(code).send({ error: err.reason, message: err.message });
    }
    if (err instanceof TemplateVariablesError) {
      return reply.code(422).send({ error: 'template_variables', message: err.message, missing: err.missing });
    }
    throw err;
  };

  app.post('/api/uploads', { bodyLimit: MAX_UPLOAD }, async (req, reply) => {
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) return reply.code(400).send({ error: 'empty upload' });
    const mime = String(req.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!.trim();
    const { type, maxBytes } = whatsappMediaTypeFor(mime);
    if (data.length > maxBytes) {
      return reply.code(413).send({
        error: 'too_large',
        message: `El archivo supera el máximo de WhatsApp para ${type} (${Math.round(maxBytes / 1024 / 1024)} MB)`,
      });
    }
    const { filename } = z.object({ filename: z.string().max(240).optional() }).parse(req.query);
    const key = uploadKey(mime);
    await storage.put(key, data, mime);
    return { key, mime, mediaType: type, size: data.length, filename: filename ?? null };
  });

  app.post('/api/conversations/:id/messages', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const parsed = SendBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const body = parsed.data;
    const user = req.user!;

    let content: OutgoingContent;
    let displayBody: string | null | undefined;

    if (body.type === 'text') {
      content = { kind: 'text', body: body.body };
    } else if (body.type === 'media') {
      const { type } = whatsappMediaTypeFor(body.mime);
      content = {
        kind: 'media',
        mediaType: type,
        storageKey: body.key,
        mime: body.mime,
        caption: body.caption || undefined,
        filename: body.filename,
      };
    } else {
      const [tpl] = await db.select().from(messageTemplates).where(eq(messageTemplates.id, body.templateId));
      if (!tpl) return reply.code(404).send({ error: 'template_not_found' });
      if (tpl.status !== 'APPROVED') {
        return reply.code(409).send({ error: 'template_not_approved', message: 'La plantilla no está aprobada por Meta' });
      }
      try {
        content = {
          kind: 'template',
          name: tpl.name,
          language: tpl.language,
          components: buildTemplateComponents(tpl.components, body.values),
        };
      } catch (err) {
        return rejected(reply, err);
      }
      displayBody = renderTemplateText(tpl.components, body.values);
    }

    let created;
    try {
      created = await createOutboundMessage(db, {
        conversationId: id,
        content,
        displayBody,
        sender: { type: 'agent', userId: user.id },
        replyToWamid: 'replyToWamid' in body ? body.replyToWamid : null,
      });
    } catch (err) {
      return rejected(reply, err);
    }
    const { message, conversation, contact } = created;

    await outgoingQueue.add('send', { messageId: message.id }, { ...OUTGOING_JOB_OPTIONS, jobId: message.id });

    await publisher.emit(SOCKET_EVENTS.messageNew, { message, conversationId: conversation.id }, { userId: conversation.assignedTo });
    await publisher.emit(
      SOCKET_EVENTS.conversationUpdated,
      { conversation, contact: { id: contact.id, waId: contact.waId, name: contact.name, profileName: contact.profileName } },
      { userId: conversation.assignedTo },
    );
    return reply.code(202).send({ message });
  });

  app.post('/api/conversations/:id/read', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [conversation] = await db
      .update(conversations)
      .set({ unreadCount: 0 })
      .where(eq(conversations.id, id))
      .returning();
    if (!conversation) return reply.code(404).send({ error: 'not found' });
    await publisher.emit(SOCKET_EVENTS.conversationUpdated, { conversation });
    return { ok: true };
  });

  // ---- templates ----

  app.get('/api/templates', async (req) => {
    const { status } = z.object({ status: z.enum(['APPROVED', 'all']).default('all') }).parse(req.query);
    const rows = await db
      .select()
      .from(messageTemplates)
      .where(status === 'APPROVED' ? and(eq(messageTemplates.status, 'APPROVED')) : undefined)
      .orderBy(asc(messageTemplates.name), asc(messageTemplates.language));
    return rows.map((t) => ({ ...t, variables: templateVariables(t.components), preview: renderTemplateText(t.components) }));
  });

  app.post('/api/templates/sync', async (_req, reply) => {
    if (!whatsapp) return reply.code(503).send({ error: 'whatsapp_not_configured' });
    try {
      return await syncTemplates(db, whatsapp);
    } catch (err) {
      if (err instanceof WhatsAppApiError) {
        if (err.isAuthError) await setWhatsAppHealth(db, { ok: false, code: err.code, title: err.title });
        return reply.code(502).send({ error: 'meta_error', code: err.code, message: err.title });
      }
      throw err;
    }
  });

  // ---- Meta connection status (admins) ----

  app.get('/api/system/whatsapp', async (req, reply) => {
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'forbidden' });
    if (!whatsapp) return { configured: false, health: null, phone: null };
    try {
      const phone = await whatsapp.getPhoneNumber();
      const health = await setWhatsAppHealth(db, { ok: true, code: null, title: null });
      return { configured: true, health, phone };
    } catch (err) {
      if (err instanceof WhatsAppApiError) {
        const health = await setWhatsAppHealth(db, { ok: false, code: err.code, title: err.title });
        return { configured: true, health, phone: null };
      }
      throw err;
    }
  });

  /** Lightweight: last known health without calling Meta (polled by the inbox banner). */
  app.get('/api/system/whatsapp/health', async () => ({ health: await getWhatsAppHealth(db) }));
}
