import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_CLIENT_DIR = path.join(ROOT_DIR, 'dist', 'client');
const DIST_WORKER_ENTRY = path.join(ROOT_DIR, 'dist', 'git_for_cad', 'index.js');
const MIGRATION_PATH = path.join(ROOT_DIR, 'drizzle', '0000_sad_moon_knight.sql');

const PORT = Number(process.env.E2E_PORT ?? 4177);
const HOST = '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

interface WorkerAppLike {
  fetch: (request: Request, env: Record<string, unknown>) => Promise<Response> | Response;
}

interface StoredR2Blob {
  bytes: Buffer;
  contentType: string;
}

interface R2PutLogEntry {
  bucket: string;
  sha256: string;
  sizeBytes: number;
  timestamp: number;
}

function createInMemoryD1() {
  const migrationSql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const statements = migrationSql
    .split('--> statement-breakpoint')
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  for (const statement of statements) {
    sqlite.exec(statement);
  }

  let bookmarkCounter = 1;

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

  function makePrepared(sql: string, bound: unknown[] = []) {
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
      async all<T = Record<string, unknown>>() {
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
      async run() {
        const { stmt, finalParams } = runQuery(sql, bound);
        const info = stmt.run(...finalParams);
        bookmarkCounter++;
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
        if (rows.length === 0) return [];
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
        bookmarkCounter++;
        return { results: [], changes: Number(info.changes) };
      },
    };
  }

  const d1 = {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch(batchStmts: Array<{ __execSync: () => { results: unknown[]; changes: number } }>) {
      sqlite.exec('BEGIN IMMEDIATE TRANSACTION');
      try {
        const out = [];
        for (const s of batchStmts) {
          const res = s.__execSync();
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
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession(_constraintOrBookmark?: string) {
      return Object.assign(Object.create(this), {
        getBookmark: () => `e2e-bookmark-${bookmarkCounter}`,
      });
    },
  };

  return d1;
}

function createStaticAssetsFetcher(clientDir: string) {
  const indexHtmlPath = path.join(clientDir, 'index.html');

  return {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      let reqPath = decodeURIComponent(url.pathname);
      if (reqPath === '/') {
        reqPath = '/index.html';
      }

      const resolved = path.resolve(clientDir, `.${reqPath}`);
      let targetPath = resolved;

      if (!resolved.startsWith(clientDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
        targetPath = indexHtmlPath;
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const body = fs.readFileSync(targetPath);

      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(body.byteLength),
        },
      });
    },
  };
}

function readNodeRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function main() {
  if (!fs.existsSync(DIST_WORKER_ENTRY) || !fs.existsSync(path.join(DIST_CLIENT_DIR, 'index.html'))) {
    throw new Error(
      'Built artifacts are missing in dist/. Run "pnpm run build" before starting e2e/test-server.ts.',
    );
  }

  const workerMod = (await import(pathToFileURL(DIST_WORKER_ENTRY).href)) as {
    default: WorkerAppLike;
  };
  const workerApp = workerMod.default;
  const d1 = createInMemoryD1();
  const assetsFetcher = createStaticAssetsFetcher(DIST_CLIENT_DIR);

  const r2Blobs = new Map<string, StoredR2Blob>();
  const r2Puts: R2PutLogEntry[] = [];

  const env: Record<string, unknown> = {
    DB: d1,
    ASSETS: assetsFetcher,
    BETTER_AUTH_SECRET: 'e2e-test-secret-key-with-at-least-32-characters!!',
    BETTER_AUTH_URL: BASE_URL,
    R2_ENDPOINT: `${BASE_URL}/mock-r2`,
    R2_BUCKET_NAME: 'git-for-cad-e2e',
    R2_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
    R2_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const rawUrl = req.url ?? '/';
      const fullUrl = new URL(rawUrl, BASE_URL);

      // E2E inspection endpoint for verifying exact R2 upload counts
      if (fullUrl.pathname === '/__e2e/r2-stats' && method === 'GET') {
        const payload = JSON.stringify({
          putCount: r2Puts.length,
          puts: r2Puts,
          blobCount: r2Blobs.size,
          keys: Array.from(r2Blobs.keys()),
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(payload);
        return;
      }

      // In-memory S3/R2 compatible mock endpoint supporting direct browser PUT, Worker HEAD, and browser GET
      const r2Match = fullUrl.pathname.match(/^\/mock-r2\/([^/]+)\/blobs\/([a-f0-9]{64})$/);
      if (r2Match) {
        const bucket = r2Match[1];
        const sha256 = r2Match[2];
        const storageKey = `${bucket}/blobs/${sha256}`;

        const corsHeaders: Record<string, string> = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, PUT, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        };

        if (method === 'OPTIONS') {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }

        if (method === 'PUT') {
          const bytes = await readNodeRequestBody(req);
          const contentType =
            typeof req.headers['content-type'] === 'string'
              ? req.headers['content-type']
              : 'application/octet-stream';
          r2Blobs.set(storageKey, { bytes, contentType });
          r2Puts.push({
            bucket,
            sha256,
            sizeBytes: bytes.byteLength,
            timestamp: Date.now(),
          });
          res.writeHead(200, {
            ...corsHeaders,
            ETag: `"${sha256}"`,
          });
          res.end();
          return;
        }

        if (method === 'HEAD') {
          const stored = r2Blobs.get(storageKey);
          if (!stored) {
            res.writeHead(404, corsHeaders);
            res.end();
            return;
          }
          res.writeHead(200, {
            ...corsHeaders,
            'Content-Type': stored.contentType,
            'Content-Length': String(stored.bytes.byteLength),
            ETag: `"${sha256}"`,
          });
          res.end();
          return;
        }

        if (method === 'GET') {
          const stored = r2Blobs.get(storageKey);
          if (!stored) {
            res.writeHead(404, corsHeaders);
            res.end('Blob not found');
            return;
          }
          const disposition = fullUrl.searchParams.get('response-content-disposition');
          const headers: Record<string, string> = {
            ...corsHeaders,
            'Content-Type': stored.contentType,
            'Content-Length': String(stored.bytes.byteLength),
            ETag: `"${sha256}"`,
          };
          if (disposition) {
            headers['Content-Disposition'] = disposition;
          }
          res.writeHead(200, headers);
          res.end(stored.bytes);
          return;
        }

        res.writeHead(405, corsHeaders);
        res.end();
        return;
      }

      // Forward all application/API requests to the real Hono Cloudflare Worker app
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            headers.append(key, item);
          }
        } else {
          headers.set(key, value);
        }
      }

      const hasBody = method !== 'GET' && method !== 'HEAD';
      const bodyBuffer = hasBody ? await readNodeRequestBody(req) : undefined;
      const webReq = new Request(fullUrl.toString(), {
        method,
        headers,
        body:
          bodyBuffer && bodyBuffer.byteLength > 0
            ? new Uint8Array(bodyBuffer.buffer, bodyBuffer.byteOffset, bodyBuffer.byteLength)
            : undefined,
      });

      const webRes = await workerApp.fetch(webReq, env);

      const setCookies =
        typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];

      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') return;
        res.setHeader(key, value);
      });
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }

      res.statusCode = webRes.status;
      if (method === 'HEAD') {
        res.end();
        return;
      }

      const resBytes = Buffer.from(await webRes.arrayBuffer());
      res.end(resBytes);
    } catch (err) {
      console.error('[e2e-test-server] Unhandled error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ error: 'E2E server internal error' }));
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`[e2e-test-server] Git-for-CAD E2E server listening on ${BASE_URL}`);
  });
}

void main();
