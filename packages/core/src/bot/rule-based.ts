import type { BotContext, BotEngine, BotProduct, BotResult, BotState, OutgoingMessage } from './types';

/**
 * Guided sales bot: greets, qualifies (what the customer wants), shows the catalog,
 * captures a cash-on-delivery order, and hands off to an agent when needed.
 * Pure: no I/O. All texts are Spanish (Ecuador).
 */

export const BOT_IDS = {
  products: 'menu:products',
  order: 'menu:order',
  agent: 'menu:agent',
  confirm: 'order:confirm',
  fix: 'order:fix',
} as const;

const PAGE_SIZE = 9; // WhatsApp lists allow 10 rows: 9 products + "ver más"
const MAX_QTY = 20;

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

const HANDOFF = /\b(asesor|asesora|humano|humana|persona|ayuda|agente|vendedor|vendedora|operador)\b/;
const GREETING = /^(hola|holi|ola|buenas|buenos dias|buen dia|buenas tardes|buenas noches|hey|saludos|menu|inicio|empezar)\b/;
const WANT_PRODUCTS = /\b(productos?|catalogo|precios?|que venden|que tienen|ver opciones|informacion|info)\b/;
const WANT_ORDER = /\b(pedido|pedir|comprar|compra|lo quiero|la quiero|ordenar|me interesa)\b/;
const CANCEL = /^(cancelar|salir|volver|menu|inicio)$/;

export const money = (n: number) => `$${n.toFixed(2)}`;
const truncate = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const firstName = (name: string | null) => name?.trim().split(/\s+/)[0] ?? null;

const fresh = (step: BotState['step'] = 'menu', extra: Partial<BotState> = {}): BotState => ({
  step,
  misunderstood: 0,
  ...extra,
});

export class RuleBasedBot implements BotEngine {
  async handle(ctx: BotContext): Promise<BotResult> {
    const { message } = ctx;
    const state = ctx.state;
    const text = message.text ? norm(message.text) : '';
    const reply = message.replyId;

    if (message.type === 'reaction' || message.type === 'sticker') return { action: 'noop' };

    // ---- button / list replies ----
    if (reply) {
      const routed = this.routeReply(ctx, reply);
      if (routed) return routed;
    }

    // ---- things the bot cannot handle ----
    if (message.type === 'audio') {
      return this.handoff('El cliente envió un audio', '¡Recibí tu audio! 🎧 Te comunico con un asesor para que lo escuche y te ayude.');
    }
    if (message.type === 'document') {
      return this.handoff('El cliente envió un documento', '¡Recibí tu documento! 📄 Te comunico con un asesor para que lo revise.');
    }

    // ---- explicit request for a human ----
    if (HANDOFF.test(text)) {
      return this.handoff('El cliente pidió hablar con un asesor');
    }

    // ---- order capture steps (free text) ----
    if (state && state.step.startsWith('order_')) {
      if (CANCEL.test(text)) return this.menu(ctx, 'Listo, cancelé el pedido. ¿Qué te gustaría hacer?');
      const step = this.orderStep(ctx, state, text);
      if (step) return step;
    }

    // ---- first contact / greeting ----
    const matched = text ? this.matchProduct(ctx.products, text) : null;
    if (!state || GREETING.test(text)) {
      if (matched) return this.productDetail(ctx, matched, this.greeting(ctx));
      return this.menu(ctx);
    }

    // ---- intents ----
    if (matched) return this.productDetail(ctx, matched);
    if (WANT_ORDER.test(text)) {
      if (state.productId && ctx.products.some((p) => p.id === state.productId)) {
        return this.askQuantity(state.productId);
      }
      return this.productList(ctx, 0, 'order');
    }
    if (WANT_PRODUCTS.test(text)) return this.productList(ctx, 0, 'view');

    return this.misunderstood(ctx, state);
  }

  // ------------------------------------------------------------------

