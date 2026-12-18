// Live browser-tab titles, keyed by tab address.
//
// A browser chip's label is the observed page title, which cannot be derived
// from the address (the uid is identity, not content). The carriers feed
// this registry; the tab strip reads it through the hooks, the same
// module-level-observable pattern as page-slots. `snapshot` is rebuilt on
// every change so useSyncExternalStore sees a stable reference between
// updates (the Map itself is never handed out mutable).

import { useSyncExternalStore } from 'react'

const titles = new Map<string, string>()
let snapshot: ReadonlyMap<string, string> = new Map()
const listeners = new Set<() => void>()

function commit(): void {
  snapshot = new Map(titles)
  for (const listener of [...listeners]) listener()
}

/** Record a tab's observed page title (an empty value clears it). */
export function setBrowserTabTitle(address: string, title: string): void {
  const next = title.trim()
  const current = titles.get(address)
  if ((current ?? '') === next) return
  if (next === '') titles.delete(address)
  else titles.set(address, next)
  commit()
}

/** Drop a closed tab's title. */
export function forgetBrowserTabTitle(address: string): void {
  if (!titles.delete(address)) return
  commit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Every observed browser-tab title: the tab strip's label lookup. */
export function useBrowserTabTitles(): ReadonlyMap<string, string> {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  )
}
