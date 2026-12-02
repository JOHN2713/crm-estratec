import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDb } from './client';

const { db, sql } = createDb();
const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));

try {
  await migrate(db, { migrationsFolder });
  console.log('[db] migrations applied');
} catch (err) {
  console.error('[db] migration failed:', err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
