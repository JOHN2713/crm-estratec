import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { activityLog, conversations, settings, users, type Db } from '@crm/db';

const CURSOR_KEY = 'round_robin_cursor';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Agents who can take one more chat: active, online and below max_open_chats. Ordered by id. */
export async function eligibleAgents(db: Db | Tx) {
  const open = db
    .select({ assignedTo: conversations.assignedTo, n: sql<number>`count(*)::int`.as('n') })
    .from(conversations)
    .where(inArray(conversations.status, ['open', 'pending']))
    .groupBy(conversations.assignedTo)
    .as('open_counts');

  return db
    .select({ id: users.id, name: users.name, openChats: sql<number>`coalesce(${open.n}, 0)`, max: users.maxOpenChats })
    .from(users)
    .leftJoin(open, eq(open.assignedTo, users.id))
    .where(and(eq(users.isActive, true), eq(users.isOnline, true), sql`coalesce(${open.n}, 0) < ${users.maxOpenChats}`))
    .orderBy(asc(users.id));
}

/**
 * Round-robin assignment of one conversation. Returns the agent id, or null when nobody
 * is available (the conversation stays `pending` in the general queue).
 */
export async function assignConversation(db: Db, conversationId: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    // Serialize assignments so two handoffs never pick from the same cursor.
    await tx.insert(settings).values({ key: CURSOR_KEY, value: { last: null } }).onConflictDoNothing({ target: settings.key });
    const [cursorRow] = await tx.select().from(settings).where(eq(settings.key, CURSOR_KEY)).for('update');
    const last = (cursorRow?.value as { last: string | null } | undefined)?.last ?? null;

    const agents = await eligibleAgents(tx);
    if (!agents.length) {
      await tx
        .update(conversations)
        .set({ status: 'pending', assignedTo: null })
        .where(eq(conversations.id, conversationId));
      await tx.insert(activityLog).values({
        entityType: 'conversation',
        entityId: conversationId,
        action: 'conversation.queued',
        actorType: 'system',
        data: { reason: 'no_agent_available' },
      });
      return null;
    }

    const next = agents.find((a) => last !== null && a.id > last) ?? agents[0]!;
    await tx
      .update(conversations)
      .set({ assignedTo: next.id, status: 'open', botActive: false })
      .where(eq(conversations.id, conversationId));
    await tx.update(settings).set({ value: { last: next.id } }).where(eq(settings.key, CURSOR_KEY));
    await tx.insert(activityLog).values({
      entityType: 'conversation',
      entityId: conversationId,
      action: 'conversation.assigned',
      actorType: 'system',
      data: { strategy: 'round_robin', userId: next.id, userName: next.name },
    });
    return next.id;
  });
}

/** Bot → agent. Turns the bot off, marks the chat pending and runs the assigner. */
export async function handoffConversation(db: Db, conversationId: string, reason: string) {
  await db
    .update(conversations)
    .set({ botActive: false, status: 'pending', handoffReason: reason, botState: null })
    .where(eq(conversations.id, conversationId));
  await db.insert(activityLog).values({
    entityType: 'conversation',
    entityId: conversationId,
    action: 'conversation.handoff',
    actorType: 'bot',
    data: { reason },
  });
  const assignedTo = await assignConversation(db, conversationId);
  return { assignedTo };
}

/** When an agent comes online, hand them queued conversations (oldest first) up to their capacity. */
export async function drainQueue(db: Db, limit = 50): Promise<{ conversationId: string; userId: string }[]> {
  const queued = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.status, 'pending'), isNull(conversations.assignedTo)))
    .orderBy(sql`${conversations.lastInboundAt} asc nulls last`)
    .limit(limit);

  const assigned: { conversationId: string; userId: string }[] = [];
  for (const c of queued) {
    const userId = await assignConversation(db, c.id);
    if (!userId) break; // nobody has room left
    assigned.push({ conversationId: c.id, userId });
  }
  return assigned;
}
