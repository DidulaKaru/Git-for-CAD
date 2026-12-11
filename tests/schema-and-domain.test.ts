import { describe, expect, it } from 'vitest';
import {
  classifyFileSlot,
  ConfirmBlobsRequestSchema,
  CreatePartSchema,
  CreateProjectSchema,
  CreateSnapshotCommitSchema,
  derivePartSlug,
  derivePartState,
  ForceUnlockSchema,
  getFileExtension,
  isPartPrintableInPack,
  isSolidWorksAssembly,
  isSolidWorksTempFile,
  LockAcquireSchema,
  PresignUploadRequestSchema,
  Sha256Schema,
} from '@shared/schemas';
import { createTestD1 } from './helpers/test-env';

const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);

describe('Sprint 1 Domain Rules: SolidWorks File Quirks & Canonical Part Slugs', () => {
  it('identifies and ignores SolidWorks ~$ temporary lock files across Windows and POSIX paths', () => {
    expect(isSolidWorksTempFile('~$chassis.sldprt')).toBe(true);
    expect(isSolidWorksTempFile('~$Top_Assembly.SLDASM')).toBe(true);
    expect(isSolidWorksTempFile('C:\\Users\\Engineer\\CAD\\~$bracket.sldprt')).toBe(true);
    expect(isSolidWorksTempFile('/mnt/vault/rover/~$wheel_hub.step')).toBe(true);

    // Must never classify a temp lock file into either CAD or Mesh slot
    expect(classifyFileSlot('~$chassis.sldprt')).toBeNull();
    expect(classifyFileSlot('C:\\CAD\\~$chassis.stl')).toBeNull();

    // Legitimate files containing ~ elsewhere are allowed
    expect(isSolidWorksTempFile('chassis~backup.sldprt')).toBe(false);
    expect(isSolidWorksTempFile('Chassis_Main.SLDPRT')).toBe(false);
  });

  it('classifies supported CAD (.sldprt, .sldasm, .step, .stp) and Mesh (.stl, .3mf) extensions case-insensitively', () => {
    expect(classifyFileSlot('Motor_Mount.SLDPRT')).toBe('cad');
    expect(classifyFileSlot('Drivetrain.sldasm')).toBe('cad');
    expect(classifyFileSlot('NEMA17_Stepper.STEP')).toBe('cad');
    expect(classifyFileSlot('Bearing_608.stp')).toBe('cad');

    expect(classifyFileSlot('Motor_Mount.STL')).toBe('mesh');
    expect(classifyFileSlot('Motor_Mount.3mf')).toBe('mesh');

    expect(classifyFileSlot('print_plate.gcode')).toBeNull();
    expect(classifyFileSlot('notes.txt')).toBeNull();
    expect(classifyFileSlot('README')).toBeNull();
    expect(getFileExtension('README')).toBe('');
  });

  it('detects SolidWorks assemblies (.sldasm) accurately regardless of case', () => {
    expect(isSolidWorksAssembly('Rover_Main.SLDASM')).toBe(true);
    expect(isSolidWorksAssembly('C:\\CAD\\SubAssy.sldasm')).toBe(true);
    expect(isSolidWorksAssembly('Rover_Main.SLDPRT')).toBe(false);
    expect(isSolidWorksAssembly('Rover_Main.step')).toBe(false);
  });

  it('derives stable canonical part_slug identifiers without appending version suffixes', () => {
    expect(derivePartSlug('Chassis_Main.SLDPRT')).toBe('chassis_main');
    expect(derivePartSlug('C:\\Projects\\Rover\\608-2RS.Bearing.STEP')).toBe('608-2rs.bearing');
    expect(derivePartSlug('  Arm Bracket Left (Rev A).stl  ')).toBe('arm_bracket_left_rev_a');
  });
});

