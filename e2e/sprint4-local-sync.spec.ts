import { expect, test } from '@playwright/test';

const OPFS_DIR_NAME = 'rover-cad-e2e';

const CHASSIS_CAD_V1 = 'SOLIDWORKS-PART-CHASSIS-MK1-BASE-GEOMETRY-0001';
const CHASSIS_STL_V1 = [
  'solid chassis_v1',
  '  facet normal 0 0 1',
  '    outer loop',
  '      vertex 0 0 0',
  '      vertex 100 0 0',
  '      vertex 0 60 0',
  '    endloop',
  '  endfacet',
  'endsolid chassis_v1',
].join('\n');
const ROVER_ASSY_V1 = 'SOLIDWORKS-ASSEMBLY-ROVER-TOP-LEVEL-REFERENCES-CHASSIS-SLDPRT-V1';
const CHASSIS_CAD_V2 = 'SOLIDWORKS-PART-CHASSIS-MK2-WIDENED-MOUNTING-HOLES-8MM-CTRL-S-EDIT';

test.describe('Sprint 4 — Zero-Install Local CAD Sync E2E (Chromium OPFS)', () => {
  test('links OPFS folder, filters SolidWorks ~$ noise, commits v1 & Ctrl+S v2 delta, and pulls deleted canonical files', async ({
    page,
  }) => {
    // Inject __gitForCadDirectoryPickerOverride backed by real Chromium OPFS before the app loads
    await page.addInitScript((dirName: string) => {
      const win = window as unknown as {
        __gitForCadDirectoryPickerOverride?: () => Promise<FileSystemDirectoryHandle>;
      };
      win.__gitForCadDirectoryPickerOverride = async () => {
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle(dirName, { create: true });
      };
    }, OPFS_DIR_NAME);

    await page.goto('/');

    // 1. Sign up an engineer in <AuthScreen>
    await page.getByRole('tab', { name: 'Create Account' }).click();
    await page.locator('#signup-name').fill('Elena Vance');
    await page.locator('#signup-email').fill('elena@gitforcad.dev');
    await page.locator('#signup-password').fill('MechanicalSyncPass123!');
    await page.getByRole('button', { name: 'Create Vault Account' }).click();

    await expect(page.getByText('Engineering Assemblies & Vaults')).toBeVisible();

    // Create project "Rover Local Sync"
    await page.getByRole('button', { name: /Create First Project|New Project/i }).first().click();
    await page.locator('#project-name').fill('Rover Local Sync');
    await page.getByRole('button', { name: 'Create Project' }).click();

    await expect(page.getByTestId('link-local-folder-btn')).toBeVisible();

    // 2. Populate the real Chromium OPFS directory with CAD/Mesh files + SolidWorks/OS noise
    await page.evaluate(
      async ({ dirName, files }) => {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(dirName, { create: true });

        // Clean any pre-existing OPFS entries for deterministic runs
        const existingNames: string[] = [];
        for await (const [name] of (
          dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> }
        ).entries()) {
          existingNames.push(name);
        }
        for (const name of existingNames) {
          await dir.removeEntry(name, { recursive: true });
        }

        for (const [filename, content] of Object.entries(files)) {
          const fh = await dir.getFileHandle(filename, { create: true });
          const writable = await fh.createWritable();
          await writable.write(content);
          await writable.close();
        }
      },
      {
        dirName: OPFS_DIR_NAME,
        files: {
          'Chassis.SLDPRT': CHASSIS_CAD_V1,
          'Chassis.stl': CHASSIS_STL_V1,
          'Rover_Assy.SLDASM': ROVER_ASSY_V1,
          '~$Chassis.SLDPRT': 'solidworks-temp-lock-owner-elena',
          'Thumbs.db': 'windows-explorer-thumbnail-cache',
        },
      },
    );

    // 3. Click Link Local Folder
    await page.getByTestId('link-local-folder-btn').click();
    await expect(page.getByTestId('local-sync-panel')).toBeVisible();
    await expect(page.getByTestId('linked-folder-name')).toHaveText(OPFS_DIR_NAME);

    // 4. Verify noise banner filters ~$Chassis.SLDPRT & Thumbs.db, while push section lists chassis & rover_assy
    const noiseBanner = page.getByTestId('sync-ignored-noise-banner');
    await expect(noiseBanner).toBeVisible();
    await expect(noiseBanner).toContainText('~$Chassis.SLDPRT');
    await expect(noiseBanner).toContainText('Thumbs.db');

    const pushSection = page.getByTestId('sync-push-section');
    await expect(pushSection).toBeVisible();
    await expect(page.getByTestId('sync-push-part-chassis')).toBeVisible();
    const assyRow = page.getByTestId('sync-push-part-rover_assy');
    await expect(assyRow).toBeVisible();
    await expect(assyRow).toContainText('.sldasm (requires_mesh=false)');

    // 5. Commit v1 via Sync Push Delta
    await page.getByTestId('sync-commit-message').fill('Initial local sync v1');
    const pushBtnV1 = page.getByTestId('sync-push-btn');
    await expect(pushBtnV1).toContainText('Sync Push Delta (v1)');
    await pushBtnV1.click();

    // 6. Verify v1 committed atomically in UI & API
    await expect(page.getByTestId('sync-all-clean-banner')).toBeVisible();
    await expect(page.getByTestId('sync-in-sync-count')).toContainText('3 synced slots');

    const v1ApiDetail = await page.evaluate(async () => {
      const res = await fetch('/api/projects/rover-local-sync', { credentials: 'same-origin' });
      return (await res.json()) as {
        project: { id: string; latestVersionNumber: number };
        parts: Array<{
          id: string;
          partSlug: string;
          state: string;
          requiresMesh: boolean;
          cadFilename: string | null;
          meshFilename: string | null;
        }>;
      };
    });

    expect(v1ApiDetail.project.latestVersionNumber).toBe(1);
    const v1Chassis = v1ApiDetail.parts.find((p) => p.partSlug === 'chassis')!;
    const v1Assy = v1ApiDetail.parts.find((p) => p.partSlug === 'rover_assy')!;
    expect(v1Chassis.state).toBe('SYNCED');
    expect(v1Chassis.requiresMesh).toBe(true);
    expect(v1Assy.state).toBe('SYNCED');
    expect(v1Assy.requiresMesh).toBe(false);

    // Confirm R2 received exactly 3 blobs for v1 (Chassis.SLDPRT, Chassis.stl, Rover_Assy.SLDASM)
    const r2StatsAfterV1 = (await (await page.request.get('/__e2e/r2-stats')).json()) as {
      putCount: number;
    };
    expect(r2StatsAfterV1.putCount).toBe(3);

    // 7. Simulate a local SolidWorks Ctrl+S edit modifying Chassis.SLDPRT + creating ~$Rover_Assy.SLDASM noise
    const deltaPlanResponse = await page.evaluate(
      async ({ dirName, projectId, updatedCad }) => {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(dirName, { create: false });

        // Modify Chassis.SLDPRT bytes (Ctrl+S)
        const cadHandle = await dir.getFileHandle('Chassis.SLDPRT', { create: true });
        const cadWritable = await cadHandle.createWritable();
        await cadWritable.write(updatedCad);
        await cadWritable.close();

        // Drop SolidWorks ~$ assembly temp lock noise
        const lockHandle = await dir.getFileHandle('~$Rover_Assy.SLDASM', { create: true });
        const lockWritable = await lockHandle.createWritable();
        await lockWritable.write('solidworks-open-assembly-lock');
        await lockWritable.close();

        // Hash every file in the OPFS folder and verify POST /api/projects/:id/sync/delta-plan
        const localFiles: Array<{ filename: string; sha256: string; sizeBytes: number }> = [];
        for await (const [name, handle] of (
          dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemFileHandle]> }
        ).entries()) {
          if (handle.kind !== 'file') continue;
          const file = await handle.getFile();
          const buf = await file.arrayBuffer();
          const digest = await crypto.subtle.digest('SHA-256', buf);
          const hex = Array.from(new Uint8Array(digest))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          localFiles.push({ filename: name, sha256: hex, sizeBytes: file.size });
        }

        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/sync/delta-plan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ localFiles }),
        });
        return {
          status: res.status,
          body: (await res.json()) as {
            toPush: Array<{
              partSlug: string;
              cad: { filename: string; changed: boolean } | null;
              mesh: { filename: string; changed: boolean } | null;
            }>;
            ignoredFiles: Array<{ filename: string; reason: string }>;
            inSyncCount: number;
          },
        };
      },
      {
        dirName: OPFS_DIR_NAME,
        projectId: v1ApiDetail.project.id,
        updatedCad: CHASSIS_CAD_V2,
      },
    );

    expect(deltaPlanResponse.status).toBe(200);
    expect(deltaPlanResponse.body.toPush).toHaveLength(1);
    expect(deltaPlanResponse.body.toPush[0].partSlug).toBe('chassis');
    expect(deltaPlanResponse.body.toPush[0].cad?.changed).toBe(true);
    expect(deltaPlanResponse.body.toPush[0].mesh?.changed).toBe(false);
    expect(deltaPlanResponse.body.inSyncCount).toBe(2);
    expect(
      deltaPlanResponse.body.ignoredFiles.some(
        (f) => f.filename === '~$Rover_Assy.SLDASM' && f.reason === 'SOLIDWORKS_TEMP_LOCK',
      ),
    ).toBe(true);

    // 8. Let the watcher auto-detect the Ctrl+S delta (polling/observer), then commit v2
    await expect(page.getByTestId('sync-push-section')).toBeVisible();
    await expect(page.getByTestId('sync-push-part-chassis')).toBeVisible();
    await expect(page.getByTestId('sync-push-part-rover_assy')).toHaveCount(0);
    await expect(page.getByTestId('sync-ignored-noise-banner')).toContainText('~$Rover_Assy.SLDASM');

    await page.getByTestId('sync-commit-message').fill('Widened chassis holes via local Ctrl+S');
    const pushBtnV2 = page.getByTestId('sync-push-btn');
    await expect(pushBtnV2).toContainText('Sync Push Delta (v2)');
    await pushBtnV2.click();

    await expect(page.getByTestId('sync-all-clean-banner')).toBeVisible();

    // Verify ONLY 1 additional blob was uploaded to R2 for v2 (total 3 -> 4)
    const r2StatsAfterV2 = (await (await page.request.get('/__e2e/r2-stats')).json()) as {
      putCount: number;
    };
    expect(r2StatsAfterV2.putCount).toBe(4);

    // Verify v2 committed atomically and chassis transitioned to CAD_AHEAD
    const v2ApiDetail = await page.evaluate(async () => {
      const res = await fetch('/api/projects/rover-local-sync', { credentials: 'same-origin' });
      return (await res.json()) as {
        project: { latestVersionNumber: number };
        parts: Array<{ partSlug: string; state: string; cadVersion: number; meshVersion: number }>;
      };
    });
    expect(v2ApiDetail.project.latestVersionNumber).toBe(2);
    const v2Chassis = v2ApiDetail.parts.find((p) => p.partSlug === 'chassis')!;
    expect(v2Chassis.state).toBe('CAD_AHEAD');
    expect(v2Chassis.cadVersion).toBe(2);
    expect(v2Chassis.meshVersion).toBe(1);
    await expect(page.getByText('CAD_AHEAD').first()).toBeVisible();

    // 9. Delete Rover_Assy.SLDASM from local OPFS folder, rescan, pull missing, and verify restored bytes
    await page.evaluate(async (dirName: string) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(dirName, { create: false });
      await dir.removeEntry('Rover_Assy.SLDASM');
    }, OPFS_DIR_NAME);

    await page.getByTestId('sync-rescan-btn').click();

    const pullSection = page.getByTestId('sync-pull-section');
    await expect(pullSection).toBeVisible();
    await expect(pullSection).toContainText('Rover_Assy.SLDASM');

    const pullBtn = page.getByTestId('sync-pull-btn');
    await expect(pullBtn).toContainText('Sync Pull Missing (1)');
    await pullBtn.click();

    await expect(page.getByTestId('sync-all-clean-banner')).toBeVisible();
    await expect(page.getByTestId('sync-pull-section')).toHaveCount(0);

    // Verify Rover_Assy.SLDASM is restored in Chromium OPFS with exact canonical filename & identical bytes
    const restoredState = await page.evaluate(async (dirName: string) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(dirName, { create: false });

      const filenames: string[] = [];
      for await (const [name] of (
        dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> }
      ).entries()) {
        filenames.push(name);
      }

      const fh = await dir.getFileHandle('Rover_Assy.SLDASM', { create: false });
      const file = await fh.getFile();
      const text = await file.text();
      return {
        filenames: filenames.sort((a, b) => a.localeCompare(b)),
        restoredName: file.name,
        restoredText: text,
      };
    }, OPFS_DIR_NAME);

    expect(restoredState.restoredName).toBe('Rover_Assy.SLDASM');
    expect(restoredState.restoredText).toBe(ROVER_ASSY_V1);
    expect(restoredState.filenames).toContain('Rover_Assy.SLDASM');
    expect(restoredState.filenames.some((name) => /_v\d+\./i.test(name))).toBe(false);
  });
});
