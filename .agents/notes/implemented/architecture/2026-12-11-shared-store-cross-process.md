# Agent Note: Cross-process merge for the shared JSON stores

Status: implemented

## Problem

Sharing one state root between web and desktop made every durable file
reachable from both hosts. The session log and `sessions.json` were made safe
first (the write lease and the session-index merge), but the remaining stores
still wrote full in-memory snapshots:

- MCP config, composer snippets, agent definitions and the upload registry are
  keyed JSON stores. Two hosts each load the file at boot; a later write from
  one host replaces the other host's newly added entry.
- `config.json` writers already do a per-process queued read-modify-write, but
  two processes can read the same snapshot and the last writer silently loses
  the other's fields.
- UI state is a single document and app-plugin records mixed shared intent
  with host-scoped runtime state and installed directories; neither had a safe
  generic merge.

The result was a shared directory that still lost settings on concurrent
edits — the same class of bug the session work removed.

## Decision

### Generic store merge (opt-in)

`server/file-lease.ts` holds the generic gate/kernel/PID lease extracted from
the session implementation. `JsonFileStore` gains an opt-in
`sharedAcrossProcesses` getter; when enabled:

- each flush takes a `<file>.lock` gate through
  `acquireFileWriteLease` (the same kernel/POSIX/Windows mechanics as the
  session lease) and waits a short budget for the holder;
- `prepareSnapshot` reads the current file under the lock and merges it with
  the in-memory map:
  - remote-only entries are adopted;
  - local upserts win, local removes win;
  - an entry present in the last loaded/written base but gone from disk is a
    remote deletion and is not resurrected;
  - an entry both sides have and neither touched keeps the on-disk copy by
    default (`mergeEntry`); `SessionStore` overrides this with the later
    `lastActivityAt`/`lastTurnAt` row;
  - a local `reorder` wins for the ids it still has; remote-only entries
    append in their on-disk order;
- `afterWrite` commits the merge base and clears only the local flags whose
  objects were actually written, so a mutation during the write survives to
  the next flush;
- `onEntriesMerged` lets stores with derived indexes rebuild them
  (`UploadStore`'s digest index).

Enabled stores: `SessionStore`, `McpConfigStore`, `SnippetStore`,
`AgentDefinitionStore`, `UploadStore`, and the bundled Claude plugin's
`MpStore` (`marketplaces.json`; it also merges the `enabledPlugins` side map
and locks its clone operations separately). The default remains the old
single-writer path for any store not opted in.

### Config lock

`updateConfigFile` and `queueConfigWrite` run their read-modify-write under a
`config.json.lock` gate (`withConfigLock`). The per-process queue still
serializes local callers; the gate serializes the two hosts. A normal
critical section is milliseconds; after a 2 s retry budget the writer fails
with HTTP 409 rather than silently overwriting the other host.

### Deliberately deferred

- `UiStateStore` is one document (groups, sidebar order, collapsed groups),
  not a keyed collection. A union would resurrect deleted groups without a
  tombstone; a last-writer lock would not prevent lost edits. It keeps its
  current single-writer behavior until a group-level merge contract exists.
- `AppPluginStore` / `AppPluginMarketplaceStore` records mixed shared intent
  with host-scoped runtime/activation state and installed directories. Phase
  1+2 now splits the registry into a shared desired document, shared immutable
  artifacts and per-host pointers (see the
  [desired-state note](2026-12-11-app-plugin-desired-state.md)); the
  marketplace store, config/secrets/storage leases and the remaining
  marketplace pinning stay deferred.
- Remote-only entries merged by a store appear in the server's in-memory map
  on the next flush. Session rows are then broadcast to live clients by the
  [cross-host session index sync](2026-12-11-cross-host-session-index-sync.md);
  MCP/snippets/agents/uploads/config panels now refresh through the
  [settings-change hub](2026-12-11-cross-host-settings-refresh.md); UI state
  merges through its own [op/tombstone document](2026-12-11-ui-state-cross-host-merge.md)
  and refetches through the same channel. App-plugin panels still need a reload.

## Alternatives considered

**Lock-only for the remaining stores.** A lock prevents interleaved writes
but each host still writes its boot-time snapshot; a session created on one
host would still be erased by the other's next flush. The merge is the part
that preserves the other host's entries.

**One bespoke merge per store.** The stores share the same Map/JSON/atomic
write base; duplicating the base/merge bookkeeping four times invites drift.
The base hook keeps one implementation; only the conflict rule is overridable.

**Merge UI state and app plugins too.** UI state now has its own op/tombstone
merge (a single ordered document does not fit the keyed base). Plugin runtime
state is host-scoped; forcing a generic merge there would trade a visible lost
update for a manager state mismatch.

**Lock config instead of merging fields.** `config.json` writers already
merge individual fields into the parsed document; the missing piece was
cross-process exclusion around that read-modify-write, not a field-level diff
format. A 409 on a wedged holder is explicit and retryable.

## Consequences

- MCP servers, snippets, agent definitions, uploads, sessions and config can
  now be edited from either host without one host's next flush erasing the
  other's additions. Local deletions are not resurrected by a stale peer.
- Each opted-in store flush now does one extra file read and one lease
  acquire/release. The files are small and writes are debounced; the cost is
  negligible next to the previous data-loss mode.
- A config write that cannot acquire the lock within ~2 s returns 409. The
  client can retry; the alternative was silently losing the other edit.
- App-plugin registries remain last-writer across hosts. UI state now merges
  through its own op/tombstone document; editing plugin state from two hosts
  at the same instant is still a known limitation.
- The merge adopts remote entries into the server map, not into an already
  connected client. Open MCP/snippet/agent/upload/config panels and UI-state
  groups/orders now refetch through `settings-changed`; app-plugin management
  now reconciles from the shared desired document and broadcasts local state.
  Per-host marketplace/config consistency and the remaining app-plugin
  phases stay deferred. The resume picker is unaffected because it reads the
  shared log tree.
- Older builds do not take these locks or merge; both hosts must run this
  version for the guarantee.

## Testing

- `server/json-file-store.test.ts`: a shared test store unions two writers,
  does not resurrect a remote removal, and keeps a local reorder.
- `server/persistence.test.ts`: the session index union, remote-deletion and
  newer-activity cases on the generic merge.
- `server/mcp-config.test.ts`, `snippet-store.test.ts`,
  `agent-definition-store.test.ts`, `upload-store.test.ts`: the opted-in
  stores' load/upsert/remove/flush contracts.
- `server/config.test.ts` plus the config route tests: the locked
  read-modify-write path and its queue.
- `server/providers/native/session-log/*` and `e2e-persistence.test.ts`: the
  extracted file lease and session behavior are unchanged.
- `npm run typecheck`, `npm run build`, `npm run lint`, and
  `npm run verify:agent-notes`.