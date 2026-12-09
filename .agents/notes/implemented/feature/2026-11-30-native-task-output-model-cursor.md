# Agent Note: Native task output — a model-facing read cursor (Phase 3)

Status: implemented

## Problem

Phases 1 and 2 made a run's output observable: a live tail while it runs, and a bounded on-disk
spool the Tasks panel pages through afterwards. The model still got only what `capToolText` left it
— 25 000 head characters, a `...[truncated]...` marker, 5 000 tail characters — and the marker
named no way to read the rest. For the case this whole feature was built for (a background
`npm test` that fails somewhere in the middle of 400 KB), the user could read the failure and the
model, which has to fix it, could not.

Two facts decided the shape: the spool is the **only** complete copy (`bash.ts` caps at settle, so
`record.result` is already truncated), and that spool could only be read *backwards* from a `before`
bound — there was no read that starts at a byte offset and walks forward.

## Decision

Spec: `docs/superpowers/specs/2026-11-30-native-task-output-phase3-design.md`.

`TaskOutput` gains `offset`/`limit`; with an offset it answers a bounded **forward page** of the
run's spool instead of the capped result. Nothing else about the tool changes: the cursor decides what, never when
(the `block`/`timeout` wait was later removed, see
[background ack anti-poll](../bug-fix/2026-11-29-native-background-ack-anti-poll.md)); a run with no spool still answers the capped result plus one
sentence saying why.

- **Forward read** (`TaskOutputStore.readFrom` → `TaskOutputSlice`). `from` is a raw-byte offset on
  the same `at` axis the panel uses; the page runs forward while it fits the budget, always keeping
  at least one chunk, and each page reports `from`/`nextAt`/`total`/`earliest`. A record straddling
  the requested offset is included whole — its text is already decoded, so clipping it would lose
  bytes the caller asked for — and `from` then reports the page's real start.
- **A named cursor is never relocated.** `from < earliest` answers `pruned` with the cursor clamped
  up to `earliest`; `from > total` answers an empty `cursorAhead` slice. This is deliberately unlike
  the panel's backward read, where `before > total` serves the newest window: a pane at the live
  edge must not be stranded, but a model that asked for a specific offset must not be quietly moved
  somewhere else.
- **Page budget** (`TASK_OUTPUT_MODEL_PAGE_BYTES` 8 KiB default, `TASK_OUTPUT_MODEL_PAGE_MAX_BYTES`
  32 KiB ceiling). A page is re-sent on every later turn, so the default is ~2k tokens and the
  ceiling ~8k; paging a large run is a repeated decision, not one call that owns the context. The
  store clamps both ends (`clampModelBudget`), so a hostile `limit` can neither return nothing nor
  a huge page.
- **The default reply stays byte-identical** except for one line, added only when the capped text
  actually carries `TRUNCATION_MARK` and the spool holds bytes: `Full output is N bytes: call
  TaskOutput with task_id="…" offset=0 to read it (8 KiB per page).` A run that never truncated, a
  subagent (no byte lane) and a run with no spool gain nothing. `TRUNCATION_MARK` moved into
  `tools/process-output.ts` so `capToolText` and `CappedOutput` no longer hardcode the string the
  manager has to recognise.
- **Run identity fix.** The writer now wipes a predecessor run directory before its first segment
  lands. Previously a re-used task id (a resumed monitor, a replayed tool call after a respawn)
  appended into the *previous* run's `000000000000000.jsonl`, duplicating `at` and blending two runs
  on one axis. Phase 2 only ever showed the newest tail, so nothing noticed; a cursor would have
  read the blend directly. Any segment or `meta.json` already under the directory is a predecessor
  — one writer owns the directory at a time — so it is dropped, closed or crash-artifact alike.
- **Seal before answering.** Settle now finalizes the recorder *before* resolving blocking output
  waiters (Phase 2 resolved them first), and a terminal `output()` awaits `record.settled`. Both
  close the same tiny window: `state` flips to `terminal` before the spool's last flush lands, and a
  page read in that window would be missing the tail.
