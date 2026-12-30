// Electron main process — the desktop host.
//
// Construction of the server context (stores, SessionManager, Hono app) is
// shared with the web launcher via server/bootstrap.ts. This host adds only:
//   - the shared ~/.claude-react-web state root (see boot()); older desktop
//     state under userData is migrated into it once
//   - a default session workspace derived from the user's session history,
//     because a GUI launch has no meaningful `process.cwd()` (see boot())
//   - a custom `crw://` protocol that serves the built client and proxies
//     /api/* into the in-process Hono app (no TCP port, no CORS surface)
//   - MessageChannel-backed realtime: one SessionConnection per renderer,
//     writing through a PortFrameSink
//   - the application lifecycle (window, shutdown)
//
// There is NO HTTP server and NO WebSocket: the renderer talks to the host
// only through the preload bridge.

import { app, BrowserWindow, crashReporter, dialog, ipcMain, MessageChannelMain, nativeTheme, powerMonitor, protocol } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, normalize, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServerContext, type ServerContext } from '../server/bootstrap.js'
import { defaultStateDir, SessionStore } from '../server/persistence.js'
import { installFatalReporting, recordDurable } from '../server/fatal-report.js'
import { DesktopRunBreadcrumb, pruneCrashDumps } from './crash-forensics.js'
import { pickLastUsedCwd } from '../server/default-cwd.js'
import { SessionConnection } from '../server/frame-bridge.js'
import { PortFrameSink } from './frame-sink-ipc.js'
import { installAppMenu, nativeMenuLocale } from './menu.js'
import { attachExternalLinkPolicy, attachMaximizeMirror, wireWindowControls } from './window-controls.js'
import { DESKTOP_BROWSER_ACQUIRE_CHANNEL, DESKTOP_BROWSER_RELEASE_CHANNEL, DESKTOP_MENU_LOCALE_CHANNEL, DESKTOP_SHOW_WINDOW_CHANNEL, DESKTOP_UPDATE_ACTION_CHANNEL, DESKTOP_UPDATE_GET_STATE_CHANNEL, DESKTOP_UPDATE_STATE_CHANNEL, TITLEBAR_HEIGHT_PX, type DesktopUpdateState } from '../shared/desktop-bridge.js'
import { setupAutoUpdate, type DesktopUpdateController } from './updater.js'
import { prepareDesktopStateDir } from './state.js'
import { DesktopTray } from './tray.js'
import { DesktopBackgroundNotice } from './background-notice.js'
import { DesktopBrowserGuests } from './browser-guests.js'
import { shouldConfirmQuit, type DesktopQuitInspection } from './quit-confirmation.js'
import type { WsClientFrame } from '../shared/ws-protocol.js'
import { DICTIONARIES } from '../shared/i18n/dictionaries/index.js'
import { translate } from '../shared/i18n/translate.js'
import type { CommonKey } from '../shared/i18n/dictionaries/en/common.js'
import { createLogger } from '../server/log.js'

const log = createLogger('desktop')

// ── Crash forensics ────────────────────────────────────────────────────
// Armed at module load, before any window exists: crashpad must be started
// before the first renderer is created, and the durable death/lifecycle
// reporters must be armed before the single-instance check can exit (the
// state dir is re-pointed at the boot-resolved root in boot()). See
// .agents/notes/implemented/architecture/2026-12-17-desktop-crash-forensics.md.
crashReporter.start({ uploadToServer: false })
installFatalReporting(defaultStateDir(), { scope: 'desktop' })

/** How the current quit flow was entered; stamped on the durable trail. */
let quitSource: string | undefined
/** Run breadcrumb, created in boot() once the state dir is resolved. */
let breadcrumb: DesktopRunBreadcrumb | null = null

/** Record a durable lifecycle line and mirror the event into the run
 *  breadcrumb so a death right after shows the last thing that happened. */
function note(event: string, message: string = event): void {
  recordDurable(message)
  breadcrumb?.event(event)
}

