import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import type { IncomingHttpHeaders } from 'node:http';
import { accounts, sessions, users, verifications, type Db } from '@crm/db';
import type { Env } from '@crm/shared/env';

export function createAuth(db: Db, env: Env) {
  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    basePath: '/api/auth',
    trustedOrigins: [env.WEB_URL],
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: { user: users, session: sessions, account: accounts, verification: verifications },
    }),
    emailAndPassword: {
      enabled: true,
      // Agents are created by an admin, never self-registered.
      disableSignUp: true,
      minPasswordLength: 8,
    },
    user: {
      additionalFields: {
        role: { type: 'string', input: false },
        isActive: { type: 'boolean', input: false },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24,
      // Signed session copy in a cookie: most requests skip the sessions table.
      // Short TTL so deactivating an agent takes effect within a minute.
      cookieCache: { enabled: true, maxAge: 60 },
    },
    // Brute-force protection on login (on in every environment, not only production)
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      customRules: { '/sign-in/email': { window: 60, max: 5 } },
    },
    advanced: {
      // ids are uuid columns with a DB default
      database: { generateId: false },
      // In production the dashboard and the API are on different sites (separate Railway
      // domains): the session cookie must be cross-site or REST/Socket.IO auth fails.
      ...(env.NODE_ENV === 'production' && {
        defaultCookieAttributes: { sameSite: 'none' as const, secure: true },
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

export function toFetchHeaders(h: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else headers.append(k, String(v));
  }
  return headers;
}

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'agent';
  isActive: boolean;
}

export async function getSessionUser(auth: Auth, h: IncomingHttpHeaders): Promise<SessionUser | null> {
  const session = await auth.api.getSession({ headers: toFetchHeaders(h) });
  if (!session) return null;
  const u = session.user as typeof session.user & { role?: string; isActive?: boolean };
  if (u.isActive === false) return null;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role === 'admin' ? 'admin' : 'agent',
    isActive: true,
  };
}
