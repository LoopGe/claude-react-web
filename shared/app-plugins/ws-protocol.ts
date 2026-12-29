// WebSocket frame shapes for App Plugin state sync and plugin-pushed events.
//
// The original cut-down decision allowed no generic `app-plugin-event` tunnel;
// the narrow exceptions are: `WsAppPluginEvent` (stat-grid widget payloads),
// `WsAppPluginPanelState` (latest panel state for one of the plugin's own
// declared panels + a session; host-validated, size- and rate-limited,
// latest-wins — no history, no cross-plugin delivery), contract events
// (`WsAppPluginRpcEvent`, plugin API 2.13; schema- and size-validated, rate-
// limited, no history/replay, own plugin only), and the binary panel
// media channel (client `WsAppPluginMediaSubscribe` /
// `WsAppPluginMediaUnsubscribe` frames here; the binary envelopes themselves
// live in shared/app-plugins/media.ts and carry only the same key + payload).
// These are added to the canonical closed union in shared/ws-protocol.ts
// during Stage B1 wiring, then aliased in server/ws-protocol.ts and
// src/ws-types.ts.

import type { AppPluginClientInfo } from './runtime-state.js'
import type { ResolvedPluginContributions } from './contributions.js'
import type { StatGridPayload } from './widget.js'

/** A cached widget payload replayed inside the snapshot so a freshly
 *  connected tab renders widgets pushed before it connected. */
export interface WsWidgetPayload {
  pluginId: string
  widgetId: string
  payload: StatGridPayload
}

/** Sent on connection (after the sessions snapshot) and whenever the full
 *  plugin set changes in a way that's cheaper to re-broadcast wholesale
 *  than diff (install/uninstall/bulk re-enable). Clients replace their
 *  entire plugin map. */
export interface WsAppPluginsSnapshot {
  kind: 'app-plugins-snapshot'
  plugins: AppPluginClientInfo[]
  /** Latest payload per widget, replayed so widgets render on first mount. */
  widgetPayloads: WsWidgetPayload[]
}

/** A single plugin's runtime state or metadata changed (enable/disable,
 *  crash, quarantine, permission grant). Clients upsert the plugin entry. */
export interface WsAppPluginStateChanged {
  kind: 'app-plugin-state-changed'
  plugin: AppPluginClientInfo
}

/** A plugin's static contributions changed (re-validate after a manifest
 *  edit, or contributions registered on enable). Clients replace just that
 *  plugin's contributions. Separate from state-changed so a contributions
 *  refresh doesn't force a full state resync. */
export interface WsAppPluginContributionsChanged {
  kind: 'app-plugin-contributions-changed'
  pluginId: string
  contributions: ResolvedPluginContributions
}

/** A plugin-pushed widget payload (e.g. stat-grid data from a background
 *  plugin). Narrow by design — carries only pluginId, widgetId, and a
 *  typed payload; no generic message bus. */
export interface WsAppPluginEvent {
  kind: 'app-plugin-event'
  pluginId: string
  widgetId: string
  payload: StatGridPayload
}

/** Latest state snapshot for one declared plugin panel in one session.
 *  Narrow by design: the host assigns `revision`, validates the panel/session
 *  and payload size, and rate-limits publishes. */
export interface WsAppPluginPanelState {
  kind: 'app-plugin-panel-state'
  pluginId: string
  panelId: string
  sessionId: string
  revision: number
  state: unknown
}

/** One validated, bounded RPC contract event (plugin API 2.13). No history or
 *  replay; clients filter by pluginId + rpcId + event (+ sessionId for
 *  session-scoped events). */
export interface WsAppPluginRpcEvent {
  kind: 'app-plugin-rpc-event'
  pluginId: string
  rpcId: string
  event: string
  sessionId?: string
  data: unknown
}

/** Subscribe this connection to one declared panel's binary media stream for
 *  a session (plugin API 2.11). The host answers with binary envelopes on the
 *  same WS connection (see shared/app-plugins/media.ts) until the matching
 *  `app-plugin-media-unsubscribe` or connection close. Narrow by design:
 *  no payload rides this frame, and the host only fans out frames published
 *  by that plugin for that panel/session. */
export interface WsAppPluginMediaSubscribe {
  kind: 'app-plugin-media-subscribe'
  pluginId: string
  panelId: string
  sessionId: string
}

/** Stop streaming that panel's binary media. Safe to call when not
 *  subscribed. */
export interface WsAppPluginMediaUnsubscribe {
  kind: 'app-plugin-media-unsubscribe'
  pluginId: string
  panelId: string
  sessionId: string
}

export type AppPluginWsFrame =
  | WsAppPluginsSnapshot
  | WsAppPluginStateChanged
  | WsAppPluginContributionsChanged
  | WsAppPluginEvent
  | WsAppPluginPanelState
  | WsAppPluginRpcEvent
  | WsAppPluginMediaSubscribe
  | WsAppPluginMediaUnsubscribe
