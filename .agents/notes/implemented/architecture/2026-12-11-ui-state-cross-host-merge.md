# Agent Note: Cross-host UI-state merge

Status: implemented

## Problem

Once the web and desktop hosts share one state root, `ui-state.json` is
written by both. `UiStateStore` was a single-document, last-writer store: each
host PUTs its whole `{groups, sidebarOrder, collapsedGroups}` snapshot and
`update()` replaced the file. A desktop host writing from its boot-time
snapshot erased groups or ordering the web host had just created.

The keyed shared-store merge does not apply. `groups`, `sessionIds` and
`sidebarOrder` are ordered lists where a deletion is simply "absent". A server
merging two snapshots cannot tell "the user deleted this" from "this client
never saw it", so a naive union resurrects deleted groups and members.

## Decision

### Explicit ops, not snapshots

`PUT /api/ui-state` now carries `{ ops: UiStateOp[] }` from
`shared/ui-state.ts`: `group.add/delete/rename/active/reorder`,
`member.add/remove/reorder`, `sidebar.order`, `collapsed.set`. The client
diffs each `setGroups` / `setSidebarOrder` / `setCollapsedGroups` updater and
sends only the intent. An op queued while a PUT is in flight is replayed on
the canonical response; a `settings-changed` event for `ui-state` refetches
the snapshot and replays any unacknowledged batch.

The app layer is unchanged: `App.tsx` still calls the same three setters.

### v2 document with revisions and tombstones

The durable document keeps the v1 top-level shape (an array `groups`,
`sidebarOrder`, boolean `collapsedGroups`) so an older reader does not see an
empty layout, and adds:

- `revision`; per-group `updatedAt` / `nameUpdatedAt` / `membersUpdatedAt` /
  `activeUpdatedAt` / `createdAt`;
- `groupTombstones[id] = deletedAt` and
  `memberTombstones[groupId][sessionId] = removedAt`;
- `orderUpdatedAt`, `sidebarOrderUpdatedAt`, `collapsedMeta`;
- `clearedAt`, the reset horizon.

A v1 file is migrated in memory and rewritten as v2 on the first local flush.

### Locked read-merge-write

`flush()` takes `<stateDir>/ui-state.json.lock` through
`acquireFileWriteLease` (the same gate the keyed stores use), reads the other
host's document, and merges:

- local pending fields (name / members / active) win and are stamped with
  `nextRevision = max(local, remote) + 1`; untouched fields come from remote;
- a pending group delete writes a group tombstone; a pending create/Undo
  overrides a tombstone; a stale pending update does **not** resurrect a
  group whose remote tombstone is newer;
- pending member adds/removes apply to the remote member list, removals write
  member tombstones, explicit adds clear them; a member tombstone removes the
  member only while its `removedAt` is not older than the group's
  `membersUpdatedAt`;
- group order is last-writer-wins for the whole register; groups the winning
  writer has not seen append in their local order;
- `sidebarOrder` is a whole-register LWW; `collapsedGroups` is per-key LWW;
- group deletion also drops the group's member tombstones and collapsed key;
- `clearAll` writes `clearedAt` and clears groups/orders; every older group
  is dead, while an explicit group created after the clear survives;
- tombstones are capped (512 group / 512 per group's members) and pruned
  oldest-first.

`syncFromDisk()` adopts the shared file read-only when no local change is
pending and returns whether the API view changed. The bootstrap settings
poller publishes `settings-changed {store:'ui-state'}` on that change; a
flush merge that changes the view (e.g. a remote tombstone discards a stale
local edit) invokes the same hub through the store's `onChange`.

## Alternatives considered

**A full-snapshot PUT with a client-supplied base (3-way merge).** It needs
the client to rebase its optimistic state onto every response; explicit ops
make the pending intent replayable without a client-side merge, and they give
the server the deletion signal the snapshot never carried.

**Extend `JsonFileStore.sharedAcrossProcesses`.** That base is keyed
`Map<string, T>` with an entry-level merge. UI state is one ordered document
with nested lists and order registers; forcing it into the keyed base would
either lose ordering or grow the base with document-specific branches.

**Per-member CRDT entries.** Member-level implicit tombstones plus whole-field
LWW are enough for this app. Typed ops already carry explicit additions and
deletions; per-member vector clocks would add bookkeeping without a user
visible guarantee beyond "last writer for the same field".

## Consequences

- Groups created/reordered/renamed on one host survive the other host's next
  flush; deletions and member removals are not resurrected by a stale peer.
- Different fields of the same group merge (rename vs. membership edit);
  different groups always merge. The same field and whole order registers are
  last-writer-wins, deliberately.
- A stale client can no longer overwrite the document with a snapshot: an op
  against a deleted group is dropped, while an explicit group add (Undo)
  restores it.
- Open clients refetch within ~2 s through the settings channel. Clients do
  not mutate global React state on the notification; only the hook's layout
  state updates.
- A pre-upgrade browser tab sending a full snapshot receives 400 and must
  reload. An older host that writes a v1 file drops the new metadata (and
  tombstones) on its next write; both hosts must run this version for the
  guarantee, as with the earlier shared-store steps.
- The file grows with bounded tombstones, not with every edit.

## Testing

- `server/ui-state-store.test.ts`: op application, exclusivity, active
  cleanup, v1 migration/order preservation, clearAll.
- `server/ui-state-merge.test.ts`: adoption, field-level concurrent edits,
  deletion tombstones, Undo, member removal/re-add, order LWW, unknown-group
  append, clearAll horizon, onChange.
- `server/routes/ui-state-routes.test.ts`: op validation, 400 on a legacy
  full snapshot, one-shot import.
- `shared/ui-state.test.ts`: coercion, apply, group/collapsed diffing.
- `src/hooks/useUiState.test.ts`: debounced op batch, in-flight replay,
  `ui-state` refetch, legacy import.
- `npm run typecheck`, `npm run build:client/server/desktop`, changed-file
  eslint, `npm run verify:agent-notes`.