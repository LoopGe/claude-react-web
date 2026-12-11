# Agent Note: Native session cross-process write lease

Status: implemented

## Problem

`NativeSessionLog` has always owned one writer per log path inside the
process (`writers` in `session-log/log.ts`), but nothing stopped a second
process from opening the same `session.v1.jsonl`. Two `npx
claude-react-web` instances pointed at one `--state-dir` (or, later, the web
and desktop hosts on a shared state root) can both append. The seq chain is
validated on open and events are written as contiguous lines, so concurrent
writers interleave rows and corrupt the log; the in-process supersede logic
cannot see the other process at all.

The same hole covers the non-writer mutations: the permanent-delete path
removes the transcript directory, and the transcript importer publishes a
successor through a sibling temp + rename. Either can run while another
process is appending.

This is the first step toward a DSH-style shared state root. The resume lists
still differ until the hosts share a state directory; the lease makes that
future sharing safe rather than making the lists identical today.

## Decision

Every native-session **write open** takes a per-session cross-process lease.
Reads, listing, search, history pages, and dream scans stay lock-free.

### Gate file

The lease is one file:

```
<stateDir>/native-session-locks/<id>.lock
```

It lives outside `native-sessions/` on purpose: `isSafeSessionId` accepts
ordinary directory names, so a lock directory under the session tree would be
probed as a session. The id is validated before it becomes a path segment.

The gate is an O_EXCL-created JSON record (`v`, `pid`, `hostname`, `token`,
`mechanism`, `createdAt`, optional `released`). Ownership is decided by the
O_EXCL create; the record is only evidence about the owner.

### Two layers

The gate/kernel mechanics are generic (`server/file-lease.ts`, shared with
the host JSON stores and config); `server/providers/native/session-log/lease.ts`
binds them to the session lock path and the `NativeSessionStorageError('locked')`
contract.

- **Gate:** all processes, with or without the optional native FFI, first own
  the gate. This is the cross-backend arbitration point.
- **Kernel lock:** when koffi loads, the gate owner also takes a POSIX
  `flock(LOCK_EX | LOCK_NB)` on the gate file or a Windows named semaphore
  (`Local\claude-react-web-session-lock-v1-<sha256(canonical path)>`). The
  kernel lock answers the questions the gate cannot: it proves a kernel owner
  is gone after a crash (the kernel releases it) and lets a live-PID gate be
  distinguished from a recycled PID. The gate remains authoritative for
  processes without koffi.

The mechanism is written back to the gate after the OS lock succeeds. A
process that loses the OS lock partway (backend failure) keeps the gate and
falls back to gate-only rather than failing the session open.

### Acquisition and staleness

- A fresh/missing gate is created and owned; a same-process acquire only
  increments the reference count.
- An existing gate is held when: its version is unsupported, its hostname is
  another machine, its PID is alive, its mechanism is `pidfile`, or its
  mechanism is `kernel` and the OS-lock probe says the OS lock is still held.
- A gate is reclaimed when: it is released (`released: true`), its PID is dead
  or is this PID with no in-process lease entry, it is an old malformed/empty
  file, or it is an old `kernel` gate whose OS-lock probe succeeds (a live PID
  there is then a recycled PID). A fresh gate keeps the grace window for the
  create→lock handoff.
- Reclamation is a same-directory rename to a unique `.stale-<uuid>` name,
  then removal. A blocked rename is reported as contention, never as a raw
  delete race.
- Contention fails fast as `NativeSessionStorageError('locked')`; there is no
  blocking wait or queued fairness. A stale gate is not given an expiry beyond
  the 5 s create/partial-write grace, because expropriating a stalled writer
  whose appends would resume is worse than refusing the new open.

### Lifecycle

- `NativeSessionLog.open` acquires before reading/truncating/creating.
- `close()` releases after the flush and file-handle close; `failMigration`
  releases because that writer is permanently closed; an open failure releases
  in the catch.
- The lease reference is acquired **before** a same-path writer supersedes the
  previous one. `markSuperseded()` schedules the old writer's `close()`; the
  new writer's reference keeps the OS lock held across the handoff. A
  superseded writer that is never destroyed can no longer pin the lock.
- `NativeSession`'s constructor catch closes an already-open log (the
  provider's catch only owns MCP connections), so a later constructor throw
  cannot strand the lease.
- The process-wide map is reference-counted by canonical lock path (realpath
  of the lock directory, lower-cased on Windows). 0→1 acquires the gate and
  kernel lock; 1→0 releases them.

### Other writers

