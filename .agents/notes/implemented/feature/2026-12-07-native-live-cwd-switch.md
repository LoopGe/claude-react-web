# Agent Note: switching the working directory of a live native session

Status: implemented

## Problem

`PATCH /sessions/:id { cwd }` required a sleeping session: a CLI-backed
provider keeps the cwd it was spawned with. The native provider runs in
process and reads its cwd lazily, so the sleep/resume round trip only cost
the user context for no reason.

## Decision

1. `ProviderSessionHandle.setWorkingDirectory?(cwd)` is an optional capability.
   Absent = the old rule (409, sleep it first). `NativeSession` implements it by
   mutating `opts.cwd` in place. Tools, hooks and nested runs already read the
   cwd through `workingCwd` / `opts.cwd` at call time, so the next call sees it.
2. Refused while a turn is in flight (`turnAbort`) or an EnterWorktree isolation
   is open. Background tasks already running keep their launch directory.
3. Caches keyed on the old directory are dropped and re-read: environment block,
   memory chain, auto-memory roots, project skills and commands.
4. `SessionManager.setCwd` persists the new cwd in the session meta and clears
   the git anchors, worktree field and snapshot sidecar, same as the dormant path.
   Resume reads the cwd from that meta, so **no log event was added** (earlier
   proposal: a `workspace-root/change` style event; not needed because the host
   meta is already the carry path, and it avoids a v3 event-schema change).
5. UI: the project chip moved from the header into the composer toolbar. Its
   popover gained a switcher (recents + Browse…), disabled while a turn runs.

## Alternatives considered

- Sleep, patch meta, resume (the old path): loses the in-memory session state
  and costs a respawn. Kept as the fallback for providers without the capability.
- A model-facing `cd` tool (opencode): needs permission checks for leaving the
  project boundary. deepseek-harness shipped and later removed theirs.
- A durable "cwd changed" log event: needs a v3 event-schema change and is
  redundant, since the session meta already carries cwd across a resume.

## Consequences

- Only host operations change the directory; the model cannot.
- A transcript does not record when the directory changed.
- Background tasks started before the switch keep their old directory.
