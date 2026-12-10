# Agent Note: Native task output spool (bounded on-disk run output + paging)

Status: implemented

## Problem

Phase 1 gave a native background shell / monitor run a live tail, but the tail dies with the process
and is bounded to 256 KiB, so the panel still had two holes:

- a settled run's full output was unreachable. The model-facing terminal result is cut to 30 000
  characters by `capToolText` (25 000 head + 5 000 tail), and `GET …/tasks/:taskId/result` can only
  page *that capped string*. A `npm test` run that printed 400 KB has its failure in the middle,
  permanently out of both the model's and the user's view.
- nothing survived a restart or a dormant session. Reopening the panel after a restart showed
  "streaming unavailable" and no text at all.

## Decision

Spec: `docs/superpowers/specs/2026-11-29-native-task-output-phase2-design.md` (Phase 2).

Once a shell / monitor run is *backgrounded*, native mirrors its byte stream to a bounded spool on
disk and the panel reads it backwards in byte-window pages. The model-facing result is untouched —
`TaskOutput`'s model-side cursor stays Phase 3 (it needs a ledger and an eviction-bandwidth budget
this feature does not have).

- **Store** (`server/task-output-store.ts`, `shared/task-output.ts`). Layout
  `<stateDir>/task-outputs/<sessionId>/<taskId>/<15-digit zero-padded at>.jsonl` + `meta.json`; each
  line is `{"at","c","n","t"}` — the same decoded chunk the ring holds, `at` on the same run-level
  raw-byte axis. Segments are append-only and never rewritten: a rollover at 1 MiB starts a new file,
  and the per-run cap (16 MiB) deletes the oldest segment, so nothing is ever rewritten in place.
  Per-session cap 64 MiB evicts whole run directories, oldest-`finalizedAt` first, and only runs with
  a closed `meta.json` are candidates — an active run may exceed the session budget rather than have
  its live writer's files deleted underneath it. Ids are validated against `^[A-Za-z0-9_-]{1,128}$`
  and rejected, never sanitized. Writes are serialized per run and batched by the recorder; a write
  failure stops the writer and lands the error in `meta.json` instead of throwing into the tool.
- **Recorder** (`server/providers/native/task-output-recorder.ts`). `push(channel, bytes)` is
  synchronous and shares the run's decoder per channel, so a code point split across the detach seam
  survives. Before detach everything is buffered in memory and only the newest 256 KiB is kept (zero
  disk I/O for a fast foreground command); `startDurable()` hands the buffer to a 100 ms flusher and
  opens the writer lazily on the first flush; `finalize()` drains the decoders into a zero-byte tail
  record (`at === nextAt`) so the spool's `total` is exact, flushes, and writes `meta.json` with the
  exit code and the dropped-byte count. A run that settles while still buffered writes nothing: its
  "output" is the tool result the model already got.
- **Lifecycle** (`task-manager.ts`). A recorder exists only for `taskType !== 'subagent'` and only
  when a spool port is injected; `pushOutput` feeds ring and recorder; `detach()` calls
  `startDurable()`; settle is async — `exitCode` onto the record, close the ring, `await
  recorder.finalize({ exitCode })`, then the notification frame (which now carries `exitCode`); the
  50-record terminal cap also removes the run's directory.
- **exitCode end to end.** `ToolOutcome.exitCode?`, `bash.ts` passes `code ?? -1` from
  `child.on('close')` (a timeout / abort / spawn error passes none), `task/notification` gains
  `exitCode`, the host adapter projects it as `exit_code`, and `applyTaskEvent` folds it onto
  `TaskRecordUi.exitCode` — `Number.isFinite`-guarded, so a later frame without a code keeps the
  last known one rather than erasing it.
