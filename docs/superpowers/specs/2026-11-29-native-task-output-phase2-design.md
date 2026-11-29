# Native provider task output (Phase 2) — durable spool + paged read

Date: 2026-11-29
Status: implemented
Owner: native provider
Related: `2026-11-29-native-task-live-output-design.md` (Phase 1, implemented),
`2026-11-14-task-output-architecture-design.md` (the full model this is a
strict subset of)

## Intent

Phase 1 made a *running* shell observable: a 256 KiB in-memory ring, a WS
tail channel, and a panel view that keeps the newest 128 KiB on screen. It
ends where the task ends. The ring lives in the task record, is freed with it,
and the only durable artifact of a finished run is still the 30 000-character
head+tail `CappedOutput` string the model was handed.

Phase 2 makes the whole run readable: every backgrounded **shell / monitor**
run gets an append-only, bounded, on-disk record of its decoded stdout/stderr,
survives a server restart, and the Tasks panel pages through it backwards
from the newest tail. The model-facing result keeps its 30k cap — this phase
is still observation, now with history.

Scope is the next slice of the 2026-11-14 model, not the whole of it: one
bounded raw-text spool per run, a request/response read API over absolute
byte offsets, and a client window that pages into it. Still no journal
manifest with ACK/credit, no display-replacement, no pause/resume, no
semantic lane, no migration of legacy sidecars.

## Current state

The byte stream exists and is thrown away at settle:

