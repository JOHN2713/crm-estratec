import { sql } from 'drizzle-orm';
import { messageTemplates, type Db } from '@crm/db';
import type { MetaTemplate, TemplateComponentParams } from '@crm/whatsapp';

interface RawComponent {
  type?: string;
  format?: string;
  text?: string;
  buttons?: { type?: string; text?: string; url?: string }[];
}

export interface TemplateVariables {
  header: string[];
  body: string[];
  /** true when placeholders are named ({{customer_name}}) instead of positional ({{1}}) */
  named: boolean;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

function placeholders(text: string | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  for (const m of text.matchAll(PLACEHOLDER)) seen.add(m[1]!);
  return [...seen];
}

const asComponents = (c: unknown): RawComponent[] => (Array.isArray(c) ? (c as RawComponent[]) : []);

/** Lists the variables an agent must fill to send a template. */
export function templateVariables(components: unknown): TemplateVariables {
  const comps = asComponents(components);
  const header = comps.find((c) => c.type?.toUpperCase() === 'HEADER' && (c.format ?? 'TEXT').toUpperCase() === 'TEXT');
  const body = comps.find((c) => c.type?.toUpperCase() === 'BODY');
  const vars = { header: placeholders(header?.text), body: placeholders(body?.text) };
  const named = [...vars.header, ...vars.body].some((v) => !/^\d+$/.test(v));
  return { ...vars, named };
}

export type TemplateValues = { header?: Record<string, string>; body?: Record<string, string> };

export class TemplateVariablesError extends Error {
  constructor(readonly missing: string[]) {
    super(`Faltan variables de la plantilla: ${missing.join(', ')}`);
    this.name = 'TemplateVariablesError';
  }
}

/** Builds Meta's `components` parameters from the agent's values. Throws if a variable is empty. */
export function buildTemplateComponents(components: unknown, values: TemplateValues): TemplateComponentParams[] {
  const vars = templateVariables(components);
  const missing: string[] = [];
  const params = (names: string[], vals: Record<string, string> = {}, section: string) =>
    names.map((name) => {
      const text = vals[name]?.trim() ?? '';
      if (!text) missing.push(`${section} {{${name}}}`);
      return { type: 'text' as const, text, ...(vars.named && { parameter_name: name }) };
    });

  const out: TemplateComponentParams[] = [];
  if (vars.header.length) out.push({ type: 'header', parameters: params(vars.header, values.header, 'encabezado') });
  if (vars.body.length) out.push({ type: 'body', parameters: params(vars.body, values.body, 'cuerpo') });
  if (missing.length) throw new TemplateVariablesError(missing);
  return out;
}

/** Plain-text rendering used as the message body shown in the inbox. */
export function renderTemplateText(components: unknown, values: TemplateValues = {}): string {
  const fill = (text: string, vals: Record<string, string> = {}) =>
    text.replace(PLACEHOLDER, (_m, name: string) => vals[name] ?? `{{${name}}}`);
  const parts: string[] = [];
  for (const c of asComponents(components)) {
    const type = c.type?.toUpperCase();
    if (type === 'HEADER' && c.text) parts.push(`*${fill(c.text, values.header)}*`);
    else if (type === 'BODY' && c.text) parts.push(fill(c.text, values.body));
    else if (type === 'FOOTER' && c.text) parts.push(`_${c.text}_`);
    else if (type === 'BUTTONS' && c.buttons?.length) parts.push(c.buttons.map((b) => `[${b.text}]`).join(' '));
  }
  return parts.join('\n\n');
}

const CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'] as const;
const STATUSES = ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED'] as const;

/** Upserts Meta's templates into message_templates. Returns how many were stored. */
export async function upsertTemplates(db: Db, templates: MetaTemplate[], now = new Date()): Promise<number> {
  const rows = templates.flatMap((t) => {
    const category = CATEGORIES.find((c) => c === t.category.toUpperCase());
    const status = STATUSES.find((s) => s === t.status.toUpperCase()) ?? (t.status === 'IN_APPEAL' ? 'PENDING' : 'DISABLED');
    if (!category) return [];
    return [
      {
        metaId: t.id,
        name: t.name,
        language: t.language,
        category,
        status,
        components: t.components,
        rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
        lastSyncedAt: now,
      },
    ];
  });
  if (!rows.length) return 0;
  await db
    .insert(messageTemplates)
    .values(rows)
    .onConflictDoUpdate({
      target: [messageTemplates.name, messageTemplates.language],
      set: {
        metaId: sql`excluded.meta_id`,
        category: sql`excluded.category`,
        status: sql`excluded.status`,
        components: sql`excluded.components`,
        rejectedReason: sql`excluded.rejected_reason`,
        lastSyncedAt: sql`excluded.last_synced_at`,
      },
    });
  return rows.length;
}
