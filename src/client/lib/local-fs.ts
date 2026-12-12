import {
  classifyLocalDirectoryEntry,
  isSolidWorksTempFile,
  type FileSlot,
  type SyncCardinalityConflict,
  type SyncIgnoredFileEntry,
} from '@shared/schemas';
import { hashFileSha256 } from './hash';
import type {
  LocalDirectoryScanResult,
  LocalScannedValidFile,
  LocalWatcherHandle,
  SyncDirectoryHandleLike,
  SyncFileHandleLike,
} from './local-sync-types';

export interface WindowWithTestDirectoryPicker {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<SyncDirectoryHandleLike>;
  __gitForCadDirectoryPickerOverride?: () => Promise<SyncDirectoryHandleLike>;
  FileSystemObserver?: new (
    callback: (
      records: Array<{
        changedHandle?: { name?: string };
        relativePathComponents?: string[];
      }>,
    ) => void,
  ) => {
    observe: (handle: SyncDirectoryHandleLike) => Promise<void>;
    disconnect: () => void;
  };
}

/**
 * Checks whether the current browser runtime supports the File System Access API
 * (`window.showDirectoryPicker`) or a headless Chromium test directory override.
 */
export function isFileSystemAccessSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as WindowWithTestDirectoryPicker;
  return (
    typeof win.showDirectoryPicker === 'function' ||
    typeof win.__gitForCadDirectoryPickerOverride === 'function'
  );
}

function sanitizeDirectoryPickerId(projectSlug?: string): string {
  const raw = projectSlug ? `gfc-${projectSlug}` : 'gfc-cad-workspace';
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
  return cleaned || 'gfc-cad-workspace';
}

async function ensureReadWritePermission(handle: SyncDirectoryHandleLike): Promise<void> {
  let state: PermissionState = 'granted';
  if (typeof handle.queryPermission === 'function') {
    state = await handle.queryPermission({ mode: 'readwrite' });
  }
  if (state === 'prompt' && typeof handle.requestPermission === 'function') {
    state = await handle.requestPermission({ mode: 'readwrite' });
  }
  if (state !== 'granted') {
    throw new Error(
      `Read/write permission for local CAD directory "${handle.name}" was denied (${state}).`,
    );
  }
}

/**
 * Prompts the user to select a local CAD workspace folder (or resolves the test OPFS handle
 * override in headless Chromium E2E runs) and verifies read/write permissions.
 */
export async function pickLocalCadDirectory(
  projectSlug?: string,
): Promise<SyncDirectoryHandleLike> {
  if (typeof window === 'undefined') {
    throw new Error('File System Access API is only available in browser environments.');
  }

  const win = window as unknown as WindowWithTestDirectoryPicker;
  let handle: SyncDirectoryHandleLike;

  if (typeof win.__gitForCadDirectoryPickerOverride === 'function') {
    handle = await win.__gitForCadDirectoryPickerOverride();
  } else if (typeof win.showDirectoryPicker === 'function') {
    handle = await win.showDirectoryPicker({
      id: sanitizeDirectoryPickerId(projectSlug),
      mode: 'readwrite',
    });
  } else {
    throw new Error(
      'File System Access API (showDirectoryPicker) is not supported in this browser. Please use Chrome or Edge.',
    );
  }

  await ensureReadWritePermission(handle);
  return handle;
}

interface CachedFileDigest {
  sizeBytes: number;
  lastModified: number;
  sha256: string;
}

/**
 * Caches local file SHA-256 digests keyed by canonical filename + `(sizeBytes, lastModified)`
 * so unchanged files incur zero disk re-reads, while timestamp-only touches (e.g., SolidWorks
 * preview/thumbnail touch or no-op `Ctrl+S`) are identified via identical SHA-256 comparison.
 */
export class LocalFileHashCache {
  private readonly entries = new Map<string, CachedFileDigest>();

  public get size(): number {
    return this.entries.size;
  }

  public clear(): void {
    this.entries.clear();
  }

  public pruneMissing(presentFilenames: ReadonlySet<string>): void {
    for (const filename of this.entries.keys()) {
      if (!presentFilenames.has(filename)) {
        this.entries.delete(filename);
      }
    }
  }

  public async getOrComputeSha256(
    filename: string,
    file: File,
    hashFn?: (file: File) => Promise<string>,
  ): Promise<{ sha256: string; fromCache: boolean; timestampTouchedOnly: boolean }> {
    const cached = this.entries.get(filename);
    if (cached && cached.sizeBytes === file.size && cached.lastModified === file.lastModified) {
      return {
        sha256: cached.sha256,
        fromCache: true,
        timestampTouchedOnly: false,
      };
    }

    const computeHash = hashFn ?? hashFileSha256;
    const sha256 = await computeHash(file);
    const timestampTouchedOnly = Boolean(
      cached && cached.lastModified !== file.lastModified && cached.sha256 === sha256,
    );

    this.entries.set(filename, {
      sizeBytes: file.size,
      lastModified: file.lastModified,
      sha256,
    });

    return {
      sha256,
      fromCache: false,
      timestampTouchedOnly,
    };
  }
}

