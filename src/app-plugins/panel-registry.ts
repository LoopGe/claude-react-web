// Client-panel registry — runtime-v2 client bundles render their own surface
// inside a host-owned overlay. The host keeps the trust boundary and chrome
// (mutual exclusion, focus, close); the plugin only mounts DOM into a
// container it is given.
//
// Registration is scoped by plugin id and local panel id. A bundle can only
// replace its OWN panel (never another plugin's), and every registration
// returns an idempotent disposer so deactivation clears the surface even if
// the plugin forgot to clean up.

import { useSyncExternalStore } from 'react'
import type { Params } from '../../shared/i18n/translate'
import type { WsGitSnapshot } from '../../shared/ws-protocol.js'

export type PluginNotifyLevel = 'info' | 'success' | 'error'

export interface PluginPanelStateUpdate {
  revision: number
  state: unknown
}

/** Host services a client panel can use without reaching into app internals.
 *  Optional: a panel still mounts (and degrades to its own fallbacks) when the
 *  host build predates a service. */
export interface PluginPanelServices {
  /** Show a toast in the app's single toast surface. The toast outlives the
   *  panel, so a write failure stays visible after the overlay closes. */
  notify?(level: PluginNotifyLevel, message: string): void
  /** Subscribe to the session's pushed `git-snapshot` frames. Returns an
   *  unsubscribe fn. Absent when the host has no live frame channel. */
  watchGitSnapshot?(listener: (frame: WsGitSnapshot) => void): () => void
  /** Subscribe to plugin-published panel state for this panel + session.
   *  Optional; absent on hosts without the panel-state stream. */
  watchPanelState?(
    pluginId: string,
    panelId: string,
    listener: (update: PluginPanelStateUpdate) => void,
  ): () => void
  /** Translate one key in the panel's namespace for the active window locale.
   *  A self-contained plugin bundle cannot import app dictionaries; the host
   *  injects the lookup when it can. Absent → the plugin's English fallback. */
  translate?(key: string, params?: Params): string
  /** Plural-aware lookup for `.one`/`.other` dictionary bases. */
  translatePlural?(base: string, count: number, params?: Params): string
}

/** Context handed to a plugin panel's mount function. */
export interface PluginPanelContext {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  /** Close the host overlay that owns this panel. */
  close: () => void
  /** Host-owned services (toasts, pushed Git snapshots). */
  services?: PluginPanelServices
}

/** Mount a panel into `container`. Return a cleanup function (optionally
 *  async) that the host calls when the overlay closes, the session changes,
 *  or the plugin deactivates. */
export type PluginPanelMount = (
  container: HTMLElement,
  context: PluginPanelContext,
) => void | (() => void) | Promise<void | (() => void)>

interface PanelEntry {
  pluginId: string
  panelId: string
  mount: PluginPanelMount
}

class PluginPanelRegistry {
  private readonly entries = new Map<string, PanelEntry>()
  private readonly listeners = new Set<() => void>()

  private key(pluginId: string, panelId: string): string {
    return `${pluginId}\u0000${panelId}`
  }

  register(pluginId: string, panelId: string, mount: PluginPanelMount): () => void {
    if (!pluginId || !panelId) throw new Error('pluginId and panelId are required')
    if (typeof mount !== 'function') throw new Error('panel mount must be a function')
    const key = this.key(pluginId, panelId)
    const entry: PanelEntry = { pluginId, panelId, mount }
    this.entries.set(key, entry)
    this.emit()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.entries.get(key) !== entry) return
      this.entries.delete(key)
      this.emit()
    }
  }

  get(pluginId: string, panelId: string): PluginPanelMount | null {
    return this.entries.get(this.key(pluginId, panelId))?.mount ?? null
  }

  /** Drop every panel owned by a plugin (disable / uninstall / failed activate). */
  unregisterPlugin(pluginId: string): void {
    let changed = false
    for (const [key, entry] of this.entries) {
      if (entry.pluginId !== pluginId) continue
      this.entries.delete(key)
      changed = true
    }
    if (changed) this.emit()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }
}

export const pluginPanelRegistry = new PluginPanelRegistry()

/** Settings-page mounts reuse the panel registry under a reserved key prefix:
 *  a page id is manifest-local and cannot contain NUL, so it can never collide
 *  with a real panel id. */
const SETTINGS_PAGE_PREFIX = '\u0000settings:'

export function settingsPagePanelKey(pageId: string): string {
  return `${SETTINGS_PAGE_PREFIX}${pageId}`
}

/** Reactive lookup for the host renderer. */
export function usePluginPanelMount(pluginId: string, panelId: string): PluginPanelMount | null {
  return useSyncExternalStore(
    pluginPanelRegistry.subscribe,
    () => pluginPanelRegistry.get(pluginId, panelId),
    () => null,
  )
}
