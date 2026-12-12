import { describe, expect, it } from 'vitest';
import {
  classifyLocalDirectoryEntry,
  classifySyncNoiseFile,
  type SyncDeltaPlanResponse,
  type SyncManifestResponse,
  type SyncPresignPullResponse,
} from '@shared/schemas';
import app from '@worker/index';
import { createTestD1, createTestEnv, signUpTestUser } from './helpers/test-env';

function makeSha256(tag: string): string {
  const hexTag = Array.from(tag)
    .map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('');
  return hexTag.padEnd(64, '0').slice(0, 64);
}

async function seedUploadedBlob(
  d1: D1Database,
  params: {
    sha256: string;
    sizeBytes: number;
    extension: string;
    userId: string;
    contentType?: string;
  },
): Promise<void> {
  await d1
    .prepare(
      `INSERT OR REPLACE INTO blobs (
         sha256, size_bytes, content_type, extension, status, uploaded_by_id, created_at
       ) VALUES (?1, ?2, ?3, ?4, 'uploaded', ?5, ?6)`,
    )
    .bind(
      params.sha256,
      params.sizeBytes,
      params.contentType ?? 'application/octet-stream',
      params.extension,
      params.userId,
      Date.now(),
    )
    .run();
}

describe('Sprint 4 — SolidWorks Noise Filtering & Local Directory Classification', () => {
  it('classifies SolidWorks temp locks, thumbnail/preview noise, backup/journal noise, and unsupported extensions', () => {
    const tempLocks = [
      '~$chassis.sldprt',
      '~$Top_Assy.SLDASM',
      'C:\\CAD\\~$bracket.sldprt',
      'chassis.swp',
      'chassis.swo',
      'chassis.sldprt~',
    ];
    for (const filename of tempLocks) {
      expect(classifySyncNoiseFile(filename)).toBe('SOLIDWORKS_TEMP_LOCK');
      const entry = classifyLocalDirectoryEntry(filename);
      expect(entry.kind).toBe('ignored');
      if (entry.kind === 'ignored') {
        expect(entry.reason).toBe('SOLIDWORKS_TEMP_LOCK');
      }
    }

    const thumbnailNoise = [
      'Thumbs.db',
      'ehthumbs.db',
      'Desktop.ini',
      '.DS_Store',
      '._chassis.sldprt',
      'preview.png',
      'render.bmp',
      'thumb.jpg',
    ];
    for (const filename of thumbnailNoise) {
      expect(classifySyncNoiseFile(filename)).toBe('THUMBNAIL_OR_PREVIEW_NOISE');
      const entry = classifyLocalDirectoryEntry(filename);
      expect(entry.kind).toBe('ignored');
      if (entry.kind === 'ignored') {
        expect(entry.reason).toBe('THUMBNAIL_OR_PREVIEW_NOISE');
      }
    }

    const backupAndJournalNoise = [
      'swxJRNL.swj',
      'chassis.bak',
      'save.tmp',
      'crash.err',
      'session.log',
    ];
    for (const filename of backupAndJournalNoise) {
      expect(classifySyncNoiseFile(filename)).toBe('BACKUP_OR_JOURNAL_NOISE');
      const entry = classifyLocalDirectoryEntry(filename);
      expect(entry.kind).toBe('ignored');
      if (entry.kind === 'ignored') {
        expect(entry.reason).toBe('BACKUP_OR_JOURNAL_NOISE');
      }
    }

    const unsupported = ['plate.gcode', 'release.zip', 'notes.txt'];
    for (const filename of unsupported) {
      expect(classifySyncNoiseFile(filename)).toBeNull();
      const entry = classifyLocalDirectoryEntry(filename);
      expect(entry).toEqual({
        kind: 'ignored',
        filename,
        reason: 'UNSUPPORTED_EXTENSION',
      });
    }
  });

  it('classifies valid CAD and Mesh extensions into canonical part-slot entries and marks .sldasm as requiresMesh=false', () => {
    const standardCases = [
      { filename: 'Chassis.SLDPRT', slug: 'chassis', slot: 'cad' as const },
      { filename: 'Motor_Mount.step', slug: 'motor_mount', slot: 'cad' as const },
      { filename: 'Gear_Hub.stp', slug: 'gear_hub', slot: 'cad' as const },
      { filename: 'Chassis.stl', slug: 'chassis', slot: 'mesh' as const },
      { filename: 'Shroud.3mf', slug: 'shroud', slot: 'mesh' as const },
    ];

    for (const tc of standardCases) {
      expect(classifySyncNoiseFile(tc.filename)).toBeNull();
      const entry = classifyLocalDirectoryEntry(tc.filename);
      expect(entry).toEqual({
        kind: 'part-slot',
        filename: tc.filename,
        partSlug: tc.slug,
        slot: tc.slot,
        isAssembly: false,
        defaultRequiresMesh: true,
      });
    }

    const assemblyEntry = classifyLocalDirectoryEntry('Rover_Assy.SLDASM');
    expect(assemblyEntry).toEqual({
      kind: 'part-slot',
      filename: 'Rover_Assy.SLDASM',
      partSlug: 'rover_assy',
      slot: 'cad',
      isAssembly: true,
      defaultRequiresMesh: false,
    });
  });
});

