import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  ACCENT_COLOR_KEY,
  ACTIVE_LOCALE_KEY,
  allStorageEntries,
  BACKGROUND_KEY,
  BROWSER_TABS_STORAGE_KEY,
  CONTEXT_VIEW_STORAGE_PREFIX,
  CONTRAST_KEY,
  DRAFT_BODIES_KEY_PREFIX,
  DRAFT_KEY_PREFIX,
  DRAFT_QUOTES_KEY_PREFIX,
  FILE_DRAFT_KEY_PREFIX,
  INPUT_HISTORY_KEY,
  LAST_SEEN_TURN_KEY,
  NAG_DISMISS_STORAGE_KEY,
  NOTIFICATION_SOUND_ENABLED_KEY,
  NOTIFICATIONS_ENABLED_KEY,
  RECENT_COLORS_KEY,
  RECENT_CWDS_KEY,
  RECENT_MODELS_KEY,
  RESOURCE_PANE_KEY_PREFIX,
  SIDE_PANEL_OPEN_KEY,
  SIDE_PANEL_WIDTH_KEY,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_MAX_KEY,
  SIDEBAR_MIN_KEY,
  SIDEBAR_WIDTH_KEY,
  SKIN_KEY,
  TEAM_LAST_READ_SEQ_KEY,
  TERMINAL_BINDING_KEY_PREFIX,
  THEME_KEY,
  TRANSPARENCY_KEY,
  storageKeysForGroup,
  storagePrefixesForGroup,
} from './registry'

/** Files allowed to touch the raw Storage objects directly: the storage
 *  helpers themselves, the generic useLocalStorage adapter, and owners whose
 *  semantics need the Storage instance (injected StorageLike, boot sweep,
 *  quota diagnostics, genuine getter-throw fallback, the separate update
 *  dialog window). New code goes through src/storage/access.ts and registers
 *  its keys in registry.ts instead. */
const RAW_STORAGE_ALLOWLIST = new Set([
  'src/storage/access.ts',
  'src/hooks/useLocalStorage.ts',
  'src/state/inputHistoryStore.ts',
  'src/resources/tab-store.ts',
  'src/side-panel/browser/state-store.ts',
  'src/session-store/legacy-transcript-cache.ts',
  'src/side-panel/ContextPage.tsx',
  'src/desktop-update-dialog/main.tsx',
])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

describe('storage registry', () => {
  it('declares unique keys with matching key/prefix shape', () => {
    const seen = new Set<string>()
    for (const entry of allStorageEntries()) {
      expect(entry.key.length).toBeGreaterThan(0)
      const id = `${entry.area}:${entry.key}`
      expect(seen.has(id), `duplicate storage entry ${id}`).toBe(false)
      seen.add(id)
      if (entry.kind === 'prefix') {
        expect(entry.key.endsWith(':') || entry.key.endsWith('.'), `prefix ${entry.key} must end with : or .`).toBe(true)
        if (entry.resetGroup === 'drafts') expect(entry.area).toBe('session')
      } else {
        expect(entry.key.endsWith(':') || entry.key.endsWith('.'), `key ${entry.key} must not look like a prefix`).toBe(false)
        expect(entry.area).toBe('local')
      }
    }
  })

  it('derives the appearance reset keys (including retired legacy keys)', () => {
    const keys = storageKeysForGroup('appearance')
    expect(new Set(keys)).toEqual(new Set([
      THEME_KEY,
      SKIN_KEY,
      CONTRAST_KEY,
      ACCENT_COLOR_KEY,
      RECENT_COLORS_KEY,
      SIDEBAR_WIDTH_KEY,
      SIDEBAR_MIN_KEY,
      SIDEBAR_MAX_KEY,
      'claude-react-web:panel-col-ratios',
      'claude-react-web:panel-min-ratio',
      NAG_DISMISS_STORAGE_KEY,
      LAST_SEEN_TURN_KEY,
      TEAM_LAST_READ_SEQ_KEY,
      'claude-react-web:session-colors',
    ]))
    // Keys intentionally outside the appearance bucket stay out.
    expect(keys).not.toContain(TRANSPARENCY_KEY)
    expect(keys).not.toContain(BACKGROUND_KEY)
    expect(keys).not.toContain(SIDEBAR_COLLAPSED_KEY)
    expect(keys).not.toContain(SIDE_PANEL_OPEN_KEY)
    expect(keys).not.toContain(SIDE_PANEL_WIDTH_KEY)
    expect(keys).not.toContain(RECENT_MODELS_KEY)
    expect(keys).not.toContain(RECENT_CWDS_KEY)
  })

  it('derives the drafts reset prefixes', () => {
    expect(storagePrefixesForGroup('drafts')).toEqual([
      DRAFT_KEY_PREFIX,
      DRAFT_BODIES_KEY_PREFIX,
      DRAFT_QUOTES_KEY_PREFIX,
    ])
    // Attachment refs are not part of the drafts reset bucket today.
    expect(storagePrefixesForGroup('drafts')).not.toContain(FILE_DRAFT_KEY_PREFIX)
  })

  it('exposes the established key constants from the registry', () => {
    expect(ACTIVE_LOCALE_KEY).toBe('crw.locale.active')
    expect(TERMINAL_BINDING_KEY_PREFIX).toBe('crw.terminal.binding.')
    expect(BROWSER_TABS_STORAGE_KEY).toBe('crw.browser-tabs.v1')
    expect(RESOURCE_PANE_KEY_PREFIX).toBe('crw.resource-pane.v1.')
    expect(CONTEXT_VIEW_STORAGE_PREFIX).toBe('crw.context-view.')
    expect(INPUT_HISTORY_KEY).toBe('claude-react-web:input-history')
    expect(NOTIFICATIONS_ENABLED_KEY).toBe('claude-react-web:notifications-enabled')
    expect(NOTIFICATION_SOUND_ENABLED_KEY).toBe('claude-react-web:notification-sound-enabled')
  })

  it('keeps raw Storage access inside the allowlisted adapters', () => {
    const root = process.cwd()
    const srcDir = join(root, 'src')
    const offenders: string[] = []
    for (const file of walk(srcDir)) {
      const rel = relative(root, file).replace(/\\/g, '/')
      if (/\.(test|spec)\.(ts|tsx)$/.test(rel)) continue
      if (rel.startsWith('src/test-utils/') || rel === 'src/test-setup.ts') continue
      if (RAW_STORAGE_ALLOWLIST.has(rel)) continue
      const code = readFileSync(file, 'utf8')
        // Strip block + line comments so documentation examples do not count.
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
      if (/\b(localStorage|sessionStorage)\b/.test(code)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })
})
