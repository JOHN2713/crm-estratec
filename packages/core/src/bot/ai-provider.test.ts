import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, settings } from '@crm/db';
import { resetDb } from '@crm/db/test';
import {
  AI_PROVIDER_SETTINGS_KEY,
  ConfigurableAiEngine,
  aiProviderStatus,
  deleteAiProvider,
  resolveAiProvider,
  saveAiProvider,
  type AiProviderConfig,
} from './ai-provider';
import { LlmUnavailableError, type LlmClient, type LlmRunInput } from './llm';
import { AnthropicClient } from './llm/anthropic';
import { LlmHttpError } from './llm/http';
import { OpenAiClient } from './llm/openai';

const { db, sql } = createDb();
afterAll(() => sql.end());

const SECRET = 'test-secret-test-secret-test-secret-123';
const ENV = { geminiApiKey: 'AIzaEnvKey000000', geminiModel: 'gemini-env-model', geminiFallbackModel: null };
const NO_ENV = { geminiModel: 'gemini-env-model' };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const baseInput = (executeTool: LlmRunInput['executeTool']): LlmRunInput => ({
  system: 'Eres un vendedor',
  history: [
    { role: 'user', text: 'hola' },
    { role: 'user', text: 'quiero la cinturilla' },
  ],
  tools: [{ name: 'enviar_foto_producto', description: 'foto', parameters: { type: 'object', properties: { producto: { type: 'string' } } } }],
  executeTool,
});

afterEach(() => vi.unstubAllGlobals());

describe('OpenAiClient', () => {
  it('runs the tool loop and returns the final text', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'enviar_foto_producto', arguments: '{"producto":"cinturilla"}' } }],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(json({ choices: [{ message: { content: ' ¡Te envié la foto! ' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const executeTool = vi.fn().mockResolvedValue({ ok: true });

    const r = await new OpenAiClient('sk-test', 'gpt-test').run(baseInput(executeTool));

    expect(r.text).toBe('¡Te envié la foto!');
    expect(executeTool).toHaveBeenCalledWith('enviar_foto_producto', { producto: 'cinturilla' });
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(second.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' });
    expect(fetchMock.mock.calls[0]![1].headers.authorization).toBe('Bearer sk-test');
  });

  it('retries transient errors and then reports the provider as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => json({ error: { message: 'rate limited' } }, 429)));
    const client = new OpenAiClient('sk-test', 'gpt-test', { retryDelaysMs: [1] });
    await expect(client.run(baseInput(vi.fn()))).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it('does not retry a bad key', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => json({ error: { message: 'Incorrect API key' } }, 401)));
    const err = await new OpenAiClient('sk-bad', 'gpt-test', { retryDelaysMs: [1] }).run(baseInput(vi.fn())).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).status).toBe(401);
    expect((err as Error).message).not.toContain('sk-bad');
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });
});

describe('AnthropicClient', () => {
  it('merges consecutive turns, runs tools and returns the text blocks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          stop_reason: 'tool_use',
          content: [
            { type: 'text', text: 'Un momento' },
            { type: 'tool_use', id: 'tu_1', name: 'enviar_foto_producto', input: { producto: 'cinturilla' } },
          ],
        }),
      )
      .mockResolvedValueOnce(json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Listo, ahí la tienes.' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const executeTool = vi.fn().mockResolvedValue({ ok: true });

    const r = await new AnthropicClient('sk-ant-test', 'claude-test').run(baseInput(executeTool));

    expect(r.text).toBe('Listo, ahí la tienes.');
    const first = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(first.messages).toEqual([{ role: 'user', content: 'hola\nquiero la cinturilla' }]);
    expect(first.system).toBe('Eres un vendedor');
    expect(first.tools[0]).toMatchObject({ name: 'enviar_foto_producto', input_schema: { type: 'object' } });
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(second.messages.at(-1)).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"ok":true}' }] });
    expect(fetchMock.mock.calls[0]![1].headers['x-api-key']).toBe('sk-ant-test');
  });

  it('treats 529 overloaded as transient', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => json({ error: { message: 'Overloaded' } }, 529)));
    await expect(new AnthropicClient('k', 'claude-test', { retryDelaysMs: [] }).run(baseInput(vi.fn()))).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});

describe('AI provider settings', () => {
  beforeEach(async () => {
    await resetDb(db);
    await deleteAiProvider(db);
  });

  it('falls back to GEMINI_API_KEY from the environment, or to none', async () => {
    expect(await resolveAiProvider(db, SECRET, NO_ENV)).toBeNull();
    expect((await aiProviderStatus(db, SECRET, NO_ENV)).source).toBe('none');
    expect(await resolveAiProvider(db, SECRET, ENV)).toMatchObject({ provider: 'gemini', model: 'gemini-env-model', apiKey: ENV.geminiApiKey });
  });

  it('stores the key encrypted, never exposes it, and the panel wins over the environment', async () => {
    const status = await saveAiProvider(db, SECRET, { provider: 'anthropic', model: 'claude-test', apiKey: 'sk-ant-supersecret-9876' });
    expect(status).toMatchObject({ source: 'panel', provider: 'anthropic', keyHint: '…9876' });

    const [row] = await db.select().from(settings).where(eq(settings.key, AI_PROVIDER_SETTINGS_KEY));
    expect(JSON.stringify(row!.value)).not.toContain('supersecret');

    expect(await resolveAiProvider(db, SECRET, ENV)).toMatchObject({ provider: 'anthropic', model: 'claude-test', apiKey: 'sk-ant-supersecret-9876' });
    expect(JSON.stringify(await aiProviderStatus(db, SECRET, ENV))).not.toContain('supersecret');
  });

  it('keeps the saved key when only the model changes, but requires a key for another provider', async () => {
    await saveAiProvider(db, SECRET, { provider: 'openai', model: 'gpt-a', apiKey: 'sk-openai-key-1234' });
    await saveAiProvider(db, SECRET, { provider: 'openai', model: 'gpt-b' });
    expect(await resolveAiProvider(db, SECRET, NO_ENV)).toMatchObject({ model: 'gpt-b', apiKey: 'sk-openai-key-1234' });
    await expect(saveAiProvider(db, SECRET, { provider: 'anthropic', model: 'claude-test' })).rejects.toThrow('API key');
  });

  it('ignores a key sealed with another secret (rotated) and falls back', async () => {
    await saveAiProvider(db, SECRET, { provider: 'openai', model: 'gpt-a', apiKey: 'sk-openai-key-1234' });
    expect(await resolveAiProvider(db, 'another-secret-another-secret-12345', ENV)).toMatchObject({ provider: 'gemini' });
  });
});

describe('ConfigurableAiEngine', () => {
  it('is unavailable without a provider and picks up a new provider without restarting', async () => {
    let cfg: AiProviderConfig | null = null;
    const createClient = (c: AiProviderConfig): LlmClient => ({ name: c.provider, run: async () => ({ text: 'hola' }) });
    const engine = new ConfigurableAiEngine(async () => cfg, { ttlMs: 0, createClient });

    expect(await engine.available()).toBe(false);
    cfg = { provider: 'openai', model: 'gpt-test', apiKey: 'k' };
    expect(await engine.available()).toBe(true);
    expect(await engine.describe()).toBe('openai:gpt-test');
  });
});
