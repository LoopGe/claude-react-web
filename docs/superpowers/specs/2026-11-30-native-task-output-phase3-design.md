# Native provider task output (Phase 3) — a model-facing read cursor

Date: 2026-11-30
Status: implemented
Owner: native provider
Related: `2026-11-29-native-task-output-phase2-design.md` (Phase 2, implemented),
`2026-11-29-native-task-live-output-design.md` (Phase 1, implemented),
`2026-11-14-task-output-architecture-design.md` (the full model this is a
subset of)

## Intent

Phases 1 and 2 made a run's output *visible*: a live tail while it runs, and a
bounded on-disk spool the Tasks panel pages through afterwards. The model still
sees only the 30 000-character head+tail string the Bash tool handed it.

That is the wrong split for the case that motivates all of this: a background
`npm test` / `cargo build` prints 400 KB, fails somewhere in the middle, and
the model gets 25 000 characters of irrelevant head, 5 000 characters of tail,
and a `...[truncated]...` marker that names no way to read the rest. The user
can now read it; the model — the one that has to fix the failure — cannot.

Phase 3 gives the model a **cursor into the same spool**: `TaskOutput` gains
an explicit byte offset and returns a bounded forward window, so a completed
background run's full output is readable a page at a time instead of
permanently cut at 30 000 characters. It changes no storage, no cap and no
roster: only the tool's schema, one read shape on the store, and the guidance
that teaches the model how to use it.

## Current state

- `server/providers/native/tools/task-output.ts` — the native `TaskOutput`
  tool: `{task_id, block?, timeout?}` → `NativeTaskManager.output(...)`.
  `offset`/`limit` do not exist.
- `server/providers/native/task-manager.ts:337` — `output()`: unknown task →
  `Unknown or expired task`; live + `block !== true` → the "still running,
  don't poll" sentence; live + block → a waiter; terminal →
  `terminalOutcome()` (`Task <id> completed.\n` + `record.outcome.text`).
- `record.outcome.text` is the **capped** string: `bash.ts` settles with
  `capToolText(...)` (`process-output.ts:9-10`, 25 000 + 5 000 chars). The
  full bytes exist only in the spool, written by the Phase 2 recorder.
- `server/task-output-store.ts` — `read(sessionId, taskId, {before?, bytes?})`
  returns the newest window *below* `before` (`TaskOutputPage`). There is no
  forward read: `pageStart` is the first returned `at`, and the type is
  explicitly "ascending, each `at` below `before`".
- `TaskOutputSpoolPort` (`task-manager.ts`) exposes only `openWriter` /
  `removeRun`; a session-scoped read is not wired to the manager.
- The per-run directory is keyed by `(sessionId, taskId)` and a writer starts
  its segment enumeration at `at = 0` regardless of what is already on disk.
  A task id that runs twice in one session (a resumed monitor, a replayed
  tool call after `worker_restart`) therefore appends **into the previous
  run's segment**, mixing two runs' bytes on one offset axis. Phase 2 never
  noticed because the pane only ever showed the newest tail; a cursor makes it
  visible immediately.

## Goals

- A terminal background **shell / monitor** run answers `TaskOutput` with a
  forward window from an explicit raw byte offset, on the same `at` axis the
  panel already uses, bounded per call so paging cannot blow the context.
- The default reply (no offset) stays what it is today — the capped result —
  but gains one line naming the full length and the call that reads it, so the
  `...[truncated]...` marker stops being a dead end.
- A page states its own bounds: `from`/`to`, `total`, `earliest`, and whether
  the head was pruned; bytes the spool dropped *inside* the window are marked
  in the text, not silently spliced.
- A re-run of the same task id starts a clean spool (`at` restart at 0, no
  mixed segments), so "the output of task X" always means the run the id names
  now.
- Everything degrades to today's behaviour: no spool (foreground run, disabled
  store, evicted run) → the capped result and one sentence saying why.

## Non-goals

- **No claude-host bridge.** The claude provider's `TaskOutput` is the CLI's
  own tool, backed by the CLI's own artifact and its own 8 KiB read. Shadowing
  a built-in CLI tool name to serve a native-shaped cursor is not a capability
  the SDK host-tool surface offers; parity there needs an upstream surface.
  Recorded as a follow-up, not smuggled into this phase.
- **No semantic lane.** The cursor reads the raw-text spool. Subagent reports,
  workflow results and forked-skill output stay on their existing channels.
- **No raising of the caps.** 16 MiB/run and 64 MiB/session stay; paging makes
  them sufficient for reading. The process-wide ledger and the
  eviction-bandwidth budget belong to the full architecture.
