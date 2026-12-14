# Agent Note: Desktop shares the web state root

Status: implemented

## Problem

The desktop host kept its own state under Electron `userData/state`, while
the web host used `~/.claude-react-web`. The two hosts therefore had two
different session indexes, two `native-sessions` trees, two configs, two MCP
stores and two memory stores. The `/resume` picker scans
`<stateDir>/native-sessions`, so the same project showed a different session
list in the web UI and the desktop UI; the desktop onboarding's "import from
the web version" screen copied credentials/MCP/marketplaces but deliberately
never copied sessions, so the gap persisted.

The cross-process session write lease (the preceding decision) makes a shared
session tree safe. This change uses that safety: both hosts now read and write
one state root.

## Decision

### One root

The desktop host resolves its state dir with
`defaultStateDir()` (`server/persistence.ts`, `~/.claude-react-web`) instead
of `app.getPath('userData')/state`. Electron's `userData` remains the home of
shell-only state (`update-skipped.json`, locale caches, install/update
artifacts). The desktop's default session workspace is derived from the shared
session index, so it follows the last workspace used by either host.

### Boot migration

`desktop/state.ts` runs once before `createServerContext`:

- No shared root and legacy data present → move the legacy directory into the
  shared root (rename; cross-volume copy + delete).
- Shared root already exists → merge:
  - session metadata is unioned through `SessionStore` (see below), preferring
    the row with the later activity time;
  - legacy session log directories are copied only when the shared root lacks
    that id, so an in-progress web session is never overwritten;
  - `claude-web-attachments`, `claude-web-uploads`, `native-memory` and
    `backgrounds` merge recursively with existing destination files winning
    (the attachment store is content-addressed);
  - other top-level artifacts (`config.json`, `mcp-config.json`,
    marketplaces, app-plugin files, UI state, …) are copied only when the
    shared root does not already have that name; an existing shared artifact
    wins.
- After a successful merge the legacy directory is renamed to
  `state.migrated-<stamp>` as a backup. When the rename is impossible
  (cross-volume, AV/EBUSY), the data stays in place and a
  `.migrated-to-shared` marker suppresses a repeat.
- A failure never deletes or retires the legacy root. The desktop falls back
  to the legacy root for that boot and retries the idempotent merge next boot.

### Shared `sessions.json`

Both hosts now write the same index. `SessionStore` opts into the
`JsonFileStore` merge hooks:

- `withWriteLock` takes a cross-process `sessions.json.lock` through the
  generic file-lease gate (the same kernel/PID mechanism as the session
  lease) and waits/retries briefly;
- `prepareSnapshot` reads the current disk file inside the lock and merges it
  with the in-memory index: local upserts/removes win; a row this store knew
  (`base`) but the remote file no longer has is treated as a remote deletion
  and not resurrected; an untouched row present in both keeps the later
  `lastActivityAt`/`lastTurnAt` copy; remote-only rows are adopted;
- `afterWrite` commits the merge base and clears only the local flags whose
  objects were actually written, so a mutation that lands during the write is
  preserved for the next flush.

Reads, resume discovery and history pages still do not take the store lock;
the picker reads the shared log tree directly.

### Onboarding self-import

`GET/POST /api/config/web-import` compares the source dir with the desktop's
config dir. When they are the same (the normal desktop boot), the probe
returns `exists:false` and POST is a no-op, so `SetupPage` skips the obsolete
"import from the web version" screen. The route remains for an explicitly
injected source and for a manually chosen legacy directory.

## Alternatives considered

**Keep separate roots and add session import to the onboarding.** It would
copy a snapshot once, but every later session created on one host would still
miss the other, and the same project would keep two divergent resume lists.
The lock work exists precisely to make a shared root safe.

**Share only `native-sessions` and keep per-host indexes/config.** The resume
lists would converge, but the two hosts would then disagree about config,
MCP servers, plugins, memory and uploads — a more confusing split-brain than
today. A single root is the honest model once writes are serialized.

**Hard-switch to the shared root without migrating.** The desktop's existing
sessions/logs/config would disappear from the UI. Unacceptable.

**Overwrite the shared root with the desktop state (or vice versa).** Either
direction silently discards the other host's history. The merge keeps both
and a backup.

**Move the legacy dir and never merge.** A hard move cannot preserve the
web history that already exists in the shared root; it also makes a
cross-volume move a blocking full copy with no recovery path.

**Merge every store generically.** The other stores have different identity
and conflict semantics (credentials, plugin activation, MCP validation,
UI ordering). The session index is the only one with a clear per-id activity
field and a disposable-cache posture; the rest keep shared-wins on migration
and last-writer-wins between live editors, documented below.

**A single host process serving both UIs (the DSH model).** It is the
strongest long-term answer to two-process state, but it replaces the
desktop's in-process host, protocol and lifecycle — a separate architectural
project. The lease + shared root is the smaller step that fixes the reported
resume mismatch.

## Consequences

- The two hosts now see the same resume list, session logs, config, MCP
  servers, installed plugins, memory and attachment store.
- `sessions.json` is merged under a lock; other shared stores are not.
  Concurrent edits to config/MCP/plugins/UI state still follow their existing
  last-writer-wins behavior. Single-host editing is unaffected.
- Migration prefers the shared root when both sides have a top-level artifact.
  A desktop-only config/MCP/plugin install that conflicts by filename is kept
  in the `.migrated-*` backup, not merged; the user can re-apply it.
- Remote-created sessions are now pushed to the other host's live sidebar by
  the cross-host session index poller (see the [session index sync
  note](2026-12-11-cross-host-session-index-sync.md)); the resume picker also
  sees them immediately because it scans the shared log tree. The poller was
  added after this note's initial shared-root step.
- The boot migration blocks startup. A same-volume move is a rename; a merge
  copies only missing session logs/attachments (the shared root usually
  already holds the large tree). A cross-volume move of a large legacy root
  can be slow.
- Worktree-isolated legacy sessions keep their recorded `worktree.path`; the
  git worktree directories under the old state root are not copied or
  rewritten. Resuming such a session recreates/de-isolates its worktree via
  the normal resume path.
- Older desktop builds still use `userData/state`. Running one after the
  migration creates a fresh legacy root; a later build merges it again. The
  migration is idempotent and never deletes the source.
- The `web-import` screen is effectively retired for normal desktop boots;
  the route's self-import guard returns `exists:false` instead of showing a
  no-op screen.

## Testing

- `desktop/state.test.ts`: move, shared-only, full merge (sessions/logs/
  attachments/memory/config precedence), marker idempotence, empty roots.
- `server/persistence.test.ts`: two-store union, remote-deletion
  non-resurrection, newer-copy precedence, plus the existing load/flush tests.
- `server/routes/web-import.test.ts`: same-dir probe/POST no-op and distinct
  legacy-source enumeration without token leakage.
- `npm run typecheck`, the targeted suites above, `npm run build`,
  `npm run lint`, and `npm run verify:agent-notes`.