/** Mark the entry point that asked the app to quit (first writer wins). */
function markQuitSource(source: string): void {
  if (quitSource === undefined) quitSource = source
}

const here = fileURLToPath(new URL('.', import.meta.url))
/** Built client (vite build → dist/client). Resolved relative to the bundle. */
const CLIENT_DIR = resolvePath(here, '..', 'client')

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'crw',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

let ctx: ServerContext | null = null
/** Locale the native menu is currently built with. Starts from the OS so the
 *  menu is usable before the renderer mounts, then follows the renderer's
 *  reported preference. Windows never builds a menu; the value is inert. */
let menuLocale = nativeMenuLocale()
/** The app's only window. Held at module scope so tray/second-instance
 *  activation can reveal it without relying on a boot-scope closure. */
let mainWindow: BrowserWindow | null = null
/** The main window waiting for its first-paint reveal; showPrimaryWindow must
 *  not show it early (that would bring back the pre-theme window frame). */
let mainWindowPendingReveal: BrowserWindow | null = null
/** Side-panel browser webview guests; leases die with their owner window. */
const browserGuests = new DesktopBrowserGuests()
/** Windows tray; present for the whole run once created. */
let tray: DesktopTray | null = null
/** First-close explanation (Windows only). */
let backgroundNotice: DesktopBackgroundNotice | undefined
/** True once boot() finished building the first window; second-instance /
 *  activate events before that must not race a second buildWindow(). */
let booted = false
/** True once the real quit flow starts; the close handler then lets windows
 *  close instead of hiding them. */
let quitting = false
/** True once the server context finished shutting down and `app.quit()` may
 *  proceed. Prevents a second quit from racing the store flushes. */
let shutdownReady = false
/** Set while the OS is shutting down/restarting/logging off: skips the task
 *  confirmation. */
let sessionEnding = false
/** One-shot bypass armed by electron-updater's quitAndInstall(). */
let skipQuitConfirmation = false
/** In-flight quit decision, so repeated quit requests join it. */
let quitDecision: Promise<void> | null = null
/** Latest desktop update state; the renderer's GET seeds from it. */
let updateState: DesktopUpdateState = { kind: 'idle' }
/** Set once setupAutoUpdate wired a feed; the update button's action entry. */
let updateController: DesktopUpdateController | null = null
/** Live realtime connections, keyed by an incrementing id. `owner` is the
 *  renderer's webContents id so a disconnect tears down only its own. */
const connections = new Map<number, { conn: SessionConnection; owner: number }>()
let connSeq = 0

/** Content types for the handful of asset extensions the client emits. */
const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

/** Serve one client asset from CLIENT_DIR, path-traversal-safe. Falls back to
 *  index.html for unknown paths (SPA routing), with no-store so the renderer
 *  never caches a stale bundle. */
function serveClient(pathname: string): Response {
  const clean = pathname.replace(/^\/+/, '')
  const candidate = resolvePath(CLIENT_DIR, normalize(clean))
  // Reject anything that escaped CLIENT_DIR.
  if (candidate !== CLIENT_DIR && !candidate.startsWith(CLIENT_DIR + sep)) {
    return new Response('forbidden', { status: 403 })
  }
  const filePath = existsSync(candidate) && extname(candidate) ? candidate : join(CLIENT_DIR, 'index.html')
  const body = readFileSync(filePath)
  const type = MIME[extname(filePath)] ?? 'application/octet-stream'
  return new Response(body, {
    headers: { 'content-type': type, 'cache-control': 'no-store' },
  })
}

async function registerProtocol(): Promise<void> {
  protocol.handle('crw', async (req) => {
    const url = new URL(req.url)
    // crw://app/<path> — the host segment is ignored; the path is what matters.
    if (!ctx) return new Response('host not ready', { status: 503 })

    // Everything under /api/* runs through the exact same Hono app the web
    // server mounts, in-process. Building a Request from the electron Request
    // keeps REST semantics (methods, bodies, headers) identical.
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
      const request = new Request(url.toString(), {
        method: req.method,
        headers: req.headers,
        body: hasBody ? await req.arrayBuffer() : undefined,
        // @ts-expect-error duplex is required by undici for streamed bodies
        duplex: hasBody ? 'half' : undefined,
      })
      return ctx.app.fetch(request)
    }

    return serveClient(url.pathname)
  })
}

