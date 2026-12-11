import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '@worker/index';
import {
  createTestD1,
  createTestEnv,
  extractCookieHeader,
  signUpTestUser,
} from './helpers/test-env';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);
const HASH_E = 'e'.repeat(64);

describe('Single-Worker Hono API: Routing, Static SPA Assets & D1 Session Bookmarks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serves SPA assets on non-API routes, 404 JSON on unknown /api/* routes, and /api/health', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const healthRes = await app.fetch(new Request('http://localhost:5173/api/health'), env);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; timestamp: number };
    expect(healthJson.ok).toBe(true);
    expect(typeof healthJson.timestamp).toBe('number');

    const unknownApiRes = await app.fetch(
      new Request('http://localhost:5173/api/does-not-exist'),
      env,
    );
    expect(unknownApiRes.status).toBe(404);
    expect(await unknownApiRes.json()).toEqual({ error: 'API route not found' });

    const spaRes = await app.fetch(
      new Request('http://localhost:5173/projects/mars-rover'),
      env,
    );
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('Git-for-CAD SPA (/projects/mars-rover)');
  });

  it('propagates D1 Session Bookmarks via header & cookie and recovers gracefully from expired bookmarks', async () => {
    const { d1, sessionBookmarksReceived } = createTestD1({
      rejectBookmarks: ['expired-stale-bookmark'],
      emittedBookmark: 'fresh-replica-bookmark-002',
    });
    const env = createTestEnv(d1);

    // 1. Default unconstrained session when no bookmark is sent
    const res1 = await app.fetch(new Request('http://localhost:5173/api/health'), env);
    expect(res1.headers.get('x-d1-bookmark')).toBe('fresh-replica-bookmark-002');
    expect(res1.headers.get('set-cookie')).toContain('d1_bookmark=fresh-replica-bookmark-002');

    // 2. Forwards incoming x-d1-bookmark header into DB.withSession(...)
    await app.fetch(
      new Request('http://localhost:5173/api/health', {
        headers: { 'x-d1-bookmark': 'client-bookmark-001' },
      }),
      env,
    );

    // 3. Reads d1_bookmark cookie if header is omitted
    await app.fetch(
      new Request('http://localhost:5173/api/health', {
        headers: { Cookie: 'd1_bookmark=cookie-bookmark-001' },
      }),
      env,
    );

    // 4. Falls back to 'first-unconstrained' if DB.withSession throws on an expired bookmark
    const fallbackRes = await app.fetch(
      new Request('http://localhost:5173/api/health', {
        headers: { 'x-d1-bookmark': 'expired-stale-bookmark' },
      }),
      env,
    );
    expect(fallbackRes.status).toBe(200);

    expect(sessionBookmarksReceived).toEqual([
      'first-unconstrained',
      'client-bookmark-001',
      'cookie-bookmark-001',
      'expired-stale-bookmark',
      'first-unconstrained',
    ]);
  });
});

