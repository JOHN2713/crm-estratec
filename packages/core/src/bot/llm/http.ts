import { LlmUnavailableError } from '../llm';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 429 / 5xx (and Anthropic's 529 "overloaded") are transient: retry, then fall back to the rules bot. */
export const isTransientStatus = (status: number) => status === 429 || status >= 500;

export class LlmHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'LlmHttpError';
  }
}

/**
 * POSTs JSON to an LLM provider. Transient errors are retried with the given delays and
 * end in LlmUnavailableError; other errors (bad key, bad model…) throw LlmHttpError.
 * Never includes headers (API keys) in error messages.
 */
export async function postJson<T>(
  provider: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  retryDelaysMs: number[],
): Promise<T> {
  let lastStatus = 0;
  let lastMessage = '';
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    } catch (err) {
      lastStatus = 0;
      lastMessage = err instanceof Error ? err.message : 'network error';
      if (attempt < retryDelaysMs.length) await sleep(retryDelaysMs[attempt]!);
      continue;
    }
    if (res.ok) return (await res.json()) as T;
    lastStatus = res.status;
    lastMessage = await errorMessage(res);
    if (!isTransientStatus(res.status)) throw new LlmHttpError(`${provider} ${res.status}: ${lastMessage}`, res.status);
    if (attempt < retryDelaysMs.length) await sleep(retryDelaysMs[attempt]!);
  }
  throw new LlmUnavailableError(`${provider} no disponible (${lastStatus || 'red'}): ${lastMessage}`, lastStatus || undefined);
}

export async function getJson<T>(provider: string, url: string, headers: Record<string, string>): Promise<T> {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new LlmHttpError(`${provider} ${res.status}: ${await errorMessage(res)}`, res.status);
  return (await res.json()) as T;
}

async function errorMessage(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    const m = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message);
    if (m) return m.slice(0, 300);
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 300) || res.statusText;
}
