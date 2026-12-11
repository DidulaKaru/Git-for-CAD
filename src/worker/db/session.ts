import { drizzle } from 'drizzle-orm/d1';
import { getCookie, setCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import * as schema from './schema';
import type { AppEnv } from '../types';

export const D1_BOOKMARK_HEADER = 'x-d1-bookmark';
export const D1_BOOKMARK_COOKIE = 'd1_bookmark';

/**
 * Rule 1 (AGENTS.md): Always use D1 Session Bookmarks for read-after-write
 * consistency so read replicas never serve stale manifests or lock states.
 */
export const d1SessionMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const incomingBookmark =
    c.req.header(D1_BOOKMARK_HEADER) || getCookie(c, D1_BOOKMARK_COOKIE) || 'first-unconstrained';

  let d1OrSession: D1Database | D1DatabaseSession = c.env.DB;
  let activeSession: D1DatabaseSession | null = null;

  if (typeof c.env.DB.withSession === 'function') {
    try {
      activeSession = c.env.DB.withSession(incomingBookmark);
      d1OrSession = activeSession;
    } catch {
      // Fall back to a fresh unconstrained session if an expired/invalid bookmark was sent
      activeSession = c.env.DB.withSession('first-unconstrained');
      d1OrSession = activeSession;
    }
  }

  // D1DatabaseSession shares prepare() & batch() with D1Database for Drizzle and batch helpers
  const sessionAsD1 = d1OrSession as unknown as D1Database;
  const db = drizzle(sessionAsD1, { schema });
  const getD1Bookmark = () => (activeSession ? activeSession.getBookmark() : null);

  c.set('d1', sessionAsD1);
  c.set('db', db);
  c.set('getD1Bookmark', getD1Bookmark);

  await next();

  const latestBookmark = getD1Bookmark();
  if (latestBookmark) {
    c.header(D1_BOOKMARK_HEADER, latestBookmark);
    setCookie(c, D1_BOOKMARK_COOKIE, latestBookmark, {
      path: '/',
      httpOnly: false,
      sameSite: 'Lax',
      maxAge: 60 * 60 * 24, // 24h
    });
  }
};
