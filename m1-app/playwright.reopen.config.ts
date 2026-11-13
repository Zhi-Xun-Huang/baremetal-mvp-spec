import { defineConfig } from '@playwright/test'
// Existing user-owned preview: read-only test, no service start/stop, no screenshots or imported data export.
export default defineConfig({
  testDir: './tests/manual', testMatch: 'live-offline-reopen.spec.ts', outputDir: './test-results/reopen', workers: 1, timeout: 45000,
  use: { baseURL: 'http://127.0.0.1:5173', browserName: 'chromium', trace: 'off' },
  reporter: [['list']],
})
