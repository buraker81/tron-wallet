// Stand-in for the `electron` package in unit tests (aliased in vitest.config.ts). The real package resolves to a
// path string and, when its binary is missing, tries to DOWNLOAD Electron on import; several test files doing that in
// parallel raced on the same dist folder ("Electron failed to install correctly"). Tests that need other behaviour
// still use vi.mock('electron', ...), which takes precedence over the alias.
import { tmpdir } from 'node:os'

export const app = { isPackaged: false, getPath: () => tmpdir(), whenReady: () => Promise.resolve(), on: () => {}, quit: () => {} }
export const dialog = {}
export const BrowserWindow = { getAllWindows: () => [] as unknown[], getFocusedWindow: () => null }
export const ipcMain = { handle: () => {}, on: () => {} }
export const Menu = {}
export const session = {}
export const shell = {}
export default { app, dialog, BrowserWindow, ipcMain, Menu, session, shell }
