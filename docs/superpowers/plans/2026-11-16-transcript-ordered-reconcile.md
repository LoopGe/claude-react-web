# Transcript Ordered Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace UUID-set back-fill with an ordered transcript projection so a restart places disk-only records at their provider position instead of the seq tail, fixing the two confirmed incident sessions.

**Architecture:** A pure projection model (occurrence identity, semantic comparison, tombstone classification) feeds an ordered reconcile decision (`append-only` vs `ordered-rebuild`). A per-session writer serializes durable append, quiesced rebuild, eviction and reset; rebuild publishes a complete new generation as one append-only batch whose fsynced commit record is the publication marker. Clients negotiate `orderedRebaseV1` and reset their seq window on a primary-queue signal. V1 sidecars migrate lazily behind a byte-level recovery baseline.

**Tech Stack:** TypeScript, Node 20 `node:fs/promises`, Hono, Vitest (server Node env, client jsdom), React 19 session-store reducer.

**Spec:** `docs/superpowers/specs/2026-11-16-transcript-ordered-reconcile-design.md` (converged). Section references below (§N) point into that spec; the spec travels with this plan and owns algorithm detail. This plan pins files, signatures, values and the tests that prove each task.

## Global Constraints

- Single-process deployment assumption: one server process per state dir. No owner lease, no cross-process lock, no dead-process takeover (§3.2, §8.1, §12).
- No SQLite / new storage engine. No rename-based sidecar replacement; publication is an append-only batch + commit record + `fsync` (§8.2). No separate ACK journal — the sidecar commit record is the sole publication marker (§12).
- Cursor is `(sessionId, generation, seq)`; seq is allocated once per generation and never recycled on eviction (§4).
- Provider chronology comes from provider log file order (`sourceOrdinal`), never `receivedAt`/timestamps (§4, §6.2).
- Durable-before-publish: a frame enters ring/WS only after its batch commit record is fsynced (§8.1).
- `msg` in the seq subsystem stays the SDK-free live wire shape (`unknown`), matching `transcript-store.ts` / `transcript-sidecar.ts`; do not import `@anthropic-ai/claude-agent-sdk` into the browser bundle.
- Capability `orderedRebaseV1`: rebuild refused before any public projection/generation/WS mutation while an incapable browser subscriber is connected; a first read-only v1 GET is NOT forced to upgrade (§8.3).
- Log GC / compactLog is out of scope; only add a `transcript_sidecar_bytes` gauge + threshold alert (§8.2, §12).
- All diagnostics via `createLogger(scope)`; no bare `console.*`. Metrics labels are finite enums — never session ids/uuids/paths (§13).
- TDD: failing test first, run it red, implement, run green, commit. Run `npm run typecheck` (both tsconfigs) and the targeted Vitest files before each commit.
- Work on `main` unless the user chooses a branch/worktree at execution time.

## Review Focus

Input classes most likely to bite a real user; each has a test in the owning task.

1. **Restart with a disk-only record in the MIDDLE of history** (the incident: old `No response requested.`, two compact summaries, a monitor event) — it must land at its provider position, not the tail, with no duplicate (Task 4, Task 10).
2. **An old tab without `orderedRebaseV1` connected during a rebuild** — rebuild is refused before any public mutation; the old tab keeps reading its v1 snapshot and never receives a new-generation frame (Task 7).
3. **Crash between batch write and commit record, or between fsync and publish** — loader adopts the last committed generation, truncates only the uncommitted tail, and never drops a committed non-public recovery/lifecycle/input batch (Task 3).
4. **Queued prompt + result race (`A,U,R`) and a withdrawal whose drain outcome is unknown** — no duplicate prompt, no automatic re-execution of withdrawn input; normal queued turns stay append-only (Task 5, Task 4).
5. **One UUID reused by two logical occurrences** (native compact boundary/summary; duplicate assistant response) — `aroundUuid` resolves deterministically to a response anchor, no overwrite or spurious identity-conflict (Task 1, Task 9).

## File Structure

| File                                                                     | Responsibility                                                                                                                   | Task |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `server/transcript-projection.ts` (create)                               | Pure: occurrenceId/frameKind, semantic projection+equivalence, tombstone kind, legacy app-only classification                    | 1    |
| `server/transcript-projection.test.ts` (create)                          | Unit tests for the above                                                                                                         | 1    |
| `server/history-reader.ts` (modify)                                      | `HistoryEntry.sourceOrdinal`; semantic-preserving `normalize`; `HistoryReadResult` snapshot reader                               | 2    |
| `server/providers/types.ts` + claude/native providers (modify)           | `readHistoryForReconcile`; native compact dual occurrence                                                                        | 2    |
| `server/transcript-sidecar.ts` (modify)                                  | v2 batch/commit rows, fold, torn-tail truncation, V1 migration baseline, `appendBatch` fsync                                     | 3    |
| `server/transcript-reconcile.ts` (create)                                | append-only/ordered-rebuild decision, ordered placement, pre-commit validation                                                   | 4    |
| `server/transcript-writer.ts` (create)                                   | per-session writer queue, `appendDurable`, dispatchQueue, GenerationLedger, reset journal, rebuild state machine, `abortRebuild` | 5    |
| `server/session-manager.ts` (modify)                                     | `SessionSubscriptionHub`; reconcile entry swap; lifecycle wiring; capability; retry route                                        | 6, 7 |
| `shared/ws-protocol.ts`, `src/ws-types.ts` (modify)                      | `transcript-rebased` envelope; `attached` epochs; occurrenceId/frameKind on rows                                                 | 8    |
| `src/session-store/{types,reducer,seq-window,window-bridge}.ts` (modify) | `REBASE_TRANSCRIPT`, `TRANSCRIPT_RESYNC`, clientOperationId placeholder reconciliation, generation/epoch guards                  | 8    |
| `server/routes/sessions.ts`, search (modify)                             | around/search generation+occurrenceId, tombstoneEpoch guards, reconcile retry route                                              | 7, 9 |
| `server/transcript-incident.test.ts` (create)                            | two incident fixtures end-to-end + metrics                                                                                       | 10   |

