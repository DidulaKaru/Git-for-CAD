import { AwsClient } from 'aws4fetch';
import type { Env } from './types';

const DEFAULT_PRESIGN_EXPIRY_SECONDS = 3600;

export class R2NotConfiguredError extends Error {
  public readonly status = 503 as const;

  constructor(
    message = 'Cloudflare R2 storage is not configured. Set R2_ACCOUNT_ID (or R2_ENDPOINT), R2_BUCKET_NAME, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY in .dev.vars or Worker secrets.',
  ) {
    super(message);
    this.name = 'R2NotConfiguredError';
  }
}

/**
 * Checks whether all required S3-compatible R2 presigning credentials are present.
 */
export function isR2Configured(env: Env): boolean {
  return Boolean(
    (env.R2_ENDPOINT || env.R2_ACCOUNT_ID) &&
      env.R2_BUCKET_NAME &&
      env.R2_ACCESS_KEY_ID &&
      env.R2_SECRET_ACCESS_KEY,
  );
}

function getBlobContext(
  env: Env,
  sha256: string,
): { client: AwsClient; objectUrl: string; r2Key: string } {
  if (!isR2Configured(env)) {
    throw new R2NotConfiguredError();
  }

  const baseEndpoint =
    env.R2_ENDPOINT?.trim().replace(/\/+$/, '') ||
    `https://${env.R2_ACCOUNT_ID!.trim()}.r2.cloudflarestorage.com`;
  const bucketName = env.R2_BUCKET_NAME!.trim();
  const r2Key = `blobs/${sha256}`;
  const objectUrl = `${baseEndpoint}/${bucketName}/${r2Key}`;

  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID!,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    service: 's3',
    region: 'auto',
  });

  return { client, objectUrl, r2Key };
}

function sanitizeDownloadFilename(filename: string): string {
  const base = (filename.split(/[\\/]/).pop() ?? filename).trim();
  const cleaned = base.replace(/["\\\r\n;]/g, '_');
  return cleaned || 'download';
}

/**
 * Generates an S3v4 query-presigned PUT URL keyed strictly by `blobs/<sha256>`.
 * Only the `host` header is signed so browser direct uploads never fail on
 * Content-Type signature mismatches.
 */
export async function presignBlobPutUrl(
  env: Env,
  params: { sha256: string; contentType: string; expiresInSeconds?: number },
): Promise<{ uploadUrl: string; r2Key: string; headers: Record<string, string> }> {
  const { client, objectUrl, r2Key } = getBlobContext(env, params.sha256);
  const expires = params.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRY_SECONDS;
  void params.contentType;

  const url = new URL(objectUrl);
  url.searchParams.set('X-Amz-Expires', String(expires));

  const signed = await client.sign(url.toString(), {
    method: 'PUT',
    aws: { signQuery: true },
  });

  return {
    uploadUrl: signed.url,
    r2Key,
    headers: {},
  };
}

/**
 * Generates an S3v4 query-presigned GET URL with a sanitized Content-Disposition
 * preserving the canonical filename on disk (Rule 4).
 */
export async function presignBlobGetUrl(
  env: Env,
  params: { sha256: string; downloadFilename: string; expiresInSeconds?: number },
): Promise<{ downloadUrl: string; r2Key: string }> {
  const { client, objectUrl, r2Key } = getBlobContext(env, params.sha256);
  const expires = params.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRY_SECONDS;
  const safeFilename = sanitizeDownloadFilename(params.downloadFilename);

  const url = new URL(objectUrl);
  url.searchParams.set('X-Amz-Expires', String(expires));
  url.searchParams.set(
    'response-content-disposition',
    `attachment; filename="${safeFilename}"`,
  );

  const signed = await client.sign(url.toString(), {
    method: 'GET',
    aws: { signQuery: true },
  });

  return {
    downloadUrl: signed.url,
    r2Key,
  };
}

/**
 * Verifies a content-addressable blob exists in R2 via a signed HEAD request.
 */
export async function headBlobInR2(env: Env, sha256: string): Promise<boolean> {
  const { client, objectUrl } = getBlobContext(env, sha256);
  const res = await client.fetch(objectUrl, { method: 'HEAD' });
  return res.ok;
}
