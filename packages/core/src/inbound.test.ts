import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { contacts, conversations, createDb, messages } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook, type InboundMessage } from '@crm/whatsapp';
import { processInboundMessage } from './inbound';
import { applyStatusUpdate } from './status';

const { db, sql } = createDb();
afterAll(() => sql.end());
beforeEach(() => resetDb(db));

const fixture = (name: string) =>
  parseWebhook(JSON.parse(readFileSync(new URL(`../../../fixtures/webhooks/${name}`, import.meta.url), 'utf8')));
const inbound = (name: string): InboundMessage => fixture(name).messages[0]!;

describe('processInboundMessage', () => {
  it('creates contact, bot conversation and message, and opens the 24h window', async () => {
    const msg = inbound('text.json');
    const r = await processInboundMessage(db, msg);
    if (r.duplicate) throw new Error('unexpected duplicate');

    expect(r.contact).toMatchObject({ waId: '593987000111', phone: '+593987000111', profileName: 'María Pérez', source: 'organic' });
    expect(r.contact.pipelineStageId).not.toBeNull(); // starts in the first stage (Lead)
    expect(r.conversationCreated).toBe(true);
    expect(r.conversation).toMatchObject({ status: 'bot', botActive: true, unreadCount: 0 });
    expect(r.conversation.windowExpiresAt!.getTime() - msg.timestamp.getTime()).toBe(24 * 3600 * 1000);
    expect(r.message).toMatchObject({ wamid: 'wamid.TEXT001', direction: 'inbound', senderType: 'contact', status: 'received', type: 'text' });
  });

  it('is idempotent: the same wamid is stored only once', async () => {
    const msg = inbound('text.json');
    const first = await processInboundMessage(db, msg);
    const second = await processInboundMessage(db, msg);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(await db.$count(messages)).toBe(1);
    expect(await db.$count(conversations)).toBe(1);
  });

  it('handles the same wamid arriving concurrently', async () => {
    const msg = inbound('text.json');
    const results = await Promise.all([processInboundMessage(db, msg), processInboundMessage(db, msg)]);
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await db.$count(messages)).toBe(1);
  });

  it('reuses the open conversation for later messages from the same contact', async () => {
    const a = await processInboundMessage(db, inbound('text.json'));
    const b = await processInboundMessage(db, inbound('image.json'));
    if (a.duplicate || b.duplicate) throw new Error('unexpected duplicate');
    expect(b.conversation.id).toBe(a.conversation.id);
    expect(b.conversationCreated).toBe(false);
    expect(b.message.mediaId).toBe('900000000000001');
  });

  it('marks contacts that come from a Click-to-WhatsApp ad', async () => {
    await processInboundMessage(db, inbound('text.json')); // organic first
    await processInboundMessage(db, inbound('referral-ctwa.json'));
    const [c] = await db.select().from(contacts).where(eq(contacts.waId, '593987000111'));
    expect(c!.source).toBe('ctwa_ad');
    expect(c!.referral).toMatchObject({ ctwa_clid: 'ARAkLmn0pQ' });
  });

  it('never moves the window backwards when messages arrive out of order', async () => {
    const newer = { ...inbound('text.json'), wamid: 'wamid.NEW', timestamp: new Date('2026-12-02T12:00:00Z') };
    const older = { ...inbound('text.json'), wamid: 'wamid.OLD', timestamp: new Date('2026-12-02T08:00:00Z') };
    await processInboundMessage(db, newer);
    const r = await processInboundMessage(db, older);
    if (r.duplicate) throw new Error('unexpected duplicate');
    expect(r.conversation.windowExpiresAt!.toISOString()).toBe('2026-12-03T12:00:00.000Z');
  });

  it('counts unread messages only when an agent owns the chat (bot inactive)', async () => {
    const a = await processInboundMessage(db, inbound('text.json'));
    if (a.duplicate) throw new Error();
    await db.update(conversations).set({ botActive: false, status: 'open' }).where(eq(conversations.id, a.conversation.id));
    const b = await processInboundMessage(db, inbound('image.json'));
    if (b.duplicate) throw new Error();
    expect(b.conversation.unreadCount).toBe(1);
  });
});

describe('applyStatusUpdate', () => {
  async function seedOutbound(wamid: string) {
    const r = await processInboundMessage(db, inbound('text.json'));
    if (r.duplicate) throw new Error();
    const [m] = await db
      .insert(messages)
      .values({
        conversationId: r.conversation.id,
        contactId: r.contact.id,
        wamid,
        direction: 'outbound',
        senderType: 'agent',
        type: 'text',
        body: 'Hola María',
        status: 'pending',
      })
      .returning();
    return m!;
  }

  it('advances sent → delivered → read', async () => {
    await seedOutbound('wamid.OUT001');
    for (const f of ['status-sent.json', 'status-delivered.json', 'status-read.json']) {
      await applyStatusUpdate(db, fixture(f).statuses[0]!);
    }
    const [m] = await db.select().from(messages).where(eq(messages.wamid, 'wamid.OUT001'));
    expect(m!.status).toBe('read');
    expect(m!.sentAt).not.toBeNull();
    expect(m!.deliveredAt).not.toBeNull();
    expect(m!.readAt).not.toBeNull();
  });

  it('never goes backwards when statuses arrive out of order', async () => {
    await seedOutbound('wamid.OUT001');
    await applyStatusUpdate(db, fixture('status-read.json').statuses[0]!);
    const late = await applyStatusUpdate(db, fixture('status-delivered.json').statuses[0]!);
    expect(late!.status).toBe('read');
    await applyStatusUpdate(db, fixture('status-sent.json').statuses[0]!);
    const [m] = await db.select().from(messages).where(eq(messages.wamid, 'wamid.OUT001'));
    expect(m!.status).toBe('read');
    expect(m!.sentAt).not.toBeNull(); // timestamp still filled in
  });

  it('stores error code and title on failure', async () => {
    await seedOutbound('wamid.OUT002');
    const m = await applyStatusUpdate(db, fixture('status-failed.json').statuses[0]!);
    expect(m).toMatchObject({ status: 'failed', errorCode: 131047 });
    expect(m!.errorTitle).toMatch(/24 hours/);
  });

  it('returns null for unknown wamids', async () => {
    expect(await applyStatusUpdate(db, fixture('status-sent.json').statuses[0]!)).toBeNull();
  });
});
