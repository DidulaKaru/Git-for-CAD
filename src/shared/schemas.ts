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
