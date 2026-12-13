import { and, eq } from 'drizzle-orm';
import { users, type Db } from '@crm/db';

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