Pure modules (1, 4) carry no `node:fs`; I/O lives in 2, 3, 5. Each task compiles and tests independently; later tasks consume earlier interfaces exactly as pinned below.

---

### Task 1: Pure projection model

**Files:**

- Create: `server/transcript-projection.ts`
- Test: `server/transcript-projection.test.ts`

**Interfaces:**

- Consumes: `assistantMessageShapeOf` from `shared/assistant-message.js`; `isRenderableSdkMessage` from `server/history-utils.js`; `classifyTaskNotificationInjection` from `shared/user-frames.js`.
- Produces:
  - `type ProjectionSource = 'provider' | 'result' | 'app'`
  - `interface ProjectionEntry { occurrenceId: string; msg: unknown; source: ProjectionSource; aliases: string[]; evicted: boolean }`
  - `interface OccurrenceContext { sourceLogId?: string; sourceOrdinal?: number; liveUuid?: string; appOperationId?: string }`
  - `function frameKindOf(msg: unknown): string`
  - `function occurrenceIdOf(msg: unknown, ctx: OccurrenceContext): string`
  - `function semanticMessageProjection(msg: unknown): unknown`
  - `function semanticEquivalent(a: unknown, b: unknown): boolean`
  - `type TombstoneKind = 'coverage' | 'retraction'`
  - `type LegacyClass = 'app' | 'provider-ephemeral' | 'source-lost'`
  - `interface LegacyProof { restoredFromDisk?: boolean; appSendProven?: boolean; localCommandProven?: boolean; handoffProven?: boolean; completionProven?: boolean; agentDropProven?: boolean; nativeRepair?: boolean; taskNotification?: 'watcher' | 'provider-live' | null }`
  - `function classifyLegacyAppOnly(msg: unknown, proof: LegacyProof): LegacyClass`

- [ ] **Step 1: Write failing tests** — `server/transcript-projection.test.ts`

```ts
import { describe, it, expect } from 'vitest'
import {
  occurrenceIdOf,
  frameKindOf,
  semanticEquivalent,
  classifyLegacyAppOnly,
} from './transcript-projection.js'

describe('occurrenceId', () => {
  it('uuid + frameKind; compact boundary and summary sharing one event uuid stay distinct', () => {
    const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'W' }
    const summary = { type: 'user', uuid: 'W', isCompactSummary: true }
    expect(occurrenceIdOf(boundary, {})).not.toBe(occurrenceIdOf(summary, {}))
  })
  it('same uuid+frameKind, different logical occurrence → disambiguator keeps two ids', () => {
    const m = { type: 'assistant', uuid: 'W', message: { id: 'r1', content: [] } }
    const a = occurrenceIdOf(m, { sourceLogId: 'L', sourceOrdinal: 3 })
    const b = occurrenceIdOf(m, { sourceLogId: 'L', sourceOrdinal: 9 })
    expect(a).not.toBe(b)
  })
  it('uuid-less provider row uses provider:<sourceLogId>:<sourceOrdinal>', () => {
    expect(occurrenceIdOf({ type: 'assistant' }, { sourceLogId: 'L', sourceOrdinal: 7 })).toBe('provider:L:7')
  })
})

describe('semanticEquivalent', () => {
  it('ignores transport provenance (restoredFromDisk/receivedAt/session_id)', () => {
    const a = {
      type: 'assistant',
      uuid: 'x',
      message: { id: 'r', content: [{ type: 'text', text: 'hi' }] },
      receivedAt: 1,
      session_id: 's1',
    }
    const b = {
      type: 'assistant',
      uuid: 'y',
      message: { id: 'r', content: [{ type: 'text', text: 'hi' }] },
      restoredFromDisk: true,
      session_id: 's2',
    }
    expect(semanticEquivalent(a, b)).toBe(true)
  })
  it('top-level local_command_output.content is semantic (not dropped)', () => {
    const a = { type: 'system', subtype: 'local_command_output', content: 'Total cost: $1' }
    const b = { type: 'system', subtype: 'local_command_output' }
    expect(semanticEquivalent(a, b)).toBe(false)
  })
  it('stop_reason difference is semantic', () => {
    const a = { type: 'assistant', message: { id: 'r', content: [], stop_reason: 'end_turn' } }
    const b = { type: 'assistant', message: { id: 'r', content: [], stop_reason: 'tool_use' } }
    expect(semanticEquivalent(a, b)).toBe(false)
  })
})

describe('classifyLegacyAppOnly', () => {
  it('live-only task_notification (provider-live) is provider-ephemeral, not source-lost', () => {
    const m = { type: 'system', subtype: 'task_notification', tool_use_id: 't', status: 'completed' }
    expect(classifyLegacyAppOnly(m, { taskNotification: 'provider-live' })).toBe('provider-ephemeral')
  })
  it('unmatched restored assistant is source-lost', () => {
    expect(classifyLegacyAppOnly({ type: 'assistant', uuid: 'a' }, { restoredFromDisk: true })).toBe(
      'source-lost',
    )
  })
  it('unproven CLI user text is not a human prompt', () => {
    expect(
      classifyLegacyAppOnly({ type: 'user', message: { role: 'user', content: '<task-notification>' } }, {}),
    ).toBe('source-lost')
  })
  it('app-send-proven prompt is app', () => {
    expect(
      classifyLegacyAppOnly(
        { type: 'user', uuid: 'u', message: { role: 'user', content: 'hello' } },
        { appSendProven: true },
      ),
    ).toBe('app')
  })
})
```

