import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  classifyFileSlot,
  ConfirmBlobsRequestSchema,
  CreateProjectSchema,
  CreateSnapshotCommitSchema,
  evaluateManifestReadiness,
  evaluatePartReadiness,
  ForceUnlockSchema,
  getFileExtension,
  isSolidWorksAssembly,
  isSolidWorksTempFile,
  LockAcquireSchema,
  LockReleaseSchema,
  MeshDiffQuerySchema,
  PresignUploadRequestSchema,
  PrintPackQuerySchema,
  SyncDeltaPlanRequestSchema,
  SyncManifestQuerySchema,
  SyncPresignPullRequestSchema,
  ToggleRequiresMeshSchema,
  type ManifestPartEvaluationInput,
  type ManifestReadinessSummary,
} from '@shared/schemas';
import { authSessionMiddleware, createAuth, requireAuth } from './auth';
import { commitProjectSnapshot, CommitValidationError } from './db/commits';
import {
  computeProjectSyncDeltaPlan,
  getProjectSyncManifest,
  LocalSyncError,
  presignProjectSyncPull,
} from './db/local-sync';
import {
  acquirePartLocks,
  forceUnlockPart,
  LockConflictError,
  LockNotFoundError,
  releasePartLock,
} from './db/locks';
import { buildPartMeshDiffUrls, getPartRevisions, MeshDiffError } from './db/mesh-diff';
import { buildProjectPrintPack, PrintPackError } from './db/print-pack';
import { d1SessionMiddleware } from './db/session';
import {
  headBlobInR2,
  isR2Configured,
  presignBlobGetUrl,
  presignBlobPutUrl,
  R2NotConfiguredError,
} from './r2';
import type { AppEnv, AuthUser } from './types';

interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  latest_snapshot_id: string | null;
  latest_version_number: number;
  created_by_id: string;
  created_at: number;
  updated_at: number;
}

interface ProjectListRow extends ProjectRow {
  part_count: number;
  locked_part_count: number;
  cad_ahead_count: number;
}

interface SnapshotRow {
  id: string;
  version_number: number;
  parent_snapshot_id: string | null;
  message: string;
  author_id: string;
  author_name: string | null;
  created_at: number;
}

interface ManifestPartRow {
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
  locked_by_email: string | null;
  locked_at: number | null;
  lock_note: string | null;
  lock_version: number;
}

const SnapshotQuerySchema = z.object({
  snapshotId: z.string().optional(),
});

function formatZodError(error: { issues: Array<{ message: string }> }): { error: string } {
  return {
    error: error.issues[0]?.message ?? 'Invalid request payload',
  };
}

function slugifyProjectName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return base.length >= 2 ? base : `project-${crypto.randomUUID().slice(0, 6)}`;
}

async function resolveProject(
  d1: D1Database,
  projectIdOrSlug: string,
): Promise<ProjectRow | null> {
  return d1
    .prepare(
      `SELECT id, slug, name, description, latest_snapshot_id, latest_version_number,
              created_by_id, created_at, updated_at
       FROM projects
       WHERE id = ?1 OR slug = ?1
       LIMIT 1`,
    )
    .bind(projectIdOrSlug)
    .first<ProjectRow>();
}

function requireCurrentUser(user: AuthUser | null): AuthUser {
  if (!user) {
    throw new Error('Unauthorized');
  }
  return user;
}

