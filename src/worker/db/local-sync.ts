import {
  classifyLocalDirectoryEntry,
  isSolidWorksAssembly,
  type SyncCardinalityConflict,
  type SyncDeltaPlanRequest,
  type SyncDeltaPlanResponse,
  type SyncIgnoredFileEntry,
  type SyncManifestResponse,
  type SyncPresignedPullFile,
  type SyncPresignPullRequest,
  type SyncPresignPullResponse,
  type SyncPullCandidateSlot,
  type SyncPushCandidatePart,
  type SyncRemoteSlotEntry,
} from '@shared/schemas';
import { isR2Configured, presignBlobGetUrl, R2NotConfiguredError } from '../r2';
import type { Env } from '../types';

export interface LocalSyncErrorPayload {
  error: string;
}

export class LocalSyncError extends Error {
  public readonly status: 400 | 404 | 422;
  public readonly payload: LocalSyncErrorPayload;

  constructor(status: 400 | 404 | 422, payload: LocalSyncErrorPayload) {
    super(payload.error);
    this.name = 'LocalSyncError';
    this.status = status;
    this.payload = payload;
  }
}

interface SyncProjectRef {
  id: string;
  slug: string;
  latest_snapshot_id: string | null;
  latest_version_number: number;
}

interface SnapshotLookupRow {
  id: string;
  version_number: number;
}

interface SyncManifestPartRow {
  id: string;
  part_slug: string;
  cad_filename: string | null;
  mesh_filename: string | null;
  cad_hash: string | null;
  cad_version: number | null;
  cad_size_bytes: number | null;
  mesh_hash: string | null;
  mesh_version: number | null;
  mesh_size_bytes: number | null;
  requires_mesh: number;
  locked_by_id: string | null;
  locked_by_name: string | null;
}

interface ExistingProjectPartRow {
  id: string;
  part_slug: string;
  cad_filename: string | null;
  mesh_filename: string | null;
  requires_mesh: number;
  locked_by_id: string | null;
  locked_by_name: string | null;
}

interface HeadManifestPartRow {
  part_id: string;
  part_slug: string;
  raw_cad_filename: string | null;
  cad_filename: string;
  mesh_filename: string;
  cad_hash: string | null;
  cad_version: number | null;
  cad_size_bytes: number | null;
  mesh_hash: string | null;
  mesh_version: number | null;
  mesh_size_bytes: number | null;
  requires_mesh: number;
}

interface LocalClassifiedSlotFile {
  filename: string;
  sha256: string;
  sizeBytes: number;
  isAssembly: boolean;
}

/**
 * Resolves all committed remote CAD and Mesh blob slots for a project snapshot,
 * preserving exact canonical disk filenames without appending version suffixes (Rule 4).
 */
export async function getProjectSyncManifest(params: {
  d1: D1Database;
  project: SyncProjectRef;
  requestedSnapshotId?: string | null;
}): Promise<SyncManifestResponse> {
  const { d1, project, requestedSnapshotId } = params;
  const trimmedRequestedId = requestedSnapshotId?.trim() || null;

  if (!trimmedRequestedId && !project.latest_snapshot_id) {
    return {
      projectId: project.id,
      projectSlug: project.slug,
      snapshotId: null,
      versionNumber: 0,
      entries: [],
    };
  }

  const targetSnapshotId = trimmedRequestedId ?? project.latest_snapshot_id;
  if (!targetSnapshotId) {
    throw new LocalSyncError(404, {
      error: 'Snapshot not found in this project.',
    });
  }

  const snapshot = await d1
    .prepare(
      `SELECT id, version_number
       FROM snapshots
       WHERE id = ?1 AND project_id = ?2
       LIMIT 1`,
    )
    .bind(targetSnapshotId, project.id)
    .first<SnapshotLookupRow>();

  if (!snapshot) {
    throw new LocalSyncError(404, {
      error: 'Snapshot not found in this project.',
    });
  }

  const rows = (
    await d1
      .prepare(
        `SELECT p.id,
                p.part_slug,
                COALESCE(sm.cad_filename, p.cad_filename, p.part_slug || '.sldprt') AS cad_filename,
                COALESCE(sm.mesh_filename, p.mesh_filename, p.part_slug || '.stl') AS mesh_filename,
                sm.cad_hash,
                sm.cad_version,
                cb.size_bytes AS cad_size_bytes,
                sm.mesh_hash,
                sm.mesh_version,
                mb.size_bytes AS mesh_size_bytes,
                sm.requires_mesh,
                l.locked_by_id,
                lu.name AS locked_by_name
         FROM snapshot_manifests sm
         INNER JOIN parts p ON p.id = sm.part_id
         LEFT JOIN locks l ON l.part_id = p.id
         LEFT JOIN users lu ON lu.id = l.locked_by_id
         LEFT JOIN blobs cb ON cb.sha256 = sm.cad_hash
         LEFT JOIN blobs mb ON mb.sha256 = sm.mesh_hash
         WHERE sm.snapshot_id = ?1
         ORDER BY p.part_slug ASC`,
      )
      .bind(snapshot.id)
      .all<SyncManifestPartRow>()
  ).results;

  const entries: SyncRemoteSlotEntry[] = [];

  for (const row of rows) {
    const requiresMesh = Boolean(row.requires_mesh);
    const cadFilename = row.cad_filename || `${row.part_slug}.sldprt`;
    const meshFilename = row.mesh_filename || `${row.part_slug}.stl`;
    const isAssembly = isSolidWorksAssembly(cadFilename);
    const lockedById = row.locked_by_id ?? null;
    const lockedByName = lockedById ? (row.locked_by_name ?? 'Unknown') : null;

    if (row.cad_hash) {
      entries.push({
        partId: row.id,
        partSlug: row.part_slug,
        slot: 'cad',
        filename: cadFilename,
        sha256: row.cad_hash,
        sizeBytes: row.cad_size_bytes ?? null,
        slotVersion: row.cad_version ?? null,
        requiresMesh,
        isAssembly,
        lockedById,
        lockedByName,
      });
    }

    if (row.mesh_hash) {
      entries.push({
        partId: row.id,
        partSlug: row.part_slug,
        slot: 'mesh',
        filename: meshFilename,
        sha256: row.mesh_hash,
        sizeBytes: row.mesh_size_bytes ?? null,
        slotVersion: row.mesh_version ?? null,
        requiresMesh,
        isAssembly,
        lockedById,
        lockedByName,
      });
    }
  }

  return {
    projectId: project.id,
    projectSlug: project.slug,
    snapshotId: snapshot.id,
    versionNumber: snapshot.version_number,
    entries,
  };
}

