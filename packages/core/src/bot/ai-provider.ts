import { eq } from 'drizzle-orm';
import { settings, type Db } from '@crm/db';
import { createSealer } from '@crm/dropi';
import { AiSalesBot } from './ai-sales-bot';
import type { LlmClient } from './llm';
import { AnthropicClient, listAnthropicModels } from './llm/anthropic';
import { GeminiClient } from './llm/gemini';
import { getJson } from './llm/http';
import { OpenAiClient, listOpenAiModels } from './llm/openai';
import type { BotContext, BotEngine, BotResult } from './types';

export const AI_PROVIDER_SETTINGS_KEY = 'ai_provider';
export const AI_PROVIDERS = ['gemini', 'openai', 'anthropic'] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];

export const AI_PROVIDER_LABELS: Record<AiProviderId, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI (ChatGPT)',
  anthropic: 'Anthropic (Claude)',
};

/** Model pre-selected in the UI when the provider lists it (fast and cheap enough for WhatsApp sales chats). */
export const SUGGESTED_MODELS: Record<AiProviderId, string[]> = {
  gemini: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'],
  openai: [],
  anthropic: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
};

export interface AiProviderConfig {
  provider: AiProviderId;
  model: string;
  apiKey: string;
  /** Gemini only: tried when the main model is busy */
  fallbackModel?: string | null;
}

interface StoredValue {
  provider: AiProviderId;
  model: string;
  sealedKey: string;
  keyHint: string;
  updatedAt: string;
}

/** Shown to the admin: never the key itself. */
export interface AiProviderStatus {
  source: 'panel' | 'env' | 'none';
  provider: AiProviderId | null;
  model: string | null;
  keyHint: string | null;
  updatedAt: string | null;
}

/** Env fallback (GEMINI_API_KEY in .env / Railway) used while nothing is saved in the panel. */
export interface AiEnvFallback {
  geminiApiKey?: string;
  geminiModel: string;
  geminiFallbackModel?: string | null;
}

const sealerFor = (secret: string) => createSealer(secret, 'ai-provider');
const hint = (key: string) => (key.length > 8 ? `…${key.slice(-4)}` : '…');

async function readStored(db: Db): Promise<StoredValue | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, AI_PROVIDER_SETTINGS_KEY));
  const v = row?.value as Partial<StoredValue> | undefined;
  return v?.provider && v.model && v.sealedKey ? (v as StoredValue) : null;
}

