import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests/e2e', testMatch: ['offline.spec.ts', 'deployments.spec.ts', 'recipes.spec.ts', 'batches.spec.ts', 'evidence.spec.ts', 'lifecycle.spec.ts'], outputDir: './test-results/offline', workers: 1, timeout: 180_000,
  use: { baseURL: 'http://127.0.0.1:4183', browserName: 'chromium', viewport: { width: 1440, height: 900 }, trace: 'retain-on-failure' },
  webServer: [
    { command: 'node offline/server.mjs --isolated-test', url: 'http://127.0.0.1:5193/offline-api/v1/session', reuseExistingServer: false, timeout: 30_000 },
    { command: 'pnpm exec vite preview --mode offline-test --host 127.0.0.1 --port 4183 --strictPort', url: 'http://127.0.0.1:4183', reuseExistingServer: false, timeout: 30_000 },
  ],
  reporter: [['list'], ['html', { outputFolder: 'playwright-report/offline', open: 'never' }]],
})