- **No backward cursor.** The model pages forward (head → tail); a "read the
  last N bytes" ask is already answered by the capped tail it was handed, and
  backward reads remain the panel's HTTP route.
- **No transcript injection.** Reading is pull-only. Nothing about a page
  enters the task roster, the message ring or the sidecar.
- **No polling surface.** The anti-poll contract does not move: no `block`
  changes, no watch mode, no "call again when it grows".

## Design

### A. Store: a forward read, and a clean start per run

`TaskOutputStore.readFrom(sessionId, taskId, { from, bytes })` answers a
`TaskOutputSlice`:

```ts
interface TaskOutputSlice {
  available: true
  taskId: string
  earliest: number     // first retained `at`
  total: number        // next unassigned `at`
  from: number         // requested start, clamped up to `earliest`
  nextAt: number       // `at` after the last returned span; == from when empty
  chunks: TaskOutputChunk[]
  pruned: boolean      // requested `from` was below `earliest`
  cursorAhead: boolean // requested `from` was past `total`
  complete: boolean    // the run finalized (meta.closed)
  exitCode?: number
  droppedBytes?: number
  error?: string
}
```

- Assembly mirrors the backward page: select segments overlapping
  `[from, from + bytes)`, decode with the same last-newline cut, filter records
  whose span starts at or after `from` and before the budget, and keep the
  window that fits (at least one chunk). Chunk boundaries are the spool's own
  (≤4 KiB merged), so a page never splits a record.
- `from < earliest` is `pruned: true` with the window starting at `earliest`
  — the honest answer for a pruned head, never an error, and `from` reports the
  clamped start so the model knows where it actually landed.
- `from > total` is `cursorAhead: true` with an empty window. This is
  deliberately *unlike* the Phase 2 backward rule (which serves the newest
  window when `before` is past `total`): there a spool trailing the ring must
  not strand a pane already at the live edge, here an explicit cursor must not
  be silently relocated. The model gets "you asked past the end; the end is
  `total`".
- `from === total`, or an empty retained window, answers `chunks: []`,
  `nextAt === from`, `complete` from meta. No special case.
- No run directory → `available: false` / `reason: 'none'`, same as the
  backward read (never spooled, disabled store, or evicted).
- **Clean start**: the writer wipes a *closed* previous spool before its first
  segment lands. In `TaskOutputRunWriter.openSegment`, when
  `this.segments.length === 0`, list the run directory; if it holds any
  segment file or a `meta.json`, `rm -rf` it first. A live (meta-less) run dir
  is left alone — only one recorder owns a task at a time, so a live dir there
  means a bug, not a predecessor. This runs once per durable run, only for a
  re-used task id, and is what keeps `at` a single run's axis.

### B. Unreadable pages, and what the tool says

The tool never throws on storage trouble. The mapping:

| store answer | tool reply |
| --- | --- |
| `available: false` | `Output for task <id> is no longer retained. Its capped result is above.` (not an error) |
| `cursorAhead: true` | `offset <from> is past the end of this run (<total> bytes).` + how to start over |
| `pruned: true` | the page, prefixed with `The first <earliest> bytes were dropped to keep the run bounded.` |
| `error` set | the page, with `A spool write error stopped this run's recording: <error>.` |
| `chunks: []`, `complete` | `No more output from byte <from> (run complete).` |

Every page carries a fixed footer so the model can continue without arithmetic
it cannot do: `[task-output <n> bytes shown: bytes <from>–<nextAt> of <total>]`
plus, when `nextAt < total`, `Continue with offset=<nextAt>.`

### C. Tool schema: `offset`, `limit`, and one line in the default reply

`TaskOutput` input becomes `{task_id, block?, timeout?, offset?, limit?}`.

- No `offset` → today's behaviour byte-for-byte (capped result / running
  sentence / waiter), plus, **only** for a terminal shell/monitor run whose
  spool has more bytes than the capped string could carry, one extra line:
  `Full output is <total> bytes; read it with offset=0.` Detecting it costs one
  store read of the terminal facts, and it is skipped when the store is
  disabled.
- `offset` present → `TaskOutputManager.output` returns the forward slice
  instead of `terminalOutcome`. `block`/`timeout` still apply (they decide
  *when*); a blocking call that returns terminal then serves the page.
- `limit` (raw bytes, default `TASK_OUTPUT_MODEL_PAGE_BYTES = 8 KiB`, clamped
  to `[1, TASK_OUTPUT_MODEL_PAGE_MAX_BYTES = 32 KiB]`). One default page is
  ~2k tokens; the max page is ~8k. The cap is what makes "read the whole
  output" a decision the model makes repeatedly rather than one call that
  consumes the context.
