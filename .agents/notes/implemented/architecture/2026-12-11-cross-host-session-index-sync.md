# Agent Note: Cross-host session index sync

Status: implemented

## Problem

After the web and desktop hosts started sharing one state root, the session
index could be merged on a local flush — but a session created, renamed or
deleted by the other host was invisible to a connected client until that
client reloaded (or, for dormant rows, until this host happened to flush).
The resume picker already scanned the shared log tree, so the two lists could
diverge in the live sidebar even though the disk was correct.

The merge itself was also only applied on a local write. A host that made no
changes never re-read `sessions.json`, so it never adopted the other host's
rows or detected a remote deletion.

## Decision

### Read-only store sync

`JsonFileStore.syncFromDisk()` (shared stores only) reads the current file and
adopts the remote state without writing or marking the store dirty:

- a local unflushed mutation (`writeBusy`, derived from `dirty` plus active
  flushes) makes the sync return empty — the next poll retries;
- local pending upserts/removes win;
- remote-only rows are adopted as created;
- a row present in the local base but gone from disk is a remote deletion and
  is removed locally;
- a row both sides have is resolved by `mergeEntry` (the session store keeps
  the later `lastActivityAt`/`lastTurnAt`); the raw before/after pair is
  returned when the serialized value changed.

The base snapshot is advanced to the remote state for non-pending rows, so a
later local flush does not treat an adopted row as foreign or resurrect a
remote deletion.

A local flush can also merge the other host's rows before the next poll. To
avoid losing that broadcast, the session store queues the diff it adopted
(`adoptedRemote`) during `prepareSnapshot`; the manager drains that queue on
the next tick, then performs the read-only sync. Local upserts/removes are
excluded from the queue (the manager already broadcast them).

### Broadcast

`SessionManager.syncSessionIndexFromDisk()` calls the store sync and turns the
diff into global frames:

- `created` for adopted rows (skipped for a live session, a deferred
  publication, or a delete tombstone);
- `update` only when the projected `SessionInfo` actually changed (the store's
  raw comparison can be broader than the wire projection);
- `removed` for remote deletions (a live session stays visible; its owner is
  authoritative).

The manager never writes the index in this path. The client already consumes
the same global `created` / `update` / `removed` frames used by local
operations.

### Poller

`createServerContext` starts a 2 s unref interval that calls the manager's
sync; `shutdown` clears it. Both the web and desktop hosts run it. There is no
filesystem watcher: a small JSON file read every two seconds is cheap,
platform-stable, and naturally self-write-safe (the store comparison is
empty after a local flush).

## Alternatives considered

**`fs.watch` on `sessions.json`.** Lower latency, but rename/atomic-write event
shapes differ per platform and filesystem, and every local flush would need
self-write suppression. A 2 s poll is bounded and easy to reason about; the
latency is acceptable for a sidebar.

**Client-side polling of `GET /api/sessions`.** Pushes per-client network
traffic and state reconciliation into every tab; the server already has the
merged store and the global broadcast channel.

**A cross-process event bus / daemon.** The strongest live model, but adds a
new process and transport. The shared file plus a bounded poll is the smallest
step that removes the stale-sidebar behavior.

**Broadcast the store diff without comparing SessionInfo.** The store's raw
metadata can differ in fields the client never sees (and local/remote
serialization can be noisy), causing update storms. Comparing the projected
`SessionInfo` keeps the wire quiet.

**Apply remote removals even when this host has a live session.** The two
hosts would fight over the sidebar row while the live session remains
authoritative and may re-persist its meta. Live sessions are skipped; a later
unload/delete settles the row.

## Consequences

- A session created, renamed or deleted on the other host appears in the live
  sidebar within ~2 s without a reload.
- The poll is read-only and does not contend on the store write lock; a local
  flush in progress or pending changes simply skip that tick.
- Live sessions, deferred publications and delete tombstones are never
  overridden by a remote row.
- Only the session index is broadcast on this channel. The shared settings
  stores use the [cross-host settings refresh](2026-12-11-cross-host-settings-refresh.md)
  hub; UI state and app-plugin registries remain last-writer.
- Up to 2 s latency, one small file read per host per tick, and no sync while
  this host has unflushed session changes (it catches up on the next tick).
- Version skew: an older host does not poll; the new host still adopts its
  writes, but the old host's clients stay stale.

## Testing

- `server/persistence.test.ts`: read-only sync creates/updates/removes;
  a second sync is empty; a local pending upsert survives a remote removal.
- `server/session-index-sync.test.ts`: a real `SessionManager` subscriber
  receives `created`, `update` and `removed` for a second store's writes, and
  a row adopted by a local flush is still broadcast on the next sync.
- Existing session-manager/e2e suites pin that local create/update/delete
  frames and store behavior are unchanged.
- `npm run typecheck`, `npm run build`, `npm run lint`, and
  `npm run verify:agent-notes`.