/** Resolve one shell string through the same dictionaries the native menu
 *  uses. The desktop host has no React locale context, so `menuLocale` (OS
 *  locale, then the renderer's reported preference) is the single source. */
function shellText(key: CommonKey, params?: Readonly<Record<string, string | number>>): string {
  return translate(DICTIONARIES, menuLocale, 'common', key, params)
}

/** Packaged builds get the ICO through electron-builder's extraResources;
 *  `npm run desktop` reads it straight from the checkout. */
function trayIconPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'tray.ico')
    : resolvePath(here, '..', '..', 'desktop', 'build', 'icon.ico')
}

/** Hide without destroying the renderer. A fullscreen macOS window cannot be
 *  hidden directly (the space would be left black), so leave fullscreen
 *  first. */
function hideMainWindow(win: BrowserWindow): void {
  if (process.platform === 'darwin' && win.isFullScreen()) {
    win.once('leave-full-screen', () => {
      if (!win.isDestroyed()) win.hide()
    })
    win.setFullScreen(false)
  } else {
    win.hide()
  }
}

/** Reveal the primary window, recreating it only when it was really
 *  destroyed. Used by the tray, macOS Dock activation, and second launches. */
function showPrimaryWindow(): void {
  if (quitting) return
  const win = mainWindow
  if (win && !win.isDestroyed()) {
    // Still waiting for its first paint: ready-to-show owns the reveal.
    if (win === mainWindowPendingReveal) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return
  }
  // Boot owns the first window; an activate/second-instance event that lands
  // before it finishes must not race a second buildWindow().
  if (!booted || !ctx) return
  buildWindow()
}

/** Ask before a quit that would interrupt work. No window: a hidden app must
 *  stay hidden, and the native box is its own top-level window. */
