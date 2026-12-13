import { and, eq, isNotNull, ne } from 'drizzle-orm';
import {
  activityLog,
  contacts,
  conversations,
  messageTemplates,
  orders,
  users,
  type Db,
} from '@crm/db';
import { SOCKET_EVENTS, type Publisher } from '@crm/shared';
import type { OutgoingContent } from '@crm/whatsapp';
import { usableQuotes } from './dropi-orders';
import { createOutboundMessage } from './outbound';
import { isWindowOpen } from './window';

/** Name of the UTILITY template used when an approver's 24h window is closed. */
export const APPROVAL_TEMPLATE_NAME = 'nuevo_pedido_asesor';

/** Suggested content for that template (created from Ajustes → Bot IA). */
export const APPROVAL_TEMPLATE = {
  name: APPROVAL_TEMPLATE_NAME,
  language: 'es',
  category: 'UTILITY' as const,
  body: '🛒 Nuevo pedido #{{1}} por aprobar.\n\nCliente: {{2}}\nProducto: {{3}}\nTotal: {{4}}\nEntrega: {{5}}\n\nRevísalo y apruébalo para enviarlo a Dropi.',
  buttons: ['Aprobar', 'Rechazar'],
  examples: { body: ['1024', 'María Pérez', '2 x Impresora E300', '$159.98', 'Quito, Pichincha'] },
};

export interface ApprovalDeps {
  db: Db;
  publisher: Publisher;
  enqueueOutgoing: (messageId: string) => Promise<unknown>;
  /** called after an order is approved (sends it to Dropi when configured) */
  onApproved?: (orderId: string) => Promise<{ ok: boolean; message: string }>;
  /** one line about the buyer's delivery history (Dropi fingerprint), shown to approvers */
  buyerInsight?: (waId: string) => Promise<string | null>;
  /** quotes the carriers for an order and stores them on it (Dropi) */
  quoteShipping?: (orderId: string) => Promise<unknown>;
}

type Order = typeof orders.$inferSelect;
const money = (n: number) => `$${Number(n).toFixed(2)}`;

/** approve:<orderId>[:<carrierId>] · reject:<orderId> */
export const APPROVAL_PAYLOAD = /^(approve|reject):([0-9a-f-]{36})(?::(\d+))?$/;

/**
 * WhatsApp list to approve the order choosing the carrier (one tap = carrier + approval).
 * Lists allow 10 rows: up to 9 carriers + "Rechazar".
 */
export function carrierChoiceMessage(order: Order, body: string): OutgoingContent | null {
  const options = usableQuotes(order.shippingQuotes).slice(0, 9);
  if (!options.length) return null;
  return {
    kind: 'list',
    body,
    buttonText: 'Aprobar o rechazar',
    footer: 'Elige la transportadora para aprobar',
    sections: [
      {
        title: 'Aprobar con…',
        rows: options.map((q, i) => ({
          id: `approve:${order.id}:${q.carrierId}`,
          title: `✅ ${q.carrier}`.slice(0, 24),
          description: `Envío ${money(q.cost!)}${i === 0 ? ' · la más barata' : ''}`,
        })),
      },
      { title: 'No enviar', rows: [{ id: `reject:${order.id}`, title: '❌ Rechazar pedido', description: 'El chat pasa a ti para hablar con el cliente' }] },
    ],
  };
}

function shippingLines(order: Order): string {
  const options = usableQuotes(order.shippingQuotes);
  if (!options.length) return '';
  return `\n\n🚚 Envío: ${options.map((q) => `${q.carrier} ${money(q.cost!)}`).join(' · ')}`;
}

/** Non-closed conversation of a contact, opening one if needed (keeps the 24h window). */
export async function conversationFor(db: Db, contactId: string) {
  const [open] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.contactId, contactId), ne(conversations.status, 'closed')));
  if (open) return open;
  const [contact] = await db.select().from(contacts).where(eq(contacts.id, contactId));
  const [created] = await db
    .insert(conversations)
    .values({
      contactId,
      status: 'bot',
      botActive: true,
      lastInboundAt: contact?.lastInboundAt ?? null,
      windowExpiresAt: contact?.lastInboundAt ? new Date(contact.lastInboundAt.getTime() + 86_400_000) : null,
    })
    .returning();
  return created!;
}

/** Sends a system message in a conversation and queues it. Returns false if it could not be sent. */
export async function sendSystem(deps: ApprovalDeps, conversationId: string, content: OutgoingContent, displayBody?: string) {
  try {
    const { message } = await createOutboundMessage(deps.db, { conversationId, content, displayBody, sender: { type: 'system' } });
    await deps.enqueueOutgoing(message.id);
    await deps.publisher.emit(SOCKET_EVENTS.messageNew, { message, conversationId });
    return true;
  } catch {
    return false; // e.g. 24h window closed for free-form content
  }
}