/**
 * Scans a local CAD directory handle:
 * - Actively filters out SolidWorks `~$*` temporary lock files, OS/CAD thumbnail noise,
 *   recovery/journal backups, and unsupported extensions without reading or hashing them.
 * - Skips transient 0-byte mid-save files so incomplete `Ctrl+S` truncations are never staged.
 * - Enforces strict `1 CAD = 1 Mesh` cardinality per `(partSlug, slot)`.
 */
export async function scanLocalCadDirectory(
  dirHandle: SyncDirectoryHandleLike,
  hashCache?: LocalFileHashCache,
  hashFn?: (file: File) => Promise<string>,
): Promise<LocalDirectoryScanResult> {
  const ignoredFiles: SyncIgnoredFileEntry[] = [];
  const slotGroups = new Map<string, LocalScannedValidFile[]>();
  const presentFilenames = new Set<string>();

  for await (const [entryName, entryHandle] of dirHandle.entries()) {
    if (!entryHandle || entryHandle.kind !== 'file') {
      continue;
    }

    const rawName = entryName || entryHandle.name;
    const classified = classifyLocalDirectoryEntry(rawName);

    if (classified.kind === 'ignored') {
      ignoredFiles.push({
        filename: classified.filename,
        reason: classified.reason,
      });
      continue;
    }

    const file = await (entryHandle as SyncFileHandleLike).getFile();

    // Skip transient 0-byte files produced during mid-save file truncation.
    if (file.size === 0) {
      ignoredFiles.push({
        filename: classified.filename,
        reason: 'BACKUP_OR_JOURNAL_NOISE',
      });
      continue;
    }

    presentFilenames.add(classified.filename);

    let sha256: string;
    let fromHashCache = false;

    if (hashCache) {
      const digest = await hashCache.getOrComputeSha256(classified.filename, file, hashFn);
      sha256 = digest.sha256;
      fromHashCache = digest.fromCache;
    } else {
      const computeHash = hashFn ?? hashFileSha256;
      sha256 = await computeHash(file);
    }

    const scannedFile: LocalScannedValidFile = {
      filename: classified.filename,
      partSlug: classified.partSlug,
      slot: classified.slot,
      isAssembly: classified.isAssembly,
      defaultRequiresMesh: classified.defaultRequiresMesh,
      sizeBytes: file.size,
      lastModified: file.lastModified,
      sha256,
      file,
      fromHashCache,
    };

    const slotKey = `${classified.partSlug}:${classified.slot}`;
    const existingGroup = slotGroups.get(slotKey);
    if (existingGroup) {
      existingGroup.push(scannedFile);
    } else {
      slotGroups.set(slotKey, [scannedFile]);
    }
  }

  hashCache?.pruneMissing(presentFilenames);

  const validFiles: LocalScannedValidFile[] = [];
  const cardinalityConflicts: SyncCardinalityConflict[] = [];

  for (const group of slotGroups.values()) {
    if (group.length === 1) {
      validFiles.push(group[0]);
    } else if (group.length > 1) {
      const filenames = group.map((item) => item.filename).sort((a, b) => a.localeCompare(b));
      cardinalityConflicts.push({
        partSlug: group[0].partSlug,
        slot: group[0].slot as FileSlot,
        filenames,
      });
    }
  }

  validFiles.sort((a, b) => a.filename.localeCompare(b.filename));
  ignoredFiles.sort((a, b) => a.filename.localeCompare(b.filename));
  cardinalityConflicts.sort(
    (a, b) => a.partSlug.localeCompare(b.partSlug) || a.slot.localeCompare(b.slot),
  );

  return {
    directoryName: dirHandle.name,
    scannedAt: Date.now(),
    validFiles,
    ignoredFiles,
    cardinalityConflicts,
  };
}

/**
 * Writes binary CAD or Mesh bytes directly into the local directory while strictly preserving
 * the canonical filename verbatim on disk (Rule 4: NEVER appends version suffixes and refuses
 * to write `~$*` SolidWorks temporary lock files).
 */
