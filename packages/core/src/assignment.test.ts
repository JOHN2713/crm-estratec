import { readFileSync } from 'node:fs';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { activityLog, conversations, createDb, settings, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook } from '@crm/whatsapp';
import { assignConversation, drainQueue, handoffConversation } from './assignment';
import { processInboundMessage } from './inbound';

const { db, sql } = createDb();
afterAll(() => sql.end());

const AGENT_EMAILS = ['a1@test.local', 'a2@test.local', 'a3@test.local'];

beforeEach(async () => {
  await resetDb(db);
  await db.delete(settings).where(eq(settings.key, 'round_robin_cursor'));
  await db.update(users).set({ isOnline: false }); // other test users stay out of the way
  for (const [i, email] of AGENT_EMAILS.entries()) {
    await db
      .insert(users)
      .values({ name: `Agente ${i + 1}`, email, isOnline: true, isActive: true, maxOpenChats: 20 })
      .onConflictDoUpdate({ target: users.email, set: { isOnline: true, isActive: true, maxOpenChats: 20 } });
  }
});

const base = parseWebhook(JSON.parse(readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;
let seq = 0;
/** A new bot conversation for a new contact. */
async function newConversation() {
  seq += 1;
  const r = await processInboundMessage(db, { ...base, wamid: `wamid.A${seq}_${Date.now()}`, from: `5939900${seq}${Date.now() % 10000}`, timestamp: new Date() });
  if (r.duplicate) throw new Error();
  return r.conversation.id;
}
const agentIds = async () =>
  (await db.select({ id: users.id }).from(users).where(inArray(users.email, AGENT_EMAILS)).orderBy(users.id)).map((u) => u.id);

describe('round-robin assignment', () => {
  it('rotates across online agents in order', async () => {
    const ids = await agentIds();
    const picked: (string | null)[] = [];
    for (let i = 0; i < 4; i++) picked.push(await assignConversation(db, await newConversation()));
    expect(picked).toEqual([ids[0], ids[1], ids[2], ids[0]]);
  });

  it('skips offline and inactive agents', async () => {
    const ids = await agentIds();
    await db.update(users).set({ isOnline: false }).where(eq(users.id, ids[0]!));
    await db.update(users).set({ isActive: false }).where(eq(users.id, ids[1]!));
    expect(await assignConversation(db, await newConversation())).toBe(ids[2]);
    expect(await assignConversation(db, await newConversation())).toBe(ids[2]);
  });

  it('skips agents at max_open_chats', async () => {
    const ids = await agentIds();
    await db.update(users).set({ maxOpenChats: 1 }).where(inArray(users.id, ids));
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await assignConversation(db, await newConversation()));
    expect(results.slice(0, 3).sort()).toEqual([...ids].sort());
    expect(results[3]).toBeNull(); // everyone is full
  });

  it('leaves the conversation pending in the general queue when nobody is online', async () => {
    await db.update(users).set({ isOnline: false });
    const id = await newConversation();
    expect(await assignConversation(db, id)).toBeNull();
    const [c] = await db.select().from(conversations).where(eq(conversations.id, id));
    expect(c).toMatchObject({ status: 'pending', assignedTo: null });
    expect(await db.$count(activityLog, eq(activityLog.action, 'conversation.queued'))).toBe(1);
  });

  it('records each assignment in the activity log', async () => {
    await assignConversation(db, await newConversation());
    const [log] = await db.select().from(activityLog).where(eq(activityLog.action, 'conversation.assigned'));
    expect(log!.data).toMatchObject({ strategy: 'round_robin' });
  });
});

describe('handoff', () => {
  it('turns the bot off, keeps the reason and assigns an agent', async () => {
    const id = await newConversation();
    const { assignedTo } = await handoffConversation(db, id, 'El cliente pidió hablar con un asesor');
    const [c] = await db.select().from(conversations).where(eq(conversations.id, id));
    expect(assignedTo).not.toBeNull();
    expect(c).toMatchObject({ botActive: false, status: 'open', assignedTo, handoffReason: 'El cliente pidió hablar con un asesor', botState: null });
  });
});

describe('drainQueue', () => {
  it('hands queued conversations to an agent who comes online', async () => {
    await db.update(users).set({ isOnline: false });
    const a = await newConversation();
    const b = await newConversation();
    await handoffConversation(db, a, 'x');
    await handoffConversation(db, b, 'y');

    const [first] = await agentIds();
    await db.update(users).set({ isOnline: true }).where(eq(users.id, first!));
    const assigned = await drainQueue(db);
    expect(assigned.map((x) => x.conversationId).sort()).toEqual([a, b].sort());
    expect(assigned.every((x) => x.userId === first)).toBe(true);
  });
});
