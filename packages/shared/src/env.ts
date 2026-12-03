import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

/** Walk up from cwd to find the monorepo root .env (apps run with their own cwd). */
function findEnvFile(start = process.cwd()): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  // Meta / WhatsApp — optional at boot so the CRM can start before Meta is configured.
  // Use requireWhatsAppEnv() wherever a Meta call is made.
  GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/, 'must look like v26.0'),
  META_APP_ID: optionalString,
  META_APP_SECRET: optionalString,
  WHATSAPP_ACCESS_TOKEN: optionalString,
  WHATSAPP_PHONE_NUMBER_ID: optionalString,
  WHATSAPP_BUSINESS_ACCOUNT_ID: optionalString,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().min(8),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  API_PORT: z.coerce.number().int().positive().default(3001),
  WEB_URL: z.string().url(),
  PUBLIC_WEBHOOK_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),

  BETTER_AUTH_SECRET: z.string().min(32, 'BETTER_AUTH_SECRET must be at least 32 chars'),
  BETTER_AUTH_URL: z.string().url(),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_PATH: z.string().default('./storage'),

  // AI sales agent (Gemini). Without a key the rule-based bot answers everyone.
  GEMINI_API_KEY: optionalString,
  GEMINI_MODEL: z.preprocess(emptyToUndefined, z.string().default('gemini-3.5-flash-lite')),
  /** used when the main model is saturated (503/429) */
  GEMINI_FALLBACK_MODEL: z.preprocess(emptyToUndefined, z.string().default('gemini-3.8-flash')),

  // Dropi (Ecuador). Without a key orders are approved but not sent to Dropi.
  DROPI_INTEGRATION_KEY: optionalString,
  DROPI_API_URL: z.preprocess(emptyToUndefined, z.string().url().default('https://api.dropi.ec/integrations/')),

  BUSINESS_TIMEZONE: z.string().default('America/Guayaquil'),
  DEFAULT_COUNTRY_CODE: z.string().regex(/^\d{1,4}$/).default('593'),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;
let rootDir = process.cwd();

/** Resolves a path relative to the repo root (the folder holding .env). */
export function resolveFromRoot(p: string): string {
  return resolve(rootDir, p);
}

export function loadEnv(): Env {
  if (cached) return cached;
  const file = findEnvFile();
  if (file) {
    rootDir = dirname(file);
    // Variables already set in the environment (e.g. by tests or the host) win over .env.
    const preset = { ...process.env };
    process.loadEnvFile(file);
    Object.assign(process.env, preset);
  }

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    // Fail fast with a clear message; never print values (they may be secrets).
    console.error(`\n[env] Invalid or missing environment variables:\n${issues}\n`);
    process.exit(1);
  }
  cached = parsed.data;
  return cached;
}

const whatsappKeys = [
  'META_APP_SECRET',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_BUSINESS_ACCOUNT_ID',
] as const;

export type WhatsAppEnv = Env & { [K in (typeof whatsappKeys)[number]]: string };

/** Throws if the Meta credentials needed to talk to the Cloud API are missing. */
export function requireWhatsAppEnv(env: Env = loadEnv()): WhatsAppEnv {
  const missing = whatsappKeys.filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`WhatsApp is not configured. Missing env vars: ${missing.join(', ')}`);
  }
  return env as WhatsAppEnv;
}