async function confirmQuit(server: ServerContext): Promise<boolean> {
  let inspection: DesktopQuitInspection | 'unknown'
  try {
    inspection = server.sessionManager.inspectQuit()
  } catch (err) {
    // Losing a running turn is worse than one extra dialog; a failed
    // inspection is treated as active work.
    log.warn('quit inspection failed:', (err as Error).message)
    inspection = 'unknown'
  }
  if (!shouldConfirmQuit(inspection)) return true

  // macOS raises the alert with the application; this matters when the
  // request came from the tray/Dock while no window is visible.
  if (process.platform === 'darwin') app.focus({ steal: true })
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: app.name,
    message: shellText('desktop.quit.title', { name: app.name }),
    detail: shellText('desktop.quit.activeTasks'),
    buttons: [shellText('menu.item.quit'), shellText('action.cancel')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  return response === 0
}

/** The one real quit path: stop accepting work, flush the server context,
 *  then let Electron's quit events fire. `app.quit()` (not `app.exit(0)`)
 *  keeps electron-updater's auto-install-on-quit working. */
function finishQuit(): void {
  if (quitting || !ctx) return
  quitting = true
  note('finishQuit', `finishQuit source=${quitSource ?? 'unknown'}`)
  const server = ctx
  ctx = null
  tray?.dispose()
  tray = null
  backgroundNotice?.dispose()
  backgroundNotice = undefined
  for (const entry of connections.values()) entry.conn.close()
  connections.clear()
  if (mainWindow && !mainWindow.isDestroyed()) hideMainWindow(mainWindow)
  void server.shutdown().finally(() => {
    shutdownReady = true
    app.quit()
  })
}

/** Consume the one-shot update-install bypass. */
function consumeSkipQuitConfirmation(): boolean {
  if (!skipQuitConfirmation) return false
  skipQuitConfirmation = false
  return true
}

function buildWindow(): BrowserWindow {
  // The renderer resolves its own stored/system theme in index.html before
  // first paint. The OS window's own background and caption glyphs can only
  // follow the OS scheme; resolve them once here so the frame does not start
  // dark on a light system (the renderer re-syncs caption colours on mount).
  const osDark = nativeTheme.shouldUseDarkColors
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    // Reveal on ready-to-show instead of spawning visible: the window would
    // otherwise paint its backgroundColor (one fixed theme) before the page
    // paints the theme actually selected by the user's stored preference.
    show: false,
    backgroundColor: osDark ? '#0f1115' : '#ffffff',
    // Custom titlebar: hide the OS chrome and let the renderer draw the drag
    // strip. macOS keeps traffic lights (hidden titleBarStyle); Windows and
    // Linux get the system caption buttons as an overlay on top of our header
    // row — Electron implements the overlay on win32 and linux, which is what
    // lets Linux drop its native titlebar and menu bar entirely.
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hidden' as const,
          trafficLightPosition: { x: 14, y: 14 },
        }
      : {}),
    ...(process.platform === 'win32' || process.platform === 'linux'
      ? {
          // frame:false + titleBarStyle:'hidden' + titleBarOverlay is the
          // combination opencode ships and the one that reliably honours
          // -webkit-app-region: drag on Windows. titleBarStyle alone has
          // been observed to leave the window undraggable. On Linux the same
          // triple is the only recipe Electron accepts for the overlay (an
          // overlay without titleBarStyle:'hidden' throws
          // "Titlebar overlay is not enabled").
          frame: false,
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            // Transparent so the app's --bg-elev header shows through; the
            // renderer re-syncs symbolColor on theme change via
            // crw:titlebar-theme.
            color: '#00000000',
            symbolColor: osDark ? '#e6e8eb' : '#1a1d24',
            height: TITLEBAR_HEIGHT_PX,
          },
        }
      : {}),
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The side-panel browser embeds approved guests; every guest preference
      // is re-stamped by DesktopBrowserGuests on will-attach-webview.
      webviewTag: true,
    },
  })
  mainWindow = win
  mainWindowPendingReveal = win
  attachMaximizeMirror(win)
  attachExternalLinkPolicy(win)
  browserGuests.bind(win)
  let revealed = false
  function reveal(): void {
    if (revealed || win.isDestroyed() || quitting) return
    revealed = true
    if (mainWindowPendingReveal === win) mainWindowPendingReveal = null
    win.webContents.removeListener('did-fail-load', onDidFailLoad)
    win.show()
  }
  // A failed main-frame load never reaches ready-to-show; reveal anyway so the
  // failure is visible instead of leaving an invisible app. Subframe failures
  // and aborted navigations (ERR_ABORTED, -3) are not load failures; keep
  // listening until one qualifies (a `once` listener would be consumed by the
  // first subframe event).
  function onDidFailLoad(
    _event: unknown,
    errorCode: number,
    _description: string,
    _url: string,
    isMainFrame: boolean,
  ): void {
    if (isMainFrame && errorCode !== -3) reveal()
  }
  win.once('ready-to-show', reveal)
  win.webContents.on('did-fail-load', onDidFailLoad)
  // Closing hides: the renderer, the in-process server context, sessions and
  // their pumps keep running. Only a real quit / OS shutdown lets the close
  // through. On Windows the first hidden close is explained once.
  win.on('close', (event) => {
    if (quitting || sessionEnding) {
      note('window-close-allowed', `window close allowed (quitting=${quitting}, sessionEnding=${sessionEnding})`)
      return
    }
    event.preventDefault()
    // Hide-only close: breadcrumb only (no durable line — the user closes the
    // window often and it must not flood the log).
    breadcrumb?.event('window-hidden')
    const hide = (): void => {
      if (!quitting && !sessionEnding && !win.isDestroyed()) hideMainWindow(win)
    }
    if (backgroundNotice) backgroundNotice.close(hide)
    else hide()
  })
  win.on('closed', () => {
    note('window-closed', `main window closed (quitting=${quitting}, sessionEnding=${sessionEnding})`)
    if (mainWindow === win) mainWindow = null
    if (mainWindowPendingReveal === win) mainWindowPendingReveal = null
  })
  if (process.platform === 'win32') {
    // Definitive OS session end (shutdown/restart/log-off): do not intercept.
    win.on('session-end', () => {
      sessionEnding = true
      note('session-end', 'window session-end')
      // Electron does not emit before-quit/will-quit/quit on a Windows
      // shutdown/log-off; stamp the clean end here instead.
      breadcrumb?.finish('session-end')
    })
  } else {
    // A macOS/Linux shutdown can still be cancelled, so the next user
    // activation proves the session continues.
    win.on('focus', () => { sessionEnding = false })
    win.on('show', () => { sessionEnding = false })
  }
  void win.loadURL('crw://app/index.html').catch((err: unknown) => {
    log.warn('main window failed to load:', (err as Error).message)
    reveal()
  })
  return win
}

