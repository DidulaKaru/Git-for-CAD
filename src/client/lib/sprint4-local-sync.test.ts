import type { SyncPresignPullResponse } from '@shared/schemas';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type PartDetail } from '@/lib/api';
import { hashFileSha256 } from '@/lib/hash';
import {
  LocalFileHashCache,
  scanLocalCadDirectory,
  startLocalDirectoryWatcher,
  writeBinaryFileToDirectory,
} from '@/lib/local-fs';
import {
  executeLocalSyncPull,
  executeLocalSyncPush,
  reconcileLocalDirectoryWithParts,
} from '@/lib/local-sync';
import type {
  LocalSyncProgressEvent,
  SyncDirectoryHandleLike,
  SyncFileHandleLike,
  SyncWritableFileStream,
} from '@/lib/local-sync-types';

interface InMemoryFileRecord {
  bytes: Uint8Array;
  lastModified: number;
  type: string;
}

/**
 * Pure Web-API in-memory implementation of `SyncDirectoryHandleLike` (zero Node imports)
 * supporting directory iteration, file mutation, deletion, and writable binary streams.
 */
class InMemorySyncDirectoryHandle implements SyncDirectoryHandleLike {
  public readonly kind = 'directory' as const;
  public readonly name: string;
  private readonly files = new Map<string, InMemoryFileRecord>();
  private clock = 1_700_000_000_000;

  constructor(name = 'rover-local-cad') {
    this.name = name;
  }

  public setFile(
    filename: string,
    content: string | Uint8Array | ArrayBuffer,
    options?: { lastModified?: number; type?: string },
  ): void {
    const bytes =
      typeof content === 'string'
        ? new TextEncoder().encode(content)
        : content instanceof Uint8Array
          ? new Uint8Array(content)
          : new Uint8Array(content.slice(0));
    this.clock += 100;
    this.files.set(filename, {
      bytes,
      lastModified: options?.lastModified ?? this.clock,
      type: options?.type ?? 'application/octet-stream',
    });
  }

  public deleteFile(filename: string): boolean {
    return this.files.delete(filename);
  }

  public hasFile(filename: string): boolean {
    return this.files.has(filename);
  }

  public getFileBytes(filename: string): Uint8Array | null {
    const record = this.files.get(filename);
    return record ? new Uint8Array(record.bytes) : null;
  }

  public listFilenames(): string[] {
    return Array.from(this.files.keys()).sort((a, b) => a.localeCompare(b));
  }

  private createFileHandle(filename: string): SyncFileHandleLike {
    return {
      kind: 'file',
      name: filename,
      getFile: async (): Promise<File> => {
        const record = this.files.get(filename);
        if (!record) {
          throw new Error(`File "${filename}" not found in "${this.name}".`);
        }
        const copy = new Uint8Array(record.bytes.byteLength);
        copy.set(record.bytes);
        return new File([copy.buffer], filename, {
          lastModified: record.lastModified,
          type: record.type,
        });
      },
      createWritable: async (): Promise<SyncWritableFileStream> => {
        const chunks: Uint8Array[] = [];
        return {
          write: async (data: BufferSource | Blob | string): Promise<void> => {
            if (typeof data === 'string') {
              chunks.push(new TextEncoder().encode(data));
            } else if (data instanceof Blob) {
              chunks.push(new Uint8Array(await data.arrayBuffer()));
            } else if (data instanceof ArrayBuffer) {
              chunks.push(new Uint8Array(data.slice(0)));
            } else {
              const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              const copy = new Uint8Array(view.byteLength);
              copy.set(view);
              chunks.push(copy);
            }
          },
          close: async (): Promise<void> => {
            const totalLength = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const merged = new Uint8Array(totalLength);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            this.clock += 100;
            this.files.set(filename, {
              bytes: merged,
              lastModified: this.clock,
              type: 'application/octet-stream',
            });
          },
        };
      },
    };
  }

  public async *entries(): AsyncIterableIterator<
    [string, { readonly kind: 'file' | 'directory'; readonly name: string }]
  > {
    for (const filename of this.files.keys()) {
      yield [filename, this.createFileHandle(filename)];
    }
  }

