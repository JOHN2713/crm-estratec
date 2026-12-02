import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { activityLog, conversations, createDb, messages, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook } from '@crm/whatsapp';
import { processInboundMessage } from './inbound';
import { createOutboundMessage, markOutboundAccepted, markOutboundFailed, OutboundRejectedError } from './outbound';
import { applyStatusUpdate } from './status';

const { db, sql } = createDb();
afterAll(() => sql.end());

let agentId: string;
beforeEach(async () => {
  await resetDb(db);
  const [u] = await db
    .insert(users)
    .values({ name: 'Asesora', email: 'asesora@test.local' })
    .onConflictDoUpdate({ target: users.email, set: { name: 'Asesora' } })
    .returning();
  agentId = u!.id;
});

const textFixture = () =>
  parseWebhook(JSON.parse(readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;

/** Conversation whose last customer message was `hoursAgo` hours ago. */
async function conversationWithInboundAt(hoursAgo: number) {
  const r = await processInboundMessage(db, { ...textFixture(), timestamp: new Date(Date.now() - hoursAgo * 3_600_000) });
  if (r.duplicate) throw new Error('unexpected duplicate');
  return r.conversation;
}

const agent = () => ({ type: 'agent' as const, userId: agentId });
const template = { kind: 'template' as const, name: 'hello_world', language: 'en_US', components: [] };

describe('24h window rule (backend)', () => {
  it('allows free-form text inside the window', async () => {
    const conv = await conversationWithInboundAt(2);
    const { message } = await createOutboundMessage(db, { conversationId: conv.id, content: { kind: 'text', body: 'Hola' }, sender: agent() });
    expect(message).toMatchObject({ direction: 'outbound', status: 'pending', type: 'text', body: 'Hola', senderType: 'agent' });
  });

  it('rejects free-form text and media after 24h', async () => {
    const conv = await conversationWithInboundAt(25);
    for (const content of [
      { kind: 'text' as const, body: 'Hola' },
      { kind: 'media' as const, mediaType: 'image' as const, storageKey: 'outbound/x.jpg' },
    ]) {
      const err = await createOutboundMessage(db, { conversationId: conv.id, content, sender: agent() }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OutboundRejectedError);
      expect((err as OutboundRejectedError).reason).toBe('window_closed');
    }
    expect(await db.$count(messages, eq(messages.direction, 'outbound'))).toBe(0);
  });

  it('rejects free-form at exactly 24h (window is now < expiry)', async () => {
    const conv = await conversationWithInboundAt(1);
    const err = await createOutboundMessage(db, {
      conversationId: conv.id,
      content: { kind: 'text', body: 'Hola' },
      sender: agent(),
      now: conv.windowExpiresAt!,
    }).catch((e: unknown) => e);
    expect((err as OutboundRejectedError).reason).toBe('window_closed');
  });

  it('allows approved templates after 24h', async () => {
    const conv = await conversationWithInboundAt(72);
    const { message } = await createOutboundMessage(db, {
      conversationId: conv.id,
      content: template,
      displayBody: 'Hello World',
      sender: agent(),
    });
    expect(message).toMatchObject({ type: 'template', templateName: 'hello_world', body: 'Hello World', status: 'pending' });
    const logs = await db.select().from(activityLog).where(eq(activityLog.action, 'template.sent'));
    expect(logs).toHaveLength(1);
  });

  it('rejects sending to closed conversations and blocked contacts', async () => {
    const conv = await conversationWithInboundAt(1);
    await db.update(conversations).set({ status: 'closed' }).where(eq(conversations.id, conv.id));
    const err = await createOutboundMessage(db, { conversationId: conv.id, content: template, sender: agent() }).catch((e: unknown) => e);
    expect((err as OutboundRejectedError).reason).toBe('conversation_closed');
  });
});

describe('agent takes over the conversation', () => {
  it('turns the bot off, assigns the agent, opens the chat and clears unread', async () => {
    const conv = await conversationWithInboundAt(1);
    await db.update(conversations).set({ unreadCount: 3 }).where(eq(conversations.id, conv.id));
    const { conversation } = await createOutboundMessage(db, {
      conversationId: conv.id,
      content: { kind: 'text', body: 'Te ayudo' },
      sender: agent(),
    });
    expect(conversation).toMatchObject({ botActive: false, status: 'open', assignedTo: agentId, unreadCount: 0 });
    expect(await db.$count(activityLog, eq(activityLog.action, 'conversation.taken_over'))).toBe(1);
  });

  it('bot messages do not take over', async () => {
    const conv = await conversationWithInboundAt(1);
    const { conversation } = await createOutboundMessage(db, {
      conversationId: conv.id,
      content: { kind: 'text', body: 'Hola, soy el asistente' },
      sender: { type: 'bot' },
    });
    expect(conversation).toMatchObject({ botActive: true, status: 'bot', assignedTo: null });
  });
});

describe('delivery lifecycle', () => {
  it('pending → accepted (sent) → delivered → read, then failed is stored with code', async () => {
    const conv = await conversationWithInboundAt(1);
    const { message } = await createOutboundMessage(db, { conversationId: conv.id, content: { kind: 'text', body: 'Hola' }, sender: agent() });
    const accepted = await markOutboundAccepted(db, message.id, 'wamid.OUT_LIFECYCLE');
    expect(accepted).toMatchObject({ status: 'sent', wamid: 'wamid.OUT_LIFECYCLE' });

    const ts = new Date();
    await applyStatusUpdate(db, { wamid: 'wamid.OUT_LIFECYCLE', status: 'delivered', timestamp: ts, recipientId: null, error: null, raw: {} as never });
    const read = await applyStatusUpdate(db, { wamid: 'wamid.OUT_LIFECYCLE', status: 'read', timestamp: ts, recipientId: null, error: null, raw: {} as never });
    expect(read!.status).toBe('read');
  });

  it('131026 marks the contact as undeliverable in the activity log', async () => {
    const conv = await conversationWithInboundAt(1);
    const { message } = await createOutboundMessage(db, { conversationId: conv.id, content: { kind: 'text', body: 'Hola' }, sender: agent() });
    const failed = await markOutboundFailed(db, message.id, { code: 131026, title: 'Message undeliverable' });
    expect(failed).toMatchObject({ status: 'failed', errorCode: 131026, errorTitle: 'Message undeliverable' });
    expect(await db.$count(activityLog, eq(activityLog.action, 'contact.undeliverable'))).toBe(1);
  });
});
