import { and, eq, ne, sql, TransactionRollbackError } from 'drizzle-orm';
import { contacts, conversations, messages, type Db } from '@crm/db';
import type { InboundMessage } from '@crm/whatsapp';
import { computeWindowExpiry } from './window';

type Contact = typeof contacts.$inferSelect;
type Conversation = typeof conversations.$inferSelect;
type Message = typeof messages.$inferSelect;

export type InboundResult =
  | { duplicate: true }
  | {
      duplicate: false;
      contact: Contact;
      conversation: Conversation;
      message: Message;
      conversationCreated: boolean;
    };

const later = (a: Date | null, b: Date) => (a && a > b ? a : b);

/**
 * Persists one inbound WhatsApp message (idempotent on wamid):
 * upsert contact → find/create open conversation → insert message → update window.
 */
export async function processInboundMessage(db: Db, msg: InboundMessage): Promise<InboundResult> {
  return db.transaction(async (tx) => {
    // Cheap idempotency check first; ON CONFLICT below still guards against races.
    const [dup] = await tx.select({ id: messages.id }).from(messages).where(eq(messages.wamid, msg.wamid));
    if (dup) return { duplicate: true } as const;

    const fromAd = msg.referral != null;

    // Upsert contact. The row lock taken here also serializes concurrent messages
    // from the same contact, so only one conversation gets created.
    const [contact] = await tx
      .insert(contacts)
      .values({
        waId: msg.from,
        phone: `+${msg.from}`,
        profileName: msg.profileName,
        lastInboundAt: msg.timestamp,
        source: fromAd ? 'ctwa_ad' : 'organic',
        referral: msg.referral,
        pipelineStageId: sql`(select id from pipeline_stages order by "order" asc limit 1)`,
      })
      .onConflictDoUpdate({
        target: contacts.waId,
        set: {
          profileName: sql`coalesce(excluded.profile_name, ${contacts.profileName})`,
          lastInboundAt: sql`greatest(${contacts.lastInboundAt}, excluded.last_inbound_at)`,
          ...(fromAd && { referral: sql`excluded.referral`, source: 'ctwa_ad' as const }),
        },
      })
      .returning();
    if (!contact) throw new Error('contact upsert returned nothing');

    let [conversation] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.contactId, contact.id), ne(conversations.status, 'closed')))
      .for('update');

    let conversationCreated = false;
    if (!conversation) {
      [conversation] = await tx
        .insert(conversations)
        .values({ contactId: contact.id, status: 'bot', botActive: true })
        .returning();
      conversationCreated = true;
    }
    if (!conversation) throw new Error('conversation create returned nothing');

    const [message] = await tx
      .insert(messages)
      .values({
        conversationId: conversation.id,
        contactId: contact.id,
        wamid: msg.wamid,
        direction: 'inbound',
        senderType: 'contact',
        type: msg.type,
        body: msg.body,
        payload: msg.payload,
        mediaId: msg.media?.id ?? null,
        mediaMime: msg.media?.mime ?? null,
        mediaSha256: msg.media?.sha256 ?? null,
        replyToWamid: msg.replyToWamid,
        status: 'received',
        raw: msg.raw,
        sentAt: msg.timestamp,
        createdAt: msg.timestamp,
      })
      .onConflictDoNothing({ target: messages.wamid })
      .returning();

    if (!message) {
      // Lost a race with a concurrent insert of the same wamid: undo contact/conversation changes.
      tx.rollback();
    }

    // The 24h window counts from the customer's latest message. Messages can arrive
    // out of order, so never move timestamps backwards.
    const lastInboundAt = later(conversation.lastInboundAt, msg.timestamp);
    const [updated] = await tx
      .update(conversations)
      .set({
        lastInboundAt,
        lastMessageAt: later(conversation.lastMessageAt, msg.timestamp),
        windowExpiresAt: computeWindowExpiry(lastInboundAt),
        // While the bot handles the chat, agents are not "behind" on it.
        unreadCount: conversation.botActive ? conversation.unreadCount : sql`${conversations.unreadCount} + 1`,
      })
      .where(eq(conversations.id, conversation.id))
      .returning();

    return {
      duplicate: false as const,
      contact,
      conversation: updated!,
      message: message!,
      conversationCreated,
    };
  }).catch((err: unknown) => {
    if (err instanceof TransactionRollbackError) return { duplicate: true } as const;
    throw err;
  });
}
