# Agent Note: Cross-host reconcile race — one owner for the shared transcript sidecar

Status: implemented

## Problem

Session `2cce466a`, 2026-12-29: resume failed permanently with `无法恢复会话: transcript-degraded`
(HTTP 423). The sidecar `transcripts/2cce466a….ndjson` carried two v1 base rows with
`seq: 371` — one a read-time synthetic repair row (`tool result missing (session
interrupted)`, `restoredFromDisk: true`, uuid `d91938ca…`, receivedAt 10:53:38.193), the
other the real tool result (`c16ca0a0…`, receivedAt 10:53:39.943, the native log's real
`tool/result`). With no committed v2 generation the reconcile fell back to
`foldSidecarRows`, which threw `duplicate-seq: 371`; `ensureTranscriptReconciled` turned
that into `degraded = true`, and every later resume refused at the degraded fence.

The same minute in `logs/server-2026-12-29.log`: the live host wrote the assistant tool
call at 10:53:38.044; a second host (web/desktop share the state dir) tried to resume the
same session at 10:53:38.109; `prepareResume` failed with the writer lease
(`session log is in use by another running instance`) as designed, but `doResume`
warned and continued. Its history snapshot read the live log mid-turn (tool call written,
no result yet), `repairRenderableLines` minted a random-uuid synthetic tool_result, and
`ensureTranscriptReconciled` ran **before** `spawn`'s lease check — appending that row to
the shared sidecar at its own headSeq (371). 1.75 s later the live host recorded the real
result at its own seq 371 (separate in-process store, same shared file).

Two latent defects made this reachable and widespread:

1. `readNativeHistorySnapshot` applied `withRepair`, so the reconcile's canonical compose
   included read-time synthetic repair lines whose uuid is fresh per read. Reconcile
   persisted them; repeated reconciles appended another copy per unanswered call (session
   `3192a9d1`: the same `tool_use_id` repaired at seq 4237 and 4244; ~145 such rows across
   ~15 sidecars). The cross-host collision was its worst case.
2. A duplicate-seq v1 base was a permanent fatal error, unlike the corrupt-generation
   commit path that demotes and rebuilds from the authoritative provider log
   ([sidecar crash recovery](../architecture/2026-11-19-sidecar-crash-recovery.md)).

Earlier sessions were unaffected: the race needs another host to resume the same session
in the window between a tool call's write and its result's write.

## Decision

Three defenses, each closing one link of the chain.

**A. One owner: the writer lease gates every shared-sidecar write.**
- `SessionResumeService.doResume` probes `isSessionHeldElsewhere(id)` at its very top,
  before any side effect (tombstone re-adoption, meta touch, `prepareResume` repair,
  seed read, or reconcile). The lifecycle host wires the manager's direct provider probe
  (no store-entry guard), so an explicit adoption of a session another host owns is
  refused before it is registered locally. Held → throws the shared
  `sessionWriterHeldError` (409 `session/writer-held`, the existing client toast
  contract).
- `SessionTranscriptCoordinator.ensureTranscriptReconciled` also probes
  `host.isSessionHeldElsewhere(id)` (new `SessionTranscriptHost` member, wired to
  `SessionManager.isSessionHeldElsewhere`). When held it hydrates a read-only snapshot
  from the sidecar and skips every write path: the reset-journal fence, compose (which
  can persist fork-seed markers), back-fill/ordered rebuild, and the pending-rebuild
  re-arm. The holder is marked `heldElsewhere` before the first await so even a failed
  held reconcile records the read-only origin; the first reconcile after ownership
  returns drops that holder and re-runs normally, so a read-only snapshot can never mask
  the live host's later appends. A held reconcile that finds a corrupt base surfaces
  `degraded` (nothing readable) without writing, and the ownership-return re-reconcile
  rebuilds it.
- The probe itself excludes this process's own lease (`isFileLeaseHeldByOtherProcess`):
  a same-process destroy still releasing right after unload is a handoff, not another
  host. `NativeProvider.isSessionHeldElsewhere` uses it (team-host `hostedElsewhere` and
  automation probes inherit the correction).

