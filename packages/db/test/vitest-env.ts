// Loaded by vitest's config loader (plain Node), so it must not import other TS modules.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

function readRootEnv(): Record<string, string | undefined> {
  let dir = resolve(process.cwd());
  for (;;) {
    const f = join(dir, '.env');
    if (existsSync(f)) return parseEnv(readFileSync(f, 'utf8'));
    const parent = dirname(dir);
    if (parent === dir) return {};
    dir = parent;
  }
}

/**
 * Same server as DATABASE_URL, database `<name>_test_<package>`. Never touches dev data,
 * and each package gets its own DB so turbo can run test suites in parallel.
 */
export function testDatabaseUrl(): string {
  const raw = process.env.DATABASE_URL ?? readRootEnv().DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set');
  const url = new URL(raw);
  if (url.pathname.includes('_test')) return url.toString(); // already a test DB
  const pkg = basename(process.cwd()).replace(/[^a-z0-9]/gi, '_').toLowerCase();
  url.pathname = `${url.pathname}_test_${pkg}`;
  return url.toString();
}

/** Shared vitest options for packages whose tests hit Postgres. */
export function dbTestConfig() {
  return {
    globalSetup: [fileURLToPath(new URL('./setup.ts', import.meta.url))],
    env: { DATABASE_URL: testDatabaseUrl(), NODE_ENV: 'test' },
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  };
}