- [ ] **Step 2: Run red** — `npx vitest run server/transcript-projection.test.ts`. Expected: FAIL (module/functions not defined).

- [ ] **Step 3: Implement** `server/transcript-projection.ts` with the signatures above.
  - `frameKindOf`: `${type}` plus `subtype` for system, plus `compact_boundary`/`compact_summary` discriminator (spec §5.2).
  - `occurrenceIdOf`: `uuid:<uuid>:<frameKind>` when uuid present; append `:<disambiguator>` (provider ordinal / liveUuid / appOperationId) only when the context supplies one AND the uuid+frameKind key is not unique (§5.2). UUID-less provider → `provider:<sourceLogId>:<sourceOrdinal>`; UUID-less live → `live:<liveUuid>`.
  - `semanticMessageProjection`: clone the semantic fields listed in spec §5.3 (type/subtype/parent/full `message` incl. `stop_reason`/usage/top-level renderer payload), strip the provenance fields listed there. Use a stable key order so `isDeepStrictEqual` is order-insensitive on objects.
  - `semanticEquivalent(a,b)`: `isDeepStrictEqual(semanticMessageProjection(a), semanticMessageProjection(b))`.
  - `classifyLegacyAppOnly`: implement the spec §5.1 whitelist; `taskNotification:'provider-live'|'watcher'` → `provider-ephemeral`/`app` respectively; restored non-special system and unmatched assistant/tool_result → `source-lost`.

- [ ] **Step 4: Run green** — `npx vitest run server/transcript-projection.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/transcript-projection.ts server/transcript-projection.test.ts
git commit -m "feat(transcript): pure ordered-projection identity and semantic model"
```

---

### Task 2: Provider history snapshot (sourceOrdinal, semantic normalize, read status)

**Files:**

- Modify: `server/history-reader.ts` (`HistoryEntry`, `normalize`, new snapshot reader)
- Modify: `server/providers/types.ts` (`readHistoryForReconcile`)
- Modify: `server/providers/claude/claude-provider.ts`, `server/providers/native/*` (implement snapshot; native compact dual occurrence)
- Test: `server/history-reader.test.ts` (extend), provider snapshot tests

**Interfaces:**

- Consumes: Task 1 `frameKindOf` (for compact dual-occurrence framing).
- Produces:
  - `HistoryEntry` gains `sourceOrdinal: number` (0-based raw log line / native event ordinal; filtering must not renumber it — spec §4).
  - `interface HistoryReadResult { status: 'ok' | 'missing' | 'boundary-not-found'; entries: HistoryEntry[]; tornTail?: boolean }`
  - Provider optional method `readHistoryForReconcile?(id: string, opts: { afterUuid?: string }): Promise<HistoryReadResult>`.
  - Existing `readHistoryEntries` stays for search; it may delegate to the snapshot reader and map to `HistoryEntry[]`.

- [ ] **Step 1: Write failing tests**
  - `history-reader.test.ts`: a JSONL with a filtered-out line before a renderable line → the renderable entry's `sourceOrdinal` equals its RAW line index, not its filtered `index`.
  - `normalize` passes through top-level `local_command_output.content`, `system/error.error`, `memory_recall` payload (assert the normalized object retains each).
  - snapshot reader: ENOENT → `{status:'missing', entries:[]}`; a present `afterUuid` with no suffix → `{status:'ok', entries:[]}`; an absent `afterUuid` → `{status:'boundary-not-found'}`; a torn final half-line → `{status:'ok', tornTail:true}` with the verified prefix; a mid-file corrupt line → throws.
  - native provider: a compact event yields BOTH a `system/compact_boundary` and a user summary entry sharing the event uuid (two `sourceOrdinal`s).

- [ ] **Step 2: Run red** — `npx vitest run server/history-reader.test.ts` + the provider snapshot test file. Expected: FAIL.

- [ ] **Step 3: Implement**
  - Add `sourceOrdinal` to `HistoryEntry`; set it from the raw line counter in the claude reader and the event ordinal in the native reader BEFORE `afterUuid`/renderability filtering (spec §4, §7.1).
  - In `normalize`, carry through the renderable top-level payloads listed above (spec §5.3 "provider normalization 必须语义保持"). Do not change `restoredFromDisk`/`receivedAt`/`consumedAt` stamping.
  - Add `readHistoryForReconcile` returning `HistoryReadResult`; distinguish ENOENT (`missing`) from permission/IO/mid-parse errors (throw), absent boundary (`boundary-not-found`), torn final line (`tornTail:true`, verified prefix only) per spec §7.1.
  - Native canonical composition emits compact boundary + summary as two entries (spec §11 compact).

