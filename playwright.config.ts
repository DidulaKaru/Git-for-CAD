import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, defineConfig, devices } from '@playwright/test';

const E2E_PORT = Number(process.env.E2E_PORT ?? 4177);
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;

/**
 * Uses Playwright's managed Chromium binary when present, or falls back to any
 * already-cached Chromium revision inside the local `ms-playwright` browser cache
 * so E2E runs work cleanly offline without downloading another browser revision.
 */
function resolveChromiumExecutablePath(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }

  try {
    const defaultExe = chromium.executablePath();
    if (defaultExe && fs.existsSync(defaultExe)) {
      return undefined;
    }
  } catch {
    // Fall through to cached ms-playwright lookup
  }

  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : undefined,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter((dir): dir is string => Boolean(dir && fs.existsSync(dir)));

  for (const cacheRoot of cacheRoots) {
    const entries = fs
      .readdirSync(cacheRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

    for (const dirName of entries) {
      const candidates = [
        path.join(cacheRoot, dirName, 'chrome-win64', 'chrome.exe'),
        path.join(cacheRoot, dirName, 'chrome-win', 'chrome.exe'),
        path.join(cacheRoot, dirName, 'chrome-linux', 'chrome'),
        path.join(cacheRoot, dirName, 'chrome-linux64', 'chrome'),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  return undefined;
}

const resolvedExecutablePath = resolveChromiumExecutablePath();

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  timeout: 60_000,
  expect: {
    timeout: 12_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    ...(resolvedExecutablePath
      ? { launchOptions: { executablePath: resolvedExecutablePath } }
      : {}),
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'node e2e/test-server.ts',
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
