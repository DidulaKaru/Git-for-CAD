import { z } from 'zod';

export const CAD_EXTENSIONS = ['.sldprt', '.sldasm', '.step', '.stp'] as const;
export const MESH_EXTENSIONS = ['.stl', '.3mf'] as const;
export const ALL_SUPPORTED_EXTENSIONS = [...CAD_EXTENSIONS, ...MESH_EXTENSIONS] as const;

export type CadExtension = (typeof CAD_EXTENSIONS)[number];
export type MeshExtension = (typeof MESH_EXTENSIONS)[number];
export type FileSlot = 'cad' | 'mesh';

export const PartStateSchema = z.enum(['SYNCED', 'CAD_AHEAD', 'MESH_ONLY', 'EMPTY']);
export type PartState = z.infer<typeof PartStateSchema>;

export const UserRoleSchema = z.enum(['admin', 'member']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const Sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'Must be a lowercase 64-character hex SHA-256 hash');

/**
 * Rule 4: SolidWorks temporary lock files start with `~$` and MUST always be ignored.
 */
export function isSolidWorksTempFile(filename: string): boolean {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  return base.startsWith('~$');
}

export function getFileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx).toLowerCase() : '';
}

export function isSolidWorksAssembly(filename: string): boolean {
  return getFileExtension(filename) === '.sldasm';
}

export function classifyFileSlot(filename: string): FileSlot | null {
  if (isSolidWorksTempFile(filename)) return null;
  const ext = getFileExtension(filename);
  if ((CAD_EXTENSIONS as readonly string[]).includes(ext)) return 'cad';
  if ((MESH_EXTENSIONS as readonly string[]).includes(ext)) return 'mesh';
  return null;
}

/**
 * Derives the canonical logical `part_slug` from a filename without mutating
 * the actual filename on disk (Rule 4: never append version numbers to filenames).
 * Example: "Chassis_Main.SLDPRT" -> "chassis_main"
 */