  private routeReply(ctx: BotContext, id: string): BotResult | null {
    const state = ctx.state ?? fresh();
    if (id === BOT_IDS.products) return this.productList(ctx, 0, 'view');
    if (id === BOT_IDS.order) {
      if (state.productId && ctx.products.some((p) => p.id === state.productId)) return this.askQuantity(state.productId);
      return this.productList(ctx, 0, 'order');
    }
    if (id === BOT_IDS.agent) return this.handoff('El cliente pidió hablar con un asesor');

    const [kind, arg, arg2] = id.split(':');
    const product = arg ? ctx.products.find((p) => p.id === arg) : undefined;

    switch (kind) {
      case 'more':
        return this.productList(ctx, Number(arg2) || 0, arg === 'order' ? 'order' : 'view');
      case 'prod':
        return product ? this.productDetail(ctx, product) : this.productList(ctx, 0, 'view');
      case 'buy':
      case 'pick':
        return product ? this.askQuantity(product.id) : this.productList(ctx, 0, 'order');
      case 'ask':
        return this.handoff(
          product ? `Tiene una pregunta sobre "${product.name}"` : 'Tiene una pregunta sobre un producto',
          '¡Claro! Te comunico con un asesor para resolver tu pregunta 🙋',
        );
      case 'qty': {
        const qty = Number(arg);
        if (state.productId && qty >= 1) {
          return this.askName({ ...state, order: { ...state.order, quantity: qty } });
        }
        return null;
      }
      case 'order':
        if (arg === 'confirm') return this.confirmOrder(ctx, state);
        if (arg === 'fix') return this.askName({ ...state, order: { quantity: state.order?.quantity } });
        return null;
      default:
        return null; // unknown id (e.g. old buttons): fall through to text handling
    }
  }

  private orderStep(ctx: BotContext, state: BotState, text: string): BotResult | null {
    const raw = ctx.message.text?.trim() ?? '';
    switch (state.step) {
      case 'order_qty': {
        const qty = Number(text.match(/\d+/)?.[0]);
        if (qty >= 1 && qty <= MAX_QTY) return this.askName({ ...state, order: { ...state.order, quantity: qty } });
        return this.retry(state, `Escribe la cantidad con un número del 1 al ${MAX_QTY} 🙂`);
      }
      case 'order_name':
        if (raw.length >= 3 && /\p{L}/u.test(raw)) {
          return this.reply([{ kind: 'text', body: `Gracias, ${firstName(raw)}. ¿En qué *ciudad* recibes el pedido? 🏙️` }], {
            ...state,
            step: 'order_city',
            misunderstood: 0,
            order: { ...state.order, customerName: truncate(raw, 120) },
          });
        }
        return this.retry(state, 'Escribe tu *nombre y apellido*, por favor.');
      case 'order_city':
        if (raw.length >= 3) {
          return this.reply(
            [{ kind: 'text', body: 'Perfecto. Ahora escribe la *dirección de entrega* con una referencia (calle principal, número, sector) 📍' }],
            { ...state, step: 'order_address', misunderstood: 0, order: { ...state.order, city: truncate(raw, 80) } },
          );
        }
        return this.retry(state, '¿En qué ciudad recibes el pedido? Por ejemplo: Quito, Guayaquil, Cuenca.');
      case 'order_address': {
        const address = ctx.message.type === 'location' ? (raw || 'Ubicación enviada por WhatsApp (ver chat)') : raw;
        if (address.length >= 8) {
          return this.summary(ctx, { ...state, step: 'order_confirm', misunderstood: 0, order: { ...state.order, address: truncate(address, 300) } });
        }
        return this.retry(state, 'Necesito un poco más de detalle en la dirección: calle principal, número o sector y una referencia.');
      }
      case 'order_confirm':
        if (/^(si|confirmo|confirmar|ok|dale|listo|correcto)\b/.test(text)) return this.confirmOrder(ctx, state);
        return this.retry(state, 'Usa los botones para *confirmar* o *corregir* tu pedido 👇', [
          this.summaryButtons(ctx, state),
        ]);
      default:
        return null;
    }
  }

  // ---------------- building blocks ----------------

  private reply(messages: OutgoingMessage[], state: BotState | null, effects?: BotResult['effects']): BotResult {
    return { action: 'reply', messages, state, ...(effects && { effects }) };
  }

