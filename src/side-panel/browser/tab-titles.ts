// Live browser-tab titles, keyed by tab address.
//
// A browser chip's label is the observed page title, which cannot be derived
// from the address (the uid is identity, not content). The carriers feed
// this registry; the tab strip reads it through the hook, the same
// module-level-observable pattern as page-slots.

import { useSyncExternalStore } from 'react'

const titles = new Map<string, string>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

/** Record a tab's observed page title (an empty value clears it). */
export function setBrowserTabTitle(address: string, title: string): void {
  const next = title.trim()
  const current = titles.get(address)
  if ((current ?? '') === next) return
  if (next === '') titles.delete(address)
  else titles.set(address, next)
  emit()
}

/** Drop a closed tab's title. */
export function forgetBrowserTabTitle(address: string): void {
  if (!titles.delete(address)) return
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The observed page title for `address`, or null while none is known. */
export function useBrowserTabTitle(address: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => titles.get(address) ?? null,
    () => null,
  )
}