export function derivePartSlug(filename: string): string {
  const base = (filename.split(/[\\/]/).pop() ?? filename).trim();
  const idx = base.lastIndexOf('.');
  const stem = idx > 0 ? base.slice(0, idx) : base;
  return stem
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Two-Slot State Machine derivation (SYSTEM_STATE.md):
 * - If `requiresMesh === false`: ignores mesh slot and resolves to `SYNCED` when `cadHash` exists.
 * - `SYNCED`: `requiresMesh === true`, both `cadHash` & `meshHash` exist, and `meshVersion >= cadVersion`.
 * - `CAD_AHEAD`: `requiresMesh === true`, `cadHash` exists, and (`!meshHash` or `cadVersion > meshVersion`).
 * - `MESH_ONLY`: Only `meshHash` exists (`!cadHash`).
 * - `EMPTY`: Newly registered logical part before initial blob commit.
 */
export function derivePartState(input: {
  requiresMesh: boolean;
  cadHash: string | null;
  meshHash: string | null;
  cadVersion: number | null;
  meshVersion: number | null;
}): PartState {
  const { requiresMesh, cadHash, meshHash, cadVersion, meshVersion } = input;

  if (!requiresMesh) {
    if (cadHash) return 'SYNCED';
    if (meshHash) return 'MESH_ONLY';
    return 'EMPTY';
  }

  if (cadHash && meshHash) {
    const cVer = cadVersion ?? 0;
    const mVer = meshVersion ?? 0;
    return mVer >= cVer ? 'SYNCED' : 'CAD_AHEAD';
  }

  if (cadHash && !meshHash) {
    return 'CAD_AHEAD';
  }

  if (!cadHash && meshHash) {
    return 'MESH_ONLY';
  }

  return 'EMPTY';
}

/**
 * Determines whether a part qualifies for inclusion in a Print Pack `.zip`.
 * Non-printable CAD (`requiresMesh === false`, e.g., `.sldasm` or reference `.step`)
 * and `CAD_AHEAD` parts are strictly excluded.
 */
export function isPartPrintableInPack(input: {
  requiresMesh: boolean;
  cadHash: string | null;
  meshHash: string | null;
  cadVersion: number | null;
  meshVersion: number | null;
}): boolean {
  if (!input.requiresMesh || !input.meshHash) return false;
  const state = derivePartState(input);
  return state === 'SYNCED' || state === 'MESH_ONLY';
}

// --- Sprint 2: Manifest State Derivation Engine & Print Pack Contracts ---

export type PrintBlockReason = 'MISSING_MESH' | 'STALE_MESH';
export type PrintExclusionReason = 'NON_PRINTABLE_REFERENCE' | 'EMPTY_PART';

export interface ManifestPartEvaluationInput {
  id: string;
  partSlug: string;
  cadFilename: string | null;
  meshFilename: string | null;
  cadHash: string | null;
  meshHash: string | null;
  cadVersion: number | null;
  meshVersion: number | null;
  meshSizeBytes: number | null;
  requiresMesh: boolean;
}

export interface EvaluatedPartReadiness {
  partId: string;
  partSlug: string;
  cadFilename: string | null;
  meshFilename: string | null;
  resolvedMeshFilename: string | null;
  state: PartState;
  requiresMesh: boolean;
  isAssembly: boolean;
  printableInPack: boolean;
  cadHash: string | null;
  meshHash: string | null;
  cadVersion: number | null;
  meshVersion: number | null;
  meshSizeBytes: number | null;
  blockReason: PrintBlockReason | null;
  exclusionReason: PrintExclusionReason | null;
}

export interface ManifestReadinessSummary {
  isPrintReady: boolean;
  totalParts: number;
  printableCount: number;
  syncedCount: number;
  meshOnlyCount: number;
  cadAheadCount: number;
  excludedReferenceCount: number;
  emptyCount: number;
  totalPrintableBytes: number;
}

export interface ManifestReadinessReport extends ManifestReadinessSummary {
  printableParts: EvaluatedPartReadiness[];
  blockedParts: EvaluatedPartReadiness[];
  excludedReferenceParts: EvaluatedPartReadiness[];
  emptyParts: EvaluatedPartReadiness[];
}

/**
 * Evaluates a single logical part's two-slot synchronization state and Print Pack eligibility.
 * - Honours `requiresMesh === false` (.sldasm assemblies & reference .step CAD) by resolving
 *   to `SYNCED` when `cadHash` exists and excluding from Print Pack queues.
 * - Flags `CAD_AHEAD` parts with `MISSING_MESH` or `STALE_MESH` so they block print readiness.
 * - Preserves exact canonical filenames on disk (Rule 4: never appends version numbers).
 */
export function evaluatePartReadiness(
  part: ManifestPartEvaluationInput,
): EvaluatedPartReadiness {
  const state = derivePartState({
    requiresMesh: part.requiresMesh,
    cadHash: part.cadHash,
    meshHash: part.meshHash,
    cadVersion: part.cadVersion,
    meshVersion: part.meshVersion,
  });

  const printableInPack = isPartPrintableInPack({
    requiresMesh: part.requiresMesh,
    cadHash: part.cadHash,
    meshHash: part.meshHash,
    cadVersion: part.cadVersion,
    meshVersion: part.meshVersion,
  });

  const isAssembly = isSolidWorksAssembly(part.cadFilename ?? '');

  let blockReason: PrintBlockReason | null = null;
  let exclusionReason: PrintExclusionReason | null = null;

  if (!part.requiresMesh) {
    exclusionReason = 'NON_PRINTABLE_REFERENCE';
  } else if (state === 'CAD_AHEAD') {
    blockReason = part.meshHash ? 'STALE_MESH' : 'MISSING_MESH';
  } else if (state === 'EMPTY') {
    exclusionReason = 'EMPTY_PART';
  }

  const resolvedMeshFilename = printableInPack
    ? (part.meshFilename ?? `${part.partSlug}.stl`)
    : part.meshFilename;

  return {
    partId: part.id,
    partSlug: part.partSlug,
    cadFilename: part.cadFilename,
    meshFilename: part.meshFilename,
    resolvedMeshFilename,
    state,
    requiresMesh: part.requiresMesh,
    isAssembly,
    printableInPack,
    cadHash: part.cadHash,
    meshHash: part.meshHash,
    cadVersion: part.cadVersion,
    meshVersion: part.meshVersion,
    meshSizeBytes: part.meshSizeBytes,
    blockReason,
    exclusionReason,
  };
}

/**
 * Evaluates an entire project snapshot manifest to derive print readiness,
 * printable mesh queues, `CAD_AHEAD` drift blockers, and excluded reference CAD.
 */
export function evaluateManifestReadiness(
  parts: ManifestPartEvaluationInput[],
): ManifestReadinessReport {
  const printableParts: EvaluatedPartReadiness[] = [];
  const blockedParts: EvaluatedPartReadiness[] = [];
  const excludedReferenceParts: EvaluatedPartReadiness[] = [];
  const emptyParts: EvaluatedPartReadiness[] = [];

  let syncedCount = 0;
  let meshOnlyCount = 0;
  let cadAheadCount = 0;
  let totalPrintableBytes = 0;

  for (const raw of parts) {
    const evaluated = evaluatePartReadiness(raw);

    if (evaluated.state === 'SYNCED') syncedCount++;
    if (evaluated.state === 'MESH_ONLY') meshOnlyCount++;
    if (evaluated.state === 'CAD_AHEAD') cadAheadCount++;

    if (!evaluated.requiresMesh) {
      excludedReferenceParts.push(evaluated);
    } else if (evaluated.printableInPack) {
      printableParts.push(evaluated);
      totalPrintableBytes += evaluated.meshSizeBytes ?? 0;
    } else if (evaluated.state === 'CAD_AHEAD') {
      blockedParts.push(evaluated);
    } else {
      emptyParts.push(evaluated);
    }
  }

  const isPrintReady = printableParts.length > 0 && blockedParts.length === 0;

  return {
    isPrintReady,
    totalParts: parts.length,
    printableCount: printableParts.length,
    syncedCount,
    meshOnlyCount,
    cadAheadCount,
    excludedReferenceCount: excludedReferenceParts.length,
    emptyCount: emptyParts.length,
    totalPrintableBytes,
    printableParts,
    blockedParts,
    excludedReferenceParts,
    emptyParts,
  };
}

export const PrintPackQuerySchema = z.object({
  snapshotId: z.string().optional(),
  strict: z.enum(['true', 'false']).optional(),
});

export interface PrintPackFileEntry {
  partId: string;
  partSlug: string;
  filename: string;
  sha256: string;
  sizeBytes: number | null;
  state: 'SYNCED' | 'MESH_ONLY';
  meshVersion: number | null;
  downloadUrl: string;
}

export interface PrintPackBlockedItem {
  partId: string;
  partSlug: string;
  cadFilename: string | null;
  meshFilename: string | null;
  cadVersion: number | null;
  meshVersion: number | null;
  reason: PrintBlockReason;
}

export interface PrintPackExcludedItem {
  partId: string;
  partSlug: string;
  cadFilename: string | null;
  isAssembly: boolean;
  reason: PrintExclusionReason;
}

export interface PrintPackResponse {
  projectId: string;
  projectSlug: string;
  snapshotId: string;
  versionNumber: number;
  archiveFilename: string;
  isPrintReady: boolean;
  totalPrintableBytes: number;
  files: PrintPackFileEntry[];
  blockedParts: PrintPackBlockedItem[];
  excludedParts: PrintPackExcludedItem[];
}

// --- Sprint 3: Geometric Diff Engine & Part Revision History Contracts ---

export const MeshDiffQuerySchema = z.object({
  baseSnapshotId: z.string().trim().min(1, 'baseSnapshotId is required'),
  targetSnapshotId: z.string().trim().min(1, 'targetSnapshotId is required'),
});

export interface PartRevisionEntry {
  snapshotId: string;
  versionNumber: number;
  message: string;
  authorId: string;
  authorName: string;
  createdAt: string;
  cadHash: string | null;
  cadFilename: string | null;
  cadVersion: number | null;
  meshHash: string | null;
  meshFilename: string | null;
  meshVersion: number | null;
  meshSizeBytes: number | null;
  requiresMesh: boolean;
  state: PartState;
  hasMesh: boolean;
  meshUpdatedInSnapshot: boolean;
}

export interface PartRevisionsResponse {
  projectId: string;
  projectSlug: string;
  partId: string;
  partSlug: string;
  distinctMeshCount: number;
  recommendedDiffPair: {
    baseSnapshotId: string;
    targetSnapshotId: string;
  } | null;
  revisions: PartRevisionEntry[];
}

export interface MeshDiffSlotDescriptor {
  snapshotId: string;
  versionNumber: number;
  message: string;
  createdAt: string;
  sha256: string;
  filename: string;
  sizeBytes: number | null;
  meshVersion: number | null;
  downloadUrl: string;
}

export interface MeshDiffUrlsResponse {
  projectId: string;
  projectSlug: string;
  partId: string;
  partSlug: string;
  identicalHashes: boolean;
  baseline: MeshDiffSlotDescriptor;
  target: MeshDiffSlotDescriptor;
}

// --- Sprint 4: Zero-Install Local Sync & SolidWorks Noise Filtering Contracts ---

export type SyncNoiseReason =
  | 'SOLIDWORKS_TEMP_LOCK'
  | 'THUMBNAIL_OR_PREVIEW_NOISE'
  | 'BACKUP_OR_JOURNAL_NOISE';

export type SyncIgnoreReason = SyncNoiseReason | 'UNSUPPORTED_EXTENSION';

const THUMBNAIL_EXACT_NAMES = new Set([
  'thumbs.db',
  'ehthumbs.db',
  'ehthumbs_vista.db',
  'desktop.ini',
  '.ds_store',
]);

const THUMBNAIL_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.bmp',
  '.gif',
  '.webp',
  '.ico',
]);