  public async getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<SyncFileHandleLike> {
    if (!this.files.has(name)) {
      if (!options?.create) {
        throw new Error(`File "${name}" does not exist in "${this.name}".`);
      }
      this.clock += 100;
      this.files.set(name, {
        bytes: new Uint8Array(0),
        lastModified: this.clock,
        type: 'application/octet-stream',
      });
    }
    return this.createFileHandle(name);
  }
}

function makePartDetail(overrides: Partial<PartDetail> & { id: string; partSlug: string }): PartDetail {
  return {
    cadFilename: null,
    meshFilename: null,
    cadHash: null,
    cadVersion: null,
    cadSizeBytes: null,
    meshHash: null,
    meshVersion: null,
    meshSizeBytes: null,
    requiresMesh: true,
    isAssembly: false,
    state: 'SYNCED',
    printableInPack: true,
    lock: null,
    ...overrides,
  };
}

describe('Sprint 4 — LocalFileHashCache & scanLocalCadDirectory', () => {
  it('hits hash cache on unchanged (size, lastModified), detects timestamp-only touches, and prunes missing files', async () => {
    const cache = new LocalFileHashCache();
    const hashSpy = vi.fn((file: File) => hashFileSha256(file));

    const payload = new TextEncoder().encode('SOLIDWORKS-CHASSIS-V1');
    const fileA = new File([payload], 'Chassis.SLDPRT', { lastModified: 1_700_000_001_000 });

    const first = await cache.getOrComputeSha256('Chassis.SLDPRT', fileA, hashSpy);
    expect(first.fromCache).toBe(false);
    expect(first.timestampTouchedOnly).toBe(false);
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(hashSpy).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);

    // Same (size, lastModified) -> 0 redundant hash calls
    const second = await cache.getOrComputeSha256('Chassis.SLDPRT', fileA, hashSpy);
    expect(second.fromCache).toBe(true);
    expect(second.timestampTouchedOnly).toBe(false);
    expect(second.sha256).toBe(first.sha256);
    expect(hashSpy).toHaveBeenCalledTimes(1);

    // Ctrl+S no-op / SolidWorks thumbnail touch: lastModified advances, bytes identical
    const touchedFile = new File([payload], 'Chassis.SLDPRT', { lastModified: 1_700_000_009_000 });
    const third = await cache.getOrComputeSha256('Chassis.SLDPRT', touchedFile, hashSpy);
    expect(third.fromCache).toBe(false);
    expect(third.timestampTouchedOnly).toBe(true);
    expect(third.sha256).toBe(first.sha256);
    expect(hashSpy).toHaveBeenCalledTimes(2);

    // Add a second file, then prune missing
    const meshFile = new File(['solid mesh'], 'Chassis.stl', { lastModified: 1_700_000_002_000 });
    await cache.getOrComputeSha256('Chassis.stl', meshFile, hashSpy);
    expect(cache.size).toBe(2);

    cache.pruneMissing(new Set(['Chassis.SLDPRT']));
    expect(cache.size).toBe(1);

    // Chassis.stl was pruned, so looking it up recomputes the hash
    const rehashedMesh = await cache.getOrComputeSha256('Chassis.stl', meshFile, hashSpy);
    expect(rehashedMesh.fromCache).toBe(false);
    expect(hashSpy).toHaveBeenCalledTimes(4);
  });

  it('ignores SolidWorks temp locks, thumbnail noise, and 0-byte mid-save files without hashing them, and quarantines 1:1 cardinality conflicts', async () => {
    const dir = new InMemorySyncDirectoryHandle('rover-cad');
    dir.setFile('Chassis.SLDPRT', 'chassis-cad-bytes');
    dir.setFile('Chassis.stl', 'chassis-mesh-bytes');
    dir.setFile('Rover_Assy.SLDASM', 'assembly-bytes');
    // Ignored noise + mid-save 0-byte truncated file
    dir.setFile('~$chassis.sldprt', 'temp-lock-data');
    dir.setFile('Thumbs.db', 'win-thumb-db');
    dir.setFile('render.png', 'png-preview-bytes');
    dir.setFile('InProgress.SLDPRT', new Uint8Array(0));
    // 1:1 cardinality conflict for `bracket` CAD slot
    dir.setFile('bracket.sldprt', 'bracket-sldprt-bytes');
    dir.setFile('bracket.step', 'bracket-step-bytes');

    const hashedFilenames: string[] = [];
    const hashSpy = vi.fn(async (file: File) => {
      hashedFilenames.push(file.name);
      return hashFileSha256(file);
    });

    const cache = new LocalFileHashCache();
    const scan = await scanLocalCadDirectory(dir, cache, hashSpy);

    expect(scan.directoryName).toBe('rover-cad');
    expect(scan.validFiles.map((f) => f.filename)).toEqual([
      'Chassis.SLDPRT',
      'Chassis.stl',
      'Rover_Assy.SLDASM',
    ]);

    const assy = scan.validFiles.find((f) => f.partSlug === 'rover_assy')!;
    expect(assy.isAssembly).toBe(true);
    expect(assy.defaultRequiresMesh).toBe(false);

    // Ignored files must NEVER be hashed
    expect(hashedFilenames).not.toContain('~$chassis.sldprt');
    expect(hashedFilenames).not.toContain('Thumbs.db');
    expect(hashedFilenames).not.toContain('render.png');
    expect(hashedFilenames).not.toContain('InProgress.SLDPRT');

    expect(scan.ignoredFiles).toEqual([
      { filename: '~$chassis.sldprt', reason: 'SOLIDWORKS_TEMP_LOCK' },
      { filename: 'InProgress.SLDPRT', reason: 'BACKUP_OR_JOURNAL_NOISE' },
      { filename: 'render.png', reason: 'THUMBNAIL_OR_PREVIEW_NOISE' },
      { filename: 'Thumbs.db', reason: 'THUMBNAIL_OR_PREVIEW_NOISE' },
    ]);

    // Cardinality conflict quarantined from validFiles
    expect(scan.cardinalityConflicts).toEqual([
      {
        partSlug: 'bracket',
        slot: 'cad',
        filenames: ['bracket.sldprt', 'bracket.step'],
      },
    ]);
    expect(scan.validFiles.find((f) => f.partSlug === 'bracket')).toBeUndefined();
  });
});

