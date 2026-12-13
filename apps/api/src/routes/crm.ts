import { and, asc, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { drainQueue, notifyAssignedAgent, createOrder, normalizePhone, type AgentAlertDeps } from '@crm/core';
import { activityLog, contacts, conversations, orders, products, users } from '@crm/db';
import { OUTGOING_JOB_OPTIONS, SOCKET_EVENTS } from '@crm/shared';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';

const ProductBody = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).nullish(),
  price: z.coerce.number().positive().max(100_000),
  imageKey: z
    .string()
    .regex(/^outbound\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.(jpg|png)$/, 'La foto debe ser JPG o PNG')
    .nullish(),
  imageMime: z.enum(['image/jpeg', 'image/png']).nullish(),
  sku: z.string().trim().max(60).nullish(),
  dropiProductId: z.coerce.number().int().positive().nullish(),
  dropiVariationId: z.coerce.number().int().positive().nullish(),
  isActive: z.boolean().default(true),
  sortOrder: z.coerce.number().int().min(0).max(10_000).default(0),
});

/** Conversation actions, agent presence, products and orders. Requires a session. */
export async function crmRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth, publisher, storage } = deps;

  // WhatsApp heads-up to agents when a chat lands on them (best-effort)
  const agentAlerts: AgentAlertDeps = {
    db,
    publisher,
    enqueueOutgoing: (messageId) => deps.outgoingQueue.add('send', { messageId }, { ...OUTGOING_JOB_OPTIONS, jobId: messageId }),
    webUrl: deps.env.WEB_URL,
  };
  const alertAgent = (conversationId: string, userId: string) =>
    notifyAssignedAgent(agentAlerts, conversationId, userId).catch((err) => app.log.warn({ err }, 'agent WhatsApp alert failed'));

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    req.user = user;
  });

  const log = (conversationId: string, action: string, actorId: string, data: Record<string, unknown> = {}) =>
    db.insert(activityLog).values({ entityType: 'conversation', entityId: conversationId, action, actorType: 'user', actorId, data });

  const emitConversation = async (conversation: typeof conversations.$inferSelect) => {
    await publisher.emit(SOCKET_EVENTS.conversationUpdated, { conversation }, { userId: conversation.assignedTo });
  };

  // ---------------- presence ----------------

  app.get('/api/me/presence', async (req) => {
    const [u] = await db.select({ isOnline: users.isOnline }).from(users).where(eq(users.id, req.user!.id));
    return { online: u?.isOnline ?? false };
  });

  app.post('/api/me/presence', async (req) => {
    const { online } = z.object({ online: z.boolean() }).parse(req.body);
    await db.update(users).set({ isOnline: online }).where(eq(users.id, req.user!.id));
    let assigned: { conversationId: string; userId: string }[] = [];
    if (online) {
      // pick up conversations that were waiting in the general queue
      assigned = await drainQueue(db);
      for (const a of assigned) {
        await publisher.emit(SOCKET_EVENTS.conversationAssigned, a, { userId: a.userId });
        await alertAgent(a.conversationId, a.userId);
      }
      if (assigned.length) await publisher.emit(SOCKET_EVENTS.conversationUpdated, { reason: 'queue_drained' });
    }
    return { online, assigned: assigned.length };
  });

  app.get('/api/users', async () =>
    db
      .select({ id: users.id, name: users.name, role: users.role, isOnline: users.isOnline, isActive: users.isActive })
      .from(users)
      .where(eq(users.isActive, true))
      .orderBy(asc(users.name)),
  );

  // ---------------- conversation actions ----------------

  app.post('/api/conversations/:id/take', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const me = req.user!;
    const [c] = await db
      .update(conversations)
      .set({ assignedTo: me.id, status: 'open', botActive: false, botState: null, unreadCount: 0 })
      .where(and(eq(conversations.id, id)))
      .returning();
    if (!c) return reply.code(404).send({ error: 'not found' });
    await log(id, 'conversation.taken', me.id);
    await emitConversation(c);
    return c;
  });

  app.post('/api/conversations/:id/return-to-bot', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [c] = await db
      .update(conversations)
      .set({ botActive: true, status: 'bot', assignedTo: null, botState: null, handoffReason: null, unreadCount: 0 })
      .where(eq(conversations.id, id))
      .returning();
    if (!c) return reply.code(404).send({ error: 'not found' });
    await log(id, 'conversation.returned_to_bot', req.user!.id);
    await emitConversation(c);
    return c;
  });

  app.post('/api/conversations/:id/close', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [c] = await db
      .update(conversations)
      .set({ status: 'closed', botActive: false, botState: null, unreadCount: 0 })
      .where(eq(conversations.id, id))
      .returning();
    if (!c) return reply.code(404).send({ error: 'not found' });
    await log(id, 'conversation.closed', req.user!.id);
    await emitConversation(c);
    return c;
  });

  app.post('/api/conversations/:id/assign', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { userId } = z.object({ userId: z.uuid() }).parse(req.body);
    if (req.user!.role !== 'admin' && userId !== req.user!.id) return reply.code(403).send({ error: 'forbidden' });
    const [target] = await db.select().from(users).where(and(eq(users.id, userId), eq(users.isActive, true)));
    if (!target) return reply.code(404).send({ error: 'user not found' });
    const [c] = await db
      .update(conversations)
      .set({ assignedTo: userId, status: 'open', botActive: false, botState: null })
      .where(eq(conversations.id, id))
      .returning();
    if (!c) return reply.code(404).send({ error: 'not found' });
    await log(id, 'conversation.assigned', req.user!.id, { strategy: 'manual', userId, userName: target.name });
    await publisher.emit(SOCKET_EVENTS.conversationAssigned, { conversationId: id, userId }, { userId });
    await alertAgent(id, userId);
    await emitConversation(c);
    return c;
  });

  // ---------------- products ----------------

  app.get('/api/products', async () =>
    db.select().from(products).orderBy(asc(products.sortOrder), asc(products.name)),
  );

  app.post('/api/products', async (req, reply) => {
    const parsed = ProductBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const [p] = await db.insert(products).values(parsed.data).returning();
    return reply.code(201).send(p);
  });

  app.put('/api/products/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const parsed = ProductBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', issues: parsed.error.issues });
    const [p] = await db.update(products).set(parsed.data).where(eq(products.id, id)).returning();
    if (!p) return reply.code(404).send({ error: 'not found' });
    return p;
  });

  app.delete('/api/products/:id', async (req, reply) => {
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Solo un administrador puede eliminar productos' });
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    // hard delete: orders and campaigns keep their snapshots and fall back to null (set null FK)
    const [p] = await db.delete(products).where(eq(products.id, id)).returning();
    if (!p) return reply.code(404).send({ error: 'not found' });
    await db.insert(activityLog).values({
      entityType: 'product',
      entityId: id,
      action: 'product.deleted',
      actorType: 'user',
      actorId: req.user!.id,
      data: { name: p.name },
    });
    return { deleted: true, name: p.name };
  });

  app.get('/api/products/:id/image', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [p] = await db.select().from(products).where(eq(products.id, id));
    if (!p?.imageKey) return reply.code(404).send({ error: 'no image' });
    const file = await storage.get(p.imageKey);
    if (!file) return reply.code(404).send({ error: 'image file missing' });
    return reply
      .header('Content-Type', p.imageMime ?? 'image/jpeg')
      .header('Content-Length', file.size)
      .header('Cache-Control', 'private, max-age=300')
      .send(file.stream);
  });

  // ---------------- orders ----------------

  const OrderCreateBody = z.object({
    contactId: z.uuid().optional(),
    waId: z.string().trim().max(30).optional(),
    productId: z.uuid(),
    quantity: z.coerce.number().int().min(1).max(999),
    customerName: z.string().trim().min(2).max(120),
    province: z.string().trim().max(60).nullish(),
    city: z.string().trim().min(2).max(80),
    address: z.string().trim().min(4).max(300),
    notes: z.string().trim().max(500).nullish(),
  });

  /** Manual order (phone sale, etc.). Admin only; created already confirmed. */
  app.post('/api/orders', async (req, reply) => {
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Solo un administrador puede crear pedidos' });
    const parsed = OrderCreateBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: 'Revisa los datos del pedido' });
    const body = parsed.data;

    let contactId = body.contactId;
    if (!contactId) {
      const waId = body.waId?.trim() ? normalizePhone(body.waId, deps.env.DEFAULT_COUNTRY_CODE) : null;
      if (!waId) return reply.code(400).send({ error: 'invalid_phone', message: 'Indica el WhatsApp del cliente' });
      const [contact] = await db
        .insert(contacts)
        .values({ waId, phone: `+${waId}`, name: body.customerName, city: body.city, source: 'manual' })
        .onConflictDoUpdate({ target: contacts.waId, set: { waId } })
        .returning();
      contactId = contact!.id;
    }

    const [product] = await db.select({ id: products.id }).from(products).where(eq(products.id, body.productId));
    if (!product) return reply.code(404).send({ error: 'product_not_found', message: 'Producto no encontrado' });

    const order = await createOrder(db, {
      contactId,
      conversationId: null,
      productId: body.productId,
      quantity: body.quantity,
      customerName: body.customerName,
      province: body.province ?? null,
      city: body.city,
      address: body.address,
      notes: body.notes ?? null,
      createdBy: { type: 'user', userId: req.user!.id },
    });
    // an order registered by an admin is already approved by them
    const [confirmed] = await db
      .update(orders)
      .set({ status: 'confirmed', reviewedByUserId: req.user!.id, reviewedAt: new Date() })
      .where(eq(orders.id, order.id))
      .returning();
    await db.insert(activityLog).values({
      entityType: 'order',
      entityId: order.id,
      action: 'order.status_changed',
      actorType: 'user',
      actorId: req.user!.id,
      data: { status: 'confirmed', via: 'manual_create' },
    });
    return reply.code(201).send(confirmed);
  });

  const OrderEditBody = z.object({
    productId: z.uuid().optional(),
    quantity: z.coerce.number().int().min(1).max(999).optional(),
    customerName: z.string().trim().min(2).max(120).optional(),
    province: z.string().trim().max(60).nullish(),
    city: z.string().trim().min(2).max(80).optional(),
    address: z.string().trim().min(4).max(300).optional(),
    notes: z.string().trim().max(500).nullish(),
  });

  /** Edit an order while it is still pending approval. Admin only. */
  app.put('/api/orders/:id', async (req, reply) => {
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Solo un administrador puede editar pedidos' });
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const parsed = OrderEditBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: 'Revisa los datos del pedido' });
    const body = parsed.data;

    const [order] = await db.select().from(orders).where(eq(orders.id, id));
    if (!order) return reply.code(404).send({ error: 'not found' });
    if (order.status !== 'pending_confirmation' || order.dropiOrderId) {
      return reply.code(409).send({ error: 'not_editable', message: 'Solo se pueden editar pedidos pendientes de aprobar' });
    }

    let productName = order.productName;
    let unitPrice = order.unitPrice;
    if (body.productId && body.productId !== order.productId) {
      const [product] = await db.select().from(products).where(eq(products.id, body.productId));
      if (!product) return reply.code(404).send({ error: 'product_not_found', message: 'Producto no encontrado' });
      productName = product.name;
      unitPrice = product.price;
    }
    const quantity = body.quantity ?? order.quantity;

    const [updated] = await db
      .update(orders)
      .set({
        productId: body.productId ?? order.productId,
        productName,
        unitPrice,
        quantity,
        total: Math.round(unitPrice * quantity * 100) / 100,
        customerName: body.customerName ?? order.customerName,
        province: body.province === undefined ? order.province : body.province,
        city: body.city ?? order.city,
        address: body.address ?? order.address,
        notes: body.notes === undefined ? order.notes : body.notes,
        // the products/carriers quoted before no longer match the edited order
        shippingQuotes: null,
        shippingQuotedAt: null,
      })
      .where(eq(orders.id, id))
      .returning();
    await db.insert(activityLog).values({
      entityType: 'order',
      entityId: id,
      action: 'order.edited',
      actorType: 'user',
      actorId: req.user!.id,
      data: { number: order.number },
    });
    return updated;
  });

  /** Delete an order that was never sent to Dropi. Admin only. */
  app.delete('/api/orders/:id', async (req, reply) => {
    if (req.user!.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Solo un administrador puede eliminar pedidos' });
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [order] = await db.select().from(orders).where(eq(orders.id, id));
    if (!order) return reply.code(404).send({ error: 'not found' });
    if (order.dropiOrderId) {
      return reply.code(409).send({ error: 'already_in_dropi', message: `El pedido ya está en Dropi (#${order.dropiOrderId}); cancélalo allí` });
    }
    await db.delete(orders).where(eq(orders.id, id));
    await db.insert(activityLog).values({
      entityType: 'order',
      entityId: id,
      action: 'order.deleted',
      actorType: 'user',
      actorId: req.user!.id,
      data: { number: order.number, customer: order.customerName, total: order.total },
    });
    return { deleted: true, number: order.number };
  });

  app.get('/api/orders', async () =>
    db
      .select({
        order: orders,
        contact: { id: contacts.id, waId: contacts.waId, name: contacts.name, profileName: contacts.profileName },
      })
      .from(orders)
      .innerJoin(contacts, eq(contacts.id, orders.contactId))
      .orderBy(desc(orders.createdAt))
      .limit(300),
  );

  app.patch('/api/orders/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { status } = z
      .object({ status: z.enum(['pending_confirmation', 'confirmed', 'shipped', 'delivered', 'rejected', 'cancelled']) })
      .parse(req.body);
    const [o] = await db.update(orders).set({ status }).where(eq(orders.id, id)).returning();
    if (!o) return reply.code(404).send({ error: 'not found' });
    await db.insert(activityLog).values({
      entityType: 'order',
      entityId: id,
      action: 'order.status_changed',
      actorType: 'user',
      actorId: req.user!.id,
      data: { status },
    });
    return o;
  });
}
