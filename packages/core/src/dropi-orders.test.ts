import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, orders, products } from '@crm/db';
import { resetDb } from '@crm/db/test';
import type { DropiMcp } from '@crm/dropi';
import { parseWebhook } from '@crm/whatsapp';
import { createOrder } from './commerce';
import { mapDropiStatus, quoteOrderShipping, resolveDropiCity, sendOrderToDropi, splitName, toNationalPhone } from './dropi-orders';
import { processInboundMessage } from './inbound';

const { db, sql } = createDb();
afterAll(() => sql.end());

/** Fake Dropi answering like the real MCP (decoded TOON). */
function fakeDropi(onCreate: (args: Record<string, unknown>) => unknown = () => ({ order_id: 98765, status: 'PENDIENTE CONFIRMACION' })) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const dropi = {
    calls,
    isConnected: async () => true,
    callTool: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      if (name === 'list_departments') return { items: [{ id: 43, name: 'PICHINCHA' }, { id: 44, name: 'GUAYAS' }] };
      if (name === 'search_cities') {
        return {
          items: [
            { id: 802, department_id: 43, name: 'QUITO' },
            { id: 807, department_id: 43, name: 'PUERTO QUITO' },
          ].filter((c) => c.name.includes(String(args.name).toUpperCase())),
        };
      }
      if (name === 'create_order') return onCreate(args);
      if (name === 'list_carriers') return { items: [{ id: 4, name: 'GINTRACOM' }, { id: 2, name: 'SERVIENTREGA' }, { id: 3, name: 'VELOCES' }] };
      if (name === 'quote_shipping') {
        return {
          carriers: [
            { carrier: 'SERVIENTREGA', shipping_cost: 5.38, error: null },
            { carrier: 'GINTRACOM', shipping_cost: 4.3, error: null },
            { carrier: 'VELOCES', shipping_cost: null, error: 'Sin cobertura en el destino' },
          ],
          currency: 'USD',
        };
      }
      throw new Error(`unexpected tool ${name}`);
    },
  };
  return dropi as unknown as DropiMcp & { calls: typeof calls };
}

describe('helpers', () => {
  it('formats phones and names the way Dropi expects', () => {
    expect(toNationalPhone('593999774777')).toBe('0999774777');
    expect(splitName('Ana Torres')).toEqual({ name: 'Ana', surname: 'Torres' });
    expect(splitName('María José Pérez Gómez')).toEqual({ name: 'María José', surname: 'Pérez Gómez' });
  });

  it.each([
    ['ENTREGADO', 'delivered', 'Entregado'],
    ['DEVOLUCION EN TRANSITO', 'rejected', 'Rechazado'],
    ['GUIA_GENERADA', 'shipped', 'Enviado'],
    ['PENDIENTE CONFIRMACION', 'confirmed', null],
    ['CANCELADO', 'cancelled', null],
  ] as const)('maps %s', (status, order, stage) => {
    expect(mapDropiStatus(status)).toEqual({ order, stage });
  });

  it('picks the exact city inside the province (Quito, not Puerto Quito)', async () => {
    expect(await resolveDropiCity(fakeDropi(), 'Pichincha', 'quito')).toMatchObject({ city: 'QUITO', province: 'PICHINCHA', cityId: 802 });
    await expect(resolveDropiCity(fakeDropi(), 'Guayas', 'quito')).rejects.toThrow(/no encontró/);
  });
});