/** Saves provider + model; `apiKey` omitted keeps the stored key (only valid for the same provider). */
export async function saveAiProvider(
  db: Db,
  secret: string,
  input: { provider: AiProviderId; model: string; apiKey?: string | null },
): Promise<AiProviderStatus> {
  let sealedKey: string;
  let keyHint: string;
  if (input.apiKey) {
    sealedKey = sealerFor(secret).seal(input.apiKey);
    keyHint = hint(input.apiKey);
  } else {
    const current = await readStored(db);
    if (!current || current.provider !== input.provider) throw new Error('Falta la API key del proveedor');
    ({ sealedKey, keyHint } = current);
  }
  const value: StoredValue = { provider: input.provider, model: input.model, sealedKey, keyHint, updatedAt: new Date().toISOString() };
  await db
    .insert(settings)
    .values({ key: AI_PROVIDER_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  return { source: 'panel', provider: value.provider, model: value.model, keyHint, updatedAt: value.updatedAt };
}

export async function deleteAiProvider(db: Db): Promise<void> {
  await db.delete(settings).where(eq(settings.key, AI_PROVIDER_SETTINGS_KEY));
}

/** Panel config wins; otherwise GEMINI_API_KEY from the environment; otherwise none. */
export async function resolveAiProvider(db: Db, secret: string, env: AiEnvFallback): Promise<AiProviderConfig | null> {
  const stored = await readStored(db);
  if (stored) {
    try {
      const apiKey = sealerFor(secret).open<string>(stored.sealedKey);
      return { provider: stored.provider, model: stored.model, apiKey, fallbackModel: null };
    } catch {
      // BETTER_AUTH_SECRET rotated: the admin has to paste the key again
    }
  }
  if (env.geminiApiKey) {
    return { provider: 'gemini', model: env.geminiModel, apiKey: env.geminiApiKey, fallbackModel: env.geminiFallbackModel ?? null };
  }
  return null;
}

export async function aiProviderStatus(db: Db, secret: string, env: AiEnvFallback): Promise<AiProviderStatus> {
  const stored = await readStored(db);
  if (stored) {
    let readable = true;
    try {
      sealerFor(secret).open<string>(stored.sealedKey);
    } catch {
      readable = false;
    }
    if (readable) return { source: 'panel', provider: stored.provider, model: stored.model, keyHint: stored.keyHint, updatedAt: stored.updatedAt };
  }
  if (env.geminiApiKey) return { source: 'env', provider: 'gemini', model: env.geminiModel, keyHint: hint(env.geminiApiKey), updatedAt: null };
  return { source: 'none', provider: null, model: null, keyHint: null, updatedAt: null };
}

export function createLlmClient(cfg: AiProviderConfig): LlmClient {
  switch (cfg.provider) {
    case 'gemini':
      return new GeminiClient(cfg.apiKey, cfg.model, { fallbackModel: cfg.fallbackModel });
    case 'openai':
      return new OpenAiClient(cfg.apiKey, cfg.model);
    case 'anthropic':
      return new AnthropicClient(cfg.apiKey, cfg.model);
  }
}

async function listGeminiModels(apiKey: string): Promise<string[]> {
  const r = await getJson<{ models?: { name: string; supportedGenerationMethods?: string[] }[] }>(
    'Gemini',
    'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    { 'x-goog-api-key': apiKey },
  );
  return (r.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /gemini/i.test(m.name))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((id) => !/(embedding|image|tts|audio|live)/i.test(id));
}

/** Validates an API key against the provider; returns the models it can use. Throws on a bad key. */
export async function listProviderModels(provider: AiProviderId, apiKey: string): Promise<string[]> {
  switch (provider) {
    case 'gemini':
      return listGeminiModels(apiKey);
    case 'openai':
      return listOpenAiModels(apiKey);
    case 'anthropic':
      return listAnthropicModels(apiKey);
  }
}

/**
 * AI engine that reads the provider from the database at message time, so changing the key or
 * model in Ajustes → Integraciones applies to the next message without restarting the worker.
 */
export class ConfigurableAiEngine implements BotEngine {
  private cache: { at: number; signature: string; bot: AiSalesBot | null } | null = null;

  constructor(
    private readonly resolve: () => Promise<AiProviderConfig | null>,
    private readonly opts: { ttlMs?: number; createClient?: (cfg: AiProviderConfig) => LlmClient } = {},
  ) {}

  private async current(): Promise<AiSalesBot | null> {
    const ttl = this.opts.ttlMs ?? 15_000;
    if (this.cache && Date.now() - this.cache.at < ttl) return this.cache.bot;
    const cfg = await this.resolve();
    const signature = cfg ? `${cfg.provider}|${cfg.model}|${cfg.apiKey}|${cfg.fallbackModel ?? ''}` : '';
    const bot =
      this.cache && this.cache.signature === signature
        ? this.cache.bot
        : cfg
          ? new AiSalesBot((this.opts.createClient ?? createLlmClient)(cfg))
          : null;
    this.cache = { at: Date.now(), signature, bot };
    return bot;
  }

  /** false when no provider is configured: the runner then answers with the rules bot. */
  async available(): Promise<boolean> {
    return (await this.current()) !== null;
  }

  async describe(): Promise<string | null> {
    const cfg = await this.resolve();
    return cfg ? `${cfg.provider}:${cfg.model}` : null;
  }

  async handle(ctx: BotContext): Promise<BotResult> {
    const bot = await this.current();
    if (!bot) throw new Error('No hay proveedor de IA configurado');
    return bot.handle(ctx);
  }
}
