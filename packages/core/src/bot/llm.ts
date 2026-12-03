/**
 * Provider-neutral contract for the AI sales agent. The adapter (Gemini today, a paid
 * provider later) owns the request/tool-call loop because each provider has its own
 * wire format (e.g. Gemini's thought signatures that must be echoed back).
 */

export interface LlmTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments (object) */
  parameters: Record<string, unknown>;
}

export interface LlmTurn {
  role: 'user' | 'model';
  text: string;
}

export interface LlmRunInput {
  system: string;
  /** conversation so far; must end with a user turn */
  history: LlmTurn[];
  tools: LlmTool[];
  /** runs a tool the model asked for; the result is sent back to the model */
  executeTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** safety cap on model round-trips in one customer turn */
  maxSteps?: number;
}

export interface LlmClient {
  readonly name: string;
  /** returns the model's final text for the customer (may be empty) */
  run(input: LlmRunInput): Promise<{ text: string }>;
}

/** The provider rejected the call for quota/rate reasons: the caller should fall back. */
export class LlmUnavailableError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}
