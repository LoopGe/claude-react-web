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
