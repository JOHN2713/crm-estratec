import cors from '@fastify/cors';
import { sql as dsql } from 'drizzle-orm';
import Fastify, { type FastifyServerOptions } from 'fastify';
import type { Db } from '@crm/db';
import type { StorageDriver } from '@crm/core';
import type { Publisher } from '@crm/shared';
import type { Env } from '@crm/shared/env';
import type { WhatsAppClient } from '@crm/whatsapp';
import { toFetchHeaders, type Auth } from './auth';
import { apiRoutes } from './routes/api';
import { adminRoutes } from './routes/admin';
import { contactRoutes } from './routes/contacts';
import { crmRoutes } from './routes/crm';
import { messagingRoutes } from './routes/messaging';
import { integrationRoutes } from './routes/integrations';
import { salesRoutes } from './routes/sales';
import { webhookRoutes } from './routes/webhook';

/** Minimal queue surface the API needs (lets tests pass a fake). */
export interface EnqueueOnly {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<unknown>;
}

export interface AppDeps {
  db: Db;
  env: Env;
  auth: Auth;
  storage: StorageDriver;
  incomingQueue: EnqueueOnly;
  outgoingQueue: EnqueueOnly;
  publisher: Publisher;
  /** null while Meta credentials are not configured */
  whatsapp: WhatsAppClient | null;
  /** returns true if Redis answers */
  pingRedis: () => Promise<boolean>;
}

export async function buildApp(deps: AppDeps, opts: FastifyServerOptions = {}) {
  const app = Fastify({ trustProxy: true, ...opts });
  const { env, auth, db } = deps;

  // The public tunnel (ngrok) only exists so Meta can reach the webhook. Anything else that
  // arrives through it — login, REST API, Socket.IO — is refused, so the CRM is only usable
  // from the local network even while the tunnel is open.
  const publicHost = env.PUBLIC_WEBHOOK_URL ? new URL(env.PUBLIC_WEBHOOK_URL).host.toLowerCase() : null;
  if (publicHost) {
    app.addHook('onRequest', async (req, reply) => {
      const hosts = [req.headers.host, req.headers['x-forwarded-host']]
        .flatMap((h) => (Array.isArray(h) ? h : [h]))
        .filter(Boolean)
        .map((h) => String(h).toLowerCase());
      if (!hosts.includes(publicHost)) return;
      if (req.url === '/webhooks/whatsapp' || req.url.startsWith('/webhooks/whatsapp?')) return;
      req.log.warn({ url: req.url.split('?')[0] }, 'blocked non-webhook request on public tunnel');
      return reply.code(404).send('Not found');
    });
  }

  // @fastify/cors only allows GET/HEAD/POST by default: the web app also edits with PUT/PATCH/DELETE
  await app.register(cors, {
    origin: env.WEB_URL,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.get('/health', async (_req, reply) => {
    const checks = { db: false, redis: false };
    try {
      await db.execute(dsql`select 1`);
      checks.db = true;
    } catch (err) {
      app.log.warn({ err }, 'health: db unreachable');
    }
    checks.redis = await deps.pingRedis().catch(() => false);
    const ok = checks.db && checks.redis;
    return reply.code(ok ? 200 : 503).send({ ok, ...checks });
  });

  // Better Auth (login, logout, session) under /api/auth/*
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    handler: async (req, reply) => {
      const url = new URL(req.url, env.BETTER_AUTH_URL);
      const response = await auth.handler(
        new Request(url, {
          method: req.method,
          headers: toFetchHeaders(req.headers),
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        }),
      );
      reply.status(response.status);
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'set-cookie') reply.header(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.header('set-cookie', cookies);
      return reply.send(response.body ? await response.text() : null);
    },
  });

  await app.register(async (scope) => webhookRoutes(scope, deps));
  await app.register(async (scope) => apiRoutes(scope, deps));
  await app.register(async (scope) => messagingRoutes(scope, deps));
  await app.register(async (scope) => crmRoutes(scope, deps));
  await app.register(async (scope) => contactRoutes(scope, deps));
  await app.register(async (scope) => adminRoutes(scope, deps));
  await app.register(async (scope) => salesRoutes(scope, deps));
  await app.register(async (scope) => integrationRoutes(scope, deps));

  return app;
}
