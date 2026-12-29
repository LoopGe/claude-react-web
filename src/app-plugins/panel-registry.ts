// Client-panel registry — runtime-v2 client bundles render their own surface
// inside a host-owned overlay. The host keeps the trust boundary and chrome
// (mutual exclusion, focus, close); the plugin only mounts DOM into a
// container it is given.
//
// Registration is scoped by plugin id and local panel id. A bundle can only
// replace its OWN panel (never another plugin's), and every registration
// returns an idempotent disposer so deactivation clears the surface even if
// the plugin forgot to clean up.
//
// One surface per (pluginId, panelId): re-registering the same kind replaces
// the previous entry; a DOM mount and a tree view cannot both own the same id
// (the first registered kind wins — the other kind is ignored with a warning
// and returns a no-op disposer).

import { useSyncExternalStore } from 'react'
import type { Params } from '../../shared/i18n/translate'
import type { WsGitSnapshot } from '../../shared/ws-protocol.js'
import type { PluginPanelViewDefinition } from './panel-ui-builders'

export type PluginNotifyLevel = 'info' | 'success' | 'error'

export interface PluginPanelStateUpdate {
  revision: number
  state: unknown
}

/** One validated, bounded RPC contract event delivered to a panel. */
export interface PluginPanelRpcEvent {
  rpcId: string
  event: string
  sessionId?: string
  data: unknown
}

/** One decoded binary media frame pushed by a plugin service through
 *  `ctx.panelMedia.publish` (plugin API 2.11). `bytes` is a Uint8Array view
 *  of the encoded payload (e.g. JPEG bytes for `image/jpeg`). */
export interface PluginPanelMediaUpdate {
  streamId: string
  seq: number
  mimeType: string
  width: number
  height: number
  capturedAt: number
  bytes: Uint8Array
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
  /** Subscribe to plugin-pushed binary media frames for this panel + session
   *  (plugin API 2.11; the client half of `ctx.panelMedia.publish`). Frames
   *  are latest-wins (no history). Optional; absent on older hosts. */
  watchPanelMedia?(
    pluginId: string,
    panelId: string,
    listener: (update: PluginPanelMediaUpdate) => void,
  ): () => void
  /** Subscribe to RPC contract events for this plugin's contracts (plugin API
   *  2.13). Optional; absent on older hosts. Prefer `host.rpc(contract,
   *  options).events.on(...)` when the client half has the host API in scope. */
  watchRpcEvent?(
    pluginId: string,
    rpcId: string,
    listener: (event: PluginPanelRpcEvent) => void,
  ): () => void
  /** Translate one key in the panel's namespace for the active window locale.
   *  A self-contained plugin bundle cannot import app dictionaries; the host
   *  injects the lookup when it can. Absent → the plugin's English fallback. */
  translate?(key: string, params?: Params): string
  /** Plural-aware lookup for `.one`/`.other` dictionary bases. */
  translatePlural?(base: string, count: number, params?: Params): string
  /** Active app locale id (e.g. `en` / `zh`), live across locale switches.
   *  Absent on older hosts — plugins fall back to their own language logic. */
  locale?: string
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

interface PanelEntryBase {
  pluginId: string
  panelId: string
}

interface MountEntry extends PanelEntryBase {
  kind: 'mount'
  mount: PluginPanelMount
}

interface ViewEntry extends PanelEntryBase {
  kind: 'view'
  definition: PluginPanelViewDefinition
}

export type PanelSurfaceEntry = MountEntry | ViewEntry

class PluginPanelRegistry {
  private readonly entries = new Map<string, PanelSurfaceEntry>()
  private readonly listeners = new Set<() => void>()

  private key(pluginId: string, panelId: string): string {
    return `${pluginId}\u0000${panelId}`
  }

  register(pluginId: string, panelId: string, mount: PluginPanelMount): () => void {
    if (!pluginId || !panelId) throw new Error('pluginId and panelId are required')
    if (typeof mount !== 'function') throw new Error('panel mount must be a function')
    const key = this.key(pluginId, panelId)
    const existing = this.entries.get(key)
    if (existing?.kind === 'view') {
      console.warn(
        `[plugin:${pluginId}] panel '${panelId}' is already registered as a view; DOM mount registration ignored`,
      )
      return () => {}
    }
    const entry: MountEntry = { kind: 'mount', pluginId, panelId, mount }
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

  /** Register a host-rendered tree view (plugin API 2.10). A DOM mount already
   *  registered for the same `(pluginId, panelId)` wins; the view registration
   *  is ignored with a warning and returns a no-op disposer. Re-registering a
   *  view replaces the previous view. */
  registerView(pluginId: string, panelId: string, definition: PluginPanelViewDefinition): () => void {
    if (!pluginId || !panelId) throw new Error('pluginId and panelId are required')
    if (!definition || typeof definition !== 'object' || typeof definition.create !== 'function') {
      throw new Error('panel view definition requires create(context)')
    }
    const key = this.key(pluginId, panelId)
    const existing = this.entries.get(key)
    if (existing?.kind === 'mount') {
      console.warn(
        `[plugin:${pluginId}] panel '${panelId}' is already registered as a DOM mount; view registration ignored`,
      )
      return () => {}
    }
    const entry: ViewEntry = { kind: 'view', pluginId, panelId, definition }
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
    const entry = this.entries.get(this.key(pluginId, panelId))
    return entry?.kind === 'mount' ? entry.mount : null
  }

  getView(pluginId: string, panelId: string): PluginPanelViewDefinition | null {
    const entry = this.entries.get(this.key(pluginId, panelId))
    return entry?.kind === 'view' ? entry.definition : null
  }

  getSurface(pluginId: string, panelId: string): PanelSurfaceEntry | null {
    return this.entries.get(this.key(pluginId, panelId)) ?? null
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

/** Reactive lookup for the host renderer (DOM mount or view entry). */
export function usePluginPanelSurface(pluginId: string, panelId: string): PanelSurfaceEntry | null {
  return useSyncExternalStore(
    pluginPanelRegistry.subscribe,
    () => pluginPanelRegistry.getSurface(pluginId, panelId),
    () => null,
  )
}

/** Reactive lookup for the host renderer (DOM mounts only). */
export function usePluginPanelMount(pluginId: string, panelId: string): PluginPanelMount | null {
  return useSyncExternalStore(
    pluginPanelRegistry.subscribe,
    () => pluginPanelRegistry.get(pluginId, panelId),
    () => null,
  )
}
