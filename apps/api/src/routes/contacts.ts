import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { openConversationForAgent, setContactStage } from '@crm/core';
import {
  activityLog,
  contacts,
  contactTags,
  conversations,
  notes,
  orders,
  pipelineStages,
  quickReplies,
  tags,
  users,
} from '@crm/db';
import { SOCKET_EVENTS } from '@crm/shared';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';
import { HttpError, replyError, sendAgentMessage, templateContent } from '../sending';
import { TemplateValuesBody } from './messaging';

const ContactPatch = z.object({
  name: z.string().trim().max(120).nullish(),
  email: z.union([z.email(), z.literal('')]).nullish(),
  city: z.string().trim().max(80).nullish(),
  notes: z.string().max(4000).nullish(),
  pipelineStageId: z.uuid().optional(),
  optInMarketing: z.boolean().optional(),
  blocked: z.boolean().optional(),
  ownerId: z.uuid().nullish(),
});

/** Tags of a contact as a JSON array (used inside selects). */
const contactTagsJson = sql<{ id: string; name: string; color: string }[]>`coalesce((
  select json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) order by t.name)
  from contact_tags ct join tags t on t.id = ct.tag_id
  where ct.contact_id = ${contacts.id}
), '[]'::json)`;

/** Contacts, tags, funnel, internal notes, quick replies. Requires a session. */
export async function contactRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, publisher } = deps;

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    req.user = user;
  });

  // ---------------- contacts ----------------

  app.get('/api/contacts', async (req) => {
    const q = z
      .object({
        q: z.string().trim().max(100).optional(),
        tagId: z.uuid().optional(),
        stageId: z.uuid().optional(),
        page: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query);

    const filters: SQL[] = [];
    if (q.q) {
      const like = `%${q.q.replace(/[%_]/g, '')}%`;
      filters.push(
        or(ilike(contacts.name, like), ilike(contacts.profileName, like), ilike(contacts.waId, like), ilike(contacts.city, like))!,
      );
    }
    if (q.stageId) filters.push(eq(contacts.pipelineStageId, q.stageId));
    if (q.tagId) filters.push(sql`exists (select 1 from contact_tags ct where ct.contact_id = ${contacts.id} and ct.tag_id = ${q.tagId})`);

    const PAGE = 50;
    const rows = await db
      .select({
        id: contacts.id,
        waId: contacts.waId,
        name: contacts.name,
        profileName: contacts.profileName,
        email: contacts.email,
        city: contacts.city,
        source: contacts.source,
        optInMarketing: contacts.optInMarketing,
        blocked: contacts.blocked,
        lastInboundAt: contacts.lastInboundAt,
        createdAt: contacts.createdAt,
        stage: { id: pipelineStages.id, name: pipelineStages.name, color: pipelineStages.color },
        tags: contactTagsJson,
        orders: sql<number>`(select count(*)::int from orders o where o.contact_id = ${contacts.id})`,
      })
      .from(contacts)
      .leftJoin(pipelineStages, eq(pipelineStages.id, contacts.pipelineStageId))
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(sql`${contacts.lastInboundAt} desc nulls last`, desc(contacts.createdAt))
      .limit(PAGE + 1)
      .offset(q.page * PAGE);

    return { rows: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
  });

  app.get('/api/contacts/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [contact] = await db
      .select({ contact: contacts, tags: contactTagsJson, ownerName: users.name })
      .from(contacts)
      .leftJoin(users, eq(users.id, contacts.ownerId))
      .where(eq(contacts.id, id));
    if (!contact) return reply.code(404).send({ error: 'not found' });

    const [contactOrders, convs] = await Promise.all([
      db.select().from(orders).where(eq(orders.contactId, id)).orderBy(desc(orders.createdAt)).limit(20),
      db
        .select({ id: conversations.id, status: conversations.status, createdAt: conversations.createdAt, lastMessageAt: conversations.lastMessageAt })
        .from(conversations)
        .where(eq(conversations.contactId, id))
        .orderBy(desc(conversations.createdAt))
        .limit(10),
    ]);
    const entityIds = [id, ...contactOrders.map((o) => o.id), ...convs.map((c) => c.id)];
    const history = await db
      .select({
        id: activityLog.id,
        action: activityLog.action,
        actorType: activityLog.actorType,
        data: activityLog.data,
        createdAt: activityLog.createdAt,
        actorName: users.name,
      })
      .from(activityLog)
      .leftJoin(users, eq(users.id, activityLog.actorId))
      .where(inArray(activityLog.entityId, entityIds))
      .orderBy(desc(activityLog.createdAt))
      .limit(30);

    return { ...contact.contact, tags: contact.tags, ownerName: contact.ownerName, orders: contactOrders, conversations: convs, history };
  });

  app.patch('/api/contacts/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const parsed = ContactPatch.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const { pipelineStageId, ...patch } = parsed.data;

    if (pipelineStageId) {
      const stage = await setContactStage(db, id, pipelineStageId, { userId: req.user!.id });
      if (!stage) return reply.code(404).send({ error: 'stage or contact not found' });
    }
    const values = Object.fromEntries(
      Object.entries(patch)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, v === '' ? null : v]),
    ) as Partial<typeof contacts.$inferInsert>;
    if (patch.optInMarketing === true) values.optInAt = new Date();

    const [updated] = Object.keys(values).length
      ? await db.update(contacts).set(values).where(eq(contacts.id, id)).returning()
      : await db.select().from(contacts).where(eq(contacts.id, id));
    if (!updated) return reply.code(404).send({ error: 'not found' });
    await publisher.emit(SOCKET_EVENTS.conversationUpdated, { contactId: id });
    return updated;
  });

  /** Sends an approved template to a contact, opening a conversation if needed. */
  app.post('/api/contacts/:id/template', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = z.object({ templateId: z.uuid(), values: TemplateValuesBody }).parse(req.body);
    try {
      const { content, displayBody } = await templateContent(deps, body.templateId, body.values);
      const opened = await openConversationForAgent(db, id, req.user!.id);
      if (!opened) throw new HttpError(404, 'not_found', 'Contacto no encontrado');
      const { message, conversation } = await sendAgentMessage(deps, {
        conversationId: opened.conversation.id,
        userId: req.user!.id,
        content,
        displayBody,
      });
      return reply.code(202).send({ message, conversationId: conversation.id });
    } catch (err) {
      return replyError(reply, err);
    }
  });

  // ---------------- tags ----------------

  app.get('/api/tags', async () => db.select().from(tags).orderBy(asc(tags.name)));

  app.post('/api/tags', async (req, reply) => {
    const body = z
      .object({ name: z.string().trim().min(1).max(40), color: z.string().regex(/^#[0-9a-f]{6}$/i).default('#64748b') })
      .parse(req.body);
    const [tag] = await db
      .insert(tags)
      .values(body)
      .onConflictDoUpdate({ target: tags.name, set: { color: body.color } })
      .returning();
    return reply.code(201).send(tag);
  });

  app.put('/api/contacts/:id/tags', async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { tagIds } = z.object({ tagIds: z.array(z.uuid()).max(30) }).parse(req.body);
    await db.transaction(async (tx) => {
      await tx.delete(contactTags).where(eq(contactTags.contactId, id));
      if (tagIds.length) await tx.insert(contactTags).values(tagIds.map((tagId) => ({ contactId: id, tagId })));
    });
    return { ok: true };
  });

  // ---------------- funnel (kanban) ----------------

  app.get('/api/stages', async () => db.select().from(pipelineStages).orderBy(asc(pipelineStages.order)));

  app.get('/api/pipeline', async () => {
    const stages = await db.select().from(pipelineStages).orderBy(asc(pipelineStages.order));
    const cards = await db
      .select({
        id: contacts.id,
        waId: contacts.waId,
        name: contacts.name,
        profileName: contacts.profileName,
        city: contacts.city,
        stageId: contacts.pipelineStageId,
        lastInboundAt: contacts.lastInboundAt,
        tags: contactTagsJson,
        lastOrderTotal: sql<number | null>`(select o.total::float from orders o where o.contact_id = ${contacts.id} order by o.created_at desc limit 1)`,
      })
      .from(contacts)
      .orderBy(sql`${contacts.lastInboundAt} desc nulls last`)
      .limit(1000);
    const firstStage = stages[0]?.id ?? null;
    return {
      stages,
      cards: cards.map((c) => ({ ...c, stageId: c.stageId ?? firstStage })),
    };
  });

  // ---------------- internal notes ----------------

  app.post('/api/conversations/:id/notes', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { body } = z.object({ body: z.string().trim().min(1).max(4000) }).parse(req.body);
    const [conv] = await db.select({ id: conversations.id, assignedTo: conversations.assignedTo }).from(conversations).where(eq(conversations.id, id));
    if (!conv) return reply.code(404).send({ error: 'not found' });
    const [note] = await db.insert(notes).values({ conversationId: id, userId: req.user!.id, body }).returning();
    await publisher.emit(SOCKET_EVENTS.messageUpdated, { conversationId: id, noteId: note!.id }, { userId: conv.assignedTo });
    return reply.code(201).send({ ...note, userName: req.user!.name });
  });

  // ---------------- quick replies ----------------

  app.get('/api/quick-replies', async () => db.select().from(quickReplies).orderBy(asc(quickReplies.shortcut)));

  const QuickReplyBody = z.object({
    shortcut: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_-]{1,30}$/, 'Solo minúsculas, números, - y _ (sin espacios)'),
    body: z.string().trim().min(1).max(4096),
  });

  app.post('/api/quick-replies', async (req, reply) => {
    const parsed = QuickReplyBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: parsed.error.issues[0]?.message });
    try {
      const [row] = await db.insert(quickReplies).values(parsed.data).returning();
      return reply.code(201).send(row);
    } catch {
      return reply.code(409).send({ error: 'duplicate', message: 'Ya existe una respuesta rápida con ese atajo' });
    }
  });

  app.put('/api/quick-replies/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const parsed = QuickReplyBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: parsed.error.issues[0]?.message });
    const [row] = await db.update(quickReplies).set(parsed.data).where(eq(quickReplies.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not found' });
    return row;
  });

  app.delete('/api/quick-replies/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [row] = await db.delete(quickReplies).where(eq(quickReplies.id, id)).returning();
    if (!row) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });
}
