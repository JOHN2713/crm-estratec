import type { OutgoingContent } from '@crm/whatsapp';

/**
 * Swappable bot engine: RuleBasedBot now, AiSalesBot (LLM + RAG + tools) later.
 * Engines are pure decision makers: they never touch the DB or Meta. The runner
 * persists state, sends messages through the outgoing queue and applies effects.
 */

/** Anything the bot can send. Same shape the outgoing queue understands. */
export type OutgoingMessage = OutgoingContent;

export interface BotProduct {
  id: string;
  name: string;
  description: string | null;
  price: number;
  imageKey: string | null;
  imageMime: string | null;
}

/** Persisted in conversations.bot_state between messages. */
export interface BotState {
  step:
    | 'menu'
    | 'browsing'
    | 'product'
    | 'order_qty'
    | 'order_name'
    | 'order_city'
    | 'order_address'
    | 'order_confirm';
  /** product being viewed / ordered */
  productId?: string;
  /** catalog page being browsed */
  page?: number;
  order?: { quantity?: number; customerName?: string; city?: string; address?: string };
  /** consecutive messages the bot did not understand */
  misunderstood: number;
}

export interface BotContext {
  conversationId: string;
  contactId: string;
  /** best known name (edited name or WhatsApp profile name) */
  contactName: string | null;
  message: {
    type: string;
    text: string | null;
    /** id of a pressed interactive button / list row, if any */
    replyId: string | null;
  };
  /** null on the first bot turn of the conversation */
  state: BotState | null;
  products: BotProduct[];
  businessName: string;
  now: Date;
  /** recent conversation, oldest first, ending with the current customer message (AI engines) */
  history?: ChatTurn[];
  /** ad campaign the customer came from, if known */
  campaign?: BotCampaign | null;
  /** free-text business facts for the AI (shipping times, policies…) */
  businessInfo?: string | null;
  /** an agent handled the chat and gave it back to the bot (history carries a marker at that point) */
  returnedByAgent?: boolean;
}

export interface ChatTurn {
  role: 'customer' | 'business';
  text: string;
}

export interface BotCampaign {
  name: string;
  source: 'meta' | 'tiktok' | 'other';
  angle: string | null;
  productId: string | null;
  productName: string | null;
  adHeadline: string | null;
}

export type BotEffect =
  | {
      type: 'create_order';
      productId: string;
      quantity: number;
      customerName: string;
      city: string;
      address: string;
      province?: string | null;
      notes?: string | null;
    }
  /** move the contact forward in the funnel (never backwards) */
  | { type: 'advance_stage'; stage: 'Interesado' | 'Pedido creado' };

type WithState = {
  /** new state to persist; null clears it; undefined keeps the current one */
  state?: BotState | null;
  effects?: BotEffect[];
};

export type BotResult =
  | ({ action: 'reply'; messages: OutgoingMessage[] } & WithState)
  | ({ action: 'handoff'; reason: string; messages?: OutgoingMessage[] } & WithState)
  | ({ action: 'noop' } & WithState);

export interface BotEngine {
  handle(ctx: BotContext): Promise<BotResult>;
}