function wireIpc(): void {
  // --- Realtime: mint a MessageChannel per renderer ------------------------
  // Each renderer gets its own SessionConnection; frames flow over the
  // transferred MessagePort, never the shared IPC bus.
  ipcMain.on('crw:connect', (evt) => {
    if (!ctx) return
    const { port1, port2 } = new MessageChannelMain()
    const id = ++connSeq
    const sink = new PortFrameSink(port1, () => {
      // Overflow: tell the renderer to re-subscribe; it re-establishes and the
      // bridge re-serves a replay.
      try {
        port1.postMessage(JSON.stringify({ kind: 'ipc-fatal', message: 'ipc queue overflow; re-subscribe' }))
      } catch {
        /* gone */
      }
    })
    const conn = new SessionConnection(
      { sm: ctx.sessionManager, appPlugins: ctx.appPluginEnabled ? ctx.appPluginManager : undefined, settingsChangeHub: ctx.settingsChangeHub, connectorAccounts: ctx.connectorAccounts },
      sink,
    )
    // Ownership: the renderer's webContents id, so a disconnect only tears
    // down that renderer's connection (correct once multiple windows exist).
    const owner = evt.sender.id
    connections.set(id, { conn, owner })

    port1.on('message', (e) => conn.handleClientFrame(e.data as WsClientFrame | string))
    port1.on('close', () => {
      conn.close()
      connections.delete(id)
    })
    port1.start()
    // Transfer the host end to the renderer, then start the channels.
    evt.sender.postMessage('crw:port', null, [port2])
    conn.start()
  })

  // --- Notification click: restore the primary window ---------------------
  // Renderer-side window.focus() cannot show a hidden (close-to-background)
  // or minimized BrowserWindow, so the notification click asks main for the
  // same restore path the tray and second-instance activation use.
  ipcMain.on(DESKTOP_SHOW_WINDOW_CHANNEL, () => { showPrimaryWindow() })

  // --- Auto-update: state seed + the update button's click ----------------
  ipcMain.handle(DESKTOP_UPDATE_GET_STATE_CHANNEL, () => updateState)
  ipcMain.on(DESKTOP_UPDATE_ACTION_CHANNEL, () => { updateController?.action() })

  // --- Side-panel browser: guest leases (owner = the calling renderer) ----
  ipcMain.handle(DESKTOP_BROWSER_ACQUIRE_CHANNEL, (evt, workspace: unknown) =>
    browserGuests.acquire(evt.sender, workspace),
  )
  ipcMain.handle(DESKTOP_BROWSER_RELEASE_CHANNEL, (evt, lease: unknown) =>
    browserGuests.release(evt.sender, lease),
  )

  ipcMain.on('crw:disconnect', (evt) => {
    // Close only the connections owned by the renderer that asked.
    const owner = evt.sender.id
    for (const [id, entry] of connections) {
      if (entry.owner !== owner) continue
      entry.conn.close()
      connections.delete(id)
    }
  })
}

