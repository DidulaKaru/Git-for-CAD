import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sha256Schema } from '@shared/schemas';
import { api, ApiError, clearD1Bookmark, getD1Bookmark } from '@/lib/api';
import { hashFileSha256, uploadFileToPresignedUrl } from '@/lib/hash';
import { formatBytes, formatRelativeTime, shortHash } from '@/lib/utils';

describe('Browser Web Crypto SHA-256 Hashing & Direct-to-R2 XHR Streaming', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('computes exact lowercase 64-hex SHA-256 digests matching NIST vectors and binary STL buffers', async () => {
    const emptyFile = new File([], 'empty.stl');
    const emptyHash = await hashFileSha256(emptyFile);
    expect(emptyHash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(Sha256Schema.safeParse(emptyHash).success).toBe(true);

    const abcFile = new File(['abc'], 'Chassis.SLDPRT');
    const abcHash = await hashFileSha256(abcFile);
    expect(abcHash).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    // Identical binary geometry under different filenames produces identical CAS hash (deduplication)
    const binaryHeader = new Uint8Array(84);
    binaryHeader.set([0x73, 0x6f, 0x6c, 0x69, 0x64], 0);
    const stlA = new File([binaryHeader], 'Bracket_Left.stl');
    const stlB = new File([binaryHeader], 'Bracket_Mirror_Copy.stl');
    expect(await hashFileSha256(stlA)).toBe(await hashFileSha256(stlB));
  });

  it('streams files directly via PUT in uploadFileToPresignedUrl, tracks progress, filters unsafe headers, and handles errors', async () => {
    interface MockXhrInstance {
      method: string;
      url: string;
      headers: Record<string, string>;
      status: number;
      statusText: string;
      responseText: string;
      upload: { onprogress: ((ev: ProgressEvent<EventTarget>) => void) | null };
      onload: (() => void) | null;
      onerror: (() => void) | null;
      onabort: (() => void) | null;
    }

    let lastInstance: MockXhrInstance | null = null;
    let nextScenario: 'success' | 'http_403' | 'network_error' | 'abort' = 'success';

    class MockXMLHttpRequest implements MockXhrInstance {
      method = '';
      url = '';
      headers: Record<string, string> = {};
      status = 200;
      statusText = 'OK';
      responseText = '';
      upload: { onprogress: ((ev: ProgressEvent<EventTarget>) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open(method: string, url: string) {
        this.method = method;
        this.url = url;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        lastInstance = this;
      }

      setRequestHeader(key: string, value: string) {
        this.headers[key] = value;
      }

      send(_body: unknown) {
        if (nextScenario === 'success') {
          this.upload.onprogress?.({
            lengthComputable: true,
            loaded: 50,
            total: 100,
          } as ProgressEvent<EventTarget>);
          this.status = 200;
          this.onload?.();
        } else if (nextScenario === 'http_403') {
          this.status = 403;
          this.statusText = 'Forbidden';
          this.responseText = 'SignatureDoesNotMatch';
          this.onload?.();
        } else if (nextScenario === 'network_error') {
          this.onerror?.();
        } else if (nextScenario === 'abort') {
          this.onabort?.();
        }
      }
    }

    vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);

    const file = new File(['solid mesh'], 'Housing.stl');
    const progressEvents: number[] = [];

    await uploadFileToPresignedUrl({
      uploadUrl: 'https://demo.r2.cloudflarestorage.com/vault/blobs/abc?X-Amz-Signature=123',
      file,
      headers: {
        Host: 'demo.r2.cloudflarestorage.com',
        'Content-Length': '10',
        'X-Custom-Meta': 'cad-v1',
      },
      onProgress: (pct) => progressEvents.push(pct),
    });

    expect(lastInstance).not.toBeNull();
    expect(lastInstance!.method).toBe('PUT');
    expect(lastInstance!.headers).toEqual({ 'X-Custom-Meta': 'cad-v1' });
    expect(progressEvents).toEqual([50, 100]);

    nextScenario = 'http_403';
    await expect(
      uploadFileToPresignedUrl({
        uploadUrl: 'https://demo.r2.cloudflarestorage.com/vault/blobs/abc',
        file,
      }),
    ).rejects.toThrow(/HTTP 403 Forbidden — SignatureDoesNotMatch/);

    nextScenario = 'network_error';
    await expect(
      uploadFileToPresignedUrl({
        uploadUrl: 'https://demo.r2.cloudflarestorage.com/vault/blobs/abc',
        file,
      }),
    ).rejects.toThrow(/Network error while streaming "Housing.stl" directly to R2/);

    nextScenario = 'abort';
    await expect(
      uploadFileToPresignedUrl({
        uploadUrl: 'https://demo.r2.cloudflarestorage.com/vault/blobs/abc',
        file,
      }),
    ).rejects.toThrow(/Upload aborted for "Housing.stl"/);
  });
});

describe('Typed Client API Bookmark Propagation & UI Formatting Helpers', () => {
  afterEach(() => {
    clearD1Bookmark();
    vi.restoreAllMocks();
  });

  it('persists x-d1-bookmark across sequential API calls and surfaces structured ApiError instances', async () => {
    clearD1Bookmark();
    expect(getD1Bookmark()).toBeNull();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ user: null, r2Configured: true, githubOAuthEnabled: false }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'x-d1-bookmark': 'bookmark-after-first-read',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Part "chassis" is already checked out' }), {
          status: 409,
          headers: {
            'Content-Type': 'application/json',
            'x-d1-bookmark': 'bookmark-after-conflict',
          },
        }),
      );

    const me = await api.getMe();
    expect(me.r2Configured).toBe(true);
    expect(getD1Bookmark()).toBe('bookmark-after-first-read');

    // Second request automatically attaches the latest D1 Session Bookmark header
    await expect(api.acquireLocks('proj-1', ['part-1'])).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      message: 'Part "chassis" is already checked out',
    } satisfies Partial<ApiError>);

    const secondCallInit = fetchSpy.mock.calls[1][1] as RequestInit;
    const sentHeaders = new Headers(secondCallInit.headers);
    expect(sentHeaders.get('x-d1-bookmark')).toBe('bookmark-after-first-read');
    expect(getD1Bookmark()).toBe('bookmark-after-conflict');

    clearD1Bookmark();
    expect(getD1Bookmark()).toBeNull();
  });

  it('formats byte sizes, short SHA-256 hashes, and relative timestamps cleanly', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.50 KB');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10.0 MB');

    expect(shortHash(null)).toBe('—');
    expect(shortHash('abcdef0123456789'.repeat(4))).toBe('abcdef0123');

    expect(formatRelativeTime(null)).toBe('—');
    expect(formatRelativeTime('invalid-date')).toBe('—');
    expect(formatRelativeTime(Date.now() - 3000)).toBe('just now');
    expect(formatRelativeTime(Date.now() - 30_000)).toBe('30s ago');
    expect(formatRelativeTime(Date.now() - 5 * 60_000)).toBe('5m ago');
  });
});
