# Agent Note: Pump exit is a report, not a decision — the manager owns teardown under the op lock

Status: implemented

## Problem

Field report (2026-12-10): switching the active provider profile from the
toolbar switcher terminated a live session instead of restarting it into the
new profile. The persisted meta carried `terminated: true,
terminatedReason: 'query_ended'` stamped at exactly the switch moment — the
signature of the pump's cleanup tail, not of any user-visible action.

The pump teardown (`cleanupPump` in `server/session-pump.ts`) owned three
lifecycle powers: supersession detection (handle identity), the auto-resume
probe, and the terminate tail (stamp `terminated`, settle tasks, end
subscribers, persist). It ran them in the PUMP's async context, unlocked.
`restart()` / `clear()` / `setProfile()` replace the session's handle from a
different context (destroy old, create new, stamp), so the two contexts raced:

- A teardown landing in the window between `respawnInPlace`'s destroy and its
  handle stamp saw its own handle as current, re-entered `respawnInPlace`
  through `autoResume`, destroyed the handle the restart had just created,
  and cascaded until `MAX_AUTO_RESUME` burned out — terminating a healthy
  session with `query_ended`. The handle-identity guard added with the
  [setProfile spawn-boundary restart](../bug-fix/2026-11-27-setprofile-spawn-boundary-restart.md)
  work only covers teardowns that run AFTER the stamp; the pre-stamp window
  stayed open.
- Every guard was a check the teardown had to remember to make. A new teardown
  path or a reordered await re-opens the race silently.

## Decision

The pump reports exactly one fact — "my stream ended" — through
`PumpDeps.onPumpExit(session, pumpHandle)`. `SessionManager.handlePumpExit`
is the sole owner of everything that follows:

- Lock-free fast paths, in order: not-live (unloaded / same-id superseded →
  release parked permits, end subscribers), superseded handle or `clearing`
  (the replacement owns the lifecycle; subscribers stay attached), and
  pre-stamped `terminated` (unload stamped it BEFORE destroying the handle
  and may be awaiting this very pumpTask — closing lock-free keeps delete /
  discard / shutdown off the lock).
- Everything else runs under the session's op lock: re-check the same three
  facts, then auto-resume (clean exit) or the terminate tail
  (`closePumpExit`: settle stranded task records, stamp reason, reset turn
  bookkeeping, deny brokers, end subscribers, persist + broadcast). A restart
  or clear that lands during the teardown now queues behind the lock and sees
  the stamped replacement handle when it re-checks — the pre-stamp window is
  closed by serialization, not by another identity check.

`PumpDeps` lost `isLive`, `autoResume` and `denyPendingPermissions`; the pump
module no longer mutates lifecycle state at all. The clean-exit task settle
(the fifth `session.tasks` mutation site) moved with the terminate decision
into `closePumpExit` and stays pinned by the manager-level sidecar test.

## Alternatives considered

**Generation / epoch marker stamped at respawn start.** Closes the pre-stamp
window with a cheap field bump and keeps the decision in the pump. Rejected:
it is still a guard every teardown path must remember to check — the same
failure mode that produced this bug, one window earlier.

**Create-then-swap (stamp the new handle before destroying the old).** Makes
the old teardown always see a replacement, but puts two live cores over the
same transcript id in the swap window and entangles the native shared-log
registry. Rejected: worse risk profile than serialization for the same win.

**This refactor (ownership + op lock).** Costs one lock acquisition per
genuine pump-exit decision and moves ~60 lines from pump to manager. Chosen
because restart / clear / setProfile / delete already serialize on the same
lock: the teardown becomes just another queued lifecycle op instead of a
parallel authority.

## Consequences

Bought: the restart/teardown race class is closed by construction — any future
lifecycle op that serializes on the op lock is automatically safe against a
concurrent pump exit. The terminate tail has one writer, in one context, under
one lock.

Given up / known edges:

- A pump exit that needs the decision waits for the lock, so a locked op in
  flight (e.g. a slow `restart`) delays the terminate broadcast until it
  finishes. Bounded by the op itself; the pre-stamped unload paths never wait.
- The DEADLOCK RULE gained one clause: the only lock holders that await a
  pumpTask are `unload({terminated: true})` paths, and those always stamp
  `terminated` first — the lock-free branch — so a pump exit that needs the
  lock never queues behind a context awaiting that very pump. Keep it that
  way: any new lock-held `pumpTask` await must stamp `terminated` (or drop the
  await) first.
- Pump-level tests can no longer observe termination; the exit tail is pinned
  at the manager level (`session-manager.test.ts`: query_ended stamps,
  clean-exit sidecar settle, restart supersession cascade).

## Testing

- `server/session-pump.test.ts`: fixture deps carry a no-op `onPumpExit`; the
  clean-exit settle test moved to the manager (already pinned there).
- `server/session-manager.test.ts`: the restart-supersession pair (no cascade
  with autoResume enabled, session stays running) now exercises the locked
  decision path unchanged; query_ended / sidecar-settle tests pin the tail.
- `npm run typecheck`, `npm run test` green after the move.
