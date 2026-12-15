import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { activityLog, contacts, conversations, messages, settings, type Db } from '@crm/db';
import { SOCKET_EVENTS, type Publisher } from '@crm/shared';
import { handoffConversation } from '../assignment';
import { attributeCampaign } from '../campaigns';
import { activeProducts, advanceStage, createOrder } from '../commerce';
import { notifyAssignedAgent } from '../agent-alerts';
import { isWithinBusinessHours, type BusinessHours } from '../hours';
import { createOutboundMessage } from '../outbound';
import { loadAiBotSettings, shouldUseAi } from './ai-settings';
import type { BotContext, BotEngine, BotResult, BotState, ChatTurn, OutgoingMessage } from './types';

export interface BotRunnerDeps {
  db: Db;
  engines: {
    /** always available */
    rules: BotEngine;
    /** null when no LLM is configured; `available()` lets it decide per message (key set in the panel) */
    ai: (BotEngine & { available?: () => Promise<boolean> }) | null;
  };
  publisher: Publisher;
  /** puts a pending outbound message in the `outgoing` queue */
  enqueueOutgoing: (messageId: string) => Promise<unknown>;
  /** called for every order the bot registers (e.g. ask agents to approve it) */
  onOrderCreated?: (orderId: string) => Promise<unknown>;
  /** reports AI failures that were absorbed by the rule-based fallback */
  onAiError?: (err: unknown) => void;
  /** reports failures of the agent WhatsApp heads-up (best-effort notification) */
  onNotifyError?: (err: unknown) => void;
  /** public web URL: included as a deep link in agent notifications */
  webUrl?: string;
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

const MEDIA_LABEL: Record<string, string> = {
  image: 'una foto',
  video: 'un video',
  audio: 'un audio',
  document: 'un documento',
  sticker: 'un sticker',
};

/** How a stored message reads in the AI's transcript. */
function messageAsText(m: { type: string; body: string | null; payload: unknown; direction: string }): string {
  if (MEDIA_LABEL[m.type]) {
    const who = m.direction === 'inbound' ? 'El cliente envió' : 'Enviamos';
    return `[${who} ${MEDIA_LABEL[m.type]}]${m.body ? ` ${m.body}` : ''}`;
  }
  if (m.type === 'location') {
    const p = (m.payload ?? {}) as { latitude?: number; longitude?: number; name?: string; address?: string };
    return `[Ubicación compartida: ${[p.name, p.address].filter(Boolean).join(', ') || `${p.latitude}, ${p.longitude}`}]`;
  }
  return m.body ?? '';
}

/** Marker placed in the AI transcript where an agent gave the chat back to the bot. */
export const RETURNED_TO_BOT_MARKER =
  '[Aviso interno: un asesor ya atendió esta conversación y se la devolvió al asistente virtual]';

async function loadHistory(db: Db, conversationId: string): Promise<{ history: ChatTurn[]; returnedByAgent: boolean }> {
  const [rows, [returned]] = await Promise.all([
    db
      .select({
        direction: messages.direction,
        type: messages.type,
        body: messages.body,
        payload: messages.payload,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), ne(messages.status, 'failed'), ne(messages.type, 'reaction')))
      .orderBy(desc(messages.createdAt))
      .limit(40),
    db
      .select({ at: activityLog.createdAt })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityType, 'conversation'),
          eq(activityLog.entityId, conversationId),
          eq(activityLog.action, 'conversation.returned_to_bot'),
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(1),
  ]);
  const history: ChatTurn[] = [];
  let markerPlaced = false;
  for (const m of rows.reverse()) {
    // Without this marker the AI re-reads an old "quiero un asesor" and hands off again.
    if (returned && !markerPlaced && m.createdAt > returned.at) {
      history.push({ role: 'business', text: RETURNED_TO_BOT_MARKER });
      markerPlaced = true;
    }
    const text = messageAsText(m);
    if (text.trim()) history.push({ role: m.direction === 'inbound' ? 'customer' : 'business', text });
  }
  return { history, returnedByAgent: markerPlaced };
}

