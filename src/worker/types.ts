import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type * as schema from './db/schema';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;

  // Better Auth
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;

  // Cloudflare R2 S3-compatible credentials for aws4fetch presigned PUT/GET URLs
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_ENDPOINT?: string;
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  role: 'admin' | 'member';
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthSession {
  id: string;
  userId: string;
  token: string;
  expiresAt: Date;
}

export interface WorkerVariables {
  /** Raw D1Database or bookmark-bound D1DatabaseSession supporting prepare() & batch() */
  d1: D1Database;
  db: DrizzleD1Database<typeof schema>;
  getD1Bookmark: () => string | null;
  user: AuthUser | null;
  session: AuthSession | null;
}

export type AppEnv = {
  Bindings: Env;
  Variables: WorkerVariables;
};