describe('sendOrderToDropi', () => {
  let orderId: string;
  beforeEach(async () => {
    await resetDb(db);
    await db.delete(products);
    const [p] = await db.insert(products).values({ name: 'Mini Impresora', price: 24.99, dropiProductId: 173261 }).returning();
    const msg = parseWebhook(JSON.parse(readFileSync(new URL('../../../fixtures/webhooks/text.json', import.meta.url), 'utf8'))).messages[0]!;
    const r = await processInboundMessage(db, { ...msg, wamid: `wamid.DR${Date.now()}`, timestamp: new Date() });
    if (r.duplicate) throw new Error();
    const order = await createOrder(db, {
      contactId: r.contact.id,
      conversationId: r.conversation.id,
      productId: p!.id,
      quantity: 2,
      customerName: 'Ana Torres',
      province: 'PICHINCHA',
      city: 'Quito',
      address: 'Av. 6 de Diciembre N24-120',
      notes: 'Referencia: frente a la farmacia',
      createdBy: { type: 'bot' },
    });
    orderId = order.id;
  });

  it('quotes carriers, maps their ids and stores them cheapest first', async () => {
    const dropi = fakeDropi();
    const r = await quoteOrderShipping(db, dropi, orderId);
    expect(r.ok).toBe(true);
    const call = dropi.calls.find((c) => c.name === 'quote_shipping')!;
    expect(call.args).toMatchObject({
      cash_on_delivery: true,
      destination_city: { id: 802 },
      products: [{ id: 173261, type: 'SIMPLE', quantity: 2, price: 24.99 }],
    });
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(o!.shippingQuotes).toEqual([
      { carrierId: 4, carrier: 'GINTRACOM', cost: 4.3, error: null },
      { carrierId: 2, carrier: 'SERVIENTREGA', cost: 5.38, error: null },
      { carrierId: 3, carrier: 'VELOCES', cost: null, error: 'Sin cobertura en el destino' },
    ]);
  });

  it('sends the carrier chosen by the agent', async () => {
    await db.update(orders).set({ status: 'confirmed', distributionCompanyId: 2, shippingCarrier: 'SERVIENTREGA' }).where(eq(orders.id, orderId));
    const dropi = fakeDropi();
    await sendOrderToDropi(db, dropi, orderId);
    expect(dropi.calls.find((c) => c.name === 'create_order')!.args).toMatchObject({ distribution_company_id: 2 });
  });

  it('only sends confirmed orders', async () => {
    const r = await sendOrderToDropi(db, fakeDropi(), orderId);
    expect(r.ok).toBe(false);
  });

  it('creates the order with COD, exact city, national phone and CRM reference; never twice', async () => {
    await db.update(orders).set({ status: 'confirmed' }).where(eq(orders.id, orderId));
    const dropi = fakeDropi();
    const r = await sendOrderToDropi(db, dropi, orderId);
    expect(r).toMatchObject({ ok: true });
    const call = dropi.calls.find((c) => c.name === 'create_order')!;
    expect(call.args).toMatchObject({
      name: 'Ana',
      surname: 'Torres',
      state: 'PICHINCHA',
      city: 'QUITO',
      phone: '0987000111',
      rate_type: 'CON RECAUDO',
      products: [{ id: 173261, price: 24.99, quantity: 2 }],
    });
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(o).toMatchObject({ dropiOrderId: '98765', dropiStatus: 'PENDIENTE CONFIRMACION', dropiError: null });

    const again = await sendOrderToDropi(db, dropi, orderId);
    expect(again.message).toMatch(/Ya estaba en Dropi/);
    expect(dropi.calls.filter((c) => c.name === 'create_order')).toHaveLength(1);
  });

  it('refuses products not linked to Dropi', async () => {
    await db.update(orders).set({ status: 'confirmed' }).where(eq(orders.id, orderId));
    await db.update(products).set({ dropiProductId: null });
    const r = await sendOrderToDropi(db, fakeDropi(), orderId);
    expect(r.ok).toBe(false);
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(o!.dropiStatus).toBe('pending_mapping');
  });

  it('a network error after sending is marked "unknown" (never retried blindly)', async () => {
    await db.update(orders).set({ status: 'confirmed' }).where(eq(orders.id, orderId));
    const r = await sendOrderToDropi(db, fakeDropi(() => { throw new Error('socket hang up'); }), orderId);
    expect(r.ok).toBe(false);
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
    expect(o!.dropiStatus).toBe('unknown');
  });
});
