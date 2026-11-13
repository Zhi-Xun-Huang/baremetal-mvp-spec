import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  plugins: [vue()],
  server: { host: '127.0.0.1', port: 5273, strictPort: true,
    proxy: { '/demo-api': { target: 'http://127.0.0.1:5280', ws: true } } },
  preview: { host: '127.0.0.1', port: 4273, strictPort: true,
    proxy: { '/demo-api': { target: 'http://127.0.0.1:5280', ws: true } } },
})
