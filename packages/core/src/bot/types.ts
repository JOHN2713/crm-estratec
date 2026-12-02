/** Swappable bot engine: RuleBasedBot now (Phase 3), AiSalesBot later. */

export type OutgoingMessage =
  | { type: 'text'; body: string }
  | { type: 'buttons'; body: string; buttons: { id: string; title: string }[] }
  | {
      type: 'list';
      body: string;
      buttonText: string;
      sections: { title: string; rows: { id: string; title: string; description?: string }[] }[];
    };

export interface BotContext {
  conversationId: string;
  contactId: string;
  contactName: string | null;
  message: {
    type: string;
    text: string | null;
    /** id of a pressed interactive button / list row, if any */
    replyId: string | null;
  };
  /** consecutive messages the bot did not understand */
  misunderstoodCount: number;
  now: Date;
}

export type BotResult =
  | { action: 'reply'; messages: OutgoingMessage[] }
  | { action: 'handoff'; reason: string; messages?: OutgoingMessage[] }
  | { action: 'noop' };

export interface BotEngine {
  handle(ctx: BotContext): Promise<BotResult>;
}
