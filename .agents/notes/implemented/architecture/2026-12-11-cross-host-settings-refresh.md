# Agent Note: Cross-host settings-panel refresh

Status: implemented

## Problem

The shared-state store merge (and the session-index poller) made the durable
files cross-process safe, but an already-open settings panel kept the list it
fetched on mount. Editing MCP servers, composer snippets, agent definitions or
uploads on the other host left this host's panel stale until it was reopened or
the page reloaded. Config edits had the same gap.

The session poller covers only the session index; the other stores had no live
consumer at all.

## Decision

### Settings change hub

`server/settings-change-hub.ts` is a host-wide, in-process pub/sub for a
`SettingsStoreKind` (`config | mcp | snippets | agents | uploads | ui-state`). The frame
bridge subscribes per `SessionConnection` and forwards every notification as a
payload-free `settings-changed` frame; a closed connection detaches.

### Shared-store poller

`createServerContext` starts a 2 s unref timer (cleared on shutdown) that:

- drains the adopted-remote queue and runs `syncFromDisk()` for the MCP,
  snippet, agent-definition and upload stores; any non-empty diff publishes
  that store's tag;
- stats `config.json` (`mtimeMs:size`); a revision change reloads the live
  config with `loadConfig(stateDir)` and publishes `config`;
- runs `uiStateStore.syncFromDisk()`; a changed view publishes `ui-state`.

The four stores now opt into `tracksRemoteChanges`, so a local flush that
merges the other host's rows queues the diff for the poller instead of losing
the notification. The stores' write locks (step 3) keep the poll read-only and
non-overlapping with a local flush (`writeBusy` short-circuits the sync).

Config is reloaded because the live `config` object is the source for many
screens; the poller deliberately does not write the file.

### Client fan-out

- `src/utils/settings-sync.ts` dispatches a window CustomEvent per store tag.
- `App`'s frame switch calls `notifySettingsChanged(frame.store)` and
  subscribes to `config` to force a `/config` refresh.
- The open panels refetch their own store: PluginCenterPage's MCP servers
  pane, `useComposerSnippets`, `useAgentDefinitions` and `useUploads` (only
  while the uploads dialog is open).
- `useUiState` subscribes to `ui-state`, refetches the canonical snapshot and
  replays any op batch that was not acknowledged yet.
- No global React state is mutated by the notification, so unrelated screens
  do not re-render.

## Alternatives considered

**Each panel polls its endpoint.** It moves the same 2 s cadence into every
open tab and produces N requests per interval; the server already has the
merged store and one broadcast channel.

**Send the changed data in the frame.** The panels already have fetch/parse
paths and normalization; sending MCP/snippet/agent/upload payloads on the wire
would duplicate their contracts and grow the frame. A tag plus a refetch is
smaller and reuses the validated read path.

**Notify every panel and refetch everything.** A single MCP edit would reload
snippets, agents, uploads and config in every open tab; per-store tags keep
the work bounded.

**Refresh app-plugin registries too.** UI state now has its own op/tombstone
merge and only needs a tag plus a snapshot refetch (see the
[UI-state merge](2026-12-11-ui-state-cross-host-merge.md) note); app-plugin
records carry host-scoped runtime state, so they are not published by this hub.

## Consequences

- MCP servers, snippets, agent definitions, uploads, config and UI-state
  groups/orders changed on either host are reflected in an already-open panel
  within ~2 s.
- The frame is payload-free and idempotent; a missed notification only leaves
  a panel stale until its next mount (same as before, not a corruption).
- Config is reloaded on a revision change from either host, including this
  host's own writes. The reload is idempotent; it may cause one extra
  `/config` fetch in the tab that made the edit.
- The poller reads five small JSON files (including `ui-state.json`) and stats
  one config file per host every 2 s; writes remain debounced and locked.
- App-plugin registries and other non-opted stores still require a
  reload/refetch; their cross-host merge remains deferred.
- Older hosts still write the files but do not emit settings frames; a newer
  host still adopts the merge on its next poll (the panel refresh is lost).

## Testing

- `server/settings-change-hub.test.ts`: fan-out, unsubscribe and listener
  isolation.
- `server/frame-bridge.test.ts`: a hub notification produces one
  `settings-changed` frame and detaches on close.
- `server/mcp-config.test.ts`: a server written by a second store is adopted
  by `syncFromDisk`.
- `src/utils/settings-sync.test.ts`: the client bus matches store tags and
  unsubscribes.
- `src/hooks/useComposerSnippets.test.ts`: a snippets notification refetches
  the list.
- `src/hooks/useUiState.test.ts` + `server/ui-state-merge.test.ts`: a
  `ui-state` notification refetches and replays pending ops; the store merge
  keeps the other host's groups/orders and honors deletion tombstones.
- Existing store/session suites, `npm run typecheck`, `npm run build`,
  `npm run lint`, and `npm run verify:agent-notes`.