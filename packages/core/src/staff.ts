import { and, count, desc, eq, gt, isNull } from 'drizzle-orm';
import { conversations, messages, users, type Db } from '@crm/db';

export interface StaffMember {
  id: string;
  name: string;
  /** true when this message just brought them online (they were offline before) */
  wasOffline: boolean;
}

/**
 * If `waId` belongs to an active CRM user, returns them and marks them online:
 * a message from an agent's own WhatsApp means "I'm working", so they can receive
 * assignments right away. Staff never enter the sales-bot flow (the caller skips it).
 */
export async function recognizeStaffByPhone(db: Db, waId: string): Promise<StaffMember | null> {
  const [u] = await db
    .select({ id: users.id, name: users.name, isOnline: users.isOnline })
    .from(users)
    .where(and(eq(users.whatsappPhone, waId), eq(users.isActive, true)));
  if (!u) return null;
  if (!u.isOnline) await db.update(users).set({ isOnline: true }).where(eq(users.id, u.id));
  return { id: u.id, name: u.name, wasOffline: !u.isOnline };
}

/** Minimum gap between two automatic status replies to the same agent. */
export const STAFF_STATUS_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * Status reply for an agent who writes to the business number while already online
 * ("¿tienes clientes para mí?"). Returns null when we already answered within the
 * cooldown, so a burst of messages gets a single reply.
 */
export async function staffStatusReply(
  db: Db,
  staff: { id: string; name: string },
  agentConversationId: string,
  opts: { webUrl?: string; now?: Date } = {},
): Promise<string | null> {
  const now = opts.now ?? new Date();
  const [recent] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, agentConversationId),
        eq(messages.senderType, 'system'),
        gt(messages.createdAt, new Date(now.getTime() - STAFF_STATUS_COOLDOWN_MS)),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (recent) return null;

  const [[mine], [queue]] = await Promise.all([
    db
      .select({ n: count() })
      .from(conversations)
      .where(and(eq(conversations.assignedTo, staff.id), eq(conversations.status, 'open'))),
    db
      .select({ n: count() })
      .from(conversations)
      .where(and(eq(conversations.status, 'pending'), isNull(conversations.assignedTo))),
  ]);
  const open = mine?.n ?? 0;
  const waiting = queue?.n ?? 0;

  const lines = [
    `✅ Hola ${staff.name}, estás *en línea*.`,
    open
      ? `💬 Tienes ${open} chat${open === 1 ? '' : 's'} abierto${open === 1 ? '' : 's'} asignado${open === 1 ? '' : 's'}.`
      : '💬 No tienes chats abiertos asignados.',
    waiting
      ? `⏳ Hay ${waiting} cliente${waiting === 1 ? '' : 's'} esperando en la fila.`
      : 'Cuando un cliente pida un asesor te aviso por aquí.',
    ...(opts.webUrl && (open || waiting) ? ['', `👉 ${opts.webUrl}/inbox`] : []),
  ];
  return lines.join('\n');
}