/** True when `path` is an existing directory a session could actually use.
 *  Async on purpose: a recorded workspace can live on a disconnected network
 *  drive or a hung SMB share, and a blocking stat there would freeze the main
 *  thread for the mount timeout — before any window has opened, so the app
 *  would just look dead. */
async function isUsableDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * The workspace to advertise as this host's default session cwd.
 *
 * This must not be `process.cwd()`. A packaged GUI app is launched with no
 * meaningful working directory — macOS starts it in `/`, a Windows shortcut in
 * the install directory — so the app has to *declare* a default rather than
 * inherit an accident. `process.cwd()` remains the right fallback for the CLI
 * (you ran it somewhere; that somewhere is your workspace), which is why this
 * is solved here and not in the shared `buildApp` fallback.
 *
 * The honest answer is the workspace the user last worked in, so we read the
 * persisted session index. `createServerContext` loads the same file into the
 * real store a moment later; this read is read-only and discarded, so the
 * duplication costs one extra parse at boot.
 */
async function resolveDefaultCwd(stateDir: string): Promise<string> {
  const fallback = homedir()
  try {
    const sessions = await new SessionStore({ stateDir }).load()
    const { cwd, fellBack } = await pickLastUsedCwd(sessions, { fallback, isUsableDir })
    // Report which of the two happened rather than comparing values: the
    // winning workspace may legitimately *be* the home directory, and this
    // line is the only record of what the host actually chose.
    log.info(
      fellBack
        ? `default cwd: ${cwd} (home — no usable session workspace)`
        : `default cwd: ${cwd} (last used workspace)`,
    )
    return cwd
  } catch (err) {
    // A missing/corrupt index must never stop the host from booting; the
    // SessionStore already treats ENOENT as empty, so this is belt-and-braces.
    log.warn('could not derive default cwd from session history:', (err as Error).message)
    return fallback
  }
}

