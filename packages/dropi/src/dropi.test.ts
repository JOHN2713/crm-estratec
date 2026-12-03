import { describe, expect, it } from 'vitest';
import { DropiMcp, DropiNotConnectedError } from './client';
import { createSealer } from './crypto';
import type { DropiAuthState } from './oauth-provider';

describe('createSealer', () => {
  const sealer = createSealer('a-very-long-test-secret-of-32-chars!!', 'dropi-mcp');

  it('round-trips values and never stores them in clear text', () => {
    const sealed = sealer.seal({ tokens: { access_token: 'secret-token', token_type: 'Bearer' } });
    expect(sealed).not.toContain('secret-token');
    expect(sealer.open(sealed)).toEqual({ tokens: { access_token: 'secret-token', token_type: 'Bearer' } });
  });

  it('rejects tampered data and other keys', () => {
    const sealed = sealer.seal({ a: 1 });
    const bytes = Buffer.from(sealed, 'base64');
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    expect(() => sealer.open(bytes.toString('base64'))).toThrow();
    expect(() => createSealer('another-secret-another-secret-123', 'dropi-mcp').open(sealed)).toThrow();
  });
});

function memoryStore(initial: DropiAuthState = {}) {
  let state = initial;
  return { load: async () => state, save: async (s: DropiAuthState) => void (state = s), peek: () => state };
}

describe('DropiMcp', () => {
  const cfg = (store: ReturnType<typeof memoryStore>) => ({
    serverUrl: 'https://mcp.example.test/mcp',
    redirectUrl: 'http://localhost:3001/api/integrations/dropi/callback',
    store,
  });

  it('refuses a login callback whose state does not match (CSRF)', async () => {
    const store = memoryStore({ oauthState: 'expected', codeVerifier: 'v' });
    await expect(new DropiMcp(cfg(store)).finishAuthorization('code', 'forged')).rejects.toThrow(/state/);
    await expect(new DropiMcp(cfg(memoryStore({}))).finishAuthorization('code', null)).rejects.toThrow(/state/);
  });

  it('tool calls require a connection', async () => {
    await expect(new DropiMcp(cfg(memoryStore())).listTools()).rejects.toBeInstanceOf(DropiNotConnectedError);
  });

  it('disconnect wipes every stored credential', async () => {
    const store = memoryStore({ tokens: { access_token: 'x', token_type: 'Bearer' }, client: { client_id: 'c' } });
    await new DropiMcp(cfg(store)).disconnect();
    expect(store.peek()).toEqual({});
  });
});
