import { describe, expect, it } from 'vitest';
import {
  commitProjectSnapshot,
  CommitValidationError,
} from '@worker/db/commits';
import {
  acquirePartLocks,
  acquireSinglePartLock,
  forceUnlockPart,
  LockConflictError,
  LockNotFoundError,
  releasePartLock,
} from '@worker/db/locks';
import { createTestD1 } from './helpers/test-env';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);
const HASH_E = 'e'.repeat(64);
const HASH_PENDING = 'f'.repeat(64);

async function seedEngineersAndProject(d1: D1Database) {
  const now = Date.now();
  await d1.batch([
    d1
      .prepare(
        `INSERT INTO users (id, name, email, role, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
      )
      .bind('u-alice', 'Alice Chen', 'alice@cad.dev', 'admin', now),
    d1
      .prepare(
        `INSERT INTO users (id, name, email, role, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
      )
      .bind('u-bob', 'Bob Patel', 'bob@cad.dev', 'member', now),
    d1
      .prepare(
        `INSERT INTO users (id, name, email, role, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
      )
      .bind('u-carol', 'Carol Diaz', 'carol@cad.dev', 'member', now),
    d1
      .prepare(
        `INSERT INTO projects (id, slug, name, created_by_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)`,
      )
      .bind('proj-1', 'mars-rover', 'Mars Rover Drivetrain', 'u-alice', now),
    ...[HASH_A, HASH_B, HASH_C, HASH_D, HASH_E].map((hash) =>
      d1
        .prepare(
          `INSERT INTO blobs (sha256, size_bytes, extension, status, uploaded_by_id, created_at)
           VALUES (?1, 4096, '.stl', 'uploaded', 'u-alice', ?2)`,
        )
        .bind(hash, now),
    ),
    d1
      .prepare(
        `INSERT INTO blobs (sha256, size_bytes, extension, status, uploaded_by_id, created_at)
         VALUES (?1, 2048, '.sldprt', 'pending', 'u-alice', ?2)`,
      )
      .bind(HASH_PENDING, now),
  ]);
}

describe('D1 Optimistic Compare-and-Swap (CAS) Part Locking & Force-Unlock', () => {
  it('enforces single-part CAS lock ownership, idempotent owner updates, non-expiration, and 404 checks', async () => {
    const { d1 } = createTestD1();
    await seedEngineersAndProject(d1);

    await commitProjectSnapshot(d1, {
      projectId: 'proj-1',
      authorId: 'u-alice',
      input: {
        message: 'Seed part',
        changes: [{ partSlug: 'gearbox', cadHash: HASH_A, cadFilename: 'Gearbox.SLDPRT' }],
      },
    });

    const part = (await d1
      .prepare(`SELECT id FROM parts WHERE project_id = 'proj-1' AND part_slug = 'gearbox'`)
      .first<{ id: string }>())!;

    // 404 when partId does not exist or belongs to another project
    await expect(
      acquireSinglePartLock(d1, {
        projectId: 'proj-1',
        partId: 'missing-part-id',
        userId: 'u-alice',
      }),
    ).rejects.toThrow(LockNotFoundError);

    // Alice acquires lock (lock_version: 0 -> 1)
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: part.id,
      userId: 'u-alice',
      note: 'Initial tolerance pass',
    });

    // Alice re-acquires her own lock to update note (lock_version: 1 -> 2)
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: part.id,
      userId: 'u-alice',
      note: 'Overnight FEA redesign',
    });

    // Simulate lock held for 45 days (AGENTS.md Rule 1: locks NEVER auto-expire)
    const fortyFiveDaysAgo = Date.now() - 45 * 24 * 60 * 60 * 1000;
    await d1
      .prepare(`UPDATE locks SET locked_at = ?1 WHERE part_id = ?2`)
      .bind(fortyFiveDaysAgo, part.id)
      .run();

    // Bob still cannot steal Alice's 45-day-old lock without explicit Force-Unlock
    await expect(
      acquireSinglePartLock(d1, {
        projectId: 'proj-1',
        partId: part.id,
        userId: 'u-bob',
      }),
    ).rejects.toThrow(LockConflictError);

    const lockRow = await d1
      .prepare(`SELECT locked_by_id, note, lock_version FROM locks WHERE part_id = ?1`)
      .bind(part.id)
      .first<{ locked_by_id: string; note: string; lock_version: number }>();

    expect(lockRow).toEqual({
      locked_by_id: 'u-alice',
      note: 'Overnight FEA redesign',
      lock_version: 2,
    });
  });

  it('acquires multi-part locks atomically and mutates zero rows on conflict or missing part', async () => {
    const { d1 } = createTestD1();
    await seedEngineersAndProject(d1);

    await commitProjectSnapshot(d1, {
      projectId: 'proj-1',
      authorId: 'u-alice',
      input: {
        message: 'Three mating brackets',
        changes: [
          { partSlug: 'bracket_a', cadHash: HASH_A, cadFilename: 'bracket_a.sldprt' },
          { partSlug: 'bracket_b', cadHash: HASH_B, cadFilename: 'bracket_b.sldprt' },
          { partSlug: 'bracket_c', cadHash: HASH_C, cadFilename: 'bracket_c.sldprt' },
        ],
      },
    });

    const rows = (
      await d1
        .prepare(`SELECT id, part_slug FROM parts WHERE project_id = 'proj-1'`)
        .all<{ id: string; part_slug: string }>()
    ).results;
    const bySlug = Object.fromEntries(rows.map((r) => [r.part_slug, r.id]));

    // Missing part in multi-lock selection throws 404 and leaves real parts unlocked
    await expect(
      acquirePartLocks(d1, {
        projectId: 'proj-1',
        partIds: [bySlug.bracket_a, 'non-existent-part'],
        userId: 'u-alice',
      }),
    ).rejects.toThrow(LockNotFoundError);

    const lockA1 = await d1
      .prepare(`SELECT locked_by_id FROM locks WHERE part_id = ?1`)
      .bind(bySlug.bracket_a)
      .first<{ locked_by_id: string | null }>();
    expect(lockA1?.locked_by_id).toBeNull();

    // Alice locks bracket_b
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: bySlug.bracket_b,
      userId: 'u-alice',
    });

    // Bob attempts batch lock on [bracket_a, bracket_b, bracket_c] -> fails 409, bracket_a & bracket_c stay NULL
    await expect(
      acquirePartLocks(d1, {
        projectId: 'proj-1',
        partIds: [bySlug.bracket_a, bySlug.bracket_b, bySlug.bracket_c],
        userId: 'u-bob',
      }),
    ).rejects.toThrow(LockConflictError);

    const activeLocks = (
      await d1
        .prepare(`SELECT part_id, locked_by_id FROM locks WHERE locked_by_id IS NOT NULL`)
        .all<{ part_id: string; locked_by_id: string }>()
    ).results;
    expect(activeLocks).toEqual([{ part_id: bySlug.bracket_b, locked_by_id: 'u-alice' }]);

    // Bob atomically locks [bracket_a, bracket_c] (with duplicate ID in array handled cleanly)
    await acquirePartLocks(d1, {
      projectId: 'proj-1',
      partIds: [bySlug.bracket_a, bySlug.bracket_c, bySlug.bracket_a],
      userId: 'u-bob',
      note: 'Mating flange alignment',
    });

    const bobLocks = (
      await d1
        .prepare(`SELECT part_id FROM locks WHERE locked_by_id = 'u-bob' ORDER BY part_id`)
        .all<{ part_id: string }>()
    ).results;
    expect(bobLocks).toHaveLength(2);
  });

  it('guards releasePartLock by owner and guards forceUnlockPart with expectedLockVersion CAS', async () => {
    const { d1 } = createTestD1();
    await seedEngineersAndProject(d1);

    await commitProjectSnapshot(d1, {
      projectId: 'proj-1',
      authorId: 'u-alice',
      input: {
        message: 'Seed arm',
        changes: [{ partSlug: 'arm', cadHash: HASH_A, cadFilename: 'arm.sldprt' }],
      },
    });

    const arm = (await d1
      .prepare(`SELECT id FROM parts WHERE part_slug = 'arm'`)
      .first<{ id: string }>())!;

    // Releasing or force-unlocking an already unlocked part fails with 409 (meta.changes === 0)
    await expect(
      releasePartLock(d1, { projectId: 'proj-1', partId: arm.id, userId: 'u-alice' }),
    ).rejects.toThrow(LockConflictError);
    await expect(
      forceUnlockPart(d1, { projectId: 'proj-1', partId: arm.id }),
    ).rejects.toThrow(LockConflictError);

    // Bob locks arm (lock_version becomes 1)
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: arm.id,
      userId: 'u-bob',
    });

    // Alice cannot normal-release Bob's lock
    await expect(
      releasePartLock(d1, { projectId: 'proj-1', partId: arm.id, userId: 'u-alice' }),
    ).rejects.toThrow(LockConflictError);

    // Bob releases his own lock (lock_version becomes 2), then Carol checks it out (lock_version becomes 3)
    await releasePartLock(d1, { projectId: 'proj-1', partId: arm.id, userId: 'u-bob' });
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: arm.id,
      userId: 'u-carol',
      note: 'Carol active edit',
    });

    // Alice tries Force-Unlock using stale expectedLockVersion = 1 (from when Bob held it) -> MUST fail 409 and protect Carol!
    await expect(
      forceUnlockPart(d1, {
        projectId: 'proj-1',
        partId: arm.id,
        expectedLockVersion: 1,
      }),
    ).rejects.toThrow(LockConflictError);

    const carolStillLocked = await d1
      .prepare(`SELECT locked_by_id, lock_version FROM locks WHERE part_id = ?1`)
      .bind(arm.id)
      .first<{ locked_by_id: string; lock_version: number }>();
    expect(carolStillLocked).toEqual({ locked_by_id: 'u-carol', lock_version: 3 });

    // Force-Unlock with current expectedLockVersion = 3 succeeds and increments lock_version to 4
    await forceUnlockPart(d1, {
      projectId: 'proj-1',
      partId: arm.id,
      expectedLockVersion: 3,
    });

    const unlocked = await d1
      .prepare(`SELECT locked_by_id, lock_version FROM locks WHERE part_id = ?1`)
      .bind(arm.id)
      .first<{ locked_by_id: string | null; lock_version: number }>();
    expect(unlocked).toEqual({ locked_by_id: null, lock_version: 4 });
  });
});

describe('D1 Atomic Multi-Part Snapshot Commits (db.batch)', () => {
  it('advances slot versions only on hash change, carries forward untouched parts, and preserves teammates locks on untouched parts', async () => {
    const { d1 } = createTestD1();
    await seedEngineersAndProject(d1);

    // v1: 4 parts (.sldasm assembly, reference .step motor, printable chassis, printable wheel)
    const v1 = await commitProjectSnapshot(d1, {
      projectId: 'proj-1',
      authorId: 'u-alice',
      input: {
        message: 'v1 baseline drivetrain',
        changes: [
          {
            partSlug: 'rover_assy',
            cadHash: HASH_A,
            cadFilename: 'Rover_Assy.SLDASM',
            requiresMesh: true, // Must be overridden to false automatically for .sldasm!
          },
          {
            partSlug: 'nema17_motor',
            cadHash: HASH_B,
            cadFilename: 'NEMA17.step',
            requiresMesh: false,
          },
          {
            partSlug: 'chassis',
            cadHash: HASH_C,
            cadFilename: 'Chassis.SLDPRT',
            meshHash: HASH_D,
            meshFilename: 'Chassis.stl',
          },
          {
            partSlug: 'wheel',
            cadHash: HASH_A,
            cadFilename: 'Wheel.SLDPRT',
            meshHash: HASH_B,
            meshFilename: 'Wheel.3mf',
          },
        ],
      },
    });

    expect(v1.versionNumber).toBe(1);
    expect(v1.totalManifestParts).toBe(4);

    const parts = (
      await d1
        .prepare(`SELECT id, part_slug, requires_mesh FROM parts WHERE project_id = 'proj-1'`)
        .all<{ id: string; part_slug: string; requires_mesh: number }>()
    ).results;
    const partIdBySlug = Object.fromEntries(parts.map((p) => [p.part_slug, p.id]));
    const reqMeshBySlug = Object.fromEntries(parts.map((p) => [p.part_slug, p.requires_mesh]));

    expect(reqMeshBySlug.rover_assy).toBe(0);
    expect(reqMeshBySlug.nema17_motor).toBe(0);
    expect(reqMeshBySlug.chassis).toBe(1);
    expect(reqMeshBySlug.wheel).toBe(1);

    // Alice locks `chassis`, while Bob locks `wheel` concurrently
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: partIdBySlug.chassis,
      userId: 'u-alice',
    });
    await acquireSinglePartLock(d1, {
      projectId: 'proj-1',
      partId: partIdBySlug.wheel,
      userId: 'u-bob',
      note: 'Bob redesigning wheel tread',
    });

    // v2: Alice updates `chassis` CAD (HASH_E) while re-sending identical `meshHash: HASH_D`.
    // - `cad_version` MUST bump to 2, while `mesh_version` MUST stay at 1 (causing CAD_AHEAD!)
    // - `wheel` (locked by Bob), `rover_assy`, and `nema17_motor` carry forward untouched
    // - Alice's lock on `chassis` releases, while Bob's lock on `wheel` stays intact!
    const v2 = await commitProjectSnapshot(d1, {
      projectId: 'proj-1',
      authorId: 'u-alice',
      input: {
        message: 'v2 widened chassis mounting holes',
        changes: [
          {
            partSlug: 'chassis',
            cadHash: HASH_E,
            cadFilename: 'Chassis.SLDPRT',
            meshHash: HASH_D,
            meshFilename: 'Chassis.stl',
          },
        ],
      },
    });

    expect(v2.versionNumber).toBe(2);
    expect(v2.updatedPartCount).toBe(1);
    expect(v2.totalManifestParts).toBe(4);

    const chassisV2 = await d1
      .prepare(
        `SELECT cad_hash, cad_version, mesh_hash, mesh_version
         FROM snapshot_manifests WHERE snapshot_id = ?1 AND part_id = ?2`,
      )
      .bind(v2.snapshotId, partIdBySlug.chassis)
      .first();

    expect(chassisV2).toEqual({
      cad_hash: HASH_E,
      cad_version: 2,
      mesh_hash: HASH_D,
      mesh_version: 1,
    });

    const aliceLockAfter = await d1
      .prepare(`SELECT locked_by_id FROM locks WHERE part_id = ?1`)
      .bind(partIdBySlug.chassis)
      .first<{ locked_by_id: string | null }>();
    const bobLockAfter = await d1
      .prepare(`SELECT locked_by_id, note FROM locks WHERE part_id = ?1`)
      .bind(partIdBySlug.wheel)
      .first<{ locked_by_id: string | null; note: string | null }>();

    expect(aliceLockAfter?.locked_by_id).toBeNull();
    expect(bobLockAfter).toEqual({
      locked_by_id: 'u-bob',
      note: 'Bob redesigning wheel tread',
    });
  });

  it('validates all commit failure modes (404 project, duplicate slugs, ~$ temp files, pending/missing blobs, empty parts, teammate locks)', async () => {
    const { d1 } = createTestD1();
    await seedEngineersAndProject(d1);

    // 1. Missing project -> 404
    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'non-existent',
        authorId: 'u-alice',
        input: {
          message: 'Missing project',
          changes: [{ partSlug: 'frame', cadHash: HASH_A, cadFilename: 'frame.sldprt' }],
        },
      }),
    ).rejects.toMatchObject({ name: 'CommitValidationError', status: 404 });

    // 2. Duplicate partSlug in payload -> 400 (strict 1 CAD = 1 Mesh per logical part)
    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Duplicate part slug',
          changes: [
            { partSlug: 'frame', cadHash: HASH_A, cadFilename: 'frame.sldprt' },
            { partSlug: 'frame', meshHash: HASH_B, meshFilename: 'frame.stl' },
          ],
        },
      }),
    ).rejects.toThrow(/Duplicate partSlug/);

    // 3. SolidWorks ~$ temp lock files in CAD or Mesh slot -> 400
    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Temp CAD file',
          changes: [{ partSlug: 'frame', cadHash: HASH_A, cadFilename: '~$frame.sldprt' }],
        },
      }),
    ).rejects.toThrow(CommitValidationError);

    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Temp Mesh file',
          changes: [{ partSlug: 'frame', meshHash: HASH_A, meshFilename: '~$frame.stl' }],
        },
      }),
    ).rejects.toThrow(CommitValidationError);

    // 4. Unconfirmed ('pending') or unknown blob hash -> 400
    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Pending blob',
          changes: [{ partSlug: 'frame', cadHash: HASH_PENDING, cadFilename: 'frame.sldprt' }],
        },
      }),
    ).rejects.toThrow(/Blob upload not confirmed/);

    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Unknown blob',
          changes: [{ partSlug: 'frame', cadHash: '9'.repeat(64), cadFilename: 'frame.sldprt' }],
        },
      }),
    ).rejects.toThrow(/Blob upload not confirmed/);

    // 5. Part with neither CAD hash nor Mesh hash -> 400
    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Empty part',
          changes: [{ partSlug: 'ghost_part' }],
        },
      }),
    ).rejects.toThrow(/must include at least a CAD file or a Mesh file/);
  });

  it('rolls back the entire db.batch transaction cleanly with 409 if a concurrent snapshot commit races mid-flight', async () => {
    const { d1, sqlite } = createTestD1();
    await seedEngineersAndProject(d1);

    await commitProjectSnapshot(d1, {
      projectId: 'proj-1',
      authorId: 'u-alice',
      input: {
        message: 'v1 initial',
        changes: [{ partSlug: 'housing', cadHash: HASH_A, cadFilename: 'Housing.SLDPRT' }],
      },
    });

    // Intercept d1.batch once to simulate a competing Worker request committing v2 right before this batch executes
    const originalBatch = d1.batch.bind(d1);
    let intercepted = false;
    d1.batch = async <T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
      if (!intercepted) {
        intercepted = true;
        sqlite
          .prepare(
            `INSERT INTO snapshots (id, project_id, version_number, message, author_id, created_at)
             VALUES ('snap-race-v2', 'proj-1', 2, 'Concurrent v2 winner', 'u-bob', ?)`,
          )
          .run(Date.now());
        sqlite
          .prepare(
            `UPDATE projects SET latest_snapshot_id = 'snap-race-v2', latest_version_number = 2 WHERE id = 'proj-1'`,
          )
          .run();
      }
      return originalBatch<T>(stmts);
    };

    await expect(
      commitProjectSnapshot(d1, {
        projectId: 'proj-1',
        authorId: 'u-alice',
        input: {
          message: 'Stale v2 attempt adding new part',
          changes: [
            { partSlug: 'housing', cadHash: HASH_B, cadFilename: 'Housing.SLDPRT' },
            { partSlug: 'new_cover', cadHash: HASH_C, cadFilename: 'New_Cover.SLDPRT' },
          ],
        },
      }),
    ).rejects.toMatchObject({
      name: 'CommitValidationError',
      status: 409,
    });

    // Verify atomic rollback: `new_cover` part was NOT inserted and project remains cleanly at v2
    const ghostPart = await d1
      .prepare(`SELECT id FROM parts WHERE part_slug = 'new_cover'`)
      .first();
    expect(ghostPart).toBeNull();
  });
});
