import { describe, expect, it } from 'vitest';
import {
  evaluateManifestReadiness,
  evaluatePartReadiness,
  type ManifestPartEvaluationInput,
  type ManifestReadinessSummary,
  type PrintPackResponse,
} from '@shared/schemas';
import type { PrintPackErrorPayload } from '@worker/db/print-pack';
import app from '@worker/index';
import { createTestD1, createTestEnv, signUpTestUser } from './helpers/test-env';

type ErrorBody = PrintPackErrorPayload;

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

describe('Sprint 2 — Shared Two-Slot State Engine & Manifest Readiness', () => {
  const HASH_CAD_V1 = makeSha256('cad-v1');
  const HASH_CAD_V2 = makeSha256('cad-v2');
  const HASH_MESH_V1 = makeSha256('mesh-v1');
  const HASH_MESH_V2 = makeSha256('mesh-v2');

  it('evaluates SYNCED, CAD_AHEAD (MISSING_MESH vs STALE_MESH), MESH_ONLY, and EMPTY accurately', () => {
    // 1. SYNCED (meshVersion === cadVersion)
    const syncedEqual = evaluatePartReadiness({
      id: 'part-chassis',
      partSlug: 'chassis_main',
      cadFilename: 'Chassis_Main.SLDPRT',
      meshFilename: 'Chassis_Main.stl',
      cadHash: HASH_CAD_V1,
      meshHash: HASH_MESH_V1,
      cadVersion: 1,
      meshVersion: 1,
      meshSizeBytes: 245_760,
      requiresMesh: true,
    });
    expect(syncedEqual).toMatchObject({
      partId: 'part-chassis',
      partSlug: 'chassis_main',
      state: 'SYNCED',
      requiresMesh: true,
      isAssembly: false,
      printableInPack: true,
      resolvedMeshFilename: 'Chassis_Main.stl',
      blockReason: null,
      exclusionReason: null,
    });

    // 2. SYNCED when mesh was re-exported in a later revision (meshVersion > cadVersion)
    //    and canonical fallback filename when meshFilename is null (never appends version suffix)
    const syncedNewerMesh = evaluatePartReadiness({
      id: 'part-bracket',
      partSlug: 'arm_bracket',
      cadFilename: 'Arm_Bracket.SLDPRT',
      meshFilename: null,
      cadHash: HASH_CAD_V1,
      meshHash: HASH_MESH_V2,
      cadVersion: 1,
      meshVersion: 2,
      meshSizeBytes: 64_000,
      requiresMesh: true,
    });
    expect(syncedNewerMesh.state).toBe('SYNCED');
    expect(syncedNewerMesh.printableInPack).toBe(true);
    expect(syncedNewerMesh.resolvedMeshFilename).toBe('arm_bracket.stl');
    expect(syncedNewerMesh.resolvedMeshFilename).not.toMatch(/v\d/i);

    // 3. CAD_AHEAD -> MISSING_MESH when meshHash is null
    const cadAheadMissing = evaluatePartReadiness({
      id: 'part-mount',
      partSlug: 'sensor_mount',
      cadFilename: 'Sensor_Mount.SLDPRT',
      meshFilename: null,
      cadHash: HASH_CAD_V1,
      meshHash: null,
      cadVersion: 1,
      meshVersion: null,
      meshSizeBytes: null,
      requiresMesh: true,
    });
    expect(cadAheadMissing).toMatchObject({
      state: 'CAD_AHEAD',
      printableInPack: false,
      blockReason: 'MISSING_MESH',
      exclusionReason: null,
      resolvedMeshFilename: null,
    });

    // 4. CAD_AHEAD -> STALE_MESH when cadVersion > meshVersion
    const cadAheadStale = evaluatePartReadiness({
      id: 'part-chassis',
      partSlug: 'chassis_main',
      cadFilename: 'Chassis_Main.SLDPRT',
      meshFilename: 'Chassis_Main.stl',
      cadHash: HASH_CAD_V2,
      meshHash: HASH_MESH_V1,
      cadVersion: 2,
      meshVersion: 1,
      meshSizeBytes: 245_760,
      requiresMesh: true,
    });
    expect(cadAheadStale).toMatchObject({
      state: 'CAD_AHEAD',
      printableInPack: false,
      blockReason: 'STALE_MESH',
      exclusionReason: null,
      resolvedMeshFilename: 'Chassis_Main.stl',
    });

    // 5. MESH_ONLY (imported 3MF/STL without parametric CAD source)
    const meshOnly = evaluatePartReadiness({
      id: 'part-shroud',
      partSlug: 'fan_shroud',
      cadFilename: null,
      meshFilename: 'Fan_Shroud.3mf',
      cadHash: null,
      meshHash: HASH_MESH_V1,
      cadVersion: null,
      meshVersion: 1,
      meshSizeBytes: 128_512,
      requiresMesh: true,
    });
    expect(meshOnly).toMatchObject({
      state: 'MESH_ONLY',
      printableInPack: true,
      resolvedMeshFilename: 'Fan_Shroud.3mf',
      blockReason: null,
      exclusionReason: null,
    });

    // 6. EMPTY (newly registered logical part before initial blob commit)
    const emptyPart = evaluatePartReadiness({
      id: 'part-placeholder',
      partSlug: 'future_gasket',
      cadFilename: null,
      meshFilename: null,
      cadHash: null,
      meshHash: null,
      cadVersion: null,
      meshVersion: null,
      meshSizeBytes: null,
      requiresMesh: true,
    });
    expect(emptyPart).toMatchObject({
      state: 'EMPTY',
      printableInPack: false,
      blockReason: null,
      exclusionReason: 'EMPTY_PART',
    });
  });

  it('honours requiresMesh === false for .sldasm assemblies and reference .step parts even with historical meshHash', () => {
    // SolidWorks assembly (.sldasm)
    const assemblyEval = evaluatePartReadiness({
      id: 'part-assy',
      partSlug: 'rover_top_assy',
      cadFilename: 'Rover_Top_Assy.SLDASM',
      meshFilename: null,
      cadHash: HASH_CAD_V1,
      meshHash: null,
      cadVersion: 3,
      meshVersion: null,
      meshSizeBytes: null,
      requiresMesh: false,
    });
    expect(assemblyEval).toMatchObject({
      state: 'SYNCED',
      isAssembly: true,
      requiresMesh: false,
      printableInPack: false,
      blockReason: null,
      exclusionReason: 'NON_PRINTABLE_REFERENCE',
    });

    // COTS reference .step motor manually toggled to requiresMesh = false AFTER having an older mesh
    const referenceMotorWithOldMesh = evaluatePartReadiness({
      id: 'part-motor',
      partSlug: 'nema17_stepper',
      cadFilename: 'NEMA17_Stepper.step',
      meshFilename: 'NEMA17_Stepper.stl',
      cadHash: HASH_CAD_V2,
      meshHash: HASH_MESH_V1,
      cadVersion: 4,
      meshVersion: 1,
      meshSizeBytes: 512_000,
      requiresMesh: false,
    });
    expect(referenceMotorWithOldMesh).toMatchObject({
      state: 'SYNCED',
      isAssembly: false,
      requiresMesh: false,
      printableInPack: false,
      blockReason: null,
      exclusionReason: 'NON_PRINTABLE_REFERENCE',
      resolvedMeshFilename: 'NEMA17_Stepper.stl',
    });
  });

  it('computes manifest-wide isPrintReady, totalPrintableBytes, and exact canonical filenames', () => {
    const baseParts: ManifestPartEvaluationInput[] = [
      {
        id: 'p1',
        partSlug: 'chassis',
        cadFilename: 'Chassis.SLDPRT',
        meshFilename: 'Chassis.stl',
        cadHash: HASH_CAD_V1,
        meshHash: HASH_MESH_V1,
        cadVersion: 1,
        meshVersion: 1,
        meshSizeBytes: 200_000,
        requiresMesh: true,
      },
      {
        id: 'p2',
        partSlug: 'wheel_hub',
        cadFilename: null,
        meshFilename: 'Wheel_Hub.3mf',
        cadHash: null,
        meshHash: HASH_MESH_V2,
        cadVersion: null,
        meshVersion: 1,
        meshSizeBytes: 110_500,
        requiresMesh: true,
      },
      {
        id: 'p3',
        partSlug: 'rover_assy',
        cadFilename: 'Rover.SLDASM',
        meshFilename: null,
        cadHash: HASH_CAD_V1,
        meshHash: null,
        cadVersion: 1,
        meshVersion: null,
        meshSizeBytes: null,
        requiresMesh: false,
      },
      {
        id: 'p4',
        partSlug: 'nema17',
        cadFilename: 'NEMA17.step',
        meshFilename: 'NEMA17_old.stl',
        cadHash: HASH_CAD_V2,
        meshHash: HASH_MESH_V1,
        cadVersion: 2,
        meshVersion: 1,
        meshSizeBytes: 999_999, // Must NOT be counted in totalPrintableBytes!
        requiresMesh: false,
      },
    ];

    const readyReport = evaluateManifestReadiness(baseParts);
    expect(readyReport.isPrintReady).toBe(true);
    expect(readyReport.totalParts).toBe(4);
    expect(readyReport.printableCount).toBe(2);
    expect(readyReport.syncedCount).toBe(3); // chassis + rover_assy + nema17
    expect(readyReport.meshOnlyCount).toBe(1);
    expect(readyReport.cadAheadCount).toBe(0);
    expect(readyReport.excludedReferenceCount).toBe(2);
    expect(readyReport.emptyCount).toBe(0);
    expect(readyReport.totalPrintableBytes).toBe(310_500);
    expect(readyReport.printableParts.map((p) => p.resolvedMeshFilename)).toEqual([
      'Chassis.stl',
      'Wheel_Hub.3mf',
    ]);

    // Adding a single CAD_AHEAD part flips isPrintReady to false and keeps stale bytes out of totalPrintableBytes
    const driftedReport = evaluateManifestReadiness([
      ...baseParts,
      {
        id: 'p5',
        partSlug: 'arm_link',
        cadFilename: 'Arm_Link.SLDPRT',
        meshFilename: 'Arm_Link.stl',
        cadHash: HASH_CAD_V2,
        meshHash: HASH_MESH_V1,
        cadVersion: 3,
        meshVersion: 1,
        meshSizeBytes: 88_000, // Stale mesh must NOT be counted in totalPrintableBytes!
        requiresMesh: true,
      },
    ]);
    expect(driftedReport.isPrintReady).toBe(false);
    expect(driftedReport.cadAheadCount).toBe(1);
    expect(driftedReport.printableCount).toBe(2);
    expect(driftedReport.totalPrintableBytes).toBe(310_500);
    expect(driftedReport.blockedParts[0]).toMatchObject({
      partSlug: 'arm_link',
      blockReason: 'STALE_MESH',
    });

    // Manifest with zero printable parts (only excluded references) has isPrintReady === false
    const referenceOnlyReport = evaluateManifestReadiness(baseParts.slice(2));
    expect(referenceOnlyReport.printableCount).toBe(0);
    expect(referenceOnlyReport.cadAheadCount).toBe(0);
    expect(referenceOnlyReport.isPrintReady).toBe(false);
    expect(referenceOnlyReport.totalPrintableBytes).toBe(0);
  });
});

