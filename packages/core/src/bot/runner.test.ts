import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityLog, contacts, conversations, createDb, messages, orders, pipelineStages, products, settings, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { parseWebhook, type InboundMessage } from '@crm/whatsapp';
import { processInboundMessage } from '../inbound';
import { RuleBasedBot } from './rule-based';
import { RETURNED_TO_BOT_MARKER, runBot } from './runner';
import type { BotContext, BotResult } from './types';

const { db, sql } = createDb();
afterAll(() => sql.end());

const enqueueOutgoing = vi.fn(async (_id: string) => ({}));
const publisher = { emit: vi.fn(async () => 0) };
const deps = { db, engines: { rules: new RuleBasedBot(), ai: null }, publisher, enqueueOutgoing };

let productId: string;
beforeEach(async () => {
  enqueueOutgoing.mockClear();
  await resetDb(db);
  await db.delete(products);
  for (const [name, order] of [['Lead', 1], ['Interesado', 2], ['Pedido creado', 3]] as const) {
    const [s] = await db.select().from(pipelineStages).where(eq(pipelineStages.name, name));
    if (!s) await db.insert(pipelineStages).values({ name, order });
  }
  const [p] = await db.insert(products).values({ name: 'Reloj Smart X9', price: 29.99, description: 'Resistente al agua' }).returning();
  productId = p!.id;
  await db.update(users).set({ isOnline: false });
});

const base = parseWebhook(JSON.parse(readFileSync(new URL('../../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;
let n = 0;
async function say(m: Partial<InboundMessage>) {
  n += 1;
  const r = await processInboundMessage(db, { ...base, wamid: `wamid.RUN${n}_${Date.now()}`, timestamp: new Date(), ...m });
  if (r.duplicate) throw new Error();
  return runBot(deps, {
    conversationId: r.conversation.id,
    contactId: r.contact.id,
    type: r.message.type,
    body: r.message.body,
    payload: r.message.payload,
  });
}
const button = (replyId: string, title = 'x') =>
  say({ type: 'interactive', body: title, payload: { replyId, interactiveType: 'button_reply' } });

describe('runBot (integration)', () => {
  it('runs a full order: stores bot replies, creates the order, moves the funnel, hands off', async () => {
    expect((await say({ body: 'Hola' })).action).toBe('reply');
    await button(`prod:${productId}`);
    await button(`buy:${productId}`);
    await button('qty:2');
    await say({ body: 'María Pérez' });
    await say({ body: 'Guayaquil' });
    await say({ body: 'Cdla. Kennedy Norte, Mz 5 Villa 10, frente al parque' });
    const last = await button('order:confirm');
    expect(last.action).toBe('handoff');

    const [order] = await db.select().from(orders);
    expect(order).toMatchObject({ productName: 'Reloj Smart X9', quantity: 2, total: 59.98, city: 'Guayaquil', status: 'pending_confirmation' });

    const [contact] = await db
      .select({ name: contacts.name, city: contacts.city, stage: pipelineStages.name })
      .from(contacts)
      .leftJoin(pipelineStages, eq(pipelineStages.id, contacts.pipelineStageId));
    expect(contact).toMatchObject({ name: 'María Pérez', city: 'Guayaquil', stage: 'Pedido creado' });

    const [conv] = await db.select().from(conversations);
    // nobody online → waits in the general queue with the reason visible to agents
    expect(conv).toMatchObject({ botActive: false, status: 'pending', assignedTo: null, botState: null });
    expect(conv!.handoffReason).toContain('Pedido nuevo por confirmar');

    const botMsgs = await db.select().from(messages).where(eq(messages.senderType, 'bot'));
    expect(botMsgs.length).toBeGreaterThanOrEqual(8);
    expect(botMsgs.every((m) => m.status === 'pending')).toBe(true);
    expect(enqueueOutgoing).toHaveBeenCalledTimes(botMsgs.length);
    // last bot message tells the customer they are queued
    const lastBot = botMsgs.sort((a, b) => +a.createdAt - +b.createdAt).at(-1)!;
    expect(lastBot.body).toMatch(/fila/);
  });

  it('assigns an online agent on "asesor" and the bot stops answering', async () => {
    const [agent] = await db
      .insert(users)
      .values({ name: 'Johny', email: 'runner-agent@test.local', isOnline: true })
      .onConflictDoUpdate({ target: users.email, set: { isOnline: true, isActive: true } })
      .returning();

    await say({ body: 'Hola' });
    const r = await say({ body: 'quiero hablar con un asesor' });
    expect(r.action).toBe('handoff');
    const [conv] = await db.select().from(conversations);
    expect(conv).toMatchObject({ assignedTo: agent!.id, status: 'open', botActive: false });

    enqueueOutgoing.mockClear();
    const after = await say({ body: 'hola?' });
    expect(after.action).toBe('noop'); // bot no longer answers
    expect(enqueueOutgoing).not.toHaveBeenCalled();
  });

  it('after an agent returns the chat, the AI sees a marker and is told the old handoff request was handled', async () => {
    const seen: BotContext[] = [];
    const ai = {
      handle: async (ctx: BotContext): Promise<BotResult> => {
        seen.push(ctx);
        return /asesor/.test(ctx.message.text ?? '')
          ? { action: 'handoff', reason: 'Pidió un asesor', messages: [{ kind: 'text', body: 'Te paso con un asesor' }] }
          : { action: 'reply', messages: [{ kind: 'text', body: 'Claro, cuesta $29.99' }] };
      },
    };
    await db
      .insert(settings)
      .values({ key: 'ai_bot', value: { mode: 'on', testNumbers: [], businessInfo: '' } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { mode: 'on', testNumbers: [], businessInfo: '' } } });
    const aiDeps = { ...deps, engines: { rules: new RuleBasedBot(), ai } };
    const sayAi = async (body: string) => {
      n += 1;
      const r = await processInboundMessage(db, { ...base, wamid: `wamid.RUNAI${n}_${Date.now()}`, timestamp: new Date(), body });
      if (r.duplicate) throw new Error();
      return runBot(aiDeps, { conversationId: r.conversation.id, contactId: r.contact.id, type: 'text', body, payload: null });
    };

    expect((await sayAi('quiero hablar con un asesor')).action).toBe('handoff');
    expect(seen[0]!.returnedByAgent).toBe(false);

    // agent gives the chat back (same as POST /api/conversations/:id/return-to-bot)
    const [conv] = await db.select().from(conversations);
    await db.update(conversations).set({ botActive: true, status: 'bot', assignedTo: null }).where(eq(conversations.id, conv!.id));
    await db.insert(activityLog).values({ entityType: 'conversation', entityId: conv!.id, action: 'conversation.returned_to_bot', actorType: 'user' });
    await new Promise((r) => setTimeout(r, 5));

    expect((await sayAi('cuánto cuesta el reloj?')).action).toBe('reply');
    const ctx = seen[1]!;
    expect(ctx.returnedByAgent).toBe(true);
    const texts = ctx.history!.map((t) => t.text);
    const marker = texts.indexOf(RETURNED_TO_BOT_MARKER);
    expect(marker).toBeGreaterThan(texts.indexOf('quiero hablar con un asesor'));
    expect(marker).toBe(texts.length - 2); // right before the new customer message
    expect(texts.at(-1)).toBe('cuánto cuesta el reloj?');
  });
});
