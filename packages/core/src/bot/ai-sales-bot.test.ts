import { describe, expect, it } from 'vitest';
import { AiSalesBot, buildSystemPrompt, toLlmHistory, toWhatsAppFormat } from './ai-sales-bot';
import type { LlmClient, LlmRunInput } from './llm';
import type { BotContext, BotProduct } from './types';

const products: BotProduct[] = [
  { id: 'p1', name: 'Impresora E300', description: 'Imprime sin tinta', price: 79.99, imageKey: 'outbound/2026/12/e300.jpg', imageMime: 'image/jpeg' },
  { id: 'p2', name: 'Audífonos', description: null, price: 15, imageKey: null, imageMime: null },
];

function ctx(over: Partial<BotContext> = {}): BotContext {
  return {
    conversationId: 'c1',
    contactId: 'k1',
    contactName: 'Alexander',
    message: { type: 'text', text: 'Hola', replyId: null },
    state: null,
    products,
    businessName: 'Estratec',
    now: new Date('2026-12-03T15:00:00Z'),
    history: [{ role: 'customer', text: 'Hola' }],
    campaign: null,
    businessInfo: 'Entrega en 24-48 h en Quito y Guayaquil.',
    ...over,
  };
}

/** A fake LLM: runs a scripted list of tool calls, records results, returns final text. */
function scriptedLlm(calls: { name: string; args: Record<string, unknown> }[], text: string) {
  const seen: { input?: LlmRunInput; results: Record<string, unknown>[] } = { results: [] };
  const llm: LlmClient = {
    name: 'fake',
    async run(input) {
      seen.input = input;
      for (const c of calls) seen.results.push(await input.executeTool(c.name, c.args));
      return { text };
    },
  };
  return { llm, seen };
}

const validOrder = {
  product_id: 'p1',
  cantidad: 2,
  nombre_completo: 'Alexander Pillajo',
  provincia: 'pichincha',
  ciudad: 'Quito',
  direccion: 'Av. Quito y Mejía, sector Zámbiza',
  referencia: 'casa verde frente al parque',
};

