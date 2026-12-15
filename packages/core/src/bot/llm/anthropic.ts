import type { LlmClient, LlmRunInput } from '../llm';
import { getJson, postJson } from './http';

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string }
  | { type: string; [k: string]: unknown };
interface Message {
  role: 'user' | 'assistant';
  content: string | Block[];
}
interface MessagesResponse {
  content: Block[];
  stop_reason: string | null;
}

const BASE = 'https://api.anthropic.com/v1';
const VERSION = '2023-06-01';

/** Anthropic (Claude) adapter over the Messages API + tool use, via plain fetch. */
export class AnthropicClient implements LlmClient {
  readonly name: string;
  private readonly retryDelays: number[];

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    opts: { retryDelaysMs?: number[] } = {},
  ) {
    this.name = `anthropic:${model}`;
    this.retryDelays = opts.retryDelaysMs ?? [800];
  }

  private get headers() {
    return { 'x-api-key': this.apiKey, 'anthropic-version': VERSION };
  }

  async run({ system, history, tools, executeTool, maxSteps = 5 }: LlmRunInput): Promise<{ text: string }> {
    // Claude requires alternating roles: merge consecutive turns of the same role.
    const messages: Message[] = [];
    for (const t of history) {
      const role = t.role === 'user' ? 'user' : 'assistant';
      const last = messages[messages.length - 1];
      if (last && last.role === role && typeof last.content === 'string') last.content += `\n${t.text}`;
      else messages.push({ role, content: t.text });
    }
    const toolDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));

    for (let step = 0; step < maxSteps; step++) {
      const res = await postJson<MessagesResponse>(
        'Claude',
        `${BASE}/messages`,
        this.headers,
        { model: this.model, max_tokens: 1024, system, messages, ...(toolDefs.length && { tools: toolDefs }) },
        this.retryDelays,
      );
      const calls = res.content.filter((b): b is Extract<Block, { type: 'tool_use' }> => b.type === 'tool_use');
      if (!calls.length) {
        const text = res.content
          .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        return { text: text.trim() };
      }

      messages.push({ role: 'assistant', content: res.content });
      const results: Block[] = [];
      for (const call of calls) {
        let result: Record<string, unknown>;
        try {
          result = await executeTool(call.name, call.input ?? {});
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : 'tool failed' };
        }
        results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(result) });
      }
      messages.push({ role: 'user', content: results });
    }
    return { text: '' };
  }
}

/** Validates the key and lists available Claude model ids. */
export async function listAnthropicModels(apiKey: string): Promise<string[]> {
  const r = await getJson<{ data: { id: string }[] }>('Claude', `${BASE}/models?limit=100`, {
    'x-api-key': apiKey,
    'anthropic-version': VERSION,
  });
  return r.data.map((m) => m.id);
}