describe('Sprint 4 — Worker HTTP E2E: Local Sync Manifest, Delta Plan & Presign Pull', () => {
  it('enforces 401 auth, 404 unknown project/snapshot/part-slot, and 503 when R2 is unconfigured', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    // 401 unauthenticated across all three sync endpoints
    const unauthManifest = await app.fetch(
      new Request('http://localhost:5173/api/projects/rover/sync/manifest'),
      env,
    );
    expect(unauthManifest.status).toBe(401);

    const unauthDelta = await app.fetch(
      new Request('http://localhost:5173/api/projects/rover/sync/delta-plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localFiles: [] }),
      }),
      env,
    );
    expect(unauthDelta.status).toBe(401);

    const unauthPull = await app.fetch(
      new Request('http://localhost:5173/api/projects/rover/sync/presign-pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(unauthPull.status).toBe(401);

    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Grace Hopper',
      email: 'grace@gitforcad.dev',
    });

    // 404 on unknown project
    const missingProjManifest = await app.fetch(
      new Request('http://localhost:5173/api/projects/does-not-exist/sync/manifest', {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(missingProjManifest.status).toBe(404);

    const missingProjDelta = await app.fetch(
      new Request('http://localhost:5173/api/projects/does-not-exist/sync/delta-plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ localFiles: [] }),
      }),
      env,
    );
    expect(missingProjDelta.status).toBe(404);

    const missingProjPull = await app.fetch(
      new Request('http://localhost:5173/api/projects/does-not-exist/sync/presign-pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(missingProjPull.status).toBe(404);

    // Create a project and commit v1
    const createProjRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Sync Guards Vault', slug: 'sync-guards-vault' }),
      }),
      env,
    );
    expect(createProjRes.status).toBe(201);
    const { project } = (await createProjRes.json()) as {
      project: { id: string; slug: string };
    };

    // presign-pull on empty v0 project returns 404
    const emptyPullRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(emptyPullRes.status).toBe(404);

    const hashCad = makeSha256('guard-bracket-cad-v1');
    await seedUploadedBlob(d1, {
      sha256: hashCad,
      sizeBytes: 42_000,
      extension: '.sldprt',
      userId,
    });

    const commitRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v1 bracket',
          changes: [{ partSlug: 'bracket', cadHash: hashCad, cadFilename: 'Bracket.SLDPRT' }],
        }),
      }),
      env,
    );
    expect(commitRes.status).toBe(201);

    // 404 on unknown snapshotId for manifest and presign-pull
    const badSnapManifest = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/sync/manifest?snapshotId=nonexistent-snap`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(badSnapManifest.status).toBe(404);

    const badSnapPull = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ snapshotId: 'nonexistent-snap' }),
      }),
      env,
    );
    expect(badSnapPull.status).toBe(404);

    // 404 on non-existent (partId, slot) on presign-pull
    const projDetailRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    const projDetail = (await projDetailRes.json()) as {
      parts: Array<{ id: string; partSlug: string }>;
    };
    const bracketId = projDetail.parts[0].id;

    const missingSlotPull = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          items: [{ partId: bracketId, slot: 'mesh' }],
        }),
      }),
      env,
    );
    expect(missingSlotPull.status).toBe(404);

    const missingPartPull = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          items: [{ partId: 'unknown-part-id', slot: 'cad' }],
        }),
      }),
      env,
    );
    expect(missingPartPull.status).toBe(404);

    // 503 when R2 credentials are missing
    const noR2Env = createTestEnv(d1, {
      R2_ACCOUNT_ID: undefined,
      R2_ENDPOINT: undefined,
      R2_BUCKET_NAME: undefined,
      R2_ACCESS_KEY_ID: undefined,
      R2_SECRET_ACCESS_KEY: undefined,
    });
    const r2MissingRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({}),
      }),
      noR2Env,
    );
    expect(r2MissingRes.status).toBe(503);
  });

  it('handles empty v0 projects cleanly on /sync/manifest and /sync/delta-plan', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const { cookie } = await signUpTestUser(env, {
      name: 'Ada Lovelace',
      email: 'ada@gitforcad.dev',
    });

    const createProjRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Fresh Rover', slug: 'fresh-rover' }),
      }),
      env,
    );
    expect(createProjRes.status).toBe(201);
    const { project } = (await createProjRes.json()) as {
      project: { id: string; slug: string };
    };

    const manifestRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/manifest`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as SyncManifestResponse;
    expect(manifest).toEqual({
      projectId: project.id,
      projectSlug: 'fresh-rover',
      snapshotId: null,
      versionNumber: 0,
      entries: [],
    });

    const deltaRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/delta-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          localFiles: [
            {
              filename: 'Chassis.SLDPRT',
              sha256: makeSha256('v0-chassis-cad'),
              sizeBytes: 120_000,
            },
            {
              filename: 'Chassis.stl',
              sha256: makeSha256('v0-chassis-mesh'),
              sizeBytes: 85_000,
            },
            {
              filename: 'Rover_Assy.SLDASM',
              sha256: makeSha256('v0-rover-assy'),
              sizeBytes: 54_000,
            },
            {
              filename: '~$Chassis.SLDPRT',
              sha256: makeSha256('v0-noise-lock'),
              sizeBytes: 128,
            },
          ],
        }),
      }),
      env,
    );
    expect(deltaRes.status).toBe(200);
    const plan = (await deltaRes.json()) as SyncDeltaPlanResponse;

    expect(plan.headSnapshotId).toBeNull();
    expect(plan.headVersionNumber).toBe(0);
    expect(plan.inSyncCount).toBe(0);
    expect(plan.toPull).toEqual([]);
    expect(plan.hasLockConflicts).toBe(false);
    expect(plan.cardinalityConflicts).toEqual([]);
    expect(plan.ignoredFiles).toEqual([
      { filename: '~$Chassis.SLDPRT', reason: 'SOLIDWORKS_TEMP_LOCK' },
    ]);

    expect(plan.toPush).toHaveLength(2);
    const chassis = plan.toPush.find((p) => p.partSlug === 'chassis')!;
    const assy = plan.toPush.find((p) => p.partSlug === 'rover_assy')!;

    expect(chassis.isNewPart).toBe(true);
    expect(chassis.requiresMesh).toBe(true);
    expect(chassis.isAssembly).toBe(false);
    expect(chassis.cad?.changed).toBe(true);
    expect(chassis.mesh?.changed).toBe(true);

    expect(assy.isNewPart).toBe(true);
    expect(assy.requiresMesh).toBe(false);
    expect(assy.isAssembly).toBe(true);
    expect(assy.cad?.changed).toBe(true);
    expect(assy.mesh).toBeNull();
  });

  it('reconciles multi-engineer delta plans (locks, cardinality conflicts, noise, missing local pulls) and presigns canonical R2 pull URLs', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const alice = await signUpTestUser(env, {
      name: 'Alice Designer',
      email: 'alice@gitforcad.dev',
    });
    const bob = await signUpTestUser(env, {
      name: 'Bob Mechanical',
      email: 'bob@gitforcad.dev',
    });

    // Alice creates project
    const createProjRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ name: 'Mars Rover MK5', slug: 'mars-rover-mk5' }),
      }),
      env,
    );
    expect(createProjRes.status).toBe(201);
    const { project } = (await createProjRes.json()) as {
      project: { id: string; slug: string };
    };

    const CHASSIS_CAD_V1 = makeSha256('chassis-cad-v1');
    const CHASSIS_MESH_V1 = makeSha256('chassis-mesh-v1');
    const ASSY_CAD_V1 = makeSha256('rover-assy-v1');
    const WHEEL_CAD_V1 = makeSha256('wheel-cad-v1');

    const CHASSIS_CAD_V2 = makeSha256('chassis-cad-v2-edited');
    const WHEEL_CAD_V2 = makeSha256('wheel-cad-v2-edited');
    const ARM_SLDPRT = makeSha256('arm-sldprt');
    const ARM_STEP = makeSha256('arm-step');

    await Promise.all([
      seedUploadedBlob(d1, {
        sha256: CHASSIS_CAD_V1,
        sizeBytes: 240_000,
        extension: '.sldprt',
        userId: alice.userId,
      }),
      seedUploadedBlob(d1, {
        sha256: CHASSIS_MESH_V1,
        sizeBytes: 180_000,
        extension: '.stl',
        userId: alice.userId,
      }),
      seedUploadedBlob(d1, {
        sha256: ASSY_CAD_V1,
        sizeBytes: 62_000,
        extension: '.sldasm',
        userId: alice.userId,
      }),
      seedUploadedBlob(d1, {
        sha256: WHEEL_CAD_V1,
        sizeBytes: 95_000,
        extension: '.sldprt',
        userId: alice.userId,
      }),
    ]);

    // Alice commits v1 with chassis (CAD+Mesh), rover_assy (.SLDASM), and wheel (CAD)
    const commitV1Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          message: 'Initial rover baseline v1',
          changes: [
            {
              partSlug: 'chassis',
              cadHash: CHASSIS_CAD_V1,
              cadFilename: 'Chassis.SLDPRT',
              meshHash: CHASSIS_MESH_V1,
              meshFilename: 'Chassis.stl',
            },
            {
              partSlug: 'rover_assy',
              cadHash: ASSY_CAD_V1,
              cadFilename: 'Rover_Assy.SLDASM',
            },
            {
              partSlug: 'wheel',
              cadHash: WHEEL_CAD_V1,
              cadFilename: 'Wheel.SLDPRT',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV1Res.status).toBe(201);
    const { commit: v1Commit } = (await commitV1Res.json()) as {
      commit: { snapshotId: string; versionNumber: number };
    };
    expect(v1Commit.versionNumber).toBe(1);

    // Fetch manifest to get partIds and confirm canonical filenames & assembly flags
    const manifestRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/manifest`, {
        headers: { Cookie: alice.cookie },
      }),
      env,
    );
    expect(manifestRes.status).toBe(200);
    const manifest = (await manifestRes.json()) as SyncManifestResponse;
    expect(manifest.versionNumber).toBe(1);
    expect(manifest.snapshotId).toBe(v1Commit.snapshotId);
    expect(manifest.entries).toHaveLength(4);

    const wheelEntry = manifest.entries.find((e) => e.partSlug === 'wheel' && e.slot === 'cad')!;
    const chassisCadEntry = manifest.entries.find(
      (e) => e.partSlug === 'chassis' && e.slot === 'cad',
    )!;
    const assyEntry = manifest.entries.find(
      (e) => e.partSlug === 'rover_assy' && e.slot === 'cad',
    )!;
    expect(assyEntry.requiresMesh).toBe(false);
    expect(assyEntry.isAssembly).toBe(true);
    expect(assyEntry.filename).toBe('Rover_Assy.SLDASM');

    // Bob checks out wheel
    const lockRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/locks/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
        body: JSON.stringify({
          partIds: [wheelEntry.partId],
          note: 'Redesigning wheel spokes',
        }),
      }),
      env,
    );
    expect(lockRes.status).toBe(200);

    // Alice runs delta-plan with mixed local state
    const deltaRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/delta-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          localFiles: [
            // Unchanged assembly
            { filename: 'Rover_Assy.SLDASM', sha256: ASSY_CAD_V1, sizeBytes: 62_000 },
            // Modified CAD + unchanged mesh
            { filename: 'Chassis.SLDPRT', sha256: CHASSIS_CAD_V2, sizeBytes: 251_000 },
            { filename: 'Chassis.stl', sha256: CHASSIS_MESH_V1, sizeBytes: 180_000 },
            // Modified wheel (locked by Bob!)
            { filename: 'Wheel.SLDPRT', sha256: WHEEL_CAD_V2, sizeBytes: 98_000 },
            // 1:1 cardinality conflict on arm CAD slot
            { filename: 'Arm.SLDPRT', sha256: ARM_SLDPRT, sizeBytes: 40_000 },
            { filename: 'Arm.step', sha256: ARM_STEP, sizeBytes: 45_000 },
            // SolidWorks & OS noise files
            { filename: '~$Chassis.SLDPRT', sha256: makeSha256('noise-1'), sizeBytes: 162 },
            { filename: 'Thumbs.db', sha256: makeSha256('noise-2'), sizeBytes: 4_096 },
            { filename: 'preview.png', sha256: makeSha256('noise-3'), sizeBytes: 12_000 },
            { filename: 'swxJRNL.swj', sha256: makeSha256('noise-4'), sizeBytes: 2_048 },
          ],
        }),
      }),
      env,
    );
    expect(deltaRes.status).toBe(200);
    const plan = (await deltaRes.json()) as SyncDeltaPlanResponse;

    expect(plan.headSnapshotId).toBe(v1Commit.snapshotId);
    expect(plan.headVersionNumber).toBe(1);
    // Rover_Assy.SLDASM (unchanged) + Chassis.stl (unchanged) = 2 inSync slots
    expect(plan.inSyncCount).toBe(2);
    expect(plan.hasLockConflicts).toBe(true);
    expect(plan.toPull).toEqual([]);

    // Noise files actively placed in ignoredFiles
    expect(plan.ignoredFiles).toEqual([
      { filename: '~$Chassis.SLDPRT', reason: 'SOLIDWORKS_TEMP_LOCK' },
      { filename: 'Thumbs.db', reason: 'THUMBNAIL_OR_PREVIEW_NOISE' },
      { filename: 'preview.png', reason: 'THUMBNAIL_OR_PREVIEW_NOISE' },
      { filename: 'swxJRNL.swj', reason: 'BACKUP_OR_JOURNAL_NOISE' },
    ]);

    // Arm quarantined in cardinalityConflicts and excluded from toPush
    expect(plan.cardinalityConflicts).toEqual([
      {
        partSlug: 'arm',
        slot: 'cad',
        filenames: ['Arm.SLDPRT', 'Arm.step'],
      },
    ]);
    expect(plan.toPush.find((p) => p.partSlug === 'arm')).toBeUndefined();
    expect(plan.toPush.find((p) => p.partSlug === 'rover_assy')).toBeUndefined();

    // Only chassis & wheel appear in toPush
    expect(plan.toPush).toHaveLength(2);
    const chassisPush = plan.toPush.find((p) => p.partSlug === 'chassis')!;
    expect(chassisPush.existingPartId).toBe(chassisCadEntry.partId);
    expect(chassisPush.isNewPart).toBe(false);
    expect(chassisPush.lockedByOther).toBeNull();
    expect(chassisPush.cad).toEqual({
      filename: 'Chassis.SLDPRT',
      sha256: CHASSIS_CAD_V2,
      sizeBytes: 251_000,
      changed: true,
    });
    expect(chassisPush.mesh).toEqual({
      filename: 'Chassis.stl',
      sha256: CHASSIS_MESH_V1,
      sizeBytes: 180_000,
      changed: false,
    });

    const wheelPush = plan.toPush.find((p) => p.partSlug === 'wheel')!;
    expect(wheelPush.existingPartId).toBe(wheelEntry.partId);
    expect(wheelPush.lockedByOther).toEqual({
      lockedById: bob.userId,
      lockedByName: 'Bob Mechanical',
    });
    expect(wheelPush.cad?.changed).toBe(true);

    // Omitting Rover_Assy.SLDASM from localFiles surfaces it in toPull with canonical filename
    const missingAssyDeltaRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/delta-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          localFiles: [
            { filename: 'Chassis.SLDPRT', sha256: CHASSIS_CAD_V1, sizeBytes: 240_000 },
            { filename: 'Chassis.stl', sha256: CHASSIS_MESH_V1, sizeBytes: 180_000 },
            { filename: 'Wheel.SLDPRT', sha256: WHEEL_CAD_V1, sizeBytes: 95_000 },
          ],
        }),
      }),
      env,
    );
    expect(missingAssyDeltaRes.status).toBe(200);
    const missingAssyPlan = (await missingAssyDeltaRes.json()) as SyncDeltaPlanResponse;
    expect(missingAssyPlan.toPush).toEqual([]);
    expect(missingAssyPlan.inSyncCount).toBe(3);
    expect(missingAssyPlan.toPull).toEqual([
      {
        partId: assyEntry.partId,
        partSlug: 'rover_assy',
        slot: 'cad',
        filename: 'Rover_Assy.SLDASM',
        remoteSha256: ASSY_CAD_V1,
        localSha256: null,
        sizeBytes: 62_000,
        slotVersion: 1,
        reason: 'MISSING_LOCALLY',
      },
    ]);

    // Full snapshot presign-pull returns all 4 canonical S3v4 R2 GET URLs
    const fullPullRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({}),
      }),
      env,
    );
    expect(fullPullRes.status).toBe(200);
    const fullPull = (await fullPullRes.json()) as SyncPresignPullResponse;
    expect(fullPull.snapshotId).toBe(v1Commit.snapshotId);
    expect(fullPull.versionNumber).toBe(1);
    expect(fullPull.files).toHaveLength(4);

    for (const file of fullPull.files) {
      const parsedUrl = new URL(file.downloadUrl);
      expect(parsedUrl.hostname).toBe('demoaccount123.r2.cloudflarestorage.com');
      expect(parsedUrl.pathname).toBe(`/git-for-cad-dev/blobs/${file.sha256}`);
      expect(parsedUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
      expect(parsedUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
      // Rule 4: exact canonical filename with zero version suffixes
      expect(parsedUrl.searchParams.get('response-content-disposition')).toBe(
        `attachment; filename="${file.filename}"`,
      );
      expect(file.filename).not.toMatch(/_v\d+\./i);
    }

    // Selective presign-pull for a single slot
    const selectivePullRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/sync/presign-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          items: [{ partId: assyEntry.partId, slot: 'cad' }],
        }),
      }),
      env,
    );
    expect(selectivePullRes.status).toBe(200);
    const selectivePull = (await selectivePullRes.json()) as SyncPresignPullResponse;
    expect(selectivePull.files).toHaveLength(1);
    expect(selectivePull.files[0].partId).toBe(assyEntry.partId);
    expect(selectivePull.files[0].slot).toBe('cad');
    expect(selectivePull.files[0].filename).toBe('Rover_Assy.SLDASM');
    expect(selectivePull.files[0].sha256).toBe(ASSY_CAD_V1);

    const selectiveUrl = new URL(selectivePull.files[0].downloadUrl);
    expect(selectiveUrl.pathname).toBe(`/git-for-cad-dev/blobs/${ASSY_CAD_V1}`);
    expect(selectiveUrl.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="Rover_Assy.SLDASM"',
    );
  });
});
