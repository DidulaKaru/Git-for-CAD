import { describe, expect, it } from 'vitest';
import type { MeshDiffUrlsResponse, PartRevisionsResponse } from '@shared/schemas';
import type { MeshDiffErrorPayload } from '@worker/db/mesh-diff';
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

describe('Sprint 3 — Worker HTTP E2E: Part Revision Timeline & Zero-Proxy R2 Mesh Diff URLs', () => {
  it('enforces 401 auth, 400 query validation, 404 project/part/snapshot isolation, and 503 when R2 is unconfigured', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    // 1. 401 when unauthenticated on both /revisions and /mesh-diff
    const unauthRevisionsRes = await app.fetch(
      new Request('http://localhost:5173/api/projects/rover/parts/part-1/revisions'),
      env,
    );
    expect(unauthRevisionsRes.status).toBe(401);

    const unauthDiffRes = await app.fetch(
      new Request(
        'http://localhost:5173/api/projects/rover/parts/part-1/mesh-diff?baseSnapshotId=s1&targetSnapshotId=s2',
      ),
      env,
    );
    expect(unauthDiffRes.status).toBe(401);

    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Katherine Johnson',
      email: 'katherine@gitforcad.dev',
    });

    // 2. 404 when project does not exist
    const missingProjRevRes = await app.fetch(
      new Request('http://localhost:5173/api/projects/missing-project/parts/part-1/revisions', {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(missingProjRevRes.status).toBe(404);

    const missingProjDiffRes = await app.fetch(
      new Request(
        'http://localhost:5173/api/projects/missing-project/parts/part-1/mesh-diff?baseSnapshotId=s1&targetSnapshotId=s2',
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(missingProjDiffRes.status).toBe(404);

    // Create Project A and Project B to test cross-project part & snapshot isolation
    const createProjARes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Actuator Gearbox', slug: 'actuator-gearbox' }),
      }),
      env,
    );
    expect(createProjARes.status).toBe(201);
    const projectA = (
      (await createProjARes.json()) as { project: { id: string; slug: string } }
    ).project;

    const createProjBRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Solar Array Hinge', slug: 'solar-hinge' }),
      }),
      env,
    );
    expect(createProjBRes.status).toBe(201);
    const projectB = (
      (await createProjBRes.json()) as { project: { id: string; slug: string } }
    ).project;

    const HASH_A_M1 = makeSha256('gearbox-mesh-v1');
    const HASH_A_M2 = makeSha256('gearbox-mesh-v2');
    const HASH_B_M1 = makeSha256('hinge-mesh-v1');

    await seedUploadedBlob(d1, { sha256: HASH_A_M1, sizeBytes: 120_000, extension: '.stl', userId });
    await seedUploadedBlob(d1, { sha256: HASH_A_M2, sizeBytes: 128_000, extension: '.stl', userId });
    await seedUploadedBlob(d1, { sha256: HASH_B_M1, sizeBytes: 64_000, extension: '.stl', userId });

    // Commit v1 and v2 on Project A
    const commitAV1 = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectA.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v1 gearbox casing mesh',
          changes: [{ partSlug: 'casing', meshHash: HASH_A_M1, meshFilename: 'Casing.stl' }],
        }),
      }),
      env,
    );
    expect(commitAV1.status).toBe(201);
    const snapAV1 = ((await commitAV1.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    const commitAV2 = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectA.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v2 reinforced casing mesh',
          changes: [{ partSlug: 'casing', meshHash: HASH_A_M2, meshFilename: 'Casing.stl' }],
        }),
      }),
      env,
    );
    expect(commitAV2.status).toBe(201);
    const snapAV2 = ((await commitAV2.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    // Commit v1 on Project B
    const commitBV1 = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectB.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v1 hinge mesh',
          changes: [{ partSlug: 'hinge', meshHash: HASH_B_M1, meshFilename: 'Hinge.stl' }],
        }),
      }),
      env,
    );
    expect(commitBV1.status).toBe(201);
    const snapBV1 = ((await commitBV1.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    // Look up part IDs
    const detailARes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectA.id}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    const casingPartId = (
      (await detailARes.json()) as { parts: Array<{ id: string; partSlug: string }> }
    ).parts.find((p) => p.partSlug === 'casing')!.id;

    const detailBRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${projectB.id}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    const hingePartId = (
      (await detailBRes.json()) as { parts: Array<{ id: string; partSlug: string }> }
    ).parts.find((p) => p.partSlug === 'hinge')!.id;

    // 3. 400 when baseSnapshotId or targetSnapshotId query param is missing or blank
    const missingBaseRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${casingPartId}/mesh-diff?targetSnapshotId=${encodeURIComponent(snapAV2)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(missingBaseRes.status).toBe(400);

    const missingTargetRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${casingPartId}/mesh-diff?baseSnapshotId=${encodeURIComponent(snapAV1)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(missingTargetRes.status).toBe(400);

    const blankBaseRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${casingPartId}/mesh-diff?baseSnapshotId=%20%20&targetSnapshotId=${encodeURIComponent(snapAV2)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(blankBaseRes.status).toBe(400);

    // 4. 404 when part is not found in project (unknown ID or part belonging to Project B)
    const unknownPartRevRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/non-existent-part/revisions`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(unknownPartRevRes.status).toBe(404);
    expect(((await unknownPartRevRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /Part not found in this project/i,
    );

    const crossProjectPartDiffRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${hingePartId}/mesh-diff?baseSnapshotId=${encodeURIComponent(snapAV1)}&targetSnapshotId=${encodeURIComponent(snapAV2)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(crossProjectPartDiffRes.status).toBe(404);

    // 5. 404 when baseSnapshotId or targetSnapshotId belongs to another project or does not exist
    const crossProjBaseDiffRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${casingPartId}/mesh-diff?baseSnapshotId=${encodeURIComponent(snapBV1)}&targetSnapshotId=${encodeURIComponent(snapAV2)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(crossProjBaseDiffRes.status).toBe(404);
    expect(((await crossProjBaseDiffRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /not found in baseline snapshot/i,
    );

    const crossProjTargetDiffRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${casingPartId}/mesh-diff?baseSnapshotId=${encodeURIComponent(snapAV1)}&targetSnapshotId=${encodeURIComponent(snapBV1)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(crossProjTargetDiffRes.status).toBe(404);
    expect(((await crossProjTargetDiffRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /not found in target snapshot/i,
    );

    // 6. 503 on /mesh-diff when Cloudflare R2 credentials are unconfigured
    const unconfiguredR2Env = createTestEnv(d1, {
      R2_ACCOUNT_ID: undefined,
      R2_ENDPOINT: undefined,
    });
    const noR2DiffRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${projectA.id}/parts/${casingPartId}/mesh-diff?baseSnapshotId=${encodeURIComponent(snapAV1)}&targetSnapshotId=${encodeURIComponent(snapAV2)}`,
        { headers: { Cookie: cookie } },
      ),
      unconfiguredR2Env,
    );
    expect(noR2DiffRes.status).toBe(503);
    expect(((await noR2DiffRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /Cloudflare R2 storage is not configured/i,
    );
  });

  it('returns 422 on /mesh-diff when either baseline or target snapshot lacks a committed mesh (CAD_AHEAD v1 or .sldasm assembly)', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);
    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Mary Jackson',
      email: 'mary@gitforcad.dev',
    });

    const createProjRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Wind Tunnel Mount', slug: 'wind-tunnel-mount' }),
      }),
      env,
    );
    const project = ((await createProjRes.json()) as { project: { id: string } }).project;

    const HASH_MOUNT_CAD = makeSha256('mount-sldprt-v1');
    const HASH_MOUNT_STL = makeSha256('mount-stl-v2');
    const HASH_ASSY_V1 = makeSha256('tunnel-assy-v1');
    const HASH_ASSY_V2 = makeSha256('tunnel-assy-v2');

    await seedUploadedBlob(d1, { sha256: HASH_MOUNT_CAD, sizeBytes: 180_000, extension: '.sldprt', userId });
    await seedUploadedBlob(d1, { sha256: HASH_MOUNT_STL, sizeBytes: 95_000, extension: '.stl', userId });
    await seedUploadedBlob(d1, { sha256: HASH_ASSY_V1, sizeBytes: 210_000, extension: '.sldasm', userId });
    await seedUploadedBlob(d1, { sha256: HASH_ASSY_V2, sizeBytes: 225_000, extension: '.sldasm', userId });

    // v1: CAD-only mount (CAD_AHEAD, no mesh yet) + .sldasm assembly (no mesh)
    const v1Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v1 initial CAD and assembly before STL export',
          changes: [
            {
              partSlug: 'mount',
              cadHash: HASH_MOUNT_CAD,
              cadFilename: 'Mount.SLDPRT',
            },
            {
              partSlug: 'tunnel_assy',
              cadHash: HASH_ASSY_V1,
              cadFilename: 'Tunnel.SLDASM',
            },
          ],
        }),
      }),
      env,
    );
    expect(v1Res.status).toBe(201);
    const v1Id = ((await v1Res.json()) as { commit: { snapshotId: string } }).commit.snapshotId;

    // v2: export Mount.stl (SYNCED) + update Tunnel.SLDASM
    const v2Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v2 export Mount.stl and update assembly mates',
          changes: [
            {
              partSlug: 'mount',
              meshHash: HASH_MOUNT_STL,
              meshFilename: 'Mount.stl',
            },
            {
              partSlug: 'tunnel_assy',
              cadHash: HASH_ASSY_V2,
              cadFilename: 'Tunnel.SLDASM',
            },
          ],
        }),
      }),
      env,
    );
    expect(v2Res.status).toBe(201);
    const v2Id = ((await v2Res.json()) as { commit: { snapshotId: string } }).commit.snapshotId;

    const detailRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    const parts = (
      (await detailRes.json()) as { parts: Array<{ id: string; partSlug: string }> }
    ).parts;
    const mountPart = parts.find((p) => p.partSlug === 'mount')!;
    const assyPart = parts.find((p) => p.partSlug === 'tunnel_assy')!;

    // 1. Baseline v1 lacks mesh (v1 -> v2) => 422
    const missingBaseMeshRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${mountPart.id}/mesh-diff?baseSnapshotId=${encodeURIComponent(v1Id)}&targetSnapshotId=${encodeURIComponent(v2Id)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(missingBaseMeshRes.status).toBe(422);
    expect(((await missingBaseMeshRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /Baseline snapshot v1.*does not have a committed printable mesh/i,
    );

    // 2. Target v1 lacks mesh when swapped (v2 -> v1) => 422
    const missingTargetMeshRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${mountPart.id}/mesh-diff?baseSnapshotId=${encodeURIComponent(v2Id)}&targetSnapshotId=${encodeURIComponent(v1Id)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(missingTargetMeshRes.status).toBe(422);
    expect(((await missingTargetMeshRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /Target snapshot v1.*does not have a committed printable mesh/i,
    );

    // 3. .sldasm assembly across v1 -> v2 lacks mesh => 422
    const assyDiffRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${assyPart.id}/mesh-diff?baseSnapshotId=${encodeURIComponent(v1Id)}&targetSnapshotId=${encodeURIComponent(v2Id)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(assyDiffRes.status).toBe(422);
    expect(((await assyDiffRes.json()) as MeshDiffErrorPayload).error).toMatch(
      /does not have a committed printable mesh/i,
    );
  });

  it('tracks multi-revision timelines (v1 -> v2 -> v3 -> v4), smart recommendedDiffPair, and zero-proxy S3v4 presigned R2 GET URLs', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);
    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Dorothy Vaughan',
      email: 'dorothy@gitforcad.dev',
    });

    const createProjRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Mars Rover Suspension', slug: 'mars-rover-suspension' }),
      }),
      env,
    );
    expect(createProjRes.status).toBe(201);
    const project = (
      (await createProjRes.json()) as { project: { id: string; slug: string } }
    ).project;

    const HASH_C1 = makeSha256('housing-cad-v1');
    const HASH_C2 = makeSha256('housing-cad-v2-rib-cutout');
    const HASH_M1 = makeSha256('housing-mesh-v1');
    const HASH_M2 = makeSha256('housing-mesh-v3-reexported');
    const HASH_BRACKET_C = makeSha256('bracket-cad-v4');
    const HASH_BRACKET_M = makeSha256('bracket-mesh-v4');

    await seedUploadedBlob(d1, { sha256: HASH_C1, sizeBytes: 340_000, extension: '.sldprt', userId });
    await seedUploadedBlob(d1, { sha256: HASH_C2, sizeBytes: 356_000, extension: '.sldprt', userId });
    await seedUploadedBlob(d1, { sha256: HASH_M1, sizeBytes: 142_684, extension: '.stl', userId });
    await seedUploadedBlob(d1, { sha256: HASH_M2, sizeBytes: 168_420, extension: '.stl', userId });
    await seedUploadedBlob(d1, { sha256: HASH_BRACKET_C, sizeBytes: 120_000, extension: '.sldprt', userId });
    await seedUploadedBlob(d1, { sha256: HASH_BRACKET_M, sizeBytes: 78_000, extension: '.stl', userId });

    // v1: commit `housing` (Housing.SLDPRT HASH_C1 + Housing.stl HASH_M1) and `assy` (Rover.SLDASM HASH_C1, no mesh)
    const commitV1Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v1 initial housing CAD+STL and Rover top assembly',
          changes: [
            {
              partSlug: 'housing',
              cadHash: HASH_C1,
              cadFilename: 'Housing.SLDPRT',
              meshHash: HASH_M1,
              meshFilename: 'Housing.stl',
            },
            {
              partSlug: 'assy',
              cadHash: HASH_C1,
              cadFilename: 'Rover.SLDASM',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV1Res.status).toBe(201);
    const v1SnapshotId = ((await commitV1Res.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    // v2: commit `housing` CAD-only update (HASH_C2; mesh carries forward HASH_M1 -> CAD_AHEAD)
    const commitV2Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v2 machine cooling pocket into Housing.SLDPRT',
          changes: [
            {
              partSlug: 'housing',
              cadHash: HASH_C2,
              cadFilename: 'Housing.SLDPRT',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV2Res.status).toBe(201);
    const v2SnapshotId = ((await commitV2Res.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    // v3: commit `housing` updated Mesh (HASH_M2 -> SYNCED)
    const commitV3Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v3 export updated Housing.stl matching v2 CAD',
          changes: [
            {
              partSlug: 'housing',
              meshHash: HASH_M2,
              meshFilename: 'Housing.stl',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV3Res.status).toBe(201);
    const v3SnapshotId = ((await commitV3Res.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    // v4: commit an unrelated new part `bracket` (`housing` carries forward HASH_M2 untouched)
    const commitV4Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          message: 'v4 add damper mounting bracket',
          changes: [
            {
              partSlug: 'bracket',
              cadHash: HASH_BRACKET_C,
              cadFilename: 'Bracket.SLDPRT',
              meshHash: HASH_BRACKET_M,
              meshFilename: 'Bracket.stl',
            },
          ],
        }),
      }),
      env,
    );
    expect(commitV4Res.status).toBe(201);
    const v4SnapshotId = ((await commitV4Res.json()) as { commit: { snapshotId: string } }).commit
      .snapshotId;

    // Fetch HEAD project manifest to retrieve canonical part IDs
    const detailRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.slug}`, {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      parts: Array<{ id: string; partSlug: string }>;
    };
    const housingPart = detailBody.parts.find((p) => p.partSlug === 'housing')!;
    const assyPart = detailBody.parts.find((p) => p.partSlug === 'assy')!;

    // 1. Verify GET .../revisions on `housing` (supported by project slug as well as ID)
    const housingRevsRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.slug}/parts/${housingPart.id}/revisions`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(housingRevsRes.status).toBe(200);
    const housingRevs = (await housingRevsRes.json()) as PartRevisionsResponse;

    expect(housingRevs.projectId).toBe(project.id);
    expect(housingRevs.projectSlug).toBe('mars-rover-suspension');
    expect(housingRevs.partId).toBe(housingPart.id);
    expect(housingRevs.partSlug).toBe('housing');
    expect(housingRevs.distinctMeshCount).toBe(2);

    // Ordered newest-first: [v4, v3, v2, v1]
    expect(housingRevs.revisions.map((r) => r.versionNumber)).toEqual([4, 3, 2, 1]);
    expect(housingRevs.revisions.map((r) => r.snapshotId)).toEqual([
      v4SnapshotId,
      v3SnapshotId,
      v2SnapshotId,
      v1SnapshotId,
    ]);

    const [revV4, revV3, revV2, revV1] = housingRevs.revisions;

    // State progression across timeline: v1 SYNCED -> v2 CAD_AHEAD -> v3 SYNCED -> v4 SYNCED
    expect(revV1).toMatchObject({
      versionNumber: 1,
      state: 'SYNCED',
      hasMesh: true,
      meshHash: HASH_M1,
      meshFilename: 'Housing.stl',
      meshSizeBytes: 142_684,
      cadVersion: 1,
      meshVersion: 1,
      meshUpdatedInSnapshot: true,
    });
    expect(revV2).toMatchObject({
      versionNumber: 2,
      state: 'CAD_AHEAD',
      hasMesh: true,
      meshHash: HASH_M1,
      meshFilename: 'Housing.stl',
      meshSizeBytes: 142_684,
      cadVersion: 2,
      meshVersion: 1,
      meshUpdatedInSnapshot: false,
    });
    expect(revV3).toMatchObject({
      versionNumber: 3,
      state: 'SYNCED',
      hasMesh: true,
      meshHash: HASH_M2,
      meshFilename: 'Housing.stl',
      meshSizeBytes: 168_420,
      cadVersion: 2,
      meshVersion: 3,
      meshUpdatedInSnapshot: true,
    });
    expect(revV4).toMatchObject({
      versionNumber: 4,
      state: 'SYNCED',
      hasMesh: true,
      meshHash: HASH_M2,
      meshFilename: 'Housing.stl',
      meshSizeBytes: 168_420,
      cadVersion: 2,
      meshVersion: 3,
      meshUpdatedInSnapshot: false,
    });

    // Smart diff pairing: latest revision with HASH_M2 (v4) vs latest earlier revision with distinct HASH_M1 (v2)
    expect(housingRevs.recommendedDiffPair).toEqual({
      baseSnapshotId: v2SnapshotId,
      targetSnapshotId: v4SnapshotId,
    });

    // 2. Verify GET .../revisions on `.sldasm` assembly (`assy`)
    const assyRevsRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${assyPart.id}/revisions`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(assyRevsRes.status).toBe(200);
    const assyRevs = (await assyRevsRes.json()) as PartRevisionsResponse;
    expect(assyRevs.partSlug).toBe('assy');
    expect(assyRevs.distinctMeshCount).toBe(0);
    expect(assyRevs.recommendedDiffPair).toBeNull();
    expect(assyRevs.revisions).toHaveLength(4);
    expect(assyRevs.revisions.every((r) => !r.hasMesh && !r.requiresMesh && r.state === 'SYNCED')).toBe(
      true,
    );

    // 3. Verify GET .../mesh-diff?baseSnapshotId=<v1>&targetSnapshotId=<v3> returns distinct presigned R2 GET URLs
    const diffV1V3Res = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${housingPart.id}/mesh-diff?baseSnapshotId=${encodeURIComponent(v1SnapshotId)}&targetSnapshotId=${encodeURIComponent(v3SnapshotId)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(diffV1V3Res.status).toBe(200);
    const diffV1V3 = (await diffV1V3Res.json()) as MeshDiffUrlsResponse;

    expect(diffV1V3.projectId).toBe(project.id);
    expect(diffV1V3.projectSlug).toBe('mars-rover-suspension');
    expect(diffV1V3.partId).toBe(housingPart.id);
    expect(diffV1V3.partSlug).toBe('housing');
    expect(diffV1V3.identicalHashes).toBe(false);

    // Rule 4: Exact canonical disk filename (`Housing.stl`), zero version suffixes
    expect(diffV1V3.baseline).toMatchObject({
      snapshotId: v1SnapshotId,
      versionNumber: 1,
      sha256: HASH_M1,
      filename: 'Housing.stl',
      sizeBytes: 142_684,
      meshVersion: 1,
    });
    expect(diffV1V3.target).toMatchObject({
      snapshotId: v3SnapshotId,
      versionNumber: 3,
      sha256: HASH_M2,
      filename: 'Housing.stl',
      sizeBytes: 168_420,
      meshVersion: 3,
    });
    expect(diffV1V3.baseline.filename).not.toMatch(/v\d/i);
    expect(diffV1V3.target.filename).not.toMatch(/v\d/i);

    // Rule 2: Direct-from-R2 S3v4 presigned GET URLs keyed strictly by `blobs/<sha256>`
    for (const slot of [diffV1V3.baseline, diffV1V3.target]) {
      const parsedUrl = new URL(slot.downloadUrl);
      expect(parsedUrl.origin).toBe('https://demoaccount123.r2.cloudflarestorage.com');
      expect(parsedUrl.pathname).toBe(`/git-for-cad-dev/blobs/${slot.sha256}`);
      expect(parsedUrl.pathname.includes('/api/')).toBe(false);
      expect(parsedUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
      expect(parsedUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
      expect(parsedUrl.searchParams.get('response-content-disposition')).toBe(
        'attachment; filename="Housing.stl"',
      );
    }

    // 4. Verify GET .../mesh-diff?baseSnapshotId=<v1>&targetSnapshotId=<v2> flags identicalHashes: true
    const diffV1V2Res = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${housingPart.id}/mesh-diff?baseSnapshotId=${encodeURIComponent(v1SnapshotId)}&targetSnapshotId=${encodeURIComponent(v2SnapshotId)}`,
        { headers: { Cookie: cookie } },
      ),
      env,
    );
    expect(diffV1V2Res.status).toBe(200);
    const diffV1V2 = (await diffV1V2Res.json()) as MeshDiffUrlsResponse;

    expect(diffV1V2.identicalHashes).toBe(true);
    expect(diffV1V2.baseline.sha256).toBe(HASH_M1);
    expect(diffV1V2.target.sha256).toBe(HASH_M1);
    expect(diffV1V2.baseline.versionNumber).toBe(1);
    expect(diffV1V2.target.versionNumber).toBe(2);
  });
});