async function boot(): Promise<void> {  // Pin the process cwd before anything resolves a relative path. A GUI launch
  // gives us `/` (macOS) or the install dir (Windows shortcuts), and anything
  // that falls back to the process cwd — including an SDK subprocess spawned
  // without an explicit cwd — would otherwise land there.
  try {
    process.chdir(homedir())
  } catch (err) {
    log.warn('could not chdir to home:', (err as Error).message)
  }

  // Both hosts share ~/.claude-react-web. An older desktop install may still
  // have its isolated state under userData; migrate it once before loading the
  // shared stores. Electron's userData keeps shell-only state (updates, etc.).
  const { stateDir, migration } = await prepareDesktopStateDir({
    legacyDir: join(app.getPath('userData'), 'state'),
  })
  if (migration !== 'none') log.info(`desktop state migration: ${migration} (${stateDir})`)

  // Re-point the durable reporters at the resolved state dir (module load used
  // defaultStateDir) and start this run's breadcrumb BEFORE the server context
  // builds, so a boot failure still shows the previous-run verdict + boot line.
  installFatalReporting(stateDir, { scope: 'desktop' })
  breadcrumb = new DesktopRunBreadcrumb({
    stateDir,
    version: app.getVersion(),
    electron: process.versions.electron,
    record: recordDurable,
  })
  breadcrumb.begin()
  const crashDumpsDir = app.getPath('crashDumps')
  recordDurable(
    `boot pid=${process.pid} version=${app.getVersion()} electron=${process.versions.electron} `
      + `stateDir=${stateDir} userData=${app.getPath('userData')} crashDumps=${crashDumpsDir}`,
  )
  try {
    const pruned = pruneCrashDumps(crashDumpsDir)
    if (pruned > 0) recordDurable(`pruned ${pruned} old crash dump(s)`)
  } catch (err) {
    log.warn('crash dump prune failed:', (err as Error).message)
  }

  const cwd = await resolveDefaultCwd(stateDir)
  ctx = await createServerContext({ stateDir, appPlugins: true, cwd, host: 'desktop' })
  log.info(`desktop host ready (state=${stateDir})`)

  await registerProtocol()
  wireIpc()
  wireWindowControls(() => {
    markQuitSource('window-action')
    app.quit()
  })

  // Created before the window so the very first close can explain itself.
  backgroundNotice = process.platform === 'win32'
    ? new DesktopBackgroundNotice({
        markerPath: join(app.getPath('userData'), 'background-close-confirmed'),
        title: () => app.name,
        message: () => shellText('desktop.background.notice'),
        confirmLabel: () => shellText('desktop.background.confirm'),
        show: (options) => dialog.showMessageBox(options),
        // Electron exposes no handle to the Windows task dialog; taking app
        // focus is the closest "bring the open explanation forward".
        focus: () => { app.focus({ steal: true }) },
      })
    : undefined

  buildWindow()
  // Menu items target the focused window. Resolve the live primary window
  // each time: `buildWindow()` can recreate it after a destroy, and sending
  // to a dead webContents would throw.
  const menuTarget = () =>
    BrowserWindow.getFocusedWindow()
    ?? (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null)
    ?? BrowserWindow.getAllWindows()[0]
    ?? null
  installAppMenu(menuTarget, menuLocale)

  // The tray is the only way back once the window is hidden, so it exists for
  // the whole run. A failed icon load degrades to "relaunch the app" (the
  // single-instance handler reveals the hidden window) rather than blocking
  // close-to-hide.
  if (process.platform === 'win32') {
    try {
      tray = new DesktopTray({
        iconPath: trayIconPath(),
        tooltip: app.name,
        labels: () => ({ open: shellText('desktop.tray.open'), quit: shellText('menu.item.quit') }),
        open: showPrimaryWindow,
        quit: () => { markQuitSource('tray'); app.quit() },
      })
    } catch (err) {
      log.warn('desktop tray unavailable:', (err as Error).message)
    }
  }

  // macOS draws the menu itself, so it cannot read React state. The
  // renderer reports its locale on mount and on every change; Windows and
  // Linux have no application menu (custom titlebar + ☰) and this is a no-op
  // there.
  ipcMain.on(DESKTOP_MENU_LOCALE_CHANNEL, (_evt, locale: unknown) => {
    if (typeof locale !== 'string') return
    const next = nativeMenuLocale(locale)
    if (next === menuLocale) return
    menuLocale = next
    installAppMenu(menuTarget, menuLocale)
    tray?.relabel()
  })

  // Windows reports system shutdown through the window's `session-end`
  // event; macOS/Linux use powerMonitor. The quit skips its task prompt.
  powerMonitor.on('suspend', () => { note('suspend', 'system suspend') })
  powerMonitor.on('resume', () => { note('resume', 'system resume') })
  if (process.platform !== 'win32') {
    powerMonitor.on('shutdown', () => {
      sessionEnding = true
      note('shutdown', 'powerMonitor shutdown')
    })
  }

  // electron-updater's BaseUpdater emits `before-quit-for-update` on
  // Electron's built-in autoUpdater (not on `app`) right before installing an
  // update on quit; record the event itself. Dynamic import + platform guard:
  // Electron's built-in autoUpdater does not exist on Linux.
  if (process.platform !== 'linux') {
    const { autoUpdater: electronAutoUpdater } = await import('electron')
    electronAutoUpdater.on('before-quit-for-update', () => {
      note('before-quit-for-update')
    })
  }

  // Auto-update is fire-and-forget: it no-ops when unpackaged or feedless and
  // never blocks the window. Errors are handled inside setupAutoUpdate.
  // An update restart already has the user's approval; arm the one-shot quit
  // bypass so it cannot stack a task confirmation.
  const updateSetup = setupAutoUpdate({
    beforeQuitAndInstall: () => { skipQuitConfirmation = true; markQuitSource('updater') },
    publish: (next) => {
      updateState = next
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(DESKTOP_UPDATE_STATE_CHANNEL, next)
      }
    },
    shellText,
    parentWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  })

  void updateSetup.then((controller) => { updateController = controller })

  booted = true
  app.on('activate', () => { showPrimaryWindow() })
}

