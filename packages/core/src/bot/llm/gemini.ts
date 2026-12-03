import { ApiError, GoogleGenAI, ThinkingLevel, type Content, type GenerateContentResponse, type Part } from '@google/genai';
import { LlmUnavailableError, type LlmClient, type LlmRunInput } from '../llm';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isBusy = (err: unknown) => err instanceof ApiError && (err.status === 429 || err.status >= 500);

/**
 * Google Gemini adapter (generateContent + function calling).
 * Busy/quota errors are retried, then the fallback model is tried, then
 * LlmUnavailableError lets the runner answer with the rule-based bot.
 */
export class GeminiClient implements LlmClient {
  readonly name: string;
  private readonly ai: GoogleGenAI;
  private readonly models: string[];

  constructor(
    apiKey: string,
    model: string,
    opts: { fallbackModel?: string | null; retryDelaysMs?: number[] } = {},
  ) {
    this.ai = new GoogleGenAI({ apiKey });
    this.models = [model, ...(opts.fallbackModel && opts.fallbackModel !== model ? [opts.fallbackModel] : [])];
    this.retryDelays = opts.retryDelaysMs ?? [800];
    this.name = `gemini:${model}`;
  }

  private readonly retryDelays: number[];

  private async generate(contents: Content[], config: Record<string, unknown>): Promise<GenerateContentResponse> {
    let lastErr: unknown;
    for (const model of this.models) {
      for (let attempt = 0; attempt <= this.retryDelays.length; attempt++) {
        try {
          return await this.ai.models.generateContent({ model, contents, config });
        } catch (err) {
          if (!isBusy(err)) throw err;
          lastErr = err;
          if (attempt < this.retryDelays.length) await sleep(this.retryDelays[attempt]!);
        }
      }
    }
    const status = lastErr instanceof ApiError ? lastErr.status : undefined;
    throw new LlmUnavailableError(`Gemini no disponible (${status ?? 'error'}): ${lastErr instanceof Error ? lastErr.message.slice(0, 200) : ''}`, status);
  }

  async run({ system, history, tools, executeTool, maxSteps = 5 }: LlmRunInput): Promise<{ text: string }> {
    const contents: Content[] = history.map((t) => ({ role: t.role, parts: [{ text: t.text }] }));
    const config = {
      systemInstruction: system,
      // short WhatsApp replies don't need deep reasoning; LOW keeps latency around 1–2 s
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      tools: [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: t.parameters,
          })),
        },
      ],
    };

    for (let step = 0; step < maxSteps; step++) {
      const res = await this.generate(contents, config);
      const calls = res.functionCalls ?? [];
      if (!calls.length) return { text: (res.text ?? '').trim() };

      // Echo the model turn back untouched: Gemini 3 requires its thought signatures.
      const modelTurn = res.candidates?.[0]?.content;
      if (modelTurn) contents.push(modelTurn);

      const responses: Part[] = [];
      for (const call of calls) {
        const name = call.name ?? '';
        let result: Record<string, unknown>;
        try {
          result = await executeTool(name, call.args ?? {});
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : 'tool failed' };
        }
        responses.push({ functionResponse: { id: call.id, name, response: result } });
      }
      contents.push({ role: 'user', parts: responses });
    }
    return { text: '' };
  }
}
