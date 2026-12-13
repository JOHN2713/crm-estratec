import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, users } from '@crm/db';
import { resetDb } from '@crm/db/test';
import { recognizeStaffByPhone } from './staff';

const { db, sql } = createDb();
afterAll(() => sql.end());

const AGENT_PHONE = '593988000333';

beforeEach(async () => {
  await resetDb(db);
  await db.update(users).set({ whatsappPhone: null, isOnline: false, isActive: true });
  await db
    .insert(users)
    .values({ name: 'Ana Asesora', email: 'staff@test.local', whatsappPhone: AGENT_PHONE })
    .onConflictDoUpdate({ target: users.email, set: { whatsappPhone: AGENT_PHONE, isActive: true, isOnline: false } });
});

describe('recognizeStaffByPhone', () => {
  it('returns null for unknown numbers and changes nothing', async () => {
    expect(await recognizeStaffByPhone(db, '593000000000')).toBeNull();
  });

  it('recognizes an agent and brings them online on their first message', async () => {
    const staff = await recognizeStaffByPhone(db, AGENT_PHONE);
    expect(staff).toMatchObject({ name: 'Ana Asesora', wasOffline: true });

    const [u] = await db.select({ isOnline: users.isOnline }).from(users).where(eq(users.whatsappPhone, AGENT_PHONE));
    expect(u!.isOnline).toBe(true);
  });

  it('does not report wasOffline again on later messages', async () => {
    await recognizeStaffByPhone(db, AGENT_PHONE);
    const again = await recognizeStaffByPhone(db, AGENT_PHONE);
    expect(again?.wasOffline).toBe(false);
  });

  it('ignores deactivated users', async () => {
    await db.update(users).set({ isActive: false }).where(eq(users.whatsappPhone, AGENT_PHONE));
    expect(await recognizeStaffByPhone(db, AGENT_PHONE)).toBeNull();
  });
});
