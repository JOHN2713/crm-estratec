import { fileURLToPath } from 'node:url';
import { sql as dsql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import type { Db } from '../src/client';
import { testDatabaseUrl } from './vitest-env';

export { testDatabaseUrl };

/** Vitest globalSetup: create crm_test if missing and apply migrations. */
export default async function globalSetup() {
  const testUrl = new URL(testDatabaseUrl());
  const dbName = testUrl.pathname.slice(1);
  const adminUrl = new URL(testUrl);
  adminUrl.pathname = '/postgres';

  const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
  const [exists] = await admin`select 1 from pg_database where datname = ${dbName}`;
  if (!exists) {
    await admin.unsafe(`create database "${dbName}"`).catch((err: { code?: string }) => {
      if (err.code !== '42P04' && err.code !== '23505') throw err; // created concurrently
    });
  }
  await admin.end();

  const sql = postgres(testUrl.toString(), { max: 1, onnotice: () => {} });
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
  });
  await sql.end();
}

/** Wipes CRM data between tests (keeps pipeline stages). */
export async function resetDb(db: Db) {
  await db.execute(
    dsql`truncate table messages, conversations, contact_tags, contacts, webhook_events, message_templates, activity_log, notes restart identity cascade`,
  );
  const stages = await db.execute(dsql`select count(*)::int as n from pipeline_stages`);
  if ((stages[0] as { n: number }).n === 0) {
    await db.execute(dsql`insert into pipeline_stages (name, "order") values ('Lead', 1), ('Interesado', 2)`);
  }
}
