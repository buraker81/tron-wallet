import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

// Serves the renderer alone (no Electron preload), so mockApi.ts provides the data.
export default defineConfig({
  root: resolve(__dirname, '../src/renderer'),
  plugins: [react()],
  server: { port: Number(process.env.E2E_PORT) || 5470, strictPort: true, host: '127.0.0.1' },
  clearScreen: false
})