describe('Better Auth Integration, Roles & Route Protection', () => {
  it('enforces 401 on all protected routes and supports full sign-up, sign-in, admin role, and sign-out lifecycle', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1, {
      GITHUB_CLIENT_ID: 'gh-client-id',
      GITHUB_CLIENT_SECRET: 'gh-client-secret',
    });

    // Anonymous /api/me succeeds with user: null and reports OAuth + R2 flags
    const anonMeRes = await app.fetch(new Request('http://localhost:5173/api/me'), env);
    expect(anonMeRes.status).toBe(200);
    expect(await anonMeRes.json()).toEqual({
      user: null,
      r2Configured: true,
      githubOAuthEnabled: true,
    });

    // Protected endpoints reject unauthenticated callers with 401
    const protectedRequests = [
      new Request('http://localhost:5173/api/projects'),
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test' }),
      }),
      new Request('http://localhost:5173/api/projects/demo'),
      new Request('http://localhost:5173/api/projects/demo/locks/acquire', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partIds: ['p1'] }),
      }),
      new Request('http://localhost:5173/api/blobs/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: [{ sha256: HASH_A, filename: 'a.stl', sizeBytes: 10 }],
        }),
      }),
      new Request('http://localhost:5173/api/blobs/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes: [HASH_A] }),
      }),
      new Request('http://localhost:5173/api/projects/demo/commits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'v1',
          changes: [{ partSlug: 'a', cadHash: HASH_A }],
        }),
      }),
    ];

    for (const req of protectedRequests) {
      const res = await app.fetch(req, env);
      expect(res.status).toBe(401);
    }

    // Sign up via Better Auth
    const { cookie, userId } = await signUpTestUser(env, {
      name: 'Grace Hopper',
      email: 'grace@gitforcad.dev',
      password: 'StrongVaultPassword99!',
    });

    // Wrong password sign-in fails
    const badLoginRes = await app.fetch(
      new Request('http://localhost:5173/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
        body: JSON.stringify({
          email: 'grace@gitforcad.dev',
          password: 'WrongPassword!',
        }),
      }),
      env,
    );
    expect(badLoginRes.ok).toBe(false);

    // Valid sign-in issues fresh session cookie
    const signInRes = await app.fetch(
      new Request('http://localhost:5173/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
        body: JSON.stringify({
          email: 'grace@gitforcad.dev',
          password: 'StrongVaultPassword99!',
        }),
      }),
      env,
    );
    expect(signInRes.status).toBe(200);
    const signInCookie = extractCookieHeader(signInRes);

    // Elevate user role to 'admin' in D1 and verify /api/me reflects 'admin'
    await d1.prepare(`UPDATE users SET role = 'admin' WHERE id = ?1`).bind(userId).run();
    const adminMeRes = await app.fetch(
      new Request('http://localhost:5173/api/me', {
        headers: { Cookie: signInCookie },
      }),
      env,
    );
    const adminMeJson = (await adminMeRes.json()) as { user: { role: string; email: string } };
    expect(adminMeJson.user.role).toBe('admin');
    expect(adminMeJson.user.email).toBe('grace@gitforcad.dev');

    // Sign out invalidates the session
    const signOutRes = await app.fetch(
      new Request('http://localhost:5173/api/auth/sign-out', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost:5173',
          Cookie: cookie,
        },
        body: '{}',
      }),
      env,
    );
    expect(signOutRes.status).toBe(200);

    const afterSignOutMe = await app.fetch(
      new Request('http://localhost:5173/api/me', {
        headers: { Cookie: cookie },
      }),
      env,
    );
    const afterJson = (await afterSignOutMe.json()) as { user: unknown };
    expect(afterJson.user).toBeNull();
  });
});