const BACKUP_EXACT_NAMES = new Set(['swxjrnl.swj', 'swxjrnl.txt']);

const BACKUP_EXTENSIONS = new Set([
  '.bak',
  '.tmp',
  '.temp',
  '.swp',
  '.swo',
  '.err',
  '.log',
  '.lck',
]);

/**
 * Rule 4 & Task 4.2: Identifies SolidWorks temporary lock files (`~$*.sldprt`, `~$*.sldasm`),
 * OS/SolidWorks thumbnail caches (`Thumbs.db`, `.png`/`.bmp` preview sidecars), and CAD
 * recovery/journal noise so local folder watchers and sync pipelines actively ignore them.
 */
export function classifySyncNoiseFile(filename: string): SyncNoiseReason | null {
  const base = (filename.split(/[\\/]/).pop() ?? filename).trim();
  if (!base) return 'BACKUP_OR_JOURNAL_NOISE';

  if (isSolidWorksTempFile(base) || base.endsWith('~')) {
    return 'SOLIDWORKS_TEMP_LOCK';
  }

  const lower = base.toLowerCase();
  const ext = getFileExtension(lower);

  if (ext === '.swp' || ext === '.swo') {
    return 'SOLIDWORKS_TEMP_LOCK';
  }

  if (
    THUMBNAIL_EXACT_NAMES.has(lower) ||
    lower.startsWith('._') ||
    THUMBNAIL_EXTENSIONS.has(ext)
  ) {
    return 'THUMBNAIL_OR_PREVIEW_NOISE';
  }

  if (BACKUP_EXACT_NAMES.has(lower) || BACKUP_EXTENSIONS.has(ext)) {
    return 'BACKUP_OR_JOURNAL_NOISE';
  }

  return null;
}

