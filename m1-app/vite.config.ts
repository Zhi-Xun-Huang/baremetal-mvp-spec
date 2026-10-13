import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
export default defineConfig(({ mode }) => {
  const isolated = mode === 'offline-test'
  const proxy = { '/offline-api': { target: isolated ? 'http://127.0.0.1:5193' : 'http://127.0.0.1:5180', changeOrigin: true } }
  return { plugins: [vue()], server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy }, preview: { host: '127.0.0.1', port: isolated ? 4183 : 4173, strictPort: true, proxy }, test: { environment: 'jsdom', include: ['tests/unit/**/*.test.ts', 'tests/components/**/*.test.ts'] } }
})