describe('Full Sprint 1 Multi-Engineer PDM Vault E2E Workflow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles project CRUD, R2 presign/confirm/dedup, multi-user locking, Force-Unlock, requires_mesh toggles, and historical snapshot downloads', async () => {
    const { d1 } = createTestD1();
    const env = createTestEnv(d1);

    const alice = await signUpTestUser(env, {
      name: 'Alice Lead',
      email: 'alice@robotics.io',
    });
    const bob = await signUpTestUser(env, {
      name: 'Bob Mechanical',
      email: 'bob@robotics.io',
    });

    // 1. Create project & reject duplicate project slug with 409
    const createRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          name: 'Quadruped Robot Actuator',
          description: 'Cycloidal gearbox + brushless stator housing',
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as {
      project: { id: string; slug: string };
    };
    expect(project.slug).toBe('quadruped-robot-actuator');

    const dupSlugRes = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          name: 'Duplicate Vault',
          slug: 'quadruped-robot-actuator',
        }),
      }),
      env,
    );
    expect(dupSlugRes.status).toBe(409);

    // 2. Presign upload validation: reject ~$ SolidWorks temp files & unsupported extensions
    const tempUploadRes = await app.fetch(
      new Request('http://localhost:5173/api/blobs/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          files: [{ sha256: HASH_A, filename: '~$Housing.SLDPRT', sizeBytes: 512 }],
        }),
      }),
      env,
    );
    expect(tempUploadRes.status).toBe(400);

    const badExtRes = await app.fetch(
      new Request('http://localhost:5173/api/blobs/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          files: [{ sha256: HASH_A, filename: 'malware.exe', sizeBytes: 512 }],
        }),
      }),
      env,
    );
    expect(badExtRes.status).toBe(400);

    // Returns 503 if R2 credentials are unconfigured when uploading a new blob
    const unconfiguredEnv = createTestEnv(d1, { R2_SECRET_ACCESS_KEY: undefined });
    const noR2Presign = await app.fetch(
      new Request('http://localhost:5173/api/blobs/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          files: [{ sha256: HASH_A, filename: 'Housing.SLDPRT', sizeBytes: 120000 }],
        }),
      }),
      unconfiguredEnv,
    );
    expect(noR2Presign.status).toBe(503);

    // 3. Presign 5 blobs for v1 + v2 workflow
    const presignRes = await app.fetch(
      new Request('http://localhost:5173/api/blobs/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          files: [
            { sha256: HASH_A, filename: 'Housing.SLDPRT', sizeBytes: 120000 },
            { sha256: HASH_B, filename: 'Housing.stl', sizeBytes: 84000 },
            { sha256: HASH_C, filename: 'Actuator_Assy.SLDASM', sizeBytes: 45000 },
            { sha256: HASH_D, filename: 'Stator_Motor.step', sizeBytes: 62000 },
            { sha256: HASH_E, filename: 'Housing.SLDPRT', sizeBytes: 128000 },
          ],
        }),
      }),
      env,
    );
    expect(presignRes.status).toBe(200);
    const presignJson = (await presignRes.json()) as {
      uploads: Array<{ sha256: string; alreadyExists: boolean; uploadUrl: string | null }>;
    };
    expect(presignJson.uploads).toHaveLength(5);
    expect(presignJson.uploads.every((u) => !u.alreadyExists && Boolean(u.uploadUrl))).toBe(true);

    // 4. Confirm blobs via /api/blobs/confirm (verifies R2 HEAD check failure & success)
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Simulate missing upload in R2 (404 on HEAD) -> /api/blobs/confirm returns 400
    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 404 }));
    const failedConfirm = await app.fetch(
      new Request('http://localhost:5173/api/blobs/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ hashes: [HASH_A] }),
      }),
      env,
    );
    expect(failedConfirm.status).toBe(400);

    // Simulate all 5 blobs present in R2 (200 OK on HEAD)
    fetchSpy.mockImplementation(async () => new Response(null, { status: 200 }));
    const confirmRes = await app.fetch(
      new Request('http://localhost:5173/api/blobs/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          hashes: [HASH_A, HASH_B, HASH_C, HASH_D, HASH_E],
        }),
      }),
      env,
    );
    expect(confirmRes.status).toBe(200);
    fetchSpy.mockRestore();

    // Deduplicated blobs return 200 (uploadUrl: null) even on an unconfigured R2 environment!
    const dedupNoR2 = await app.fetch(
      new Request('http://localhost:5173/api/blobs/presign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          files: [{ sha256: HASH_A, filename: 'Housing.SLDPRT', sizeBytes: 120000 }],
        }),
      }),
      unconfiguredEnv,
    );
    expect(dedupNoR2.status).toBe(200);
    const dedupJson = (await dedupNoR2.json()) as {
      uploads: Array<{ alreadyExists: boolean; uploadUrl: string | null }>;
    };
    expect(dedupJson.uploads[0]).toMatchObject({ alreadyExists: true, uploadUrl: null });

    // 5. Commit v1 with 3 parts:
    //    - housing (CAD + Mesh -> SYNCED, printableInPack = true)
    //    - actuator_assy (.sldasm -> auto requiresMesh = false, SYNCED, printableInPack = false)
    //    - stator_motor (.step with default requiresMesh = true -> CAD_AHEAD initially)
    const v1CommitRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          message: 'v1 initial actuator import',
          changes: [
            {
              partSlug: 'housing',
              cadHash: HASH_A,
              cadFilename: 'Housing.SLDPRT',
              meshHash: HASH_B,
              meshFilename: 'Housing.stl',
            },
            {
              partSlug: 'actuator_assy',
              cadHash: HASH_C,
              cadFilename: 'Actuator_Assy.SLDASM',
            },
            {
              partSlug: 'stator_motor',
              cadHash: HASH_D,
              cadFilename: 'Stator_Motor.step',
            },
          ],
        }),
      }),
      env,
    );
    expect(v1CommitRes.status).toBe(201);
    const v1Body = (await v1CommitRes.json()) as {
      commit: { snapshotId: string; versionNumber: number };
    };
    expect(v1Body.commit.versionNumber).toBe(1);

    // Check project list reflects partCount = 3 and cadAheadCount = 1 (stator_motor)
    const listBeforeToggle = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        headers: { Cookie: alice.cookie },
      }),
      env,
    );
    const listJson1 = (await listBeforeToggle.json()) as {
      projects: Array<{ partCount: number; cadAheadCount: number; activeLockCount: number }>;
    };
    expect(listJson1.projects[0]).toMatchObject({
      partCount: 3,
      cadAheadCount: 1,
      activeLockCount: 0,
    });

    // Fetch project details by slug
    const detailV1Res = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.slug}`, {
        headers: { Cookie: alice.cookie },
      }),
      env,
    );
    const detailV1 = (await detailV1Res.json()) as {
      parts: Array<{
        id: string;
        partSlug: string;
        requiresMesh: boolean;
        state: string;
        printableInPack: boolean;
      }>;
    };
    const assyPart = detailV1.parts.find((p) => p.partSlug === 'actuator_assy')!;
    const motorPart = detailV1.parts.find((p) => p.partSlug === 'stator_motor')!;
    const housingPart = detailV1.parts.find((p) => p.partSlug === 'housing')!;

    expect(assyPart).toMatchObject({
      requiresMesh: false,
      state: 'SYNCED',
      printableInPack: false,
    });
    expect(motorPart).toMatchObject({
      requiresMesh: true,
      state: 'CAD_AHEAD',
      printableInPack: false,
    });

    // 6. Toggle requires_mesh via PATCH:
    //    - Rejects setting requiresMesh: true on .sldasm assembly with 400
    //    - Toggles reference .step motor to requiresMesh: false -> resolves to SYNCED & cadAheadCount drops to 0!
    const badAssyToggle = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${assyPart.id}/requires-mesh`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
          body: JSON.stringify({ requiresMesh: true }),
        },
      ),
      env,
    );
    expect(badAssyToggle.status).toBe(400);

    const motorToggleRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${motorPart.id}/requires-mesh`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
          body: JSON.stringify({ requiresMesh: false }),
        },
      ),
      env,
    );
    expect(motorToggleRes.status).toBe(200);

    const listAfterToggle = await app.fetch(
      new Request('http://localhost:5173/api/projects', {
        headers: { Cookie: alice.cookie },
      }),
      env,
    );
    const listJson2 = (await listAfterToggle.json()) as {
      projects: Array<{ cadAheadCount: number }>;
    };
    expect(listJson2.projects[0].cadAheadCount).toBe(0);

    // 7. HTTP Lock Lifecycle: Bob checks out [housing, stator_motor], Alice gets 409, Bob releases stator_motor,
    //    and Alice Force-Unlocks housing using expectedLockVersion
    const bobLockRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/locks/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
        body: JSON.stringify({
          partIds: [housingPart.id, motorPart.id],
          note: 'Checking stator clearance',
        }),
      }),
      env,
    );
    expect(bobLockRes.status).toBe(200);

    const aliceConflictRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/locks/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ partIds: [housingPart.id] }),
      }),
      env,
    );
    expect(aliceConflictRes.status).toBe(409);

    const bobReleaseRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/locks/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
        body: JSON.stringify({ partId: motorPart.id }),
      }),
      env,
    );
    expect(bobReleaseRes.status).toBe(200);

    // Alice breaks Bob's remaining lock on housing via explicit Force-Unlock
    const forceUnlockRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/locks/force-unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          partId: housingPart.id,
          expectedLockVersion: 1,
        }),
      }),
      env,
    );
    expect(forceUnlockRes.status).toBe(200);

    // 8. Alice checks out housing and commits v2 (updating CAD to HASH_E without updating mesh -> CAD_AHEAD)
    const aliceLockRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/locks/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ partIds: [housingPart.id] }),
      }),
      env,
    );
    expect(aliceLockRes.status).toBe(200);

    const v2CommitRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.id}/commits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          message: 'v2 thickened housing wall by 1.5mm',
          changes: [
            {
              partSlug: 'housing',
              cadHash: HASH_E,
              cadFilename: 'Housing.SLDPRT',
            },
          ],
        }),
      }),
      env,
    );
    expect(v2CommitRes.status).toBe(201);

    // 9. Historical Snapshot Inspection & Presigned GET Downloads (HEAD vs ?snapshotId=v1)
    const headDetailRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.slug}`, {
        headers: { Cookie: alice.cookie },
      }),
      env,
    );
    const headDetail = (await headDetailRes.json()) as {
      activeSnapshot: { versionNumber: number };
      parts: Array<{ partSlug: string; cadHash: string; state: string; lock: unknown }>;
    };
    expect(headDetail.activeSnapshot.versionNumber).toBe(2);
    const headHousing = headDetail.parts.find((p) => p.partSlug === 'housing')!;
    expect(headHousing).toMatchObject({
      cadHash: HASH_E,
      state: 'CAD_AHEAD',
      lock: null, // Lock automatically released on commit
    });

    const histDetailRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.slug}?snapshotId=${v1Body.commit.snapshotId}`,
        { headers: { Cookie: alice.cookie } },
      ),
      env,
    );
    expect(histDetailRes.status).toBe(200);
    const histDetail = (await histDetailRes.json()) as {
      activeSnapshot: { versionNumber: number };
      parts: Array<{ partSlug: string; cadHash: string; state: string }>;
    };
    expect(histDetail.activeSnapshot.versionNumber).toBe(1);
    expect(histDetail.parts.find((p) => p.partSlug === 'housing')).toMatchObject({
      cadHash: HASH_A,
      state: 'SYNCED',
    });

    // Unknown snapshotId returns 404
    const badSnapRes = await app.fetch(
      new Request(`http://localhost:5173/api/projects/${project.slug}?snapshotId=missing-snap`, {
        headers: { Cookie: alice.cookie },
      }),
      env,
    );
    expect(badSnapRes.status).toBe(404);

    // Presigned GET download on HEAD returns HASH_E, while ?snapshotId=v1 returns HASH_A — both with exact canonical `Housing.SLDPRT`!
    const dlHeadRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${housingPart.id}/download/cad`,
        { headers: { Cookie: alice.cookie } },
      ),
      env,
    );
    expect(dlHeadRes.status).toBe(200);
    const dlHead = (await dlHeadRes.json()) as {
      downloadUrl: string;
      filename: string;
      sha256: string;
    };
    expect(dlHead.sha256).toBe(HASH_E);
    expect(dlHead.filename).toBe('Housing.SLDPRT');
    expect(dlHead.downloadUrl).toContain(`blobs/${HASH_E}`);

    const dlV1Res = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${housingPart.id}/download/cad?snapshotId=${v1Body.commit.snapshotId}`,
        { headers: { Cookie: alice.cookie } },
      ),
      env,
    );
    expect(dlV1Res.status).toBe(200);
    const dlV1 = (await dlV1Res.json()) as { filename: string; sha256: string };
    expect(dlV1.sha256).toBe(HASH_A);
    expect(dlV1.filename).toBe('Housing.SLDPRT');

    // Download edge cases: invalid slot (400), missing mesh slot on .sldasm (404), unconfigured R2 (503)
    const badSlotRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${housingPart.id}/download/zeichnung`,
        { headers: { Cookie: alice.cookie } },
      ),
      env,
    );
    expect(badSlotRes.status).toBe(400);

    const missingMeshRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${assyPart.id}/download/mesh`,
        { headers: { Cookie: alice.cookie } },
      ),
      env,
    );
    expect(missingMeshRes.status).toBe(404);

    const unconfigDlRes = await app.fetch(
      new Request(
        `http://localhost:5173/api/projects/${project.id}/parts/${housingPart.id}/download/mesh`,
        { headers: { Cookie: alice.cookie } },
      ),
      unconfiguredEnv,
    );
    expect(unconfigDlRes.status).toBe(503);
  });
});