describe('Sprint 1 Two-Slot State Machine & Print Pack Eligibility', () => {
  it('resolves requiresMesh === false parts (.sldasm & reference .step) to SYNCED when CAD exists and excludes from Print Pack', () => {
    const assemblyState = {
      requiresMesh: false,
      cadHash: HASH_1,
      meshHash: null,
      cadVersion: 1,
      meshVersion: null,
    };
    expect(derivePartState(assemblyState)).toBe('SYNCED');
    expect(isPartPrintableInPack(assemblyState)).toBe(false);

    // Even if a mesh hash happens to exist on a reference part toggled to requiresMesh = false,
    // it must remain excluded from Print Pack downloads.
    const referenceWithOldMesh = {
      requiresMesh: false,
      cadHash: HASH_2,
      meshHash: HASH_1,
      cadVersion: 3,
      meshVersion: 1,
    };
    expect(derivePartState(referenceWithOldMesh)).toBe('SYNCED');
    expect(isPartPrintableInPack(referenceWithOldMesh)).toBe(false);

    const emptyNonMeshPart = {
      requiresMesh: false,
      cadHash: null,
      meshHash: null,
      cadVersion: null,
      meshVersion: null,
    };
    expect(derivePartState(emptyNonMeshPart)).toBe('EMPTY');
    expect(isPartPrintableInPack(emptyNonMeshPart)).toBe(false);
  });

  it('evaluates SYNCED, CAD_AHEAD, MESH_ONLY, and EMPTY accurately when requiresMesh === true', () => {
    // CAD only -> CAD_AHEAD (blocked from print pack)
    const cadOnly = {
      requiresMesh: true,
      cadHash: HASH_1,
      meshHash: null,
      cadVersion: 1,
      meshVersion: null,
    };
    expect(derivePartState(cadOnly)).toBe('CAD_AHEAD');
    expect(isPartPrintableInPack(cadOnly)).toBe(false);

    // CAD updated in v2 while Mesh remained at v1 -> CAD_AHEAD (blocked from print pack)
    const cadUpdatedMeshStale = {
      requiresMesh: true,
      cadHash: HASH_2,
      meshHash: HASH_1,
      cadVersion: 2,
      meshVersion: 1,
    };
    expect(derivePartState(cadUpdatedMeshStale)).toBe('CAD_AHEAD');
    expect(isPartPrintableInPack(cadUpdatedMeshStale)).toBe(false);

    // CAD and Mesh both updated in v2 -> SYNCED (printable)
    const bothAtV2 = {
      requiresMesh: true,
      cadHash: HASH_2,
      meshHash: HASH_2,
      cadVersion: 2,
      meshVersion: 2,
    };
    expect(derivePartState(bothAtV2)).toBe('SYNCED');
    expect(isPartPrintableInPack(bothAtV2)).toBe(true);

    // Mesh re-exported with finer tessellation in v3 while CAD stayed at v2 -> SYNCED (printable)
    const meshNewerThanCad = {
      requiresMesh: true,
      cadHash: HASH_2,
      meshHash: HASH_1,
      cadVersion: 2,
      meshVersion: 3,
    };
    expect(derivePartState(meshNewerThanCad)).toBe('SYNCED');
    expect(isPartPrintableInPack(meshNewerThanCad)).toBe(true);

    // Imported STL/3MF without parametric CAD -> MESH_ONLY (printable)
    const meshOnly = {
      requiresMesh: true,
      cadHash: null,
      meshHash: HASH_1,
      cadVersion: null,
      meshVersion: 1,
    };
    expect(derivePartState(meshOnly)).toBe('MESH_ONLY');
    expect(isPartPrintableInPack(meshOnly)).toBe(true);

    // Empty registered slot -> EMPTY (not printable)
    const empty = {
      requiresMesh: true,
      cadHash: null,
      meshHash: null,
      cadVersion: null,
      meshVersion: null,
    };
    expect(derivePartState(empty)).toBe('EMPTY');
    expect(isPartPrintableInPack(empty)).toBe(false);
  });
});

describe('Sprint 1 Zod RPC Validation Schemas', () => {
  it('enforces strict lowercase 64-hex SHA-256 hashes', () => {
    expect(Sha256Schema.safeParse('a0b1c2d3'.repeat(8)).success).toBe(true);
    expect(Sha256Schema.safeParse('A0B1C2D3'.repeat(8)).success).toBe(false);
    expect(Sha256Schema.safeParse('abc123').success).toBe(false);
    expect(Sha256Schema.safeParse('g'.repeat(64)).success).toBe(false);
  });

  it('validates project, part, lock, presign, confirm, and commit schemas', () => {
    expect(
      CreateProjectSchema.safeParse({
        name: 'Hexapod Chassis',
        slug: 'hexapod-chassis',
        description: 'Carbon fiber plates + 3D printed servo brackets',
      }).success,
    ).toBe(true);
    expect(CreateProjectSchema.safeParse({ name: 'A' }).success).toBe(false);
    expect(
      CreateProjectSchema.safeParse({ name: 'Valid Name', slug: 'Invalid_Slug!' }).success,
    ).toBe(false);

    expect(CreatePartSchema.safeParse({ partSlug: 'servo_horn_v1' }).success).toBe(true);
    expect(CreatePartSchema.safeParse({ partSlug: 'Bad Slug/Path' }).success).toBe(false);

    expect(LockAcquireSchema.safeParse({ partIds: [] }).success).toBe(false);
    expect(LockAcquireSchema.safeParse({ partIds: ['part-1', 'part-2'] }).success).toBe(true);
    expect(
      ForceUnlockSchema.safeParse({ partId: 'part-1', expectedLockVersion: 0 }).success,
    ).toBe(false);
    expect(
      ForceUnlockSchema.safeParse({ partId: 'part-1', expectedLockVersion: 3 }).success,
    ).toBe(true);

    // Presign schema caps individual file size at 2GB and defaults contentType
    const presignValid = PresignUploadRequestSchema.safeParse({
      files: [{ sha256: HASH_1, filename: 'frame.sldprt', sizeBytes: 1024 }],
    });
    expect(presignValid.success).toBe(true);
    if (presignValid.success) {
      expect(presignValid.data.files[0].contentType).toBe('application/octet-stream');
    }

    expect(
      PresignUploadRequestSchema.safeParse({
        files: [{ sha256: HASH_1, filename: 'huge.stl', sizeBytes: 3 * 1024 * 1024 * 1024 }],
      }).success,
    ).toBe(false);

    expect(ConfirmBlobsRequestSchema.safeParse({ hashes: [] }).success).toBe(false);
    expect(ConfirmBlobsRequestSchema.safeParse({ hashes: [HASH_1] }).success).toBe(true);

    expect(
      CreateSnapshotCommitSchema.safeParse({
        message: '   ',
        changes: [{ partSlug: 'frame', cadHash: HASH_1 }],
      }).success,
    ).toBe(false);
    expect(
      CreateSnapshotCommitSchema.safeParse({
        message: 'Initial commit',
        changes: [],
      }).success,
    ).toBe(false);
  });
});

