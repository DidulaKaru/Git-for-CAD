import {
  evaluateManifestReadiness,
  type EvaluatedPartReadiness,
  type ManifestPartEvaluationInput,
  type PrintPackBlockedItem,
  type PrintPackExcludedItem,
  type PrintPackFileEntry,
  type PrintPackResponse,
} from '@shared/schemas';
import { isR2Configured, presignBlobGetUrl, R2NotConfiguredError } from '../r2';
import type { Env } from '../types';

export interface PrintPackErrorPayload {
  error: string;
  blockedParts?: PrintPackBlockedItem[];
  excludedParts?: PrintPackExcludedItem[];
}

export class PrintPackError extends Error {
  public readonly status: 404 | 409 | 422;
  public readonly payload: PrintPackErrorPayload;

  constructor(status: 404 | 409 | 422, payload: PrintPackErrorPayload) {
    super(payload.error);
    this.name = 'PrintPackError';
    this.status = status;
    this.payload = payload;
  }
}

interface SnapshotLookupRow {
  id: string;
  version_number: number;
}

interface SnapshotManifestPartRow {
  id: string;
  part_slug: string;
  cad_filename: string | null;
  mesh_filename: string | null;
  cad_hash: string | null;
  cad_version: number | null;
  mesh_hash: string | null;
  mesh_version: number | null;
  mesh_size_bytes: number | null;
  requires_mesh: number;
}

export interface BuildProjectPrintPackParams {
  d1: D1Database;
  env: Env;
  project: {
    id: string;
    slug: string;
    latest_snapshot_id: string | null;
  };
  requestedSnapshotId?: string | null;
  strict?: boolean;
}

type VerifiedPrintablePart = EvaluatedPartReadiness & {
  meshHash: string;
  state: 'SYNCED' | 'MESH_ONLY';
};

function isVerifiedPrintablePart(part: EvaluatedPartReadiness): part is VerifiedPrintablePart {
  return (
    part.requiresMesh &&
    part.printableInPack &&
    part.meshHash !== null &&
    (part.state === 'SYNCED' || part.state === 'MESH_ONLY')
  );
}

/**
 * Evaluates a project snapshot's manifest and generates direct-from-R2 presigned GET URLs
 * for every verified printable mesh (`SYNCED` or `MESH_ONLY` with `requires_mesh === true`).
 *
 * Domain invariants enforced:
 * - Never proxies binary mesh bytes through the Hono Worker (Rule 2).
 * - Preserves exact canonical disk filenames (`Chassis.stl`, `Wheel.3mf`) without version suffixes (Rule 4).
 * - Excludes non-printable reference CAD (`requires_mesh === false`, e.g., `.sldasm` & reference `.step`).
 * - Excludes `CAD_AHEAD` parts (`MISSING_MESH` | `STALE_MESH`), optionally failing with 409 in `strict` mode.
 */