export type ClassifiedLocalEntry =
  | {
      kind: 'ignored';
      filename: string;
      reason: SyncIgnoreReason;
    }
  | {
      kind: 'part-slot';
      filename: string;
      partSlug: string;
      slot: FileSlot;
      isAssembly: boolean;
      defaultRequiresMesh: boolean;
    };

/**
 * Classifies a local directory filename into either an actively ignored noise/unsupported entry
 * or a canonical `1:1` CAD/Mesh part slot (auto-marking `.sldasm` as `defaultRequiresMesh = false`).
 */
export function classifyLocalDirectoryEntry(filename: string): ClassifiedLocalEntry {
  const base = (filename.split(/[\\/]/).pop() ?? filename).trim();
  const noise = classifySyncNoiseFile(base);
  if (noise) {
    return { kind: 'ignored', filename: base, reason: noise };
  }

  const slot = classifyFileSlot(base);
  if (!slot) {
    return { kind: 'ignored', filename: base, reason: 'UNSUPPORTED_EXTENSION' };
  }

  const partSlug = derivePartSlug(base);
  if (!partSlug) {
    return { kind: 'ignored', filename: base, reason: 'UNSUPPORTED_EXTENSION' };
  }

  const isAssembly = slot === 'cad' && isSolidWorksAssembly(base);
  return {
    kind: 'part-slot',
    filename: base,
    partSlug,
    slot,
    isAssembly,
    defaultRequiresMesh: !isAssembly,
  };
}