**B. Read-time repair is render-only.**
`readNativeHistorySnapshot` no longer applies `withRepair`. The snapshot feeds the seq
reconcile's canonical compose; synthetic tool_result lines with random uuids do not
belong there. A genuinely dead session's repair is persisted to the native log by
`prepareResume` (`repairInterruptedTurn`) before the seed/reconcile reads, so it reaches
the snapshot as a normal event with a stable identity. `readNativeHistoryPage` /
`readNativeHistoryEntries` keep `withRepair` as the read-time render fallback.

**C. A duplicate-seq v1 base is corrupt projection, not a fatal state.**
The fold throws a typed `DuplicateSeqError` (instead of a bare `Error` matched by message
prefix). `ensureTranscriptReconciled` catches it from the v2 fold or the v1 fallback,
logs a warning, leaves the store empty, and runs `reconcileOrdered` with
`{ forceRebuild: true }` — skipping the append-only back-fill (which would append v1
rows over the corrupt ones) and publishing a committed v2 generation rebuilt from the
provider log. Subsequent folds adopt that generation and ignore the old v1 prefix. This
mirrors the corrupt-commit demotion rule and knowingly gives up app-only rows in the
corrupt region (transient by definition, per the 2026-11-19 note).

## Alternatives considered

**Make `repairRenderableLines` uuids deterministic and dedupe later.** Fixes only the
accumulation; the synthetic row would still be appended at headSeq while the real
result lands at the same seq — the collision survives.

**Only gate resume (A1) without the coordinator gate (A2).** Subscribe / window-read
paths also call `ensureTranscriptReconciled` for a session another host owns; they would
keep writing the shared sidecar.

**Only gate the coordinator (A2) without the resume gate (A1).** Resume would still
read a mid-turn snapshot and seed a ring from it, then fail at spawn — wasted work and a
misleading degraded/failed state instead of the explicit writer-held toast.

**Heal duplicate-seq in the fold by content (drop the synthetic row, keep the real
one).** Guessing which duplicate is authoritative is semantics the projection cache does
not have; the provider log is authoritative, so discard-and-rebuild is deterministic and
safe. The fold keeps throwing (existing `duplicate-seq` tests still pin corruption
detection).

**Probe the lease with `isFileLeaseHeld` (include self).** A resume right after `sleep`
sees this process's own not-yet-released destroy lease and falsely refuses (caught by
`plugin session settings > resume carries plugin settings…`).

## Consequences

Bought: a second host can no longer write the shared transcript sidecar for a session it
does not own; read-time repair lines stop polluting the durable seq projection; a
duplicate-seq v1 sidecar self-heals into a committed generation instead of a permanent
degraded session (existing damaged sessions — including `2cce466a` — recover on the next
reconcile/Retry without state-dir surgery).

Cost: while another host owns a session, this host's transcript reads serve a read-only
sidecar snapshot that may lag the live tail until ownership returns; reconcile does not
re-arm pending-rebuild admission for a held session (it owns nothing); app-only rows in
a corrupt v1 base are discarded with that projection. The cross-host race remains
possible for an old build that neither takes the lease nor probes it (version skew,
already documented for the write lease).

## Testing

- `server/providers/native/session-log/reader.test.ts`: the reconcile snapshot omits
  `withRepair` synthetic lines while the page path still renders them.
- `server/session-manager.test.ts`: the incident shape (duplicate v1 base seq = synthetic
  repair + real result) rebuilds from the provider log as generation 1 without degrading;
  a held-elsewhere reconcile leaves a corrupt base untouched (degraded) and rebuilds once
  ownership returns; resume of a held-elsewhere session refuses with 409
  `session/writer-held` before touching the sidecar; a held-elsewhere reconcile leaves the
  sidecar untouched and catches up once ownership returns.
- `server/providers/native/session-log/lease.test.ts`: `isFileLeaseHeldByOtherProcess`
  ignores a same-process lease and reports another host's gate.
