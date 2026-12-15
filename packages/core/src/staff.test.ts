import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { contacts, conversations, createDb, messages, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { recognizeStaffByPhone, staffStatusReply, STAFF_STATUS_COOLDOWN_MS } from './staff';

const { db, sql } = createDb();
afterAll(() => sql.end());

const AGENT_PHONE = '593988000333';

beforeEach(async () => {
  await resetDb(db);
  await db.update(users).set({ whatsappPhone: null, isOnline: false, isActive: true });
  await db
    .insert(users)
    .values({ name: 'Ana Asesora', email: 'staff@test.local', whatsappPhone: AGENT_PHONE })
    .onConflictDoUpdate({ target: users.email, set: { whatsappPhone: AGENT_PHONE, isActive: true, isOnline: false } });
});

describe('recognizeStaffByPhone', () => {
  it('returns null for unknown numbers and changes nothing', async () => {
    expect(await recognizeStaffByPhone(db, '593000000000')).toBeNull();
  });

  it('recognizes an agent and brings them online on their first message', async () => {
    const staff = await recognizeStaffByPhone(db, AGENT_PHONE);
    expect(staff).toMatchObject({ name: 'Ana Asesora', wasOffline: true });

    const [u] = await db.select({ isOnline: users.isOnline }).from(users).where(eq(users.whatsappPhone, AGENT_PHONE));
    expect(u!.isOnline).toBe(true);
  });

  it('does not report wasOffline again on later messages', async () => {
    await recognizeStaffByPhone(db, AGENT_PHONE);
    const again = await recognizeStaffByPhone(db, AGENT_PHONE);
    expect(again?.wasOffline).toBe(false);
  });

  it('ignores deactivated users', async () => {
    await db.update(users).set({ isActive: false }).where(eq(users.whatsappPhone, AGENT_PHONE));
    expect(await recognizeStaffByPhone(db, AGENT_PHONE)).toBeNull();
  });
});

describe('staffStatusReply', () => {
  async function setup() {
    const [agent] = await db.select().from(users).where(eq(users.whatsappPhone, AGENT_PHONE));
    const [agentContact] = await db.insert(contacts).values({ waId: AGENT_PHONE, phone: `+${AGENT_PHONE}` }).returning();
    const [agentConv] = await db.insert(conversations).values({ contactId: agentContact!.id, status: 'bot' }).returning();
    const [c1] = await db.insert(contacts).values({ waId: '593900000001', phone: '+593900000001' }).returning();
    const [c2] = await db.insert(contacts).values({ waId: '593900000002', phone: '+593900000002' }).returning();
    await db.insert(conversations).values([
      { contactId: c1!.id, status: 'open', assignedTo: agent!.id, botActive: false },
      { contactId: c2!.id, status: 'pending', botActive: false },
    ]);
    return { agent: agent!, agentConv: agentConv! };
  }

  it('reports open chats and the queue, with a link to the inbox', async () => {
    const { agent, agentConv } = await setup();
    const text = await staffStatusReply(db, agent, agentConv.id, { webUrl: 'https://crm.example' });
    expect(text).toContain('estás *en línea*');
    expect(text).toContain('Tienes 1 chat abierto asignado');
    expect(text).toContain('Hay 1 cliente esperando en la fila');
    expect(text).toContain('https://crm.example/inbox');
  });

  it('stays quiet if we already sent the agent a system message within the cooldown', async () => {
    const { agent, agentConv } = await setup();
    const [c] = await db.select().from(contacts).where(eq(contacts.waId, AGENT_PHONE));
    await db.insert(messages).values({
      conversationId: agentConv.id,
      contactId: c!.id,
      direction: 'outbound',
      senderType: 'system',
      type: 'text',
      body: 'ya estás en línea',
      status: 'sent',
    });
    expect(await staffStatusReply(db, agent, agentConv.id)).toBeNull();
    const later = new Date(Date.now() + STAFF_STATUS_COOLDOWN_MS + 1000);
    expect(await staffStatusReply(db, agent, agentConv.id, { now: later })).not.toBeNull();
  });
});
