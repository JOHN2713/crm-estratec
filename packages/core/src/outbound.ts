import { eq } from 'drizzle-orm';
import { activityLog, contacts, conversations, messages, type Db } from '@crm/db';
import { messageTypeFor, type OutgoingContent } from '@crm/whatsapp';
import { isWindowOpen } from './window';

export type OutboundSender =
  | { type: 'agent'; userId: string }
  | { type: 'bot' }
  | { type: 'system' };

export class OutboundRejectedError extends Error {
  constructor(
    readonly reason: 'window_closed' | 'conversation_closed' | 'contact_blocked' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'OutboundRejectedError';
  }
}

export interface CreateOutboundInput {
  conversationId: string;
  content: OutgoingContent;
  sender: OutboundSender;
  /** text shown in the inbox (e.g. rendered template); defaults from content */
  displayBody?: string | null;
  replyToWamid?: string | null;
  templateName?: string | null;
  now?: Date;
}

function defaultBody(c: OutgoingContent): string | null {
  switch (c.kind) {
    case 'text':
      return c.body;
    case 'media':
      return c.caption ?? null;
    case 'buttons':
    case 'list':
      return c.body;
    case 'reaction':
      return c.emoji;
    case 'template':
      return null;
  }
}

/**
 * Validates and records an outgoing message as `pending`. The caller then enqueues it
 * in the `outgoing` queue (the only path that talks to Meta).
 *
 * Hard 24h rule: free-form content is rejected outside the customer service window;
 * only templates may be sent then.
 */
export async function createOutboundMessage(db: Db, input: CreateOutboundInput) {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ conversation: conversations, contact: contacts })
      .from(conversations)
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .where(eq(conversations.id, input.conversationId))
      .for('update', { of: conversations });

    if (!row) throw new OutboundRejectedError('not_found', 'Conversación no encontrada');
    const { conversation, contact } = row;

    if (contact.blocked) throw new OutboundRejectedError('contact_blocked', 'El contacto está bloqueado');
    if (conversation.status === 'closed') {
      throw new OutboundRejectedError('conversation_closed', 'La conversación está cerrada');
    }
    if (input.content.kind !== 'template' && !isWindowOpen(conversation.windowExpiresAt, now)) {
      throw new OutboundRejectedError(
        'window_closed',
        'Pasaron más de 24 h desde el último mensaje del cliente: solo puedes enviar una plantilla aprobada',
      );
    }

    const c = input.content;
    const [message] = await tx
      .insert(messages)
      .values({
        conversationId: conversation.id,
        contactId: contact.id,
        direction: 'outbound',
        senderType: input.sender.type,
        senderUserId: input.sender.type === 'agent' ? input.sender.userId : null,
        type: messageTypeFor(c),
        body: input.displayBody ?? defaultBody(c),
        payload: c,
        mediaPath: c.kind === 'media' ? (c.storageKey ?? null) : null,
        mediaMime: c.kind === 'media' ? (c.mime ?? null) : null,
        replyToWamid: input.replyToWamid ?? (c.kind === 'reaction' ? c.messageWamid : null),
        templateName: c.kind === 'template' ? c.name : (input.templateName ?? null),
        status: 'pending',
        createdAt: now,
      })
      .returning();

    // An agent replying takes over the chat: the bot stops and the agent owns it.
    const takeOver = input.sender.type === 'agent' && (conversation.botActive || !conversation.assignedTo);
    const [updated] = await tx
      .update(conversations)
      .set({
        lastMessageAt: now,
        ...(input.sender.type === 'agent' && { unreadCount: 0 }),
        ...(takeOver && {
          botActive: false,
          status: 'open' as const,
          assignedTo: conversation.assignedTo ?? (input.sender as { userId: string }).userId,
        }),
      })
      .where(eq(conversations.id, conversation.id))
      .returning();

    if (takeOver) {
      await tx.insert(activityLog).values({
        entityType: 'conversation',
        entityId: conversation.id,
        action: 'conversation.taken_over',
        actorType: 'user',
        actorId: (input.sender as { userId: string }).userId,
        data: { previousStatus: conversation.status, botWasActive: conversation.botActive },
      });
    }

    if (c.kind === 'template') {
      await tx.insert(activityLog).values({
        entityType: 'conversation',
        entityId: conversation.id,
        action: 'template.sent',
        actorType: input.sender.type === 'agent' ? 'user' : input.sender.type,
        actorId: input.sender.type === 'agent' ? input.sender.userId : null,
        data: { template: c.name, language: c.language, messageId: message!.id },
      });
    }

    return { message: message!, conversation: updated!, contact };
  });
}

/** Meta accepted the message: store its wamid. Status webhooks take it from here. */
export async function markOutboundAccepted(db: Db, messageId: string, wamid: string, now = new Date()) {
  const [row] = await db
    .update(messages)
    .set({ wamid, status: 'sent', sentAt: now })
    .where(eq(messages.id, messageId))
    .returning();
  return row ?? null;
}

/** Final failure (non-retryable, or retries exhausted). */
export async function markOutboundFailed(db: Db, messageId: string, error: { code: number | null; title: string }) {
  const [row] = await db
    .update(messages)
    .set({ status: 'failed', errorCode: error.code, errorTitle: error.title })
    .where(eq(messages.id, messageId))
    .returning();

  // 131026: the number cannot receive messages (no WhatsApp, old app, blocked us...)
  if (row && error.code === 131026) {
    await db.insert(activityLog).values({
      entityType: 'contact',
      entityId: row.contactId,
      action: 'contact.undeliverable',
      actorType: 'system',
      data: { messageId, code: error.code, title: error.title },
    });
  }
  return row ?? null;
}