describe('Sprint 4 — startLocalDirectoryWatcher (FileSystemObserver & Metadata Polling Fallback)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses FileSystemObserver when available, drops noise-only batches, coalesces rapid Ctrl+S bursts, and disconnects on stop()', async () => {
    vi.useFakeTimers();

    type ObserverRecord = {
      changedHandle?: { name?: string };
      relativePathComponents?: string[];
    };

    let capturedCallback: ((records: ObserverRecord[]) => void) | null = null;
    const observeSpy = vi.fn(async () => undefined);
    const disconnectSpy = vi.fn();

    class FakeFileSystemObserver {
      constructor(cb: (records: ObserverRecord[]) => void) {
        capturedCallback = cb;
      }
      public observe = observeSpy;
      public disconnect = disconnectSpy;
    }

    vi.stubGlobal('FileSystemObserver', FakeFileSystemObserver);

    const dir = new InMemorySyncDirectoryHandle('watcher-fso-dir');
    dir.setFile('Chassis.SLDPRT', 'initial-bytes');

    const onRelevantChange = vi.fn();
    const watcher = startLocalDirectoryWatcher({
      dirHandle: dir,
      onRelevantChange,
      pollIntervalMs: 60_000,
      debounceMs: 250,
    });

    expect(watcher.mechanism).toBe('file-system-observer');
    expect(observeSpy).toHaveBeenCalledWith(dir);
    expect(capturedCallback).not.toBeNull();

    // Flush initial pollOnce baseline
    await vi.advanceTimersByTimeAsync(10);

    // Noise-only batches must be actively dropped -> 0 calls
    capturedCallback!([
      { changedHandle: { name: '~$chassis.sldprt' } },
      { relativePathComponents: ['Thumbs.db'] },
    ]);
    await vi.advanceTimersByTimeAsync(500);
    expect(onRelevantChange).toHaveBeenCalledTimes(0);

    // Rapid SolidWorks Ctrl+S save burst coalesces into a single debounced callback
    capturedCallback!([{ changedHandle: { name: 'Chassis.SLDPRT' } }]);
    await vi.advanceTimersByTimeAsync(100);
    capturedCallback!([{ changedHandle: { name: 'Chassis.SLDPRT' } }]);
    await vi.advanceTimersByTimeAsync(100);
    capturedCallback!([{ relativePathComponents: ['Chassis.SLDPRT'] }]);

    expect(onRelevantChange).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(260);
    expect(onRelevantChange).toHaveBeenCalledTimes(1);

    // stop() disconnects observer and prevents subsequent callbacks
    watcher.stop();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    capturedCallback!([{ changedHandle: { name: 'Chassis.SLDPRT' } }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(onRelevantChange).toHaveBeenCalledTimes(1);
  });

  it('falls back to metadata-polling when FileSystemObserver is absent, ignores ~$temp.sldprt, and fires on Chassis.stl edits', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('FileSystemObserver', undefined);

    const dir = new InMemorySyncDirectoryHandle('watcher-poll-dir');
    dir.setFile('Chassis.stl', 'initial-stl-v1');

    const onRelevantChange = vi.fn();
    const watcher = startLocalDirectoryWatcher({
      dirHandle: dir,
      onRelevantChange,
      pollIntervalMs: 100,
      debounceMs: 50,
    });

    expect(watcher.mechanism).toBe('metadata-polling');

    // Allow initial fingerprint baseline poll to complete
    await vi.advanceTimersByTimeAsync(20);
    expect(onRelevantChange).toHaveBeenCalledTimes(0);

    // Adding SolidWorks temp lock file must NOT fire onRelevantChange
    dir.setFile('~$temp.sldprt', 'lock-owner-bytes');
    await vi.advanceTimersByTimeAsync(250);
    expect(onRelevantChange).toHaveBeenCalledTimes(0);

    // Modifying Chassis.stl triggers metadata fingerprint change -> onRelevantChange fires once
    dir.setFile('Chassis.stl', 'updated-stl-v2-longer-mesh-payload');
    await vi.advanceTimersByTimeAsync(200);
    expect(onRelevantChange).toHaveBeenCalledTimes(1);

    watcher.stop();
  });
});

