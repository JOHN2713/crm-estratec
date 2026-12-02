import { readFileSync } from 'node:fs';
import { desc } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalStorageDriver } from '@crm/core';
import { createDb, webhookEvents } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { loadEnv } from '@crm/shared/env';
import { signWebhookBody } from '@crm/whatsapp';
import { buildApp } from './app';
import { createAuth } from './auth';

const env = loadEnv();
const { db, sql } = createDb();
const queue = { add: vi.fn(async () => ({})) };
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  app = await buildApp({
    db,
    env,
    auth: createAuth(db, env),
    storage: new LocalStorageDriver('./tmp-test-storage'),
    incomingQueue: queue,
    outgoingQueue: { add: vi.fn(async () => ({})) },
    publisher: { emit: vi.fn(async () => 0) },
    whatsapp: null,
    pingRedis: async () => true,
  });
});
afterAll(async () => {
  await app.close();
  await sql.end();
});
beforeEach(async () => {
  queue.add.mockClear();
  await resetDb(db);
});

const body = readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url));
const post = (headers: Record<string, string>, payload: Buffer | string = body) =>
  app.inject({
    method: 'POST',
    url: '/webhooks/whatsapp',
    headers: { 'content-type': 'application/json', ...headers },
    payload,
  });
const lastEvent = async () => (await db.select().from(webhookEvents).orderBy(desc(webhookEvents.createdAt)).limit(1))[0];

describe('GET /webhooks/whatsapp (verification)', () => {
  it('echoes the challenge as plain text when the token matches', async () => {
    const res = await app.inject({
      url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=1158201444',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.body).toBe('1158201444');
  });

  it('returns 403 for a wrong token or mode', async () => {
    const bad = await app.inject({ url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1' });
    const mode = await app.inject({ url: '/webhooks/whatsapp?hub.mode=other&hub.verify_token=test-verify-token&hub.challenge=1' });
    expect(bad.statusCode).toBe(403);
    expect(mode.statusCode).toBe(403);
  });
});

describe('POST /webhooks/whatsapp', () => {
  it('stores and enqueues a correctly signed event, answering 200', async () => {
    const res = await post({ 'x-hub-signature-256': signWebhookBody(body, 'test-app-secret') });
    expect(res.statusCode).toBe(200);
    const ev = await lastEvent();
    expect(ev).toMatchObject({ signatureValid: true, processedAt: null });
    expect(queue.add).toHaveBeenCalledWith('webhook', { eventId: ev!.id }, expect.objectContaining({ jobId: ev!.id }));
  });

  it('validates the signature over the raw bytes (whitespace matters)', async () => {
    const pretty = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 4));
    const res = await post({ 'x-hub-signature-256': signWebhookBody(pretty, 'test-app-secret') }, pretty);
    expect(res.statusCode).toBe(200);
  });

  it('rejects an invalid signature with 401, logs it, and does not enqueue', async () => {
    const res = await post({ 'x-hub-signature-256': signWebhookBody(body, 'wrong-secret') });
    expect(res.statusCode).toBe(401);
    expect(await lastEvent()).toMatchObject({ signatureValid: false });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects a missing signature with 401', async () => {
    const res = await post({});
    expect(res.statusCode).toBe(401);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('answers 500 (so Meta retries) when the queue is down', async () => {
    queue.add.mockRejectedValueOnce(new Error('redis down'));
    const res = await post({ 'x-hub-signature-256': signWebhookBody(body, 'test-app-secret') });
    expect(res.statusCode).toBe(500);
  });
});

describe('public tunnel guard', () => {
  const host = 'mi-tunel.ngrok-free.dev';
  it('only exposes the webhook on the public host', async () => {
    const guarded = await buildApp({
      db,
      env: { ...env, PUBLIC_WEBHOOK_URL: `https://${host}` },
      auth: createAuth(db, env),
      storage: new LocalStorageDriver('./tmp-test-storage'),
      incomingQueue: queue,
      outgoingQueue: { add: vi.fn(async () => ({})) },
      publisher: { emit: vi.fn(async () => 0) },
      whatsapp: null,
      pingRedis: async () => true,
    });
    const viaTunnel = (url: string, method: 'GET' | 'POST' = 'GET') =>
      guarded.inject({ method, url, headers: { host, 'content-type': 'application/json' }, payload: method === 'POST' ? '{}' : undefined });

    expect((await viaTunnel('/api/auth/sign-in/email', 'POST')).statusCode).toBe(404);
    expect((await viaTunnel('/api/conversations')).statusCode).toBe(404);
    expect((await viaTunnel('/health')).statusCode).toBe(404);
    const verify = await viaTunnel('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=9');
    expect(verify.statusCode).toBe(200);
    // same app, local host: everything still works
    const local = await guarded.inject({ url: '/health', headers: { host: 'localhost:3001' } });
    expect(local.statusCode).toBe(200);
    await guarded.close();
  });
});

describe('CORS', () => {
  it.each(['PUT', 'PATCH', 'DELETE'])('lets the web app send %s requests', async (method) => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/api/orders/x',
      headers: { origin: env.WEB_URL, 'access-control-request-method': method },
    });
    expect(res.headers['access-control-allow-methods']).toContain(method);
    expect(res.headers['access-control-allow-origin']).toBe(env.WEB_URL);
  });
});

describe('REST API auth', () => {
  it('requires a session', async () => {
    const res = await app.inject({ url: '/api/conversations' });
    expect(res.statusCode).toBe(401);
  });
});
