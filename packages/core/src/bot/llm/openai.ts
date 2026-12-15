import type { LlmClient, LlmRunInput } from '../llm';
import { getJson, postJson } from './http';

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ChatResponse {
  choices: { message: { content: string | null; tool_calls?: ToolCall[] } }[];
}

const BASE = 'https://api.openai.com/v1';

/** OpenAI (ChatGPT) adapter over Chat Completions + function calling, via plain fetch. */
export class OpenAiClient implements LlmClient {
  readonly name: string;
  private readonly retryDelays: number[];

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    opts: { retryDelaysMs?: number[] } = {},
  ) {
    this.name = `openai:${model}`;
    this.retryDelays = opts.retryDelaysMs ?? [800];
  }

  async run({ system, history, tools, executeTool, maxSteps = 5 }: LlmRunInput): Promise<{ text: string }> {
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      ...history.map((t): ChatMessage => (t.role === 'user' ? { role: 'user', content: t.text } : { role: 'assistant', content: t.text })),
    ];
    const toolDefs = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

    for (let step = 0; step < maxSteps; step++) {
      const res = await postJson<ChatResponse>(
        'OpenAI',
        `${BASE}/chat/completions`,
        { authorization: `Bearer ${this.apiKey}` },
        { model: this.model, messages, ...(toolDefs.length && { tools: toolDefs }) },
        this.retryDelays,
      );
      const msg = res.choices[0]?.message;
      const calls = msg?.tool_calls ?? [];
      if (!calls.length) return { text: (msg?.content ?? '').trim() };

      messages.push({ role: 'assistant', content: msg?.content ?? null, tool_calls: calls });
      for (const call of calls) {
        let result: Record<string, unknown>;
        try {
          const args = call.function.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
          result = await executeTool(call.function.name, args);
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : 'tool failed' };
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    return { text: '' };
  }
}

/** Validates the key and lists chat-capable model ids (newest first by id). */
export async function listOpenAiModels(apiKey: string): Promise<string[]> {
  const r = await getJson<{ data: { id: string }[] }>('OpenAI', `${BASE}/models`, { authorization: `Bearer ${apiKey}` });
  const skip = /(embedding|whisper|tts|dall-e|image|audio|realtime|transcribe|moderation|search|davinci|babbage)/i;
  return r.data
    .map((m) => m.id)
    .filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !skip.test(id))
    .sort()
    .reverse();
}