  private handoff(reason: string, text = '¡Claro! Te comunico con un asesor 🙋 En un momento te escribe.'): BotResult {
    return { action: 'handoff', reason, messages: [{ kind: 'text', body: text }], state: null };
  }

  private greeting(ctx: BotContext) {
    const name = firstName(ctx.contactName);
    return `¡Hola${name ? ` ${name}` : ''}! 👋 Bienvenido a *${ctx.businessName}*. Soy tu asistente virtual y te ayudo a elegir y pedir tu producto con *pago contra entrega* 🚚`;
  }

  private menu(ctx: BotContext, intro?: string): BotResult {
    return this.reply(
      [
        {
          kind: 'buttons',
          body: intro ?? `${this.greeting(ctx)}\n\n¿Qué te gustaría hacer?`,
          buttons: [
            { id: BOT_IDS.products, title: 'Ver productos' },
            { id: BOT_IDS.order, title: 'Hacer un pedido' },
            { id: BOT_IDS.agent, title: 'Hablar con un asesor' },
          ],
        },
      ],
      fresh('menu'),
    );
  }

  private productList(ctx: BotContext, page: number, intent: 'view' | 'order'): BotResult {
    if (!ctx.products.length) {
      return this.handoff('No hay productos activos en el catálogo', 'En este momento estoy actualizando el catálogo 🙈 Te comunico con un asesor para ayudarte.');
    }
    const pages = Math.ceil(ctx.products.length / PAGE_SIZE);
    const p = Math.min(Math.max(page, 0), pages - 1);
    const slice = ctx.products.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
    const rows = slice.map((prod) => ({
      id: `${intent === 'order' ? 'pick' : 'prod'}:${prod.id}`,
      title: truncate(prod.name, 24),
      description: truncate(`${money(prod.price)}${prod.description ? ` · ${prod.description}` : ''}`, 72),
    }));
    if (p < pages - 1) rows.push({ id: `more:${intent}:${p + 1}`, title: 'Ver más productos ➡️', description: `Página ${p + 2} de ${pages}` });

    return this.reply(
      [
        {
          kind: 'list',
          body: intent === 'order' ? '¿Qué producto quieres pedir? 🛒' : 'Estos son nuestros productos 👇 Elige uno para ver foto, precio y detalles.',
          buttonText: 'Ver productos',
          sections: [{ title: 'Catálogo', rows }],
        },
      ],
      { ...(ctx.state ?? fresh()), step: 'browsing', page: p, misunderstood: 0 },
    );
  }

  private productDetail(ctx: BotContext, product: BotProduct, intro?: string): BotResult {
    const messages: OutgoingMessage[] = [];
    if (product.imageKey) {
      messages.push({
        kind: 'media',
        mediaType: 'image',
        storageKey: product.imageKey,
        mime: product.imageMime ?? 'image/jpeg',
        caption: `${product.name} · ${money(product.price)}`,
      });
    }
    const body = [
      intro,
      `*${product.name}*`,
      `💵 ${money(product.price)}`,
      product.description ? truncate(product.description, 600) : null,
      '🚚 Envío a todo Ecuador y *pagas al recibir*.',
      '¿Te gustaría pedirlo?',
    ]
      .filter(Boolean)
      .join('\n\n');
    messages.push({
      kind: 'buttons',
      body,
      buttons: [
        { id: `buy:${product.id}`, title: 'Sí, quiero pedirlo' },
        { id: `ask:${product.id}`, title: 'Tengo una pregunta' },
        { id: BOT_IDS.products, title: 'Ver otros productos' },
      ],
    });
    return this.reply(messages, { ...(ctx.state ?? fresh()), step: 'product', productId: product.id, misunderstood: 0 }, [
      { type: 'advance_stage', stage: 'Interesado' },
    ]);
  }

  private askQuantity(productId: string): BotResult {
    return this.reply(
      [
        {
          kind: 'buttons',
          body: '¡Excelente elección! 🙌 ¿Cuántas unidades quieres?\n\nSi necesitas otra cantidad, escríbela.',
          buttons: [
            { id: 'qty:1', title: '1 unidad' },
            { id: 'qty:2', title: '2 unidades' },
            { id: 'qty:3', title: '3 unidades' },
          ],
        },
      ],
      { ...fresh('order_qty'), productId, order: {} },
    );
  }

