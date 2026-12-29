// Window-control IPC for the custom titlebar.
//
// On Windows the OS chrome is hidden via `titleBarStyle: 'hidden'` +
// `titleBarOverlay` (NOT frame:false — that drops non-client hit-testing).
// The renderer draws its own drag strip and a ☰ menu, and drives minimize /
// maximize / close through these channels.

import { BrowserWindow, ipcMain, shell, type IpcMainEvent } from 'electron'
import {
  DESKTOP_EDIT_ACTION_CHANNEL,
  DESKTOP_GET_MAXIMIZE_CHANNEL,
  DESKTOP_MAXIMIZE_CHANNEL,
  DESKTOP_OPEN_EXTERNAL_CHANNEL,
  DESKTOP_TITLEBAR_THEME_CHANNEL,
  DESKTOP_VIEW_ACTION_CHANNEL,
  DESKTOP_WINDOW_ACTION_CHANNEL,
  type DesktopEditAction,
  type DesktopViewAction,
  type DesktopWindowAction,
  type TitlebarThemePayload,
} from '../shared/desktop-bridge.js'
import { createLogger } from '../server/log.js'
import { externalHttpUrl } from './browser-url.js'

const log = createLogger('desktop')

function targetWindow(evt: IpcMainEvent): BrowserWindow | null {
  // Prefer the window that sent the frame; fall back to focused / first.
  const fromEvent = BrowserWindow.fromWebContents(evt.sender)
  if (fromEvent && !fromEvent.isDestroyed()) return fromEvent
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
}

/** Window actions that need a live window. `quit` is app-level and handled by
 *  the IPC listener before target resolution. */
type DesktopWindowControl = Exclude<DesktopWindowAction, 'quit'>

function applyWindowAction(win: BrowserWindow, action: DesktopWindowControl): void {
  switch (action) {
    case 'minimize':
      win.minimize()
      return
    case 'maximize':
      win.maximize()
      return
    case 'unmaximize':
      win.unmaximize()
      return
    case 'toggle-maximize':
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
      return
    case 'close':
      win.close()
      return
  }
}

function applyEditAction(evt: IpcMainEvent, action: DesktopEditAction): void {
  const wc = evt.sender
  switch (action) {
    case 'undo':
      wc.undo()
      return
    case 'redo':
      wc.redo()
      return
    case 'cut':
      wc.cut()
      return
    case 'copy':
      wc.copy()
      return
    case 'paste':
      wc.paste()
      return
    case 'selectAll':
      wc.selectAll()
      return
  }
}

function applyViewAction(win: BrowserWindow, action: DesktopViewAction): void {
  const wc = win.webContents
  switch (action) {
    case 'reload':
      wc.reload()
      return
    case 'force-reload':
      wc.reloadIgnoringCache()
      return
    case 'toggle-devtools':
      wc.toggleDevTools()
      return
    case 'zoom-in':
      wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 10))
      return
    case 'zoom-out':
      wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3))
      return
    case 'zoom-reset':
      wc.setZoomLevel(0)
      return
    case 'toggle-fullscreen':
      win.setFullScreen(!win.isFullScreen())
      return
  }
}

function isTitlebarTheme(value: unknown): value is TitlebarThemePayload {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.color === 'string' &&
    typeof v.symbolColor === 'string' &&
    typeof v.height === 'number' &&
    Number.isFinite(v.height) &&
    v.height > 0
  )
}

/** Normalize an external http(s) URL for the OS browser. Credential-bearing
 *  URLs and every non-network scheme are refused (same policy the side-panel
 *  browser guest uses). */
function openExternalUrl(raw: string): void {
  const url = externalHttpUrl(raw)
  if (url !== null) void shell.openExternal(url)
}

/** Keep the application window from spawning raw child BrowserWindows:
 *  `target="_blank"` / `window.open` / a same-window navigation outside the
 *  app origin all go to the OS browser instead, and anything that is not an
 *  http(s) URL is simply denied. */
export function attachExternalLinkPolicy(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    // The initial `crw://app/` load goes through loadURL (not will-navigate),
    // but keep the app origin explicitly allowed for in-app navigations.
    if (url.startsWith('crw://app/')) return
    event.preventDefault()
    openExternalUrl(url)
  })
}

/**
 * Register window-control IPC. Safe to call once after app ready.
 * Also mirrors maximize/unmaximize onto each window's webContents so the
 * renderer can update its ☰ Window menu labels.
 * @param onQuit called for the renderer's `quit` window action (Windows
 *   ☰ File → Quit) — the host's app-level quit flow.
 */
export function wireWindowControls(onQuit: () => void): void {
  ipcMain.on(DESKTOP_WINDOW_ACTION_CHANNEL, (evt, action: DesktopWindowAction) => {
    // Quit is app-level and must work even if the sender's window has already
    // been destroyed; every other action needs a live target window.
    if (action === 'quit') {
      onQuit()
      return
    }
    const win = targetWindow(evt)
    if (!win) return
    applyWindowAction(win, action)
  })

  ipcMain.on(DESKTOP_EDIT_ACTION_CHANNEL, (evt, action: DesktopEditAction) => {
    applyEditAction(evt, action)
  })

  ipcMain.on(DESKTOP_VIEW_ACTION_CHANNEL, (evt, action: DesktopViewAction) => {
    const win = targetWindow(evt)
    if (!win) return
    applyViewAction(win, action)
  })

  ipcMain.on(DESKTOP_TITLEBAR_THEME_CHANNEL, (evt, payload: unknown) => {
    if (!isTitlebarTheme(payload)) {
      log.warn('ignoring malformed titlebar theme payload')
      return
    }
    const win = targetWindow(evt)
    if (!win) return
    // Only windows created with `titleBarOverlay` accept the call — on every
    // other platform Electron throws `Titlebar overlay is not enabled`, and an
    // exception escaping an ipcMain.on listener is an uncaughtException that
    // kills the app (fatal reporting records then exits). buildWindow passes
    // titleBarOverlay on win32 and linux (macOS keeps traffic lights), so
    // mirror that condition here — do not rely on the "no-op elsewhere"
    // assumption: it is false on Linux. try/catch stays as the belt for
    // future drift between the two conditions.
    if (process.platform !== 'win32' && process.platform !== 'linux') return
    try {
      win.setTitleBarOverlay({
        color: payload.color,
        symbolColor: payload.symbolColor,
        height: payload.height,
      })
    } catch (err) {
      log.warn(`setTitleBarOverlay failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  })

  // Initial maximize snapshot: the ☰ Window menu must not seed a stale
  // "Maximize" label when the window is already maximized at subscribe time.
  ipcMain.on(DESKTOP_GET_MAXIMIZE_CHANNEL, (evt) => {
    const win = targetWindow(evt)
    if (!win) return
    evt.sender.send(DESKTOP_MAXIMIZE_CHANNEL, win.isMaximized())
  })

  // External links must go through the OS browser. Without this, a renderer
  // window.open(url) on a frameless Electron window spawns a raw BrowserWindow.
  ipcMain.on(DESKTOP_OPEN_EXTERNAL_CHANNEL, (_evt, url: unknown) => {
    if (typeof url !== 'string') return
    openExternalUrl(url)
  })
}

/** Attach maximize-state mirroring to a newly created window. */
export function attachMaximizeMirror(win: BrowserWindow): void {
  const send = () => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(DESKTOP_MAXIMIZE_CHANNEL, win.isMaximized())
  }
  win.on('maximize', send)
  win.on('unmaximize', send)
  win.on('enter-full-screen', send)
  win.on('leave-full-screen', send)
}