- A page is returned as tool result text: header line (`Task <id> completed,
  exit <n>.` when known), the rendered chunks, the footer from §B. The page
  budget (≤32 KiB, +at most one 4 KiB record) **is** the bound: `capToolText`
  is deliberately not applied, because re-capping a 25 000-character head onto
  a requested 32 KiB page would cut the very region that was asked for.
- `isError` stays false for every readable page; only an abort is an error.

### D. Shared render fold

The gap marker (`\n…[output gap]…\n`) currently lives in the client hook
(`src/hooks/useTaskOutputStore.ts`). Move the fold to
`shared/task-output.ts` as `renderTaskOutputChunks(chunks)` and have both the
pane and the tool use it, so a page the model reads and a page the user sees
mark a hole identically. The client keeps its own state machine; only the fold
and the marker move.

### E. Wiring

- `TaskOutputSpoolPort` gains one member,
  `readFrom(taskId, opts: {from: number; bytes: number}): Promise<TaskOutputSlice | TaskOutputUnavailable>`,
  and the session injects `spoolStore.readFrom(opts.id, taskId, …)`. The
  backward read stays where it is (the REST route's concern); the manager
  never calls it.
- `NativeTaskManager.output()` keeps its signature; the `offset` branch is
  added inside it (it already returns a promise and already holds the record).
  The manager needs no session id — the port is session-scoped.
- `NativeSession` builds both port members from the one store instance
  (`session-manager.ts` already constructs it and passes it down).

### F. Guidance

`TASK_OUTPUT_GUIDANCE` gains (and keeps its existing anti-poll gate):

> A finished background run's full output is available past the
> `...[truncated]...` marker of its result: call TaskOutput with `offset` to
> read a bounded page, then `offset=<footer's next offset>` to continue. Read
> the region that matters — the failed test, the compiler error — not the
> whole run.

`TASK_OUTPUT_SECTION` (`native-provider.ts`, order 82) already carries that
constant; the tool description gains the two new fields' one-liners.

## Constraints

- **The model's context is the budget.** Default page 8 KiB raw; max 32 KiB;
  no call may return more. The capped-result default is unchanged so existing
  turns cost exactly what they cost today.
- **No roster/transcript writes.** A page is tool-result text only; nothing
  enters `session.tasks`, `tasks-snapshot`, the ring or the sidecar.
- **The producer is still never blocked.** Reads are HTTP-free local file
  reads on the request path; the recorder is untouched.
- **Storage stays as Phase 2 left it** (caps, segment size, retention,
  eviction, reconcile). Only a forward reader and the clean-start wipe are new.
- **Degrade, never throw**: a missing/disabled/evicted spool answers with a
  sentence, and `TaskOutput` still works exactly as it does today.
- No new dependency; no hardcoded colours (no CSS changes expected).

## Decisions made here

1. **Native only; claude parity deferred.** The CLI's `TaskOutput` is the
   CLI's tool with the CLI's artifact. Serving a native-shaped cursor there
   would mean shadowing a built-in tool name through a host surface that does
   not exist yet; the phase stays honest about the gap instead of shipping a
   half-parity behind a different name.
2. **Opt-in paging, never automatic.** Returning more than 30 000 characters
   by default would raise every background task's context cost for the rare
   case. The default reply names the way in; the model pays only when it reads.
3. **Forward only.** The natural cursor direction for "the middle was cut out
   of what I was given" is head→tail; the tail is already in hand and backward
   paging stays the panel's concern.
4. **`from > total` is empty, not relocated.** See §A — an explicit cursor
   that silently lands somewhere else is the kind of quiet lie the model
   cannot detect, unlike a pane.
5. **Run identity = the task id, latest run wins.** No `runId` parameter: the
   spool is per task and a new run wipes the closed predecessor, so what the
   model reads is what the id names now. A stale page the model already
   fetched is a stale fact like any other tool result.
6. **Page budget over completeness.** 8 KiB default, 32 KiB max, marked gaps
   inside the page. If a region is bigger than the cap, the model pages again —
   that is cheaper than one call that owns a fifth of the context window and
   more honest than a silently trimmed page.
7. **Caps unchanged.** Paging removes the *reason* to raise 16/64 MiB; a
   process-wide ledger is a different problem (admission across sessions) and
   waits for the architecture phase.
8. **One fold for both readers.** The gap marker is a property of the byte
   axis, not of a React hook; moving it to `shared/` prevents the tool's pages
   and the pane's pages from drifting apart.

## Settled during implementation

- **No locator line for a running run.** Its "result" is not in hand yet (the notification will
  carry it), and the page itself is the way to look at bytes while it streams. Only a *terminal*
  run whose capped text carries the truncation marker gets the line.
- **8 KiB default page.** 32 KiB stays the ceiling; 8 KiB is ~2k tokens and the common read (one
  failing test's neighbourhood) fits in one page.
- **Footer shape**: `[bytes <from>–<nextAt> of <total>; continue with offset=<nextAt>]`, or
  `; end of output` / `; end so far` when there is nothing further. En dash, no `[a, b)`.
- **No `earliest` in the page header.** It appears only in the pruned sentence and inside the range
  when the cursor was clamped, so a page that lost nothing stays short.
- **A subagent keeps answering its report.** It has no byte lane, so an `offset` read there answers
  the "no longer retained" sentence like any run with no spool.
- **`TaskOutputSpoolPort.readFrom` / `facts` are optional.** Phase-1/2 fixtures construct ports with
  only `openWriter`/`removeRun`; the tool degrades to the capped result when the store is absent.
- **No `native-session.test.ts` port case.** The four-line port wiring is type-checked against
  `TaskOutputSpoolPort` (a typo is an excess-property error) and exercised end-to-end by the
  manager tests over a real `TaskOutputStore`; a native-session fixture would need a live provider
  to prove the same object identity.

## Deviations found while building

- The predecessor wipe drops **any** segment or `meta.json` under the run directory, not only a
  closed one: a crash leaves segments behind without a `meta.json`, and that partial run must not be
  blended into the new one either. One writer owns the directory at a time, so anything pre-existing
  is a predecessor.
- The locator line is gated on `TRUNCATION_MARK` **and** `text.length > HEAD_CHARS + TAIL_CHARS`,
  not on a byte comparison — the marker is the fact "this result was trimmed", and the length guard
  drops the false positive where the command merely printed the marker.
- A page can exceed the requested budget by one chunk: the spool never splits a record, and a
  straddling chunk at an arbitrary `from` has to be included whole. The constant's doc records it.
- `TASK_OUTPUT_PAGE_MAX_CHUNKS` doubles as the model page's record backstop.

## Test plan

- `task-output-store.test.ts`: `readFrom` returns an ascending window from an
  arbitrary `from`; a page never splits a record; `from < earliest` → clamped
  `pruned` page; `from > total` → empty + `cursorAhead`; `from === total` →
  empty; budget clamp and 2048-record backstop; a second durable run of the
  same task id wipes the closed predecessor (first chunk at `at = 0`, only one
  segment present).
- `task-manager.test.ts`: `output()` with `offset` serves a page from the
  spool (real store fixture, same foreground→detach→settle path Phase 2
  added); `offset` on a run with no spool answers the retained-failure
  sentence; `offset` past `total` answers the past-the-end sentence; the
  default terminal reply carries the "full output is N bytes" line exactly
  when the spool has more than the capped string; a subagent keeps answering
  its report.
- `task-output.test.ts` (tool): schema exposes `offset`/`limit` with the
  documented defaults and no `additionalProperties` holes; the tool forwards
  them untouched.
- `shared` fold: `renderTaskOutputChunks` marks an `at` hole and preserves
  escape sequences (the cases the client test already pins, moved down one
  layer).
- `useTaskOutputStore.test.ts`: unchanged behaviour after the fold moves
  (the module-level marker constant is re-exported, not duplicated).
- `native-session`: covered by type-checking the port against
  `TaskOutputSpoolPort` plus the manager tests over a real store (see
  Settled during implementation).
- Guidance pin: `TASK_OUTPUT_GUIDANCE` is asserted to still forbid polling
  and to mention `offset` (a prose snapshot is not required; the two
  invariants are).
- Regression: with `stateDir` undefined the tool answers exactly as it does
  today (no offset branch, no extra line).

## Files touched

- `shared/task-output.ts` — `TaskOutputSlice`, model page constants,
  `renderTaskOutputChunks` (fold moved here).
- `server/task-output-store.ts` (+ test) — `readFrom`, clean-start wipe.
- `server/providers/native/task-manager.ts` (+ test) — `readFrom` on the port,
  `offset` branch in `output()`, the default reply's line.
- `server/providers/native/tools/task-output.ts` (+ test) — schema, guidance.
- `server/providers/native/native-session.ts` (+ test) — port wiring.
- `src/hooks/useTaskOutputStore.ts` (+ test) — use the shared fold.
- `src/components/TaskOutputPane.tsx` — use the shared fold (no visual change).
- Decision record when implemented:
  `.agents/notes/implemented/feature/2026-11-30-native-task-output-model-cursor.md`.
