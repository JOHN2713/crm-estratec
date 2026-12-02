import { describe, expect, it } from 'vitest';
import { BOT_IDS, RuleBasedBot } from './rule-based';
import type { BotContext, BotProduct, BotResult, BotState } from './types';

const bot = new RuleBasedBot();

const products: BotProduct[] = [
  { id: 'p1', name: 'Reloj Smart X9', description: 'Mide pasos y ritmo cardíaco', price: 29.99, imageKey: 'outbound/2026/12/a.jpg', imageMime: 'image/jpeg' },
  { id: 'p2', name: 'Audífonos Bluetooth', description: null, price: 15, imageKey: null, imageMime: null },
];

function ctx(over: Partial<BotContext> & { text?: string | null; replyId?: string | null; type?: string } = {}): BotContext {
  const { text = null, replyId = null, type = 'text', ...rest } = over;
  return {
    conversationId: 'c1',
    contactId: 'k1',
    contactName: 'María Pérez',
    message: { type, text, replyId },
    state: null,
    products,
    businessName: 'Estratec',
    now: new Date('2026-12-02T15:00:00Z'),
    ...rest,
  };
}

const step = (r: BotResult) => (r.state ?? null)?.step;
const bodies = (r: BotResult) =>
  ('messages' in r ? (r.messages ?? []) : []).map((m) => ('body' in m ? m.body : m.kind === 'media' ? `[media] ${m.caption}` : ''));

/** Plays a scripted conversation, carrying state between turns. */
async function play(turns: Partial<Parameters<typeof ctx>[0]>[]) {
  let state: BotState | null = null;
  const results: BotResult[] = [];
  for (const t of turns) {
    const r = await bot.handle(ctx({ ...t, state }));
    results.push(r);
    if (r.state !== undefined) state = r.state;
  }
  return { results, state };
}

describe('RuleBasedBot — greeting and menu', () => {
  it('greets by first name and shows the 3-button menu on first contact', async () => {
    const r = await bot.handle(ctx({ text: 'Buenas tardes' }));
    expect(r.action).toBe('reply');
    const msg = (r as Extract<BotResult, { action: 'reply' }>).messages[0]!;
    expect(msg.kind).toBe('buttons');
    if (msg.kind !== 'buttons') throw new Error();
    expect(msg.body).toContain('¡Hola María!');
    expect(msg.body).toContain('pago contra entrega');
    expect(msg.buttons.map((b) => b.title)).toEqual(['Ver productos', 'Hacer un pedido', 'Hablar con un asesor']);
    expect(msg.buttons.every((b) => b.title.length <= 20)).toBe(true);
    expect(step(r)).toBe('menu');
  });

  it('jumps straight to a product mentioned in the first message (e.g. from an ad)', async () => {
    const r = await bot.handle(ctx({ text: 'Hola, quiero info del reloj smart x9' }));
    expect(step(r)).toBe('product');
    expect(r.state?.productId).toBe('p1');
    expect(bodies(r)[1]).toContain('¡Hola María!');
  });
});

describe('RuleBasedBot — catalog', () => {
  it('lists products with price; rows fit WhatsApp limits', async () => {
    const r = await bot.handle(ctx({ replyId: BOT_IDS.products, state: { step: 'menu', misunderstood: 0 } }));
    const list = (r as Extract<BotResult, { action: 'reply' }>).messages[0]!;
    if (list.kind !== 'list') throw new Error('expected list');
    const rows = list.sections[0]!.rows;
    expect(rows.map((x) => x.id)).toEqual(['prod:p1', 'prod:p2']);
    expect(rows[0]!.description).toContain('$29.99');
    expect(rows.every((x) => x.title.length <= 24 && (x.description?.length ?? 0) <= 72)).toBe(true);
  });

  it('paginates catalogs bigger than 9 products', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...products[1]!, id: `x${i}`, name: `Producto ${i}` }));
    const r = await bot.handle(ctx({ replyId: BOT_IDS.products, products: many, state: { step: 'menu', misunderstood: 0 } }));
    const list = (r as Extract<BotResult, { action: 'reply' }>).messages[0]!;
    if (list.kind !== 'list') throw new Error();
    expect(list.sections[0]!.rows).toHaveLength(10);
    expect(list.sections[0]!.rows[9]!.id).toBe('more:view:1');
  });

  it('shows photo + price + buttons and marks the lead as interested', async () => {
    const r = await bot.handle(ctx({ replyId: 'prod:p1', state: { step: 'browsing', misunderstood: 0 } }));
    const msgs = (r as Extract<BotResult, { action: 'reply' }>).messages;
    expect(msgs[0]).toMatchObject({ kind: 'media', mediaType: 'image', storageKey: 'outbound/2026/12/a.jpg' });
    expect(msgs[1]).toMatchObject({ kind: 'buttons' });
    if (msgs[1]!.kind !== 'buttons') throw new Error();
    expect(msgs[1]!.body).toContain('$29.99');
    expect(msgs[1]!.buttons.map((b) => b.id)).toEqual(['buy:p1', 'ask:p1', BOT_IDS.products]);
    expect(r.effects).toEqual([{ type: 'advance_stage', stage: 'Interesado' }]);
  });

  it('hands off when the catalog is empty', async () => {
    const r = await bot.handle(ctx({ replyId: BOT_IDS.products, products: [], state: { step: 'menu', misunderstood: 0 } }));
    expect(r.action).toBe('handoff');
  });
});