- [ ] **Step 4: Run green** — same Vitest files. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/history-reader.ts server/providers/types.ts server/providers/claude/claude-provider.ts server/providers/native server/history-reader.test.ts
git commit -m "feat(transcript): provider history snapshot with sourceOrdinal and read status"
```

---

### Task 3: Sidecar v2 batch format, fold, crash recovery, migration baseline

**Files:**

- Modify: `server/transcript-sidecar.ts`
- Test: `server/transcript-sidecar.test.ts` (extend; use a temp dir)

**Interfaces:**

- Consumes: Task 1 `ProjectionEntry`; existing `TranscriptStore`, `HydrateRow`, `foldSidecarRows` (v1 path retained).
- Produces:
  - v2 row shapes: message row `{ v:2, batchId, seq, occurrenceId, source, aliases, uuid, type, subtype, msg, checksum }`; tombstone row `{ v:2, batchId, occurrenceId, kind:'coverage'|'retraction', evicted:true }`; commit record `{ v:2, batchId, generation, reason, contentPolicy, count, checksum, commit:true }`.
  - `TranscriptSidecar.appendBatch(rows: object[], commit: object): Promise<void>` — serial-queue write of all rows + commit record, then `handle.sync()` (fsync) before resolving; propagates write errors (no swallow).
  - `function foldSidecarRowsV2(rows: readonly SidecarRow[]): { entries: HydrateRow[]; generation: number; history: GenerationRecord[] }` — adopts the latest committed generation, then replays later committed live/lifecycle/input/recovery batches in order.
  - `function truncateToLastCommit(raw: string): { prefix: string; salvaged: SidecarRow[] }` — keeps everything up to the last valid commit record of ANY batchType; returns the uncommitted tail rows for bounded backup; a complete-but-invalid commit record is NOT truncatable (caller fails `corrupt-sidecar`).
  - `interface V1MigrationBaseline { sourceByteLength: number; sourceSha256: string }` + `TranscriptSidecar.writeV1Baseline(b: V1MigrationBaseline): Promise<void>` / `readV1Baseline(): Promise<V1MigrationBaseline | null>`.
  - `GenerationRecord = { generation: number; reason: 'initial'|'ordered-rebuild'|'clear'|'compact'|'recovery'; contentPolicy: 'preserve'|'replace' }`.

- [ ] **Step 1: Write failing tests** (temp dir)
  - append two batches each with a commit record; `foldSidecarRowsV2` adopts the latest committed generation and replays a later live batch (headSeq reflects it).
  - crash simulation: write batch rows WITHOUT a commit record → fold ignores them; `truncateToLastCommit` returns the prior committed prefix and the uncommitted tail as salvaged.
  - a committed non-public recovery batch AFTER the last generation commit survives truncation (Review Focus 3).
  - a complete commit record with a bad checksum → `truncateToLastCommit` does not truncate past it; fold throws `corrupt-sidecar`.
  - v1 rows (no `v:2`) still fold via the existing `foldSidecarRows` path; duplicate base seq → `duplicate-seq` error.
  - `appendBatch` rejects on a write error (does not swallow); after a successful `appendBatch` the bytes are fsynced (spy on `handle.sync`).

- [ ] **Step 2: Run red** — `npx vitest run server/transcript-sidecar.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the v2 shapes and functions above per spec §8.2 / §9. Keep `appendRow`/`load`/`foldSidecarRows` for the v1 read path; add `appendBatch` with `handle.sync()` and error propagation. `truncateToLastCommit` scans commit records of every batchType (spec §8.2). Checksum = stable hash of the batch's row payloads (use `node:crypto` createHash sha256 over canonical JSON).