- **Read path.** `GET /sessions/:id/tasks/:taskId/output?before=&bytes=&runId=` →
  `TaskOutputRead`. Identity rules are shared with the result reader (`resolveTaskRecord`): unknown
  session or task 404, a named `runId` that does not match 409, and a dormant session answers from
  disk and is never resumed. `before` is the exclusive upper bound (default `total`); the store picks
  the newest window that fits `bytes` (≤512 KiB) and ≤2048 records, so a page is always the tail of
  the requested range — walking backwards is `before = pageStart`. `before > total` answers the
  newest window instead of an empty page: the spool legitimately trails the ring by the recorder's
  flush latency, and an empty page would strand a pane that is already at the live edge.
- **Retention / cleanup.** `session-manager` owns one store over `SessionStore.getDir()` and injects
  it through `DefaultProvidersOptions → NativeProvider → NativeSession`, which builds the port
  (`openWriter(taskId)` / `removeRun(taskId)`). `discard`, permanent delete and `clear` remove the
  session directory; `spawn` calls `revive(id)` so a reused id is not tombstoned; the first read of a
  session calls `reconcile(ids)` once — the authoritative live-or-sidecar id set — which is the only
  place a sidecar capped while the process was down gets swept.
- **Client.** `useTaskOutputStore` holds chunks, not a string: an `at` gap has to stay visible as a
  marker, and a page prepended from the spool must not be rewritten by later increments.
  `applyTaskOutputFrame` keeps spool-paged history *below* a reset's `earliest` and appends the ring
  snapshot over it with coverage dedupe; `applyTaskOutputPage` accepts a page only whole, prepends
  only chunks that end at or before `headAt`, and refuses a page that would cross the 1 MiB render
  cap (`capReached`) instead of truncating a page the reader picked. `renderTaskOutput` folds the
  chunks with a `…[output gap]…` marker wherever `at` is discontinuous. `TaskOutputPane` (new,
  replaces `TaskLiveOutput`) renders an `exit N` chip, the live dot, `Load earlier` (only when
  `headAt > 0` and neither exhausted nor capped), the empty state, and four notes: head dropped at
  the render cap, run start pruned, pane cap reached, spool write error. `TasksPanel` treats a shell
  lane's pane as the row's output surface on native — the capped result toggle is dropped there
  (the model already has that string in the transcript's completion injection) and the toggle reads
  `Watch output` / `Show output`.

## Alternatives considered

- **Write every byte for every run, foreground included.** One code path, but a foreground `npm test`
  already returns its (capped) result to the model and nothing can read the spool until a detach, so
  the disk writes buy nothing and cost a chatty command's entire output on every run.
- **Rewrite segments to trim the head.** A single growing file would need in-place truncation, which
  fights concurrent appends and makes a crash mid-truncate ambiguous. Append-only segments delete
  cleanly and a torn tail is already tolerated (`decodeSegment` cuts at the last newline).
- **Account the caps in raw `n` bytes** (as the spec first said). File bytes are the only number the
  disk actually spends: JSON envelope overhead is real, and the budget exists to bound disk use, not
  the byte span.
- **A `runId` field on the page.** The guard belongs to the read (where the record is known); echoing
  it in every page would invite the client to compare a value the store never owned.
- **Model-side `TaskOutput` cursor now.** That is the 2026-11-14 Phase 3: it needs a process-wide
  ledger and an eviction bandwidth budget, and a cursor into a spool that may evict its target
  silently is worse than the honest 30 000-char cap.
- **Deleting a session's spool synchronously on `clear`.** `clear` respawns the same id immediately;
  `void removeSession` plus `revive` keeps the call off the respawn path while the tombstone stops
  a late writer from recreating files.

## Consequences

- Disk use is bounded per session (64 MiB) and per run (16 MiB), and only backgrounded shell /
  monitor runs write at all. The 100 ms flush means a page can trail the live tail by one batch;
  `before > total` answering the newest window is what keeps that invisible to the reader.
- `~/.claude-react-web/task-outputs` grows on every background command and shrinks only via the
  caps, the record cap, session delete and the once-per-session reconcile. There is no global ledger
  yet — Phase 3's job.
- A run killed mid-write leaves a segment with a possibly torn last line; reads tolerate it and the
  missing `meta.json` reads as `complete: false`, which is the honest state.
- The pane can hold 1 MiB of `<pre>`; paging further back requires dropping what is on screen, which
  the pane refuses rather than doing silently (`Older output not loaded — the pane keeps 1 MiB`).
- The model still sees 30 000 characters. A user can now read the rest; the model cannot ask for it
  until Phase 3.

## Follow-up (2026-11-30): the adapter never forwarded subscribeTaskOutput

Live verification of the pane surfaced that EVERY native subscribe answered
"task output streaming unavailable for this session": `NativeSession`
implements `subscribeTaskOutput` and `SessionManager` calls
`handle.subscribeTaskOutput?.(...)`, but `wrapNativeCore` never copied the
method onto the handle and `NativeSessionCore` never declared it — the
optional-chain silently read undefined. The frame-bridge tests mock the
manager surface, so the gap was invisible to them. Fix: declare the method
on the core contract (neutral `shared/task-output` delta type) and forward
it in the adapter beside `stopTask`. Lesson recorded: an optional handle
method needs a wiring pin at the adapter, not just provider-side tests.

## Consequence (2026-12-10): a refused live subscribe explains itself and falls back

A restarted server keeps the Tasks panel roster (the `task-results` sidecar) but
not the native run record the byte lane lives on, so opening a row's output pane
answered one prose sentence — "task output streaming unavailable for this
session" — that blamed the session for every miss (dormant session, missing run
record, provider without a lane) and left the client showing `live` +
"waiting for output".

