import { eq } from 'drizzle-orm';
import { settings, type Db } from '@crm/db';
import type { MetaTemplate } from '@crm/whatsapp';
import { upsertTemplates } from './templates';

export const WHATSAPP_HEALTH_KEY = 'whatsapp_health';

export interface WhatsAppHealth {
  ok: boolean;
  code: number | null;
  title: string | null;
  at: string;
}

/** Persists the last known state of the Meta connection (shown to admins). */
export async function setWhatsAppHealth(db: Db, health: Omit<WhatsAppHealth, 'at'>) {
  const value: WhatsAppHealth = { ...health, at: new Date().toISOString() };
  await db
    .insert(settings)
    .values({ key: WHATSAPP_HEALTH_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
  return value;
}

export async function getWhatsAppHealth(db: Db): Promise<WhatsAppHealth | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, WHATSAPP_HEALTH_KEY));
  return (row?.value as WhatsAppHealth | undefined) ?? null;
}

/** Pulls every template from Meta and mirrors it locally. */
export async function syncTemplates(db: Db, client: { listTemplates(): Promise<MetaTemplate[]> }) {
  const templates = await client.listTemplates();
  const stored = await upsertTemplates(db, templates);
  return { fetched: templates.length, stored };
}
