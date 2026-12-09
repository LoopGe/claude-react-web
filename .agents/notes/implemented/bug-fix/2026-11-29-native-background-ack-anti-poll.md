# Agent Note: Background ack must promise the notification, not a poll

Status: implemented

## Problem

On a native session, after a Bash / Agent call was backgrounded (`run_in_background: true`) the model spent its following rounds waiting by hand: `Bash sleep 30`, then a `TaskOutput` read, then another `sleep`, repeating until the task happened to settle. The same flow on a claude (CLI) session did not do this.

The delivery machinery was not at fault. A native backgrounded settle already injects the completion as a model-facing `<task-notification>` user turn at the next round boundary or the next idle window (see [native async-orchestration parity](../feature/2026-11-27-native-async-orchestration-parity.md)) — the wake exists and fires. The defect was that nothing TOLD the model the wake exists. Every string the model reads at the detach moment pointed the other way:

- the generic detach acknowledgement was `Task <id> is running in the background.\nUse TaskOutput with task_id="<id>" to retrieve its final output.` — a bare instruction to go fetch the result, with no mention that the result comes on its own;
- `TaskOutput`'s guidance read "Use TaskOutput when a background task result is needed before deciding the next step", which is satisfied by nearly any backgrounded task;
- `Bash` / `Agent`'s `run_in_background` schema descriptions said "you retrieve the final output / report later with TaskOutput";
- the `TaskOutput` reply for a task that is still running was the flat `Task <id> is still running.`, so a poll returned a fact that invited the next poll.

Read together, the native contract was "polling is how you get background results", and the model behaved exactly as instructed. The CLI's acks say the opposite, verified against the 2.1.239 binary rather than from memory: Bash's `Command running in background with ID: <id>. Output is being written to: <path>. You will be notified when it completes.`; the async agent ack's `The agent is working in the background. You will be notified automatically when it completes … continue other work or respond to the user in the meantime.`; the auto-backgrounded MCP result's `you'll receive a notification with the result when it completes. You can keep working in the meantime.`; and Monitor's `Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.` Native carried that last one only for Monitor, because that sentence is the tool's own text (`launchAcknowledgement`), while Bash / Agent fall through to the generic fallback.

## Decision

The fix is entirely in model-facing wording; no mechanism, frame, queue, or delivery point changes. `NativeTaskManager`'s generic fallback is now a named export so the promise has one home and one pin:

`genericLaunchAcknowledgement(taskId)` → `Task <id> is running in the background.` then `You will be notified with its result when it completes — keep working meanwhile; do not poll, sleep, or end your turn waiting for it. Use TaskOutput with task_id="<id>" only if you need its output before that notification arrives. The notification may arrive while you are waiting for the user — it is not their reply.`

The other three sites move to the same model:

- **`runningTaskOutcome`** (the poll reply, non-blocking read and blocking timeout alike) appends `Its result arrives on its own in a <task-notification> — do not poll it again; keep working or answer the user, and the notification will wake you.` This is the highest-leverage string in the loop: it is the exact text the model reads when deciding whether to retry.
- **`TASK_OUTPUT_GUIDANCE`** becomes a gate — "A backgrounded task reports its own result when it finishes — do not poll it with TaskOutput, a sleep loop, or a blocking wait. Call TaskOutput only when this turn genuinely needs the result before that notification can arrive, and prefer a non-blocking call."
- **`TaskOutput`'s tool description** and the `block` parameter description carry the same "notifies you on its own / usually the wrong choice" framing, and **`Bash` / `Agent`'s `run_in_background`** descriptions replace "retrieve … later with TaskOutput" with "reports its own output through a completion notification, so do not follow it with a sleep loop or a poll".

The leading sentence of the ack is a client parse contract and stays byte-exact and first: `MonitorBar.parseMonitorTaskId` reads the id with `/task\s+([A-Za-z0-9_-]+)/i`, which is also the reason the `Task <id> is running in the background.` opening was kept instead of being rewritten into the CLI's Bash phrasing (`Command running in background with ID: …`). A test pins the leading shape AND the regex extraction, so the anti-poll prose can move freely while the id grammar cannot.