/**
 * Runs the bot for one inbound message and applies its decision:
 * effects (orders, funnel) → replies through the outgoing queue → state / handoff.
 */
export async function runBot(deps: BotRunnerDeps, inbound: InboundForBot): Promise<BotResult & { engine: 'ai' | 'rules' }> {
  const { db, publisher } = deps;
  const now = deps.now?.() ?? new Date();

  const [row] = await db
    .select({ conversation: conversations, contact: contacts })
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(eq(conversations.id, inbound.conversationId));
  if (!row || !row.conversation.botActive) return { action: 'noop', engine: 'rules' };
  const { conversation, contact } = row;

  const [products, cfg, aiCfg] = await Promise.all([activeProducts(db), loadSettings(db), loadAiBotSettings(db)]);
  const payload = (inbound.payload ?? {}) as { replyId?: string | null };
  const ai = deps.engines.ai;
  const useAi = !!ai && shouldUseAi(aiCfg, contact.waId) && (ai.available ? await ai.available() : true);

  const ctx: BotContext = {
    conversationId: conversation.id,
    contactId: contact.id,
    contactName: contact.name ?? contact.profileName,
    message: { type: inbound.type, text: inbound.body, replyId: payload.replyId ?? null },
    state: (conversation.botState as BotState | null) ?? null,
    products,
    businessName: cfg.businessName,
    now,
  };

  let engine: 'ai' | 'rules' = 'rules';
  let result: BotResult;
  if (useAi) {
    try {
      const [{ history, returnedByAgent }, campaign] = await Promise.all([
        loadHistory(db, conversation.id),
        attributeCampaign(db, contact.id, { text: null, referral: null }),
      ]);
      result = await ai!.handle({ ...ctx, state: null, history, returnedByAgent, campaign, businessInfo: aiCfg.businessInfo });
      engine = 'ai';
    } catch (err) {
      // quota exhausted, provider down…: the customer still gets an answer
      deps.onAiError?.(err);
      await db.insert(activityLog).values({
        entityType: 'conversation',
        entityId: conversation.id,
        action: 'bot.ai_fallback',
        actorType: 'system',
        data: { error: err instanceof Error ? err.message.slice(0, 300) : String(err) },
      });
      result = await deps.engines.rules.handle({ ...ctx, state: null });
    }
  } else {
    result = await deps.engines.rules.handle(ctx);
  }

  // 1) side effects first: never tell the customer "order registered" if it was not
  for (const effect of result.effects ?? []) {
    if (effect.type === 'create_order') {
      const order = await createOrder(db, {
        contactId: contact.id,
        conversationId: conversation.id,
        productId: effect.productId,
        quantity: effect.quantity,
        customerName: effect.customerName,
        province: effect.province ?? null,
        city: effect.city,
        address: effect.address,
        notes: effect.notes ?? null,
        createdBy: { type: 'bot' },
      });
      await deps.onOrderCreated?.(order.id);
    } else if (effect.type === 'advance_stage') {
      await advanceStage(db, contact.id, effect.stage);
    }
  }

  // 2) replies — fresh timestamp per message so the inbox shows them in order
  const send = async (content: OutgoingMessage) => {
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
      try {
        await notifyAssignedAgent(
          { db, publisher, enqueueOutgoing: deps.enqueueOutgoing, webUrl: deps.webUrl },
          conversation.id,
          assignedTo,
        );
      } catch (err) {
        deps.onNotifyError?.(err);
      }
    }
  } else if (result.state !== undefined) {
    await db.update(conversations).set({ botState: result.state }).where(eq(conversations.id, conversation.id));
  }

  const [updated] = await db.select().from(conversations).where(eq(conversations.id, conversation.id));
  await publisher.emit(SOCKET_EVENTS.conversationUpdated, { conversation: updated }, { userId: updated?.assignedTo });
  return { ...result, engine };
}
