# Native provider task live output (Phase 1) — design

Date: 2026-11-29
Status: implemented (Phase 1)
Owner: native provider

## Intent

A background shell command in a native session is invisible while it runs:
the Tasks panel only shows its row (timer + Stop) and its output appears
solely when the process exits, head+tail capped at 30k characters. The
Claude provider has the same conceptual gap from a different cause (the CLI
never emits stdout before the tool result), and the big task-output proposal
(`2026-11-14-task-output-architecture-design.md`) is frozen waiting on those
upstream events.

Native is not blocked: it spawns the child itself, so `child.stdout`'s
`data` events ARE a byte-preserving live stream that arrives while the
command runs. This design turns that into a bounded live tail in the
Tasks panel.

Scope is deliberately a strict subset of the 2026-11-14 model: a bounded
per-run ring, a subscribe channel with absolute byte offsets and explicit
loss markers. No journal, no 64 MiB retention, no ACK/credit protocol, no
display reset, no semantic lane. The wire names are chosen so the full
proposal can extend this rather than replace it.

## Current state

The native shell keeps no output buffer and exposes no stream:

- `server/providers/native/tools/bash.ts:107-108` pushes every stdout/stderr
  chunk into `CappedOutput` and nothing else; the promise settles on
  `child.on('close')` (`:127`) with `capToolText(...)` (`:124`).
- `tools/process-output.ts:9-15` — `HEAD_CHARS = 25_000`, `TAIL_CHARS =
  5_000`; anything past that is gone, with a `...[truncated]...` marker.
- `server/providers/native/task-manager.ts` — `TaskRecord` holds
  `metadata / state / outcome / status`; no output buffer, no subscribers.
  `detach` (`:333`) only flips `state` and emits `task/started`.
- The operational frames native emits are `task/started` (`:191`, `:338`),
  `task/progress` (`subagent-progress.ts:257`, subagents only, 30 s cadence)
  and `task/notification` (`:227`, `:238`, settle only). No frame carries
  output text.
- `src/components/TasksPanel.tsx:233` — `hasResultBody` requires a terminal
  status, so a running row has no expand affordance at all. When it does,
  `TaskResultView` pages `record.result` via `GET /sessions/:id/tasks/:taskId/result`
  (`server/routes/sessions.ts:784`, `SessionManager.readTaskResult`
  at `server/session-manager.ts:8273`) — i.e. it pages the same 30k string.
- Subagent output is NOT part of this gap: `subagent-transcript-subscribe`
  streams live frames through `NativeSubagentTranscriptSource` (filters
  `parent_tool_use_id === agentId`, uuid-dedupes, `reset` snapshot then
  increments). Only the panel gate hides it: `TasksPanel.tsx:230`
  gates the viewer on `terminal && isSubagentTask(task)`.

Two existing patterns this design reuses verbatim:

- the `subagent-transcript` channel (ref-counted per key on the client,
  snapshot-is-the-ack, no `subscribe-result` bookkeeping, re-asked on every
  socket (re)open), and
- the host-adapter source + provider dispatcher pair
  (`server/subagent-transcript-source.ts` `ProviderSubagentTranscriptHub`
  wired in `server/cli.ts:279-291`).

## Goals

- A running **shell** (and **monitor**) task exposes its real stdout/stderr
  tail to the Tasks panel: bounded, plain text, follow-the-bottom, with
  explicit markers when the retained window skipped bytes.
- Output accumulated before a task is backgrounded is still there after
  `Ctrl+B` / `run_in_background`, because the ring fills from process start
  (the 2026-11-14 §7 "pre-detach replay" requirement, satisfied for free).
- Transport cost is opt-in: no subscriber, no timers, no frames — an
  unopened panel pays nothing beyond the ring's bounded memory.
- A running **subagent** row can open its live transcript (drop the
  terminal-only gate). No new data path is needed for it.

## Non-goals

- **No roster change.** `session.tasks` / `tasks-snapshot` never carry output
  text; appending output does not bump `updatedAt`, does not emit
  `task/progress`, does not enter `taskEpoch`. This is the property that
  keeps the 8 MB-snapshot incident class unreachable.
- **No journal, retention, or ACK.** No `task-outputs/` storage, no 64 MiB
  per-run cap, no `task-output-ack` / credit window, no `display-reset` /
  replacement projection, no `pause/resume`, no semantic lane.
- **No CLI provider support.** `claude` answers the subscribe with an error
  (`501`-shaped) exactly like the subagent hub does for a provider that
  cannot serve it. The 2026-11-14 upstream probes are still the gate there.
- **No uncapped terminal result.** A finished shell still reports its
  head+tail `CappedOutput` text; the ring does not replace the canonical
  result. Extending the paged result to a spool file is Phase 2.
