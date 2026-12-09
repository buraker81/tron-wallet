// Renders build/icon.svg to build/icon.png (1024x1024) with Electron itself (no image tools needed):
//   npx electron scripts/render-icon.cjs
// electron-builder makes the .ico / .icns from build/icon.png.
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const svg = readFileSync(join(__dirname, '../build/icon.svg'), 'utf8')
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, useContentSize: true, webPreferences: { offscreen: true } })
  win.webContents.setZoomFactor(1)
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<html><body style="margin:0;overflow:hidden">${svg}</body></html>`))
  await new Promise((r) => setTimeout(r, 300))
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 })
  const out = img.getSize().width === 1024 ? img : img.resize({ width: 1024, height: 1024 })
  writeFileSync(join(__dirname, '../build/icon.png'), out.toPNG())
  writeFileSync(join(__dirname, '../resources/icon.png'), out.resize({ width: 256, height: 256 }).toPNG())
  console.log('icon.png', out.getSize())
  app.quit()
})