function orderSummary(o: Order) {
  const place = [o.city, o.province].filter(Boolean).join(', ');
  return {
    client: o.customerName,
    product: `${o.quantity} x ${o.productName}`,
    total: money(o.total),
    delivery: place,
    text: [
      `🛒 *Pedido #${o.number} por aprobar*`,
      '',
      `👤 ${o.customerName}`,
      `📦 ${o.quantity} x ${o.productName}`,
      `💵 Total al recibir: *${money(o.total)}*`,
      `📍 ${place}`,
      `🏠 ${o.address}${o.notes ? `\n📝 ${o.notes}` : ''}`,
    ].join('\n'),
  };
}

/**
 * Notifies every active agent with a WhatsApp number and order notifications on.
 * Inside the agent's 24h window: interactive buttons. Outside: the approved template, if any.
 */
export async function notifyApprovers(deps: ApprovalDeps, orderId: string) {
  const { db } = deps;
  // quote carriers first so the agent chooses one while approving
  if (deps.quoteShipping) await deps.quoteShipping(orderId).catch(() => null);
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) return { notified: 0, skipped: 0 };

  const approvers = await db
    .select({ id: users.id, name: users.name, phone: users.whatsappPhone })
    .from(users)
    .where(and(eq(users.isActive, true), eq(users.notifyOrders, true), isNotNull(users.whatsappPhone)));

  const [template] = await db
    .select()
    .from(messageTemplates)
    .where(and(eq(messageTemplates.name, APPROVAL_TEMPLATE_NAME), eq(messageTemplates.status, 'APPROVED')));

  const s = orderSummary(order);
  if (deps.buyerInsight) {
    const [buyer] = await db.select({ waId: contacts.waId }).from(contacts).where(eq(contacts.id, order.contactId));
    const insight = buyer ? await deps.buyerInsight(buyer.waId) : null;
    if (insight) s.text += `\n\n${insight}`;
  }
  let notified = 0;
  const skipped: string[] = [];

  for (const a of approvers) {
    // approvers are WhatsApp contacts of the business number too
    const [contact] = await db
      .insert(contacts)
      .values({ waId: a.phone!, phone: `+${a.phone}`, name: a.name, source: 'manual' })
      .onConflictDoUpdate({ target: contacts.waId, set: { waId: a.phone! } })
      .returning();
    const conv = await conversationFor(db, contact!.id);

    let sent = false;
    if (isWindowOpen(conv.windowExpiresAt)) {
      const list = carrierChoiceMessage(order, `${s.text}${shippingLines(order)}`);
      sent = await sendSystem(
        deps,
        conv.id,
        list ?? {
          kind: 'buttons',
          body: s.text,
          footer: 'Responde con un botón',
          buttons: [
            { id: `approve:${order.id}`, title: '✅ Aprobar' },
            { id: `reject:${order.id}`, title: '❌ Rechazar' },
          ],
        },
      );
    } else if (template) {
      sent = await sendSystem(
        deps,
        conv.id,
        {
          kind: 'template',
          name: template.name,
          language: template.language,
          components: [
            {
              type: 'body',
              parameters: [String(order.number), s.client, s.product, s.total, s.delivery || order.address].map((text) => ({
                type: 'text' as const,
                text: text.slice(0, 900),
              })),
            },
            { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `approve:${order.id}` }] },
            { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `reject:${order.id}` }] },
          ],
        },
        s.text,
      );
    }
    if (sent) notified++;
    else skipped.push(a.name);
  }

  await db.insert(activityLog).values({
    entityType: 'order',
    entityId: order.id,
    action: 'order.approval_requested',
    actorType: 'system',
    data: { notified, skipped, reason: skipped.length ? 'ventana de 24 h cerrada y sin plantilla aprobada' : null },
  });
  return { notified, skipped: skipped.length };
}

export type ReviewOutcome =
  | { ok: true; order: Order; message: string }
  | { ok: false; message: string };

/**
 * Approves or rejects a pending order (from WhatsApp buttons or the CRM).
 * Approve → confirmed, customer notified, sent to Dropi. Reject → cancelled, chat handed to the agent.
 */
