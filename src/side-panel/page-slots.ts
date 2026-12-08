// Mount points for side-panel pages whose content is OWNED BY THE CHAT.
//
// Session settings, tasks and in-session search need state only the shown
// session's Chat holds (commands, agents, context usage, the search seed …).
// Rather than lift all of it, the dock renders an empty slot element for the
// active page and the visible Chat portals its existing panel into it — the
// same component, the same data, a different host. One dock exists at a time,
// so the registry is module-level. A slot lives as long as its page tab is
// open, so switching pages hides a panel instead of unmounting it.

import { useSyncExternalStore } from 'react'
import { parsePageResource, type SidePanelPage } from '../../shared/resource-address'
import type { ResourcePaneStore } from '../resources/tab-store'

/** Pages rendered by the Chat through a slot (the rest render in the dock). */
export const CHAT_OWNED_PAGES = ['git', 'side-chat', 'settings', 'tasks', 'search', 'terminal'] as const satisfies readonly SidePanelPage[]
export type ChatOwnedPage = (typeof CHAT_OWNED_PAGES)[number]

/** Slot keys: one per Chat-owned page (the terminal is a page too), plus one
 *  per plugin `session.side` panel page. */
export type PluginSlotKey = `plugin:${string}/${string}`
export type DockSlotKey = ChatOwnedPage | PluginSlotKey

export function pluginSlotKey(pluginId: string, panelId: string): PluginSlotKey {
  return `plugin:${pluginId}/${panelId}`
}

export function isChatOwnedPage(page: SidePanelPage | null): page is ChatOwnedPage {
  return page !== null && (CHAT_OWNED_PAGES as readonly string[]).includes(page)
}

const slots = new Map<DockSlotKey, HTMLElement>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

/** Ref callback factory for the dock: registers (or clears) a page's slot. */
export function registerPageSlot(page: DockSlotKey, el: HTMLElement | null): void {
  if (el) {
    if (slots.get(page) === el) return
    slots.set(page, el)
  } else {
    if (!slots.has(page)) return
    slots.delete(page)
  }
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The live slot element for `page`, or null while the page has no open tab. `enabled: false` (a hidden, keep-alive-cached Chat) always
 *  reads null so only the visible Chat portals. */
export function usePageSlot(page: DockSlotKey, enabled: boolean): HTMLElement | null {
  const el = useSyncExternalStore(
    subscribe,
    () => slots.get(page) ?? null,
    () => null,
  )
  return enabled ? el : null
}

// The dock keeps a slot for EVERY open Chat-owned page tab (not just the
// active one), so a portaled panel keeps its state while another page shows.
// Hidden slots still hold a live panel; this records which page is actually
// on screen so a panel can pause work (polling, focus) while hidden.
let shownPage: DockSlotKey | null = null
const shownListeners = new Set<() => void>()

/** Dock-side: the page currently on screen (null while the panel is hidden). */
export function setShownDockPage(page: DockSlotKey | null): void {
  if (shownPage === page) return
  shownPage = page
  for (const listener of [...shownListeners]) listener()
}

function subscribeShown(listener: () => void): () => void {
  shownListeners.add(listener)
  return () => {
    shownListeners.delete(listener)
  }
}

/** Whether `page` is the page the dock shows right now. */
export function useDockPageShown(page: DockSlotKey): boolean {
  return useSyncExternalStore(
    subscribeShown,
    () => shownPage === page,
    () => false,
  )
}

/** Close the tab showing `address` for `sessionId` (a plugin page's close). */
export function closeSideAddress(store: ResourcePaneStore, sessionId: string, address: string): void {
  const tab = store.getState(sessionId).tabs.find((t) => t.address === address)
  if (tab) store.close(sessionId, tab.id)
}

/** Close a page's tab for `sessionId` (the portaled panel's own close button). */
export function closeSidePage(store: ResourcePaneStore, sessionId: string, page: ChatOwnedPage): void {
  const tab = store.getState(sessionId).tabs.find((t) => parsePageResource(t.address) === page)
  if (tab) store.close(sessionId, tab.id)
}
