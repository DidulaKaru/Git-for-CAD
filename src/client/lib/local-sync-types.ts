import type {
  FileSlot,
  SyncCardinalityConflict,
  SyncIgnoredFileEntry,
  SyncPullCandidateSlot,
  SyncPushCandidatePart,
} from '@shared/schemas';

/**
 * Minimal subset of the browser File System Access API (`FileSystemDirectoryHandle` /
 * `FileSystemFileHandle`) so both native Chrome/Edge `showDirectoryPicker()`, Chromium
 * OPFS (`navigator.storage.getDirectory()`), and in-memory Vitest directory mocks
 * satisfy the exact same TypeScript interface.
 */
export interface SyncWritableFileStream {
  write(data: BufferSource | Blob | string): Promise<void>;
  close(): Promise<void>;
}

export interface SyncFileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<SyncWritableFileStream>;
}

export interface SyncDirectoryEntryTuple {
  name: string;
  handle: { readonly kind: 'file' | 'directory'; readonly name: string };
}

export interface SyncDirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  entries(): AsyncIterableIterator<[string, { readonly kind: 'file' | 'directory'; readonly name: string }]>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<SyncFileHandleLike>;
  queryPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
}

export type DirectoryWatchMechanism = 'file-system-observer' | 'metadata-polling';

export interface LocalScannedValidFile {
  filename: string;
  partSlug: string;
  slot: FileSlot;
  isAssembly: boolean;
  defaultRequiresMesh: boolean;
  sizeBytes: number;
  lastModified: number;
  sha256: string;
  file: File;
  fromHashCache: boolean;
}

export interface LocalDirectoryScanResult {
  directoryName: string;
  scannedAt: number;
  validFiles: LocalScannedValidFile[];
  ignoredFiles: SyncIgnoredFileEntry[];
  cardinalityConflicts: SyncCardinalityConflict[];
}

export interface LocalSyncReconciliation {
  scannedAt: number;
  directoryName: string;
  toPush: SyncPushCandidatePart[];
  toPull: SyncPullCandidateSlot[];
  inSyncCount: number;
  unchangedTouchCount: number;
  ignoredFiles: SyncIgnoredFileEntry[];
  cardinalityConflicts: SyncCardinalityConflict[];
  hasLockConflicts: boolean;
  filesByKey: Record<string, LocalScannedValidFile>;
}

export interface LocalWatcherHandle {
  readonly mechanism: DirectoryWatchMechanism;
  stop(): void;
}

export type LocalSyncPipelinePhase =
  | 'scanning'
  | 'presigning'
  | 'uploading'
  | 'confirming'
  | 'committing'
  | 'downloading'
  | 'writing-disk';

export interface LocalSyncProgressEvent {
  phase: LocalSyncPipelinePhase;
  completed: number;
  total: number;
  currentFile?: string;
  detail: string;
}

export interface LocalSyncPushResult {
  snapshotId: string;
  versionNumber: number;
  updatedPartCount: number;
  uploadedBlobCount: number;
  deduplicatedBlobCount: number;
}

export interface LocalSyncPullResult {
  writtenFiles: string[];
  skippedFiles: string[];
  totalBytesWritten: number;
}
