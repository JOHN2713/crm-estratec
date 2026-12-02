import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { activityLog, contacts, conversations, createDb, pipelineStages, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook } from '@crm/whatsapp';
import { openConversationForAgent, setContactStage } from './crm';
import { processInboundMessage } from './inbound';
import { createOutboundMessage, OutboundRejectedError } from './outbound';

const { db, sql } = createDb();
afterAll(() => sql.end());

let agentId: string;
beforeEach(async () => {
  await resetDb(db);
  const [u] = await db
    .insert(users)
    .values({ name: 'Asesor CRM', email: 'crm-agent@test.local' })
    .onConflictDoUpdate({ target: users.email, set: { isActive: true } })
    .returning();
  agentId = u!.id;
});

const inbound = parseWebhook(JSON.parse(readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;

/** A contact whose last message was 3 days ago and whose conversation was closed. */
async function closedContact() {
  const r = await processInboundMessage(db, { ...inbound, timestamp: new Date(Date.now() - 3 * 86_400_000) });
  if (r.duplicate) throw new Error();
  await db.update(conversations).set({ status: 'closed' }).where(eq(conversations.id, r.conversation.id));
  return r.contact.id;
}

describe('template to a contact with the window closed (phase 4 criterion)', () => {
  it('opens a new conversation owned by the agent and only allows templates', async () => {
    const contactId = await closedContact();
    const opened = await openConversationForAgent(db, contactId, agentId);
    expect(opened).toMatchObject({ created: true, conversation: { status: 'open', assignedTo: agentId, botActive: false } });

    const conversationId = opened!.conversation.id;
    const text = await createOutboundMessage(db, {
      conversationId,
      content: { kind: 'text', body: 'Hola' },
      sender: { type: 'agent', userId: agentId },
    }).catch((e: unknown) => e);
    expect((text as OutboundRejectedError).reason).toBe('window_closed');

    const { message } = await createOutboundMessage(db, {
      conversationId,
      content: { kind: 'template', name: 'hello_world', language: 'en_US', components: [] },
      sender: { type: 'agent', userId: agentId },
    });
    expect(message.status).toBe('pending');
  });

  it('reuses the open conversation instead of creating a second one', async () => {
    const contactId = await closedContact();
    const a = await openConversationForAgent(db, contactId, agentId);
    const b = await openConversationForAgent(db, contactId, agentId);
    expect(b).toMatchObject({ created: false, conversation: { id: a!.conversation.id } });
  });
});

describe('setContactStage', () => {
  it('moves a contact in any direction and logs it', async () => {
    const contactId = await closedContact();
    const stages = await db.select().from(pipelineStages).orderBy(pipelineStages.order);
    const last = stages.at(-1)!;
    const first = stages[0]!;

    await setContactStage(db, contactId, last.id, { userId: agentId });
    await setContactStage(db, contactId, first.id, { userId: agentId }); // backwards is allowed for agents
    const [c] = await db.select().from(contacts).where(eq(contacts.id, contactId));
    expect(c!.pipelineStageId).toBe(first.id);
    expect(await db.$count(activityLog, eq(activityLog.action, 'contact.stage_changed'))).toBe(2);
  });
});
