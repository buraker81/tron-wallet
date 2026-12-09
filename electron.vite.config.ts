import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    // ADR 0047: the history engine runs in an Electron utility process; its entry is built next to index.js
    // (out/main/historyWorker.js) and forked by src/main/historyCache.ts
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts'), historyWorker: resolve(__dirname, 'src/main/historyWorker.ts') }
      }
    }
  },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {
    plugins: [react()],
    // W42: the renderer bundle was shipped unminified (electron-vite leaves minify off); minifying halves what the
    // window has to read and parse at start
    build: { minify: true }
  }
})
