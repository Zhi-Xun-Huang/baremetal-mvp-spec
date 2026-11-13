import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests/ui', fullyParallel: false, workers: 1,
  use: { baseURL: 'http://127.0.0.1:5274', viewport: { width: 1280, height: 900 }, trace: 'retain-on-failure' },
  webServer: { command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5274 --strictPort', url: 'http://127.0.0.1:5274', reuseExistingServer: false },
})