- **No foreground tool-card peek.** A running foreground Bash card in the
  transcript does not grow an output area in this phase.
- **No Workflow output** — native has no Workflow tool (separate gap).
- **No hex/raw view**, no encoding negotiation: text only, replacement
  characters for invalid UTF-8.

## Design

### A. Output ring (neutral core)

New `server/providers/native/task-output-ring.ts`:

- One ring per **task run**, keyed by `toolUseId` inside `NativeTaskManager`.
- `at` is a single monotonically increasing **run-level byte offset** shared
  by both channels (each incoming chunk takes the next range regardless of
  channel) — the 2026-11-14 §4.1 "线上只使用统一 run 级 at" rule, at tail
  scale. `total` is the next unassigned offset; `earliest` is the offset of
  the oldest retained chunk.
- Ring capacity **256 KiB** of raw bytes. Overflow drops oldest chunks
  (whole chunks, head-first) and advances `earliest`; `total` never
  regresses and offsets are never re-based, so a client can always tell
  "before earliest = lost" from "between at and earliest = contiguous".
- Chunk granularity: adjacent same-channel bytes merge into chunks of up to
  4 KiB; a hard cap of 2048 chunks merges the oldest same-channel chunk into
  its neighbour rather than growing the count. This keeps a byte-at-a-time
  writer (`yes`, `dd` progress ticks) from creating one object per byte.
- Decoding: one streaming `TextDecoder('utf-8', { fatal: false })` per
  channel so multi-byte characters split across pipe chunks are not
  mangled. A chunk's `text` may be empty (partial code point) while the
  raw byte range still advances; the terminal flush calls
  `decoder.decode()` to drain trailing state.
- `readFrom(from)` is non-consuming: returns every retained chunk with
  `at >= max(from, earliest)` plus `{ earliest, total, lossy }`, where
  `lossy` is `from < earliest`. `from` beyond `total` returns an empty page
  with `cursorAhead` and requires the client to re-anchor (never waits from
  a future offset).

The ring is allocated lazily on the first byte and freed when the record is
pruned from `records` (`pruneTerminalRecords`), not on settle — so a panel
opened a moment after completion still gets the tail snapshot.

### B. Producer wiring

- `ToolContext` (`server/providers/native/tools/types.ts:14`) gains
  `onOutput?: (channel: 'stdout' | 'stderr', chunk: Buffer) => void`.
- `server/providers/native/loop.ts:537-543` wires it to
  `deps.tasks.pushOutput(call.id, channel, chunk)`. `runForeground` registers
  the record synchronously before `execute`, so the record always exists when
  the first chunk arrives.
- `bash.ts:107-108` forwards the raw `Buffer` before handing it to
  `CappedOutput` (model-facing behavior unchanged); `tools/monitor.ts`'s
  `onEvent` forwards command-target stdout lines into the ring with a
  synthetic newline (a WS-target monitor has no byte lane and simply pushes
  nothing).
- `pushOutput` is synchronous, bounded and never awaits an observer: it can
  never backpressure a child process. `structured-run.ts:171`'s
  no-op-emit manager needs no change.

### C. Subscription (in-provider)

`NativeTaskManager` adds:

```ts
subscribeOutput(taskId: string):
  { iterable: AsyncIterable<TaskOutputDelta>; unsubscribe(): () => void } | null
```

- Unknown `taskId` (or a non-shell/monitor task type) → `null`; the host
  adapter turns that into a `task-output-error`-shaped `error` frame. Agent
  sidechains are excluded on purpose: their live view is the transcript
  channel, not a raw byte lane.
- On subscribe: one `reset: true` frame carrying the retained tail
  (`readFrom()`, head-trimmed to `TASK_OUTPUT_SNAPSHOT_BYTES`), then
  increments. There is no `from` parameter: a reconnect re-subscribes and the
  reset snapshot is authoritative, so a resumable cursor would buy nothing a
  reconnect does not already give (YAGNI — the 2026-11-14 design keeps it for
  its paged reader, not for a tail).