describe('Sprint 1 Drizzle D1 Migration & Schema Invariants', () => {
  it('applies 0000_sad_moon_knight.sql cleanly, enforces FK rules, and omits part quantity columns', () => {
    const { sqlite } = createTestD1();

    const tables = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
      .all() as Array<{ name: string }>;
    const tableNames = tables.map((t) => t.name);

    expect(tableNames).toEqual(
      expect.arrayContaining([
        'accounts',
        'blobs',
        'locks',
        'parts',
        'projects',
        'sessions',
        'snapshot_manifests',
        'snapshots',
        'users',
        'verifications',
      ]),
    );

    // Domain Scope Invariant (AGENTS.md Rule 2): NEVER store part print quantities
    const partCols = (sqlite.prepare(`PRAGMA table_info('parts')`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    const manifestCols = (
      sqlite.prepare(`PRAGMA table_info('snapshot_manifests')`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(partCols).not.toContain('quantity');
    expect(partCols).not.toContain('print_quantity');
    expect(manifestCols).not.toContain('quantity');
    expect(manifestCols).not.toContain('print_quantity');

    // Locks table must NOT have an expires_at column (AGENTS.md Rule 1: locks NEVER auto-expire)
    const lockCols = (sqlite.prepare(`PRAGMA table_info('locks')`).all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(lockCols).not.toContain('expires_at');
    expect(lockCols).toEqual(
      expect.arrayContaining([
        'part_id',
        'project_id',
        'locked_by_id',
        'locked_at',
        'note',
        'lock_version',
      ]),
    );

    // Foreign-key RESTRICT prevents deleting a blob referenced by an immutable snapshot manifest
    const now = Date.now();
    sqlite
      .prepare(`INSERT INTO users (id, name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run('u1', 'Ada', 'ada@cad.dev', now, now);
    sqlite
      .prepare(`INSERT INTO blobs (sha256, size_bytes, extension, status, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(HASH_1, 512, '.stl', 'uploaded', now);
    sqlite
      .prepare(
        `INSERT INTO projects (id, slug, name, created_by_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('p1', 'demo', 'Demo', 'u1', now, now);
    sqlite
      .prepare(`INSERT INTO parts (id, project_id, part_slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run('pt1', 'p1', 'bracket', now, now);
    sqlite
      .prepare(
        `INSERT INTO snapshots (id, project_id, version_number, message, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('s1', 'p1', 1, 'v1', 'u1', now);
    sqlite
      .prepare(
        `INSERT INTO snapshot_manifests (id, snapshot_id, part_id, mesh_hash, mesh_version) VALUES (?, ?, ?, ?, ?)`,
      )
      .run('sm1', 's1', 'pt1', HASH_1, 1);

    // Verify default role = 'member' and default requires_mesh = 1 (true)
    const userRow = sqlite.prepare(`SELECT role FROM users WHERE id = 'u1'`).get() as {
      role: string;
    };
    const partRow = sqlite.prepare(`SELECT requires_mesh FROM parts WHERE id = 'pt1'`).get() as {
      requires_mesh: number;
    };
    expect(userRow.role).toBe('member');
    expect(partRow.requires_mesh).toBe(1);

    expect(() => {
      sqlite.prepare(`DELETE FROM blobs WHERE sha256 = ?`).run(HASH_1);
    }).toThrow(/FOREIGN KEY/i);
  });
});