- `deleteNativeSessionLog` pre-checks the directory, then takes the lease
  **exclusively** (no in-process writer, no other process), removes the
  directory, and releases. Permanent delete already awaits its own destroy.
- `publishTranscriptLog` holds the same exclusive lease around its check, temp
  write, and rename; its internal torn-log removal uses the no-lock directory
  helper so it cannot self-deadlock.
- `appendSessionTitle` already opens through `NativeSessionLog.open`, so a
  rename against a live writer in another instance now throws `locked`; the
  manager's existing best-effort mirror keeps the local store title and logs.
- Reads never touch the lease.

### Error contract

`NativeSessionStorageErrorKind` gains `locked`. `NativeProvider.createSession`
and `deleteTranscript` translate it to HTTP 409 with a stable body:

```json
{ "error": { "code": "session/writer-held", "message": "...", "hint": "..." } }
```

The two client resume/drop catches branch on `code === 'session/writer-held'`
and show the localized `app.sessionInUse` toast. Background auto-resume keeps
its existing silent treatment.

## Alternatives considered

**Separate lock files for the kernel and pidfile backends.** The first plan. A
kernel-capable process and a koffi-less process on the same state dir would
lock different files and both write. The unified gate keeps one arbitration
point across both deployments.

**PID lockfile only, no kernel lock.** Simpler and dependency-free, but a
crashed process leaves a live-PID-looking file if its PID is recycled, and it
cannot prove a kernel owner is gone. The kernel layer is the only part that
can answer that; the gate-only fallback remains for installs where koffi
cannot load.

**Make koffi a required dependency.** It would remove the fallback branch, but
changes the published install contract (koffi is an optional native
dependency with a deliberate degraded path elsewhere). The gate keeps sessions
usable when the optional package is absent; normal installs still take the
kernel lock.

**Block readers during a write.** Reads already tolerate a torn tail and the
listing is display-only. Taking the lease for reads would turn the picker into
a lock-contention surface and provide no durability benefit.

**Use a Windows file lock (LockFileEx) instead of a named semaphore.** An open
file handle blocks directory removal and the state dir's cleanup paths; the
named semaphore releases on the last handle close, including process death,
without touching the filesystem.

**Add an expiry/heartbeat to the gate.** A stalled writer that later resumes
would append past a stolen lock and corrupt the log. The kernel lock and PID
liveness are the only stale tests; the 5 s grace only covers an incomplete
create.

**Lock `sessions.json` too.** That is a separate shared mutable index with its
own last-writer-wins problem. Unifying the state root must address it (log as
the source of truth, or a locked/merged store); this lease deliberately covers
only the session log and its direct writers.

## Consequences

- Two instances on one state dir now exclude each other for writes; the loser
  receives a 409 and keeps its dormant entry.
- Version skew is not covered: an older build does not take the lease, so both
  instances must be upgraded for the guarantee.
- PID reuse remains possible for a gate-only (koffi-less) process. Kernel
  gates use the OS-lock probe to reclaim a recycled PID; pidfile gates trust
  liveness and stay conservative.
- Permanent delete of a session another instance is writing now fails (409)
  instead of deleting under the writer. That is intentional.
- A rename against a session held by another instance keeps the local title
  but cannot mirror it into the log; the other instance will not see the new
  name until its owner releases and a later mirror succeeds.
- `sessions.json` is still unprotected. Sharing the state directory between
  web and desktop remains a second step; the lease only makes the log safe.
- Kernel locks depend on local filesystem semantics; a network-shared state
  dir is not guaranteed.
- POSIX leaves a stable gate file until release; clean release removes it. A
  release failure writes a `released` tombstone so the next opener can reclaim
  it even if unlink fails.
- The in-process map is per process and never persisted; crash recovery is
  entirely the gate's stale logic and the kernel's auto-release.

## Testing

- `server/providers/native/session-log/lease.test.ts` pins the state machine:
  refcounts, exclusive acquisition, live/dead/released/self-PID gates,
  unsupported versions, the fresh grace window, kernel probe branches, and
  release token/inode safety.
- `lease.process.test.ts` spawns `lease-holder.ts` (via tsx) to exercise real
  cross-process contention and recovery for the kernel and pidfile backends,
  including the log writer, permanent delete, and transcript publication.
- The existing `log.test.ts` and `e2e-persistence.test.ts` suites cover
  takeover, migration, titles, deletion, and resume with the lease in place.
- `npm run typecheck`, `npm run test`, `npm run lint`, and
  `npm run verify:agent-notes` gate the change.