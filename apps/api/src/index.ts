import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { Server as SocketServer } from 'socket.io';
import { LocalStorageDriver } from '@crm/core';
import { createDb } from '@crm/db';
import { createPublisher, QUEUES, REALTIME_CHANNEL, SOCKET_ROOMS, type RealtimeEnvelope } from '@crm/shared';
import { loadEnv, requireWhatsAppEnv, resolveFromRoot } from '@crm/shared/env';
import { WhatsAppClient } from '@crm/whatsapp';
import { buildApp } from './app';
import { createAuth, getSessionUser } from './auth';

const env = loadEnv();
const isProd = env.NODE_ENV === 'production';

const { db, sql } = createDb();
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const subscriber = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const incomingQueue = new Queue(QUEUES.incoming, { connection: redis });
const outgoingQueue = new Queue(QUEUES.outgoing, { connection: redis });
const auth = createAuth(db, env);

let whatsapp: WhatsAppClient | null = null;
try {
  const wa = requireWhatsAppEnv(env);
  whatsapp = new WhatsAppClient({
    graphApiVersion: wa.GRAPH_API_VERSION,
    accessToken: wa.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: wa.WHATSAPP_PHONE_NUMBER_ID,
    businessAccountId: wa.WHATSAPP_BUSINESS_ACCOUNT_ID,
  });
} catch {
  /* not configured yet: sending endpoints answer 503 / messages fail with a clear error */
}

const app = await buildApp(
  {
    db,
    env,
    auth,
    storage: new LocalStorageDriver(resolveFromRoot(env.STORAGE_LOCAL_PATH)),
    incomingQueue,
    outgoingQueue,
    publisher: createPublisher(redis),
    whatsapp,
    pingRedis: async () => (await redis.ping()) === 'PONG',
  },
  {
    logger: {
      level: isProd ? 'info' : 'debug',
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-hub-signature-256"]',
        'res.headers["set-cookie"]',
      ],
      ...(!isProd && {
        transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
      }),
    },
  },
);

// ---- Socket.IO (shares the Fastify HTTP server) ----
const publicHost = env.PUBLIC_WEBHOOK_URL ? new URL(env.PUBLIC_WEBHOOK_URL).host.toLowerCase() : null;
const io = new SocketServer(app.server, {
  cors: { origin: env.WEB_URL, credentials: true },
  // Socket.IO runs below Fastify's hooks: refuse it explicitly on the public tunnel too
  allowRequest: (req, callback) => {
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').toLowerCase();
    callback(null, !publicHost || host !== publicHost);
  },
});

io.use(async (socket, next) => {
  try {
    const user = await getSessionUser(auth, socket.handshake.headers);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    next();
  } catch (err) {
    next(err as Error);
  }
});

io.on('connection', (socket) => {
  const user = socket.data.user as { id: string };
  void socket.join([SOCKET_ROOMS.inbox, SOCKET_ROOMS.user(user.id)]);
});

// The worker publishes events to Redis; we fan them out to the right rooms.
await subscriber.subscribe(REALTIME_CHANNEL);
subscriber.on('message', (_channel, raw) => {
  try {
    const env_ = JSON.parse(raw) as RealtimeEnvelope;
    io.to(env_.rooms).emit(env_.event, env_.data);
  } catch (err) {
    app.log.error({ err }, 'bad realtime envelope');
  }
});

const shutdown = async () => {
  app.log.info('shutting down');
  io.close();
  await app.close();
  await incomingQueue.close();
  await outgoingQueue.close();
  subscriber.disconnect();
  redis.disconnect();
  await sql.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Railway and other PaaS assign the public port through PORT; API_PORT is the local default.
await app.listen({ port: Number(process.env.PORT ?? env.API_PORT), host: '0.0.0.0' });