- [ ] **Step 4: Run green** — same file. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/transcript-sidecar.ts server/transcript-sidecar.test.ts
git commit -m "feat(transcript): sidecar v2 batch commits, fold and crash recovery"
```

---

### Task 4: Ordered reconcile decision and placement

**Files:**

- Create: `server/transcript-reconcile.ts`
- Test: `server/transcript-reconcile.test.ts`

**Interfaces:**

- Consumes: Task 1 (`ProjectionEntry`, `occurrenceIdOf`, `semanticEquivalent`, `classifyLegacyAppOnly`, `TombstoneKind`); Task 2 `HistoryReadResult`; Task 3 `GenerationRecord`.
- Produces:
  - `type ReconcileMode = 'append-only' | 'ordered-rebuild'`
  - `interface PendingOperation { operationId: string; entry: ProjectionEntry }`
  - `interface ReconcileInput { old: ProjectionEntry[]; canonical: ProjectionEntry[]; pending: PendingOperation[]; oldTombstones: { occurrenceId: string; kind: TombstoneKind }[] }`
  - `type ReconcileError = 'identity-conflict' | 'source-lost' | 'ambiguous-legacy-identity' | 'ambiguous-prompt-alias' | 'ambiguous-result-series' | 'ambiguous-app-placement' | 'result-anchor-missing' | 'unmapped-tombstone' | 'sidecar-missing'`
  - `function decideReconcile(input: ReconcileInput): { mode: ReconcileMode } | { error: ReconcileError }`
  - `function buildOrderedProjection(input: ReconcileInput): ProjectionEntry[]` — throws `ReconcileError` on any spec §7.4 validation failure; assigns seq from 0; includes every pending operation exactly once.
  - `function validateProjection(entries: ProjectionEntry[], input: ReconcileInput): void` — identity unique, aliases resolve, tombstones covered, second reconcile of the result is an empty append.

- [ ] **Step 1: Write failing tests**
  - **Incident middle-gap (Review Focus 1):** old projection `[A(seq0), U(seq1)]`, canonical `[A, R, U]` where R is a disk-only result belonging to A's turn → `decideReconcile` returns `ordered-rebuild`; `buildOrderedProjection` yields `[A, R, U]` with seqs 0,1,2 (R before the trailing app-only U).
  - **Pure tail append:** old `[A,B]`, canonical `[A,B,C]`, no app-only conflict → `append-only`, existing seqs unchanged.
  - **Idempotence:** `buildOrderedProjection` output fed back as `old` with the same canonical → `append-only` empty delta (spec §7.4).
  - **Prompt bridge cross-A:** old `[u,A,v]`, canonical `[v,A]`, unique content match → merges u/v into one occurrence at v's position, no duplicate (spec §7.1).
  - **Result turn terminal with supplement:** canonical turn `P,A(tool_use),S` + result R → `P,A,S,R` (R after S, not after A) (spec §7.2).
  - **Unmapped retraction tombstone** → `buildOrderedProjection` throws `unmapped-tombstone`; coverage tombstone on a deduped duplicate is not an orphan.
  - **Pending operation included:** a pending result revision absent from canonical still appears exactly once in the output (spec §7.1).
  - **Identity conflict:** same occurrenceId, non-equivalent semantic content (not a known supersession) → `identity-conflict`.

- [ ] **Step 2: Run red** — `npx vitest run server/transcript-reconcile.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `decideReconcile` (spec §6.1 prefix+tail+anchor conditions; else `ordered-rebuild`) and `buildOrderedProjection` (spec §7.1–§7.3: align by occurrenceId, coverage/partial supersession, prompt bridge, app-only weak-anchor placement with strong turn-terminal/launch/completedAt constraints, retraction derivation, seq from 0). `validateProjection` per spec §7.4. Keep it pure: reads come in via `ReconcileInput`; no fs. Reference the spec for the constraint-solving detail rather than re-deriving it here.

- [ ] **Step 4: Run green** — same file. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/transcript-reconcile.ts server/transcript-reconcile.test.ts
git commit -m "feat(transcript): ordered reconcile decision and projection builder"
```

---

### Task 5: Per-session writer, dispatch queue, generation ledger, durable send

**Files:**

- Create: `server/transcript-writer.ts`
- Test: `server/transcript-writer.test.ts`

**Interfaces:**

- Consumes: Task 3 `TranscriptSidecar.appendBatch`/`foldSidecarRowsV2`/`truncateToLastCommit`; Task 4 `decideReconcile`/`buildOrderedProjection`; existing `TranscriptStore`.
- Produces:
  - `class GenerationLedger { constructor(initial: number); next(reason: GenerationRecord['reason'], clientFloor?: number): number }` — per-session monotonic uint53; first migration uses `max(Date.now(), previous+1, clientFloor+1)` (spec §8.3). No state-dir lock.
  - `class TranscriptWriter` with:
    - `appendDurable(msg: unknown): Promise<{ seq: number } | null>` — allocate seq, write batch+commit, fsync, THEN return for ring/WS publication; rejects in degraded state.
    - `enqueueDispatch(op: DispatchOp): Promise<void>` — serial provider dispatch by `dispatchOrdinal`; commits `enqueue-not-attempted` → `enqueue-attempted` before calling provider; releases the writer across the provider call (spec §8.1).
    - `beginRebuild(): Promise<RebuildHandle>` / `abortRebuild(outcome: 'cancelled'|'failed'): Promise<void>` — rebuild-pending/exclusive state machine; abort releases deferred old-generation commits in order and retains pendingRebuilds (spec §8.1).
    - `resetGeneration(reason, seed?): Promise<number>` — writes a reset batch (empty for clear) + commit + fsync, bumps clearEpoch/rebaseEpoch (spec §8.3).
  - `interface DispatchOp { operationId: string; dispatchOrdinal: number; kind: 'user'|'supplement'|'control'; payload: unknown; clientOperationId?: string }`
  - Send path: when a prior root turn is unresolved, commit `queued-not-published` (no public seq, no ring) and materialize at the prior turn's result/terminal (spec §8.1 "Queued root prompt").

- [ ] **Step 1: Write failing tests**
  - `appendDurable` does not resolve until `handle.sync` completed; a write error rejects and leaves the store un-published (durable-before-publish).
  - `enqueueDispatch` commits `enqueue-attempted` BEFORE the provider call; a synchronous `onUserMessageConsumed` callback re-enters the writer without deadlock (writer released across the call) (Review Focus 4).
  - `enqueueSupplement` returning false commits `supplement-rejected` + fallback route `enqueue-not-attempted` before the user-message fallback; crash recovery does not re-enter dispatch-unknown.
  - queued root prompt while a turn is active → `queued-not-published` (no seq allocated); after the turn terminal it materializes with the next seq, order `A,R,U` (Review Focus 4).
  - `abortRebuild('failed')` publishes deferred old-generation commits in order and retains pendingRebuilds; `'cancelled'` restores the queue.
  - `GenerationLedger.next` is monotonic; first migration exceeds a small client floor.

- [ ] **Step 2: Run red** — `npx vitest run server/transcript-writer.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** `TranscriptWriter` / `GenerationLedger` / `DispatchOp` per spec §8.1–§8.3. The writer queue serializes append/reconcile/eviction/reset/delete; dispatchQueue is separate and never holds the writer across a provider call. Use the existing serial-promise-queue pattern from `TranscriptSidecar`. fsync via `appendBatch`.

