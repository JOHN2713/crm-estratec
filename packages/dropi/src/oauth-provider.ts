import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

/** Everything the OAuth flow needs to remember between requests (stored encrypted). */
export interface DropiAuthState {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  /** CSRF value sent to the authorization server and checked on the callback */
  oauthState?: string;
  connectedAt?: string;
}

export interface DropiAuthStore {
  load(): Promise<DropiAuthState>;
  save(state: DropiAuthState): Promise<void>;
}

/**
 * Server-side OAuth client for Dropi's MCP: dynamic client registration + PKCE.
 * The browser is sent to `pendingAuthorizationUrl`; the callback finishes the flow.
 */
export class DropiOAuthProvider implements OAuthClientProvider {
  pendingAuthorizationUrl: URL | null = null;
  private cached: DropiAuthState | null = null;

  constructor(
    private readonly store: DropiAuthStore,
    private readonly redirect: string,
    private readonly clientName: string,
  ) {}

  private async current(): Promise<DropiAuthState> {
    this.cached ??= await this.store.load();
    return this.cached;
  }

  private async update(patch: Partial<DropiAuthState>) {
    this.cached = { ...(await this.current()), ...patch };
    await this.store.save(this.cached);
  }

  get redirectUrl() {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.clientName,
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  async state(): Promise<string> {
    const value = randomBytes(24).toString('base64url');
    await this.update({ oauthState: value });
    return value;
  }

  async clientInformation() {
    return (await this.current()).client;
  }

  async saveClientInformation(client: OAuthClientInformationMixed) {
    await this.update({ client });
  }

  async tokens() {
    return (await this.current()).tokens;
  }

  async saveTokens(tokens: OAuthTokens) {
    await this.update({ tokens, connectedAt: (await this.current()).connectedAt ?? new Date().toISOString() });
  }

  redirectToAuthorization(authorizationUrl: URL) {
    this.pendingAuthorizationUrl = authorizationUrl;
  }

  async saveCodeVerifier(codeVerifier: string) {
    await this.update({ codeVerifier });
  }

  async codeVerifier() {
    const v = (await this.current()).codeVerifier;
    if (!v) throw new Error('No hay un inicio de sesión con Dropi en curso');
    return v;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all') await this.update({ client: undefined, tokens: undefined, codeVerifier: undefined, connectedAt: undefined });
    else if (scope === 'client') await this.update({ client: undefined });
    else if (scope === 'tokens') await this.update({ tokens: undefined, connectedAt: undefined });
    else if (scope === 'verifier') await this.update({ codeVerifier: undefined });
  }
}
