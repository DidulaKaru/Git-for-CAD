import {
  derivePartState,
  type MeshDiffUrlsResponse,
  type PartRevisionEntry,
  type PartRevisionsResponse,
} from '@shared/schemas';
import { isR2Configured, presignBlobGetUrl, R2NotConfiguredError } from '../r2';
import type { Env } from '../types';

export interface MeshDiffErrorPayload {
  error: string;
}

export class MeshDiffError extends Error {
  public readonly status: 400 | 404 | 422;
  public readonly payload: MeshDiffErrorPayload;

  constructor(status: 400 | 404 | 422, payload: MeshDiffErrorPayload) {
    super(payload.error);
    this.name = 'MeshDiffError';
    this.status = status;
    this.payload = payload;
  }
}

interface PartLookupRow {
  id: string;
  part_slug: string;
  cad_filename: string | null;
  mesh_filename: string | null;
}

interface PartRevisionRow {
  snapshot_id: string;
  version_number: number;
  message: string;
  author_id: string;
  author_name: string | null;
  created_at: number;
  cad_hash: string | null;
  cad_filename: string | null;
  cad_version: number | null;
  mesh_hash: string | null;
  mesh_filename: string | null;
  mesh_version: number | null;
  mesh_size_bytes: number | null;
  requires_mesh: number;
}

interface DiffManifestRow {
  snapshot_id: string;
  version_number: number;
  message: string;
  created_at: number;
  mesh_hash: string | null;
  mesh_filename: string | null;
  mesh_version: number | null;
  mesh_size_bytes: number | null;
}

async function lookupProjectPart(
  d1: D1Database,
  projectId: string,
  partId: string,
): Promise<PartLookupRow> {
  const part = await d1
    .prepare(
      `SELECT id, part_slug, cad_filename, mesh_filename
       FROM parts
       WHERE id = ?1 AND project_id = ?2
       LIMIT 1`,
    )
    .bind(partId, projectId)
    .first<PartLookupRow>();

  if (!part) {
    throw new MeshDiffError(404, {
      error: 'Part not found in this project.',
    });
  }

  return part;
}

/**
 * Retrieves the full snapshot revision timeline for a logical part within a project,
 * computing two-slot state per snapshot, distinct mesh blob count, and a recommended
 * baseline/target snapshot pair for 3D geometric diffing.
 */
export async function getPartRevisions(params: {
  d1: D1Database;
  project: { id: string; slug: string };
  partId: string;
}): Promise<PartRevisionsResponse> {
  const { d1, project, partId } = params;
  const part = await lookupProjectPart(d1, project.id, partId);

  const rows = (
    await d1
      .prepare(
        `SELECT s.id AS snapshot_id,
                s.version_number,
                s.message,
                s.author_id,
                COALESCE(u.name, 'Unknown') AS author_name,
                s.created_at,
                sm.cad_hash,
                COALESCE(sm.cad_filename, p.cad_filename) AS cad_filename,
                sm.cad_version,
                sm.mesh_hash,
                COALESCE(sm.mesh_filename, p.mesh_filename) AS mesh_filename,
                sm.mesh_version,
                mb.size_bytes AS mesh_size_bytes,
                sm.requires_mesh
         FROM snapshot_manifests sm
         INNER JOIN snapshots s ON s.id = sm.snapshot_id
         INNER JOIN parts p ON p.id = sm.part_id
         LEFT JOIN users u ON u.id = s.author_id
         LEFT JOIN blobs mb ON mb.sha256 = sm.mesh_hash
         WHERE sm.part_id = ?1
           AND s.project_id = ?2
         ORDER BY s.version_number DESC`,
      )
      .bind(part.id, project.id)
      .all<PartRevisionRow>()
  ).results;

  const revisions: PartRevisionEntry[] = rows.map((row) => {
    const requiresMesh = Boolean(row.requires_mesh);
    const state = derivePartState({
      requiresMesh,
      cadHash: row.cad_hash,
      meshHash: row.mesh_hash,
      cadVersion: row.cad_version,
      meshVersion: row.mesh_version,
    });

    return {
      snapshotId: row.snapshot_id,
      versionNumber: row.version_number,
      message: row.message,
      authorId: row.author_id,
      authorName: row.author_name ?? 'Unknown',
      createdAt: new Date(row.created_at).toISOString(),
      cadHash: row.cad_hash,
      cadFilename: row.cad_filename,
      cadVersion: row.cad_version,
      meshHash: row.mesh_hash,
      meshFilename: row.mesh_filename,
      meshVersion: row.mesh_version,
      meshSizeBytes: row.mesh_size_bytes ?? null,
      requiresMesh,
      state,
      hasMesh: row.mesh_hash !== null,
      meshUpdatedInSnapshot: row.mesh_hash !== null && row.mesh_version === row.version_number,
    };
  });

  const distinctMeshHashes = new Set<string>();
  for (const rev of revisions) {
    if (rev.meshHash !== null) {
      distinctMeshHashes.add(rev.meshHash);
    }
  }

  const targetRev = revisions.find((rev) => rev.meshHash !== null) ?? null;
  const baseRev = targetRev
    ? (revisions.find(
        (rev) =>
          rev.versionNumber < targetRev.versionNumber &&
          rev.meshHash !== null &&
          rev.meshHash !== targetRev.meshHash,
      ) ?? null)
    : null;

  const recommendedDiffPair =
    baseRev && targetRev
      ? {
          baseSnapshotId: baseRev.snapshotId,
          targetSnapshotId: targetRev.snapshotId,
        }
      : null;

  return {
    projectId: project.id,
    projectSlug: project.slug,
    partId: part.id,
    partSlug: part.part_slug,
    distinctMeshCount: distinctMeshHashes.size,
    recommendedDiffPair,
    revisions,
  };
}

