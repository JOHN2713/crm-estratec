import { eq } from 'drizzle-orm';
import { settings, type Db } from '@crm/db';
import { createSealer, DROPI_MCP_URL, DropiMcp, type DropiAuthState } from '@crm/dropi';

const KEY = 'dropi_mcp';

/**
 * Dropi MCP client whose OAuth state (registered client, tokens, PKCE verifier)
 * lives encrypted in `settings`, so the API and the worker share one connection.
 */
export function createDropiMcp(db: Db, opts: { secret: string; apiBaseUrl: string }) {
  const sealer = createSealer(opts.secret, 'dropi-mcp');
  return new DropiMcp({
    serverUrl: DROPI_MCP_URL,
    redirectUrl: `${opts.apiBaseUrl.replace(/\/$/, '')}/api/integrations/dropi/callback`,
    clientName: 'CRM Estratec',
    store: {
      async load() {
        const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
        const sealed = (row?.value as { sealed?: string } | undefined)?.sealed;
        if (!sealed) return {};
        try {
          return sealer.open<DropiAuthState>(sealed);
        } catch {
          return {}; // secret rotated: the admin reconnects
        }
      },
      async save(state) {
        const value = { sealed: sealer.seal(state) };
        await db.insert(settings).values({ key: KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      },
    },
  });
}

export async function dropiConnectedAt(db: Db, secret: string): Promise<string | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
  const sealed = (row?.value as { sealed?: string } | undefined)?.sealed;
  if (!sealed) return null;
  try {
    const s = createSealer(secret, 'dropi-mcp').open<DropiAuthState>(sealed);
    return s.tokens ? (s.connectedAt ?? 'conectado') : null;
  } catch {
    return null;
  }
}
