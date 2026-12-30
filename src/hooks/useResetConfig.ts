import { useCallback, useState } from 'react'
import { api } from './useApi'
import { inputHistoryStore } from '../state/inputHistoryStore'
import { clearImageDecodeCache } from '../utils/imageDecodeCache'
import { sessionStoreRegistry } from '../session-store/registry'
import { removeLocalStorageKey } from './useLocalStorage'
import { DRAFT_KEY_PREFIX, DRAFT_BODIES_KEY_PREFIX, DRAFT_QUOTES_KEY_PREFIX, SIDEBAR_WIDTH_KEY, SIDEBAR_MIN_KEY, SIDEBAR_MAX_KEY, PANEL_RATIOS_KEY, PANEL_MIN_RATIO_KEY, LAST_SEEN_TURN_KEY, TEAM_LAST_READ_SEQ_KEY } from '../constants/storageKeys'
import { RECENT_MODELS_KEY, RECENT_CWDS_KEY } from '../constants/recentKeys'
import { CONTRAST_KEY, THEME_KEY, SKIN_KEY } from '../utils/theme'
import { ACCENT_COLOR_KEY, RECENT_COLORS_KEY } from '../theme'
import { NAG_DISMISS_STORAGE_KEY } from './useUpdateNag'
import type { ServerResetItem, BrowserDataItem, ResetResponse } from '../../shared/reset'

/** Every appearance-related localStorage key, built from the SAME exported
 *  key constants their owners read/write — a new key must be added at its
 *  owner module, which keeps this list from silently drifting.
 *
 *  The two recent-LIST keys (`RECENT_MODELS_KEY`, `RECENT_CWDS_KEY`) are
 *  routed through `removeLocalStorageKey` in `clearBrowserItem` so a mounted
 *  `useRecentModels` / `useRecentCwds` adapter collapses to [] immediately
 *  (the deletion sentinel notifies same-tab listeners) and the suppression
 *  set blocks the reset echo from writing [] back. Every other key here has
 *  no reactive mounted reader, so a plain `removeItem` is sufficient. */
const APPEARANCE_KEYS = [
  THEME_KEY, SKIN_KEY, CONTRAST_KEY, ACCENT_COLOR_KEY, RECENT_COLORS_KEY,
  SIDEBAR_WIDTH_KEY, SIDEBAR_MIN_KEY, SIDEBAR_MAX_KEY,
  PANEL_RATIOS_KEY, PANEL_MIN_RATIO_KEY,
  NAG_DISMISS_STORAGE_KEY, LAST_SEEN_TURN_KEY, TEAM_LAST_READ_SEQ_KEY,
  // Removed feature (per-session accent, key constant deleted from
  // theme.ts). Kept here as a literal so "reset appearance data" still
  // clears the orphaned entries older builds left behind.
  'claude-react-web:session-colors',
]

/** Keys whose removal must also notify same-tab listeners (mounted MRU
 *  adapters would otherwise keep stale React state and re-persist it on the
 *  next render). Cap keys are NOT here — they are not list keys and are
 *  intentionally preserved across an appearance reset. */
const RECENT_LIST_KEYS_TO_NOTIFY = [RECENT_MODELS_KEY, RECENT_CWDS_KEY]

function clearBrowserItem(item: BrowserDataItem): void {
  if (item === 'input-history') {
    inputHistoryStore.clear()
    // The decode cache holds in-memory decoded copies of the history images
    // (with blob URLs) — a data reset must not leave them behind.
    void clearImageDecodeCache()
  } else if (item === 'drafts') {
    // Drafts live in SESSION storage (Chat.tsx writes DRAFT_KEY_PREFIX,
    // DRAFT_BODIES_KEY_PREFIX and DRAFT_QUOTES_KEY_PREFIX there), so the scan
    // must too — scanning localStorage (the pre-fix behaviour) silently
    // cleared nothing.
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i)
      if (k && (
        k.startsWith(DRAFT_KEY_PREFIX) ||
        k.startsWith(DRAFT_BODIES_KEY_PREFIX) ||
        k.startsWith(DRAFT_QUOTES_KEY_PREFIX)
      )) sessionStorage.removeItem(k)
    }
  } else if (item === 'appearance') {
    for (const k of APPEARANCE_KEYS) localStorage.removeItem(k)
    // Route the reactive list keys through removeLocalStorageKey so
    // mounted adapters reset and the suppression set blocks the echo.
    for (const k of RECENT_LIST_KEYS_TO_NOTIFY) removeLocalStorageKey(k)
  }
}

export interface ResetOpts {
  server: ServerResetItem[]
  browser: BrowserDataItem[]
}

export function useResetConfig() {
  const [clearing, setClearing] = useState(false)
  const reset = useCallback(async ({ server, browser }: ResetOpts): Promise<ResetResponse> => {
    setClearing(true)
    try {
      const res = await api.post<ResetResponse>('/config/reset', { items: server }, { timeoutMs: 0 })
      // Server cleared; now clear requested browser items.
      for (const b of browser) clearBrowserItem(b)
      // If sessions were reset, drop their in-memory stores (the deleted
      // sessions' legacy localStorage caches, if any, are the boot sweep's
      // job — see legacy-transcript-cache.ts).
      if (server.includes('sessions')) {
        for (const id of res.deletedSessionIds) {
          try { await sessionStoreRegistry.delete(id) } catch { /* best-effort */ }
        }
      }
      return res
    } finally {
      setClearing(false)
    }
  }, [])
  return { reset, clearing }
}