export const SyncManifestQuerySchema = z.object({
  snapshotId: z.string().optional(),
});

export const SyncPresignPullRequestSchema = z.object({
  snapshotId: z.string().optional(),
  items: z
    .array(
      z.object({
        partId: z.string().min(1),
        slot: z.enum(['cad', 'mesh']),
      }),
    )
    .max(400)
    .optional(),
});

export const SyncDeltaPlanRequestSchema = z.object({
  localFiles: z
    .array(
      z.object({
        filename: z.string().trim().min(1).max(255),
        sha256: Sha256Schema,
        sizeBytes: z.number().int().nonnegative().max(2 * 1024 * 1024 * 1024),
      }),
    )
    .max(500),
});

export type SyncPresignPullRequest = z.infer<typeof SyncPresignPullRequestSchema>;
export type SyncDeltaPlanRequest = z.infer<typeof SyncDeltaPlanRequestSchema>;

export interface SyncRemoteSlotEntry {
  partId: string;
  partSlug: string;
  slot: FileSlot;
  filename: string;
  sha256: string;
  sizeBytes: number | null;
  slotVersion: number | null;
  requiresMesh: boolean;
  isAssembly: boolean;
  lockedById: string | null;
  lockedByName: string | null;
}

export interface SyncManifestResponse {
  projectId: string;
  projectSlug: string;
  snapshotId: string | null;
  versionNumber: number;
  entries: SyncRemoteSlotEntry[];
}

export interface SyncPresignedPullFile {
  partId: string;
  partSlug: string;
  slot: FileSlot;
  filename: string;
  sha256: string;
  sizeBytes: number | null;
  slotVersion: number | null;
  downloadUrl: string;
}

export interface SyncPresignPullResponse {
  projectId: string;
  projectSlug: string;
  snapshotId: string;
  versionNumber: number;
  files: SyncPresignedPullFile[];
}

export interface SyncPushSlotDelta {
  filename: string;
  sha256: string;
  sizeBytes: number;
  changed: boolean;
}

export interface SyncPushCandidatePart {
  partSlug: string;
  existingPartId: string | null;
  isNewPart: boolean;
  requiresMesh: boolean;
  isAssembly: boolean;
  cad: SyncPushSlotDelta | null;
  mesh: SyncPushSlotDelta | null;
  lockedByOther: {
    lockedById: string;
    lockedByName: string;
  } | null;
}

