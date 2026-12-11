import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import app from '@worker/index';
import type { Env } from '@worker/types';

const MIGRATION_PATH = path.resolve(
  import.meta.dirname,
  '../../drizzle/0000_sad_moon_knight.sql',
);
const MIGRATION_SQL = fs.readFileSync(MIGRATION_PATH, 'utf8');

export interface TestD1Handle {
  d1: D1Database;
  sqlite: DatabaseSync;
  sessionBookmarksReceived: string[];
}

/**
 * Creates an in-memory Cloudflare `D1Database` test double backed by Node's built-in
 * `node:sqlite` engine and initialized directly from the real Drizzle migration SQL
 * (`drizzle/0000_sad_moon_knight.sql`).
 *
 * Accurately replicates:
 * - `result.meta.changes` for optimistic compare-and-swap lock assertions
 * - Atomic `db.batch([...])` transaction execution & rollback on constraint violation
 * - D1 Session Bookmarks (`withSession(bookmark)` and `session.getBookmark()`)
 */
export function createTestD1(options?: {
  rejectBookmarks?: string[];
  emittedBookmark?: string;
}): TestD1Handle {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const statements = MIGRATION_SQL.split('--> statement-breakpoint')
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  for (const statement of statements) {
    sqlite.exec(statement);
  }

  const sessionBookmarksReceived: string[] = [];
  const rejectedSet = new Set(options?.rejectBookmarks ?? []);
  const emittedBookmark = options?.emittedBookmark ?? 'v1-test-session-bookmark';

  function runQuery(sql: string, params: unknown[]) {
    const expandedParams: SQLInputValue[] = [];
    const normalizedSql = sql.replace(/\?(\d+)/g, (_, numStr: string) => {
      const idx = Number(numStr) - 1;
      const val = params[idx];
      expandedParams.push((val === undefined ? null : val) as SQLInputValue);
      return '?';
    });
    const finalParams =
      expandedParams.length > 0 ? expandedParams : (params as SQLInputValue[]);
    return { stmt: sqlite.prepare(normalizedSql), finalParams };
  }

  function makePrepared(sql: string, bound: unknown[] = []): D1PreparedStatement {
    return {
      bind(...values: unknown[]) {
        return makePrepared(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const { stmt, finalParams } = runQuery(sql, bound);
        const row = stmt.get(...finalParams) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const { stmt, finalParams } = runQuery(sql, bound);
        const rows = stmt.all(...finalParams) as T[];
        return {
          results: rows,
          success: true,
          meta: {
            duration: 0,
            changes: 0,
            last_row_id: 0,
            changed_db: false,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const { stmt, finalParams } = runQuery(sql, bound);
        const info = stmt.run(...finalParams);
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            changed_db: Number(info.changes) > 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes),
          },
        };
      },
      async raw<T = unknown[]>(rawOpts?: { columnNames?: boolean }): Promise<T[]> {
        const { stmt, finalParams } = runQuery(sql, bound);
        const rows = stmt.all(...finalParams) as Array<Record<string, unknown>>;
        if (rows.length === 0) {
          return [];
        }
        const cols = Object.keys(rows[0]);
        const values = rows.map((r) => cols.map((c) => r[c])) as unknown as T[];
        if (rawOpts?.columnNames) {
          return [cols as unknown as T, ...values];
        }
        return values;
      },
      __execSync() {
        const { stmt, finalParams } = runQuery(sql, bound);
        const trimmed = sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT')) {
          const rows = stmt.all(...finalParams);
          return { results: rows, changes: 0 };
        }
        const info = stmt.run(...finalParams);
        return { results: [], changes: Number(info.changes) };
      },
    } as unknown as D1PreparedStatement;
  }

  const d1 = {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch<T = unknown>(batchStmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec('BEGIN IMMEDIATE TRANSACTION');
      try {
        const out: D1Result<T>[] = [];
        for (const s of batchStmts) {
          const internal = s as unknown as {
            __execSync: () => { results: T[]; changes: number };
          };
          const res = internal.__execSync();
          out.push({
            results: res.results,
            success: true,
            meta: {
              duration: 0,
              changes: res.changes,
              last_row_id: 0,
              changed_db: res.changes > 0,
              size_after: 0,
              rows_read: 0,
              rows_written: res.changes,
            },
          });
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    withSession(constraintOrBookmark?: string) {
      const token = constraintOrBookmark ?? 'first-unconstrained';
      sessionBookmarksReceived.push(token);
      if (rejectedSet.has(token)) {
        throw new Error(`Invalid or expired D1 session bookmark: ${token}`);
      }
      return Object.assign(Object.create(this), {
        getBookmark: () => emittedBookmark,
      }) as unknown as D1DatabaseSession;
    },
  } as unknown as D1Database;

  return { d1, sqlite, sessionBookmarksReceived };
}

export function createTestEnv(d1: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: d1,
    ASSETS: {
      fetch: async (req: Request) =>
        new Response(`<!doctype html><title>Git-for-CAD SPA (${new URL(req.url).pathname})</title>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: 'test-secret-key-with-at-least-32-characters!!',
    BETTER_AUTH_URL: 'http://localhost:5173',
    R2_ACCOUNT_ID: 'demoaccount123',
    R2_BUCKET_NAME: 'git-for-cad-dev',
    R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    ...overrides,
  };
}

export function extractCookieHeader(response: Response): string {
  const getSetCookie = (response.headers as unknown as { getSetCookie?: () => string[] })
    .getSetCookie;
  const rawCookies =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(response.headers)
      : (response.headers.get('set-cookie') ?? '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/);

  return rawCookies
    .map((part) => part.split(';')[0].trim())
    .filter((kv) => kv.includes('='))
    .join('; ');
}

export async function signUpTestUser(
  env: Env,
  params: { name: string; email: string; password?: string },
): Promise<{ cookie: string; userId: string }> {
  const res = await app.fetch(
    new Request('http://localhost:5173/api/auth/sign-up/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
      },
      body: JSON.stringify({
        name: params.name,
        email: params.email,
        password: params.password ?? 'CorrectHorseBatteryStaple1!',
      }),
    }),
    env,
  );

  if (!res.ok) {
    throw new Error(`Sign-up failed (${res.status}): ${await res.text()}`);
  }

  const body = (await res.json()) as { user: { id: string } };
  const cookie = extractCookieHeader(res);
  return { cookie, userId: body.user.id };
}
