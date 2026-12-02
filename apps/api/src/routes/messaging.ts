import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  getWhatsAppHealth,
  renderTemplateText,
  setWhatsAppHealth,
  syncTemplates,
  templateVariables,
  upsertTemplates,
  uploadKey,
  whatsappMediaTypeFor,
} from '@crm/core';
import { conversations, messageTemplates } from '@crm/db';
import { SOCKET_EVENTS } from '@crm/shared';
import {
  buildTemplateCreateRequest,
  LIMITS,
  validateTemplateInput,
  WhatsAppApiError,
  type OutgoingContent,
} from '@crm/whatsapp';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';
import { replyError, sendAgentMessage, templateContent } from '../sending';

export const TemplateValuesBody = z
  .object({
    header: z.record(z.string(), z.string()).optional(),
    body: z.record(z.string(), z.string()).optional(),
  })
  .default({});

const NewTemplateBody = z.object({
  name: z.string().trim().min(1).max(512),
  language: z.string().trim().min(2).max(10).optional(),
  category: z.enum(['MARKETING', 'UTILITY']),
  header: z.string().max(60).nullish(),
  body: z.string().min(1).max(1024),
  footer: z.string().max(60).nullish(),
  buttons: z.array(z.string().max(25)).max(3).optional(),
  examples: z.object({ header: z.array(z.string()).optional(), body: z.array(z.string()).default([]) }),
});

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
    values: TemplateValuesBody,
  }),
]);

const MAX_UPLOAD = 100 * 1024 * 1024;

/** Sending, uploads, read state, templates and Meta connection status. Requires a session. */
export async function messagingRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, storage, publisher, whatsapp } = deps;

  // Raw binary uploads (no multipart dependency): the body is the file itself.
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD }, (_req, body, done) => done(null, body));

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    req.user = user;
  });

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

    try {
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
        ({ content, displayBody } = await templateContent(deps, body.templateId, body.values));
      }

      const { message } = await sendAgentMessage(deps, {
        conversationId: id,
        userId: req.user!.id,
        content,
        displayBody,
        replyToWamid: 'replyToWamid' in body ? body.replyToWamid : null,
      });
      return reply.code(202).send({ message });
    } catch (err) {
      return replyError(reply, err);
    }
  });

  // Create a template and submit it to Meta for review (stays PENDING until approved).
  app.post('/api/templates', async (req, reply) => {
    if (!whatsapp) return reply.code(503).send({ error: 'whatsapp_not_configured', message: 'WhatsApp no está configurado' });
    const parsed = NewTemplateBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const input = { ...parsed.data, language: parsed.data.language ?? 'es' };

    const problems = validateTemplateInput(input);
    if (problems.length) return reply.code(422).send({ error: 'template_invalid', message: problems.join(' · '), problems });

    try {
      const created = await whatsapp.createTemplate(input);
      const request = buildTemplateCreateRequest(input);
      await upsertTemplates(db, [
        {
          id: created.id,
          name: input.name,
          language: input.language,
          status: created.status ?? 'PENDING',
          category: created.category ?? input.category,
          components: request.components as unknown[],
        },
      ]);
      return reply.code(201).send({ id: created.id, status: created.status });
    } catch (err) {
      if (err instanceof WhatsAppApiError) {
        if (err.isAuthError) await setWhatsAppHealth(db, { ok: false, code: err.code, title: err.title });
        return reply.code(502).send({ error: 'meta_error', code: err.code, message: `Meta rechazó la plantilla: ${err.title}` });
      }
      throw err;
    }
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
