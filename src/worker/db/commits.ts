import {
  isSolidWorksAssembly,
  isSolidWorksTempFile,
  type CreateSnapshotCommitInput,
} from '@shared/schemas';
import { LockConflictError } from './locks';

export class CommitValidationError extends Error {
  public readonly status: 400 | 404 | 409;
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'CommitValidationError';
    this.status = status;
  }
}

interface ExistingPartRow {
  id: string;
  part_slug: string;
  cad_filename: string | null;
  mesh_filename: string | null;
  requires_mesh: number;
  locked_by_id: string | null;
  locked_by_name: string | null;
}

interface PreviousManifestRow {
  part_id: string;
  cad_hash: string | null;
  cad_filename: string | null;
  cad_version: number | null;
  mesh_hash: string | null;
  mesh_filename: string | null;
  mesh_version: number | null;
  requires_mesh: number;
}

export interface SnapshotCommitResult {
  snapshotId: string;
  versionNumber: number;
  updatedPartCount: number;
  totalManifestParts: number;
}

/**
 * Atomic Multi-Part Snapshot Commit Engine (`db.batch`).
 *
 * Executes all mutations for a new immutable project revision (`vN`) inside a single
 * D1 `db.batch([...])` SQLite transaction:
 * 1. Verifies all referenced blob SHA-256 hashes exist in `blobs` (`status = 'uploaded'`).
 * 2. Rejects any SolidWorks temp files (`~$*`) and auto-sets `requiresMesh = false` on `.sldasm`.
 * 3. Verifies no modified existing part is checked out by a different user—both upfront AND
 *    atomically inside the SQLite batch transaction (aborting & rolling back if a lock race
 *    or concurrent snapshot commit occurred mid-flight).
 * 4. Creates any newly added logical `parts` + `locks` rows, updates existing `parts` metadata,
 *    inserts `snapshots` (`vN`), writes full `snapshot_manifests` (carrying forward untouched
 *    parts from `vN-1`), advances `projects.latest_snapshot_id`, and releases the author's
 *    check-out locks on all committed parts.
 */