- `server/providers/native/tools/bash.ts:107-114` is the only producer: each
  `data` event goes to `CappedOutput` (the model result) and to
  `ctx.onOutput` (Phase 1's ring). Nothing writes to disk.
- `server/providers/native/tools/process-output.ts:9-10` — `HEAD_CHARS =
  25_000`, `TAIL_CHARS = 5_000`; `capToolText` (`bash.ts:22-26`) trims with a
  `...[truncated]...` marker. That trimmed string is the **only** artifact of
  a run that outlives its record.
- `server/providers/native/task-manager.ts:370` `pushOutput` fills the ring;
  `:384` `subscribeOutput`; `:453` `closeOutput`; `:496`
  `pruneTerminalRecords` drops the record — and the ring — past 50 terminals.
  No record ever touches the filesystem.
- `server/providers/native/task-output-ring.ts` — 256 KiB capacity, one
  streaming decoder per channel, absolute run-level byte `at` shared by both
  channels, same-channel chunks merged up to 4 KiB.
- `NativeSession` resolves its state dir at `native-session.ts:455-456`
  (`<stateDir>/native-sessions/<id>/…`); `stateDir` is **undefined** in
  standalone builds and in many unit fixtures, so every new disk path must
  degrade when it is absent.
- Task records already survive restarts: `server/task-result-store.ts`
  persists `<stateDir>/task-results/<sessionId>.json` (capped at
  `MAX_TERMINAL_TASKS = 50`), and hydration refills `session.tasks` on spawn.
  On the native path a record's `result` is exactly the capped model string
  (`capToolText`), so the panel's durable view of a finished run is that
  string and nothing else.
- Terminal read today pages exactly that string: `GET
  /sessions/:id/tasks/:taskId/result` (`server/routes/sessions.ts:784`) →
  `SessionManager.readTaskResult` (`server/session-manager.ts:8286`) →
  `pageTaskResult` (UTF-16 offsets over `record.result`, `shared/tasks.ts:326`).
  It cannot ever show more than the 30k the model received.
- Client: `src/components/TaskLiveOutput.tsx` + `src/hooks/useTaskOutputStore.ts`
  render one capped string (`OUTPUT_CHAR_CAP = 128 KiB`, `:22`) fed by the WS
  `task-output` channel; `TasksPanel.tsx:246` gates the lane on
  `liveOutputSupported`, and `:243` `hasResultBody` keeps a second toggle over
  `TaskResultView` for the capped result.
- Restart: a native run still listed active by the previous process is
  reconciled to `stopped + reason: 'worker_restart'`
  (`server/task-restart-notice.ts:71`). Its process is gone, so only replay is
  possible — which is exactly what a spool makes possible.

## Goals

- A backgrounded shell / monitor run keeps **its whole decoded output** on
  disk, bounded per run and per session, with explicit markers where bytes
  were dropped.
- The Tasks panel can page backwards from the newest tail through the spool:
  a run that printed 2 MB is readable up to the pane's 1 MiB window instead of
  its last 128 KiB, and the pane states plainly where it stopped.
- The spool survives a server restart and a session going dormant; reading it
  never resumes a provider process (same rule as `readTaskResult`).
- An ordinary **foreground** Bash call writes nothing to disk: the spool
  becomes durable only when the run is backgrounded (`run_in_background` or
  Ctrl+B), and it carries the run's pre-detach tail when it does.
- Output text still never enters `session.tasks`, `tasks-snapshot`, the
  message ring, the transcript or the seq sidecar. The roster is byte-for-byte
  what Phase 1 left it as.
- A terminal row can stand on the spool alone: exit code in the header, full
  output in the body, no second "model result" surface next to it on native.

## Non-goals

- **No model-facing cursor.** `TaskOutput` keeps its shape and still returns
  the capped result. A `cursor` / `pages` mode for the model, plus the CLI
  host-bridge parity it implies, is
  [`2026-11-30-native-task-output-phase3-design.md`](./2026-11-30-native-task-output-phase3-design.md).
- **No streaming read protocol.** Paging is `GET` request/response over the
  spool. No ACK, no credit window, no `output` frames, no display reset,
  no pause/resume.
- **No raw-byte fidelity.** The spool stores *decoded text chunks* (§A),
  the same projection the live tail shows. Hex/raw views and encoding
  negotiation stay out (Phase 1 already excluded them).
- **No legacy migration.** The capped `record.result` stays exactly as it is
  on disk; nothing re-reads or rewrites `task-results/*.json`.
- **No per-channel tabs, no follow-the-bottom restructuring** — one merged
  stream, same as Phase 1.
- **No Workflow / subagent byte lane.** Subagents keep the transcript channel.
- **No process-wide disk ledger.** Run and session caps only (§C).
- **No compression, no dedup, no cross-session sharing.**

## Design

### A. Storage: one directory per run, segment files

New `server/task-output-store.ts` owns every disk path. Layout:

```
<stateDir>/task-outputs/<sessionId>/<taskId>/
  000000000000000.jsonl       # segment: first `at` = file's numeric name
  0000000001048576.jsonl
  meta.json                   # written once at finalize (atomic)
```

- **Path safety**: `sessionId` and `taskId` are validated against
  `/^[A-Za-z0-9_-]{1,128}$/` before they become a path segment; anything else
  is treated as "no spool" rather than sanitized (§C).
- **Segment**: append-only, ≤ `TASK_OUTPUT_SEGMENT_BYTES = 1 MiB` of raw span.
  Lexical file order is offset order because the name is the segment's first
  `at`, zero-padded to 15 digits.
- **Record**: one JSON object per line —
  `{"at":<u64>,"c":"stdout"|"stderr","n":<rawBytes>,"t":<decodedText>}`.
  One record per chunk; same-channel neighbours are merged while still in the
  writer's buffer, up to the ring's 4 KiB span, so a byte-at-a-time writer
  does not produce one line per byte.
- **Why JSONL**: a torn last line is a crash artifact, not corruption —
  readers cut at the last `\n` and skip it. Every record carries its own
  `at`, so a gap from a dropped batch is visible from the data itself and
  needs no repair pass.
- **`meta.json`** (`{closed, finalizedAt, exitCode?, droppedBytes?, error?,
  total?, earliest?}`) is written atomically once at finalize. Besides the
  terminal facts it records `total` (the run's final raw length) and
  `earliest` (the first retained `at`), which turns a read on a finalized run
  into an O(1) answer instead of re-deriving both from the last segment. A
  missing meta still reads correctly (derived from segments, `closed` defaults
  false, `exitCode` unknown) — the fields are a cache, not a second source of
  truth.
- **Size accounting**: the caps count **segment file bytes** (`stat` size),
  not the raw span `n`. The budget exists to bound what the session directory
  spends on disk, and the JSONL envelope (offsets, channel names, quotes) is a
  real cost — ~4× on short lines. `n` stays the authoritative byte axis for
  offsets and pages; only the retention arithmetic reads file sizes.

### B. Recorder: buffered while foreground, durable after detach

New `server/providers/native/task-output-recorder.ts`, one per record,
created in `runForeground` and fed by the same `ctx.onOutput` tap that feeds
the ring (`task-manager.ts:370`).

Two modes, one decoder set:

1. **Buffered** (state `foreground`): keep the newest ≤
   `TASK_OUTPUT_PRE_DETACH_BYTES = 256 KiB` of decoded chunks in memory,
   dropping the head exactly like the ring does. **No disk I/O at all** —
   every ordinary foreground Bash call, which is the overwhelming majority,
   pays only bounded RAM and disappears at settle.
2. **Durable** (after `detach`): write the buffered chunks out, then stream
   every further chunk into segment files. Because the recorder owns
   per-channel streaming decoders from the first byte, the handoff is not a
   decode boundary: no character is split and no U+FFFD is minted at the
   switch (unlike a "seed from the ring, start fresh decoders" approach).
   The run directory is created with the **first chunk actually written**, so
   a backgrounded run that prints nothing leaves no empty directory and
   answers `available: false` (the pane falls back to Phase 1's "No output
   was captured").

Lifecycle:

- `detach()` calls `startDurable()` once; `run_in_background: true` reaches
  it through `loop.ts:559`'s `deps.tasks.background(call.id)` before the
  first byte, so it starts in durable mode with an empty buffer.
- `settle()` (`task-manager.ts:243`) calls `finalize(exitCode)`: drain each
  channel's decoder into a zero-byte trailing record at `at === total` (the
  ring's `close()` rule — the leftover text belongs to bytes already counted),
  flush the writer, write `meta.json`, close. A run that settles while still
  buffered is **discarded** — nothing was ever written, so there is nothing
  to clean.
- Writes are batched: flush when ≥ `TASK_OUTPUT_WRITE_BATCH_BYTES = 256 KiB`
  is pending, or on a 100 ms timer (`unref`'d), whichever comes first. Pending
  text is bounded at 512 KiB; past it the **oldest** pending chunk is dropped
  and `droppedBytes` advances — tail fidelity over completeness, and the hole
  is self-describing through `at`. The producer is never awaited and can
  never be blocked by a slow disk.
- A write failure (ENOSPC, revoked directory) marks the recorder `error`,
  stops further writes, and finalizes with `error` in `meta.json`. The live
  tail is unaffected; the pane reports the terminal error instead of pretending
  the history is complete.
- `destroy()`/session teardown already awaits `record.settled`, so a recorder
  cannot outlive its run.

### C. Retention and lifecycle

Caps are named constants in `shared/task-output.ts`:

| constant | value | meaning |
| --- | ---: | --- |
| `TASK_OUTPUT_RUN_BYTES` | 16 MiB | retained file bytes per run |
| `TASK_OUTPUT_SESSION_BYTES` | 64 MiB | retained file bytes per session |
| `TASK_OUTPUT_SEGMENT_BYTES` | 1 MiB | raw span per segment file (rollover) |
| `TASK_OUTPUT_PAGE_BYTES` | 128 KiB | default page budget |
| `TASK_OUTPUT_PAGE_MAX_BYTES` | 512 KiB | max page budget |
| `TASK_OUTPUT_PAGE_MAX_CHUNKS` | 2048 | per-page chunk backstop |

These are deliberately smaller than the 2026-11-14 numbers (64 MiB/run,
256 MiB/session, process ledger). Phase 2 has no process-wide ledger and no
eviction bandwidth budget; a native session on a laptop should not be able to
park half a gigabyte in `~/.claude-react-web` because five chatty watchers
ran. They are constants, so Phase 3 can raise them with the ledger.

Rules:

- **Per run**: after a segment closes, if the run's retained file bytes
  exceed 16 MiB, delete the oldest segments until it fits. The newest segment is
  never deleted, and `total` never regresses — the first retained segment's
  first `at` *is* `earliest`, so a prune is visible as `pruned: true` on the
  next read without any marker row.
- **Per session**: on finalize (debounced), if the session's retained file
  bytes exceed 64 MiB, delete whole run directories oldest-finalized-first. Only finalized
  runs are candidates; an active run can therefore push the session over its
  cap transiently (each run is still bounded by 16 MiB). Deletion is
  `rm -rf` of the run directory — no partial-run surgery.
- **Record prune**: `pruneTerminalRecords` (`task-manager.ts:496`) already
  evicts the 50th-oldest terminal record; that eviction now also removes the
  run directory (fire-and-forget, failures logged).
- **Session delete** joins the three existing sidecar-removal paths
  (`session-manager.ts:3151` discard, `:11230` permanent delete, `:11315`
  clear) so a deleted session leaves no `task-outputs/<sessionId>` behind.
- **Orphans**: no startup scan (the 2026-11-14 rule). Instead the store
  reconciles one session lazily on its first spool touch: `readdir` that
  session's directory and delete any `<taskId>` absent from the session's
  known ids (the live task map, or the `task-results` sidecar when dormant),
  plus a tombstone set so a late write cannot resurrect a just-deleted run.
  This covers the one gap the record-prune hook cannot: a sidecar capped at
  50 terminals while the process was down.
- **stateDir absent** (standalone build, unit fixtures): the store is
  disabled, `startDurable()` no-ops, reads answer `available: false` —
  Phase 1 behaviour exactly, and no new failure mode in existing tests.

### D. Read API

The spool is read-only from the outside; nothing subscribes to it.

```
GET /sessions/:id/tasks/:taskId/output?before=<byte>&bytes=<budget>
```

- `before` (optional): return the newest chunks with `at < before`. Absent =
  start from `total`.
- `bytes` (optional): page budget, clamped to
  `[1, TASK_OUTPUT_PAGE_MAX_BYTES]`, default `TASK_OUTPUT_PAGE_BYTES`.

Response:

```ts
{
  available: true,
  taskId: string,
  earliest: number,     // first retained `at`
  total: number,        // next unassigned `at`
  pageStart: number,    // `at` of the first returned chunk (== before when empty)
  chunks: TaskOutputChunk[],   // ascending, at < before, ≤ page budget
  pruned: boolean,      // earliest > 0: older bytes are gone
  complete: boolean,    // run finalized (meta.closed)
  exitCode?: number,
  droppedBytes?: number,
  error?: string,       // terminal write failure
}
```

- The route accepts an optional `runId` and `readTaskOutput` compares it with
  the resolved record (409 on mismatch). The page deliberately does **not**
  echo it back: the guard lives where the record is known, and a client
  comparing a value the store never owned would only re-derive the same check.
- Identity/lifecycle guards mirror `readTaskResult`: unknown session 404,
  unknown task 404, `runId` mismatch 409. Dormant and slept sessions answer
  from disk and are never resumed; a session deleted mid-read 404s. No run
  directory (nothing was ever backgrounded-with-output, or it was pruned) →
  `available: false` with `reason: 'none'` (the store cannot distinguish
  "never spooled" from "already evicted" — the directory is the only
  evidence), never an error.
- `before > total` (the spool trails the ring by up to one flush interval) is
  **not** an empty page: the newest window is returned with today's
  `pageStart`. An empty page there would strand a pane that is already at the
  live edge, and the client has no way to tell "not written yet" from "gone".
  Reaching the actual start is what answers empty (`exhausted`).
- Page assembly: pick the segments overlapping `[before - budget, before)`,
  read them, cut at the last newline, parse lines, keep records whose `at` is
  below `before` **plus** the zero-byte trailing record at `at === before`
  (it carries the decoder flush for bytes the page already covers — the same
  inclusion rule `TaskOutputRing.readFrom` uses), then keep the newest chunk
  window that fits the byte budget (at least one chunk). If the window is
  intersected by `earliest`, `pruned: true` and the page simply starts later —
  never an error.
- `pageStart` is the continuation cursor for the client's next "load earlier".
  When a page hits the 2048-chunk backstop before the budget, `pageStart`
  still lands on a real chunk, so paging strictly progresses.
- Reading a segment that is being appended can see a torn tail line; the
  reader's last-newline cut makes that a silent skip, not a parse error.
- Retention deletions are `unlink`s of closed segment files; an in-flight read
  holds no lock and simply gets `ENOENT` on a just-collected segment — the
  page then reports the older `earliest` it actually found.

### E. Client: one pane, tail first, pages backwards

`useTaskOutputStore` becomes chunk-based (still one pure fold, still one
hook):

```ts
interface TaskOutputState {
  chunks: TaskOutputChunk[]   // ascending, deduped by `at` coverage
  headAt: number              // at of chunks[0]; a reset's `earliest` when empty
  total: number
  live: boolean
  pruned: boolean             // server bytes below the retained boundary
  truncatedHead: boolean      // live increments forced a head drop at the cap
  capReached: boolean         // a requested page was refused at the cap
  loadingEarlier: boolean
  exhausted: boolean
  error: string | null       // fetch/channel failure, or a page's meta.error
}
```

- `applyTaskOutputFrame(state, delta)` (WS): on `reset`, drop chunks with
  `at >= delta.earliest` and append the snapshot — history loaded from the
  spool survives a reconnect, and the *newest* segment is what gets replaced.
  Increments append with `at`-coverage dedupe (a chunk overlapping bytes the
  client already holds is skipped, never duplicated).
- `applyTaskOutputPage(state, page)`: prepend the page's chunks (all older
  than `headAt`; a chunk straddling `headAt` is skipped, never clipped), update
  `pruned`/`total`, surface `page.error` into `state.error`, clear
  `loadingEarlier`, and set `exhausted` when the page holds nothing older.
  A page whose text would cross the render cap is refused whole (`capReached`).
- `renderTaskOutput(state)` produces the `<pre>` body: chunk texts in order,
  a gap marker wherever `chunk.at` does not continue the previous chunk's
  span (server prune, writer drop, or a reconnect gap), all escape sequences
  preserved, never Markdown.
- `loadEarlier()` fetches `before = headAt`:

  ```ts
  api.get(`/sessions/${id}/tasks/${taskId}/output?before=${headAt}`)
  ```

  One fetch per click/press; no auto-scroll-triggered loop in this phase.
- **Render cap**: `OUTPUT_RENDER_CAP_CHARS = 1 MiB`. Live increments past it
  drop the head (today's behaviour, `truncatedHead` marker); a requested page
  that would cross it is **refused** and sets `capReached`, so a user reading
  history is never silently truncated mid-page. 1 MiB of `<pre>` is the
  practical ceiling for one DOM node; beyond it the spool still has the data
  (Phase 3's paged reader).
- `TaskLiveOutput` is renamed `TaskOutputPane` and grows a small header:
  `exit N` chip when `task.exitCode != null` (muted for 0, danger otherwise),
  the live dot, and `Load earlier` while `!exhausted && !capReached`. Notes
  for `pruned` when the spool is exhausted ("Earlier output was dropped to
  keep the run bounded"), `capReached` ("Older output not loaded — the pane
  keeps 1 MiB"), a live head drop ("The head of this view was dropped to keep
  it bounded"), and `page.error` rendered as-is. Toggling the
  row still mounts/unmounts the pane, so a closed pane holds no chunks.

`TasksPanel.tsx`:

- Copy: the toggle reads `Watch output` while running and `Show output` once
  terminal (Phase 1's `Show tail` underpromised what the pane now shows).
- On **native** rows with a byte lane, the pane replaces the result toggle:
  `hasResultBody = terminal && !hasOutputLane && …`. The model-facing string
  is already in the transcript as the completion injection, so a second
  surface for its truncated copy adds nothing once the full one exists.
  Claude rows are untouched.
- `canViewTranscript` keeps Phase 1's expression.

### F. Supporting change: exit code on the terminal frame

The pane has to replace `TaskResultView` on native shell rows without losing
what that string carried — its `[exit code: N]` line. The native provider
knows the code and currently throws it away into prose:

- `ToolOutcome` (`server/providers/native/tools/types.ts`) gains
  `exitCode?: number`; `bash.ts` sets it from `child.on('close')` (omit on
  timeout/abort/spawn error, where no code exists).
- `TaskRecord` keeps it; the settle path adds `exitCode` to
  `task/notification` (`server/providers/native/vocabulary/live-frame.ts:109`).
- `native-host-frame-adapter.ts:360` projects it as `exit_code`; the fold in
  `session-pump.ts:347` writes it into `TaskRecordUi.exitCode`
  (`shared/tasks.ts`, optional) — persisted by the existing sidecar for free.
- No change to `taskNotificationXml` or to any model-facing text: the prose
  result keeps its `[exit code: N]` marker.
- Monitor has no exit code; a stopped run reports none.

## Constraints

- **Roster neutrality is absolute.** Output text never reaches `session.tasks`,
  `tasks-snapshot`, the message ring, the transcript, or the seq sidecar;
  appending output does not bump `updatedAt`, does not emit `task/progress`,
  does not enter `taskEpoch`. The 8 MB-snapshot incident class stays
  unreachable.
- **The producer is never blocked.** `pushOutput` stays synchronous, bounded,
  and never awaits an observer or a disk write.
- **The model-facing result is unchanged**: `CappedOutput`, `capToolText`,
  `HEAD_CHARS`/`TAIL_CHARS`, and the notification text.
- **No new dependency**; `node:fs/promises` + the existing `writeAtomic`
  helper only. No hardcoded colours — new CSS uses theme variables in both
  themes.
- **Degrade to Phase 1** whenever anything is missing (no stateDir, no spool,
  unknown task, pruned run): the pane still shows the live/capped tail and
  explains what is missing; nothing throws out of the panel.
- Ring and WS channel semantics are frozen; this phase adds a reader, it
  does not change what Phase 1 already ships.

## Decisions made here

1. **Segments, not one append-only file.** Head eviction on a single file
   would mean rewriting it; deleting the oldest of ≤16 segment files is O(1)
   and leaves `total` untouched.
2. **JSONL of decoded chunks, not raw bytes.** A reader then needs no
   decoder state and no code-point boundary scanning at an arbitrary offset,
   and the `at` axis stays identical to Phase 1's (raw bytes), so live frames
   and pages compose without a mapping. The price is no hex view — already
   out of scope.
3. **Durable only after detach.** Foreground Bash calls are the bulk of a
   session's tool traffic; journaling each of them would write every tool
   result to disk for a surface that does not exist. Buffering the newest
   256 KiB until detach keeps pre-detach replay cheap and honest (`pruned`
   when it overflowed).
4. **Backwards-only paging.** The pane always has the newest tail from the
   WS channel, so the only missing direction is "older". `before` + a byte
   budget is one integer cursor, needs no server-side reader state, and is
   idempotent on retry.
5. **HTTP pages, not a second WS channel.** A page is a one-shot, user-driven
   read; request/response avoids a second per-run subscription lifecycle,
   reconnect re-asks, and ref-counting for a view that opens rarely.
6. **1 MiB client render cap.** A `<pre>` of 1 MiB is already the practical
   DOM limit; the cap is what turns "load earlier forever" into a bounded
   action, and the spool keeps the rest for Phase 3.
7. **Exit code moved onto the frame.** Replacing the result pane on native
   rows must not drop the `[exit code: N]` fact, and parsing that marker
   client-side would make `bash.ts`'s prose a wire contract.
8. **Model `TaskOutput` cursor deferred.** It changes a model-facing schema,
   needs its own guidance against "poll the output file", and the CLI half
   needs the SDK host bridge. Phase 2 stays UI-only so it can land fast and
   be reviewed as an observation feature.

## Settled during implementation

- The store owns writes (`TaskOutputRunWriter`); the recorder stays in
  `providers/native/` and feeds it. Retention, path safety and the meta write
  are one concern, and the recorder keeps the decoder/flush policy.
- A segment record keeps `n` (the raw span) — `t`'s decoded length can differ
  from it (a multi-byte code point, an empty chunk at a seam).
- `meta.json` carries `total` and `earliest` (see §A), not only terminal facts.
- `Load earlier` is the only paging affordance; no "jump to start".
- Note copy is as §E, plus the live head-drop note.

## Test plan

- `task-output-store.test.ts` (unit): path validation rejects hostile ids;
  segment rollover at 1 MiB; per-run cap deletes oldest segments and moves
  `earliest` while `total` holds; per-session cap evicts the
  oldest-finalized run only; JSONL round-trip with newlines, quotes, emoji
  and lone surrogates; torn tail line skipped; `meta.json` absent → `complete
  false`; write failure finalizes with `error`.
- `task-output-recorder.test.ts` (unit): buffered mode writes nothing; buffer
  head-drops at 256 KiB; `startDurable()` writes the buffered chunks then
  streams; **no U+FFFD across the handoff** (a codepoint split across the
  switch decodes whole); settle-while-buffered leaves no directory; pending
  overflow drops the oldest batch and counts bytes.
- `read` unit: `before` absent → newest page; window intersect `earliest` →
  `pruned`; `before` past `total` → the newest window (never an empty page,
  so a spool trailing the ring cannot strand the pane); chunk backstop; page
  never splits a line; a failed write (EISDIR on the next segment) finalizes
  with `error` while the segments already written stay readable.
- `session-manager.test.ts`: `readTaskOutput` identity guards (404 unknown
  task, 409 run mismatch), dormant session served without resume, capability
  absent → `available: false`.
- `frame`/pump: native `task/notification` → `TaskRecordUi.exitCode`
  (present, absent, `null`-ish), and the sidecar round-trips it.
- `useTaskOutputStore.test.ts`: reset keeps paged history and replaces the
  live segment; increment dedupe; page prepend; gap marker on an `at` hole;
  1 MiB cap drops the head on increments and refuses pages.
- `TasksPanel.test.tsx`: terminal toggle says `Show output`; `Load earlier`
  appears only when more history exists; the result toggle is gone on a
  native shell row and still present on a claude one; exit-code chip renders;
  claude/native gating unchanged from Phase 1.
- Manager-level coverage instead of a native e2e (none added in this phase):
  `task-manager.test.ts` drives a real store through
  foreground→detach→settle, and asserts a foreground or subagent run leaves no
  directory, `exitCode` rides the notification, and the record cap deletes the
  run directory. Dormancy is covered at the `SessionManager` level (read from
  disk after shutdown, `resume` never called) rather than by a restart e2e.
- Regression: with `stateDir` undefined the whole feature is inert — Phase 1
  tests must pass unmodified except where the pane/store contract changed.

## Files touched

- `shared/task-output.ts` — spool/page constants, `TaskOutputPage`.
- `shared/tasks.ts` — `TaskRecordUi.exitCode`.
- `server/task-output-store.ts` (new) + test — paths, segments, retention,
  reads, orphan reconcile.
- `server/providers/native/task-output-recorder.ts` (new) + test.
- `server/providers/native/task-manager.ts` — recorder lifecycle
  (`detach`/settle/prune), `exitCode` on the notification frame.
- `server/providers/native/tools/types.ts`, `tools/bash.ts` — `exitCode`.
- `server/providers/native/vocabulary/live-frame.ts` —
  `task/notification.exitCode`.
- `server/providers/native-host-frame-adapter.ts` — `exit_code` projection.
- `server/session-pump.ts` — fold `exit_code` into the task record.
- `server/providers/native/native-session.ts` — give the manager its spool
  root (or the store instance).
- `server/session-manager.ts` — own the store, `readTaskOutput`, wire the
  three removal paths.
- `server/routes/sessions.ts` — `GET …/tasks/:taskId/output`.
- `src/hooks/useTaskOutputStore.ts` (+ test) — chunk state, `loadEarlier`,
  render fold.
- `src/components/TaskOutputPane.tsx` (replaces `TaskLiveOutput.tsx`) —
  header, paging, notes.
- `src/components/TasksPanel.tsx` (+ test) — copy, result-toggle replacement.
- `src/styles/tasks-panel.css` — pane header + notes.
- Decision record when implemented:
  `.agents/notes/implemented/feature/2026-11-29-native-task-output-spool.md`.