- **Typed refusal.** `SessionBroadcaster.subscribeTaskOutput` returns
  `TaskOutputStreamResult` (`subscribed` | `unavailable` carrying
  `session-dormant`, `task-not-live` or `unsupported`); the frame bridge echoes
  the reason and the taskId on the `error` frame (`WsError.taskId` /
  `WsError.reason`). Unknown session ids remain HTTP 404s.
- **Fallback chain.** On a refusal the pane stops claiming liveness and walks
  the two surviving sources: `GET …/tasks/:taskId/output` (this note's spool,
  which already served dormant sessions), then `GET …/tasks/:taskId/result`
  (the capped model-facing body in the sidecar). The spool page keeps
  "Load earlier" working; the result fallback renders one capped body with a
  provenance note; when neither exists the pane states the refusal reason in
  the user's language.
- **Session band.** The session synchronizer ignores `error` frames that carry
  a `taskId` — a channel-scoped refusal is the pane's to explain, and it must
  not force `replayReady` for a transcript channel that never failed.

Consequence: a refused channel reaches the same text a dormant read would, and
the "live / waiting" contradiction is gone. The sweep of old spool run
directories observed while investigating this (a session directory survives
while its run directories vanish) is a separate retention question and is not
addressed here.

## Files

- `server/task-output-store.ts` (+ `task-output-store.test.ts`)
- `server/providers/native/task-output-recorder.ts` (+ `task-output-recorder.test.ts`)
- `server/providers/native/task-manager.ts` (+ test), `tools/types.ts`, `tools/bash.ts`
- `server/providers/native/vocabulary/live-frame.ts`, `server/providers/native-host-frame-adapter.ts`
- `server/providers/native/native-session.ts`, `native-provider.ts`, `server/providers/default-providers.ts`
- `server/session-manager.ts` (+ test), `server/session-pump.ts` (+ test), `server/routes/sessions.ts`
- `shared/task-output.ts`, `shared/tasks.ts`
- `src/hooks/useTaskOutputStore.ts` (+ rewritten test), `src/components/TaskOutputPane.tsx`,
  `src/components/TasksPanel.tsx` (+ test), `src/styles/tasks-panel.css`
- `docs/superpowers/specs/2026-11-29-native-task-output-phase2-design.md`