- [ ] **Step 4: Run green** — same file. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/transcript-writer.ts server/transcript-writer.test.ts
git commit -m "feat(transcript): per-session durable writer, dispatch queue and generation ledger"
```

---

### Task 6: Subscription hub ownership and reconcile entry swap

**Files:**

- Modify: `server/session-manager.ts`
- Create: `server/session-subscription-hub.ts`
- Test: `server/session-subscription-hub.test.ts`, `server/session-manager.test.ts` (extend)

**Interfaces:**

- Consumes: Task 4 reconcile, Task 5 writer, Task 3 sidecar.
- Produces:
  - `class SessionSubscriptionHub` — manager-owned per-session subscriber sets for every channel (message, plugin, permission, elicitation, dialog, message-status, context-usage, tasks, cleared, git, commands, hooks, prompt-suggestion, tasklist, recap, subagent-transcript). `attach(sessionId, conn)`, `detach`, `rebind(sessionId, session)`, `publish(sessionId, frame)`. Provider teardown detaches pump/broker bindings WITHOUT `endAllSubscribers` (spec §8.1).
  - `SessionManager.ensureTranscriptReconciled(id)` now: hydrate v2 (or v1) → compose canonical via Task 2 snapshot → `decideReconcile` → append-only or writer rebuild; on failure sets `degraded:'rebuild_failed'` and does NOT head-append (replaces the `backfillFromEntries` call at `session-manager.ts:8044`).

- [ ] **Step 1: Write failing tests**
  - hub survives a `Session` replacement: subscribers attached before quiesce still receive frames after `rebind`; teardown does not close queues.
  - `ensureTranscriptReconciled` on the incident-shaped fixture (old sidecar with a tail-displaced disk-only record) produces provider order, not tail order; a second call is an empty append.
  - reconcile failure leaves the old generation readable as degraded and never appends unknown records at the head.

- [ ] **Step 2: Run red** — `npx vitest run server/session-subscription-hub.test.ts server/session-manager.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the hub (extract the existing per-session subscriber sets out of `Session` into the manager-owned hub; keep frame shapes unchanged). Swap `ensureTranscriptReconciled` to the Task 4/5 path; remove the `backfillFromEntries` reconcile call (keep the function only if the v1 pre-seed still needs it temporarily — Task 7 removes that too). Wire `recordTranscriptFor` through `writer.appendDurable`.

- [ ] **Step 4: Run green** — same files. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/session-subscription-hub.ts server/session-subscription-hub.test.ts server/session-manager.ts server/session-manager.test.ts
git commit -m "feat(transcript): manager-owned subscription hub and ordered reconcile entry"
```

---

### Task 7: Lifecycle wiring, capability gate, reconcile retry route

**Files:**

- Modify: `server/session-manager.ts` (resume/fork/discard/clear, preseed, capability)
- Modify: `server/routes/sessions.ts` (retry route, capability header)
- Test: `server/session-manager.test.ts`, `server/routes/sessions.test.ts` (extend)

**Interfaces:**

- Consumes: Task 5 writer (`beginRebuild`/`abortRebuild`/`resetGeneration`/`enqueueDispatch`), Task 6 hub.
- Produces:
  - resume awaits reconcile BEFORE spawn; rebuild failure throws `TranscriptRebuildError`, no pump start (spec §11).
  - fork/Side Chat/discard pre-seed uses `buildOrderedProjection`; discard cuts at turn boundary keeping terminal result/completion (spec §11). `rebuildAdmissionPending` rejects fork/discard pre-seed with `REBUILD_REQUIRED`.
  - in-band clear/native compact writes a reset batch via `writer.resetGeneration` (no sidecar deletion) (spec §8.3).
  - capability: browser subscribe declares `orderedRebaseV1`; rebuild refused (`client-upgrade-required`) before public mutation while an incapable subscriber is connected; first read-only v1 GET served without upgrade (spec §8.3). REST rebuilt-session reads/writes require `X-Crw-Transcript-Protocol: orderedRebaseV1`.
  - `POST /sessions/:id/transcript/reconcile` → truncate to last commit, replay retained ops, reconcile/rebuild, return `{generation, headSeq, degraded}`; 503 on retryable failure (spec §10).

- [ ] **Step 1: Write failing tests**
  - **Old tab gate (Review Focus 2):** with an incapable subscriber attached, a rebuild-triggering result returns `client-upgrade-required` and writes NO public generation/WS frame; a first read-only v1 GET still succeeds.
  - resume with a required-but-failing rebuild does not start the pump; session stays dormant/degraded.
  - discard at assistant A of `A,R,C,U` keeps R and C in the pre-seed (spec §11).
  - in-band clear writes a reset batch and bumps generation; the sidecar file is NOT deleted; loader projects from the reset generation.
  - `POST /transcript/reconcile` after a torn tail truncates to the last commit, replays retained ops, and resumes a `transcript_rebuild_failed` session without a server restart.

- [ ] **Step 2: Run red** — targeted Vitest files. Expected: FAIL.

- [ ] **Step 3: Implement** the wiring per spec §8.1 (rebuild steps 1–6, drain incl. control entries, broker settlement with `interrupt:true`), §8.3 (capability + reset journal), §10 (retry route), §11 (resume/fork/discard/compact). Remove the remaining `backfillFromEntries` pre-seed call in favor of `buildOrderedProjection`.

- [ ] **Step 4: Run green** — targeted files. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/routes/sessions.ts server/session-manager.test.ts server/routes/sessions.test.ts
git commit -m "feat(transcript): lifecycle wiring, capability gate and reconcile retry route"
```

