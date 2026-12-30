// Internal event bus for App Plugin state changes and plugin-pushed events.
//
// Mirrors SessionManager's `subscribeGlobal` pattern: the WS layer
// (server/ws.ts) subscribes once per browser-tab connection and receives an
// async iterable of plugin-state events; the manager pushes events here when
// install/enable/disable/uninstall/state-transition mutations land. In
// addition, `plugin-event` kind carries plugin-pushed widget payloads that
// server/ws.ts maps to the `app-plugin-event` WS frame.

import { createAsyncSubscription } from '../async-subscription.js'
import type { AppPluginClientInfo } from '../../shared/app-plugins/runtime-state.js'
import type { ResolvedPluginContributions } from '../../shared/app-plugins/contributions.js'
import type { StatGridPayload } from '../../shared/app-plugins/widget.js'
import type { WsWidgetPayload } from '../../shared/ws-protocol.js'
import type { SessionBadgeBroadcaster } from './session-badges.js'
import type { PanelMediaSend } from './media-hub.js'

export type AppPluginEvent =
  | { kind: 'snapshot'; plugins: AppPluginClientInfo[]; widgetPayloads: WsWidgetPayload[] }
  | { kind: 'state-changed'; plugin: AppPluginClientInfo }
  | { kind: 'contributions-changed'; pluginId: string; contributions: ResolvedPluginContributions }
  | { kind: 'plugin-event'; pluginId: string; widgetId: string; payload: StatGridPayload }
  | {
      kind: 'panel-state'
      pluginId: string
      panelId: string
      sessionId: string
      revision: number
      state: unknown
    }
  | {
      kind: 'rpc-event'
      pluginId: string
      rpcId: string
      event: string
      sessionId?: string
      data: unknown
    }

export interface AppPluginBroadcaster {
  /** One subscription per WS connection. Snapshot is emitted as the first
   *  event so a fresh tab hydrates without a separate REST round-trip (the
   *  client still REST-GETs on load for the pre-WS window). */
  subscribeAppPlugins(): {
    iterable: AsyncIterable<AppPluginEvent>
    snapshot: AppPluginClientInfo[]
    unsubscribe: () => void
  }
  /** Session-badge state channel. Optional on event-bus-only doubles; the
   *  manager implements it. */
  subscribeSessionBadges?: SessionBadgeBroadcaster['subscribeSessionBadges']
  /** Binary panel-media channel (plugin API 2.11). Registers one connection's
   *  sink for a (pluginId, panelId, sessionId) key and returns an idempotent
   *  unsubscribe. Optional on event-bus-only doubles; the manager implements
   *  it by delegating to its media hub. */
  subscribePanelMedia?: (
    pluginId: string,
    panelId: string,
    sessionId: string,
    send: PanelMediaSend,
  ) => () => void
}

export class AppPluginEventBus implements AppPluginBroadcaster {
  private subscribers = new Map<string, { push: (ev: AppPluginEvent) => void; end: () => void }>()
  private snapshotCache: AppPluginClientInfo[] = []
  /** Latest payload per widget (key `${pluginId}:${widgetId}`), replayed in
   *  the snapshot so a tab connecting after a push still renders the widget. */
  private latestPayloads = new Map<string, WsWidgetPayload>()

  /** Update the cached snapshot (called by the manager after any mutation
   *  that changes the list). The next new subscriber gets this as its
   *  initial event. */
  setSnapshot(plugins: AppPluginClientInfo[]): void {
    this.snapshotCache = plugins
  }

  snapshot(): AppPluginClientInfo[] {
    return this.snapshotCache
  }