/**
 * Compares a browser-scanned local CAD directory against the project's `HEAD` snapshot
 * to produce a safe, non-destructive synchronization delta plan:
 * - Filters SolidWorks `~$*` temp locks, thumbnails, backup sidecars, and unsupported extensions.
 * - Enforces strict `1 CAD = 1 Mesh` cardinality per `part_slug` (quarantining conflicting slugs).
 * - Flags modified or newly added local SHA-256 hashes in `toPush` with lock-conflict awareness
 *   and `.sldasm` `requiresMesh = false` auto-detection.
 * - Lists committed `HEAD` blobs missing from disk in `toPull` (`MISSING_LOCALLY`) without
 *   overwriting unsaved/uncommitted local edits.
 */
export async function computeProjectSyncDeltaPlan(params: {
  d1: D1Database;
  project: SyncProjectRef;
  currentUserId: string;
  input: SyncDeltaPlanRequest;
}): Promise<SyncDeltaPlanResponse> {
  const { d1, project, currentUserId, input } = params;

  const [existingPartsRes, headManifestRes] = await Promise.all([
    d1
      .prepare(
        `SELECT p.id,
                p.part_slug,
                p.cad_filename,
                p.mesh_filename,
                p.requires_mesh,
                l.locked_by_id,
                lu.name AS locked_by_name
         FROM parts p
         LEFT JOIN locks l ON l.part_id = p.id
         LEFT JOIN users lu ON lu.id = l.locked_by_id
         WHERE p.project_id = ?1
         ORDER BY p.part_slug ASC`,
      )
      .bind(project.id)
      .all<ExistingProjectPartRow>(),
    project.latest_snapshot_id
      ? d1
          .prepare(
            `SELECT sm.part_id,
                    p.part_slug,
                    COALESCE(sm.cad_filename, p.cad_filename) AS raw_cad_filename,
                    COALESCE(sm.cad_filename, p.cad_filename, p.part_slug || '.sldprt') AS cad_filename,
                    COALESCE(sm.mesh_filename, p.mesh_filename, p.part_slug || '.stl') AS mesh_filename,
                    sm.cad_hash,
                    sm.cad_version,
                    cb.size_bytes AS cad_size_bytes,
                    sm.mesh_hash,
                    sm.mesh_version,
                    mb.size_bytes AS mesh_size_bytes,
                    sm.requires_mesh
             FROM snapshot_manifests sm
             INNER JOIN parts p ON p.id = sm.part_id
             LEFT JOIN blobs cb ON cb.sha256 = sm.cad_hash
             LEFT JOIN blobs mb ON mb.sha256 = sm.mesh_hash
             WHERE sm.snapshot_id = ?1
             ORDER BY p.part_slug ASC`,
          )
          .bind(project.latest_snapshot_id)
          .all<HeadManifestPartRow>()
      : Promise.resolve({ results: [] as HeadManifestPartRow[] }),
  ]);

  const existingPartBySlug = new Map<string, ExistingProjectPartRow>();
  for (const part of existingPartsRes.results) {
    existingPartBySlug.set(part.part_slug, part);
  }

  const headManifestBySlug = new Map<string, HeadManifestPartRow>();
  for (const row of headManifestRes.results) {
    headManifestBySlug.set(row.part_slug, row);
  }

  const ignoredFiles: SyncIgnoredFileEntry[] = [];
  const groupedLocal = new Map<
    string,
    { cadFiles: LocalClassifiedSlotFile[]; meshFiles: LocalClassifiedSlotFile[] }
  >();

  for (const file of input.localFiles) {
    const classified = classifyLocalDirectoryEntry(file.filename);
    if (classified.kind === 'ignored') {
      ignoredFiles.push({
        filename: classified.filename,
        reason: classified.reason,
      });
      continue;
    }

    let group = groupedLocal.get(classified.partSlug);
    if (!group) {
      group = { cadFiles: [], meshFiles: [] };
      groupedLocal.set(classified.partSlug, group);
    }

    const slotEntry: LocalClassifiedSlotFile = {
      filename: classified.filename,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      isAssembly: classified.isAssembly,
    };

    if (classified.slot === 'cad') {
      group.cadFiles.push(slotEntry);
    } else {
      group.meshFiles.push(slotEntry);
    }
  }

  const sortedLocalSlugs = Array.from(groupedLocal.keys()).sort((a, b) => a.localeCompare(b));
  const cardinalityConflicts: SyncCardinalityConflict[] = [];
  const conflictingSlugs = new Set<string>();

  for (const partSlug of sortedLocalSlugs) {
    const group = groupedLocal.get(partSlug)!;
    if (group.cadFiles.length > 1) {
      cardinalityConflicts.push({
        partSlug,
        slot: 'cad',
        filenames: group.cadFiles.map((f) => f.filename),
      });
      conflictingSlugs.add(partSlug);
    }
    if (group.meshFiles.length > 1) {
      cardinalityConflicts.push({
        partSlug,
        slot: 'mesh',
        filenames: group.meshFiles.map((f) => f.filename),
      });
      conflictingSlugs.add(partSlug);
    }
  }

  const toPush: SyncPushCandidatePart[] = [];
  let inSyncCount = 0;

  for (const partSlug of sortedLocalSlugs) {
    const group = groupedLocal.get(partSlug)!;
    const headRow = headManifestBySlug.get(partSlug);

    if (conflictingSlugs.has(partSlug)) {
      // Quarantine conflicting partSlug from pushing until strict 1:1 cardinality is restored
      if (group.cadFiles.length === 1 && group.cadFiles[0].sha256 === (headRow?.cad_hash ?? null)) {
        inSyncCount++;
      }
      if (
        group.meshFiles.length === 1 &&
        group.meshFiles[0].sha256 === (headRow?.mesh_hash ?? null)
      ) {
        inSyncCount++;
      }
      continue;
    }

    const localCad = group.cadFiles[0] ?? null;
    const localMesh = group.meshFiles[0] ?? null;
    const existingPart = existingPartBySlug.get(partSlug);

    const remoteCadHash = headRow?.cad_hash ?? null;
    const remoteMeshHash = headRow?.mesh_hash ?? null;

    const cadChanged = localCad !== null && localCad.sha256 !== remoteCadHash;
    const meshChanged = localMesh !== null && localMesh.sha256 !== remoteMeshHash;

    if (localCad !== null && !cadChanged) {
      inSyncCount++;
    }
    if (localMesh !== null && !meshChanged) {
      inSyncCount++;
    }

    if (!cadChanged && !meshChanged) {
      continue;
    }

    const existingCadFilename = headRow?.raw_cad_filename ?? existingPart?.cad_filename ?? null;
    const isAssembly =
      Boolean(localCad?.isAssembly) ||
      Boolean(existingCadFilename && isSolidWorksAssembly(existingCadFilename));

    const requiresMesh = isAssembly
      ? false
      : existingPart
        ? Boolean(existingPart.requires_mesh)
        : headRow
          ? Boolean(headRow.requires_mesh)
          : true;

    const lockedByOther =
      existingPart &&
      existingPart.locked_by_id !== null &&
      existingPart.locked_by_id !== currentUserId
        ? {
            lockedById: existingPart.locked_by_id,
            lockedByName: existingPart.locked_by_name ?? 'Unknown',
          }
        : null;

    toPush.push({
      partSlug,
      existingPartId: existingPart?.id ?? null,
      isNewPart: !existingPart,
      requiresMesh,
      isAssembly,
      cad: localCad
        ? {
            filename: localCad.filename,
            sha256: localCad.sha256,
            sizeBytes: localCad.sizeBytes,
            changed: cadChanged,
          }
        : null,
      mesh: localMesh
        ? {
            filename: localMesh.filename,
            sha256: localMesh.sha256,
            sizeBytes: localMesh.sizeBytes,
            changed: meshChanged,
          }
        : null,
      lockedByOther,
    });
  }

  const toPull: SyncPullCandidateSlot[] = [];

  for (const headRow of headManifestRes.results) {
    const localGroup = groupedLocal.get(headRow.part_slug);

    if (headRow.cad_hash && (!localGroup || localGroup.cadFiles.length === 0)) {
      toPull.push({
        partId: headRow.part_id,
        partSlug: headRow.part_slug,
        slot: 'cad',
        filename: headRow.cad_filename || `${headRow.part_slug}.sldprt`,
        remoteSha256: headRow.cad_hash,
        localSha256: null,
        sizeBytes: headRow.cad_size_bytes ?? null,
        slotVersion: headRow.cad_version ?? null,
        reason: 'MISSING_LOCALLY',
      });
    }

    if (headRow.mesh_hash && (!localGroup || localGroup.meshFiles.length === 0)) {
      toPull.push({
        partId: headRow.part_id,
        partSlug: headRow.part_slug,
        slot: 'mesh',
        filename: headRow.mesh_filename || `${headRow.part_slug}.stl`,
        remoteSha256: headRow.mesh_hash,
        localSha256: null,
        sizeBytes: headRow.mesh_size_bytes ?? null,
        slotVersion: headRow.mesh_version ?? null,
        reason: 'MISSING_LOCALLY',
      });
    }
  }

  const hasLockConflicts = toPush.some((candidate) => candidate.lockedByOther !== null);

  return {
    projectId: project.id,
    projectSlug: project.slug,
    headSnapshotId: project.latest_snapshot_id,
    headVersionNumber: project.latest_snapshot_id ? project.latest_version_number : 0,
    toPush,
    toPull,
    inSyncCount,
    ignoredFiles,
    cardinalityConflicts,
    hasLockConflicts,
  };
}

