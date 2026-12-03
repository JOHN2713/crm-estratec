import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, orders, products } from '@crm/db';
import { resetDb } from '@crm/db/test';
import type { DropiMcp } from '@crm/dropi';
import { parseWebhook } from '@crm/whatsapp';
import { createOrder } from './commerce';
import { mapDropiStatus, resolveDropiCity, sendOrderToDropi, splitName, toNationalPhone } from './dropi-orders';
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
    expect(await resolveDropiCity(fakeDropi(), 'Pichincha', 'quito')).toEqual({ city: 'QUITO', province: 'PICHINCHA' });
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
