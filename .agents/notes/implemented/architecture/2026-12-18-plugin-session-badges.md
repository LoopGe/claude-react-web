# Agent Note: Generic session badge contribution point

Status: implemented

## Problem

The sidebar session card shows host-owned markers (permission mode, team
lead, user pin) but has no way for an App Plugin to mark a session it is
associated with. The motivating consumer is `feishu.bridge`: a session bound
to a Feishu chat should carry a small glyph like the user's pin, yet the
binding lives only in the plugin's workspace storage and the host session
model has no idea of it.

Adding a Feishu-specific field to `SessionInfo`, or teaching the sidebar about
one plugin, would leak plugin concerns into the session core. Plugins already
declare and render contributions (`commands`, `panels`, `headerChips`,
`widgets`) through the manifest; a badge should follow the same model.

## Decision

Plugin API **2.7** adds a generic session-badge contribution point:

- **Declaration**: `contributes.sessionBadges: [{ id, title, icon?, order? }]`.
  `id` is a local slug qualified to `<pluginId>.<id>` (same as headerChips /
  panels); `title` is a required LocalizedText used as aria-label + tooltip;
  `icon` is an optional relative asset path served by the existing plugin
  asset route (`/api/app-plugins/:id/assets/*`); `order` sorts multiple
  badges on one row (default 1000). The point is server-only (no
  `runtime.client` required). Validated in `manifest-validator.ts`, added to
  the manifest schema, resolved contributions and the Plugin Center
  components list.
- **Runtime state**: `ctx.sessionBadges.set(badgeId, sessionId)` /
  `clear(badgeId, sessionId?)`, accepted with local or qualified id. Undeclared
  ids and empty session ids throw (programming errors); calls after activation
  teardown are ignored with a warning (the closed gate, like widgets.update).
  The pool clears a plugin's badges in `disposeTools`, so disable, reload,
  uninstall and activation rollback all withdraw them.
- **Registry & transport**: `SessionBadgeRegistry`
  (`server/app-plugins/session-badges.ts`) owns plugin → badge → session sets,
  emits snapshot/changed events, and is exposed on `AppPluginBroadcaster` as an
  optional `subscribeSessionBadges` (implemented by `AppPluginManager`; the
  event-bus-only double does not own badge state). `frame-bridge` subscribes in
  `start()` and sends two new WS frames from `shared/ws-protocol.ts`:
  `session-badges-snapshot` (WS connect / full replace) and
  `session-badge-changed` (`{ badge: SessionBadgeRef, present }`).
  `SessionBadgeRef` is `{ pluginId, badgeId, sessionId }`; presentation stays
  in the plugin's resolved contributions.
- **Client**: `src/app-plugins/session-badges.tsx` keeps a per-session
  external store (`useSyncExternalStore`) fed by the two frames and mounted via
  `SessionBadgesProvider` next to the connector-accounts provider.
  `useSessionBadges(sessionId)` resolves definitions from the plugin registry,
  hides ids whose plugin/contribution is unknown, sorts by order/id, and feeds
  `SessionCard`'s title glyph cluster (team marker, then plugin badges, then
  the user pin). An icon renders as a 12px asset `<img>`; a missing or failed
  icon falls back to a small dot. No visible text label.
- **State is ephemeral**: badges are UI view state, not persisted and not part
  of `SessionInfo`. A plugin re-marks its sessions on activation; an
  `onStartup` plugin does this at boot.
- **Feishu bridge**: declares the `feishu` badge (`Bound to Feishu`, `icon.svg`)
  and marks its configured default session on activate plus every session a
  routed chat resolves to. Per-chat mappings persisted in storage but not yet
  routed are not enumerated (storage has no list API) — the user-configurable
  binding is the default session, which is marked immediately.

## Alternatives considered

**Pull resolver (`resolve(sessionIds)` callback) instead of push state.** The
host would have to query plugins asynchronously on every session-list
snapshot and cache/invalidate results; push state matches the existing
widgets and connector-accounts patterns and keeps the session hot path
plugin-free.

**Add the flag to `SessionInfo` (like `pinned`).** `SessionInfo` is persisted
session data with its own WS update protocol; plugin UI state is ephemeral and
must vanish when a plugin is disabled. Mixing them would need cleanup on every
plugin lifecycle edge and would persist stale badges across restarts.

**Reuse `SessionInfo.pinned`.** Pin is the user's ordering/grouping decision;
reusing it would reorder the sidebar and conflate two meanings.

**Let each plugin ship a client bundle to inject the marker.** The host has no
sidebar DOM slot, and duplicated DOM hacks would break list memoization and
styling. The server-only contribution keeps badges declarative and consistent.

**`when` expression on the badge declaration.** Badge presence is fully
determined by runtime state; a static predicate would add a second source of
truth.

## Consequences

- Plugin API 2.7 is additive; manifests declaring `^2.0.0`–`^2.6.0` still load
  on a 2.7 host. Plugins declaring `sessionBadges` should require `^2.7.0`.
- Badge state is per-host runtime: web and desktop each re-derive it from
  their own plugin activation; nothing is synchronized through `desired.json`.
- One membership change re-renders only the affected session card (external
  per-session store); the badge definitions lookup is memoized on the plugin
  registry list.
- The host never validates that a marked session exists; stale ids cost map
  memory until the plugin clears/tears down and render nowhere.