---

### Task 8: Wire protocol and client reset

**Files:**

- Modify: `shared/ws-protocol.ts`, `src/ws-types.ts`
- Modify: `src/session-store/{types,reducer,seq-window,window-bridge}.ts`
- Modify: `server/frame-bridge.ts` (envelope passthrough, occurrenceId stamping)
- Test: `src/session-store/reducer.test.ts`, `src/session-store/seq-window.test.ts` (extend)

**Interfaces:**

- Consumes: Task 6 hub publish, Task 7 capability.
- Produces:
  - `WsTranscriptRebased { kind:'transcript-rebased'; sessionId; reason:'ordered-rebuild'; generation; headSeq; lastFullResetGeneration; rebaseEpoch; clearEpoch }` — a control envelope on the primary message queue, NOT wrapped as `kind:'message'` (spec §8.3).
  - `WsAttached` gains `tombstoneEpoch`, `lifecycleEpoch`, `rebaseEpoch`, `clearEpoch`, `reason?:'ordered-rebuild'|'clear'`.
  - `WsMessage` and `/messages` rows gain `occurrenceId` + `frameKind`.
  - Client actions: `{ type:'REBASE_TRANSCRIPT'; generation; headSeq; lastFullResetGeneration; ... }` (preserves ClientIntent, reconciles placeholders by clientOperationId then full projection, recomputes activeWorktree, H-base + incremental convergence) and `{ type:'TRANSCRIPT_RESYNC'; ... }` (same-generation, generationChanged:false). Existing `WINDOW_BUMP`/`CLEAR_TRANSCRIPT` unchanged.
  - Generation guard on `messages-evicted`, `messages-withdrawn`, `dialog-resolved`, `message-consumed`, steering/requeue: stale-generation frames dropped whole (spec §8.3).

- [ ] **Step 1: Write failing tests**
  - `REBASE_TRANSCRIPT` preserves error/dismissedSubagents/tasks/contextUsage, clears transcript window, reconciles a pending placeholder by clientOperationId against the full projection (POST-ACK-lost case does not mint a second prompt).
  - `lastFullResetGeneration` above the local floor forces full reset even when the rebase frame arrives before the independent clear notification.
  - H-base reconciliation replays seq=H…current increments; an ordinary append does not trigger a full re-query; a tombstoneEpoch change invalidates.
  - stale-generation `messages-withdrawn`/`dialog-resolved` are dropped (do not evict a same-uuid new-generation row).
  - `TRANSCRIPT_RESYNC` on a tombstoneEpoch change re-runs full-projection placeholder/activeWorktree reconciliation, not just a tail refetch.

- [ ] **Step 2: Run red** — `npx vitest run src/session-store/reducer.test.ts src/session-store/seq-window.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the protocol fields and reducer actions per spec §8.3. `frame-bridge` distinguishes the `transcript-rebased` envelope from SDK messages and stamps `occurrenceId`/`frameKind` on durable rows. Add the generation guard to every listed msgstat/dialog frame handler.

- [ ] **Step 4: Run green** — same files. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add shared/ws-protocol.ts src/ws-types.ts src/session-store server/frame-bridge.ts
git commit -m "feat(transcript): ordered-rebase wire protocol and client window reset"
```

---

### Task 9: Search and pagination generation guards

**Files:**

- Modify: `server/routes/sessions.ts` (around/messages), `server/routes/search.ts`, `server/session-search-index.ts` (index build)
- Modify: `src/session-store` search cursor handling
- Test: extend `server/session-search-index.test.ts` and the route test files

**Interfaces:**

- Consumes: Task 1 occurrenceId/frameKind, Task 3 fold generation, Task 8 client guards.
- Produces:
  - `SessionSearchHit`/`SessionSearchResponse` carry `generation` + `occurrenceId`/`frameKind`; around requests carry `generation` and resolve `aroundUuid` coverage aliases to the unique `canonicalResponseAnchorOccurrenceId` (spec §7.3, §11).
  - `buildFull` pins generation + headSeq upper bound + durable tombstoneEpoch; mixed-generation or epoch-changed pages discard the whole build; ordinary same-generation head growth caught up incrementally (spec §11).
  - around: stale generation → 409 `stale-generation`; ambiguous uuid → 409 `ambiguous-uuid`; coverage alias W → response anchor (Review Focus 5).

