/**
 * Builds and validates the body for POST /{WABA_ID}/message_templates.
 * Validation mirrors Meta's most common rejection reasons so agents get
 * a clear error before waiting hours for a rejection.
 */

export interface NewTemplateInput {
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY';
  header?: string | null;
  body: string;
  footer?: string | null;
  /** quick-reply buttons, max 3 */
  buttons?: string[];
  /** sample values Meta requires for every {{n}} variable */
  examples: { header?: string[]; body: string[] };
}

export class TemplateValidationError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join(' · '));
    this.name = 'TemplateValidationError';
  }
}

const VAR = /\{\{\s*(\d+)\s*\}\}/g;

function vars(text: string): number[] {
  return [...text.matchAll(VAR)].map((m) => Number(m[1]));
}

/** {{1}}, {{2}}… must start at 1 and have no gaps (each index can repeat). */
function sequential(indices: number[]): boolean {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  return unique.every((n, i) => n === i + 1);
}

export function validateTemplateInput(t: NewTemplateInput): string[] {
  const p: string[] = [];
  if (!/^[a-z0-9_]{1,512}$/.test(t.name)) p.push('El nombre solo puede tener minúsculas, números y guion bajo (ej. confirmacion_pedido)');
  if (!t.body.trim()) p.push('El cuerpo es obligatorio');
  if (t.body.length > 1024) p.push('El cuerpo admite máximo 1024 caracteres');
  if (t.header && t.header.length > 60) p.push('El encabezado admite máximo 60 caracteres');
  if (t.footer && t.footer.length > 60) p.push('El pie admite máximo 60 caracteres');
  if (t.footer && vars(t.footer).length) p.push('El pie no puede tener variables');

  const bodyVars = vars(t.body);
  if (!sequential(bodyVars)) p.push('Las variables del cuerpo deben ir en orden: {{1}}, {{2}}, {{3}}…');
  const trimmed = t.body.trim();
  if (/^\{\{\s*\d+\s*\}\}/.test(trimmed) || /\{\{\s*\d+\s*\}\}[.!?…]?$/.test(trimmed)) {
    p.push('El cuerpo no puede empezar ni terminar con una variable');
  }
  const bodyCount = new Set(bodyVars).size;
  if ((t.examples.body?.length ?? 0) < bodyCount || t.examples.body.slice(0, bodyCount).some((e) => !e?.trim())) {
    p.push('Escribe un ejemplo para cada variable del cuerpo');
  }

  if (t.header) {
    const hv = vars(t.header);
    if (new Set(hv).size > 1 || (hv.length && hv[0] !== 1)) p.push('El encabezado admite solo una variable: {{1}}');
    if (hv.length && !t.examples.header?.[0]?.trim()) p.push('Escribe un ejemplo para la variable del encabezado');
  }

  const buttons = (t.buttons ?? []).filter((b) => b.trim());
  if (buttons.length > 3) p.push('Máximo 3 botones');
  if (buttons.some((b) => b.length > 25)) p.push('Cada botón admite máximo 25 caracteres');
  return p;
}

export function buildTemplateCreateRequest(t: NewTemplateInput): Record<string, unknown> {
  const problems = validateTemplateInput(t);
  if (problems.length) throw new TemplateValidationError(problems);

  const components: Record<string, unknown>[] = [];
  if (t.header?.trim()) {
    const hasVar = vars(t.header).length > 0;
    components.push({
      type: 'HEADER',
      format: 'TEXT',
      text: t.header.trim(),
      ...(hasVar && { example: { header_text: [t.examples.header![0]!.trim()] } }),
    });
  }
  const bodyCount = new Set(vars(t.body)).size;
  components.push({
    type: 'BODY',
    text: t.body.trim(),
    ...(bodyCount && { example: { body_text: [t.examples.body.slice(0, bodyCount).map((e) => e.trim())] } }),
  });
  if (t.footer?.trim()) components.push({ type: 'FOOTER', text: t.footer.trim() });
  const buttons = (t.buttons ?? []).map((b) => b.trim()).filter(Boolean);
  if (buttons.length) {
    components.push({ type: 'BUTTONS', buttons: buttons.map((text) => ({ type: 'QUICK_REPLY', text })) });
  }

  return { name: t.name, language: t.language, category: t.category, components };
}
