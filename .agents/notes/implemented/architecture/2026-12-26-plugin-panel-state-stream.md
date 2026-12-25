# Agent Note: Panel-scoped plugin state stream

Status: implemented

## Problem

A plugin panel could only read its service state through request/response
`sessionRpc` calls from a poll loop (Computer Use polled `status` and
`sessionApps` every 3 s, carrying the latest JPEG preview each time). Idle
panels paid for repeated RPCs and the preview bytes were re-sent even when
nothing changed. The earlier WebSocket decision deliberately allowed no
generic `app-plugin-event` tunnel — only narrow widget payloads — so adding
push needed a bounded contract rather than an arbitrary message bus.

## Decision

The host exposes a **panel-scoped state stream** (`shared/app-plugins/panel-state.ts`,
plugin API 2.9):

- A plugin service calls `ctx.panelState.publish(panelId, sessionId, state)`
  only for a panel it declares in `contributes.panels` and a non-empty
  session. `state` must be a JSON object of at most 64 KiB.
- The runtime pool validates ownership/size and rate-limits publishes
  (240/min, burst 24) in `createPanelStateSink`; it assigns a monotonic
  `revision` per `(panelId, sessionId)` and forwards accepted snapshots to
  the existing `AppPluginEventBus` as a `panel-state` event.
- `server/frame-bridge.ts` maps that event to a new closed-union WS frame:
  `{ kind: 'app-plugin-panel-state', pluginId, panelId, sessionId, revision, state }`.
  The stream keeps no history and is not cached for replay: a panel fetches
  its initial state over `sessionRpc` on mount, and panels ignore frames for
  other plugins/panels/sessions.
- Panels subscribe through the optional
  `PluginPanelServices.watchPanelState(pluginId, panelId, listener)` service
  (wired to `hub.addListener` in `usePluginPanelServices`). A missing
  service keeps the old poll loop working.
- Computer Use is the first consumer: `ComputerUseService` coalesces state
  changes on a 150 ms debounce, publishes `{ status, sessionApps }` without
  preview bytes (a `previewRef` identifies the capture), and serves bytes on
  demand through the `preview` RPC op keyed by `captureId`. Its panel applies
  pushed revisions, refreshes on a revision gap, and falls back to a 30 s
  reconcile poll while the stream is active (3 s without it).

## Alternatives considered

**Long-polling a `sessionRpc` watch op.** Rejected: a pending command is an
in-flight invocation and blocks the host's session quiesce/transcript-rebuild
logic, and it ties up an HTTP connection per panel.

**Reusing the widget `app-plugin-event` frame or a generic plugin event bus.**
Rejected: widgets are global, typed stat-grid payloads; panels need
per-panel/per-session scoping, host-assigned revisions, and a payload size
cap. A generic tunnel would let any plugin push arbitrary frames to any tab.

**Caching the latest panel state in the app-plugins snapshot for replay.**
Rejected for now: preview bytes are large and panels already fetch their
initial state on mount; replay would add another cache to prune on plugin
disable/uninstall. Revision gaps and the reconcile poll cover reconnect
cases.

## Consequences

- Panels no longer poll every 3 s; the stream delivers state changes only
  when they happen and keeps preview bytes out of WS frames.
- The host has one more narrow WS frame kind and a runtime-pool sink to
  validate; a compromised plugin can still publish up to its rate limit for
  its own declared panels (the plugin already shares host memory — this is a
  correctness/UX guard, not a security boundary).
- Pushing requires plugin API 2.9 (`HOST_PLUGIN_API_VERSION` 2.9.0); older
  hosts keep the polling fallback because `watchPanelState` is optional.
- The stream is latest-wins, so intermediate activity frames may be dropped;
  consumers read the latest state, not an event log.

## Testing

- `server/app-plugins/runtime-v2/panel-state.test.ts` — declared-panel
  ownership, payload/session validation, per-key revisions, burst budget.
- `server/app-plugins/event-bus.test.ts` — panel-state fan-out event.
- `plugins/computer-use/test/tools.test.ts` — coalesced publish without
  preview bytes and `preview` RPC lookup.
- `plugins/computer-use/test/client.test.ts` — stream application, preview
  fetch on capture change, and revision-gap reconciliation.
