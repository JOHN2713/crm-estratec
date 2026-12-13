import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { hashPassword } from 'better-auth/crypto';
import { z } from 'zod';
import { normalizePhone } from '@crm/core';
import { accounts, activityLog, conversations, sessions, settings, users } from '@crm/db';
import { getSessionUser } from '../auth';
import type { AppDeps } from '../app';

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/);
const dayRanges = z
  .array(z.tuple([HHMM, HHMM]).refine(([a, b]) => a < b, 'La hora de cierre debe ser posterior a la de apertura'))
  .max(3);

const SettingsBody = z.object({
  business_name: z.string().trim().min(1).max(60),
  out_of_hours_message: z.string().trim().min(1).max(1000),
  business_hours: z.object({
    timezone: z.string().min(3),
    days: z.object({
      mon: dayRanges,
      tue: dayRanges,
      wed: dayRanges,
      thu: dayRanges,
      fri: dayRanges,
      sat: dayRanges,
      sun: dayRanges,
    }),
  }),
});

const newPassword = () => randomBytes(9).toString('base64url');

/** Admin-only: agents and business settings. */
export async function adminRoutes(app: FastifyInstance, deps: AppDeps) {
  const { db, auth } = deps;

  app.addHook('preHandler', async (req, reply) => {
    const user = await getSessionUser(auth, req.headers);
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    if (user.role !== 'admin') return reply.code(403).send({ error: 'forbidden', message: 'Solo administradores' });
    req.user = user;
  });

  const audit = (entityId: string, action: string, actorId: string, data: Record<string, unknown> = {}) =>
    db.insert(activityLog).values({ entityType: 'user', entityId, action, actorType: 'user', actorId, data });

  // ---------------- agents ----------------

  app.get('/api/admin/users', async () =>
    db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        isActive: users.isActive,
        isOnline: users.isOnline,
        maxOpenChats: users.maxOpenChats,
        whatsappPhone: users.whatsappPhone,
        notifyOrders: users.notifyOrders,
        notifyHandoffs: users.notifyHandoffs,
        openChats: sql<number>`(select count(*)::int from conversations c where c.assigned_to = ${users.id} and c.status in ('open','pending'))`,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(asc(users.name)),
  );

  app.post('/api/admin/users', async (req, reply) => {
    const parsed = z
      .object({
        name: z.string().trim().min(2).max(80),
        email: z.email().transform((e) => e.toLowerCase()),
        role: z.enum(['admin', 'agent']).default('agent'),
        maxOpenChats: z.coerce.number().int().min(1).max(200).default(20),
      })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body', message: 'Revisa el nombre y el correo' });
    const body = parsed.data;

    const [exists] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.email));
    if (exists) return reply.code(409).send({ error: 'duplicate', message: 'Ya existe un usuario con ese correo' });

    const password = newPassword();
    const user = await db.transaction(async (tx) => {
      const [u] = await tx.insert(users).values({ ...body, emailVerified: true }).returning();
      await tx.insert(accounts).values({ userId: u!.id, accountId: u!.id, providerId: 'credential', password: await hashPassword(password) });
      return u!;
    });
    await audit(user.id, 'user.created', req.user!.id, { role: body.role });
    // the password is returned once so the admin can hand it over; it is never stored in clear text
    return reply.code(201).send({ id: user.id, password });
  });

  app.patch('/api/admin/users/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = z
      .object({
        name: z.string().trim().min(2).max(80).optional(),
        role: z.enum(['admin', 'agent']).optional(),
        isActive: z.boolean().optional(),
        maxOpenChats: z.coerce.number().int().min(1).max(200).optional(),
        whatsappPhone: z.string().max(30).nullish(),
        notifyOrders: z.boolean().optional(),
        notifyHandoffs: z.boolean().optional(),
      })
      .parse(req.body);
    if (id === req.user!.id && (body.isActive === false || body.role === 'agent')) {
      return reply.code(409).send({ error: 'self', message: 'No puedes quitarte tu propio acceso de administrador' });
    }
    let whatsappPhone: string | null | undefined;
    if (body.whatsappPhone !== undefined) {
      whatsappPhone = body.whatsappPhone?.trim() ? normalizePhone(body.whatsappPhone, deps.env.DEFAULT_COUNTRY_CODE) : null;
      if (body.whatsappPhone?.trim() && !whatsappPhone) {
        return reply.code(400).send({ error: 'invalid_phone', message: 'Número de WhatsApp inválido' });
      }
      if (whatsappPhone) {
        const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.whatsappPhone, whatsappPhone));
        if (taken && taken.id !== id) return reply.code(409).send({ error: 'duplicate', message: 'Ese WhatsApp ya está asignado a otro usuario' });
      }
    }
    const [u] = await db
      .update(users)
      .set({
        ...body,
        ...(whatsappPhone !== undefined && { whatsappPhone }),
        ...(body.isActive === false && { isOnline: false }),
      })
      .where(eq(users.id, id))
      .returning({ id: users.id });
    if (!u) return reply.code(404).send({ error: 'not found' });

    if (body.isActive === false) {
      // log them out and send their open chats back to the general queue
      await db.delete(sessions).where(eq(sessions.userId, id));
      await db
        .update(conversations)
        .set({ assignedTo: null, status: 'pending' })
        .where(and(eq(conversations.assignedTo, id), inArray(conversations.status, ['open', 'pending'])));
    }
    await audit(id, 'user.updated', req.user!.id, body);
    return { ok: true };
  });

  app.post('/api/admin/users/:id/reset-password', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
    if (!u) return reply.code(404).send({ error: 'not found' });
    const password = newPassword();
    const hash = await hashPassword(password);
    const [acc] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.userId, id), eq(accounts.providerId, 'credential')));
    if (acc) await db.update(accounts).set({ password: hash }).where(eq(accounts.id, acc.id));
    else await db.insert(accounts).values({ userId: id, accountId: id, providerId: 'credential', password: hash });
    await db.delete(sessions).where(eq(sessions.userId, id));
    await audit(id, 'user.password_reset', req.user!.id);
    return { password };
  });

  // ---------------- business settings ----------------

  app.get('/api/admin/settings', async () => {
    const rows = await db
      .select()
      .from(settings)
      .where(inArray(settings.key, ['business_name', 'out_of_hours_message', 'business_hours']));
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });

  app.put('/api/admin/settings', async (req, reply) => {
    const parsed = SettingsBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', message: parsed.error.issues[0]?.message ?? 'Datos inválidos' });
    }
    for (const [key, value] of Object.entries(parsed.data)) {
      await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    }
    await db.insert(activityLog).values({
      entityType: 'settings',
      entityId: req.user!.id,
      action: 'settings.updated',
      actorType: 'user',
      actorId: req.user!.id,
      data: { keys: Object.keys(parsed.data) },
    });
    return { ok: true };
  });
}
