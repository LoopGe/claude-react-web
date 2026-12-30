# Agent Note: Claude marketplace cross-process lock

Status: implemented

## Problem

Once web and desktop share one state root, the bundled `claude-plugins` App
Plugin runs in both hosts and both instances own the same files:

- `<stateDir>/marketplaces.json` (marketplace entries + the `enabledPlugins`
  side map);
- `<stateDir>/marketplace-cache/<id>/` working clones;
- `<stateDir>/external-cache/<hash>/` clones for `git-subdir` plugins.

`MpStore` extended `JsonFileStore` without opting into
`sharedAcrossProcesses`, so each host flushed a full document snapshot and the
last writer erased the other host's marketplace or enable/disable edits. The
clone caches had no cross-process serialization either: two hosts could clone
or `git pull` the same directory concurrently.

A second hazard was `MpStore.parseItems`: it populated the side `enabled` map
as a parse side effect. The base cross-process merge re-parses the remote file
on every flush, so enabling the merge without moving that side effect would
have overwritten local enable/disable intents with the remote map.

## Decision

### Store merge

- `MpStore` now returns `true` from `sharedAcrossProcesses`. Flushes take
  `marketplaces.json.lock` and merge marketplace entries with the base
  store's read-merge-write rules.
- `parseItems` no longer touches `enabledPlugins`; `load()` reads it
  explicitly. This keeps the base merge's `readRemoteEntries()` side-effect
  free.
- Enable/disable intents are tracked per key (`enabledLocal`). On flush,
  `prepareSnapshot` starts from the other host's enabled map and applies local
  intents on top (local enable/disable wins per key). A local `clearAll`
  suppresses the remote map. `afterWrite` clears only the intents that were
  actually written, so a toggle during the write survives to the next flush.
- `syncEnabledFromDisk()` adopts remote flags read-only for the service poll;
  local pending intents win and a busy writer skips adoption.

### Clone-operation lock

`withMarketplaceOpsLock` (`plugins/claude-plugins/src/locks.ts`) combines an
in-process promise queue with a `<stateDir>/marketplace-locks/ops.lock` file
lease (the same gate/kernel/PID mechanism as the session and config stores;
120 s budget). It wraps every filesystem mutation:

- add (after `syncFromDisk`, so slug/id generation sees the other host's
  entries), refresh, remove;
- plugin enable/disable (including the git-subdir pre-clone and the
  disable-time external-clone GC);
- `ensureExternalClone` (the public wrapper; refresh/enable call the unlocked
  internal version while already holding the lock);
- `clearAll` from the plugin's reset command.

The lock file lives outside `marketplace-cache/` so `clearAll` deleting the
cache directory cannot delete a held lock.

### Live adoption

The plugin service polls `syncFromDisk` + `syncEnabledFromDisk` every 2 s.
Adopted marketplace entries re-register their contribution source; adopted
enable/disable changes run `syncSources()`. The timer is unref'd and stopped
in `deactivate`.

## Alternatives considered

**Only flip `sharedAcrossProcesses`.** It locks `marketplaces.json` but leaves
the `enabledPlugins` side map unmerged and the clone caches unlocked.
Rejected.

**Merge the whole document generically.** The base merge is entry-keyed; the
enabled side map and the clone directories have different identity and
conflict rules. Rejected in favour of the explicit side-map merge + ops lock.

**Per-marketplace or per-clone lock files.** More concurrency for clones of
different marketplaces, but a per-id lock lifecycle (creation, cleanup, stale
files) for a low-frequency user action. A single ops lock is simpler and the
operation is user-triggered. Rejected as unnecessary complexity.

**Leave Git operations unlocked and accept last-writer clones.** Concurrent
`git pull`/`clone` on one directory can corrupt the working tree or fail with
EBUSY on Windows; the JSON merge alone would not fix it. Rejected.

**Run the plugin service on one host only.** The other host would lose
skills/commands/tools. The compatibility layer is expected on both. Rejected.

## Consequences

- Concurrent edits to different marketplaces, and an enable on one host plus
  a disable on the other, both survive. Same-key concurrent edits remain
  last-writer.
- The other host's additions, removals, refreshes and toggles appear in this
  host within ~2 s without a reload.
- Marketplace filesystem operations are serialized across hosts. A long
  clone/pull blocks another host's marketplace mutation for up to the 120 s
  budget; a timeout surfaces as an error rather than a torn checkout.
- Reading a clone while the other host pulls is still best-effort, exactly as
  it was within one host before this change.
- The plugin is distributed as a bundle that inlines `server/json-file-store`
  and `server/file-lease`; `dist/service.mjs` must be rebuilt
  (`npm run build:plugins` / `node scripts/plugin-build.mjs plugins/claude-plugins`)
  when this code changes.

## Testing

- `store.test.ts`: two store instances merge entries and enabled flags; a
  local disable wins while a remote enable survives; `syncFromDisk` +
  `syncEnabledFromDisk` adopt without writing; `clearAll` does not resurrect
  remote enabled flags.
- `locks.test.ts`: concurrent operations serialize in one process.
- `ops.test.ts`: two store instances adding marketplaces concurrently both
  persist.
- Two-process probe: a second `withMarketplaceOpsLock` acquired only after the
  first process released (~1.44 s wait for a 1.5 s hold).