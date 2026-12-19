import {defineConfig} from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '*.spec.ts',
  timeout: 100_000,
  workers: 1,
  reporter: 'list',
  use: {
    browserName: process.env.QA_BROWSER === 'webkit' ? 'webkit' : 'chromium',
    actionTimeout: 12_000,
    navigationTimeout: 15_000,
    channel: process.env.QA_BROWSER_CHANNEL || undefined,
    trace: 'retain-on-failure',
  },
});