- [ ] **Step 1: Write failing tests**
  - **Duplicate UUID anchor (Review Focus 5):** whole-message W aliased to per-block D0/D1 → `aroundUuid=W&frameKind=assistant` resolves to the response anchor page, not 409; two different logical responses sharing W+frameKind → 409 `ambiguous-uuid`.
  - around with a stale hit generation → 409 `stale-generation`.
  - `buildFull` across a generation change discards the batch; a durable tombstoneEpoch change invalidates client hits/preview/cursor; ordinary head growth does not restart the build.

- [ ] **Step 2: Run red** — targeted search/route Vitest files. Expected: FAIL.

- [ ] **Step 3: Implement** per spec §7.3 (around anchor resolution) and §11 (search/pagination guards). Reuse the existing `TranscriptStore.around`/`window`; add the generation/epoch checks at the route and index-build layer.

- [ ] **Step 4: Run green** — targeted files. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/routes/sessions.ts server/routes/search.ts server/session-search-index.ts src/session-store
git commit -m "feat(transcript): generation and occurrence guards for search and pagination"
```

---

### Task 10: Incident regression fixtures and metrics

**Files:**

- Create: `server/transcript-incident.test.ts`
- Create: redacted fixtures under `server/__fixtures__/transcript-incidents/` (small samples of the two sessions)
- Modify: `server/metrics.ts` registration + the GC-tick gauge site
- Test: `server/transcript-incident.test.ts`

**Interfaces:**

- Consumes: Tasks 1–9 end to end (compose → reconcile → sidecar → window → client reset).
- Produces:
  - Two redacted fixtures reproducing: session `3a2f5b6b…` (old `No response requested.` + two distinct compact summaries displaced to tail) and session `7e8b9627…` (monitor event displaced to tail).
  - Metrics: `transcript_reconcile_total{mode,result}`, `transcript_rebuild_reason{reason}`, `transcript_rebuild_ms`, `transcript_rebuild_entries{kind}`, `transcript_rebuild_failures{stage}`, `transcript_sidecar_bytes` gauge (spec §13). Finite enum labels only.

- [ ] **Step 1: Write failing tests**
  - **Review Focus 1 end-to-end:** load each fixture's v1 sidecar + provider JSONL, run reconcile, assert `/messages` window order equals provider file order; the old assistant text / both compact summaries / monitor event sit at their provider positions; no duplicate uuid; `restoredFromDisk` records are not re-appended at the tail.
  - second reconcile is an empty append (no rewrite, no generation bump).
  - a middle-gap fixture forces `ordered-rebuild`; a tail-only fixture stays `append-only`.
  - metrics counters increment with finite labels (no session id/uuid in labels).

- [ ] **Step 2: Run red** — `npx vitest run server/transcript-incident.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** the fixtures (derive small redacted samples from the two incident JSONL/sidecar files; keep uuids/timestamps/order, redact content), the end-to-end assertions, and metric registration per spec §13. Add the `transcript_sidecar_bytes` gauge at the existing 60s GC tick.

- [ ] **Step 4: Run green** — `npx vitest run server/transcript-incident.test.ts`. Expected: PASS.

- [ ] **Step 5: Full verification + commit**

```bash
npm run typecheck && npm run lint && npm run test
git add server/transcript-incident.test.ts server/__fixtures__/transcript-incidents server/metrics.ts
git commit -m "test(transcript): incident regression fixtures and reconcile metrics"
```

---

## Self-Review

**1. Spec coverage:** §5 projection → Task 1; §4/§7.1 provider snapshot/normalize → Task 2; §8.2/§9 sidecar v2/migration → Task 3; §6/§7 reconcile → Task 4; §8.1/§8.3 writer/ledger/send → Task 5; §8.1 hub + reconcile entry → Task 6; §8.3/§10/§11 lifecycle/capability/retry → Task 7; §8.3 wire/client → Task 8; §7.3/§11 search/pagination → Task 9; §13 metrics + incident fixtures → Task 10. §12 cut items are intentionally absent (no owner lease/GC/ACK-journal/tombstone-store tasks). Attachment-lease coupling (§10 implementation constraint) is verified during Task 5/7 against the existing upload registry, not a new subsystem.

**2. Step scan:** each step is one action (write test / run red / implement signature / run green / commit). Implementation steps give signatures + a spec-section pointer for the algorithm, not full bodies. No "TBD"/"handle edge cases" lines.

**3. Type consistency:** `ProjectionEntry`, `OccurrenceContext`, `HistoryReadResult`, `GenerationRecord`, `ReconcileInput`, `PendingOperation`, `DispatchOp`, `WsTranscriptRebased` are defined once and consumed by name in later tasks. `occurrenceIdOf`/`semanticEquivalent`/`classifyLegacyAppOnly`/`decideReconcile`/`buildOrderedProjection`/`appendBatch`/`foldSidecarRowsV2`/`truncateToLastCommit`/`appendDurable`/`enqueueDispatch`/`abortRebuild`/`resetGeneration` names match across tasks.

**4. Review Focus:** all five lines have tests — RF1 Task 4+10, RF2 Task 7, RF3 Task 3, RF4 Task 5+4, RF5 Task 1+9.

**5. Proportion:** the plan pins files/signatures/tests and points to spec sections for algorithm detail; it does not reproduce the spec's bodies. Task count (10) matches the spec §15 module boundaries.