- Coalescing: the manager arms **one** flush timer per record (100 ms,
  `unref`'d) only while `subscribers.size > 0` and pending bytes exist.
  Each flush sends at most 32 KiB of pending text; if more accumulated, it
  sends the newest 32 KiB and marks the frame `lossy: true` (the skipped
  middle is already outside the tail view's interest). Merged chunks per
  flush are contiguous same-channel runs.
- Slow consumer: each subscriber owns a `createPushable` queue (depth 8).
  On overflow it drops its OLDEST item — the viewer then reports the gap it
  sees (its cursor is behind `earliest` of the next frame → `lossy`), which
  needs no reconnect path of its own.
- On settle: flush pending, send a final frame with `closed: true` + final
  `total`, end every subscriber iterable, clear the timer. Subscribing
  afterwards still returns the reset snapshot and then `closed: true`.

### D. Transport

No new adapter file and no `TaskOutputSource` port: the channel is
native-only and live-only, so it hangs off the places every other live
subscription already uses.

- `ProviderSessionHandle.subscribeTaskOutput?(taskId)` (native implements it
  over `NativeTaskManager.subscribeOutput`; claude leaves it undefined).
- `ProviderCapabilities.supportsTaskOutputStream` (native `true`, claude
  `false`), projected into `SessionInfo.taskOutputStreamSupported` with the
  same three-state convention as `taskControlSupported` (undefined on legacy
  frames keeps the Claude-compatible UI; the panel gates with `!== false`).
- `SessionBroadcaster.subscribeTaskOutput(sessionId, taskId)`:
  `SessionManager` delegates to the LIVE handle. Dormant sessions return
  `null` (never resume a sleeping session for a tail), unknown ids stay a 404.

Wire (both `shared/ws-protocol.ts` and `server/ws-protocol.ts`):

```ts
// client → server
{ kind: 'task-output-subscribe', sessionId, taskId }
{ kind: 'task-output-unsubscribe', sessionId, taskId }

// server → client — `TaskOutputDelta` + ids; mirrors WsSubagentTranscript's
// reset semantics
{ kind: 'task-output', sessionId, taskId, reset: boolean,
  earliest: number, total: number, lossy?: boolean, closed?: boolean,
  chunks: Array<{ at: number, bytes: number, channel: 'stdout' | 'stderr', text: string }> }
```

`frame-bridge.ts` gets the two cases next to `subagent-transcript-*` and a
per-connection `taskOutputSubs` map keyed `sessionId::taskId`, released on
connection close. A duplicate subscribe is a **no-op** (not a re-pushed
snapshot): the client ref-counts per key and only the first holder sends the
frame, so a snapshot re-push would only be reachable from a hand-written
frame. No `subscribe-result` bookkeeping — that would pollute the message
channel's liveness, same reasoning as the subagent channel.

Client (`src/hooks/useWsHub.ts`): a ref-counted `subscribeTaskOutput(sessionId,
taskId)` mirroring `subscribeSubagentTranscript`, including the
every-(re)open re-ask list.

### E. Client store + panel

New `src/hooks/useTaskOutputStore.ts` (framework-free model, hook wrapper):

- State per `(sessionId, taskId)`: `text` (tail, ≤128 KiB UTF-16, head-dropped
  at the cap), `live: boolean`, `lossy`, `error`. The fold is the pure
  `applyTaskOutputFrame`, so the wire contract is unit-testable without a
  socket.
- `reset: true` replaces `text` (idempotent handover after reconnect);
  increments append. A frame the server marked `lossy` appends a gap marker
  and latches `lossy` instead of pretending continuity.
- Subscription lifetime: mounted && `enabled`; `enabled` is the panel's
  `panelVisible` (same discipline as `TasksPanel.tsx:281`'s
  `enabled={panelVisible}`), so a hidden panel releases the channel.

`TasksPanel.tsx`:

- `hasOutputLane = liveOutputSupported && (shell | monitor)`, where
  `liveOutputSupported` is `SessionInfo.taskOutputStreamSupported !== false`
  passed down from `Chat.tsx`. The row gets its own output toggle beside the
  result toggle: "Watch output" while running, "Show output" once terminal
  (a settled run still serves its retained tail).
- Body: `TaskLiveOutput` — a leaf component that owns the store subscription
  (mounted only while its toggle is open) so the row never re-renders per
  chunk. Plain `<pre>` text (escape sequences preserved, never Markdown), a
  live dot while streaming, and a note when the server dropped bytes. The
  terminal result stays in the existing `TaskResultView` — the tail is
  observation, not a replacement for the capped result.
- `canViewTranscript` becomes `(terminal || liveOutputSupported) &&
  isSubagentTask(task)`: native's `taskId` is the Agent's agentId, so a running
  row's live frames resolve through the existing transcript channel; claude
  keeps the terminal gate because it only has the finished on-disk read.

## Constraints

- The ring is neutral core: it may import only vocabulary/sibling core
  modules, and must stay out of `native/vocabulary/` (the neutrality pin
  scopes that directory).
- Output text never reaches `session.tasks`, the message ring, the transcript,
  or the seq sidecar. It exists only in the ring and on the subscription wire.
- No hardcoded colors: any new CSS uses theme variables in both themes.
- Everything user-visible must degrade to the current behavior when the
  channel is unavailable (error frame → no toggle, or toggle disabled with a
  hint).

## Decisions made here

1. **Tail, not journal.** 256 KiB ring and a `lossy` marker are enough for
   "watch it run"; anything that needs history is the paged result (and
   Phase 2's spool).
2. **Run-level byte offsets**, not per-channel and not decoded character
   counts, so merged ordering is total and gaps are detectable without a
   byte↔char mapping.
3. **Latest-only pending flush at 32 KiB** instead of per-chunk frames: the
   view is a tail, so skipping the middle of a burst is correct and cheaper
   than credit-based delivery.
4. **Reset/closed semantics reuse `WsSubagentTranscript`'s shape** (one frame
   kind, `reset` boolean) instead of a `-opened`/`-end` pair — fewer states
   for the client, and the channel is already familiar.
5. **Ring outlives settle, dies with record prune** (50 terminals), so a
   late-open panel still sees what the command printed.
6. **Keep `CappedOutput` untouched.** The model-facing result and the 30k
   cap stay exactly as they are; the live channel is observational only.

## Left to the builder

- Exact `TaskOutputRing` API shape (`push/readFrom/close`) and whether the
  flush scheduler lives in the manager or the ring.
- Whether `channels` on the reset frame is worth carrying (it lets the UI
  label stdout/stderr tabs later); if unused, drop it.
- Metrics: an optional `native_task_output_bytes` gauge and subscriber count,
  or none.
- Whether a monitor's WS-target frames should ever feed the ring (currently
  no byte lane).

## Test plan

- `task-output-ring.test.ts` (unit): offset monotonicity across channels;
  overflow advances `earliest` without re-basing `total`; `from` below
  `earliest` → `lossy`; `from` above `total` → `cursorAhead`; multi-byte
  character split across two pushes decodes once, at the later `at`;
  chunk-count cap merges instead of growing.
- `task-manager.test.ts`: pushOutput stores; subscribe returns reset then
  increments; no subscribers → no timer armed; flush coalescing caps at
  32 KiB and marks `lossy`; settle flushes + `closed` frame + iterable end;
  unknown/agent task → null; ring freed on terminal prune, retained until
  then.
- `frame-bridge.test.ts`: subscribe validation (missing `taskId` → error),
  duplicate subscribe re-pushes the snapshot, unsubscribe stops the channel,
  unknown task surfaces as an `error` frame, and the message channel is
  unaffected.
- `task-output-source.test.ts`: provider dispatch (native ok, claude →
  unavailable), dormant session → null without resuming.
- `useTaskOutputStore.test.tsx`: reset replaces, increments append, 128 KiB
  tail drop sets `truncatedHead`, out-of-order/duplicate `at` ignored, gap
  sets `lossy`.
- `TasksPanel` tests: running shell row shows "Live output"; hidden panel
  unsubscribes (no subscribe frame while `panelVisible=false`); terminal
  switches to "Show output"; running subagent row shows the transcript button.
- Native e2e (`e2e-background.test.ts`): a backgrounded command emitting
  lines over time, subscribed through `SessionManager`, receives chunks
  before the process exits; after settle the final frame is `closed` and the
  tool result is unchanged.

## Files touched

- `server/providers/native/task-output-ring.ts` (new) + test.
- `server/providers/native/tools/types.ts` — `ToolContext.onOutput`.
- `server/providers/native/loop.ts` — ctx wiring.
- `server/providers/native/tools/bash.ts`, `tools/monitor.ts` — forward.
- `server/providers/native/task-manager.ts` — ring lifecycle, subscribe,
  flush scheduler.
- `server/providers/native/native-session.ts` — `subscribeTaskOutput`.
- `server/task-output-source.ts` (new, dispatcher) +
  `server/providers/native-task-output-source.ts` (new).
- `server/session-manager.ts` — `subscribeLiveTaskOutput`,
  `resolveTaskOutputProvider`.
- `shared/ws-protocol.ts`, `server/ws-protocol.ts` — two subscribe frames,
  one server frame.
- `server/frame-bridge.ts` — channel cases.
- `server/cli.ts` — wire the dispatcher into `attachWebSocket` deps.
- `src/hooks/useWsHub.ts` — ref-counted `subscribeTaskOutput`.
- `src/hooks/useTaskOutputStore.ts` (new) + test.
- `src/components/TasksPanel.tsx` — live toggle, `TaskLiveOutput`,
  transcript gate.
- `src/styles/chat.css` — tail view + truncation band (theme variables).
- Decision record on implementation:
  `.agents/notes/implemented/feature/2026-11-29-native-task-live-output.md`.
