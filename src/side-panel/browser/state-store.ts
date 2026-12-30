// Persisted browser-tab navigation records.
//
// One validated localStorage key (`crw.browser-tabs.v1`) holding a
// `{ [tabId]: BrowserNavState }` map, written by the carrier bodies and
// dropped by the resource pane's tab-close hook. The tab store already
// persists the tabs themselves (id + address); this key adds what a Restore
// card needs — the last address and (for the iframe carrier) the whole
// application-known history. Nothing here auto-loads a page.

import type { BrowserHistoryEntry, BrowserNavState } from './navigation'
import { MAX_BROWSER_HISTORY } from './navigation'
import { BROWSER_TABS_STORAGE_KEY } from '../../storage/registry'

export { BROWSER_TABS_STORAGE_KEY }

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function defaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    // The property getter itself can throw (sandboxed iframe / storage
    // disabled); the pane is optional, so boot must survive it.
    return window.localStorage
  } catch {
    return null
  }
}

function coerceEntry(value: unknown): BrowserHistoryEntry | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (raw.kind !== 'https' && raw.kind !== 'http') return null
  if (typeof raw.url !== 'string' || typeof raw.title !== 'string') return null
  return { kind: raw.kind, url: raw.url, title: raw.title }
}

function coerceNavState(value: unknown): BrowserNavState | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.entries)) return undefined
  const entries: BrowserHistoryEntry[] = []
  for (const item of raw.entries) {
    const entry = coerceEntry(item)
    if (!entry) return undefined
    entries.push(entry)
    if (entries.length > MAX_BROWSER_HISTORY) return undefined
  }
  if (typeof raw.index !== 'number' || !Number.isInteger(raw.index)) return undefined
  if (raw.index < -1 || raw.index >= entries.length) return undefined
  const navigation = raw.navigation as Record<string, unknown> | undefined
  if (typeof navigation !== 'object' || navigation === null) return undefined
  const status = navigation.status
  if (status !== 'empty' && status !== 'loading' && status !== 'known' && status !== 'unknown') {
    return undefined
  }
  const revision = status === 'empty' ? 0 : navigation.revision
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return undefined
  let request: BrowserNavState['request']
  if (raw.request !== undefined) {
    const candidate = raw.request as Record<string, unknown>
    const target = coerceEntry(candidate.target)
    if (!target) return undefined
    if (typeof candidate.revision !== 'number' || !Number.isInteger(candidate.revision)) {
      return undefined
    }
    request = { revision: candidate.revision, target }
  }
  return {
    entries,
    index: raw.index,
    request,
    navigation: status === 'empty' ? { status } : { status, revision },
  }
}

function readMap(storage: StorageLike | null): Record<string, unknown> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(BROWSER_TABS_STORAGE_KEY)
    if (raw == null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

/** The saved navigation record for one tab, or undefined when absent/corrupt. */
export function loadBrowserTabState(
  tabId: string,
  storage: StorageLike | null = defaultStorage(),
): BrowserNavState | undefined {
  return coerceNavState(readMap(storage)[tabId])
}

/** Persist one tab's navigation record. Storage failures are non-fatal —
 *  the live tab keeps its in-memory state. */
export function saveBrowserTabState(
  tabId: string,
  state: BrowserNavState,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return
  const map = readMap(storage)
  map[tabId] = state
  try {
    storage.setItem(BROWSER_TABS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* disabled storage / quota */
  }
}

/** Drop a closed tab's record (the tab-close hook). */
export function forgetBrowserTabState(
  tabId: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return
  const map = readMap(storage)
  if (!(tabId in map)) return
  delete map[tabId]
  try {
    if (Object.keys(map).length === 0) storage.removeItem(BROWSER_TABS_STORAGE_KEY)
    else storage.setItem(BROWSER_TABS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* disabled storage / quota */
  }
}

