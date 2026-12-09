import { and, eq, isNotNull, notInArray } from 'drizzle-orm';
import { activityLog, contacts, orders, products, type Db } from '@crm/db';
import { DropiNotConnectedError, DropiToolError, type DropiMcp } from '@crm/dropi';
import { advanceStage } from './commerce';
import { normalizeProvince } from './ecuador';

const fold = (s: string) =>
  s
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** wa_id "593999774777" → national "0999774777" (how Ecuadorian couriers dial). */
export function toNationalPhone(waId: string, countryCode = '593'): string {
  return waId.startsWith(countryCode) ? `0${waId.slice(countryCode.length)}` : waId;
}

/** "María José Pérez Gómez" → { name: "María José", surname: "Pérez Gómez" } */
export function splitName(full: string): { name: string; surname: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length === 1) return { name: parts[0]!, surname: '.' };
  if (parts.length === 2) return { name: parts[0]!, surname: parts[1]! };
  const half = Math.ceil(parts.length / 2);
  return { name: parts.slice(0, half).join(' '), surname: parts.slice(half).join(' ') };
}

interface DropiCity {
  id: number;
  department_id: number;
  name: string;
  cod_dane?: string;
  zip_code?: string | null;
}

/** One carrier option for an order, as stored in orders.shipping_quotes. */
export interface ShippingQuote {
  carrierId: number | null;
  carrier: string;
  cost: number | null;
  /** reason Dropi gives when this carrier cannot ship it */
  error: string | null;
}
interface DropiDepartment {
  id: number;
  name: string;
}

const itemsOf = <T>(v: unknown): T[] => (Array.isArray((v as { items?: unknown })?.items) ? ((v as { items: T[] }).items) : []);

/** Finds Dropi's spelling of the city inside the province (avoids "Quito" → "Puerto Quito"). */
export async function resolveDropiCity(
  dropi: DropiMcp,
  province: string,
  city: string,
): Promise<{ city: string; province: string; cityId: number; codDane: string | null; zipCode: string | null }> {
  const canonical = normalizeProvince(province);
  if (!canonical) throw new Error(`Provincia no válida: ${province}`);
  const departments = itemsOf<DropiDepartment>(await dropi.callTool('list_departments', {}));
  const dept = departments.find((d) => fold(d.name) === fold(canonical));
  if (!dept) throw new Error(`Dropi no tiene la provincia ${canonical}`);

  const found = itemsOf<DropiCity>(await dropi.callTool('search_cities', { name: city.trim() })).filter((c) => c.department_id === dept.id);
  const exact = found.find((c) => fold(c.name) === fold(city));
  const pick = exact ?? (found.length === 1 ? found[0] : undefined);
  if (!pick) {
    throw new Error(
      found.length
        ? `Hay varias ciudades parecidas a "${city}" en ${dept.name}: ${found.map((c) => c.name).join(', ')}. Corrige la ciudad del pedido.`
        : `Dropi no encontró la ciudad "${city}" en ${dept.name}. Corrige la ciudad del pedido.`,
    );
  }
  return { city: pick.name, province: dept.name, cityId: pick.id, codDane: pick.cod_dane || null, zipCode: pick.zip_code ?? null };
}

/**
 * Asks Dropi what each carrier charges to deliver this order (cash on delivery) and stores
 * the options on the order, cheapest first. Quoting reserves nothing in Dropi.
 */
