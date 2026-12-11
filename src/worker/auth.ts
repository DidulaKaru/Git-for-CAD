import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { MiddlewareHandler } from 'hono';
import * as schema from './db/schema';
import type { AppEnv, AuthSession, AuthUser, Env } from './types';

const DEV_FALLBACK_SECRET = 'git-for-cad-local-dev-secret-key-minimum-32-chars';

function toDate(value: Date | string | number): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Creates a request-scoped Better Auth instance backed by the D1 session's Drizzle DB.
 */
export function createAuth(
  env: Env,
  db: DrizzleD1Database<typeof schema>,
  requestUrl?: string,
) {
  const baseURL =
    env.BETTER_AUTH_URL || (requestUrl ? new URL(requestUrl).origin : 'http://localhost:5173');

  const socialProviders =
    env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
      ? {
          github: {
            clientId: env.GITHUB_CLIENT_ID,
            clientSecret: env.GITHUB_CLIENT_SECRET,
          },
        }
      : undefined;

  return betterAuth({
    database: drizzleAdapter(db, {
      provider: 'sqlite',
      schema: {
        user: schema.users,
        session: schema.sessions,
        account: schema.accounts,
        verification: schema.verifications,
      },
    }),
    secret: env.BETTER_AUTH_SECRET || DEV_FALLBACK_SECRET,
    baseURL,
    emailAndPassword: {
      enabled: true,
    },
    socialProviders,
    user: {
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'member',
          input: false,
        },
      },
    },
  });
}

/**
 * Resolves the Better Auth session from request headers and populates `user` and `session`.
 */
export const authSessionMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  try {
    const auth = createAuth(c.env, c.get('db'), c.req.url);
    const result = await auth.api.getSession({ headers: c.req.raw.headers });

    if (result?.user && result?.session) {
      const rawRole = (result.user as { role?: unknown }).role;
      const role: 'admin' | 'member' = rawRole === 'admin' ? 'admin' : 'member';

      const user: AuthUser = {
        id: result.user.id,
        name: result.user.name,
        email: result.user.email,
        emailVerified: Boolean(result.user.emailVerified),
        image: result.user.image ?? null,
        role,
        createdAt: toDate(result.user.createdAt),
        updatedAt: toDate(result.user.updatedAt),
      };

      const session: AuthSession = {
        id: result.session.id,
        userId: result.session.userId,
        token: result.session.token,
        expiresAt: toDate(result.session.expiresAt),
      };

      c.set('user', user);
      c.set('session', session);
    } else {
      c.set('user', null);
      c.set('session', null);
    }
  } catch {
    c.set('user', null);
    c.set('session', null);
  }

  await next();
};

/**
 * Rejects unauthenticated API callers with HTTP 401.
 */
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user')) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  await next();
};