// Every renderer (main window, update dialog, …) gets the same crash and hang
// trail — app-level so a later window creator cannot forget it.
app.on('web-contents-created', (_event, contents) => {
  contents.on('render-process-gone', (_e, details) => {
    note(
      `render-process-gone:${details.reason}`,
      `render-process-gone reason=${details.reason} exitCode=${details.exitCode}`,
    )
  })
  contents.on('unresponsive', () => { note('unresponsive', 'webContents unresponsive') })
  contents.on('responsive', () => { note('responsive', 'webContents responsive') })
})

app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return
  // Electron reports this Chromium detail at runtime, but 33.x's bundled d.ts
  // omits it from `Details`; read it through an optional narrow view.
  const systemErrorCode = (details as typeof details & { systemErrorCode?: number }).systemErrorCode
  const system = systemErrorCode === undefined ? '' : ` systemErrorCode=${systemErrorCode}`
  note(
    `child-process-gone:${details.type}:${details.reason}`,
    `child-process-gone type=${details.type} name=${details.name ?? ''} service=${details.serviceName ?? ''} `
      + `reason=${details.reason} exitCode=${details.exitCode}${system}`,
  )
})

app.on('window-all-closed', () => {
  // Ordinary closes are intercepted as hide; reaching here means the window
  // was actually destroyed (quit in progress or an unexpected teardown).
  markQuitSource('window-all-closed')
  note('window-all-closed', 'window-all-closed → app.quit()')
  app.quit()
})

app.on('before-quit', (event) => {
  note(
    'before-quit',
    `before-quit source=${quitSource ?? 'unknown'} quitting=${quitting} sessionEnding=${sessionEnding} `
      + `skip=${skipQuitConfirmation} hasCtx=${ctx !== null}`,
  )
  if (!ctx) {
    // finishQuit() clears the context first but the server may still be
    // flushing; block any quit request until shutdown resolves.
    if (quitting && !shutdownReady) event.preventDefault()
    return
  }
  if (quitting) {
    event.preventDefault()
    return
  }
  event.preventDefault()
  if (sessionEnding || consumeSkipQuitConfirmation()) {
    finishQuit()
    return
  }
  if (quitDecision) return
  const server = ctx
  quitDecision = confirmQuit(server)
    .then(
      (ok) => {
        note('quit-confirmation', `quit-confirmation: ${ok ? 'allowed' : 'denied'}`)
        return ok
      },
      (err: unknown) => {
        // An unavailable dialog must not trap the user in the app.
        log.warn('quit confirmation failed:', (err as Error).message)
        note('quit-confirmation', `quit-confirmation: failed (${(err as Error).message})`)
        return true
      },
    )
    .then((ok) => {
      if (ok) finishQuit()
      // A cancelled quit ends the attempt; the next quit entry must stamp
      // its own source instead of inheriting the cancelled one.
      else quitSource = undefined
    })
    .finally(() => { quitDecision = null })
})

app.on('will-quit', () => {
  note('will-quit')
})

app.on('quit', (_event, exitCode) => {
  recordDurable(`quit exitCode=${exitCode} source=${quitSource ?? 'unknown'}`)
  breadcrumb?.finish(quitSource ?? 'app-quit')
})

// Claim the single-instance lock before any profile work. A second launch
// (Start menu, shortcut, `npm run desktop`) must reveal the hidden primary
// window instead of starting a second host over the same state dir.
if (!app.requestSingleInstanceLock()) {
  markQuitSource('single-instance')
  note('single-instance', 'single-instance lock busy — quit')
  app.quit()
} else {
  app.on('second-instance', () => {
    note('second-instance', 'second-instance → showPrimaryWindow()')
    showPrimaryWindow()
  })
  app
    .whenReady()
    .then(boot)
    .catch((err) => {
      log.error('desktop boot failed:', err)
      note('boot-failed', `boot failed: ${(err as Error)?.stack ?? String(err)}`)
      // A crash is not a user quit; never stack a task confirmation on it.
      skipQuitConfirmation = true
      app.quit()
    })
}