  private askName(state: BotState): BotResult {
    return this.reply([{ kind: 'text', body: '¿A nombre de quién enviamos el pedido? Escribe tu *nombre y apellido* ✍️' }], {
      ...state,
      step: 'order_name',
      misunderstood: 0,
    });
  }

  private summaryButtons(ctx: BotContext, state: BotState): OutgoingMessage {
    const product = ctx.products.find((p) => p.id === state.productId);
    const o = state.order ?? {};
    const qty = o.quantity ?? 1;
    const total = product ? product.price * qty : 0;
    return {
      kind: 'buttons',
      body: [
        '📝 *Resumen de tu pedido*',
        `Producto: ${product?.name ?? '—'}`,
        `Cantidad: ${qty}`,
        `Total a pagar al recibir: *${money(total)}*`,
        '',
        `Nombre: ${o.customerName ?? '—'}`,
        `Ciudad: ${o.city ?? '—'}`,
        `Dirección: ${o.address ?? '—'}`,
        '',
        '¿Está todo correcto?',
      ].join('\n'),
      buttons: [
        { id: BOT_IDS.confirm, title: 'Confirmar pedido' },
        { id: BOT_IDS.fix, title: 'Corregir datos' },
        { id: BOT_IDS.agent, title: 'Hablar con asesor' },
      ],
    };
  }

  private summary(ctx: BotContext, state: BotState): BotResult {
    return this.reply([this.summaryButtons(ctx, state)], state);
  }

  private confirmOrder(ctx: BotContext, state: BotState): BotResult {
    const product = ctx.products.find((p) => p.id === state.productId);
    const o = state.order ?? {};
    if (!product || !o.quantity || !o.customerName || !o.city || !o.address) {
      // stale buttons or missing data: restart the order cleanly
      return product ? this.askQuantity(product.id) : this.productList(ctx, 0, 'order');
    }
    return {
      action: 'handoff',
      reason: `Pedido nuevo por confirmar: ${o.quantity} x ${product.name}`,
      messages: [
        {
          kind: 'text',
          body: `¡Listo, ${firstName(o.customerName)}! 🎉 Registramos tu pedido de *${o.quantity} x ${product.name}* por *${money(product.price * o.quantity)}* (pagas al recibir).\n\nUn asesor te escribirá para confirmar la entrega. ¡Gracias por tu compra! 🚚`,
        },
      ],
      state: null,
      effects: [
        {
          type: 'create_order',
          productId: product.id,
          quantity: o.quantity,
          customerName: o.customerName,
          city: o.city,
          address: o.address,
        },
        { type: 'advance_stage', stage: 'Pedido creado' },
      ],
    };
  }

  private retry(state: BotState, hint: string, extra: OutgoingMessage[] = []): BotResult {
    const misunderstood = state.misunderstood + 1;
    if (misunderstood >= 2) {
      return this.handoff('El bot no entendió al cliente 2 veces seguidas', 'Mejor te comunico con un asesor para ayudarte 🙋');
    }
    return this.reply([{ kind: 'text', body: hint }, ...extra], { ...state, misunderstood });
  }

  private misunderstood(ctx: BotContext, state: BotState): BotResult {
    const misunderstood = state.misunderstood + 1;
    if (misunderstood >= 2) {
      return this.handoff('El bot no entendió al cliente 2 veces seguidas', 'Mejor te comunico con un asesor para ayudarte 🙋');
    }
    const r = this.menu(ctx, 'No te entendí bien 🙈 Elige una opción:');
    return { ...r, state: { ...fresh('menu'), productId: state.productId, misunderstood } };
  }

  /** Finds a product mentioned by name in free text ("quiero el reloj smart"). */
  private matchProduct(products: BotProduct[], text: string): BotProduct | null {
    for (const p of products) {
      const name = norm(p.name);
      if (text.includes(name)) return p;
      const tokens = name.split(' ').filter((t) => t.length >= 4);
      if (tokens.length && tokens.every((t) => text.includes(t))) return p;
    }
    return null;
  }
}
