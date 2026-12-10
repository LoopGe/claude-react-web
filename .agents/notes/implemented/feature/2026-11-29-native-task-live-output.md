# Agent Note: Native live task output (bounded stdout/stderr tail)

Status: implemented

## Problem

A background shell launched by the native provider was a black box until it settled. `bash.ts`
streamed every chunk into `CappedOutput` but published nothing until `child.on('close')`, `TaskRecord`
held no output buffer and exposed no subscriber, and the operational frames native emits were
`task/started` (`task-manager.ts`), `task/progress` (subagents only, ~30 s) and `task/notification`
(settle). The terminal result itself is cut to 30 000 characters by `capToolText` (25 000 head + 5 000
tail), so `GET /sessions/:id/tasks/:taskId/result` could never show more than that even after the
run. Monitor was the only run with a near-real-time surface, because its stdout lines are injected
as events.

The Tasks panel also gated the subagent transcript viewer on `terminal` even though the
`subagent-transcript` channel serves live frames — a running subagent was simply not inspectable.

## Decision

Spec: `docs/superpowers/specs/2026-11-29-native-task-live-output-design.md` (Phase 1).

Native keeps a **bounded live tail per run**; nothing else changes. This is a strict subset of the
frozen 2026-11-14 task-output architecture: no journal, no spool, no ACK/backpressure, no paged
continuation. The model-facing terminal result (`capToolText`) is untouched — the tail is pure
observation.

- **Ring** (`server/providers/native/task-output-ring.ts`, `shared/task-output.ts`). One ring per
  record, 256 KiB default, allocated lazily on the first byte and freed with the 50-record terminal
  cap (so a panel opened AFTER the command finished still shows its tail). `at` is an absolute
  **byte** offset on ONE run-level axis shared by stdout and stderr, so the merged view is totally
  ordered and a gap is decidable (`earliest`/`total`/`lossy`/`cursorAhead`). One streaming decoder
  per channel keeps a code point split across chunks whole; `close()` flushes the residual (an
  incomplete tail becomes U+FFFD). Adjacent same-channel chunks merge up to 4 KiB; a byte-at-a-time
  writer would otherwise make one object per byte.
- **Producer.** `ToolContext.onOutput(channel, bytes)` is the only tap. `loop.ts` wires it to
  `deps.tasks.pushOutput(toolUseId, …)`; `bash.ts` forwards both pipes verbatim; `monitor.ts`
  re-encodes its decoded stdout chunk (the spawn port sets `utf8`) to feed the byte axis. A WS monitor
  has no byte lane. `pushOutput` swallows bytes for an unknown/terminal record, so a pipe event after
  settle can never resurrect a freed tail.
- **Subscription** (`NativeTaskManager.subscribeOutput`). First item is always a `reset` snapshot
  (retained tail, capped at 128 KiB), then increments coalesced on a 100 ms flush, each capped at
  32 KiB — a burst is only ever sent as its newest span and marked `lossy`. Each subscriber carries
  its own `cursor`, so two viewers cannot interfere. On settle the manager closes the ring
  (late bytes ignored), flushes once and hands every subscriber one `closed` item then ends the
  queue. A run that already settled answers with snapshot + `closed` + end. Subagent runs return
  `null` (their progress rides the transcript).
- **Transport.** `ProviderSessionHandle.subscribeTaskOutput?`, `ProviderCapabilities.
  supportsTaskOutputStream` (native true, claude false), `SessionBroadcaster.subscribeTaskOutput`
  (`SessionManager` delegates to the live handle; dormant sessions return `null` — a viewer must
  never resume a subprocess — and unknown ids throw 404). WS frames `task-output-subscribe` /
  `task-output-unsubscribe` (client) and `task-output` (server, a `TaskOutputDelta` + ids), driven
  by `SessionConnection` with the same shape as the terminal/subagent channels: a `Map` keyed
  `sessionId::taskId`, duplicate subscribe is a no-op, unsubscribe closes the pump, connection close
  releases every channel. No `subscribe-result` bookkeeping (the snapshot is the ack).
