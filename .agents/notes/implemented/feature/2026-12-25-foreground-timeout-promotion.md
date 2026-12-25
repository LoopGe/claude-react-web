# Agent Note: Foreground command timeouts promote to the background

Status: implemented

## Problem

Bash and PowerShell killed the whole process tree when `timeout_ms` expired
(default 120 s, max 600 s) and returned a `command timed out after Nms` error.
Long legitimate work (`npm run build`, full test suites, a server started
without `run_in_background`) was lost at the deadline. The same timer also
killed a command that had already been backgrounded: a host detach or
`run_in_background: true` resolved the loop immediately but left the tool's
timer armed, so a detach bought only `timeout_ms` of life. opencode and DSH both
treat the timeout as a foreground *wait* budget whose expiry moves the still
running command to the background instead of killing it (opencode
`tool/plugin/shell.ts` "moves to the background", DSH `tool-bash`
`promoteOnTimeout`, default true).

## Decision

`timeout_ms` is a foreground wait budget, not a kill deadline (Bash and
PowerShell alike):

- A foreground shell arms the timer. When it expires the tool calls
  `ctx.promoteToBackground(timeoutMs)` — wired by the loop to
  `NativeTaskManager.promote(call.id, timeoutMs)`. The manager detaches the
  foreground record with `promotedAcknowledgement(taskId, timeoutMs)`
  (`Command still running after Nms — moved to background task <id>.` plus the
  generic notification contract), emits `task/started` with
  `isBackgrounded: true`, and the loop resolves the tool call with that
  acknowledgement. The child keeps running; its real output and exit arrive
  later as the usual `task/notification` and model-facing `<task-notification>`
  wake. Stopping it is `TaskStop`, unchanged.
- A command already detached — `run_in_background: true` (the tool skips the
  timer entirely), a host detach, or a late timer racing a detach — has no
  deadline: `promote` answers `true` for a background record without emitting a
  second frame, so only `TaskStop` or session teardown ends it.
- The kill path survives only where no background record can hold the run: a
  direct `tool.run()` outside the loop gets `false` from
  `promoteToBackground` (or has no hook) and the deadline still tree-kills with
  `command timed out after Nms`; the same holds once the manager has settled
  the record.
- A turn abort while foreground still tree-kills (`command aborted`). After
  promotion the detach removed the parent-abort subscription, so the promoted
  command survives the interrupted turn — the same rule as any detached task.

The promotion hook lives on `ToolContext`
(`promoteToBackground?: (timeoutMs: number) => boolean`), so the tool keeps
ownership of its timeout value and its spawn, while the manager keeps ownership
of detach, acknowledgement, frames and completion delivery. The shared budget
and timer live in `tools/shell-timeout.ts` (`resolveTimeoutMs`,
`armForegroundWait`, `TIMEOUT_MS_DESCRIPTION`) so Bash and PowerShell cannot
drift; a child that has already exited (between `exit` and `close`) is neither
promoted nor killed — `close` settles the run normally.

## Alternatives considered

- **Manager-owned deadline (`backgroundable.foregroundTimeoutMs(input)`).**
  Rejected: the tool would need a second "am I managed?" flag to stop arming its
  own timer, and the timeout would be computed twice (tool clamp + manager).
  The tool asks the manager at expiry instead.
- **Kill by default, promote only behind an opt-in flag.** Rejected: the
  reference implementations (opencode, DSH `promoteOnTimeout` default true)
  make promotion the default and the user asked for parity; no setting is
  added.
- **Promote from the loop after awaiting the tool.** Rejected: the loop only
  learns the run passed its deadline if the tool resolves, which is the kill.
- **`timeout_ms` still hard-stops a `run_in_background` / detached command.**
  Rejected: once detached there is no foreground wait, and the timer only ever
  meant "how long to wait" (DSH's background calls have no timeout). opencode
  instead lets an explicit timeout stop a `background: true` command; that rule
  was knowingly dropped in favour of the DSH model — a deadline on detached
  work is `TaskStop`'s job.

## Consequences

Long commands no longer die at 2 minutes. A foreground wait that becomes a
background task returns the promotion acknowledgement instead of partial
output; earlier output stays in the task's live tail and `TaskOutput` spool, and
`run_in_background: true` + `timeout_ms` no longer kills the command early.
The schema descriptions state the new contract. Existing direct-run tests keep
pinning the unmanaged kill fallback and tree containment; the loop-level test
pins promotion through the real manager, and the Task-manager suite pins the
promotion acknowledgement, the already-detached no-op and the completion
notification.

## Related

[Unified native background task ownership](../architecture/2026-11-11-native-background-tasks.md)
owns the manager, detach and completion notification this rides on.
[Background ack anti-poll](../bug-fix/2026-11-29-native-background-ack-anti-poll.md)
owns the notification contract the promotion acknowledgement shares.
[PowerShell tool](2026-12-14-powershell-tool.md) mirrors the contract on
Windows.
[Windows Job Object containment](../architecture/2026-11-17-win32-job-containment.md)
owns the tree-kill used by the unmanaged fallback.