export async function reviewOrder(
  deps: ApprovalDeps,
  input: {
    orderId: string;
    decision: 'approve' | 'reject';
    userId: string;
    /** Dropi carrier chosen by the agent; omitted → cheapest quoted (or Dropi decides if none) */
    carrierId?: number | null;
  },
): Promise<ReviewOutcome> {
  const { db } = deps;
  const [user] = await db.select().from(users).where(and(eq(users.id, input.userId), eq(users.isActive, true)));
  if (!user) return { ok: false, message: 'Usuario no autorizado' };

  // carrier: must be one of the quoted options
  let carrier: { distributionCompanyId: number; shippingCarrier: string; shippingCost: number } | null = null;
  if (input.decision === 'approve') {
    const [current] = await db.select({ quotes: orders.shippingQuotes }).from(orders).where(eq(orders.id, input.orderId));
    const options = usableQuotes(current?.quotes);
    const chosen = input.carrierId ? options.find((q) => q.carrierId === input.carrierId) : options[0];
    if (input.carrierId && !chosen) return { ok: false, message: 'Esa transportadora no está entre las cotizadas para este pedido. Vuelve a cotizar.' };
    if (chosen) carrier = { distributionCompanyId: chosen.carrierId!, shippingCarrier: chosen.carrier, shippingCost: chosen.cost! };
  }

  const now = new Date();
  const [order] = await db
    .update(orders)
    .set({
      status: input.decision === 'approve' ? 'confirmed' : 'cancelled',
      reviewedByUserId: user.id,
      reviewedAt: now,
      ...(carrier ?? {}),
    })
    .where(and(eq(orders.id, input.orderId), eq(orders.status, 'pending_confirmation')))
    .returning();

  if (!order) {
    const [current] = await db.select().from(orders).where(eq(orders.id, input.orderId));
    return { ok: false, message: current ? `El pedido #${current.number} ya fue revisado.` : 'Pedido no encontrado.' };
  }

  await db.insert(activityLog).values({
    entityType: 'order',
    entityId: order.id,
    action: input.decision === 'approve' ? 'order.approved' : 'order.rejected',
    actorType: 'user',
    actorId: user.id,
    data: { number: order.number, by: user.name, ...(carrier && { carrier: carrier.shippingCarrier, shippingCost: carrier.shippingCost }) },
  });

  if (input.decision === 'approve') {
    if (order.conversationId) {
      await sendSystem(deps, order.conversationId, {
        kind: 'text',
        body: `✅ ¡Tu pedido #${order.number} está confirmado! ${order.quantity} x ${order.productName} por *${money(order.total)}*, que pagas al recibir.\n\nTe avisaremos cuando salga el envío 🚚`,
      });
    }
    let dropi = '';
    if (deps.onApproved) {
      const r = await deps.onApproved(order.id);
      dropi = r.ok ? ` ${r.message}` : ` ⚠ ${r.message}`;
    }
    const via = carrier ? ` Envío por ${carrier.shippingCarrier} (${money(carrier.shippingCost)}).` : '';
    return { ok: true, order, message: `✅ Pedido #${order.number} aprobado por ${user.name}.${via}${dropi}` };
  }

  // rejected: a person follows up with the customer
  if (order.conversationId) {
    await db
      .update(conversations)
      .set({ botActive: false, status: 'open', assignedTo: user.id, handoffReason: `Pedido #${order.number} rechazado: revisar con el cliente` })
      .where(eq(conversations.id, order.conversationId));
    await deps.publisher.emit(SOCKET_EVENTS.conversationAssigned, { conversationId: order.conversationId, userId: user.id }, { userId: user.id });
  }
  return { ok: true, order, message: `❌ Pedido #${order.number} rechazado. La conversación con ${order.customerName} quedó asignada a ${user.name} para que le escriba.` };
}

/**
 * Handles an approval button pressed on WhatsApp. Only active users whose WhatsApp number
 * matches the sender can approve. Returns null when the message is not an approval reply.
 */
export async function handleApprovalReply(
  deps: ApprovalDeps,
  input: { fromWaId: string; replyId: string | null; conversationId: string },
) {
  const m = input.replyId?.match(APPROVAL_PAYLOAD);
  if (!m) return null;
  const [user] = await deps.db
    .select()
    .from(users)
    .where(and(eq(users.whatsappPhone, input.fromWaId), eq(users.isActive, true)));
  if (!user) return null; // not staff: treat as a normal customer message

  const decision = m[1] as 'approve' | 'reject';
  const carrierId = m[3] ? Number(m[3]) : null;

  // "Aprobar" from the template has no carrier: ask for it now (their 24h window just opened)
  if (decision === 'approve' && !carrierId) {
    const [order] = await deps.db.select().from(orders).where(eq(orders.id, m[2]!));
    if (order?.status === 'pending_confirmation' && usableQuotes(order.shippingQuotes).length > 1) {
      const list = carrierChoiceMessage(order, `${orderSummary(order).text}${shippingLines(order)}`);
      if (list && (await sendSystem(deps, input.conversationId, list))) {
        return { ok: true as const, order, message: 'Se pidió elegir la transportadora' };
      }
    }
  }

  const outcome = await reviewOrder(deps, { orderId: m[2]!, decision, userId: user.id, carrierId });
  await sendSystem(deps, input.conversationId, { kind: 'text', body: outcome.message });
  return outcome;
}