export async function buildProjectPrintPack(
  params: BuildProjectPrintPackParams,
): Promise<PrintPackResponse> {
  const { d1, env, project, requestedSnapshotId, strict = false } = params;

  const trimmedRequestedId = requestedSnapshotId?.trim() || null;
  const targetSnapshotId = trimmedRequestedId ?? project.latest_snapshot_id;

  if (!targetSnapshotId) {
    throw new PrintPackError(404, {
      error: 'No snapshot exists for this project yet.',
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
    throw new PrintPackError(404, {
      error: 'Snapshot not found in this project.',
    });
  }

  const manifestRows = (
    await d1
      .prepare(
        `SELECT p.id,
                p.part_slug,
                COALESCE(sm.cad_filename, p.cad_filename) AS cad_filename,
                COALESCE(sm.mesh_filename, p.mesh_filename) AS mesh_filename,
                sm.cad_hash,
                sm.cad_version,
                sm.mesh_hash,
                sm.mesh_version,
                mb.size_bytes AS mesh_size_bytes,
                sm.requires_mesh
         FROM snapshot_manifests sm
         INNER JOIN parts p ON p.id = sm.part_id
         LEFT JOIN blobs mb ON mb.sha256 = sm.mesh_hash
         WHERE sm.snapshot_id = ?1
         ORDER BY p.part_slug ASC`,
      )
      .bind(snapshot.id)
      .all<SnapshotManifestPartRow>()
  ).results;

  const evaluationInputs: ManifestPartEvaluationInput[] = manifestRows.map((row) => ({
    id: row.id,
    partSlug: row.part_slug,
    cadFilename: row.cad_filename,
    meshFilename: row.mesh_filename,
    cadHash: row.cad_hash,
    meshHash: row.mesh_hash,
    cadVersion: row.cad_version,
    meshVersion: row.mesh_version,
    meshSizeBytes: row.mesh_size_bytes ?? null,
    requiresMesh: Boolean(row.requires_mesh),
  }));

  const report = evaluateManifestReadiness(evaluationInputs);

  const blockedParts: PrintPackBlockedItem[] = report.blockedParts.map((part) => ({
    partId: part.partId,
    partSlug: part.partSlug,
    cadFilename: part.cadFilename,
    meshFilename: part.meshFilename,
    cadVersion: part.cadVersion,
    meshVersion: part.meshVersion,
    reason: part.blockReason ?? (part.meshHash ? 'STALE_MESH' : 'MISSING_MESH'),
  }));

  const excludedParts: PrintPackExcludedItem[] = [
    ...report.excludedReferenceParts.map(
      (part): PrintPackExcludedItem => ({
        partId: part.partId,
        partSlug: part.partSlug,
        cadFilename: part.cadFilename,
        isAssembly: part.isAssembly,
        reason: part.exclusionReason ?? 'NON_PRINTABLE_REFERENCE',
      }),
    ),
    ...report.emptyParts.map(
      (part): PrintPackExcludedItem => ({
        partId: part.partId,
        partSlug: part.partSlug,
        cadFilename: part.cadFilename,
        isAssembly: part.isAssembly,
        reason: part.exclusionReason ?? 'EMPTY_PART',
      }),
    ),
  ].sort((a, b) => a.partSlug.localeCompare(b.partSlug));

  if (strict && blockedParts.length > 0) {
    throw new PrintPackError(409, {
      error: 'Print Pack blocked in strict mode because one or more parts are CAD_AHEAD.',
      blockedParts,
    });
  }

  const verifiedPrintableParts = report.printableParts.filter(isVerifiedPrintablePart);

  if (verifiedPrintableParts.length === 0) {
    throw new PrintPackError(422, {
      error: 'No verified printable meshes available in this snapshot.',
      blockedParts,
      excludedParts,
    });
  }

  if (!isR2Configured(env)) {
    throw new R2NotConfiguredError();
  }

  const files: PrintPackFileEntry[] = await Promise.all(
    verifiedPrintableParts.map(async (part) => {
      const canonicalFilename =
        part.resolvedMeshFilename ?? part.meshFilename ?? `${part.partSlug}.stl`;

      const { downloadUrl } = await presignBlobGetUrl(env, {
        sha256: part.meshHash,
        downloadFilename: canonicalFilename,
      });

      return {
        partId: part.partId,
        partSlug: part.partSlug,
        filename: canonicalFilename,
        sha256: part.meshHash,
        sizeBytes: part.meshSizeBytes,
        state: part.state,
        meshVersion: part.meshVersion,
        downloadUrl,
      };
    }),
  );

  return {
    projectId: project.id,
    projectSlug: project.slug,
    snapshotId: snapshot.id,
    versionNumber: snapshot.version_number,
    archiveFilename: `${project.slug}-v${snapshot.version_number}-print-pack.zip`,
    isPrintReady: report.isPrintReady,
    totalPrintableBytes: report.totalPrintableBytes,
    files,
    blockedParts,
    excludedParts,
  };
}