describe('Sprint 4 — reconcileLocalDirectoryWithParts, executeLocalSyncPush & executeLocalSyncPull', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('only presigns/uploads changed slots, skips R2 PUT on deduplicated hashes, sets requiresMesh=false for .sldasm, and blocks locked parts before uploading', async () => {
    const dir = new InMemorySyncDirectoryHandle('push-dir');
    dir.setFile('Chassis.SLDPRT', 'chassis-cad-v2-modified');
    dir.setFile('Chassis.stl', 'chassis-mesh-v1-unchanged');
    dir.setFile('Rover_Assy.SLDASM', 'rover-assy-v1-new');
    dir.setFile('Wheel.SLDPRT', 'wheel-cad-v2-modified-while-locked');

    const scan = await scanLocalCadDirectory(dir);
    const chassisCadLocal = scan.validFiles.find((f) => f.filename === 'Chassis.SLDPRT')!;
    const chassisMeshLocal = scan.validFiles.find((f) => f.filename === 'Chassis.stl')!;
    const assyLocal = scan.validFiles.find((f) => f.filename === 'Rover_Assy.SLDASM')!;

    const remoteParts: PartDetail[] = [
      makePartDetail({
        id: 'part-chassis',
        partSlug: 'chassis',
        cadFilename: 'Chassis.SLDPRT',
        meshFilename: 'Chassis.stl',
        cadHash: 'a'.repeat(64), // differs from local -> changed=true
        meshHash: chassisMeshLocal.sha256, // matches local -> changed=false!
        cadVersion: 1,
        meshVersion: 1,
        requiresMesh: true,
      }),
      makePartDetail({
        id: 'part-wheel',
        partSlug: 'wheel',
        cadFilename: 'Wheel.SLDPRT',
        cadHash: 'b'.repeat(64),
        cadVersion: 1,
        requiresMesh: true,
        lock: {
          lockedById: 'user-bob',
          lockedByName: 'Bob Mechanical',
          lockedByEmail: 'bob@gitforcad.dev',
          lockedAt: new Date().toISOString(),
          note: 'Editing spokes',
          lockVersion: 1,
        },
      }),
    ];

    const reconciliation = reconcileLocalDirectoryWithParts({
      scan,
      remoteParts,
      currentUserId: 'user-alice',
    });

    expect(reconciliation.inSyncCount).toBe(1); // Chassis.stl matches remote
    expect(reconciliation.hasLockConflicts).toBe(true);
    expect(reconciliation.toPush.map((p) => p.partSlug)).toEqual([
      'chassis',
      'rover_assy',
      'wheel',
    ]);

    const presignSpy = vi.spyOn(api, 'presignUploads');
    const confirmSpy = vi.spyOn(api, 'confirmBlobs');
    const commitSpy = vi.spyOn(api, 'commitSnapshot');
    const uploadSpy = vi.fn(
      async (_params: {
        uploadUrl: string;
        file: File;
        headers?: Record<string, string>;
        onProgress?: (percent: number) => void;
      }) => undefined,
    );

    // 1. Attempting to push with locked part (`wheel`) throws BEFORE any presign/upload call
    await expect(
      executeLocalSyncPush({
        projectId: 'proj-rover',
        reconciliation,
        commitMessage: 'Should fail on Bob lock',
        uploadFn: uploadSpy,
      }),
    ).rejects.toThrow(/locked by another user.*wheel.*Bob Mechanical/i);

    expect(presignSpy).not.toHaveBeenCalled();
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();

    // 2. Pushing only unlocked parts (`chassis` + `rover_assy`):
    //    - Chassis.stl is unchanged so MUST NOT be presigned or uploaded
    //    - Chassis.SLDPRT returns alreadyExists: true (deduplicated -> skip R2 PUT)
    //    - Rover_Assy.SLDASM returns alreadyExists: false (streams via PUT + confirmed)
    presignSpy.mockResolvedValue({
      uploads: [
        {
          sha256: chassisCadLocal.sha256,
          r2Key: `blobs/${chassisCadLocal.sha256}`,
          alreadyExists: true,
          uploadUrl: null,
          headers: {},
        },
        {
          sha256: assyLocal.sha256,
          r2Key: `blobs/${assyLocal.sha256}`,
          alreadyExists: false,
          uploadUrl: `https://r2.example.test/blobs/${assyLocal.sha256}?X-Amz-Signature=ok`,
          headers: {},
        },
      ],
    });
    confirmSpy.mockResolvedValue({ confirmed: [assyLocal.sha256] });
    commitSpy.mockResolvedValue({
      commit: {
        snapshotId: 'snap-v2',
        versionNumber: 2,
        updatedPartCount: 2,
        totalManifestParts: 3,
      },
    });

    const progressEvents: LocalSyncProgressEvent[] = [];
    const result = await executeLocalSyncPush({
      projectId: 'proj-rover',
      reconciliation,
      commitMessage: 'Updated chassis + added top assembly',
      selectedPartSlugs: ['chassis', 'rover_assy'],
      onProgress: (ev) => progressEvents.push(ev),
      uploadFn: uploadSpy,
    });

    expect(result).toEqual({
      snapshotId: 'snap-v2',
      versionNumber: 2,
      updatedPartCount: 2,
      uploadedBlobCount: 1,
      deduplicatedBlobCount: 1,
    });

    // Only the 2 changed slots were presigned (Chassis.stl excluded!)
    expect(presignSpy).toHaveBeenCalledTimes(1);
    const presignArg = presignSpy.mock.calls[0][0];
    expect(presignArg.files.map((f) => f.filename)).toEqual([
      'Chassis.SLDPRT',
      'Rover_Assy.SLDASM',
    ]);

    // R2 PUT called ONLY for Rover_Assy.SLDASM (Chassis.SLDPRT deduplicated)
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][0].file.name).toBe('Rover_Assy.SLDASM');

    // Confirm called ONLY with newly uploaded hash
    expect(confirmSpy).toHaveBeenCalledWith([assyLocal.sha256]);

    // Commit sets requiresMesh: false automatically for .sldasm and omits unchanged mesh slot
    expect(commitSpy).toHaveBeenCalledWith('proj-rover', {
      message: 'Updated chassis + added top assembly',
      changes: [
        {
          partSlug: 'chassis',
          cadHash: chassisCadLocal.sha256,
          cadFilename: 'Chassis.SLDPRT',
        },
        {
          partSlug: 'rover_assy',
          cadHash: assyLocal.sha256,
          cadFilename: 'Rover_Assy.SLDASM',
          requiresMesh: false,
        },
      ],
    });
    expect(progressEvents.some((e) => e.phase === 'committing')).toBe(true);
  });

  it('streams direct R2 GET downloads to exact canonical filenames via executeLocalSyncPull and blocks ~$* temp filenames in writeBinaryFileToDirectory', async () => {
    const dir = new InMemorySyncDirectoryHandle('pull-dir');

    // Rule 4: writeBinaryFileToDirectory MUST reject SolidWorks temp lock files
    await expect(
      writeBinaryFileToDirectory(dir, '~$Chassis.SLDPRT', new Uint8Array([1, 2, 3])),
    ).rejects.toThrow(/SolidWorks temporary lock file/i);
    expect(dir.hasFile('~$Chassis.SLDPRT')).toBe(false);

    const assyPayload = new TextEncoder().encode('BINARY-SOLIDWORKS-ASSEMBLY-PAYLOAD-V1');
    const stlPayload = new TextEncoder().encode('solid chassis\nendsolid chassis\n');

    const assySha = '1'.repeat(64);
    const stlSha = '2'.repeat(64);

    const presignPullSpy = vi.fn(
      async (): Promise<SyncPresignPullResponse> => ({
        projectId: 'proj-rover',
        projectSlug: 'rover',
        snapshotId: 'snap-v1',
        versionNumber: 1,
        files: [
          {
            partId: 'part-assy',
            partSlug: 'rover_assy',
            slot: 'cad',
            filename: 'Rover_Assy.SLDASM',
            sha256: assySha,
            sizeBytes: assyPayload.byteLength,
            slotVersion: 1,
            downloadUrl: `https://r2.example.test/blobs/${assySha}`,
          },
          {
            partId: 'part-chassis',
            partSlug: 'chassis',
            slot: 'mesh',
            filename: 'Chassis.stl',
            sha256: stlSha,
            sizeBytes: stlPayload.byteLength,
            slotVersion: 1,
            downloadUrl: `https://r2.example.test/blobs/${stlSha}`,
          },
        ],
      }),
    );

    const fetchSpy = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes(assySha)) {
        return new Response(assyPayload, { status: 200 });
      }
      if (url.includes(stlSha)) {
        return new Response(stlPayload, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const pullResult = await executeLocalSyncPull({
      dirHandle: dir,
      candidates: [
        {
          partId: 'part-assy',
          partSlug: 'rover_assy',
          slot: 'cad',
          filename: 'Rover_Assy.SLDASM',
          remoteSha256: assySha,
          localSha256: null,
          sizeBytes: assyPayload.byteLength,
          slotVersion: 1,
          reason: 'MISSING_LOCALLY',
        },
        {
          partId: 'part-chassis',
          partSlug: 'chassis',
          slot: 'mesh',
          filename: 'Chassis.stl',
          remoteSha256: stlSha,
          localSha256: null,
          sizeBytes: stlPayload.byteLength,
          slotVersion: 1,
          reason: 'MISSING_LOCALLY',
        },
      ],
      presignPull: presignPullSpy,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(presignPullSpy).toHaveBeenCalledWith({
      items: [
        { partId: 'part-assy', slot: 'cad' },
        { partId: 'part-chassis', slot: 'mesh' },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(pullResult.writtenFiles).toEqual(['Rover_Assy.SLDASM', 'Chassis.stl']);
    expect(pullResult.skippedFiles).toEqual([]);
    expect(pullResult.totalBytesWritten).toBe(assyPayload.byteLength + stlPayload.byteLength);

    // Exact canonical filenames written with identical binary bytes (no _v1 suffixes!)
    expect(dir.listFilenames()).toEqual(['Chassis.stl', 'Rover_Assy.SLDASM']);
    expect(dir.getFileBytes('Rover_Assy.SLDASM')).toEqual(assyPayload);
    expect(dir.getFileBytes('Chassis.stl')).toEqual(stlPayload);
  });
});
