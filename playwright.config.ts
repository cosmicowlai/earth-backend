import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

process.env.EARTH_E2E_DB_DIR ??= mkdtempSync(join(tmpdir(), 'earth-e2e-'));

export default defineConfig({
  testDir: './e2e',
  globalTeardown: './e2e/cleanup.ts',
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  workers: 1,
  use: {
    ...devices[
      process.env.EARTH_BROWSER === 'firefox'
        ? 'Desktop Firefox'
        : process.env.EARTH_BROWSER === 'webkit'
          ? 'Desktop Safari'
          : 'Desktop Chrome'
    ],
    baseURL: 'http://127.0.0.1:4417',
    channel: process.env.EARTH_E2E_BROWSER_CHANNEL || undefined,
    trace: 'retain-on-failure',
    permissions: ['geolocation'],
    geolocation: { latitude: 51.5, longitude: -0.1 },
  },
  webServer: [
    ...[
      { port: '4417', paywall: 'true' },
      { port: '4418', paywall: 'false' },
    ].map(({ port, paywall }) => ({
      command: `node --import tsx e2e/server.ts ${port} ${paywall}`,
      env: { TSX_TSCONFIG_PATH: 'tsconfig.json' },
      url: `http://127.0.0.1:${port}/api/health`,
      gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 5000 },
    })),
    {
      command:
        'npm --prefix ../earth-frontend run storybook -- --ci --no-open -p 4419',
      url: 'http://127.0.0.1:4419/iframe.html',
    },
  ],
});
