import { eq } from 'drizzle-orm';
import { settings, type Db } from '@crm/db';

export const AI_BOT_SETTINGS_KEY = 'ai_bot';

export interface AiBotSettings {
  /**
   * off: rule-based bot for everyone
   * test: AI only for `testNumbers` (free tiers may use data for training — never real customers)
   * on: AI for everyone (use a paid, no-training plan)
   */
  mode: 'off' | 'test' | 'on';
  testNumbers: string[];
  /** facts the AI may use: delivery times, coverage, warranty, returns… */
  businessInfo: string;
}

export const DEFAULT_AI_BOT_SETTINGS: AiBotSettings = {
  mode: 'test',
  testNumbers: [],
  businessInfo:
    'Envío a todo Ecuador. Pago contra entrega: el cliente paga en efectivo al recibir. Un asesor confirma cada pedido por WhatsApp antes de enviarlo.',
};

export async function loadAiBotSettings(db: Db): Promise<AiBotSettings> {
  const [row] = await db.select().from(settings).where(eq(settings.key, AI_BOT_SETTINGS_KEY));
  return { ...DEFAULT_AI_BOT_SETTINGS, ...((row?.value as Partial<AiBotSettings> | undefined) ?? {}) };
}

export function shouldUseAi(s: AiBotSettings, waId: string): boolean {
  if (s.mode === 'on') return true;
  if (s.mode === 'test') return s.testNumbers.includes(waId);
  return false;
}
