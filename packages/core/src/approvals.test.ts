import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { contacts, conversations, createDb, messages, orders, products, settings, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook } from '@crm/whatsapp';
import { handleApprovalReply, notifyApprovers, reviewOrder } from './approvals';
import { AI_BOT_SETTINGS_KEY } from './bot/ai-settings';
import { RuleBasedBot } from './bot/rule-based';
import { runBot } from './bot/runner';
import type { BotEngine } from './bot/types';
import { createOrder } from './commerce';
import { processInboundMessage } from './inbound';

const { db, sql } = createDb();
afterAll(() => sql.end());

const enqueueOutgoing = vi.fn(async (_id: string) => ({}));
const publisher = { emit: vi.fn(async () => 0) };
const onApproved = vi.fn(async () => ({ ok: true, message: 'Enviado a Dropi.' }));
const deps = { db, publisher, enqueueOutgoing, onApproved };

const AGENT_PHONE = '593988000111';
const inbound = parseWebhook(JSON.parse(readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;

let agentId: string;
let productId: string;
beforeEach(async () => {
  enqueueOutgoing.mockClear();
  onApproved.mockClear();
  await resetDb(db);
  await db.delete(products);
  await db.delete(settings).where(eq(settings.key, AI_BOT_SETTINGS_KEY));
  await db.update(users).set({ whatsappPhone: null });
  const [u] = await db
    .insert(users)
    .values({ name: 'Johny', email: 'approver@test.local', whatsappPhone: AGENT_PHONE })
    .onConflictDoUpdate({ target: users.email, set: { whatsappPhone: AGENT_PHONE, isActive: true, notifyOrders: true } })
    .returning();
  agentId = u!.id;
  const [p] = await db.insert(products).values({ name: 'Impresora E300', price: 79.99 }).returning();
  productId = p!.id;
});

let n = 0;
/** A customer conversation with a pending order. */
async function pendingOrder() {
  n += 1;
  const r = await processInboundMessage(db, { ...inbound, wamid: `wamid.APP${n}_${Date.now()}`, timestamp: new Date() });
  if (r.duplicate) throw new Error();
  const order = await createOrder(db, {
    contactId: r.contact.id,
    conversationId: r.conversation.id,
    productId,
    quantity: 2,
    customerName: 'María Pérez',
    province: 'PICHINCHA',
    city: 'Quito',
    address: 'Av. Amazonas N34 y Naciones Unidas',
    createdBy: { type: 'bot' },
  });
  return { order, conversationId: r.conversation.id };
}

/** The approver wrote to the business number recently, so their 24h window is open. */
async function approverWindowOpen() {
  await processInboundMessage(db, { ...inbound, from: AGENT_PHONE, wamid: `wamid.AG${Date.now()}`, timestamp: new Date() });
}

describe('notifyApprovers', () => {
  it('sends interactive approve/reject buttons when the agent window is open', async () => {
    await approverWindowOpen();
    const { order } = await pendingOrder();
    expect(await notifyApprovers(deps, order.id)).toEqual({ notified: 1, skipped: 0 });

    const [agentContact] = await db.select().from(contacts).where(eq(contacts.waId, AGENT_PHONE));
    const [msg] = await db.select().from(messages).where(eq(messages.contactId, agentContact!.id)).orderBy(messages.createdAt);
    const sent = (await db.select().from(messages).where(eq(messages.contactId, agentContact!.id))).find((m) => m.direction === 'outbound');
    expect(msg).toBeDefined();
    expect(sent?.payload).toMatchObject({
      kind: 'buttons',
      buttons: [{ id: `approve:${order.id}` }, { id: `reject:${order.id}` }],
    });
    expect(sent?.body).toContain(`Pedido #${order.number}`);
  });

  it('skips (and logs) when the window is closed and there is no approved template', async () => {
    const { order } = await pendingOrder();
    expect(await notifyApprovers(deps, order.id)).toEqual({ notified: 0, skipped: 1 });
  });
});

describe('reviewOrder', () => {
  it('approve → confirmed, customer told, Dropi hook called; a second review is refused', async () => {
    const { order, conversationId } = await pendingOrder();
    const r = await reviewOrder(deps, { orderId: order.id, decision: 'approve', userId: agentId });
    expect(r).toMatchObject({ ok: true, order: { status: 'confirmed', reviewedByUserId: agentId } });
    expect(onApproved).toHaveBeenCalledWith(order.id);
    const toCustomer = await db.select().from(messages).where(eq(messages.conversationId, conversationId));
    expect(toCustomer.some((m) => m.direction === 'outbound' && m.body?.includes('está confirmado'))).toBe(true);

    const again = await reviewOrder(deps, { orderId: order.id, decision: 'reject', userId: agentId });
    expect(again).toMatchObject({ ok: false });
    expect(again.message).toContain('ya fue revisado');
  });

  it('reject → cancelled and the chat is handed to that agent', async () => {
    const { order, conversationId } = await pendingOrder();
    const r = await reviewOrder(deps, { orderId: order.id, decision: 'reject', userId: agentId });
    expect(r).toMatchObject({ ok: true, order: { status: 'cancelled' } });
    const [c] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
    expect(c).toMatchObject({ botActive: false, status: 'open', assignedTo: agentId });
  });
});

describe('handleApprovalReply (WhatsApp buttons)', () => {
  it('approves when the button comes from the agent number', async () => {
    const { order } = await pendingOrder();
    const r = await handleApprovalReply(deps, { fromWaId: AGENT_PHONE, replyId: `approve:${order.id}`, conversationId: (await pendingOrder()).conversationId });
    expect(r).toMatchObject({ ok: true });
    const [o] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(o!.status).toBe('confirmed');
  });

  it('ignores the payload when it does not come from staff (customers cannot approve)', async () => {
    const { order, conversationId } = await pendingOrder();
    expect(await handleApprovalReply(deps, { fromWaId: '593987000111', replyId: `approve:${order.id}`, conversationId })).toBeNull();
    const [o] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(o!.status).toBe('pending_confirmation');
  });

  it('ignores normal button replies', async () => {
    expect(await handleApprovalReply(deps, { fromWaId: AGENT_PHONE, replyId: 'menu:products', conversationId: 'x' })).toBeNull();
  });
});

describe('carrier choice', () => {
  const QUOTES = [
    { carrierId: 4, carrier: 'GINTRACOM', cost: 4.3, error: null },
    { carrierId: 2, carrier: 'SERVIENTREGA', cost: 5.38, error: null },
    { carrierId: 3, carrier: 'VELOCES', cost: null, error: 'Sin cobertura' },
  ];

  async function quotedOrder() {
    const p = await pendingOrder();
    await db.update(orders).set({ shippingQuotes: QUOTES, shippingQuotedAt: new Date() }).where(eq(orders.id, p.order.id));
    return p;
  }

  it('the approval message is a list: one row per quoted carrier (cheapest first) + reject', async () => {
    await approverWindowOpen();
    const { order } = await quotedOrder();
    await notifyApprovers({ ...deps, quoteShipping: async () => null }, order.id);
    const [agentContact] = await db.select().from(contacts).where(eq(contacts.waId, AGENT_PHONE));
    const sent = (await db.select().from(messages).where(eq(messages.contactId, agentContact!.id))).find((m) => m.direction === 'outbound');
    const payload = sent!.payload as { kind: string; sections: { rows: { id: string; title: string }[] }[] };
    expect(payload.kind).toBe('list');
    const rows = payload.sections.flatMap((s) => s.rows);
    expect(rows.map((r) => r.id)).toEqual([`approve:${order.id}:4`, `approve:${order.id}:2`, `reject:${order.id}`]);
    expect(rows.every((r) => r.title.length <= 24)).toBe(true);
    expect(sent!.body).toContain('GINTRACOM $4.30');
  });

  it('approving with a carrier stores it; an unquoted carrier is refused', async () => {
    const { order } = await quotedOrder();
    const bad = await reviewOrder(deps, { orderId: order.id, decision: 'approve', userId: agentId, carrierId: 3 });
    expect(bad.ok).toBe(false);
    const r = await reviewOrder(deps, { orderId: order.id, decision: 'approve', userId: agentId, carrierId: 2 });
    expect(r).toMatchObject({ ok: true, order: { distributionCompanyId: 2, shippingCarrier: 'SERVIENTREGA', shippingCost: 5.38 } });
    expect(r.message).toContain('SERVIENTREGA');
  });

  it('approving without a carrier uses the cheapest quoted one', async () => {
    const { order } = await quotedOrder();
    const r = await reviewOrder(deps, { orderId: order.id, decision: 'approve', userId: agentId });
    expect(r).toMatchObject({ ok: true, order: { distributionCompanyId: 4, shippingCarrier: 'GINTRACOM' } });
  });

  it('WhatsApp: "Aprobar" without carrier (template) asks to choose instead of approving', async () => {
    await approverWindowOpen();
    const { order, conversationId } = await quotedOrder();
    const r = await handleApprovalReply(deps, { fromWaId: AGENT_PHONE, replyId: `approve:${order.id}`, conversationId });
    expect(r?.message).toMatch(/elegir la transportadora/);
    const [o] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(o!.status).toBe('pending_confirmation');

    const done = await handleApprovalReply(deps, { fromWaId: AGENT_PHONE, replyId: `approve:${order.id}:4`, conversationId });
    expect(done).toMatchObject({ ok: true });
    const [after] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(after).toMatchObject({ status: 'confirmed', distributionCompanyId: 4 });
  });
});

describe('runBot engine selection', () => {
  const aiEngine: BotEngine = { handle: vi.fn(async () => ({ action: 'reply' as const, messages: [{ kind: 'text' as const, body: 'Hola desde la IA' }], state: null })) };
  const failingAi: BotEngine = { handle: vi.fn(async () => { throw new Error('429 quota'); }) };

  async function talk(engine: BotEngine, aiSettings?: Record<string, unknown>) {
    if (aiSettings) await db.insert(settings).values({ key: AI_BOT_SETTINGS_KEY, value: aiSettings });
    n += 1;
    const r = await processInboundMessage(db, { ...inbound, wamid: `wamid.SEL${n}_${Date.now()}`, timestamp: new Date() });
    if (r.duplicate) throw new Error();
    return runBot(
      { db, engines: { rules: new RuleBasedBot(), ai: engine }, publisher, enqueueOutgoing },
      { conversationId: r.conversation.id, contactId: r.contact.id, type: 'text', body: 'Hola', payload: null },
    );
  }

  it('test mode: AI only for test numbers', async () => {
    expect((await talk(aiEngine, { mode: 'test', testNumbers: ['593987000111'] })).engine).toBe('ai');
  });

  it('test mode: everyone else gets the rule-based bot', async () => {
    expect((await talk(aiEngine, { mode: 'test', testNumbers: ['593000000000'] })).engine).toBe('rules');
  });

  it('falls back to the rule-based bot when the AI fails', async () => {
    const r = await talk(failingAi, { mode: 'on', testNumbers: [] });
    expect(r.engine).toBe('rules');
    expect(r.action).toBe('reply');
  });
});
