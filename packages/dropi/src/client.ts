import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { auth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decode } from '@toon-format/toon';
import { DropiOAuthProvider, type DropiAuthStore } from './oauth-provider';

export interface DropiMcpConfig {
  serverUrl: string;
  /** where Dropi sends the browser back after login (our API) */
  redirectUrl: string;
  store: DropiAuthStore;
  clientName?: string;
}

export interface DropiTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
}

/** Dropi answers in JSON or in TOON (compact text format for LLMs); both become plain objects. */
export function parseToolText(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    /* not JSON */
  }
  try {
    return decode(trimmed);
  } catch {
    return trimmed;
  }
}

/** Dropi needs the user to (re)connect from Ajustes. */
export class DropiNotConnectedError extends Error {
  constructor(message = 'Dropi no está conectado: conéctalo en Ajustes → Dropi') {
    super(message);
    this.name = 'DropiNotConnectedError';
  }
}

/** A tool call that Dropi answered with an error. */
export class DropiToolError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
    this.name = 'DropiToolError';
  }
}

/**
 * Single entry point for Dropi (official MCP server). Handles the OAuth login,
 * token refresh (inside the SDK transport), listing and calling tools.
 */
export class DropiMcp {
  constructor(private readonly cfg: DropiMcpConfig) {}

  private provider() {
    return new DropiOAuthProvider(this.cfg.store, this.cfg.redirectUrl, this.cfg.clientName ?? 'CRM Estratec');
  }

  async isConnected(): Promise<boolean> {
    return !!(await this.cfg.store.load()).tokens;
  }

  /** Starts the login. Returns the Dropi URL to open in the browser, or null if already connected. */
  async startAuthorization(): Promise<string | null> {
    const provider = this.provider();
    const result = await auth(provider, { serverUrl: this.cfg.serverUrl });
    if (result === 'AUTHORIZED') return null;
    if (!provider.pendingAuthorizationUrl) throw new Error('Dropi no devolvió una URL de inicio de sesión');
    return provider.pendingAuthorizationUrl.toString();
  }

  /** Finishes the login with the code Dropi sent to the callback. */
  async finishAuthorization(code: string, state: string | null): Promise<void> {
    const stored = await this.cfg.store.load();
    if (!stored.oauthState || stored.oauthState !== state) {
      throw new Error('La respuesta de Dropi no coincide con el inicio de sesión (state inválido). Vuelve a intentarlo.');
    }
    const result = await auth(this.provider(), { serverUrl: this.cfg.serverUrl, authorizationCode: code });
    if (result !== 'AUTHORIZED') throw new Error('Dropi no autorizó la conexión');
    await this.cfg.store.save({ ...(await this.cfg.store.load()), oauthState: undefined, codeVerifier: undefined });
  }

  async disconnect(): Promise<void> {
    await this.cfg.store.save({});
  }

  /** Opens a session, runs `fn`, always closes it. */
  async withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    if (!(await this.isConnected())) throw new DropiNotConnectedError();
    const transport = new StreamableHTTPClientTransport(new URL(this.cfg.serverUrl), { authProvider: this.provider() });
    const client = new Client({ name: this.cfg.clientName ?? 'crm-estratec', version: '1.0.0' });
    try {
      await client.connect(transport);
      return await fn(client);
    } catch (err) {
      if (err instanceof UnauthorizedError) throw new DropiNotConnectedError('La sesión con Dropi expiró: vuelve a conectarlo en Ajustes → Dropi');
      throw err;
    } finally {
      await client.close().catch(() => {});
    }
  }

  async listTools(): Promise<DropiTool[]> {
    return this.withClient(async (client) => {
      const tools: DropiTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        tools.push(...page.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })));
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    });
  }

  /**
   * Calls a tool and returns its result: structured content when present, otherwise
   * the text content parsed as JSON when possible (raw text if not).
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.withClient(async (client) => {
      const res = await client.callTool({ name, arguments: args });
      const text = Array.isArray(res.content)
        ? res.content
            .filter((c): c is { type: 'text'; text: string } => (c as { type?: string }).type === 'text')
            .map((c) => c.text)
            .join('\n')
        : '';
      if (res.isError) throw new DropiToolError(name, text || 'Dropi devolvió un error');
      if (res.structuredContent) return res.structuredContent;
      return parseToolText(text);
    });
  }
}
