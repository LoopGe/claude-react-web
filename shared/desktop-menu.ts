// One menu description, two renderers.
//
// macOS turns this into a native Menu template (desktop/menu.ts).
// Windows and Linux render it as the ☰ dropdown in the custom titlebar
// (src/components/DesktopAppMenu.tsx). Keeping a single source means the
// hosts cannot drift — add an item here and all of them pick it up.
//
// Actions are host-agnostic tags; each renderer maps them to its own
// mechanism (Electron role / webContents method / renderer callback).
//
// Copy: every label carries a `labelKey` into the `common` namespace
// (`menu.item.*` / `menu.group.*`). The literal `label` stays as the
// renderer's fallback for a locale that has not translated the key yet, so a
// missing entry shows English rather than `menu.item.about`.

import type {
  DesktopEditAction,
  DesktopMenuCommand,
  DesktopViewAction,
  DesktopWindowAction,
} from './desktop-bridge.js'

/** Platforms a menu entry can appear on. */
export type DesktopMenuPlatform = 'macos' | 'windows' | 'linux'

/**
 * Menu label keys, spelled out here so `shared/` keeps no dependency on the
 * dictionary tables. Each member must also exist in `common`; the
 * `useT('common')` call site type-checks the union against the dictionary, so
 * the two lists cannot drift silently.
 */
export type DesktopMenuLabelKey =
  | 'menu.group.file'
  | 'menu.group.edit'
  | 'menu.group.view'
  | 'menu.group.window'
  | 'menu.group.help'
  | 'menu.item.about'
  | 'menu.item.settings'
  | 'menu.item.services'
  | 'menu.item.hide'
  | 'menu.item.hideOthers'
  | 'menu.item.showAll'
  | 'menu.item.quit'
  | 'menu.item.newSession'
  | 'menu.item.closeWindow'
  | 'menu.item.undo'
  | 'menu.item.redo'
  | 'menu.item.cut'
  | 'menu.item.copy'
  | 'menu.item.paste'
  | 'menu.item.selectAll'
  | 'menu.item.reload'
  | 'menu.item.forceReload'
  | 'menu.item.devtools'
  | 'menu.item.actualSize'
  | 'menu.item.zoomIn'
  | 'menu.item.zoomOut'
  | 'menu.item.fullscreen'
  | 'menu.item.minimize'
  | 'menu.item.zoom'
  | 'menu.item.maximize'
  | 'menu.item.restore'
  | 'menu.item.close'
  | 'menu.item.bringAllToFront'
  | 'menu.item.projectHome'

export type DesktopMenuAction =
  /** Electron built-in role (mac/linux native menu). */
  | { kind: 'role'; role: string }
  /** Send a command to the focused renderer. */
  | { kind: 'command'; command: DesktopMenuCommand }
  /** Edit-menu action (Windows ☰ → webContents; mac uses the role). */
  | { kind: 'edit'; action: DesktopEditAction }
  /** View-menu action (Windows ☰ → webContents; mac uses the role). */
  | { kind: 'view'; action: DesktopViewAction }
  /** Window-control action (Windows ☰). */
  | { kind: 'window'; action: DesktopWindowAction }
  /** Open an external URL. */
  | { kind: 'href'; href: string }

export interface DesktopMenuItem {
  type?: 'item'
  id: string
  label: string
  /** Dictionary key in `common`; `label` is the untranslated fallback. */
  labelKey?: DesktopMenuLabelKey
  /** Canonical combo for display, e.g. `mod+n`, `f11`. */
  accelerator?: string
  /** Electron accelerator string for the native menu (mac/linux). */
  electronAccelerator?: string
  action?: DesktopMenuAction
  /** Only render on these platforms. Omitted = all. */
  platforms?: DesktopMenuPlatform[]
  /** Never render on these platforms. */
  excludePlatforms?: DesktopMenuPlatform[]
  /** Windows ☰: restore pre-menu focus before running (edit actions). */
  keepFocus?: boolean
  /** Windows ☰: danger styling. */
  danger?: boolean
}

export interface DesktopMenuSeparator {
  type: 'separator'
  id: string
  platforms?: DesktopMenuPlatform[]
  excludePlatforms?: DesktopMenuPlatform[]
}

export type DesktopMenuEntry = DesktopMenuItem | DesktopMenuSeparator

export interface DesktopMenuGroup {
  id: string
  label: string
  /** Dictionary key in `common`; `label` is the untranslated fallback. */
  labelKey?: DesktopMenuLabelKey
  /**
   * `app` — the macOS application menu (under the app name). Not shown as a
   * top-level row on Windows ☰ (its items are folded into File/Help there).
   * `window` — gets the Window role treatment on mac.
   * `help` — Electron help role on mac.
   */
  role?: 'app' | 'window' | 'help'
  entries: DesktopMenuEntry[]
  platforms?: DesktopMenuPlatform[]
  excludePlatforms?: DesktopMenuPlatform[]
}

