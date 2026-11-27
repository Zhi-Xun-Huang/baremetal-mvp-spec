import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests/ui', fullyParallel: false, workers: 1,
  use: { baseURL: 'http://127.0.0.1:5374', channel: process.env.AIDC_TEST_BROWSER_CHANNEL || undefined, viewport: { width: 1280, height: 900 }, trace: 'retain-on-failure' },
  webServer: { command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5374 --strictPort', url: 'http://127.0.0.1:5374', reuseExistingServer: false },
})
