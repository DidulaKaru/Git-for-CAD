import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  headBlobInR2,
  isR2Configured,
  presignBlobGetUrl,
  presignBlobPutUrl,
  R2NotConfiguredError,
} from '@worker/r2';
import { createTestD1, createTestEnv } from './helpers/test-env';

const SAMPLE_HASH = '0123456789abcdef'.repeat(4);

describe('Cloudflare R2 aws4fetch Presigning & Direct Storage Invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates R2 configuration combinations accurately', () => {
    const { d1 } = createTestD1();
    const fullEnv = createTestEnv(d1);
    expect(isR2Configured(fullEnv)).toBe(true);

    // Custom R2_ENDPOINT works without R2_ACCOUNT_ID
    const customEndpointEnv = createTestEnv(d1, {
      R2_ACCOUNT_ID: undefined,
      R2_ENDPOINT: 'https://custom-r2.dev.example.com/',
    });
    expect(isR2Configured(customEndpointEnv)).toBe(true);

    // Missing secret or bucket reports unconfigured
    expect(isR2Configured(createTestEnv(d1, { R2_SECRET_ACCESS_KEY: undefined }))).toBe(false);
    expect(isR2Configured(createTestEnv(d1, { R2_BUCKET_NAME: '' }))).toBe(false);
    expect(
      isR2Configured(createTestEnv(d1, { R2_ACCOUNT_ID: undefined, R2_ENDPOINT: undefined })),
    ).toBe(false);
  });

  it('generates S3v4 query-presigned PUT URLs keyed strictly by blobs/<sha256> and throws 503 if unconfigured', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const presigned = await presignBlobPutUrl(env, {
      sha256: SAMPLE_HASH,
      contentType: 'application/sla',
      expiresInSeconds: 1800,
    });

    expect(presigned.r2Key).toBe(`blobs/${SAMPLE_HASH}`);
    expect(presigned.headers).toEqual({});

    const parsed = new URL(presigned.uploadUrl);
    expect(parsed.origin).toBe('https://demoaccount123.r2.cloudflarestorage.com');
    expect(parsed.pathname).toBe(`/git-for-cad-dev/blobs/${SAMPLE_HASH}`);
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('1800');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);

    // Custom R2_ENDPOINT trims trailing slashes cleanly
    const customPresigned = await presignBlobPutUrl(
      createTestEnv(d1, {
        R2_ACCOUNT_ID: undefined,
        R2_ENDPOINT: 'https://r2-dev.robotics.internal///',
      }),
      { sha256: SAMPLE_HASH, contentType: 'application/octet-stream' },
    );
    expect(customPresigned.uploadUrl).toContain(
      `https://r2-dev.robotics.internal/git-for-cad-dev/blobs/${SAMPLE_HASH}`,
    );

    // Throws R2NotConfiguredError (status 503) when credentials are missing
    await expect(
      presignBlobPutUrl(createTestEnv(d1, { R2_ACCESS_KEY_ID: undefined }), {
        sha256: SAMPLE_HASH,
        contentType: 'application/octet-stream',
      }),
    ).rejects.toThrow(R2NotConfiguredError);
  });

  it('generates S3v4 query-presigned GET URLs preserving canonical filenames and sanitizing header-injection characters', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const normal = await presignBlobGetUrl(env, {
      sha256: SAMPLE_HASH,
      downloadFilename: 'Chassis_Main.SLDPRT',
    });

    expect(normal.r2Key).toBe(`blobs/${SAMPLE_HASH}`);
    const parsedNormal = new URL(normal.downloadUrl);
    expect(parsedNormal.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="Chassis_Main.SLDPRT"',
    );
    expect(parsedNormal.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);

    // Strips directory prefixes and sanitizes quotes/semicolons/newlines
    const sanitized = await presignBlobGetUrl(env, {
      sha256: SAMPLE_HASH,
      downloadFilename: 'C:\\CAD\\Sub\\Arm"Inject;bad\r\n.sldprt',
    });
    const parsedSanitized = new URL(sanitized.downloadUrl);
    expect(parsedSanitized.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="Arm_Inject_bad__.sldprt"',
    );
  });

  it('executes signed HEAD verification against R2 in headBlobInR2', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    await expect(headBlobInR2(env, SAMPLE_HASH)).resolves.toBe(true);
    await expect(headBlobInR2(env, SAMPLE_HASH)).resolves.toBe(false);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstReq = fetchSpy.mock.calls[0][0] as Request;
    expect(firstReq.method).toBe('HEAD');
    expect(firstReq.url).toBe(
      `https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/${SAMPLE_HASH}`,
    );
    expect(firstReq.headers.get('authorization')).toContain('AWS4-HMAC-SHA256');
  });
});
