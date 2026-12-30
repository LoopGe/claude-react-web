// Shared contract for the Electron preload <-> renderer bridge.
//
// Lives in `shared/` (imported by both the browser bundle and the desktop
// preload bundle) so the channel names and command strings cannot drift
// between the two sides.

/** IPC channel the native menu uses to dispatch a command to the renderer. */
export const DESKTOP_MENU_CHANNEL = 'crw:menu'

/** Commands the native application menu can dispatch to the renderer. */
export type DesktopMenuCommand = 'crw:menu-new-session' | 'crw:menu-open-settings'

/** Host OS as reported by the preload (`process.platform`). */
export type DesktopPlatform = 'darwin' | 'win32' | 'linux'

/** Renderer → main: chrome window controls for the custom titlebar. `quit`
 *  is the Windows ☰ File → Quit entry; it runs the app-level quit flow
 *  (confirmation included), unlike `close`, which hides the window. */
export type DesktopWindowAction = 'minimize' | 'maximize' | 'unmaximize' | 'toggle-maximize' | 'close' | 'quit'

/** Renderer → main: edit-menu actions (Windows ☰ dropdown). */
export type DesktopEditAction = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'

/** Renderer → main: keep the Windows caption overlay in sync with the app theme. */
export interface TitlebarThemePayload {
  /** Overlay background (CSS color). Use transparent so the app chrome shows through. */
  color: string
  /** Caption button glyph color. Must contrast with the chrome behind the overlay. */
  symbolColor: string
  /** Overlay height in px — must match the custom titlebar row. */
  height: number
}

export const DESKTOP_WINDOW_ACTION_CHANNEL = 'crw:window-action'
/** Renderer → main: bring the primary window back to the foreground. Used by
 *  desktop notification clicks (renderer-side `window.focus()` does not show
 *  or restore a hidden/minimized BrowserWindow). Main runs the same
 *  `showPrimaryWindow()` path as the tray and second-instance activation. */
export const DESKTOP_SHOW_WINDOW_CHANNEL = 'crw:show-window'
export const DESKTOP_EDIT_ACTION_CHANNEL = 'crw:edit-action'
export const DESKTOP_TITLEBAR_THEME_CHANNEL = 'crw:titlebar-theme'
/** main → renderer: maximize state changed (for ☰ Window menu labels). */
export const DESKTOP_MAXIMIZE_CHANNEL = 'crw:maximize-changed'
/** Renderer → main: ask for the current maximize state (initial snapshot). */
export const DESKTOP_GET_MAXIMIZE_CHANNEL = 'crw:get-maximize'

/** Renderer → main: view-menu actions (reload / devtools / zoom). */
export type DesktopViewAction =
  | 'reload'
  | 'force-reload'
  | 'toggle-devtools'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'toggle-fullscreen'
export const DESKTOP_VIEW_ACTION_CHANNEL = 'crw:view-action'
/** Renderer → main: open an external URL in the system browser. */
export const DESKTOP_OPEN_EXTERNAL_CHANNEL = 'crw:open-external'
/** Renderer → main: the UI language changed. macOS/Linux keep a native menu
 *  that the OS draws, so the labels live outside React — the renderer tells
 *  main which locale to rebuild it with. Windows clears the menu (custom
 *  titlebar + ☰) and ignores this. */
export const DESKTOP_MENU_LOCALE_CHANNEL = 'crw:menu-locale'

/** Shared titlebar strip height in CSS px. MUST stay in sync with
 *  `--titlebar-height` in src/styles/tokens.css and `--app-header-height`
 *  (the brand/main-header rows the drag strip is made of) — the Windows
 *  caption overlay, the drag strip, and those rows all key off it. */
export const TITLEBAR_HEIGHT_PX = 43

// ── Desktop auto-update ──────────────────────────────────────────────
//
// The desktop channel never pops a dialog on discovery: the main process
// publishes this state, the renderer shows a resident button in the brand
// row, and the only dialog is the download-complete install confirmation
// (desktop/update-dialog.ts). `idle` means nothing to offer (or no feed).