export interface SyncPullCandidateSlot {
  partId: string;
  partSlug: string;
  slot: FileSlot;
  filename: string;
  remoteSha256: string;
  localSha256: string | null;
  sizeBytes: number | null;
  slotVersion: number | null;
  reason: 'MISSING_LOCALLY' | 'REMOTE_DIFFERS';
}

export interface SyncCardinalityConflict {
  partSlug: string;
  slot: FileSlot;
  filenames: string[];
}

export interface SyncIgnoredFileEntry {
  filename: string;
  reason: SyncIgnoreReason;
}

export interface SyncDeltaPlanResponse {
  projectId: string;
  projectSlug: string;
  headSnapshotId: string | null;
  headVersionNumber: number;
  toPush: SyncPushCandidatePart[];
  toPull: SyncPullCandidateSlot[];
  inSyncCount: number;
  ignoredFiles: SyncIgnoredFileEntry[];
  cardinalityConflicts: SyncCardinalityConflict[];
  hasLockConflicts: boolean;
}

// --- RPC Payload Schemas ---

export const CreateProjectSchema = z.object({
  name: z.string().trim().min(2, 'Project name must be at least 2 characters').max(80),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase kebab-case')
    .min(2)
    .max(60)
    .optional(),
  description: z.string().trim().max(500).optional(),
});

export const CreatePartSchema = z.object({
  partSlug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._-]+$/, 'Part slug can only contain lowercase letters, numbers, ., _, and -')
    .min(1)
    .max(120),
  cadFilename: z.string().trim().min(1).max(160).nullable().optional(),
  meshFilename: z.string().trim().min(1).max(160).nullable().optional(),
  requiresMesh: z.boolean().optional(),
});

export const ToggleRequiresMeshSchema = z.object({
  requiresMesh: z.boolean(),
});

export const LockAcquireSchema = z.object({
  partIds: z.array(z.string().min(1)).min(1).max(100),
  note: z.string().trim().max(200).optional(),
});

export const LockReleaseSchema = z.object({
  partId: z.string().min(1),
});

export const ForceUnlockSchema = z.object({
  partId: z.string().min(1),
  expectedLockVersion: z.number().int().positive().optional(),
});

export const PresignUploadRequestSchema = z.object({
  files: z
    .array(
      z.object({
        sha256: Sha256Schema,
        filename: z.string().trim().min(1).max(255),
        sizeBytes: z.number().int().nonnegative().max(2 * 1024 * 1024 * 1024), // up to 2GB
        contentType: z.string().trim().min(1).max(120).default('application/octet-stream'),
      }),
    )
    .min(1)
    .max(100),
});

export const ConfirmBlobsRequestSchema = z.object({
  hashes: z.array(Sha256Schema).min(1).max(100),
});

export const CommitPartChangeSchema = z.object({
  partSlug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._-]+$/)
    .min(1)
    .max(120),
  cadHash: Sha256Schema.nullable().optional(),
  cadFilename: z.string().trim().min(1).max(255).nullable().optional(),
  meshHash: Sha256Schema.nullable().optional(),
  meshFilename: z.string().trim().min(1).max(255).nullable().optional(),
  requiresMesh: z.boolean().optional(),
});

export const CreateSnapshotCommitSchema = z.object({
  message: z.string().trim().min(1, 'Commit message is required').max(500),
  changes: z.array(CommitPartChangeSchema).min(1, 'At least one part change is required').max(200),
});

export type CreateProjectInput = z.infer<typeof CreateProjectSchema>;
export type CreatePartInput = z.infer<typeof CreatePartSchema>;
export type ToggleRequiresMeshInput = z.infer<typeof ToggleRequiresMeshSchema>;
export type LockAcquireInput = z.infer<typeof LockAcquireSchema>;
export type ForceUnlockInput = z.infer<typeof ForceUnlockSchema>;
export type PresignUploadRequest = z.infer<typeof PresignUploadRequestSchema>;
export type CommitPartChange = z.infer<typeof CommitPartChangeSchema>;
export type CreateSnapshotCommitInput = z.infer<typeof CreateSnapshotCommitSchema>;