  subscribeAppPlugins(): {
    iterable: AsyncIterable<AppPluginEvent>
    snapshot: AppPluginClientInfo[]
    unsubscribe: () => void
  } {
    const id = Math.random().toString(36).slice(2)
    const sub = createAsyncSubscription<AppPluginEvent>(() => {
      this.subscribers.delete(id)
    })
    this.subscribers.set(id, { push: sub.push, end: sub.end })
    // Emit the snapshot as the first event so the consumer hydrates
    // immediately. Done via push so it flows through the same queue as live
    // updates (no special-casing in the WS driver).
    sub.push({ kind: 'snapshot', plugins: this.snapshotCache, widgetPayloads: this.widgetPayloadSnapshot() })
    return {
      iterable: sub.iterable,
      snapshot: this.snapshotCache,
      unsubscribe: () => {
        sub.end()
        this.subscribers.delete(id)
      },
    }
  }

  /** Broadcast a single-plugin state change to every live tab. */
  emitStateChanged(plugin: AppPluginClientInfo): void {
    const ev: AppPluginEvent = { kind: 'state-changed', plugin }
    for (const sub of this.subscribers.values()) sub.push(ev)
  }

  /** Re-broadcast the full snapshot to every live tab. Use after a mutation
   *  that can't be expressed as a single-plugin update — notably uninstall,
   *  where a `state-changed` for a now-absent plugin would leave a ghost
   *  entry on existing tabs (there's no `app-plugin-removed` frame in v1). */
  emitSnapshot(): void {
    const ev: AppPluginEvent = { kind: 'snapshot', plugins: this.snapshotCache, widgetPayloads: this.widgetPayloadSnapshot() }
    for (const sub of this.subscribers.values()) sub.push(ev)
  }

  /** Broadcast a contributions-only change (cheaper than a full state
   *  resync — e.g. after a manifest re-validate that didn't change state). */
  emitContributionsChanged(pluginId: string, contributions: ResolvedPluginContributions): void {
    const ev: AppPluginEvent = { kind: 'contributions-changed', pluginId, contributions }
    for (const sub of this.subscribers.values()) sub.push(ev)
  }

  /** Broadcast a plugin-pushed widget payload to every live tab AND cache it
   *  so a tab connecting later still receives it in its snapshot. */
  emitPluginEvent(pluginId: string, widgetId: string, payload: StatGridPayload): void {
    this.latestPayloads.set(`${pluginId}:${widgetId}`, { pluginId, widgetId, payload })
    const ev: AppPluginEvent = { kind: 'plugin-event', pluginId, widgetId, payload }
    for (const sub of this.subscribers.values()) sub.push(ev)
  }

  /** Broadcast the latest state for one declared panel + session. Not cached:
   *  a panel fetches its initial snapshot over its typed RPC contract on mount. */
  emitPanelState(
    pluginId: string,
    panelId: string,
    sessionId: string,
    revision: number,
    state: unknown,
  ): void {
    const ev: AppPluginEvent = { kind: 'panel-state', pluginId, panelId, sessionId, revision, state }
    for (const sub of this.subscribers.values()) sub.push(ev)
  }

  /** Broadcast one validated, bounded RPC contract event. No history/replay:
   *  subscribers that are not connected at emit time miss it. */
  emitRpcEvent(
    pluginId: string,
    rpcId: string,
    event: string,
    sessionId: string | undefined,
    data: unknown,
  ): void {
    const ev: AppPluginEvent = {
      kind: 'rpc-event',
      pluginId,
      rpcId,
      event,
      ...(sessionId !== undefined ? { sessionId } : {}),
      data,
    }
    for (const sub of this.subscribers.values()) sub.push(ev)
  }

  /** Evict every cached payload for a plugin. Called on disable/uninstall so
   *  a later snapshot doesn't replay stale widget data for a dead plugin. */
  clearPluginEvents(pluginId: string): void {
    for (const [k, v] of this.latestPayloads) {
      if (v.pluginId === pluginId) this.latestPayloads.delete(k)
    }
  }

  private widgetPayloadSnapshot(): WsWidgetPayload[] {
    return Array.from(this.latestPayloads.values())
  }

  /** End every subscriber. Called from manager.shutdown() so the WS driver
   *  loops exit cleanly. */
  closeAll(): void {
    for (const sub of this.subscribers.values()) sub.end()
    this.subscribers.clear()
  }
}
