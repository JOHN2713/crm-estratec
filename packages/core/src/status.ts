import { eq, sql } from 'drizzle-orm';
import { messageTemplates, messages, type Db } from '@crm/db';
import { MESSAGE_STATUS_RANK, type MessageStatus } from '@crm/shared';
import type { StatusUpdate, TemplateStatusUpdate } from '@crm/whatsapp';

/** True if moving from `current` to `next` is a forward step (statuses never go backwards). */
export function isStatusAdvance(current: MessageStatus, next: MessageStatus): boolean {
  return MESSAGE_STATUS_RANK[next] > MESSAGE_STATUS_RANK[current];
}

/** Statuses that `next` is allowed to overwrite. */
function statusesBelow(next: MessageStatus): MessageStatus[] {
  return (Object.keys(MESSAGE_STATUS_RANK) as MessageStatus[]).filter((s) => isStatusAdvance(s, next));
}

/**
 * Applies a delivery status from Meta to an outbound message.
 * - status only moves forward (read never goes back to delivered)
 * - per-status timestamps are filled even when the status itself does not change
 * Returns the message row, or null if the wamid is unknown.
 */
export async function applyStatusUpdate(db: Db, s: StatusUpdate) {
  const below = statusesBelow(s.status);
  const advance = below.length
    ? sql`${messages.status} in (${sql.join(below.map((b) => sql`${b}`), sql`, `)})`
    : sql`false`;

  const tsColumn = { sent: 'sentAt', delivered: 'deliveredAt', read: 'readAt', failed: null }[s.status] as
    | 'sentAt'
    | 'deliveredAt'
    | 'readAt'
    | null;

  const [row] = await db
    .update(messages)
    .set({
      status: sql`case when ${advance} then ${s.status}::message_status else ${messages.status} end`,
      ...(tsColumn && { [tsColumn]: sql`coalesce(${messages[tsColumn]}, ${s.timestamp.toISOString()}::timestamptz)` }),
      // reading implies delivery
      ...(s.status === 'read' && {
        deliveredAt: sql`coalesce(${messages.deliveredAt}, ${s.timestamp.toISOString()}::timestamptz)`,
      }),
      ...(s.error && { errorCode: s.error.code, errorTitle: s.error.title }),
    })
    .where(eq(messages.wamid, s.wamid))
    .returning();

  return row ?? null;
}

/** Mirrors a `message_template_status_update` webhook into message_templates. */
export async function applyTemplateStatusUpdate(db: Db, u: TemplateStatusUpdate) {
  const [row] = await db
    .update(messageTemplates)
    .set({ status: u.status, rejectedReason: u.status === 'REJECTED' ? u.reason : null })
    .where(eq(messageTemplates.metaId, u.metaId))
    .returning();
  return row ?? null; // unknown template: the periodic sync will pick it up
}