/**
 * Generates zero-proxy direct-from-R2 presigned GET URLs for comparing a part's
 * baseline and target mesh blobs across two project snapshots.
 *
 * Domain invariants enforced:
 * - Never proxies binary mesh files through the Hono Worker (Rule 2).
 * - Preserves exact canonical disk filenames without version suffixes (Rule 4).
 */
export async function buildPartMeshDiffUrls(params: {
  d1: D1Database;
  env: Env;
  project: { id: string; slug: string };
  partId: string;
  baseSnapshotId: string;
  targetSnapshotId: string;
}): Promise<MeshDiffUrlsResponse> {
  const { d1, env, project, partId } = params;
  const baseSnapshotId = params.baseSnapshotId.trim();
  const targetSnapshotId = params.targetSnapshotId.trim();

  if (!baseSnapshotId || !targetSnapshotId) {
    throw new MeshDiffError(400, {
      error: 'Both baseSnapshotId and targetSnapshotId are required.',
    });
  }

  const part = await lookupProjectPart(d1, project.id, partId);

  const manifestRows = (
    await d1
      .prepare(
        `SELECT s.id AS snapshot_id,
                s.version_number,
                s.message,
                s.created_at,
                sm.mesh_hash,
                COALESCE(sm.mesh_filename, p.mesh_filename, p.part_slug || '.stl') AS mesh_filename,
                sm.mesh_version,
                mb.size_bytes AS mesh_size_bytes
         FROM snapshot_manifests sm
         INNER JOIN snapshots s ON s.id = sm.snapshot_id
         INNER JOIN parts p ON p.id = sm.part_id
         LEFT JOIN blobs mb ON mb.sha256 = sm.mesh_hash
         WHERE sm.part_id = ?1
           AND s.project_id = ?2
           AND s.id IN (?3, ?4)`,
      )
      .bind(part.id, project.id, baseSnapshotId, targetSnapshotId)
      .all<DiffManifestRow>()
  ).results;

  const bySnapshotId = new Map<string, DiffManifestRow>(
    manifestRows.map((row) => [row.snapshot_id, row]),
  );

  const baseRow = bySnapshotId.get(baseSnapshotId);
  if (!baseRow) {
    throw new MeshDiffError(404, {
      error: `Part "${part.part_slug}" was not found in baseline snapshot "${baseSnapshotId}".`,
    });
  }

  const targetRow = bySnapshotId.get(targetSnapshotId);
  if (!targetRow) {
    throw new MeshDiffError(404, {
      error: `Part "${part.part_slug}" was not found in target snapshot "${targetSnapshotId}".`,
    });
  }

  if (!baseRow.mesh_hash) {
    throw new MeshDiffError(422, {
      error: `Baseline snapshot v${baseRow.version_number} for part "${part.part_slug}" does not have a committed printable mesh.`,
    });
  }

  if (!targetRow.mesh_hash) {
    throw new MeshDiffError(422, {
      error: `Target snapshot v${targetRow.version_number} for part "${part.part_slug}" does not have a committed printable mesh.`,
    });
  }

  if (!isR2Configured(env)) {
    throw new R2NotConfiguredError();
  }

  const baseMeshHash = baseRow.mesh_hash;
  const targetMeshHash = targetRow.mesh_hash;
  const baseFilename = baseRow.mesh_filename || part.mesh_filename || `${part.part_slug}.stl`;
  const targetFilename = targetRow.mesh_filename || part.mesh_filename || `${part.part_slug}.stl`;

  const [basePresigned, targetPresigned] = await Promise.all([
    presignBlobGetUrl(env, {
      sha256: baseMeshHash,
      downloadFilename: baseFilename,
    }),
    presignBlobGetUrl(env, {
      sha256: targetMeshHash,
      downloadFilename: targetFilename,
    }),
  ]);

  return {
    projectId: project.id,
    projectSlug: project.slug,
    partId: part.id,
    partSlug: part.part_slug,
    identicalHashes: baseMeshHash === targetMeshHash,
    baseline: {
      snapshotId: baseRow.snapshot_id,
      versionNumber: baseRow.version_number,
      message: baseRow.message,
      createdAt: new Date(baseRow.created_at).toISOString(),
      sha256: baseMeshHash,
      filename: baseFilename,
      sizeBytes: baseRow.mesh_size_bytes ?? null,
      meshVersion: baseRow.mesh_version,
      downloadUrl: basePresigned.downloadUrl,
    },
    target: {
      snapshotId: targetRow.snapshot_id,
      versionNumber: targetRow.version_number,
      message: targetRow.message,
      createdAt: new Date(targetRow.created_at).toISOString(),
      sha256: targetMeshHash,
      filename: targetFilename,
      sizeBytes: targetRow.mesh_size_bytes ?? null,
      meshVersion: targetRow.mesh_version,
      downloadUrl: targetPresigned.downloadUrl,
    },
  };
}