export async function quoteOrderShipping(db: Db, dropi: DropiMcp, orderId: string): Promise<{ ok: boolean; quotes: ShippingQuote[]; message: string }> {
  const [row] = await db
    .select({ order: orders, product: products })
    .from(orders)
    .leftJoin(products, eq(products.id, orders.productId))
    .where(eq(orders.id, orderId));
  if (!row) return { ok: false, quotes: [], message: 'Pedido no encontrado' };
  const { order, product } = row;
  if (!product?.dropiProductId) return { ok: false, quotes: [], message: `“${order.productName}” no está vinculado a Dropi` };
  if (!order.province) return { ok: false, quotes: [], message: 'El pedido no tiene provincia' };

  try {
    const place = await resolveDropiCity(dropi, order.province, order.city);
    const [quote, carriers] = await Promise.all([
      dropi.callTool('quote_shipping', {
        cash_on_delivery: true,
        destination_city: { id: place.cityId, ...(place.codDane && { dane_code: place.codDane }), zip_code: place.zipCode },
        products: [
          {
            id: product.dropiProductId,
            type: product.dropiVariationId ? 'VARIABLE' : 'SIMPLE',
            quantity: order.quantity,
            price: order.unitPrice,
            ...(product.dropiVariationId && { variation_id: product.dropiVariationId }),
          },
        ],
        direction: order.address,
      }) as Promise<{ carriers?: { carrier?: string; shipping_cost?: number | null; error?: string | null }[] }>,
      dropi.callTool('list_carriers', {}) as Promise<{ items?: { id: number; name: string }[] }>,
    ]);
    const ids = new Map((carriers.items ?? []).map((c) => [fold(c.name), c.id]));
    const quotes: ShippingQuote[] = (quote.carriers ?? [])
      .map((c) => ({
        carrierId: ids.get(fold(c.carrier ?? '')) ?? null,
        carrier: c.carrier ?? '¿?',
        cost: typeof c.shipping_cost === 'number' ? c.shipping_cost : null,
        error: c.error ?? null,
      }))
      .sort((a, b) => (a.cost ?? Infinity) - (b.cost ?? Infinity));

    await db.update(orders).set({ shippingQuotes: quotes, shippingQuotedAt: new Date() }).where(eq(orders.id, orderId));
    const usable = quotes.filter((q) => q.cost != null && q.carrierId != null);
    return {
      ok: usable.length > 0,
      quotes,
      message: usable.length ? `${usable.length} transportadoras disponibles` : 'Ninguna transportadora pudo cotizar este envío',
    };
  } catch (err) {
    return { ok: false, quotes: [], message: (err as Error).message };
  }
}

/** Carriers the agent can choose (quoted with a price and known id). */
export function usableQuotes(quotes: unknown): ShippingQuote[] {
  return (Array.isArray(quotes) ? (quotes as ShippingQuote[]) : []).filter((q) => q.cost != null && q.carrierId != null);
}

export interface DropiSendResult {
  ok: boolean;
  message: string;
}

/** Creates the order in Dropi (real delivery). Idempotent: never sends an order twice. */
export async function sendOrderToDropi(db: Db, dropi: DropiMcp, orderId: string, opts: { countryCode?: string } = {}): Promise<DropiSendResult> {
  const [row] = await db
    .select({ order: orders, product: products, waId: contacts.waId })
    .from(orders)
    .innerJoin(contacts, eq(contacts.id, orders.contactId))
    .leftJoin(products, eq(products.id, orders.productId))
    .where(eq(orders.id, orderId));
  if (!row) return { ok: false, message: 'Pedido no encontrado' };
  const { order, product, waId } = row;

  const fail = async (message: string, status = 'error') => {
    await db.update(orders).set({ dropiStatus: status, dropiError: message.slice(0, 500) }).where(eq(orders.id, orderId));
    await db.insert(activityLog).values({ entityType: 'order', entityId: orderId, action: 'order.dropi_failed', actorType: 'system', data: { error: message.slice(0, 500) } });
    return { ok: false, message: `No se creó en Dropi: ${message}` };
  };

  if (order.dropiOrderId) return { ok: true, message: `Ya estaba en Dropi (orden ${order.dropiOrderId}).` };
  if (order.status !== 'confirmed') return { ok: false, message: 'Solo se envían a Dropi pedidos confirmados.' };
  if (!product?.dropiProductId) return fail(`el producto "${order.productName}" no está vinculado a un producto de Dropi (Productos → ID de Dropi)`, 'pending_mapping');
  if (!order.province) return fail('el pedido no tiene provincia');

  try {
    const place = await resolveDropiCity(dropi, order.province, order.city);
    const { name, surname } = splitName(order.customerName);
    const result = (await dropi.callTool('create_order', {
      name,
      surname,
      dir: order.address,
      state: place.province,
      city: place.city,
      phone: toNationalPhone(waId, opts.countryCode),
      rate_type: 'CON RECAUDO',
      notes: [`CRM #${order.number}`, order.notes].filter(Boolean).join(' · ').slice(0, 300),
      shop_order_id: order.id,
      shop_order_number: String(order.number),
      // carrier chosen by the agent; omitted → Dropi picks one
      ...(order.distributionCompanyId && { distribution_company_id: order.distributionCompanyId }),
      products: [
        {
          id: product.dropiProductId,
          price: order.unitPrice,
          quantity: order.quantity,
          ...(product.dropiVariationId && { variation_id: product.dropiVariationId }),
        },
      ],
    })) as Record<string, unknown> | string;

    const obj = typeof result === 'object' && result ? result : {};
    const nested = (obj.order ?? obj.objects ?? obj.data ?? {}) as Record<string, unknown>;
    const dropiId = String(obj.order_id ?? obj.id ?? nested.id ?? nested.order_id ?? '');
    if (!dropiId) return fail(`Dropi respondió sin número de orden: ${JSON.stringify(result).slice(0, 200)}`, 'unknown');
    const status = String(obj.status ?? nested.status ?? 'PENDIENTE CONFIRMACION');

    await db
      .update(orders)
      .set({ dropiOrderId: dropiId, dropiStatus: status, dropiError: null, dropiSentAt: new Date() })
      .where(eq(orders.id, orderId));
    await db.insert(activityLog).values({
      entityType: 'order',
      entityId: orderId,
      action: 'order.dropi_created',
      actorType: 'system',
      data: { dropiOrderId: dropiId, status, city: place.city, province: place.province, carrier: order.shippingCarrier },
    });
    return { ok: true, message: `Orden Dropi #${dropiId} creada (${status}).` };
  } catch (err) {
    if (err instanceof DropiNotConnectedError) return fail(err.message, 'not_connected');
    if (err instanceof DropiToolError) return fail(err.message);
    // Network error after sending: the order might exist. Do not retry blindly.
    return fail(`sin respuesta clara de Dropi (${(err as Error).message}). Revisa en Dropi antes de reintentar.`, 'unknown');
  }
}