function visibleOn(entry: { platforms?: DesktopMenuPlatform[]; excludePlatforms?: DesktopMenuPlatform[] }, p: DesktopMenuPlatform): boolean {
  if (entry.platforms && !entry.platforms.includes(p)) return false
  if (entry.excludePlatforms?.includes(p)) return false
  return true
}

export function desktopMenuVisible(
  entry: { platforms?: DesktopMenuPlatform[]; excludePlatforms?: DesktopMenuPlatform[] },
  platform: DesktopMenuPlatform,
): boolean {
  return visibleOn(entry, platform)
}

/** Map the Electron process platform to a DesktopMenuPlatform. */
export function menuPlatformOf(platform: NodeJS.Platform | string): DesktopMenuPlatform {
  if (platform === 'darwin') return 'macos'
  if (platform === 'win32') return 'windows'
  return 'linux'
}

export const DESKTOP_MENU: DesktopMenuGroup[] = [
  {
    id: 'app',
    label: 'claude-react-web',
    role: 'app',
    platforms: ['macos'],
    entries: [
      { id: 'about', label: 'About', labelKey: 'menu.item.about', action: { kind: 'role', role: 'about' } },
      { type: 'separator', id: 'app-sep-1' },
      { id: 'settings', label: 'Settings…', labelKey: 'menu.item.settings', electronAccelerator: 'Cmd+,', action: { kind: 'command', command: 'crw:menu-open-settings' } },
      { type: 'separator', id: 'app-sep-2' },
      { id: 'services', label: 'Services', labelKey: 'menu.item.services', action: { kind: 'role', role: 'services' } },
      { type: 'separator', id: 'app-sep-3' },
      { id: 'hide', label: 'Hide', labelKey: 'menu.item.hide', action: { kind: 'role', role: 'hide' } },
      { id: 'hide-others', label: 'Hide Others', labelKey: 'menu.item.hideOthers', action: { kind: 'role', role: 'hideOthers' } },
      { id: 'unhide', label: 'Show All', labelKey: 'menu.item.showAll', action: { kind: 'role', role: 'unhide' } },
      { type: 'separator', id: 'app-sep-4' },
      { id: 'quit', label: 'Quit', labelKey: 'menu.item.quit', electronAccelerator: 'Cmd+Q', action: { kind: 'role', role: 'quit' } },
    ],
  },
  {
    id: 'file',
    label: 'File',
    labelKey: 'menu.group.file',
    entries: [
      {
        id: 'new-session',
        label: 'New Session',
        labelKey: 'menu.item.newSession',
        accelerator: 'mod+n',
        electronAccelerator: 'CmdOrCtrl+N',
        action: { kind: 'command', command: 'crw:menu-new-session' },
      },
      {
        id: 'settings',
        label: 'Settings…',
        labelKey: 'menu.item.settings',
        accelerator: 'mod+,',
        electronAccelerator: 'CmdOrCtrl+,',
        // macOS puts Settings in the app menu; Windows ☰ shows it under File.
        excludePlatforms: ['macos'],
        action: { kind: 'command', command: 'crw:menu-open-settings' },
      },
      { type: 'separator', id: 'file-sep-1' },
      {
        id: 'close',
        label: 'Close Window',
        labelKey: 'menu.item.closeWindow',
        electronAccelerator: 'CmdOrCtrl+W',
        // mac uses the Close role. On Windows, Close (the caption button and
        // ☰ → Window) hides the window, so quitting needs its own row below.
        platforms: ['macos'],
        action: { kind: 'role', role: 'close' },
      },
      {
        id: 'quit-linux',
        label: 'Quit',
        labelKey: 'menu.item.quit',
        electronAccelerator: 'CmdOrCtrl+Q',
        // Linux has no app-name menu; Quit must live under File.
        platforms: ['linux'],
        danger: true,
        action: { kind: 'role', role: 'quit' },
      },
      {
        id: 'quit-win',
        label: 'Quit',
        labelKey: 'menu.item.quit',
        // Windows ☰: closing hides, so File must expose a real quit. No
        // accelerator field — the ☰ only displays combos and none is bound.
        platforms: ['windows'],
        danger: true,
        action: { kind: 'window', action: 'quit' },
      },
    ],
  },
  {
    id: 'edit',
    label: 'Edit',
    labelKey: 'menu.group.edit',
    entries: [
      // On mac/linux these are native roles; on Windows ☰ they forward to
      // webContents and must keepFocus so the composer keeps the caret.
      { id: 'undo', label: 'Undo', labelKey: 'menu.item.undo', accelerator: 'mod+z', electronAccelerator: 'CmdOrCtrl+Z', keepFocus: true, action: { kind: 'edit', action: 'undo' } },
      // No electronAccelerator on Redo: the Electron 'redo' role already
      // carries the platform default (Cmd+Shift+Z on macOS, Ctrl+Y on Win).
      // Forcing CmdOrCtrl+Y would override the mac convention.
      { id: 'redo', label: 'Redo', labelKey: 'menu.item.redo', accelerator: 'mod+y', keepFocus: true, action: { kind: 'edit', action: 'redo' } },
      { type: 'separator', id: 'edit-sep-1' },
      { id: 'cut', label: 'Cut', labelKey: 'menu.item.cut', accelerator: 'mod+x', electronAccelerator: 'CmdOrCtrl+X', keepFocus: true, action: { kind: 'edit', action: 'cut' } },
      { id: 'copy', label: 'Copy', labelKey: 'menu.item.copy', accelerator: 'mod+c', electronAccelerator: 'CmdOrCtrl+C', keepFocus: true, action: { kind: 'edit', action: 'copy' } },
      { id: 'paste', label: 'Paste', labelKey: 'menu.item.paste', accelerator: 'mod+v', electronAccelerator: 'CmdOrCtrl+V', keepFocus: true, action: { kind: 'edit', action: 'paste' } },
      { type: 'separator', id: 'edit-sep-2' },
      { id: 'select-all', label: 'Select All', labelKey: 'menu.item.selectAll', accelerator: 'mod+a', electronAccelerator: 'CmdOrCtrl+A', keepFocus: true, action: { kind: 'edit', action: 'selectAll' } },
    ],
  },
  {
    id: 'view',
    label: 'View',
    labelKey: 'menu.group.view',
    entries: [
      { id: 'reload', label: 'Reload', labelKey: 'menu.item.reload', accelerator: 'mod+r', electronAccelerator: 'CmdOrCtrl+R', action: { kind: 'view', action: 'reload' } },
      { id: 'force-reload', label: 'Force Reload', labelKey: 'menu.item.forceReload', platforms: ['macos', 'linux'], action: { kind: 'role', role: 'forceReload' } },
      { id: 'devtools', label: 'Toggle Developer Tools', labelKey: 'menu.item.devtools', accelerator: 'mod+shift+i', electronAccelerator: 'CmdOrCtrl+Shift+I', action: { kind: 'view', action: 'toggle-devtools' } },
      { type: 'separator', id: 'view-sep-1' },
      { id: 'zoom-reset', label: 'Actual Size', labelKey: 'menu.item.actualSize', accelerator: 'mod+0', electronAccelerator: 'CmdOrCtrl+0', action: { kind: 'view', action: 'zoom-reset' } },
      { id: 'zoom-in', label: 'Zoom In', labelKey: 'menu.item.zoomIn', accelerator: 'mod+=', electronAccelerator: 'CmdOrCtrl+=', action: { kind: 'view', action: 'zoom-in' } },
      { id: 'zoom-out', label: 'Zoom Out', labelKey: 'menu.item.zoomOut', accelerator: 'mod+-', electronAccelerator: 'CmdOrCtrl+-', action: { kind: 'view', action: 'zoom-out' } },
      { type: 'separator', id: 'view-sep-2' },
      { id: 'fullscreen', label: 'Toggle Full Screen', labelKey: 'menu.item.fullscreen', accelerator: 'f11', electronAccelerator: 'F11', action: { kind: 'view', action: 'toggle-fullscreen' } },
    ],
  },
  {
    id: 'window',
    label: 'Window',
    labelKey: 'menu.group.window',
    role: 'window',
    entries: [
      { id: 'minimize', label: 'Minimize', labelKey: 'menu.item.minimize', electronAccelerator: 'CmdOrCtrl+M', action: { kind: 'role', role: 'minimize' } },
      { id: 'zoom', label: 'Zoom', labelKey: 'menu.item.zoom', platforms: ['macos', 'linux'], action: { kind: 'role', role: 'zoom' } },
      // Windows ☰ uses the window-action bridge (label flips with maximize).
      { id: 'minimize-win', label: 'Minimize', labelKey: 'menu.item.minimize', platforms: ['windows'], action: { kind: 'window', action: 'minimize' } },
      { id: 'maximize-win', label: 'Maximize', labelKey: 'menu.item.maximize', platforms: ['windows'], action: { kind: 'window', action: 'toggle-maximize' } },
      { id: 'close-win', label: 'Close', labelKey: 'menu.item.close', platforms: ['windows'], danger: true, action: { kind: 'window', action: 'close' } },
      { type: 'separator', id: 'win-sep-1', platforms: ['macos'] },
      { id: 'front', label: 'Bring All to Front', labelKey: 'menu.item.bringAllToFront', platforms: ['macos'], action: { kind: 'role', role: 'front' } },
    ],
  },
  {
    id: 'help',
    label: 'Help',
    labelKey: 'menu.group.help',
    role: 'help',
    entries: [
      {
        id: 'project-home',
        label: 'Project Home',
        labelKey: 'menu.item.projectHome',
        // Native menu: shell.openExternal directly (no renderer round-trip).
        // Windows ☰: DesktopAppMenu maps href → preload openExternal.
        action: { kind: 'href', href: 'https://github.com/LoopGe/claude-react-web' },
      },
    ],
  },
]
