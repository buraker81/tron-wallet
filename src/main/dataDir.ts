/**
 * The data folder (keys.json, vault.json, cache.sqlite…) stays `<appData>/tron-wallet` although the product name is
 * "Tron Wallet": Electron derives userData from the app name, and renaming it would hide an existing wallet's files.
 * Imported first by index.ts so every module sees the final path.
 */
import { app } from 'electron'
import { join } from 'node:path'

app.setPath('userData', join(app.getPath('appData'), 'tron-wallet'))