describe('AiSalesBot', () => {
  it('replies with the model text', async () => {
    const { llm } = scriptedLlm([], '¡Hola Alexander! ¿Qué producto te interesa? 😊');
    const r = await new AiSalesBot(llm).handle(ctx());
    expect(r).toMatchObject({ action: 'reply', messages: [{ kind: 'text', body: '¡Hola Alexander! ¿Qué producto te interesa? 😊' }] });
  });

  it('sends a product photo before the text and marks the lead interested', async () => {
    const { llm, seen } = scriptedLlm([{ name: 'enviar_foto_producto', args: { product_id: 'p1' } }], 'Mira, esta es la E300 👆');
    const r = await new AiSalesBot(llm).handle(ctx());
    expect(seen.results[0]).toMatchObject({ ok: true });
    if (r.action !== 'reply') throw new Error();
    expect(r.messages[0]).toMatchObject({ kind: 'media', storageKey: 'outbound/2026/12/e300.jpg', caption: 'Impresora E300 · $79.99' });
    expect(r.messages[1]).toMatchObject({ kind: 'text' });
    expect(r.effects).toEqual([{ type: 'advance_stage', stage: 'Interesado' }]);
  });

  it('tells the model when a product has no photo or does not exist', async () => {
    const { llm, seen } = scriptedLlm(
      [
        { name: 'enviar_foto_producto', args: { product_id: 'p2' } },
        { name: 'enviar_foto_producto', args: { product_id: 'nope' } },
      ],
      'ok',
    );
    await new AiSalesBot(llm).handle(ctx());
    expect(seen.results).toMatchObject([{ ok: false }, { ok: false }]);
  });

  it('registers a valid order with canonical province and total', async () => {
    const { llm, seen } = scriptedLlm([{ name: 'registrar_pedido', args: validOrder }], '¡Listo! Un asesor confirmará tu pedido.');
    const r = await new AiSalesBot(llm).handle(ctx());
    expect(seen.results[0]).toMatchObject({ ok: true, total: '$159.98' });
    expect(r.effects).toEqual([
      {
        type: 'create_order',
        productId: 'p1',
        quantity: 2,
        customerName: 'Alexander Pillajo',
        province: 'PICHINCHA',
        city: 'Quito',
        address: 'Av. Quito y Mejía, sector Zámbiza',
        notes: 'Referencia: casa verde frente al parque',
      },
      { type: 'advance_stage', stage: 'Pedido creado' },
    ]);
    expect(r.action).toBe('reply'); // the bot keeps chatting; an agent approves on WhatsApp
  });

  it('rejects incomplete order data with reasons the model can act on', async () => {
    const { llm, seen } = scriptedLlm(
      [{ name: 'registrar_pedido', args: { ...validOrder, nombre_completo: 'Alexander', provincia: 'Lima', cantidad: 0, direccion: 'casa' } }],
      '¿Me confirmas tu apellido?',
    );
    const r = await new AiSalesBot(llm).handle(ctx());
    const errores = (seen.results[0] as { errores: string[] }).errores.join(' | ');
    expect(errores).toMatch(/apellido/);
    expect(errores).toMatch(/provincia/);
    expect(errores).toMatch(/cantidad/);
    expect(errores).toMatch(/dirección/);
    expect(r.effects ?? []).toEqual([]);
  });

  it('only registers one order per customer message', async () => {
    const { llm, seen } = scriptedLlm(
      [
        { name: 'registrar_pedido', args: validOrder },
        { name: 'registrar_pedido', args: validOrder },
      ],
      'ok',
    );
    const r = await new AiSalesBot(llm).handle(ctx());
    expect(seen.results[1]).toMatchObject({ ok: false });
    expect((r.effects ?? []).filter((e) => e.type === 'create_order')).toHaveLength(1);
  });

  it('hands off when the model calls pasar_a_asesor', async () => {
    const { llm } = scriptedLlm([{ name: 'pasar_a_asesor', args: { motivo: 'Reclamo por pedido anterior' } }], 'Te paso con un asesor 🙋');
    const r = await new AiSalesBot(llm).handle(ctx());
    expect(r).toMatchObject({ action: 'handoff', reason: 'Reclamo por pedido anterior', state: null });
  });

  it('hands audio to a human without calling the model', async () => {
    const { llm, seen } = scriptedLlm([], 'x');
    const r = await new AiSalesBot(llm).handle(ctx({ message: { type: 'audio', text: null, replyId: null } }));
    expect(r.action).toBe('handoff');
    expect(seen.input).toBeUndefined();
  });

  it('never stays silent when the model returns no text', async () => {
    const { llm } = scriptedLlm([], '');
    const r = await new AiSalesBot(llm).handle(ctx());
    if (r.action !== 'reply') throw new Error();
    expect(r.messages).toHaveLength(1);
  });
});

describe('toWhatsAppFormat', () => {
  it('converts Markdown bold/headings to WhatsApp formatting', () => {
    expect(toWhatsAppFormat('## Oferta\nLa **Impresora E300** a solo **$79.99**\n\n\n\nok')).toBe('Oferta\nLa *Impresora E300* a solo *$79.99*\n\nok');
  });
});

describe('prompt and history', () => {
  it('includes catalog ids, business info and the ad the customer came from', () => {
    const p = buildSystemPrompt(
      ctx({ campaign: { name: 'TikTok E300', source: 'tiktok', angle: '2x1 hasta el domingo', productId: 'p1', productName: 'Impresora E300', adHeadline: null } }),
    );
    expect(p).toContain('id: p1 | Impresora E300 | $79.99');
    expect(p).toContain('de TikTok');
    expect(p).toContain('2x1 hasta el domingo');
    expect(p).toContain('Entrega en 24-48 h');
    expect(p).toContain('PAGO CONTRA ENTREGA');
  });

  it('tells the AI not to hand off again for requests made before an agent returned the chat', () => {
    expect(buildSystemPrompt(ctx({}))).not.toContain('Aviso interno');
    expect(buildSystemPrompt(ctx({ returnedByAgent: true }))).toContain('ya fue atendido: no lo transfieras por eso');
  });

  it('merges consecutive turns, starts with the customer and ends with the customer', () => {
    const turns = toLlmHistory(
      ctx({
        history: [
          { role: 'business', text: 'Mensaje viejo del bot' },
          { role: 'customer', text: 'Hola' },
          { role: 'customer', text: '¿precio?' },
          { role: 'business', text: '$79.99' },
          { role: 'customer', text: 'ok' },
        ],
      }),
    );
    expect(turns).toEqual([
      { role: 'user', text: 'Hola\n¿precio?' },
      { role: 'model', text: '$79.99' },
      { role: 'user', text: 'ok' },
    ]);
  });
});
