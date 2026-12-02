/**
 * Creates (or resets the password of) a CRM user.
 *   pnpm user:create --name "Ana Pérez" --email ana@ejemplo.com [--role agent|admin] [--password xxx]
 * Without --password a random one is generated and printed once.
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { hashPassword } from 'better-auth/crypto';
import { createDb } from './client';
import { accounts, users } from './schema/index';

const { values } = parseArgs({
  // pnpm may forward a literal "--" separator: ignore it
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    name: { type: 'string' },
    email: { type: 'string' },
    role: { type: 'string', default: 'agent' },
    password: { type: 'string' },
  },
});

const email = values.email?.trim().toLowerCase();
const name = values.name?.trim();
const role = values.role === 'admin' ? 'admin' : 'agent';
if (!email || !name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Uso: pnpm user:create --name "Nombre Apellido" --email correo@dominio.com [--role agent|admin]');
  process.exit(1);
}
if (values.password && values.password.length < 8) {
  console.error('La contraseña debe tener al menos 8 caracteres.');
  process.exit(1);
}

// readable random password: 12 chars, no ambiguous symbols
const password = values.password ?? randomBytes(9).toString('base64url');

const { db, sql } = createDb();
try {
  const [user] = await db
    .insert(users)
    .values({ name, email, role, emailVerified: true })
    .onConflictDoUpdate({ target: users.email, set: { name, role, isActive: true } })
    .returning();
  if (!user) throw new Error('user upsert failed');

  const hash = await hashPassword(password);
  const [acc] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.providerId, 'credential')));
  if (acc) await db.update(accounts).set({ password: hash }).where(eq(accounts.id, acc.id));
  else await db.insert(accounts).values({ userId: user.id, accountId: user.id, providerId: 'credential', password: hash });

  console.log(`\nUsuario listo: ${name} <${email}> (${role})`);
  console.log(`Contraseña: ${password}`);
  console.log('Guárdala ahora: no se vuelve a mostrar.\n');
} catch (err) {
  console.error('[db] create-user failed:', err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
