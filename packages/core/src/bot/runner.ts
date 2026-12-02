import { eq, inArray } from 'drizzle-orm';
import { contacts, conversations, settings, type Db } from '@crm/db';
import { SOCKET_EVENTS, type Publisher } from '@crm/shared';
import { handoffConversation } from '../assignment';
import { activeProducts, advanceStage, createOrder } from '../commerce';
import { isWithinBusinessHours, type BusinessHours } from '../hours';
import { createOutboundMessage } from '../outbound';
import type { BotEngine, BotResult, BotState, OutgoingMessage } from './types';

export interface BotRunnerDeps {
  db: Db;
  engine: BotEngine;
  publisher: Publisher;
  /** puts a pending outbound message in the `outgoing` queue */
  enqueueOutgoing: (messageId: string) => Promise<unknown>;
  now?: () => Date;
}

export interface InboundForBot {
  conversationId: string;
  contactId: string;
  type: string;
  body: string | null;
  payload: unknown;
}

const DEFAULT_BUSINESS_NAME = 'Estratec';
const BUSY_MESSAGE =
  'Todos nuestros asesores están ocupados en este momento 🙏 Ya estás en la fila y te escribiremos lo antes posible.';

async function loadSettings(db: Db) {
  const rows = await db
    .select()
    .from(settings)
    .where(inArray(settings.key, ['business_hours', 'out_of_hours_message', 'business_name']));
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  return {
    hours: (get('business_hours') as BusinessHours | undefined) ?? null,
    outOfHoursMessage: (get('out_of_hours_message') as string | undefined) ?? null,
    businessName: (get('business_name') as string | undefined) ?? DEFAULT_BUSINESS_NAME,
  };
}

/**
 * Runs the bot for one inbound message and applies its decision:
 * effects (orders, funnel) → replies through the outgoing queue → state / handoff.
 */
export async function runBot(deps: BotRunnerDeps, inbound: InboundForBot): Promise<BotResult> {
  const { db, engine, publisher } = deps;
  const now = deps.now?.() ?? new Date();

  const [row] = await db
    .select({ conversation: conversations, contact: contacts })
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(eq(conversations.id, inbound.conversationId));
  if (!row || !row.conversation.botActive) return { action: 'noop' };
  const { conversation, contact } = row;

  const [products, cfg] = await Promise.all([activeProducts(db), loadSettings(db)]);
  const payload = (inbound.payload ?? {}) as { replyId?: string | null };

  const result = await engine.handle({
    conversationId: conversation.id,
    contactId: contact.id,
    contactName: contact.name ?? contact.profileName,
    message: { type: inbound.type, text: inbound.body, replyId: payload.replyId ?? null },
    state: (conversation.botState as BotState | null) ?? null,
    products,
    businessName: cfg.businessName,
    now,
  });

  // 1) side effects first: never tell the customer "order registered" if it was not
  for (const effect of result.effects ?? []) {
    if (effect.type === 'create_order') {
      await createOrder(db, {
        contactId: contact.id,
        conversationId: conversation.id,
        productId: effect.productId,
        quantity: effect.quantity,
        customerName: effect.customerName,
        city: effect.city,
        address: effect.address,
        createdBy: { type: 'bot' },
      });
    } else if (effect.type === 'advance_stage') {
      await advanceStage(db, contact.id, effect.stage);
    }
  }

  // 2) replies
  const send = async (content: OutgoingMessage) => {
    // fresh timestamp per message so the inbox shows replies in the order they were sent
    const { message } = await createOutboundMessage(db, {
      conversationId: conversation.id,
      content,
      sender: { type: 'bot' },
      now: deps.now?.() ?? new Date(),
    });
    await deps.enqueueOutgoing(message.id);
    await publisher.emit(SOCKET_EVENTS.messageNew, { message, conversationId: conversation.id });
  };
  if (result.action !== 'noop') {
    for (const m of result.messages ?? []) await send(m);
  }

  // 3) state / handoff
  if (result.action === 'handoff') {
    const { assignedTo } = await handoffConversation(db, conversation.id, result.reason);
    if (!assignedTo) {
      const inHours = isWithinBusinessHours(cfg.hours, now);
      await send({ kind: 'text', body: inHours ? BUSY_MESSAGE : (cfg.outOfHoursMessage ?? BUSY_MESSAGE) });
    } else {
      await publisher.emit(SOCKET_EVENTS.conversationAssigned, { conversationId: conversation.id, userId: assignedTo }, { userId: assignedTo });
    }
  } else if (result.state !== undefined) {
    await db.update(conversations).set({ botState: result.state }).where(eq(conversations.id, conversation.id));
  }

  const [updated] = await db.select().from(conversations).where(eq(conversations.id, conversation.id));
  await publisher.emit(SOCKET_EVENTS.conversationUpdated, { conversation: updated }, { userId: updated?.assignedTo });
  return result;
}
