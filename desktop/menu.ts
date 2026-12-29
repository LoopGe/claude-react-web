// Native application menu — macOS only.
//
// The template is GENERATED from shared/desktop-menu.ts so the mac menu and
// the Windows/Linux ☰ dropdown cannot drift. Windows and Linux clear the
// application menu (custom titlebar + renderer ☰); installing one there
// would fight the frameless chrome (Alt would pop a menu row that steals the
// drag strip).

import { Menu, shell, app, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { DESKTOP_MENU_CHANNEL, type DesktopMenuCommand } from '../shared/desktop-bridge.js'
import { DICTIONARIES } from '../shared/i18n/dictionaries/index.js'
import { DEFAULT_LOCALE, type LocaleId } from '../shared/i18n/locales.js'
import { translate } from '../shared/i18n/translate.js'
import {
  DESKTOP_MENU,
  desktopMenuVisible,
  menuPlatformOf,
  type DesktopMenuAction,
  type DesktopMenuEntry,
  type DesktopMenuGroup,
  type DesktopMenuPlatform,
} from '../shared/desktop-menu.js'

/**
 * Locale for the native menu. The renderer's own preference lives in
 * config.json, which the main process does not read before the window opens;
 * the OS locale is the only language signal available here. `zh-*` → zh,
 * everything else → the base locale (which is also the label fallback).
 */
export function nativeMenuLocale(raw?: string): LocaleId {
  const tag = (raw ?? app.getLocale() ?? '').toLowerCase()
  return tag.startsWith('zh') ? 'zh' : DEFAULT_LOCALE
}

/** Resolve an entry's label through `common`, falling back to its English
 *  literal when the locale has no entry for the key yet. */
function labelOf(entry: { label: string; labelKey?: string }, locale: LocaleId): string {
  if (!entry.labelKey) return entry.label
  const translated = translate(DICTIONARIES, locale, 'common', entry.labelKey)
  return translated === entry.labelKey ? entry.label : translated
}

/** Send a menu command to the focused renderer over the shared menu channel.
 *  The preload's `onMenu` subscription dispatches by command. */
function sendToFocused(win: BrowserWindow | null, command: DesktopMenuCommand): void {
  win?.webContents.send(DESKTOP_MENU_CHANNEL, command)
}

/** Bridge edit actions → Electron roles for the native menu. */
const EDIT_ROLE: Record<string, string> = {
  undo: 'undo',
  redo: 'redo',
  cut: 'cut',
  copy: 'copy',
  paste: 'paste',
  selectAll: 'selectAll',
}

/** Bridge view actions → Electron roles for the native menu. */
const VIEW_ROLE: Record<string, string> = {
  reload: 'reload',
  'force-reload': 'forceReload',
  'toggle-devtools': 'toggleDevTools',
  'zoom-in': 'zoomIn',
  'zoom-out': 'zoomOut',
  'zoom-reset': 'resetZoom',
  'toggle-fullscreen': 'togglefullscreen',
}

function resolveRole(action: DesktopMenuAction | undefined): string | null {
  if (!action) return null
  if (action.kind === 'role') return action.role
  if (action.kind === 'edit') return EDIT_ROLE[action.action] ?? null
  if (action.kind === 'view') return VIEW_ROLE[action.action] ?? null
  if (action.kind === 'window') {
    if (action.action === 'minimize') return 'minimize'
    if (action.action === 'close') return 'close'
    return null
  }
  return null
}

function buildEntry(
  entry: DesktopMenuEntry,
  platform: DesktopMenuPlatform,
  getWindow: () => BrowserWindow | null,
  locale: LocaleId,
): MenuItemConstructorOptions | null {
  if (!desktopMenuVisible(entry, platform)) return null
  if (entry.type === 'separator') return { type: 'separator' }

  const role = resolveRole(entry.action)
  if (role) {
    return {
      label: labelOf(entry, locale),
      role: role as MenuItemConstructorOptions['role'],
      accelerator: entry.electronAccelerator,
    }
  }

  const item: MenuItemConstructorOptions = {
    label: labelOf(entry, locale),
    accelerator: entry.electronAccelerator,
  }

  if (entry.action?.kind === 'command') {
    const command = entry.action.command
    // Resolve the window at CLICK time, not build time: a window that was
    // replaced (close + reopen via `activate`) must not receive the command
    // on its dead webContents.
    item.click = () => sendToFocused(getWindow(), command)
  } else if (entry.action?.kind === 'href') {
    const href = entry.action.href
    item.click = () => {
      void shell.openExternal(href)
    }
  } else if (entry.action?.kind === 'window' && entry.action.action === 'toggle-maximize') {
    item.click = () => {
      const win = getWindow()
      if (!win) return
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    }
  }

  return item
}

function buildGroup(
  group: DesktopMenuGroup,
  platform: DesktopMenuPlatform,
  getWindow: () => BrowserWindow | null,
  locale: LocaleId,
): MenuItemConstructorOptions | null {
  if (!desktopMenuVisible(group, platform)) return null

  const items = group.entries
    .map((e) => buildEntry(e, platform, getWindow, locale))
    .filter((x): x is MenuItemConstructorOptions => x !== null)

  if (group.role === 'help') {
    return { role: 'help', label: labelOf(group, locale), submenu: items }
  }
  if (group.role === 'window') {
    return { role: 'windowMenu', label: labelOf(group, locale), submenu: items }
  }
  if (group.role === 'app') {
    // Always the real productName — the shared data's label is a placeholder
    // for the Windows ☰ flatten (which skips this group entirely).
    return { label: app.name, submenu: items }
  }
  return { label: labelOf(group, locale), submenu: items }
}

export function buildAppMenu(
  getWindow: () => BrowserWindow | null,
  locale: LocaleId = nativeMenuLocale(),
): Menu {
  const platform = menuPlatformOf(process.platform)
  const template = DESKTOP_MENU.map((g) => buildGroup(g, platform, getWindow, locale)).filter(
    (x): x is MenuItemConstructorOptions => x !== null,
  )
  return Menu.buildFromTemplate(template)
}

/** Install the application menu. Called once after the first window exists.
 *  Windows and Linux clear it (frameless custom titlebar + ☰); macOS keeps
 *  the full native template — it is the only host whose menu bar lives
 *  outside the window, and its role accelerators have no ☰ counterpart. */
export function installAppMenu(
  getWindow: () => BrowserWindow | null,
  locale: LocaleId = nativeMenuLocale(),
): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
    return
  }
  Menu.setApplicationMenu(buildAppMenu(getWindow, locale))
}
