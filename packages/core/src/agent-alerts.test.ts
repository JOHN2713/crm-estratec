import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { contacts, conversations, createDb, messages, messageTemplates, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook } from '@crm/whatsapp';
import { HANDOFF_TEMPLATE, HANDOFF_TEMPLATE_NAME, notifyAssignedAgent } from './agent-alerts';
import { processInboundMessage } from './inbound';

const { db, sql } = createDb();
afterAll(() => sql.end());

const enqueueOutgoing = vi.fn(async (_id: string) => ({}));
const publisher = { emit: vi.fn(async () => 0) };
const deps = { db, publisher, enqueueOutgoing };

const AGENT_PHONE = '593988000222';
const inbound = parseWebhook(JSON.parse(readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;

let agentId: string;
beforeEach(async () => {
  enqueueOutgoing.mockClear();
  await resetDb(db);
  await db.update(users).set({ whatsappPhone: null, notifyHandoffs: true });
  const [u] = await db
    .insert(users)
    .values({ name: 'Ana Asesora', email: 'alerts@test.local', whatsappPhone: AGENT_PHONE })
    .onConflictDoUpdate({ target: users.email, set: { whatsappPhone: AGENT_PHONE, isActive: true, notifyHandoffs: true } })
    .returning();
  agentId = u!.id;
});

let n = 0;
/** A customer conversation handed off to the agent. */
async function handedOffConversation() {
  n += 1;
  const r = await processInboundMessage(db, { ...inbound, wamid: `wamid.ALERT${n}_${Date.now()}`, timestamp: new Date() });
  if (r.duplicate) throw new Error();
  await db
    .update(conversations)
    .set({ assignedTo: agentId, status: 'open', botActive: false, handoffReason: 'El cliente pidió hablar con un asesor' })
    .where(eq(conversations.id, r.conversation.id));
  return { conversationId: r.conversation.id, customerContact: r.contact };
}

/** The agent wrote to the business number recently, so their 24h window is open. */
async function agentWindowOpen() {
  await processInboundMessage(db, { ...inbound, from: AGENT_PHONE, wamid: `wamid.ALERT-AG${Date.now()}`, timestamp: new Date() });
}

async function approvedTemplate() {
  await db.insert(messageTemplates).values({
    metaId: '111',
    name: HANDOFF_TEMPLATE_NAME,
    language: HANDOFF_TEMPLATE.language,
    category: HANDOFF_TEMPLATE.category,
    status: 'APPROVED',
    components: [],
  });
}

describe('notifyAssignedAgent', () => {
  it('sends a free-form WhatsApp with client and reason when the agent window is open', async () => {
    await agentWindowOpen();
    const { conversationId } = await handedOffConversation();

    expect(await notifyAssignedAgent(deps, conversationId, agentId)).toEqual({ sent: true, via: 'text' });
    expect(enqueueOutgoing).toHaveBeenCalledTimes(1);

    const [agentContact] = await db.select().from(contacts).where(eq(contacts.waId, AGENT_PHONE));
    const outbound = (await db.select().from(messages).where(eq(messages.contactId, agentContact!.id))).find(
      (m) => m.direction === 'outbound',
    );
    expect(outbound?.senderType).toBe('system');
    expect(outbound?.body).toContain('chat nuevo');
    expect(outbound?.body).toContain('El cliente pidió hablar con un asesor');
    expect(outbound?.body).toContain(`+${inbound.from}`);
  });

  it('includes the inbox deep link when webUrl is configured', async () => {
    await agentWindowOpen();
    const { conversationId } = await handedOffConversation();

    await notifyAssignedAgent({ ...deps, webUrl: 'https://app.example.com' }, conversationId, agentId);

    const [agentContact] = await db.select().from(contacts).where(eq(contacts.waId, AGENT_PHONE));
    const outbound = (await db.select().from(messages).where(eq(messages.contactId, agentContact!.id))).find(
      (m) => m.direction === 'outbound',
    );
    expect(outbound?.body).toContain('https://app.example.com/inbox');
  });

  it('skips agents without a WhatsApp number', async () => {
    await db.update(users).set({ whatsappPhone: null }).where(eq(users.id, agentId));
    const { conversationId } = await handedOffConversation();

    expect(await notifyAssignedAgent(deps, conversationId, agentId)).toEqual({ sent: false, reason: 'no_phone' });
    expect(enqueueOutgoing).not.toHaveBeenCalled();
  });

  it('skips agents who opted out of chat alerts', async () => {
    await db.update(users).set({ notifyHandoffs: false }).where(eq(users.id, agentId));
    const { conversationId } = await handedOffConversation();

    expect(await notifyAssignedAgent(deps, conversationId, agentId)).toEqual({ sent: false, reason: 'opted_out' });
    expect(enqueueOutgoing).not.toHaveBeenCalled();
  });

  it('uses the approved template when the agent window is closed', async () => {
    await approvedTemplate();
    const { conversationId } = await handedOffConversation();

    expect(await notifyAssignedAgent(deps, conversationId, agentId)).toEqual({ sent: true, via: 'template' });

    const [agentContact] = await db.select().from(contacts).where(eq(contacts.waId, AGENT_PHONE));
    const outbound = (await db.select().from(messages).where(eq(messages.contactId, agentContact!.id))).find(
      (m) => m.direction === 'outbound',
    );
    expect(outbound?.templateName).toBe(HANDOFF_TEMPLATE_NAME);
  });

  it('skips when the window is closed and the template is not approved', async () => {
    const { conversationId } = await handedOffConversation();

    expect(await notifyAssignedAgent(deps, conversationId, agentId)).toEqual({
      sent: false,
      reason: 'window_closed_no_template',
    });
    expect(enqueueOutgoing).not.toHaveBeenCalled();
  });
});