/** One line for the agent's approval message, or null if Dropi has no data for that phone. */
export async function buyerInsight(dropi: DropiMcp, waId: string, countryCode = '593'): Promise<string | null> {
  try {
    const r = (await dropi.callTool('get_customer_fingerprint_profile', { phone: toNationalPhone(waId, countryCode) })) as
      | { delivery_probability?: number | string; return_probability?: number | string; risk_label?: string; buyer_type?: string }
      | string;
    if (typeof r !== 'object' || r == null || r.delivery_probability == null) return '📊 Comprador nuevo en Dropi (sin historial)';
    const pct = (v: number | string | undefined) => {
      const n = Number(v);
      return Number.isFinite(n) ? `${Math.round(n <= 1 ? n * 100 : n)}%` : String(v);
    };
    return `📊 Dropi: entrega ${pct(r.delivery_probability)} · devolución ${pct(r.return_probability)}${r.risk_label ? ` · riesgo ${r.risk_label}` : ''}`;
  } catch {
    return null; // never block an approval because of the insight
  }
}

/** Dropi status → CRM order status + funnel stage. */
export function mapDropiStatus(status: string): { order: 'confirmed' | 'shipped' | 'delivered' | 'rejected' | 'cancelled'; stage: string | null } {
  const s = fold(status).replace(/_/g, ' ');
  if (s === 'ENTREGADO') return { order: 'delivered', stage: 'Entregado' };
  if (s.startsWith('DEVOLUCION') || s === 'RECHAZADO') return { order: 'rejected', stage: 'Rechazado' };
  if (s === 'CANCELADO' || s === 'GUIA ANULADA') return { order: 'cancelled', stage: null };
  if (['PENDIENTE CONFIRMACION', 'PENDIENTE', 'GENERANDO GUIA', 'ERROR GENERANDO GUIA'].includes(s)) return { order: 'confirmed', stage: null };
  return { order: 'shipped', stage: 'Enviado' };
}

/** Polls Dropi for orders still in progress and updates status + funnel. */
export async function syncDropiStatuses(db: Db, dropi: DropiMcp, limit = 50) {
  const open = await db
    .select({ id: orders.id, dropiOrderId: orders.dropiOrderId, dropiStatus: orders.dropiStatus, contactId: orders.contactId, status: orders.status })
    .from(orders)
    .where(and(isNotNull(orders.dropiOrderId), notInArray(orders.status, ['delivered', 'rejected', 'cancelled'])))
    .limit(limit);

  let changed = 0;
  for (const o of open) {
    const r = (await dropi.callTool('get_order', { id: o.dropiOrderId! }).catch(() => null)) as Record<string, unknown> | null;
    const status = r && typeof r === 'object' ? String(r.status ?? (r.order as Record<string, unknown> | undefined)?.status ?? '') : '';
    if (!status || status === o.dropiStatus) continue;
    const mapped = mapDropiStatus(status);
    await db.update(orders).set({ dropiStatus: status, status: mapped.order }).where(eq(orders.id, o.id));
    if (mapped.stage) await advanceStage(db, o.contactId, mapped.stage);
    await db.insert(activityLog).values({
      entityType: 'order',
      entityId: o.id,
      action: 'order.dropi_status',
      actorType: 'system',
      data: { from: o.dropiStatus, to: status },
    });
    changed++;
  }
  return { checked: open.length, changed };
}