- **Client.** `useWsHub.subscribeTaskOutput` is ref-counted per `sessionId::taskId` and re-asks on
  reopen. `useTaskOutputStore` installs a session listener, subscribes while mounted, and folds
  frames with the pure `applyTaskOutputFrame` (reset replaces, increments append, `lossy` inserts a
  gap marker, `closed` stops the live dot, length bounded at 128K characters). `TasksPanel`
  shows a "Watch output" / "Show output" toggle on shell and monitor rows when
  `SessionInfo.taskOutputStreamSupported !== false`, and opens the subagent transcript for a
  RUNNING row when the same capability holds (native's `taskId` is the Agent's id, so live frames
  resolve; claude keeps the terminal gate because it only has the finished on-disk read).

## Alternatives considered

- **Push every chunk as a frame.** Simplest to write, but a `yes`-style writer emits thousands of
  chunks per second; without a credit/ACK scheme the WS layer becomes the buffer. 100 ms coalescing
  with a 32 KiB per-frame cap is the smallest design that keeps the tail bounded end to end.
- **Per-channel offset axes.** Cleaner per stream, but the merged view could not be ordered and
  "what did I miss" would have no single answer. One run-level byte axis costs a `bytes` field and
  buys total ordering.
- **Spool to disk for terminal fidelity.** That is the 2026-11-14 architecture's Phase 2; it needs
  journaling, quotas and paging. Neither is required to *watch* a run, which is the gap here.
- **Reuse the `taskOutputV1` greeting flag / the SDK's task-output frames.** Those are the CLI
  path's capability and its decimated post-hoc read. A native run's bytes never travel through the
  SDK, so a new wire kind was the honest option.
- **A separate `TaskOutputSource` adapter wired through `attachWebSocket` deps.** It would have
  added a deps parameter and a file for a native-only, live-only channel. Delegating straight from
  `SessionManager.subscribeTaskOutput` to the handle matches every other live subscription.

## Consequences

- One `data`-rate ring per backgroundable run, plus a 100 ms timer only while someone is watching.
  A run nobody watches costs the ring writes and nothing else.
- `CappedOutput`'s 30 000-character cap is deliberately unchanged: truncating the live view instead
  would make the model and the user see different results, and the cap's budget is not this
  feature's to change.
- The tail does not survive a restart (`tasksSurviveRestart: false`, and the ring is in-memory);
  reopening a dormant session's panel reports "streaming unavailable" rather than silently showing
  nothing. (Superseded 2026-12-10: the refusal now carries a typed reason and the pane falls back to
  the durable spool, then the capped result — see the spool note's 2026-12-10 section.)
- Phase 2 (spool to disk, exact terminal fidelity, paging) stays open in the 2026-11-14 design.

## Files

- `server/providers/native/task-output-ring.ts` (+ `task-output-ring.test.ts`)
- `shared/task-output.ts`, `shared/ws-protocol.ts`, `shared/session-info.ts`
- `server/providers/native/tools/types.ts`, `tools/bash.ts`, `tools/monitor.ts`
- `server/providers/native/loop.ts`, `task-manager.ts` (+ tests), `native-session.ts`, `native-provider.ts`
- `server/providers/types.ts`, `server/providers/claude/claude-provider.ts`
- `server/session-types.ts`, `server/session-manager.ts`
- `server/frame-bridge.ts` (+ tests), `server/ws-protocol.ts`
- `src/ws-types.ts`, `src/hooks/useWsHub.ts` (+ tests), `src/hooks/useTaskOutputStore.ts` (+ test),
- `src/components/TaskLiveOutput.tsx`, `src/components/TasksPanel.tsx` (+ test), `src/components/Chat.tsx`
- `src/styles/tasks-panel.css`