describe('RuleBasedBot — order capture', () => {
  it('captures a full COD order and hands off to confirm it', async () => {
    const { results, state } = await play([
      { text: 'hola' },
      { replyId: 'prod:p1' },
      { replyId: 'buy:p1' },
      { replyId: 'qty:2' },
      { text: 'María Pérez' },
      { text: 'Quito' },
      { text: 'Av. Amazonas N34 y Naciones Unidas, edificio azul' },
      { replyId: BOT_IDS.confirm },
    ]);
    expect(results.slice(0, 7).map(step)).toEqual([
      'menu',
      'product',
      'order_qty',
      'order_name',
      'order_city',
      'order_address',
      'order_confirm',
    ]);
    expect(bodies(results[6]!)[0]).toContain('Total a pagar al recibir: *$59.98*');

    const last = results[7]!;
    expect(last.action).toBe('handoff');
    expect(state).toBeNull();
    expect(last.effects).toEqual([
      {
        type: 'create_order',
        productId: 'p1',
        quantity: 2,
        customerName: 'María Pérez',
        city: 'Quito',
        address: 'Av. Amazonas N34 y Naciones Unidas, edificio azul',
      },
      { type: 'advance_stage', stage: 'Pedido creado' },
    ]);
    expect(bodies(last)[0]).toContain('2 x Reloj Smart X9');
  });

  it('accepts a typed quantity and rejects nonsense twice → handoff', async () => {
    const base: BotState = { step: 'order_qty', productId: 'p2', order: {}, misunderstood: 0 };
    const ok = await bot.handle(ctx({ text: 'quiero 4', state: base }));
    expect(ok.state?.order?.quantity).toBe(4);

    const bad1 = await bot.handle(ctx({ text: 'muchos', state: base }));
    expect(bad1.action).toBe('reply');
    const bad2 = await bot.handle(ctx({ text: 'no se', state: bad1.state! }));
    expect(bad2.action).toBe('handoff');
  });

  it('lets the customer fix the data, keeping product and quantity', async () => {
    const state: BotState = {
      step: 'order_confirm',
      productId: 'p1',
      order: { quantity: 1, customerName: 'X', city: 'Y', address: 'Calle larga 123' },
      misunderstood: 0,
    };
    const r = await bot.handle(ctx({ replyId: BOT_IDS.fix, state }));
    expect(step(r)).toBe('order_name');
    expect(r.state).toMatchObject({ productId: 'p1', order: { quantity: 1 } });
  });

  it('"cancelar" during an order goes back to the menu', async () => {
    const r = await bot.handle(ctx({ text: 'cancelar', state: { step: 'order_city', productId: 'p1', misunderstood: 0 } }));
    expect(step(r)).toBe('menu');
  });
});

describe('RuleBasedBot — handoff rules', () => {
  it.each(['quiero hablar con un asesor', 'necesito AYUDA', 'me pasas con una persona?', 'humano por favor'])(
    'keyword: "%s"',
    async (text) => {
      const r = await bot.handle(ctx({ text, state: { step: 'menu', misunderstood: 0 } }));
      expect(r).toMatchObject({ action: 'handoff', reason: 'El cliente pidió hablar con un asesor', state: null });
    },
  );

  it('menu button "Hablar con un asesor"', async () => {
    expect((await bot.handle(ctx({ replyId: BOT_IDS.agent }))).action).toBe('handoff');
  });

  it('audio and documents go to a human', async () => {
    expect(await bot.handle(ctx({ type: 'audio' }))).toMatchObject({ action: 'handoff', reason: 'El cliente envió un audio' });
    expect(await bot.handle(ctx({ type: 'document' }))).toMatchObject({ action: 'handoff', reason: 'El cliente envió un documento' });
  });

  it('"Tengo una pregunta" on a product hands off with the product in the reason', async () => {
    const r = await bot.handle(ctx({ replyId: 'ask:p2', state: { step: 'product', productId: 'p2', misunderstood: 0 } }));
    expect(r).toMatchObject({ action: 'handoff', reason: 'Tiene una pregunta sobre "Audífonos Bluetooth"' });
  });

  it('two consecutive messages it does not understand → handoff', async () => {
    const { results } = await play([{ text: 'hola' }, { text: 'asdf qwerty' }, { text: 'zzz' }]);
    expect(results[1]!.action).toBe('reply');
    expect(bodies(results[1]!)[0]).toContain('No te entendí');
    expect(results[2]).toMatchObject({ action: 'handoff', reason: 'El bot no entendió al cliente 2 veces seguidas' });
  });

  it('understanding something resets the misunderstood counter', async () => {
    const { results } = await play([{ text: 'hola' }, { text: 'asdf' }, { text: 'productos' }, { text: 'qwer' }]);
    expect(results[3]!.action).toBe('reply');
  });

  it('ignores reactions', async () => {
    expect((await bot.handle(ctx({ type: 'reaction', text: '👍' }))).action).toBe('noop');
  });
});