describe('Sprint 2 — Worker HTTP E2E: Project Readiness & Print Pack Presigned R2 Endpoints', () => {
  it('enforces 401 auth, 404 project/snapshot isolation, and 503 when R2 is unconfigured', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    // 401 when unauthenticated
    const unauthProjectRes = await app.fetch(
      new Request('http://localhost:5173/api/projects/mars-rover'),
      env,
    );
    expect(unauthProjectRes.status).toBe(401);

    const unauthPackRes = await app.fetch(
      new Request('http://localhost:5173/api/projects/mars-rover/print-pack'),
      env,
    );
    expect(unauthPackRes.status).toBe(401);

    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Ada Lovelace',
      email: 'ada@gitforcad.dev',
    });

    // 404 when project does not exist
    const missingProjPack = await app.fetch(
      new Request('http://localhost:5173/api/projects/non-existent-rover/print-pack', {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(missingProjPack.status).toBe(404);

    // Create two isolated projects: projectA (0 snapshots initially) and projectB (with 1 snapshot)
    const createARes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Empty Gimbal', slug: 'empty-gimbal' }),
      }),
      env,
    );
    expect(createARes.status).toBe(201);
    const projectA = ((await createARes.json()) as { project: { id: string; slug: string } })
      .project;

    // Project with 0 snapshots: GET /api/projects/:slug succeeds with empty readiness, print-pack returns 404
    const emptyDetailRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectA.slug}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(emptyDetailRes.status).toBe(200);
    const emptyDetail = (await emptyDetailRes.json()) as {
      activeSnapshot: unknown;
      readiness: ManifestReadinessSummary;
    };
    expect(emptyDetail.activeSnapshot).toBeNull();
    expect(emptyDetail.readiness).toMatchObject({
      isPrintReady: false,
      totalParts: 0,
      printableCount: 0,
    });

    const zeroSnapPackRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectA.id}/print-pack`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(zeroSnapPackRes.status).toBe(404);
    expect(((await zeroSnapPackRes.json()) as ErrorBody).error).toMatch(/No snapshot exists/i);

    // Create projectB and commit v1 with a printable STL
    const createBRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Other Drone', slug: 'other-drone' }),
      }),
      env,
    );
    const projectB = ((await createBRes.json()) as { project: { id: string; slug: string } })
      .project;

    const meshHashB = makeSha256('drone-frame-stl');
    await seedUploadedBlob(d1, {
      sha256: meshHashB,
      sizeBytes: 54_321,
      extension: '.stl',
      userId,
    });

    const commitBRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectB.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'Initial drone frame mesh',
          changes: [
            {
              partSlug: 'frame',
              meshHash: meshHashB,
              meshFilename: 'Frame.stl',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitBRes.status).toBe(201);
    const snapshotIdB = (
      (await commitBRes.json()) as { commit: { snapshotId: string } }
    ).commit.snapshotId;

    // 404 when ?snapshotId= belongs to a different project
    const crossProjPackRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/print-pack?snapshotId=${encodeURIComponent(snapshotIdB)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(crossProjPackRes.status).toBe(404);
    expect(((await crossProjPackRes.json()) as ErrorBody).error).toMatch(
      /Snapshot not found in this project/i,
    );

    // 503 when R2 credentials are unconfigured
    const unconfiguredR2Env = createTestEnv(d1, {
      R2_ACCOUNT_ID: undefined,
      R2_ENDPOINT: undefined,
    });
    const noR2PackRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectB.id}/print-pack`, {
        headers: { Cookie: cookie },
      }),
      unconfiguredR2Env,
    );
    expect(noR2PackRes.status).toBe(503);
    expect(((await noR2PackRes.json()) as ErrorBody).error).toMatch(
      /Cloudflare R2 storage is not configured/i,
    );
  });

  it('returns 422 with structured excludedParts / blockedParts when a snapshot has zero printable meshes', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);
    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Nikola Tesla',
      email: 'nikola@gitforcad.dev',
    });

    // Case A: Snapshot containing ONLY .sldasm + reference .step (requiresMesh = false)
    const createRefProj = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Reference Only Assembly', slug: 'ref-only-assy' }),
      }),
      env,
    );
    const refProj = ((await createRefProj.json()) as { project: { id: string } }).project;

    const assyHash = makeSha256('top-assembly-sldasm');
    const stepHash = makeSha256('servo-motor-step');
    await seedUploadedBlob(d1, { sha256: assyHash, sizeBytes: 420_000, extension: '.sldasm', userId });
    await seedUploadedBlob(d1, { sha256: stepHash, sizeBytes: 310_000, extension: '.step', userId });

    const commitRefRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${refProj.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'Add top assembly and reference servo',
          changes: [
            {
              partSlug: 'top_assy',
              cadHash: assyHash,
              cadFilename: 'Top_Assy.SLDASM',
            },
            {
              partSlug: 'servo_ref',
              cadHash: stepHash,
              cadFilename: 'Servo_MG996R.step',
              requiresMesh: false,
            },
          ],
        }),
      }),
      env,
    );
    expect(commitRefRes.status).toBe(201);

    const refPackRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${refProj.id}/print-pack`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(refPackRes.status).toBe(422);
    const refPackErr = (await refPackRes.json()) as ErrorBody;
    expect(refPackErr.blockedParts).toEqual([]);
    expect(refPackErr.excludedParts).toEqual([
      expect.objectContaining({
        partSlug: 'servo_ref',
        cadFilename: 'Servo_MG996R.step',
        isAssembly: false,
        reason: 'NON_PRINTABLE_REFERENCE',
      }),
      expect.objectContaining({
        partSlug: 'top_assy',
        cadFilename: 'Top_Assy.SLDASM',
        isAssembly: true,
        reason: 'NON_PRINTABLE_REFERENCE',
      }),
    ]);

    // Case B: Snapshot containing ONLY CAD_AHEAD parts (non-strict -> 422, strict -> 409)
    const createCadOnlyProj = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Unmeshed Prototype', slug: 'unmeshed-proto' }),
      }),
      env,
    );
    const cadOnlyProj = ((await createCadOnlyProj.json()) as { project: { id: string } }).project;

    const cadHash = makeSha256('unmeshed-gearbox-sldprt');
    await seedUploadedBlob(d1, { sha256: cadHash, sizeBytes: 150_000, extension: '.sldprt', userId });

    const commitCadRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${cadOnlyProj.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'Commit CAD before STL export',
          changes: [
            {
              partSlug: 'gearbox_housing',
              cadHash,
              cadFilename: 'Gearbox_Housing.SLDPRT',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitCadRes.status).toBe(201);

    const nonStrictCadAheadRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${cadOnlyProj.id}/print-pack`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(nonStrictCadAheadRes.status).toBe(422);
    const nonStrictErr = (await nonStrictCadAheadRes.json()) as ErrorBody;
    expect(nonStrictErr.blockedParts).toEqual([
      expect.objectContaining({
        partSlug: 'gearbox_housing',
        reason: 'MISSING_MESH',
      }),
    ]);

    const strictCadAheadRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${cadOnlyProj.id}/print-pack?strict=true`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(strictCadAheadRes.status).toBe(409);
  });

  it('executes full multi-revision Print Pack lifecycle (v1 ready -> v2 CAD_AHEAD drift -> historical v1 time-travel)', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);
    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Grace Hopper',
      email: 'grace@gitforcad.dev',
    });

    // 1. Create project
    const createProjRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Mars Rover Print Pack',
          slug: 'mars-rover',
        }),
      }),
      env,
    );
    expect(createProjRes.status).toBe(201);
    const project = (
      (await createProjRes.json()) as { project: { id: string; slug: string } }
    ).project;

    // Seed all CAS blobs for v1 and v2
    const CHASSIS_CAD_V1 = makeSha256('chassis-sldprt-v1');
    const CHASSIS_STL_V1 = makeSha256('chassis-stl-v1');
    const COVER_3MF_V1 = makeSha256('cover-imported-3mf-v1');
    const ROVER_SLDASM_V1 = makeSha256('rover-assy-sldasm-v1');
    const STEPPER_STEP_V1 = makeSha256('nema17-stepper-step-v1');
    const CHASSIS_CAD_V2 = makeSha256('chassis-sldprt-v2-rib-update');

    await seedUploadedBlob(d1, { sha256: CHASSIS_CAD_V1, sizeBytes: 410_000, extension: '.sldprt', userId });
    await seedUploadedBlob(d1, { sha256: CHASSIS_STL_V1, sizeBytes: 184_320, extension: '.stl', userId });
    await seedUploadedBlob(d1, { sha256: COVER_3MF_V1, sizeBytes: 92_160, extension: '.3mf', userId });
    await seedUploadedBlob(d1, { sha256: ROVER_SLDASM_V1, sizeBytes: 256_000, extension: '.sldasm', userId });
    await seedUploadedBlob(d1, { sha256: STEPPER_STEP_V1, sizeBytes: 512_000, extension: '.step', userId });
    await seedUploadedBlob(d1, { sha256: CHASSIS_CAD_V2, sizeBytes: 435_000, extension: '.sldprt', userId });

    // 2. Commit v1 with 4 parts:
    //    - chassis (Chassis.SLDPRT + Chassis.stl, SYNCED)
    //    - cover_imported (Cover.3mf mesh-only, MESH_ONLY)
    //    - rover_assy (Rover.SLDASM, auto requiresMesh = false)
    //    - stepper_ref (NEMA17.step, initially default requiresMesh = true, then toggled to false via PATCH)
    const commitV1Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v1 baseline with chassis, 3mf cover, assembly, and NEMA17 motor',
          changes: [
            {
              partSlug: 'chassis',
              cadHash: CHASSIS_CAD_V1,
              cadFilename: 'Chassis.SLDPRT',
              meshHash: CHASSIS_STL_V1,
              meshFilename: 'Chassis.stl',
            },
            {
              partSlug: 'cover_imported',
              meshHash: COVER_3MF_V1,
              meshFilename: 'Cover.3mf',
            },
            {
              partSlug: 'rover_assy',
              cadHash: ROVER_SLDASM_V1,
              cadFilename: 'Rover.SLDASM',
            },
            {
              partSlug: 'stepper_ref',
              cadHash: STEPPER_STEP_V1,
              cadFilename: 'NEMA17.step',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV1Res.status).toBe(201);
    const v1SnapshotId = (
      (await commitV1Res.json()) as { commit: { snapshotId: string; versionNumber: number } }
    ).commit.snapshotId;

    // Fetch parts to obtain IDs and toggle stepper_ref to requiresMesh = false
    const preToggleRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.slug}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    const preToggleData = (await preToggleRes.json()) as {
      parts: Array<{ id: string; partSlug: string; requiresMesh: boolean }>;
    };
    const stepperPart = preToggleData.parts.find((p) => p.partSlug === 'stepper_ref')!;
    const assyPart = preToggleData.parts.find((p) => p.partSlug === 'rover_assy')!;
    expect(assyPart.requiresMesh).toBe(false);

    // Attempting to force requiresMesh = true on a .sldasm assembly must be rejected with 400
    const badAssyToggle = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${assyPart.id}/requires-mesh`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ requiresMesh: true }),
        },
      ),
      env,
    );
    expect(badAssyToggle.status).toBe(400);

    // Toggle stepper_ref (.step motor) to requiresMesh = false
    const toggleStepperRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${stepperPart.id}/requires-mesh`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ requiresMesh: false }),
        },
      ),
      env,
    );
    expect(toggleStepperRes.status).toBe(200);

    // 3. Verify GET /api/projects/:slug readiness summary on v1
    const v1DetailRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.slug}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(v1DetailRes.status).toBe(200);
    const v1Detail = (await v1DetailRes.json()) as {
      readiness: ManifestReadinessSummary;
    };
    expect(v1Detail.readiness).toEqual({
      isPrintReady: true,
      totalParts: 4,
      printableCount: 2,
      syncedCount: 3,
      meshOnlyCount: 1,
      cadAheadCount: 0,
      excludedReferenceCount: 2,
      emptyCount: 0,
      totalPrintableBytes: 184_320 + 92_160,
    });

    // 4. Verify GET /api/projects/:id/print-pack?strict=true on v1
    const v1PackRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/print-pack?strict=true`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(v1PackRes.status).toBe(200);
    const v1Pack = (await v1PackRes.json()) as PrintPackResponse;

    expect(v1Pack.projectId).toBe(project.id);
    expect(v1Pack.projectSlug).toBe('mars-rover');
    expect(v1Pack.snapshotId).toBe(v1SnapshotId);
    expect(v1Pack.versionNumber).toBe(1);
    expect(v1Pack.archiveFilename).toBe('mars-rover-v1-print-pack.zip');
    expect(v1Pack.isPrintReady).toBe(true);
    expect(v1Pack.totalPrintableBytes).toBe(276_480);
    expect(v1Pack.blockedParts).toEqual([]);
    expect(v1Pack.excludedParts).toEqual([
      expect.objectContaining({
        partSlug: 'rover_assy',
        cadFilename: 'Rover.SLDASM',
        isAssembly: true,
        reason: 'NON_PRINTABLE_REFERENCE',
      }),
      expect.objectContaining({
        partSlug: 'stepper_ref',
        cadFilename: 'NEMA17.step',
        isAssembly: false,
        reason: 'NON_PRINTABLE_REFERENCE',
      }),
    ]);

    expect(v1Pack.files.map((f) => f.filename)).toEqual(['Chassis.stl', 'Cover.3mf']);
    for (const file of v1Pack.files) {
      const parsedUrl = new URL(file.downloadUrl);
      expect(parsedUrl.origin).toBe('https://demoaccount123.r2.cloudflarestorage.com');
      expect(parsedUrl.pathname).toBe(`/git-for-cad-dev/blobs/${file.sha256}`);
      expect(parsedUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
      expect(parsedUrl.searchParams.get('response-content-disposition')).toBe(
        `attachment; filename="${file.filename}"`,
      );
    }

    // 5. Commit v2 updating chassis CAD without updating Chassis.stl -> chassis transitions to CAD_AHEAD (STALE_MESH)
    const commitV2Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v2 widen mounting ribs on Chassis.SLDPRT before re-exporting STL',
          changes: [
            {
              partSlug: 'chassis',
              cadHash: CHASSIS_CAD_V2,
              cadFilename: 'Chassis.SLDPRT',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV2Res.status).toBe(201);
    const v2SnapshotId = (
      (await commitV2Res.json()) as { commit: { snapshotId: string; versionNumber: number } }
    ).commit.snapshotId;

    // 6. Verify strict mode on HEAD (v2) returns 409 Conflict flagging chassis as STALE_MESH
    const v2StrictRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/print-pack?strict=true`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(v2StrictRes.status).toBe(409);
    const v2StrictErr = (await v2StrictRes.json()) as ErrorBody;
    expect(v2StrictErr.blockedParts).toEqual([
      expect.objectContaining({
        partSlug: 'chassis',
        cadFilename: 'Chassis.SLDPRT',
        meshFilename: 'Chassis.stl',
        cadVersion: 2,
        meshVersion: 1,
        reason: 'STALE_MESH',
      }),
    ]);

    // 7. Verify default non-strict mode on HEAD (v2) returns 200 with ONLY Cover.3mf (chassis withheld in blockedParts!)
    const v2NonStrictRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/print-pack`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(v2NonStrictRes.status).toBe(200);
    const v2NonStrictPack = (await v2NonStrictRes.json()) as PrintPackResponse;
    expect(v2NonStrictPack.snapshotId).toBe(v2SnapshotId);
    expect(v2NonStrictPack.versionNumber).toBe(2);
    expect(v2NonStrictPack.archiveFilename).toBe('mars-rover-v2-print-pack.zip');
    expect(v2NonStrictPack.isPrintReady).toBe(false);
    expect(v2NonStrictPack.totalPrintableBytes).toBe(92_160);
    expect(v2NonStrictPack.files.map((f) => f.filename)).toEqual(['Cover.3mf']);
    expect(v2NonStrictPack.blockedParts).toEqual([
      expect.objectContaining({
        partSlug: 'chassis',
        reason: 'STALE_MESH',
        cadVersion: 2,
        meshVersion: 1,
      }),
    ]);
    expect(v2NonStrictPack.excludedParts.map((e) => e.partSlug)).toEqual([
      'rover_assy',
      'stepper_ref',
    ]);

    // 8. Verify historical ?snapshotId=<v1>&strict=true still succeeds with 200 and BOTH Chassis.stl + Cover.3mf!
    const historicalV1Res = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/print-pack?snapshotId=${encodeURIComponent(v1SnapshotId)}&strict=true`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(historicalV1Res.status).toBe(200);
    const historicalV1Pack = (await historicalV1Res.json()) as PrintPackResponse;
    expect(historicalV1Pack.snapshotId).toBe(v1SnapshotId);
    expect(historicalV1Pack.versionNumber).toBe(1);
    expect(historicalV1Pack.archiveFilename).toBe('mars-rover-v1-print-pack.zip');
    expect(historicalV1Pack.isPrintReady).toBe(true);
    expect(historicalV1Pack.blockedParts).toEqual([]);
    expect(historicalV1Pack.files.map((f) => ({ filename: f.filename, sha256: f.sha256 }))).toEqual([
      { filename: 'Chassis.stl', sha256: CHASSIS_STL_V1 },
      { filename: 'Cover.3mf', sha256: COVER_3MF_V1 },
    ]);
  });
});
