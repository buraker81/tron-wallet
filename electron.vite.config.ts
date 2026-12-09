import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: { plugins: [externalizeDepsPlugin()] },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {
    plugins: [react()],
    // W42: the renderer bundle was shipped unminified (electron-vite leaves minify off); minifying halves what the
    // window has to read and parse at start
    build: { minify: true }
  }
})
