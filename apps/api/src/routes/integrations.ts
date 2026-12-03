import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createDropiMcp, dropiConnectedAt, uploadKey } from '@crm/core';
import { activityLog, products } from '@crm/db';
import { DropiNotConnectedError } from '@crm/dropi';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';

/** Dropi (official MCP server) connection, admin only. */
export async function integrationRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, env } = deps;
  const dropi = createDropiMcp(db, { secret: env.BETTER_AUTH_SECRET, apiBaseUrl: env.BETTER_AUTH_URL });
  const settingsUrl = (params: Record<string, string>) => `${env.WEB_URL}/settings?${new URLSearchParams({ tab: 'dropi', ...params })}`;

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    if (user.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Solo administradores' });
    req.user = user;
  });

  app.get('/api/integrations/dropi/status', async () => ({
    connectedAt: await dropiConnectedAt(db, env.BETTER_AUTH_SECRET),
  }));

  /** Starts the Dropi login: the browser must open the returned URL. */
  app.post('/api/integrations/dropi/connect', async (req, reply) => {
    try {
      const authorizeUrl = await dropi.startAuthorization();
      return authorizeUrl ? { authorizeUrl } : { connected: true };
    } catch (err) {
      req.log.error({ err }, 'dropi authorization start failed');
      return reply.code(502).send({ error: 'dropi_error', message: `No se pudo iniciar la conexión con Dropi: ${(err as Error).message}` });
    }
  });

  /** Dropi sends the browser back here after login. */
  app.get('/api/integrations/dropi/callback', async (req, reply) => {
    const q = z
      .object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional(), error_description: z.string().optional() })
      .parse(req.query);
    if (q.error || !q.code) {
      return reply.redirect(settingsUrl({ dropi_error: q.error_description ?? q.error ?? 'Dropi no envió el código de autorización' }));
    }
    try {
      await dropi.finishAuthorization(q.code, q.state ?? null);
      await db.insert(activityLog).values({
        entityType: 'settings',
        entityId: req.user!.id,
        action: 'dropi.connected',
        actorType: 'user',
        actorId: req.user!.id,
      });
      return reply.redirect(settingsUrl({ dropi: 'connected' }));
    } catch (err) {
      req.log.error({ err }, 'dropi authorization callback failed');
      return reply.redirect(settingsUrl({ dropi_error: (err as Error).message }));
    }
  });

  /** Tools Dropi exposes for this account (read-only discovery). */
  app.get('/api/integrations/dropi/tools', async (req, reply) => {
    try {
      return { tools: await dropi.listTools() };
    } catch (err) {
      if (err instanceof DropiNotConnectedError) return reply.code(409).send({ error: 'not_connected', message: err.message });
      req.log.error({ err }, 'dropi list tools failed');
      return reply.code(502).send({ error: 'dropi_error', message: `Dropi no respondió: ${(err as Error).message}` });
    }
  });

  // ---------------- catalog import ----------------

  /** Search Dropi's catalog (read-only). */
  app.get('/api/integrations/dropi/products', async (req, reply) => {
    const q = z.object({ search: z.string().trim().max(80).default(''), start: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    try {
      const res = (await dropi.callTool('list_products', {
        ...(q.search && { search: q.search }),
        start_data: q.start,
        page_size: 20,
        get_stock: true,
      })) as { items?: Record<string, unknown>[]; currency?: string };
      const items = (res.items ?? []).map((p) => ({
        id: Number(p.id),
        name: String(p.name ?? ''),
        salePrice: Number(p.sale_price ?? 0),
        suggestedPrice: Number(p.suggested_price ?? 0),
        stock: p.stock == null ? null : Number(p.stock),
        imageUrl: (p.gallery as { urlS3?: string }[] | undefined)?.[0]?.urlS3 ?? null,
        variations: (p.variations as Record<string, unknown>[] | undefined) ?? [],
      }));
      return { items, currency: res.currency ?? 'USD', nextStart: q.start + 20 };
    } catch (err) {
      if (err instanceof DropiNotConnectedError) return reply.code(409).send({ error: 'not_connected', message: err.message });
      return reply.code(502).send({ error: 'dropi_error', message: `Dropi no respondió: ${(err as Error).message}` });
    }
  });

  /** Creates a CRM product linked to a Dropi product, downloading its photo (JPG/PNG only, for WhatsApp). */
  app.post('/api/integrations/dropi/import', async (req, reply) => {
    const body = z
      .object({
        dropiProductId: z.number().int().positive(),
        dropiVariationId: z.number().int().positive().nullish(),
        name: z.string().trim().min(2).max(120),
        price: z.number().positive().max(100_000),
        description: z.string().trim().max(1000).nullish(),
        imageUrl: z.url().nullish(),
      })
      .parse(req.body);

    let imageKey: string | null = null;
    let imageMime: string | null = null;
    let imageNote: string | null = null;
    if (body.imageUrl) {
      const url = new URL(body.imageUrl);
      // only Dropi's CDN: never fetch arbitrary URLs from the server
      if (url.protocol !== 'https:' || !url.hostname.endsWith('.cloudfront.net')) {
        imageNote = 'La foto no viene del CDN de Dropi: súbela a mano.';
      } else {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
        const mime = res?.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
        if (res?.ok && (mime === 'image/jpeg' || mime === 'image/png')) {
          const data = Buffer.from(await res.arrayBuffer());
          if (data.length <= 5 * 1024 * 1024) {
            imageKey = uploadKey(mime);
            imageMime = mime;
            await deps.storage.put(imageKey, data, mime);
          } else imageNote = 'La foto de Dropi pesa más de 5 MB: súbela a mano.';
        } else {
          imageNote = 'La foto de Dropi no es JPG/PNG (WhatsApp no la acepta): súbela a mano.';
        }
      }
    }

    const [product] = await db
      .insert(products)
      .values({
        name: body.name,
        price: body.price,
        description: body.description ?? null,
        dropiProductId: body.dropiProductId,
        dropiVariationId: body.dropiVariationId ?? null,
        imageKey,
        imageMime,
        isActive: true,
      })
      .returning();
    return reply.code(201).send({ product, imageNote });
  });

  app.post('/api/integrations/dropi/disconnect', async (req) => {
    await dropi.disconnect();
    await db.insert(activityLog).values({
      entityType: 'settings',
      entityId: req.user!.id,
      action: 'dropi.disconnected',
      actorType: 'user',
      actorId: req.user!.id,
    });
    return { ok: true };
  });
}