`silentCompletion` runs (the auto-memory dream) keep the same generic text and are not special-cased, because they never reach a model: `startDreamRun` discards the `runForeground` promise whose value the ack resolves, and the dream's wake queue has no reader. Making the fallback conditional on the flag would mean the manager branching on which tool it serves — the exact shape the `launchAcknowledgement` hook was introduced to avoid in [monitor launch ack and persistent watches](../feature/2026-11-28-native-monitor-ack-and-persistent.md).

## Alternatives considered

**Fix the mechanism instead of the wording.** The symptom (extra `sleep` turns) looks like a scheduling defect, and the obvious suspects were the injection sites — `drainInjection` (round boundary) and the pump's idle wake branch. Both were verified to fire; the notification arrives promptly and the turn continues. The model was not waiting because the wake was missing; it was waiting because it had been told to fetch. A mechanism change here would have added latency and queue complexity to treat a documentation bug.

**Drop `TaskOutput` from the ack entirely.** Cleanest as a signal ("nothing to do, wait for the wake"), but it breaks the escape hatch: a task whose result is needed for the very next step legitimately polls, and the CLI keeps `Read`-on-output-file / `TaskOutput` reachable in the same situation. The shipped wording gates the call instead of hiding it.

**Append a system-prompt section about background tasks.** A prompt-level rule duplicates the same contract in a place the model reads once per turn rather than at the decision point, and the tool description is already the per-tool authority. Every added section costs prompt cache.

**Flip `TaskOutput`'s `block` default to false-with-refusal, or reject blocking calls for non-terminal tasks.** Rejected at first as behavior enforcement for a wording problem. **Overturned on 2026-12-09:** with every string above in place, the model still parked whole rounds on `TaskOutput { block: true, timeout: 300000 }` right after a `run_in_background` `npm test`, because the `block` description itself licensed it ("Use it when the very next step needs the result"). The CLI had already gone further: the 2.1.322 binary's settings text says the TaskOutput tool was removed, and background output is read with `Read` on the task's output file. Native keeps `TaskOutput` for its `offset` paging (there is no plain-text output file for `Read`), but `block` and `timeout` are gone from the schema and from `NativeTaskManager.output`, which now never waits. A call that still passes `block` fails schema validation (`additionalProperties: false`). The tests that drove a blocking read now either end the turn and read in the notification continuation (`e2e-background`), or hold the model request open until the task settles (`e2e-monitor`'s mid-turn injection case).

## Consequences

- Background completions no longer cost a chain of `sleep` / poll rounds on native; the detach ack, the guidance section, the tool description, and the still-running reply all carry the same promise, so the contract survives any single string being paraphrased later.
- The still-running reply is now a sentence longer than a status line, and the ack gained three sentences. Both are paid once per backgrounded task in the tool_result, against the many rounds a poll loop burned.
- `MonitorBar`'s `task <id>` grammar remains the hard constraint on this text — a future wording change must keep `Task <id>` in the first line. `task-manager.test.ts` pins the full ack verbatim, the leading-shape/regex contract, and the still-running reply verbatim; `subagent.test.ts` pins only the leading shape (asserting it against `genericLaunchAcknowledgement`'s own return would restate the implementation rather than pin behavior), and `e2e-background` / `e2e-subagent` keep asserting the settle inject carries the real report and never the ack text.
- Native still has no per-task output file (the CLI writes `Output is being written to: <path>` and lets `Read` tail it), so `TaskOutput` is the only retrieval surface; the wording steers away from it without offering the CLI's alternative path.
- The headless structured-run path (`structured-run.ts`) registers a `NativeTaskManager` with a no-op inject sink and NO `TaskOutput` tool, so a `Bash run_in_background` there gets the ack promising a wake that never comes — an inherited deviation (the old pointer named a tool that was not registered either), and unreachable for the still-running reply, which only `TaskOutput` can produce.
- Since 2026-12-09 a blocking wait is impossible: `TaskOutput` answers with what the task has now. A non-blocking poll is still possible and is discouraged only by wording.

## Related

[Unified native background task ownership](../architecture/2026-11-11-native-background-tasks.md) owns the detach / settle / inject architecture this note only re-labels. [Native async-orchestration parity](../feature/2026-11-27-native-async-orchestration-parity.md) owns the tool surface and the injection delivery mechanism that makes the promise true. [Monitor launch ack and persistent watches](../feature/2026-11-28-native-monitor-ack-and-persistent.md) owns the tool-owned `launchAcknowledgement` hook and the widened client parser this note's leading-sentence constraint comes from.
