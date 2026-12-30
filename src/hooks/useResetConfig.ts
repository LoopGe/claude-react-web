import { useCallback, useState } from 'react'
import { api } from './useApi'
import { inputHistoryStore } from '../state/inputHistoryStore'
import { clearImageDecodeCache } from '../utils/imageDecodeCache'
import { sessionStoreRegistry } from '../session-store/registry'
import { removeLocalStorageKey } from './useLocalStorage'
import { RECENT_MODELS_KEY, RECENT_CWDS_KEY } from '../constants/recentKeys'
import { storageKeysForGroup, storagePrefixesForGroup } from '../storage/registry'
import { removeLocal, removeSessionByPrefixes } from '../storage/access'
import type { ServerResetItem, BrowserDataItem, ResetResponse } from '../../shared/reset'

/** Every appearance-related localStorage key, derived from the storage
 *  registry's `appearance` reset group (the key literals live beside their
 *  reset grouping in src/storage/registry.ts, so a new key joins the group
 *  in the same declaration instead of drifting from a hand-kept list here).
 *
 *  The two recent-LIST keys (`RECENT_MODELS_KEY`, `RECENT_CWDS_KEY`) are
 *  routed through `removeLocalStorageKey` in `clearBrowserItem` so a mounted
 *  `useRecentModels` / `useRecentCwds` adapter collapses to [] immediately
 *  (the deletion sentinel notifies same-tab listeners) and the suppression
 *  set blocks the reset echo from writing [] back. Every other key here has
 *  no reactive mounted reader, so a plain removal is sufficient. */
const APPEARANCE_KEYS = storageKeysForGroup('appearance')
const DRAFT_PREFIXES = storagePrefixesForGroup('drafts')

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
    // Drafts live in SESSION storage (the prefixes come from the registry's
    // `drafts` reset group), so the scan must too — scanning localStorage
    // (the pre-fix behaviour) silently cleared nothing.
    removeSessionByPrefixes(DRAFT_PREFIXES)
  } else if (item === 'appearance') {
    for (const k of APPEARANCE_KEYS) removeLocal(k)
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
