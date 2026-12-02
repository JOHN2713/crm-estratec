import { and, eq } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import { createDb } from './client';
import { accounts, pipelineStages, settings, users } from './schema/index';

const ADMIN_EMAIL = 'admin@local.test';
const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'admin12345';

const STAGES = [
  { name: 'Lead', color: '#64748b' },
  { name: 'Interesado', color: '#0ea5e9' },
  { name: 'Pedido creado', color: '#8b5cf6' },
  { name: 'Confirmado', color: '#f59e0b' },
  { name: 'Enviado', color: '#6366f1' },
  { name: 'Entregado', color: '#16a34a', isWon: true },
  { name: 'Rechazado', color: '#dc2626', isLost: true },
];

const DEFAULT_SETTINGS: Record<string, unknown> = {
  business_hours: {
    timezone: 'America/Guayaquil',
    days: {
      mon: [['08:00', '22:00']],
      tue: [['08:00', '22:00']],
      wed: [['08:00', '22:00']],
      thu: [['08:00', '22:00']],
      fri: [['08:00', '22:00']],
      sat: [],
      sun: [],
    },
  },
  out_of_hours_message:
    'Nuestros asesores atienden de lunes a viernes de 8:00 a 22:00 🕗 Ya dejamos tu mensaje en la fila y te escribiremos apenas estemos disponibles. Mientras tanto, puedes escribir *menu* para ver productos o hacer tu pedido 😊',
  assignment_strategy: 'round_robin',
  business_name: 'Estratec',
};

const { db, sql } = createDb();

try {
  await db.transaction(async (tx) => {
    // Admin user + credential account (Better Auth format)
    const [admin] = await tx
      .insert(users)
      .values({ name: 'Administrador', email: ADMIN_EMAIL, role: 'admin', emailVerified: true })
      .onConflictDoUpdate({ target: users.email, set: { role: 'admin' } })
      .returning();
    if (!admin) throw new Error('admin upsert failed');

    const [existing] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.userId, admin.id), eq(accounts.providerId, 'credential')));
    if (!existing) {
      await tx.insert(accounts).values({
        userId: admin.id,
        accountId: admin.id,
        providerId: 'credential',
        password: await hashPassword(adminPassword),
      });
    }

    // Pipeline stages: only when empty, so re-running the seed is safe
    if ((await tx.$count(pipelineStages)) === 0) {
      await tx.insert(pipelineStages).values(STAGES.map((s, i) => ({ ...s, order: i + 1 })));
    }

    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      await tx.insert(settings).values({ key, value }).onConflictDoNothing({ target: settings.key });
    }
  });
  console.log(`[db] seed ok — admin: ${ADMIN_EMAIL}`);
} catch (err) {
  console.error('[db] seed failed:', err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
