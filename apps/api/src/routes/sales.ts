import { asc, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AI_BOT_SETTINGS_KEY,
  AI_PROVIDERS,
  LlmHttpError,
  SUGGESTED_MODELS,
  aiProviderStatus,
  deleteAiProvider,
  listProviderModels,
  resolveAiProvider,
  saveAiProvider,
  APPROVAL_TEMPLATE,
  HANDOFF_TEMPLATE,
  campaignStats,
  createDropiHook,
  createDropiMcp,
  quoteOrderShipping,
  sendOrderToDropi,
  loadAiBotSettings,
  normalizePhone,
  reviewOrder,
  upsertTemplates,
  type ApprovalDeps,
} from '@crm/core';
import { activityLog, campaigns, products, settings } from '@crm/db';
import { OUTGOING_JOB_OPTIONS } from '@crm/shared';
import { buildTemplateCreateRequest, WhatsAppApiError } from '@crm/whatsapp';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';

const CampaignBody = z.object({
  name: z.string().trim().min(2).max(80),
  source: z.enum(['meta', 'tiktok', 'other']),
  matchType: z.enum(['ad_id', 'code', 'keyword']),
  matchValue: z.string().trim().min(2).max(120),
  productId: z.uuid().nullish(),
  angle: z.string().trim().max(1000).nullish(),
  isActive: z.boolean().default(true),
});