export type DesktopUpdateState =
  | { kind: 'idle' }
  | { kind: 'available'; version: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'ready'; version: string }

/** main → renderer (push): the update state changed. */
export const DESKTOP_UPDATE_STATE_CHANNEL = 'crw:update-state-changed'
/** Renderer → main (invoke): pull the current state (initial mount). */
export const DESKTOP_UPDATE_GET_STATE_CHANNEL = 'crw:update-state-get'
/** Renderer → main: the update button was clicked (available → download,
 *  ready → reopen the install dialog). */
export const DESKTOP_UPDATE_ACTION_CHANNEL = 'crw:update-action'

// ── Side-panel browser guests (desktop webview carrier) ──────────────
//
// The main process owns webview guest isolation: the renderer acquires a
// lease (an opaque, single-use reservation bound to one storage partition),
// creates the `<webview>` tag with the lease as its about:blank bootstrap
// fragment, and main validates the pairing on attach. No Electron object or
// arbitrary IPC crosses the bridge — only these three operations.

/** Main-issued identity of one webview guest reservation. */
export type DesktopBrowserLeaseId = string

/** One approved guest reservation: the lease plus its storage partition. */
export interface DesktopBrowserReservation {
  lease: DesktopBrowserLeaseId
  /** Electron session partition; shared per workspace, process-lifetime only
   *  (no `persist:` prefix — cookies die with the app). */
  partition: string
}

/** main → renderer (push): a guest asked to open a window (window.open /
 *  target=_blank). The renderer opens a new browser tab instead; native
 *  popup windows are always denied. */
export interface DesktopBrowserOpenRequest {
  lease: DesktopBrowserLeaseId
  url: string
}

/** Renderer → main (invoke): reserve one guest for a workspace storage key
 *  (`cwd:<path>` / `session:<id>`) → DesktopBrowserReservation. */
export const DESKTOP_BROWSER_ACQUIRE_CHANNEL = 'crw:browser-acquire'
/** Renderer → main (invoke): destroy the guest and free the lease. */
export const DESKTOP_BROWSER_RELEASE_CHANNEL = 'crw:browser-release'
/** main → renderer (push): DesktopBrowserOpenRequest for one lease. */
export const DESKTOP_BROWSER_OPEN_REQUESTED_CHANNEL = 'crw:browser-open-requested'

/** The preload's lease-scoped browser operations, as seen by the renderer.
 *  Structural and Electron-free; this is the whole renderer-facing surface. */
export interface DesktopBrowserBridgeSurface {
  acquire(workspace: string): Promise<DesktopBrowserReservation>
  release(lease: DesktopBrowserLeaseId): Promise<void>
  /** Approved popup URLs from one guest. Returns an unsubscribe fn. */
  onOpenRequested(lease: DesktopBrowserLeaseId, listener: (url: string) => void): () => void
  /** App shortcuts pressed while a guest holds focus (main intercepts them
   *  on `before-input-event` and forwards the canonical combo). */
  onShortcut(listener: (combo: string) => void): () => void
}

/** main → renderer (push): one canonical app-shortcut combo pressed inside an
 *  approved guest; the renderer replays it into its own dispatcher. */
export const DESKTOP_BROWSER_SHORTCUT_CHANNEL = 'crw:browser-shortcut'

/** App combos the main process intercepts inside browser guests. A focused
 *  webview swallows key events, so these stay reachable from the page: open
 *  another browser tab, toggle the side panel, reopen a closed tab, the
 *  command palette, and the terminal overlay. Escape stays with the page. */
export const DESKTOP_BROWSER_GUEST_SHORTCUTS = [
  'mod+alt+n',
  'mod+alt+b',
  'mod+alt+t',
  'mod+k',
  'ctrl+`',
] as const
