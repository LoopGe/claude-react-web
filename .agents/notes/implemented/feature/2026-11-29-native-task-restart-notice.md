# Agent Note: Background tasks across a restart — settle them AND tell the model

Status: implemented

## Problem

The native provider's task records outlive its process in the durable sidecar
but the work behind them does not: `TaskManager.destroy()` aborts every live
record, and a host crash leaves whatever the sidecar last wrote. `hydrateTasks`
already settled those records to `stopped` / `reason: 'worker_restart'` for a
provider whose `tasksSurviveRestart` is false — but that was a host-only
reconciliation. The MODEL was never told, so after a resume it kept planning
around work that no longer existed and waited for notifications that could
never arrive.

The claude CLI is the reference here, and its behavior had been mis-read as
"tasks survive" (the capability's comment said so). Probing the 0.3.311
binary's `print.ts` strings shows it does NOT resume anything. On restart it:
settles the orphaned tasks, logs `orphaned background task(s) after restart`,
wakes the session once (`Waking the session for background tasks or timers lost
to the restart`), and injects a `<system-reminder>` with two lists:

- tasks that were running and are now stopped — their in-memory output is gone,
  re-create them if still needed, and they cannot be stopped or messaged;
- tasks that finished before the restart but whose results were never delivered
  to the model.

`tasksSurviveRestart` therefore means "the runtime settles its own orphans and
reports the loss", not "the work continues". Native needed the report.

## Decision

- **Ledger on the record, not a global list.** `TaskRecordUi` gains two optional
  fields: `deliveredToModel` (the task's `<task-notification>` reached the
  conversation) and `restartNoticedAt` (this task was already named in a restart
  reminder). Both are plain record fields, so the durable sidecar carries them
  across a restart without a second file to keep in sync.
- **Who writes what.** The pump's terminal branches (`task_notification`, and a
  `task_updated` patch that lands terminal) set `deliveredToModel: false` when
  it is undefined: the terminal frame proves a result EXISTS, not that the model
  saw it. `applyTaskNotificationInjection` — the ONLY fold fed by the
  model-visible XML row — sets it true. A new run of the same task resets both
  markers, because the prior run's delivery says nothing about this one.
  Legacy records stay `undefined` and are treated as delivered: replaying a
  result the model may already have read is worse than staying silent.
- **One planner, pure.** `server/task-restart-notice.ts` turns the sidecar
  records into the settled records plus the reminder text. It stops every
  non-terminal record (including ambient housekeeping, so no spinner outlives
  the process), but names only non-ambient work. It replays terminal
  `isBackgrounded` records with `deliveredToModel === false` and a non-empty
  result, clipped to 2K (`TASK_RESTART_RESULT_CHARS`) and XML-escaped — both
  lists are text the MODEL reads, so a description or result containing
  `</system-reminder>` must not close the block.
- **Delivery through a new optional handle member.** `queueStartupContext(text)`
  queues the reminder as startup context: native pushes it onto the existing
  `pendingSessionStartContext`, which already leads the next turn's messages and
  is cleared at the turn's no-return point. It deliberately does NOT start a
  turn. Claude leaves the member undefined because its own process already
  emits the reminder. Providers that implement it only need the one method; the
  manager capability-gates with `?.(…)`.
- **Hydrate is the seam.** `hydrateTasks` runs the planner whenever
  `tasksSurviveRestart` is false, persists when anything changed (statuses or
  markers), and queues the notice before the first user turn. `restartNoticedAt`
  is written even though the text itself is live-history-only, so a later
  respawn does not repeat the reminder.

## Alternatives considered

- **Persist the reminder as a durable user message at exit time.** That would
  survive a resume and show in the transcript, like the CLI's injection. Rejected
  for now: the exit paths include a hard crash (nothing can be written), the
  message would need its own turn boundary and UI classification, and the
  startup-context channel already exists for exactly this lifetime.
- **Wake a turn when the reminder is queued.** The CLI does (`Waking the
  session…`). Rejected: it spends a model round before the user has said
  anything, and native has no "resumed container" notion that makes the wake
  meaningful. The price is that the reminder waits for the next user turn.
- **A session-level `pendingRestartNotice` string.** Rejected: it cannot say
  which tasks were already named, so a second restart would replay the same list.
  The per-record marker is the one-shot guard.
- **Treat every terminal record as undelivered.** Rejected: claude's CLI folds
  task notifications through a different path than the host injection, and
  pre-ledger records have no answer. `undefined` means "unknown, assume seen".

## Consequences

- A native resume now opens with a `<system-reminder>` naming the dead tasks and
  any unreported results. The model re-plans instead of waiting.
- The reminder is live model history, not a durable transcript row: if the host
  restarts AGAIN before the user speaks, that reminder is lost (the marker
  prevents a duplicate, it does not persist the text). Claude does not have this
  hole because its runtime writes the injection itself.
- The two lists cover what the sidecar still knows: records left non-terminal by
  an abrupt host death, and terminal records whose notification never folded
  (the `destroy()`-with-pending-notification path is the common graceful case —
  the injection is dropped, `deliveredToModel` stays false, so the next resume
  replays the result). A task aborted at destroy with NO result at all is
  settled but not named; there is nothing to replay and the CLI's first list is
  about tasks it knew were running, which a clean teardown already resolved.
- `restartNoticedAt` is written on records named in EITHER list, including the
  stopped list, so the notice is at most once per task per record lifetime.
- Ambient / `skipTranscript` work is settled but never named; it is housekeeping
  the model never tracked inline.
- The capability docs (`ProviderCapabilities.tasksSurviveRestart` and the native
  provider's hooks comment) were corrected rather than left describing behavior
  that does not exist.

## Verification

- `server/task-restart-notice.test.ts` — settles running work and names it;
  replays a terminal undelivered result once and leaves delivered / legacy
  records quiet; a second plan is a no-op; ambient is settled but unnamed;
  foreground terminal and long results behave; descriptions and results cannot
  close the reminder early.
- `server/session-pump.test.ts` — terminal frames open the ledger, the injection
  settles it, a terminal `task_updated` patch does too, a new run resets it, and
  an existing `restartNoticedAt` survives the fold.
- `server/providers/native/e2e-notification-injection.test.ts` — host startup
  context is not a wake, leads the user prompt in the first request, and is
  injected exactly once.
- `server/session-manager.test.ts` — the native respawn fixture now also seeds a
  terminal `deliveredToModel: false` record: the stale run is stopped and
  marked, the undelivered result is marked, the delivered terminal record is
  untouched, and all of it is in the sidecar. The claude fixture stays
  untouched.
- `npx vitest run server/providers/native`, `server/session-pump.test.ts`,
  `server/session-manager.test.ts`, both `tsc` configs, `eslint` on the changed
  files, `npm run verify:agent-notes`.

## Related

- [The remaining hook events with a native seam](2026-11-29-native-hook-remaining-events.md)
  — another place startup context rides `pendingSessionStartContext`.