const app = new Hono<AppEnv>()
  .onError((err, c) => {
    if (err instanceof LockConflictError) {
      return c.json({ error: err.message }, 409);
    }
    if (err instanceof LockNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof CommitValidationError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof PrintPackError) {
      return c.json(err.payload, err.status);
    }
    if (err instanceof MeshDiffError) {
      return c.json(err.payload, err.status);
    }
    if (err instanceof LocalSyncError) {
      return c.json(err.payload, err.status);
    }
    if (err instanceof R2NotConfiguredError) {
      return c.json({ error: err.message }, 503);
    }
    console.error('Unhandled worker error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  })
  .use('/api/*', d1SessionMiddleware)
  .on(['GET', 'POST'], '/api/auth/*', (c) => {
    const auth = createAuth(c.env, c.get('db'), c.req.url);
    return auth.handler(c.req.raw);
  })
  .use('/api/*', authSessionMiddleware)
  .get('/api/health', (c) => {
    return c.json({
      ok: true,
      timestamp: Date.now(),
    });
  })
  .get('/api/me', (c) => {
    return c.json({
      user: c.get('user'),
      r2Configured: isR2Configured(c.env),
      githubOAuthEnabled: Boolean(c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET),
    });
  })
  .get('/api/projects', requireAuth, async (c) => {
    const rows = await c
      .get('d1')
      .prepare(
        `SELECT p.id,
                p.slug,
                p.name,
                p.description,
                p.latest_version_number,
                p.latest_snapshot_id,
                p.created_at,
                p.updated_at,
                (SELECT COUNT(*) FROM parts pt WHERE pt.project_id = p.id) AS part_count,
                (SELECT COUNT(*) FROM locks lk WHERE lk.project_id = p.id AND lk.locked_by_id IS NOT NULL) AS locked_part_count,
                (
                  SELECT COUNT(*)
                  FROM snapshot_manifests sm
                  WHERE sm.snapshot_id = p.latest_snapshot_id
                    AND sm.requires_mesh = 1
                    AND sm.cad_hash IS NOT NULL
                    AND (sm.mesh_hash IS NULL OR COALESCE(sm.cad_version, 0) > COALESCE(sm.mesh_version, 0))
                ) AS cad_ahead_count
         FROM projects p
         ORDER BY p.updated_at DESC`,
      )
      .all<ProjectListRow>();

    return c.json({
      projects: rows.results.map((row) => {
        const lockedPartCount = Number(row.locked_part_count ?? 0);
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          description: row.description,
          latestVersionNumber: row.latest_version_number,
          latestSnapshotId: row.latest_snapshot_id,
          partCount: Number(row.part_count ?? 0),
          lockedPartCount,
          activeLockCount: lockedPartCount,
          cadAheadCount: Number(row.cad_ahead_count ?? 0),
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        };
      }),
    });
  })
  .post(
    '/api/projects',
    requireAuth,
    zValidator('json', CreateProjectSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const user = requireCurrentUser(c.get('user'));
      const input = c.req.valid('json');
      const d1 = c.get('d1');

      const slug = input.slug ?? slugifyProjectName(input.name);
      const id = crypto.randomUUID();
      const now = Date.now();
      const description = input.description?.trim() ? input.description.trim() : null;

      try {
        await d1
          .prepare(
            `INSERT INTO projects (
               id, slug, name, description, latest_snapshot_id, latest_version_number,
               created_by_id, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, NULL, 0, ?5, ?6, ?6)`,
          )
          .bind(id, slug, input.name.trim(), description, user.id, now)
          .run();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE')) {
          return c.json({ error: `A project with slug "${slug}" already exists.` }, 409);
        }
        throw err;
      }

      return c.json(
        {
          project: {
            id,
            slug,
            name: input.name.trim(),
            description,
            latestSnapshotId: null,
            latestVersionNumber: 0,
            createdById: user.id,
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
          },
        },
        201,
      );
    },
  )
  .get(
    '/api/projects/:projectId',
    requireAuth,
    zValidator('query', SnapshotQuerySchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const snapshotsRes = await d1
        .prepare(
          `SELECT s.id,
                  s.version_number,
                  s.parent_snapshot_id,
                  s.message,
                  s.author_id,
                  COALESCE(u.name, 'Unknown') AS author_name,
                  s.created_at
           FROM snapshots s
           LEFT JOIN users u ON u.id = s.author_id
           WHERE s.project_id = ?1
           ORDER BY s.version_number DESC`,
        )
        .bind(project.id)
        .all<SnapshotRow>();

      const requestedSnapshotId = c.req.valid('query').snapshotId?.trim() || null;
      const activeSnapshotRow = requestedSnapshotId
        ? (snapshotsRes.results.find((s) => s.id === requestedSnapshotId) ?? null)
        : project.latest_snapshot_id
          ? (snapshotsRes.results.find((s) => s.id === project.latest_snapshot_id) ??
            snapshotsRes.results[0] ??
            null)
          : null;

      if (requestedSnapshotId && !activeSnapshotRow) {
        return c.json({ error: 'Snapshot not found in this project.' }, 404);
      }

      const partRows = activeSnapshotRow
        ? (
            await d1
              .prepare(
                `SELECT p.id,
                        p.part_slug,
                        COALESCE(sm.cad_filename, p.cad_filename) AS cad_filename,
                        COALESCE(sm.mesh_filename, p.mesh_filename) AS mesh_filename,
                        sm.cad_hash,
                        sm.cad_version,
                        cb.size_bytes AS cad_size_bytes,
                        sm.mesh_hash,
                        sm.mesh_version,
                        mb.size_bytes AS mesh_size_bytes,
                        sm.requires_mesh,
                        l.locked_by_id,
                        lu.name AS locked_by_name,
                        lu.email AS locked_by_email,
                        l.locked_at,
                        l.note AS lock_note,
                        COALESCE(l.lock_version, 0) AS lock_version
                 FROM snapshot_manifests sm
                 INNER JOIN parts p ON p.id = sm.part_id
                 LEFT JOIN locks l ON l.part_id = p.id
                 LEFT JOIN users lu ON lu.id = l.locked_by_id
                 LEFT JOIN blobs cb ON cb.sha256 = sm.cad_hash
                 LEFT JOIN blobs mb ON mb.sha256 = sm.mesh_hash
                 WHERE sm.snapshot_id = ?1
                 ORDER BY p.part_slug ASC`,
              )
              .bind(activeSnapshotRow.id)
              .all<ManifestPartRow>()
          ).results
        : [];

      const evaluationInputs: ManifestPartEvaluationInput[] = partRows.map((row) => ({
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
      const readiness: ManifestReadinessSummary = {
        isPrintReady: report.isPrintReady,
        totalParts: report.totalParts,
        printableCount: report.printableCount,
        syncedCount: report.syncedCount,
        meshOnlyCount: report.meshOnlyCount,
        cadAheadCount: report.cadAheadCount,
        excludedReferenceCount: report.excludedReferenceCount,
        emptyCount: report.emptyCount,
        totalPrintableBytes: report.totalPrintableBytes,
      };

      const parts = partRows.map((row, index) => {
        const evaluated = evaluatePartReadiness(evaluationInputs[index]);

        return {
          id: row.id,
          partSlug: evaluated.partSlug,
          cadFilename: evaluated.cadFilename,
          meshFilename: evaluated.meshFilename,
          resolvedMeshFilename: evaluated.resolvedMeshFilename,
          cadHash: evaluated.cadHash,
          cadVersion: evaluated.cadVersion,
          cadSizeBytes: row.cad_size_bytes ?? null,
          meshHash: evaluated.meshHash,
          meshVersion: evaluated.meshVersion,
          meshSizeBytes: evaluated.meshSizeBytes,
          requiresMesh: evaluated.requiresMesh,
          isAssembly: evaluated.isAssembly,
          state: evaluated.state,
          printableInPack: evaluated.printableInPack,
          blockReason: evaluated.blockReason,
          exclusionReason: evaluated.exclusionReason,
          lock: row.locked_by_id
            ? {
                lockedById: row.locked_by_id,
                lockedByName: row.locked_by_name ?? 'Unknown',
                lockedByEmail: row.locked_by_email ?? '',
                lockedAt: new Date(row.locked_at ?? Date.now()).toISOString(),
                note: row.lock_note ?? null,
                lockVersion: row.lock_version,
              }
            : null,
        };
      });

      const snapshots = snapshotsRes.results.map((s) => ({
        id: s.id,
        versionNumber: s.version_number,
        parentSnapshotId: s.parent_snapshot_id,
        message: s.message,
        authorId: s.author_id,
        authorName: s.author_name ?? 'Unknown',
        createdAt: new Date(s.created_at).toISOString(),
      }));

      const activeSnapshot = activeSnapshotRow
        ? {
            id: activeSnapshotRow.id,
            versionNumber: activeSnapshotRow.version_number,
            message: activeSnapshotRow.message,
            authorId: activeSnapshotRow.author_id,
            authorName: activeSnapshotRow.author_name ?? 'Unknown',
            createdAt: new Date(activeSnapshotRow.created_at).toISOString(),
          }
        : null;

      return c.json({
        project: {
          id: project.id,
          slug: project.slug,
          name: project.name,
          description: project.description,
          latestSnapshotId: project.latest_snapshot_id,
          latestVersionNumber: project.latest_version_number,
          createdById: project.created_by_id,
          createdAt: new Date(project.created_at).toISOString(),
          updatedAt: new Date(project.updated_at).toISOString(),
        },
        activeSnapshot,
        snapshots,
        parts,
        readiness,
      });
    },
  )
  .get(
    '/api/projects/:projectId/print-pack',
    requireAuth,
    zValidator('query', PrintPackQuerySchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const query = c.req.valid('query');
      const requestedSnapshotId = query.snapshotId?.trim() || null;
      const strict = query.strict === 'true';

      const printPack = await buildProjectPrintPack({
        d1,
        env: c.env,
        project,
        requestedSnapshotId,
        strict,
      });

      return c.json(printPack, 200);
    },
  )
  .get('/api/projects/:projectId/parts/:partId/revisions', requireAuth, async (c) => {
    const d1 = c.get('d1');
    const project = await resolveProject(d1, c.req.param('projectId'));
    if (!project) {
      return c.json({ error: 'Project not found.' }, 404);
    }

    const revisions = await getPartRevisions({
      d1,
      project,
      partId: c.req.param('partId'),
    });

    return c.json(revisions, 200);
  })
  .get(
    '/api/projects/:projectId/parts/:partId/mesh-diff',
    requireAuth,
    zValidator('query', MeshDiffQuerySchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const { baseSnapshotId, targetSnapshotId } = c.req.valid('query');

      const diffUrls = await buildPartMeshDiffUrls({
        d1,
        env: c.env,
        project,
        partId: c.req.param('partId'),
        baseSnapshotId,
        targetSnapshotId,
      });

      return c.json(diffUrls, 200);
    },
  )
  .patch(
    '/api/projects/:projectId/parts/:partId/requires-mesh',
    requireAuth,
    zValidator('json', ToggleRequiresMeshSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const partId = c.req.param('partId');
      const body = c.req.valid('json');

      const part = await d1
        .prepare(`SELECT id, cad_filename FROM parts WHERE id = ?1 AND project_id = ?2`)
        .bind(partId, project.id)
        .first<{ id: string; cad_filename: string | null }>();

      if (!part) {
        return c.json({ error: 'Part not found in this project.' }, 404);
      }

      if (part.cad_filename && isSolidWorksAssembly(part.cad_filename) && body.requiresMesh) {
        return c.json(
          { error: 'SolidWorks assemblies (.sldasm) cannot require a printable mesh.' },
          400,
        );
      }

      const now = Date.now();
      const requiresMeshInt = body.requiresMesh ? 1 : 0;
      const statements: D1PreparedStatement[] = [
        d1
          .prepare(
            `UPDATE parts SET requires_mesh = ?1, updated_at = ?2 WHERE id = ?3 AND project_id = ?4`,
          )
          .bind(requiresMeshInt, now, part.id, project.id),
      ];

      if (project.latest_snapshot_id) {
        statements.push(
          d1
            .prepare(
              `UPDATE snapshot_manifests
               SET requires_mesh = ?1
               WHERE snapshot_id = ?2 AND part_id = ?3`,
            )
            .bind(requiresMeshInt, project.latest_snapshot_id, part.id),
        );
      }

      await d1.batch(statements);

      return c.json({
        ok: true,
        partId: part.id,
        requiresMesh: body.requiresMesh,
      });
    },
  )
  .post(
    '/api/projects/:projectId/locks/acquire',
    requireAuth,
    zValidator('json', LockAcquireSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const user = requireCurrentUser(c.get('user'));
      const body = c.req.valid('json');

      await acquirePartLocks(d1, {
        projectId: project.id,
        partIds: body.partIds,
        userId: user.id,
        note: body.note,
      });

      return c.json({
        ok: true,
        lockedCount: body.partIds.length,
        acquiredPartIds: Array.from(new Set(body.partIds)),
      });
    },
  )
  .post(
    '/api/projects/:projectId/locks/release',
    requireAuth,
    zValidator('json', LockReleaseSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const user = requireCurrentUser(c.get('user'));
      const body = c.req.valid('json');

      await releasePartLock(d1, {
        projectId: project.id,
        partId: body.partId,
        userId: user.id,
      });

      return c.json({
        ok: true,
        releasedPartId: body.partId,
      });
    },
  )
  .post(
    '/api/projects/:projectId/locks/force-unlock',
    requireAuth,
    zValidator('json', ForceUnlockSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const body = c.req.valid('json');

      await forceUnlockPart(d1, {
        projectId: project.id,
        partId: body.partId,
        expectedLockVersion: body.expectedLockVersion,
      });

      return c.json({
        ok: true,
        unlockedPartId: body.partId,
      });
    },
  )
  .post(
    '/api/blobs/presign-upload',
    requireAuth,
    zValidator('json', PresignUploadRequestSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const body = c.req.valid('json');

      for (const file of body.files) {
        if (isSolidWorksTempFile(file.filename)) {
          return c.json(
            { error: `SolidWorks temporary lock file "${file.filename}" cannot be uploaded.` },
            400,
          );
        }
        if (classifyFileSlot(file.filename) === null) {
          return c.json(
            { error: `Unsupported CAD or mesh file extension for "${file.filename}".` },
            400,
          );
        }
      }

      const d1 = c.get('d1');
      const user = requireCurrentUser(c.get('user'));
      const uniqueHashes = Array.from(new Set(body.files.map((f) => f.sha256)));
      const placeholders = uniqueHashes.map((_, i) => `?${i + 1}`).join(', ');

      const existingRes = await d1
        .prepare(`SELECT sha256 FROM blobs WHERE sha256 IN (${placeholders}) AND status = 'uploaded'`)
        .bind(...uniqueHashes)
        .all<{ sha256: string }>();

      const uploadedSet = new Set(existingRes.results.map((r) => r.sha256));
      const pendingFiles = body.files.filter((f) => !uploadedSet.has(f.sha256));

      if (pendingFiles.length > 0 && !isR2Configured(c.env)) {
        return c.json(
          {
            error:
              'Cloudflare R2 storage is not configured. Set R2_ACCOUNT_ID (or R2_ENDPOINT), R2_BUCKET_NAME, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY in .dev.vars.',
          },
          503,
        );
      }

      if (pendingFiles.length > 0) {
        const now = Date.now();
        const seenPending = new Set<string>();
        const insertStatements: D1PreparedStatement[] = [];

        for (const f of pendingFiles) {
          if (seenPending.has(f.sha256)) continue;
          seenPending.add(f.sha256);
          insertStatements.push(
            d1
              .prepare(
                `INSERT OR IGNORE INTO blobs (
                   sha256, size_bytes, content_type, extension, status, uploaded_by_id, created_at
                 ) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)`,
              )
              .bind(
                f.sha256,
                f.sizeBytes,
                f.contentType,
                getFileExtension(f.filename),
                user.id,
                now,
              ),
          );
        }

        if (insertStatements.length > 0) {
          await d1.batch(insertStatements);
        }
      }

      const presignedCache = new Map<
        string,
        { uploadUrl: string; r2Key: string; headers: Record<string, string> }
      >();

      const uploads = await Promise.all(
        body.files.map(async (f) => {
          const r2Key = `blobs/${f.sha256}`;
          if (uploadedSet.has(f.sha256)) {
            return {
              sha256: f.sha256,
              r2Key,
              alreadyExists: true,
              uploadUrl: null as string | null,
              headers: {} as Record<string, string>,
            };
          }

          let presigned = presignedCache.get(f.sha256);
          if (!presigned) {
            presigned = await presignBlobPutUrl(c.env, {
              sha256: f.sha256,
              contentType: f.contentType,
            });
            presignedCache.set(f.sha256, presigned);
          }

          return {
            sha256: f.sha256,
            r2Key: presigned.r2Key,
            alreadyExists: false,
            uploadUrl: presigned.uploadUrl as string | null,
            headers: presigned.headers,
          };
        }),
      );

      return c.json({ uploads });
    },
  )
  .post(
    '/api/blobs/confirm',
    requireAuth,
    zValidator('json', ConfirmBlobsRequestSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const { hashes } = c.req.valid('json');
      const uniqueHashes = Array.from(new Set(hashes));

      if (isR2Configured(c.env)) {
        const checks = await Promise.all(
          uniqueHashes.map(async (sha256) => ({
            sha256,
            exists: await headBlobInR2(c.env, sha256),
          })),
        );

        const missing = checks.find((item) => !item.exists);
        if (missing) {
          return c.json(
            {
              error: `Blob ${missing.sha256.slice(0, 12)}... was not found in R2 storage. Direct upload did not complete.`,
            },
            400,
          );
        }
      }

      const placeholders = uniqueHashes.map((_, i) => `?${i + 1}`).join(', ');
      await c
        .get('d1')
        .prepare(`UPDATE blobs SET status = 'uploaded' WHERE sha256 IN (${placeholders})`)
        .bind(...uniqueHashes)
        .run();

      return c.json({
        ok: true,
        confirmedCount: uniqueHashes.length,
        confirmed: uniqueHashes,
      });
    },
  )
  .get(
    '/api/projects/:projectId/parts/:partId/download/:slot',
    requireAuth,
    zValidator('query', SnapshotQuerySchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const slot = c.req.param('slot');
      if (slot !== 'cad' && slot !== 'mesh') {
        return c.json({ error: 'Invalid slot. Expected "cad" or "mesh".' }, 400);
      }

      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const requestedSnapshotId = c.req.valid('query').snapshotId?.trim() || null;
      const targetSnapshotId = requestedSnapshotId ?? project.latest_snapshot_id;
      if (!targetSnapshotId) {
        return c.json({ error: 'No snapshot exists for this project yet.' }, 404);
      }

      const partId = c.req.param('partId');
      const row = await d1
        .prepare(
          `SELECT p.part_slug,
                  sm.cad_hash,
                  COALESCE(sm.cad_filename, p.cad_filename) AS cad_filename,
                  sm.mesh_hash,
                  COALESCE(sm.mesh_filename, p.mesh_filename) AS mesh_filename
           FROM snapshot_manifests sm
           INNER JOIN snapshots s ON s.id = sm.snapshot_id
           INNER JOIN parts p ON p.id = sm.part_id
           WHERE s.id = ?1
             AND s.project_id = ?2
             AND sm.part_id = ?3
           LIMIT 1`,
        )
        .bind(targetSnapshotId, project.id, partId)
        .first<{
          part_slug: string;
          cad_hash: string | null;
          cad_filename: string | null;
          mesh_hash: string | null;
          mesh_filename: string | null;
        }>();

      if (!row) {
        return c.json({ error: 'Part not found in the selected snapshot.' }, 404);
      }

      const sha256 = slot === 'cad' ? row.cad_hash : row.mesh_hash;
      const filename =
        slot === 'cad'
          ? (row.cad_filename ?? `${row.part_slug}.cad`)
          : (row.mesh_filename ?? `${row.part_slug}.stl`);

      if (!sha256) {
        return c.json(
          { error: `No ${slot.toUpperCase()} blob exists for this part in the selected snapshot.` },
          404,
        );
      }

      if (!isR2Configured(c.env)) {
        return c.json(
          {
            error:
              'Cloudflare R2 storage is not configured. Set R2_ACCOUNT_ID (or R2_ENDPOINT), R2_BUCKET_NAME, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY in .dev.vars.',
          },
          503,
        );
      }

      const { downloadUrl } = await presignBlobGetUrl(c.env, {
        sha256,
        downloadFilename: filename,
      });

      return c.json({
        downloadUrl,
        filename,
        sha256,
      });
    },
  )
  .post(
    '/api/projects/:projectId/commits',
    requireAuth,
    zValidator('json', CreateSnapshotCommitSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const user = requireCurrentUser(c.get('user'));
      const input = c.req.valid('json');

      const commit = await commitProjectSnapshot(d1, {
        projectId: project.id,
        authorId: user.id,
        input,
      });

      return c.json({ commit }, 201);
    },
  )
  .get(
    '/api/projects/:projectId/sync/manifest',
    requireAuth,
    zValidator('query', SyncManifestQuerySchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const requestedSnapshotId = c.req.valid('query').snapshotId?.trim() || null;
      const manifest = await getProjectSyncManifest({
        d1,
        project,
        requestedSnapshotId,
      });

      return c.json(manifest, 200);
    },
  )
  .post(
    '/api/projects/:projectId/sync/delta-plan',
    requireAuth,
    zValidator('json', SyncDeltaPlanRequestSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const user = requireCurrentUser(c.get('user'));
      const input = c.req.valid('json');

      const deltaPlan = await computeProjectSyncDeltaPlan({
        d1,
        project,
        currentUserId: user.id,
        input,
      });

      return c.json(deltaPlan, 200);
    },
  )
  .post(
    '/api/projects/:projectId/sync/presign-pull',
    requireAuth,
    zValidator('json', SyncPresignPullRequestSchema, (result, c) => {
      if (!result.success) {
        return c.json(formatZodError(result.error), 400);
      }
    }),
    async (c) => {
      const d1 = c.get('d1');
      const project = await resolveProject(d1, c.req.param('projectId'));
      if (!project) {
        return c.json({ error: 'Project not found.' }, 404);
      }

      const input = c.req.valid('json');
      const presignedPull = await presignProjectSyncPull({
        d1,
        env: c.env,
        project,
        input,
      });

      return c.json(presignedPull, 200);
    },
  )
  .all('/api/*', (c) => {
    return c.json({ error: 'API route not found' }, 404);
  })
  .all('*', (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text('Not Found', 404);
  });

export default app;
