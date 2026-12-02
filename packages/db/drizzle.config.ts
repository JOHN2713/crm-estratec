import { defineConfig } from 'drizzle-kit';
import { loadEnv } from '@crm/shared/env';

const env = loadEnv();

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  dbCredentials: { url: env.DATABASE_URL },
  casing: 'snake_case',
});
