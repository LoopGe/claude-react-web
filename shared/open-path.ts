// Shared types for the open-path routes (reveal a project directory in the
// server machine's file manager / terminal, or open a local HTML file in its
// default browser). Used by both the server route and the client UI.

// Shared types for the open-path routes (reveal a project directory in the
// server machine's file manager / terminal / a brand editor, or open a local
// HTML file in its default browser). Used by both the server route and the
// client UI.

export const OPEN_PATH_TARGETS = [
  'finder',
  'terminal',
  // Brand-app targets (the "Open in …" editor/terminal entries). Availability
  // on the server machine is probed by GET /open-path/apps — a target that is
  // not installed must never be offered (launching it would 500).
  'vscode',
  'cursor',
  'kiro',
  'zed',
  'iterm2',
  'windowsterminal',
  // File targets, FILE semantics: `browser` opens an HTML file in the default
  // browser, `default` opens any file in its OS default application (including
  // executables — that is the "Open with" escape hatch for formats the preview
  // cannot render).
  'browser',
  'default',
] as const

/** Brand targets the /apps availability probe covers (everything except the
 *  two OS-generic entries, which always exist on their platforms, and the two
 *  file targets, which need no install probe — the OS default handler for
 *  html/file always exists). */
export const OPEN_PATH_APP_TARGETS = ['vscode', 'cursor', 'kiro', 'zed', 'iterm2', 'windowsterminal'] as const

export type OpenPathAppTarget = (typeof OPEN_PATH_APP_TARGETS)[number]

export function isOpenPathAppTarget(v: unknown): v is OpenPathAppTarget {
  return typeof v === 'string' && (OPEN_PATH_APP_TARGETS as readonly string[]).includes(v)
}

/** The two OS glyphs served by GET /open-path/icons/:target as extracted
 *  real-OS icons (everything else in the target set renders client-side
 *  static SVG). */
export type OpenPathGlyphTarget = 'finder' | 'terminal'

/** Menu/button labels for the brand targets, keyed by target id — the single
 *  source shared by the project popover buttons and the session context-menu
 *  open-in group so the two surfaces cannot drift. */
export const OPEN_PATH_APP_LABELS: Readonly<Record<OpenPathAppTarget, string>> = {
  vscode: 'Open in VS Code',
  cursor: 'Open in Cursor',
  kiro: 'Open in Kiro',
  zed: 'Open in Zed',
  iterm2: 'Open in iTerm2',
  windowsterminal: 'Open in Windows Terminal',
}
export type OpenPathTarget = (typeof OPEN_PATH_TARGETS)[number]

/** The filesystem shape a launch target is given. */
export type OpenPathPathKind = 'file' | 'directory'

/**
 * What a target can act on, declared once for the POST validation and the
 * client's "open with" menu. `any` = files and directories (editors open
 * either); `directory` = terminals; `file` = the OS default handler; `html-file`
 * = the system browser. A new target must add a row here — the Record type
 * makes the omission a compile error — so the validation and the menu's
 * file-scope filter agree without a per-target branch.
 */
export type OpenPathTargetScope = 'any' | 'file' | 'directory' | 'html-file'

export const OPEN_PATH_TARGET_SCOPE: Readonly<Record<OpenPathTarget, OpenPathTargetScope>> = {
  finder: 'any',
  terminal: 'directory',
  vscode: 'any',
  cursor: 'any',
  kiro: 'any',
  zed: 'any',
  iterm2: 'directory',
  windowsterminal: 'directory',
  browser: 'html-file',
  default: 'file',
}

/** Whether `target` accepts a path of `kind` (with the HTML sub-case decided
 *  from the path for the browser target). */
export function openPathTargetFitsPath(
  target: OpenPathTarget,
  kind: OpenPathPathKind,
  path: string,
): boolean {
  switch (OPEN_PATH_TARGET_SCOPE[target]) {
    case 'any':
      return true
    case 'file':
      return kind === 'file'
    case 'directory':
      return kind === 'directory'
    case 'html-file':
      return kind === 'file' && isHtmlFilePath(path)
  }
}

export function isOpenPathTarget(v: unknown): v is OpenPathTarget {
  return typeof v === 'string' && (OPEN_PATH_TARGETS as readonly string[]).includes(v)
}

export function isHtmlFilePath(path: string): boolean {
  return /\.html?$/i.test(path)
}

/** Answer of `GET /open-path/capability`. `local` is computed per request
 *  from the peer socket address, so the same server reports true for a
 *  localhost browser tab and false for a LAN client. */
export interface OpenPathCapability {
  local: boolean
}

/** Answer of `GET /open-path/apps`: the brand targets installed on the
 *  SERVER machine (platform facts, not per-request — the loopback gate for
 *  whether a client may USE them lives on the capability route and POST). */
export interface OpenPathAppsPayload {
  apps: OpenPathTarget[]
}