export async function writeBinaryFileToDirectory(
  dirHandle: SyncDirectoryHandleLike,
  canonicalFilename: string,
  data: ArrayBuffer | Uint8Array | Blob,
): Promise<number> {
  const safeName = (canonicalFilename.split(/[\\/]/).pop() ?? '').trim();
  if (!safeName || safeName === '.' || safeName === '..') {
    throw new Error(`Invalid target filename "${canonicalFilename}" for local directory write.`);
  }

  if (isSolidWorksTempFile(safeName)) {
    throw new Error(
      `Refusing to write SolidWorks temporary lock file "${safeName}" to local directory.`,
    );
  }

  let byteLength: number;
  let payload: BufferSource | Blob;

  if (data instanceof Blob) {
    byteLength = data.size;
    payload = data;
  } else if (data instanceof Uint8Array) {
    byteLength = data.byteLength;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    payload = copy.buffer;
  } else {
    byteLength = data.byteLength;
    payload = data;
  }

  const fileHandle = await dirHandle.getFileHandle(safeName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(payload);
  await writable.close();

  return byteLength;
}

function extractObserverRecordFilename(record: {
  changedHandle?: { name?: string };
  relativePathComponents?: string[];
}): string | null {
  if (typeof record.changedHandle?.name === 'string' && record.changedHandle.name.length > 0) {
    return record.changedHandle.name;
  }
  const components = record.relativePathComponents;
  if (Array.isArray(components) && components.length > 0) {
    const last = components[components.length - 1];
    if (typeof last === 'string' && last.length > 0) {
      return last;
    }
  }
  return null;
}

async function computeNonIgnoredMetadataFingerprint(
  dirHandle: SyncDirectoryHandleLike,
): Promise<string> {
  const entries: string[] = [];

  for await (const [entryName, entryHandle] of dirHandle.entries()) {
    if (!entryHandle || entryHandle.kind !== 'file') {
      continue;
    }

    const rawName = entryName || entryHandle.name;
    const classified = classifyLocalDirectoryEntry(rawName);
    if (classified.kind === 'ignored') {
      continue;
    }

    try {
      const file = await (entryHandle as SyncFileHandleLike).getFile();
      entries.push(`${classified.filename}:${file.size}:${file.lastModified}`);
    } catch {
      // Transient file removal mid-poll; next poll will reflect updated directory state.
    }
  }

  entries.sort((a, b) => a.localeCompare(b));
  return entries.join('\n');
}

/**
 * Watches a local CAD directory for relevant CAD/Mesh saves using `FileSystemObserver`
 * when available plus a lightweight non-ignored metadata polling loop, coalescing rapid
 * `Ctrl+S` bursts while dropping SolidWorks `~$*` lock and thumbnail noise events.
 */
export function startLocalDirectoryWatcher(params: {
  dirHandle: SyncDirectoryHandleLike;
  onRelevantChange: () => void;
  pollIntervalMs?: number;
  debounceMs?: number;
}): LocalWatcherHandle {
  const { dirHandle, onRelevantChange, pollIntervalMs = 1500, debounceMs = 300 } = params;

  let stopped = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleRelevantChange = () => {
    if (stopped) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!stopped) {
        onRelevantChange();
      }
    }, debounceMs);
  };

  let observer: {
    observe: (handle: SyncDirectoryHandleLike) => Promise<void>;
    disconnect: () => void;
  } | null = null;
  let observerAttached = false;

  const winHost =
    typeof window !== 'undefined'
      ? (window as unknown as WindowWithTestDirectoryPicker)
      : undefined;
  const globalHost = globalThis as unknown as WindowWithTestDirectoryPicker;
  const ObserverCtor = winHost?.FileSystemObserver ?? globalHost.FileSystemObserver;

  if (typeof ObserverCtor === 'function') {
    try {
      const instance = new ObserverCtor((records) => {
        if (stopped || !Array.isArray(records) || records.length === 0) {
          return;
        }

        const everyRecordIgnored = records.every((record) => {
          const filename = extractObserverRecordFilename(record);
          if (!filename) return false;
          return classifyLocalDirectoryEntry(filename).kind === 'ignored';
        });

        if (everyRecordIgnored) {
          return;
        }

        scheduleRelevantChange();
      });

      observer = instance;
      observerAttached = true;

      void instance.observe(dirHandle).catch(() => {
        // Metadata polling loop remains active as automatic fallback if observe() rejects.
      });
    } catch {
      observer = null;
      observerAttached = false;
    }
  }

  let lastFingerprint: string | null = null;
  let pollInFlight = false;

  const pollOnce = async () => {
    if (stopped || pollInFlight) return;
    pollInFlight = true;
    try {
      const nextFingerprint = await computeNonIgnoredMetadataFingerprint(dirHandle);
      if (stopped) return;

      if (lastFingerprint === null) {
        lastFingerprint = nextFingerprint;
      } else if (nextFingerprint !== lastFingerprint) {
        lastFingerprint = nextFingerprint;
        scheduleRelevantChange();
      }
    } catch {
      // Ignore transient filesystem iteration errors while CAD software swaps files.
    } finally {
      pollInFlight = false;
    }
  };

  void pollOnce();
  const pollTimer: ReturnType<typeof setInterval> = setInterval(() => {
    void pollOnce();
  }, pollIntervalMs);

  return {
    mechanism: observerAttached ? 'file-system-observer' : 'metadata-polling',
    stop() {
      if (stopped) return;
      stopped = true;

      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }

      clearInterval(pollTimer);

      if (observer) {
        try {
          observer.disconnect();
        } catch {
          // Ignore disconnect cleanup errors.
        }
        observer = null;
      }
    },
  };
}
