import { and, asc, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { contacts, conversations, messages, notes, users } from '@crm/db';
import { getSessionUser, type SessionUser } from '../auth';
import type { AppDeps } from '../app';

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

const FILTERS = ['all', 'mine', 'unassigned', 'bot', 'closed'] as const;

/** Authenticated REST API for the web app. */
export async function apiRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, storage } = deps;

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    req.user = user;
  });

  const me = (req: FastifyRequest) => req.user!;

  app.get('/api/me', async (req) => me(req));

  app.get('/api/conversations', async (req) => {
    const { filter } = z.object({ filter: z.enum(FILTERS).default('all') }).parse(req.query);
    const user = me(req);
    const where = {
      all: ne(conversations.status, 'closed'),
      mine: and(ne(conversations.status, 'closed'), eq(conversations.assignedTo, user.id)),
      unassigned: and(eq(conversations.status, 'pending'), isNull(conversations.assignedTo)),
      bot: and(ne(conversations.status, 'closed'), eq(conversations.botActive, true)),
      closed: eq(conversations.status, 'closed'),
    }[filter];

    const lastMessage = db
      .select({
        conversationId: messages.conversationId,
        body: messages.body,
        type: messages.type,
        direction: messages.direction,
      })
      .from(messages)
      // explicit qualification: drizzle drops table names inside the lateral subquery,
      // which would make "id" resolve to messages.id
      .where(sql`"messages"."conversation_id" = "conversations"."id" and "messages"."type" <> 'reaction'`)
      .orderBy(desc(messages.createdAt))
      .limit(1)
      .as('last_message');

    const rows = await db
      .select({
        conversation: conversations,
        contact: {
          id: contacts.id,
          waId: contacts.waId,
          name: contacts.name,
          profileName: contacts.profileName,
          source: contacts.source,
        },
        // flat on purpose: drizzle nulls a nested left-joined object when its first field is null
        lastBody: lastMessage.body,
        lastType: lastMessage.type,
        lastDirection: lastMessage.direction,
        assigneeName: users.name,
      })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .leftJoin(users, eq(users.id, conversations.assignedTo))
      .leftJoinLateral(lastMessage, sql`true`)
      .where(where)
      .orderBy(sql`${conversations.lastMessageAt} desc nulls last`)
      .limit(200);

    return rows.map(({ lastBody, lastType, lastDirection, ...r }) => ({
      ...r,
      lastMessage: lastType ? { body: lastBody, type: lastType, direction: lastDirection } : null,
    }));
  });

  app.get('/api/conversations/:id/messages', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [conv] = await db
      .select({ conversation: conversations, contact: contacts, assigneeName: users.name })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .leftJoin(users, eq(users.id, conversations.assignedTo))
      .where(eq(conversations.id, id));
    if (!conv) return reply.code(404).send({ error: 'not found' });

    const rows = await db
      .select({
        id: messages.id,
        wamid: messages.wamid,
        direction: messages.direction,
        senderType: messages.senderType,
        type: messages.type,
        body: messages.body,
        payload: messages.payload,
        mediaMime: messages.mediaMime,
        hasMedia: sql<boolean>`${messages.mediaPath} is not null`,
        status: messages.status,
        errorCode: messages.errorCode,
        errorTitle: messages.errorTitle,
        replyToWamid: messages.replyToWamid,
        senderName: users.name,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.senderUserId))
      .where(eq(messages.conversationId, id))
      .orderBy(asc(messages.createdAt))
      .limit(500);

    const convNotes = await db
      .select({ id: notes.id, body: notes.body, createdAt: notes.createdAt, userName: users.name })
      .from(notes)
      .leftJoin(users, eq(users.id, notes.userId))
      .where(eq(notes.conversationId, id))
      .orderBy(asc(notes.createdAt));

    return { ...conv, messages: rows, notes: convNotes };
  });

  // Media is always served through the API with auth, never by direct path.
  app.get('/api/media/:messageId', async (req, reply) => {
    const { messageId } = z.object({ messageId: z.uuid() }).parse(req.params);
    const [m] = await db
      .select({ path: messages.mediaPath, mime: messages.mediaMime })
      .from(messages)
      .where(eq(messages.id, messageId));
    if (!m?.path) return reply.code(404).send({ error: 'media not available' });

    const file = await storage.get(m.path);
    if (!file) return reply.code(404).send({ error: 'media file missing' });

    return reply
      .header('Content-Type', m.mime ?? 'application/octet-stream')
      .header('Content-Length', file.size)
      .header('Cache-Control', 'private, max-age=3600')
      .send(file.stream);
  });
}