/**
 * Generates direct-from-R2 presigned S3v4 `GET` URLs for pulling committed CAD/Mesh slots
 * directly into the user's local project directory with exact canonical filenames (Rules 2 & 4).
 */
export async function presignProjectSyncPull(params: {
  d1: D1Database;
  env: Env;
  project: SyncProjectRef;
  input: SyncPresignPullRequest;
}): Promise<SyncPresignPullResponse> {
  const { d1, env, project, input } = params;

  const targetSnapshotId = input.snapshotId?.trim() || project.latest_snapshot_id;
  if (!targetSnapshotId) {
    throw new LocalSyncError(404, {
      error: 'No snapshot exists for this project yet.',
    });
  }

  const manifest = await getProjectSyncManifest({
    d1,
    project,
    requestedSnapshotId: targetSnapshotId,
  });

  let selectedEntries: SyncRemoteSlotEntry[];

  if (input.items && input.items.length > 0) {
    const entryByKey = new Map<string, SyncRemoteSlotEntry>();
    for (const entry of manifest.entries) {
      entryByKey.set(`${entry.partId}:${entry.slot}`, entry);
    }

    const seenKeys = new Set<string>();
    selectedEntries = [];

    for (const item of input.items) {
      const key = `${item.partId}:${item.slot}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const matched = entryByKey.get(key);
      if (!matched) {
        throw new LocalSyncError(404, {
          error: `Requested ${item.slot.toUpperCase()} slot for part "${item.partId}" was not found in snapshot v${manifest.versionNumber}.`,
        });
      }
      selectedEntries.push(matched);
    }
  } else {
    selectedEntries = manifest.entries;
  }

  if (selectedEntries.length > 0 && !isR2Configured(env)) {
    throw new R2NotConfiguredError();
  }

  const files: SyncPresignedPullFile[] = await Promise.all(
    selectedEntries.map(async (entry) => {
      const { downloadUrl } = await presignBlobGetUrl(env, {
        sha256: entry.sha256,
        downloadFilename: entry.filename,
      });

      return {
        partId: entry.partId,
        partSlug: entry.partSlug,
        slot: entry.slot,
        filename: entry.filename,
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
        slotVersion: entry.slotVersion,
        downloadUrl,
      };
    }),
  );

  return {
    projectId: project.id,
    projectSlug: project.slug,
    snapshotId: manifest.snapshotId ?? targetSnapshotId,
    versionNumber: manifest.versionNumber,
    files,
  };
}