- **Shared fold.** `TASK_OUTPUT_GAP_MARK` and `renderTaskOutputChunks` moved to
  `shared/task-output.ts`; the Tasks pane delegates (`renderTaskOutput` stays as the pane's name)
  so a model page and a user page mark a hole identically. A page does **not** go through
  `capToolText`: 8–32 KiB is already bounded, and re-capping would cut the region that was asked for.
- **Wiring.** `TaskOutputSpoolPort` gained optional `readFrom`/`facts`; `NativeSession` builds them
  from the one session-scoped store. Optional so every Phase-1/2 fixture keeps working with no
  spool. `NativeTaskManager.output()` is async now (it awaits the seal), with the same unknown /
  running / terminal answers.
- **Guidance.** `TASK_OUTPUT_GUIDANCE` keeps its anti-poll gate and gains the paging sentence:
  read the region that matters, not the whole run. `offset` decides what, never when.

## Alternatives considered

- **Raise the cap / return more by default.** Every background task would pay the tokens for the
  rare case, and the read would still be unfinishable past the new cap. Opt-in paging costs the
  model one call when it actually needs the bytes.
- **Ask for the tail (`from = total - N`).** The capped result already ends with the tail; the
  region the model lacks is the middle and the head. Forward is the direction the hole is in, and
  backward paging stays the panel's HTTP route.
- **Serve the newest window when `from > total`** (the panel rule). For a pane that is right; for a
  model it is a silent relocation of an explicit cursor, which is the kind of quiet lie that cannot
  be detected downstream.
- **A `runId` parameter.** The spool is per task, a new run wipes the closed predecessor, and a
  model that already fetched a page holds a stale fact like any other tool result. Echoing run
  identity would invite a comparison the store never owned.
- **Paging in the paused/rewritten style of the architecture spec** (journal manifest, ACK/credit,
  `output` frames). That is streaming; the model reads on demand, and a request/response page is
  the smallest thing that works.
- **A claude-provider host bridge now.** The CLI's `TaskOutput` is the CLI's own tool over the CLI's
  own artifact (last 8 KiB). Shadowing a built-in tool name needs a host surface the SDK does not
  expose yet; recorded as a follow-up rather than shipped under a different name.
- **Raise 16/64 MiB now.** Paging removes the *reason* to raise them; the process-wide ledger is a
  separate problem (admission across sessions) and belongs with the architecture phase.

## Consequences

- The model can read any retained byte of a background run, 8 KiB at a time, with `total` and a
  continuation offset handed to it in every footer. It still cannot read a *foreground* run past the
  cap (no spool) or a run evicted by the record/session caps — both answer a sentence, not an error.
- A page lives in the transcript forever, so a careless model can still page itself into a large
  context. The ceiling per call is 32 KiB (+ at most one 4 KiB chunk), which is the number the tool
  description states.
- A re-run of the same task id now starts a fresh spool: the model's earlier page becomes stale (it
  points at offsets that no longer exist in that run). Nothing can be done about a stale tool
  result, but the axis at least never mixes two runs.
- Disk usage is unchanged (caps, retention, eviction all untouched); the clean-start wipe is one
  `readdir` per durable run.
- Blocking reads resolve a little later (after the final flush). The timeout / abort / running
  answers are unchanged.
- The Tasks panel behaves exactly as before; only the fold's home moved.

## Deviations from the spec

- The locator line is gated on the truncation marker **and** on the capped text being at the cap
  length (25 000 + 5 000 chars), not on a byte comparison: the marker is the fact "this result was
  trimmed", and the length guard keeps a command that prints the marker itself from collecting a
  locator it does not need.
- The clean-start wipe drops any predecessor in the run directory, not only a closed one (a crash
  can leave segments without `meta.json`, and refusing to wipe would blend that partial run into
  the new one).
- `output()` is async and awaits the seal; the spec only said the page path re-derives after settle.
- `TASK_OUTPUT_GAP_MARK`'s value is unchanged (`\n…[output gap]…\n`); the exported constant and the
  shared fold are the addition.
- Page bytes can exceed the requested budget by one chunk (the spool never splits a record); the
  constant's doc says so.

## Files

- `shared/task-output.ts` — `TaskOutputSlice`, `TaskOutputFacts`, page constants, gap mark,
  `renderTaskOutputChunks`.
- `server/task-output-store.ts` (+ test) — `readFrom`, `facts`, `openRun`, predecessor wipe,
  `isValidTaskOutputId` now type-guards a non-string id.
- `server/providers/native/task-manager.ts` (+ test) — port members, `offset`/`limit` in `output()`,
  `outputPage`, the locator line, seal-before-waiters.
- `server/providers/native/tools/task-output.ts` (+ test) — schema, validation, guidance.
- `server/providers/native/tools/process-output.ts`, `tools/bash.ts` — one `TRUNCATION_MARK`.
- `server/providers/native/native-session.ts` — port wiring.
- `src/hooks/useTaskOutputStore.ts` (+ test) — shared fold.
- `docs/superpowers/specs/2026-11-30-native-task-output-phase3-design.md`
