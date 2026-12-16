# Agent Note: Dormant sessions sink in the sidebar and sessions can be pinned

Status: implemented

## Problem

The sidebar mixed sleeping (`dormant`) sessions with live ones because the
list only followed `sidebarOrder` and the server's `lastActivityAt` order.
A long list pushed active work out of view as sessions accumulated. Users also
had no way to keep an important session visible at the top regardless of
activity or sleep state.

## Decision

### View-derived ranking (not persisted into order arrays)

`src/utils/session-sort.ts` defines three stable bands:

1. pinned (`SessionInfo.pinned === true`)
2. live / non-dormant (including terminated; only `phase === 'dormant'` sinks)
3. dormant (`phase === 'dormant'`)

`sortSessionsForSidebar` is a stable bucket sort. `App` applies it to the
`orderedSessions` memo (after merging `sidebarOrder` with the server order) and
to each group's `sessionIds` projection in `sidebarSections`. The persisted
`sidebarOrder` and `group.sessionIds` arrays are never rewritten by dormant or
pin state, so a sleeping session returns to its original slot on resume and an
unpinned session falls back into its band.

Each section is ranked independently: a pinned session tops its own group or
the Ungrouped section, and pinning never changes group membership or crosses
groups. Reorder/move gestures are band-local: `sidebarMoveTarget` returns null
at a band edge, and `handleReorderSidebar` / `handleReorderInGroup` reject
cross-band targets. Pin/unpin is the only explicit way to change bands, so a
drag cannot leave a hidden order edit that only surfaces after wake.

### Pin lives on `SessionMeta.pinned`

`SessionInfo.pinned` is part of the session metadata (`SessionMeta.pinned`
persisted, live and dormant projections share `projectSharedSessionFields`).
`SessionManager.setPinned(id, pinned)` works for both live and dormant
sessions (dormant uses a field-scoped `store.patch` + `infoFromMeta` update),
does not touch `lastActivityAt`, and does not call the provider. `PATCH
/sessions/:id` accepts `pinned`; `POST /sessions` accepts a create-time
`pinned` boolean (validated in `narrowCreateBody`) for the restart flow.

Inheritance follows the existing config-vs-conversation split: `/clear` and
restart (a replacement session in the same sidebar slot) carry the pin; fork
and "New like this" start unpinned.

### Client UI

- Right-click menu (`SessionContextMenu`, in both the sidebar and the header
  nav strip) gains Pin / Unpin for all session states.
- Pinned rows show a compact pin glyph in `SessionCard`; `SessionNavStrip`
  tabs show the same glyph so both surfaces read identically.
- Toggling is optimistic in `App.togglePin` and reverts with an error toast on
  failure; the server's `session-update` broadcast keeps host tabs in sync.

## Alternatives considered

**Store the pin in the `ui-state.json` layout document.** Rejected: pins
would need a new op, coercion, cross-host merge register and timestamp
bookkeeping in the existing revisioned document, while `SessionMeta` already
syncs immediately through `session-update` frames and gets deletion cleanup for
free. A pin is a session attribute, like title and `slept`.

**Let drag-and-drop reorder across bands and persist it.** Rejected: the
derived band sort would immediately undo the visual move, and persisting it in
the raw arrays would make a sleeping session jump on wake. Band-local reorder
plus explicit pin/unpin keeps the model predictable.

**Sort by pin recency (pin timestamp).** Rejected: one extra persisted field
and no user-visible benefit over the existing relative order (users can drag
within the pinned band to reorder).

**Treat terminated sessions as dormant too.** Rejected for scope: the request
targets sleeping sessions; terminated rows keep their current position and the
middle band preserves them alongside live sessions.

## Consequences

- A sleeping session moves to the back of its section without losing its
  place; waking it restores the position derived from the underlying order.
- Pinned sessions stay at the top of their section even when dormant or
  terminated.
- Cross-band drags release without changing the list; the context menu's
  Move up/down disables at a band edge.
- `pinned` reaches every client through the existing snapshot/update frames;
  no new WS frame, HTTP route, or ui-state op was added.