/** AI agent settings, ad campaigns and order approval from the CRM. */
export async function salesRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, env, whatsapp, outgoingQueue, publisher } = deps;

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    req.user = user;
  });

  const adminOnly = (role: string) => role === 'admin';

  const dropi = createDropiMcp(db, { secret: env.BETTER_AUTH_SECRET, apiBaseUrl: env.BETTER_AUTH_URL });
  const approvals: ApprovalDeps = {
    db,
    publisher,
    enqueueOutgoing: (messageId) => outgoingQueue.add('send', { messageId }, { ...OUTGOING_JOB_OPTIONS, jobId: messageId }),
    onApproved: createDropiHook(db, { dropi, countryCode: env.DEFAULT_COUNTRY_CODE }),
  };

  /** Retry sending a confirmed order to Dropi (e.g. after fixing the city or linking the product). */
  app.post('/api/orders/:id/send-dropi', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    if (!(await dropi.isConnected())) return reply.code(409).send({ error: 'not_connected', message: 'Dropi no está conectado (Ajustes → Dropi)' });
    const r = await sendOrderToDropi(db, dropi, id, { countryCode: env.DEFAULT_COUNTRY_CODE });
    if (!r.ok) return reply.code(422).send({ error: 'dropi_failed', message: r.message });
    return r;
  });

  // ---------------- AI bot settings ----------------

  const aiEnv = { geminiApiKey: env.GEMINI_API_KEY, geminiModel: env.GEMINI_MODEL, geminiFallbackModel: env.GEMINI_FALLBACK_MODEL };
  const ProviderId = z.enum(AI_PROVIDERS);
  /** Provider errors shown to the admin, without ever echoing the key. */
  const providerError = (err: unknown) => {
    if (err instanceof LlmHttpError && (err.status === 401 || err.status === 403)) return 'La API key no es válida o no tiene permisos.';
    if (err instanceof LlmHttpError && err.status === 400) return `El proveedor rechazó la clave: ${err.message}`;
    return `No se pudo contactar al proveedor: ${err instanceof Error ? err.message : 'error'}`;
  };

  /** Ajustes → Integraciones: which LLM the sales agent uses (key stored encrypted, never returned). */
  app.get('/api/admin/integrations/ai', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    return { status: await aiProviderStatus(db, env.BETTER_AUTH_SECRET, aiEnv), suggested: SUGGESTED_MODELS };
  });

  /** Checks a key (the typed one, or the saved one when omitted) and returns its models. */
  app.post('/api/admin/integrations/ai/test', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    const parsed = z.object({ provider: ProviderId, apiKey: z.string().trim().min(10).max(400).optional() }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: 'Elige un proveedor y pega la API key' });
    let apiKey = parsed.data.apiKey;
    if (!apiKey) {
      const cfg = await resolveAiProvider(db, env.BETTER_AUTH_SECRET, aiEnv);
      if (!cfg || cfg.provider !== parsed.data.provider) return reply.code(400).send({ error: 'missing_key', message: 'Pega la API key para probarla' });
      apiKey = cfg.apiKey;
    }
    try {
      const models = await listProviderModels(parsed.data.provider, apiKey);
      if (!models.length) return reply.code(422).send({ error: 'no_models', message: 'La clave funciona pero no tiene modelos de chat disponibles' });
      return { ok: true, models };
    } catch (err) {
      req.log.warn({ provider: parsed.data.provider, status: err instanceof LlmHttpError ? err.status : undefined }, 'ai provider key test failed');
      return reply.code(422).send({ error: 'invalid_key', message: providerError(err) });
    }
  });

  app.put('/api/admin/integrations/ai', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    const parsed = z
      .object({ provider: ProviderId, model: z.string().trim().min(2).max(120), apiKey: z.string().trim().min(10).max(400).optional() })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: 'Datos inválidos' });
    const { provider, model, apiKey } = parsed.data;
    // a new key is validated before it replaces the working one
    if (apiKey) {
      try {
        await listProviderModels(provider, apiKey);
      } catch (err) {
        return reply.code(422).send({ error: 'invalid_key', message: providerError(err) });
      }
    }
    try {
      const status = await saveAiProvider(db, env.BETTER_AUTH_SECRET, { provider, model, apiKey });
      await db.insert(activityLog).values({
        entityType: 'settings',
        entityId: req.user!.id,
        action: 'integrations.ai_updated',
        actorType: 'user',
        actorId: req.user!.id,
        data: { provider, model, keyChanged: !!apiKey },
      });
      return { status };
    } catch (err) {
      return reply.code(400).send({ error: 'missing_key', message: err instanceof Error ? err.message : 'No se pudo guardar' });
    }
  });

  /** Removes the panel config: falls back to GEMINI_API_KEY from the environment, if any. */
  app.delete('/api/admin/integrations/ai', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    await deleteAiProvider(db);
    return { status: await aiProviderStatus(db, env.BETTER_AUTH_SECRET, aiEnv) };
  });

  app.get('/api/admin/ai-bot', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    const provider = await aiProviderStatus(db, env.BETTER_AUTH_SECRET, aiEnv);
    return {
      settings: await loadAiBotSettings(db),
      configured: provider.source !== 'none',
      model: provider.model ?? '',
      provider: provider.provider,
      dropiConfigured: !!env.DROPI_INTEGRATION_KEY,
    };
  });

  app.put('/api/admin/ai-bot', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    const parsed = z
      .object({
        mode: z.enum(['off', 'test', 'on']),
        testNumbers: z.array(z.string()).max(50),
        businessInfo: z.string().max(6000),
      })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: 'Datos inválidos' });

    const numbers: string[] = [];
    for (const raw of parsed.data.testNumbers.map((n) => n.trim()).filter(Boolean)) {
      const n = normalizePhone(raw, env.DEFAULT_COUNTRY_CODE);
      if (!n) return reply.code(400).send({ error: 'invalid_phone', message: `Número inválido: ${raw}` });
      if (!numbers.includes(n)) numbers.push(n);
    }
    const value = { ...parsed.data, testNumbers: numbers };
    await db.insert(settings).values({ key: AI_BOT_SETTINGS_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return { settings: value };
  });

  /** Submits the "new order to approve" template to Meta (used when an agent's 24h window is closed). */
  app.post('/api/admin/ai-bot/approval-template', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    if (!whatsapp) return reply.code(503).send({ error: 'whatsapp_not_configured', message: 'WhatsApp no está configurado' });
    try {
      const created = await whatsapp.createTemplate(APPROVAL_TEMPLATE);
      await upsertTemplates(db, [
        {
          id: created.id,
          name: APPROVAL_TEMPLATE.name,
          language: APPROVAL_TEMPLATE.language,
          status: created.status ?? 'PENDING',
          category: created.category ?? APPROVAL_TEMPLATE.category,
          components: buildTemplateCreateRequest(APPROVAL_TEMPLATE).components as unknown[],
        },
      ]);
      return reply.code(201).send({ status: created.status });
    } catch (err) {
      if (err instanceof WhatsAppApiError) {
        return reply.code(502).send({ error: 'meta_error', message: `Meta respondió: ${err.title}` });
      }
      throw err;
    }
  });

  /** Submits the "new chat assigned" template to Meta (used when an agent's 24h window is closed). */
  app.post('/api/admin/ai-bot/handoff-template', async (req, reply) => {
    if (!adminOnly(req.user!.role)) return reply.code(403).send({ error: 'forbidden' });
    if (!whatsapp) return reply.code(503).send({ error: 'whatsapp_not_configured', message: 'WhatsApp no está configurado' });
    try {
      const created = await whatsapp.createTemplate(HANDOFF_TEMPLATE);
      await upsertTemplates(db, [
        {
          id: created.id,
          name: HANDOFF_TEMPLATE.name,
          language: HANDOFF_TEMPLATE.language,
          status: created.status ?? 'PENDING',
          category: created.category ?? HANDOFF_TEMPLATE.category,
          components: buildTemplateCreateRequest(HANDOFF_TEMPLATE).components as unknown[],
        },
      ]);
      return reply.code(201).send({ status: created.status });
    } catch (err) {
      if (err instanceof WhatsAppApiError) {
        return reply.code(502).send({ error: 'meta_error', message: `Meta respondió: ${err.title}` });
      }
      throw err;
    }
  });

  // ---------------- campaigns ----------------

  app.get('/api/campaigns', async () => {
    const [rows, stats] = await Promise.all([
      db
        .select({ campaign: campaigns, productName: products.name })
        .from(campaigns)
        .leftJoin(products, eq(products.id, campaigns.productId))
        .orderBy(desc(campaigns.isActive), asc(campaigns.name)),
      campaignStats(db),
    ]);
    return rows.map((r) => {
      const s = stats.find((x) => x.campaignId === r.campaign.id);
      return { ...r.campaign, productName: r.productName, contacts: s?.contacts ?? 0, orders: s?.orders ?? 0 };
    });
  });

  app.post('/api/campaigns', async (req, reply) => {
    const parsed = CampaignBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: parsed.error.issues[0]?.message });
    const [row] = await db.insert(campaigns).values(parsed.data).returning();
    return reply.code(201).send(row);
  });

  app.put('/api/campaigns/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const parsed = CampaignBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: parsed.error.issues[0]?.message });
    const [row] = await db.update(campaigns).set(parsed.data).where(eq(campaigns.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not found' });
    return row;
  });

  // ---------------- order approval from the CRM ----------------

  /** (Re)quote carriers for a pending order. */
  app.post('/api/orders/:id/quote', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    if (!(await dropi.isConnected())) return reply.code(409).send({ error: 'not_connected', message: 'Dropi no está conectado (Ajustes → Dropi)' });
    const r = await quoteOrderShipping(db, dropi, id);
    if (!r.ok) return reply.code(422).send({ error: 'quote_failed', message: r.message, quotes: r.quotes });
    return r;
  });

  app.post('/api/orders/:id/:decision', async (req, reply) => {
    const { id, decision } = z.object({ id: z.uuid(), decision: z.enum(['approve', 'reject']) }).parse(req.params);
    const { carrierId } = z.object({ carrierId: z.coerce.number().int().positive().nullish() }).parse(req.body ?? {});
    const outcome = await reviewOrder(approvals, { orderId: id, decision, userId: req.user!.id, carrierId });
    if (!outcome.ok) return reply.code(409).send({ error: 'not_pending', message: outcome.message });
    return { message: outcome.message, order: outcome.order };
  });
}