export async function commitProjectSnapshot(
  d1: D1Database,
  params: {
    projectId: string;
    authorId: string;
    input: CreateSnapshotCommitInput;
  },
): Promise<SnapshotCommitResult> {
  const { projectId, authorId, input } = params;

  // 1. Validate project exists and read current head snapshot
  const project = await d1
    .prepare(
      `SELECT id, latest_snapshot_id, latest_version_number
       FROM projects
       WHERE id = ?1`,
    )
    .bind(projectId)
    .first<{
      id: string;
      latest_snapshot_id: string | null;
      latest_version_number: number;
    }>();

  if (!project) {
    throw new CommitValidationError('Project not found.', 404);
  }

  // 2. Deduplicate/check part slugs in payload and block SolidWorks `~$` temp files
  const seenSlugs = new Set<string>();
  const referencedHashes = new Set<string>();

  for (const change of input.changes) {
    if (seenSlugs.has(change.partSlug)) {
      throw new CommitValidationError(
        `Duplicate partSlug "${change.partSlug}" in commit payload. Strict 1 CAD = 1 Mesh per part.`,
      );
    }
    seenSlugs.add(change.partSlug);

    if (change.cadFilename && isSolidWorksTempFile(change.cadFilename)) {
      throw new CommitValidationError(
        `SolidWorks temporary lock file "${change.cadFilename}" cannot be committed.`,
      );
    }
    if (change.meshFilename && isSolidWorksTempFile(change.meshFilename)) {
      throw new CommitValidationError(
        `Temporary file "${change.meshFilename}" cannot be committed.`,
      );
    }

    if (change.cadHash) referencedHashes.add(change.cadHash);
    if (change.meshHash) referencedHashes.add(change.meshHash);
  }

  // 3. Verify every referenced SHA-256 blob is confirmed in the `blobs` ledger
  if (referencedHashes.size > 0) {
    const hashList = Array.from(referencedHashes);
    const placeholders = hashList.map((_, idx) => `?${idx + 1}`).join(', ');
    const foundBlobs = await d1
      .prepare(
        `SELECT sha256 FROM blobs WHERE sha256 IN (${placeholders}) AND status = 'uploaded'`,
      )
      .bind(...hashList)
      .all<{ sha256: string }>();

    const foundSet = new Set(foundBlobs.results.map((b) => b.sha256));
    const missing = hashList.filter((h) => !foundSet.has(h));
    if (missing.length > 0) {
      throw new CommitValidationError(
        `Blob upload not confirmed in R2 ledger for SHA-256: ${missing[0].slice(0, 12)}...`,
      );
    }
  }

  // 4. Load existing project parts + lock owners and previous snapshot manifest
  const [existingPartsRes, prevManifestRes] = await Promise.all([
    d1
      .prepare(
        `SELECT p.id, p.part_slug, p.cad_filename, p.mesh_filename, p.requires_mesh,
                l.locked_by_id, u.name AS locked_by_name
         FROM parts p
         LEFT JOIN locks l ON l.part_id = p.id
         LEFT JOIN users u ON u.id = l.locked_by_id
         WHERE p.project_id = ?1`,
      )
      .bind(projectId)
      .all<ExistingPartRow>(),
    project.latest_snapshot_id
      ? d1
          .prepare(
            `SELECT part_id, cad_hash, cad_filename, cad_version,
                    mesh_hash, mesh_filename, mesh_version, requires_mesh
             FROM snapshot_manifests
             WHERE snapshot_id = ?1`,
          )
          .bind(project.latest_snapshot_id)
          .all<PreviousManifestRow>()
      : Promise.resolve({ results: [] as PreviousManifestRow[] }),
  ]);

  const partBySlug = new Map<string, ExistingPartRow>();
  for (const row of existingPartsRes.results) {
    partBySlug.set(row.part_slug, row);
  }

  const prevByPartId = new Map<string, PreviousManifestRow>();
  for (const row of prevManifestRes.results) {
    prevByPartId.set(row.part_id, row);
  }

  // 5. Check lock ownership on all existing parts touched by this commit
  const modifiedExistingPartIds: string[] = [];
  for (const change of input.changes) {
    const existing = partBySlug.get(change.partSlug);
    if (existing) {
      if (existing.locked_by_id && existing.locked_by_id !== authorId) {
        throw new LockConflictError(
          `Cannot commit "${existing.part_slug}": currently checked out by ${existing.locked_by_name ?? 'another user'}.`,
        );
      }
      modifiedExistingPartIds.push(existing.id);
    }
  }

  const nextVersion = project.latest_version_number + 1;
  const snapshotId = crypto.randomUUID();
  const now = Date.now();

  const batchStatements: D1PreparedStatement[] = [];

  // 6a. Insert new immutable `snapshots` row with an in-transaction SQLite CAS guard:
  //     - `projects.latest_version_number` must still equal `project.latest_version_number`
  //     - None of `modifiedExistingPartIds` may have been locked by another user mid-flight.
  //     If either guard fails, `version_number` evaluates to `NULL`, triggering SQLite's
  //     `NOT NULL` constraint and rolling back the entire `db.batch()` transaction cleanly!
  if (modifiedExistingPartIds.length > 0) {
    const lockPlaceholders = modifiedExistingPartIds.map((_, i) => `?${i + 9}`).join(', ');
    batchStatements.push(
      d1
        .prepare(
          `INSERT INTO snapshots (id, project_id, version_number, parent_snapshot_id, message, author_id, created_at)
           SELECT ?1, ?2,
                  CASE
                    WHEN (SELECT latest_version_number FROM projects WHERE id = ?2) = ?3
                     AND (
                       SELECT COUNT(*) FROM locks
                       WHERE project_id = ?2
                         AND part_id IN (${lockPlaceholders})
                         AND locked_by_id IS NOT NULL
                         AND locked_by_id != ?7
                     ) = 0
                    THEN ?4
                    ELSE NULL
                  END,
                  ?5, ?6, ?7, ?8`,
        )
        .bind(
          snapshotId,
          projectId,
          project.latest_version_number,
          nextVersion,
          project.latest_snapshot_id,
          input.message,
          authorId,
          now,
          ...modifiedExistingPartIds,
        ),
    );
  } else {
    batchStatements.push(
      d1
        .prepare(
          `INSERT INTO snapshots (id, project_id, version_number, parent_snapshot_id, message, author_id, created_at)
           SELECT ?1, ?2,
                  CASE
                    WHEN (SELECT latest_version_number FROM projects WHERE id = ?2) = ?3
                    THEN ?4
                    ELSE NULL
                  END,
                  ?5, ?6, ?7, ?8`,
        )
        .bind(
          snapshotId,
          projectId,
          project.latest_version_number,
          nextVersion,
          project.latest_snapshot_id,
          input.message,
          authorId,
          now,
        ),
    );
  }

  // 6b. Build updated manifest entries + create/update `parts` & `locks`
  const touchedPartIds = new Set<string>();
  let totalManifestParts = 0;

  for (const change of input.changes) {
    const existing = partBySlug.get(change.partSlug);
    const partId = existing?.id ?? crypto.randomUUID();
    const prev = existing ? prevByPartId.get(existing.id) : undefined;
    touchedPartIds.add(partId);

    const resolvedCadHash =
      change.cadHash !== undefined ? change.cadHash : (prev?.cad_hash ?? null);
    const resolvedCadFilename =
      change.cadFilename !== undefined
        ? change.cadFilename
        : (existing?.cad_filename ?? prev?.cad_filename ?? null);

    const resolvedMeshHash =
      change.meshHash !== undefined ? change.meshHash : (prev?.mesh_hash ?? null);
    const resolvedMeshFilename =
      change.meshFilename !== undefined
        ? change.meshFilename
        : (existing?.mesh_filename ?? prev?.mesh_filename ?? null);

    if (!resolvedCadHash && !resolvedMeshHash) {
      throw new CommitValidationError(
        `Part "${change.partSlug}" must include at least a CAD file or a Mesh file.`,
      );
    }

    // Auto-set `requiresMesh = false` if the CAD file is a SolidWorks `.sldasm`
    const autoSldasm = resolvedCadFilename ? isSolidWorksAssembly(resolvedCadFilename) : false;
    const resolvedRequiresMesh = autoSldasm
      ? false
      : change.requiresMesh !== undefined
        ? change.requiresMesh
        : existing
          ? Boolean(existing.requires_mesh)
          : true;

    // Bump slot version numbers ONLY when that slot's SHA-256 actually changed in this commit
    const cadChanged =
      resolvedCadHash !== null && resolvedCadHash !== (prev?.cad_hash ?? null);
    const meshChanged =
      resolvedMeshHash !== null && resolvedMeshHash !== (prev?.mesh_hash ?? null);

    const resolvedCadVersion = resolvedCadHash
      ? cadChanged
        ? nextVersion
        : (prev?.cad_version ?? nextVersion)
      : null;

    const resolvedMeshVersion = resolvedMeshHash
      ? meshChanged
        ? nextVersion
        : (prev?.mesh_version ?? nextVersion)
      : null;

    if (!existing) {
      batchStatements.push(
        d1
          .prepare(
            `INSERT INTO parts (id, project_id, part_slug, cad_filename, mesh_filename, requires_mesh, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
          )
          .bind(
            partId,
            projectId,
            change.partSlug,
            resolvedCadFilename,
            resolvedMeshFilename,
            resolvedRequiresMesh ? 1 : 0,
            now,
          ),
      );

      batchStatements.push(
        d1
          .prepare(
            `INSERT INTO locks (part_id, project_id, locked_by_id, locked_at, note, lock_version)
             VALUES (?1, ?2, NULL, NULL, NULL, 0)`,
          )
          .bind(partId, projectId),
      );
    } else {
      batchStatements.push(
        d1
          .prepare(
            `UPDATE parts
             SET cad_filename = ?1,
                 mesh_filename = ?2,
                 requires_mesh = ?3,
                 updated_at = ?4
             WHERE id = ?5 AND project_id = ?6`,
          )
          .bind(
            resolvedCadFilename,
            resolvedMeshFilename,
            resolvedRequiresMesh ? 1 : 0,
            now,
            partId,
            projectId,
          ),
      );

      // Release the committer's lock on this part atomically as part of the commit
      batchStatements.push(
        d1
          .prepare(
            `UPDATE locks
             SET locked_by_id = NULL,
                 locked_at = NULL,
                 note = NULL,
                 lock_version = lock_version + 1
             WHERE part_id = ?1
               AND project_id = ?2
               AND locked_by_id = ?3`,
          )
          .bind(partId, projectId, authorId),
      );
    }

    batchStatements.push(
      d1
        .prepare(
          `INSERT INTO snapshot_manifests (
             id, snapshot_id, part_id,
             cad_hash, cad_filename, cad_version,
             mesh_hash, mesh_filename, mesh_version,
             requires_mesh
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        )
        .bind(
          crypto.randomUUID(),
          snapshotId,
          partId,
          resolvedCadHash,
          resolvedCadFilename,
          resolvedCadVersion,
          resolvedMeshHash,
          resolvedMeshFilename,
          resolvedMeshVersion,
          resolvedRequiresMesh ? 1 : 0,
        ),
    );
    totalManifestParts++;
  }

  // 6c. Carry forward all untouched parts from the previous snapshot (`vN-1`)
  for (const [partId, prev] of prevByPartId.entries()) {
    if (touchedPartIds.has(partId)) continue;
    const currentPart = existingPartsRes.results.find((p) => p.id === partId);
    const requiresMeshVal = currentPart ? currentPart.requires_mesh : prev.requires_mesh;

    batchStatements.push(
      d1
        .prepare(
          `INSERT INTO snapshot_manifests (
             id, snapshot_id, part_id,
             cad_hash, cad_filename, cad_version,
             mesh_hash, mesh_filename, mesh_version,
             requires_mesh
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
        )
        .bind(
          crypto.randomUUID(),
          snapshotId,
          partId,
          prev.cad_hash,
          currentPart?.cad_filename ?? prev.cad_filename,
          prev.cad_version,
          prev.mesh_hash,
          currentPart?.mesh_filename ?? prev.mesh_filename,
          prev.mesh_version,
          requiresMeshVal,
        ),
    );
    totalManifestParts++;
  }

  // 6d. Advance project pointer atomically
  batchStatements.push(
    d1
      .prepare(
        `UPDATE projects
         SET latest_snapshot_id = ?1,
             latest_version_number = ?2,
             updated_at = ?3
         WHERE id = ?4 AND latest_version_number = ?5`,
      )
      .bind(snapshotId, nextVersion, now, projectId, project.latest_version_number),
  );

  // 7. Execute entire commit in a single atomic D1 batch transaction
  try {
    await d1.batch(batchStatements);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('NOT NULL') || msg.includes('UNIQUE')) {
      throw new CommitValidationError(
        'Concurrent commit or lock change detected. Refresh the project state and retry.',
        409,
      );
    }
    throw err;
  }

  return {
    snapshotId,
    versionNumber: nextVersion,
    updatedPartCount: input.changes.length,
    totalManifestParts,
  };
}
