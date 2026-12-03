# Transcript Lifecycle Reset & Recovery (T7c) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route in-band clear / native in-place compact through a persisted reset journal (no sidecar deletion), pre-seed fork/discard from the ordered projection, complete the client rebase/resync epoch protocol, and add the degraded read-only fence with a client Retry recovery UI.

**Architecture:** A per-session persisted `ResetJournal` (clearEpoch/rebaseEpoch + prepared/committed state) drives two-phase generation resets via the existing `TranscriptWriter.resetGeneration` + sidecar `reset` batches; the loader fences startup against a journal ahead of the sidecar. Fork/Side Chat/discard pre-seed switches from `backfillFromEntries` to `buildOrderedProjection` with persisted `spawnStarted`/`targetLogObserved` markers. The `transcript-rebased` envelope and `attached` handshake carry the full epoch set so the client's existing `REBASE_TRANSCRIPT`/`TRANSCRIPT_RESYNC` actions converge. A degraded holder fences transcript mutations server-side and surfaces a recovery state the client renders as a Composer banner with a Retry button calling `POST /sessions/:id/transcript/reconcile`.

**Tech Stack:** TypeScript, Node 20 `node:fs/promises`, Hono, Vitest (server Node env, client happy-dom), React 19 session-store reducer.

**Spec:** `docs/superpowers/specs/2026-11-16-transcript-ordered-reconcile-design.md` — §8.3 (reset journal, two-phase clear/compact, capability, envelope/attached epochs, TRANSCRIPT_RESYNC), §11 (resume/fork/discard/compact), §10 (degraded read-only fence, explicit Retry), §9 (v2 header is a journal mirror). Also closes review findings I2 (degraded fence) and I3 (client Retry wiring) from `.superpowers/sdd/2026-11-16-transcript-ordered-reconcile/progress.md`.

## Global Constraints

- No sidecar deletion on clear/compact: publication is an append-only `reset` generation batch + commit record + fsync; old batches remain log history; loader projects from the latest committed reset generation (§8.3).
- Reset journal two-phase: `prepareGenerationReset` BEFORE the provider op; after provider success write the reset batch + commit + fsync, then `commitGenerationReset`, bump clearEpoch, durable file+dir commit, THEN switch memory + notify (§8.3). ordered-rebuild/recovery bumps rebaseEpoch, NOT clearEpoch.
- Recovery: `prepared` + no provider compact floor → undo prepared, keep old projection; `prepared` + floor exists → complete the interrupted reset; `committed` requires provider floor/reset evidence else `journal-inconsistent` (§8.3).
- Startup fence: latest clear/compact journal generation > sidecar generation → complete reset from journal BEFORE reconcile; never republish pre-clear content. `reason:'recovery'` requires client full reset, `contentPolicy:'preserve'`, never deletes the old projection (§8.3).
- App `/clear` (X→fresh Y) does NOT write X a reset journal; Y initializes at generation 0; X goes through the existing delete flow (§8.3).
- Degraded fence: `appendDurable`/record refuses in degraded state; failed frames enter no ring/broadcast; manager refuses new send/fork/discard/eviction until explicit rebuild retry succeeds; client disables send + shows persistent error (§10).
- Fork pre-seed: only `spawnStarted:false` allows pre-seed canonical fallback; once spawn started, missing `targetLogObserved` cannot prove "log never created" → source-lost (§11).
- discard cuts at turn boundary keeping terminal result/completion (cut at A of `A,R,C,U` keeps R,C before next root); shares the rebuild projection slicer (§11).
- `msg` stays SDK-free (`unknown`) in the seq subsystem; no SDK import in the browser bundle. Metrics labels finite enums. Diagnostics via `createLogger(scope)`.
- TDD: failing test first, run red, implement, run green, commit. `npm run typecheck` (all tsconfigs) + targeted Vitest before each commit. Commit ONLY touched files via explicit `git add`.

## Review Focus

1. **Crash between `prepareGenerationReset` and the provider compact op** — restart undoes the prepared reset and keeps the old projection; no half-reset published (Task 1/2).
2. **Crash after the provider compacted but before the reset batch committed** — restart completes the reset from the provider floor; never republishes pre-clear content (Task 2).
3. **A degraded session after a failed rebuild** — send/fork/discard/eviction refused server-side; client shows a persistent banner with Retry; Retry success restores sending; Retry 409 tells the user to reload the blocking legacy tab (Task 6/7).
4. **Fork whose CLI subprocess never created the target log** — pre-seed snapshot recovers the inherited projection; once spawn started, a missing log is source-lost, not silently re-seeded (Task 4).
5. **A clear commits while a tab is disconnected, then an ordered-rebuild commits before the tab reconnects** — the rebase envelope's `lastFullResetGeneration` forces a full reset (pre-clear intent wiped) even though the independent clear notification was missed (Task 5).

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `server/reset-journal.ts` (create) | persisted clearEpoch/rebaseEpoch + prepared/committed state machine; prepare/commit/recover | 1 |
| `server/transcript-writer.ts` (modify) | `resetGeneration` uses the journal two-phase | 1 |
| `server/session-manager.ts` (modify) | native compact + in-band clear via journal; startup fence; fork/discard pre-seed; degraded fence; page degraded surfacing | 2, 3, 4, 6 |
| `server/transcript-sidecar.ts` (modify) | fold exposes reset history + journal mirror; startup fence read | 1, 2 |
| `server/session-manager.ts` `preseedForkTranscript` (modify) | `buildOrderedProjection` + spawnStarted/targetLogObserved + discard slicer | 4 |
| `shared/ws-protocol.ts`, `server/frame-bridge.ts` (modify) | envelope lastFullResetGeneration; attached epochs + reason | 5 |
| `src/session-sync/session-synchronizer.ts`, `src/session-store/*` (modify) | attached epoch compare → TRANSCRIPT_RESYNC; rebase fullReset from lastFullResetGeneration | 5 |
| `shared/transcript-page.ts` (modify) | `degraded?` / `rebuildBlocked?` on page response | 6 |
| `src/session-store/{types,reducer}.ts`, `src/components/{Composer,Chat}.tsx` (modify) | `transcriptRecovery` state + recovery banner + Retry + send-disable | 7 |
| `server/session-plugin-subscription.ts`, `shared/app-plugins/*` (modify) | typed plugin `transcript-rebased` / reset-required | 8 |

`TranscriptWriter.resetGeneration`, sidecar `reset` batchType, `GenerationRecord`, `WsAttached` epoch fields, `REBASE_TRANSCRIPT`/`TRANSCRIPT_RESYNC` reducer actions already exist; tasks WIRE/extend them.

**Independence note:** Tasks 6–7 (degraded fence + Retry UI) are independent of 1–5 and deliver working software alone — execute them first if user-visible recovery is the priority. Tasks 1–3 (reset journal) are a chain; 4 (fork/discard) and 8 (plugin) are independent.

---

### Task 1: Persisted reset journal + two-phase resetGeneration

**Files:**
- Create: `server/reset-journal.ts`, `server/reset-journal.test.ts`
- Modify: `server/transcript-writer.ts` (`resetGeneration`)

**Interfaces:**
- Consumes: `GenerationRecord` (`{generation, reason:'initial'|'ordered-rebuild'|'clear'|'compact'|'recovery', contentPolicy:'preserve'|'replace'}`), `TranscriptSidecar.appendBatch`.
- Produces:
  - `class ResetJournal` (per-session, persisted to `<stateDir>/reset-journals/<id>.json`, atomic write like `prompt-uuid-store.ts`):
    - `prepare(entry: {generation:number; reason:'clear'|'compact'|'recovery'; seedBoundaryUuid?:string}): Promise<void>`
    - `commit(generation:number): Promise<void>` (advances clearEpoch for clear/compact, rebaseEpoch for recovery; persists committed)
    - `undoPrepared(): Promise<void>`
    - `recover(providerFloorExists: (gen:number)=>boolean): Promise<'undone'|'completed'|'committed-ok'|'journal-inconsistent'>`
    - `get clearEpoch(): number`, `get rebaseEpoch(): number`, `get latest(): {generation; reason; state:'prepared'|'committed'} | null`
  - `TranscriptWriter.resetGeneration(reason, clientFloor?)` becomes two-phase: takes a `ResetJournal` dep; writes the reset batch + commit + fsync between prepare and commit.

- [ ] **Step 1: Write the failing test** — `server/reset-journal.test.ts`

```ts
it('prepare then commit advances clearEpoch and persists committed', async () => {
  const j = new ResetJournal(dir, 's1')
  await j.prepare({ generation: 5, reason: 'clear' })
  expect(j.latest?.state).toBe('prepared')
  await j.commit(5)
  expect(j.clearEpoch).toBe(1)
  const reloaded = new ResetJournal(dir, 's1')
  expect(reloaded.latest).toMatchObject({ generation: 5, state: 'committed' })
})
it('recover undoes a prepared reset with no provider floor', async () => {
  const j = new ResetJournal(dir, 's1'); await j.prepare({ generation: 5, reason: 'compact', seedBoundaryUuid: 'b' })
  expect(await j.recover(() => false)).toBe('undone')
  expect(j.latest).toBeNull()
})
it('recover completes a prepared reset whose provider floor exists', async () => {
  const j = new ResetJournal(dir, 's1'); await j.prepare({ generation: 5, reason: 'compact', seedBoundaryUuid: 'b' })
  expect(await j.recover(() => true)).toBe('completed')
  expect(j.latest?.state).toBe('committed')
})
it('recover fails journal-inconsistent when committed lacks provider evidence', async () => {
  const j = new ResetJournal(dir, 's1'); await j.prepare({ generation: 5, reason: 'compact' }); await j.commit(5)
  expect(await j.recover(() => false)).toBe('journal-inconsistent')
})
```

- [ ] **Step 2: Run red** — `npx vitest run server/reset-journal.test.ts`. Expected: FAIL (module absent).

- [ ] **Step 3: Implement** `ResetJournal` per signatures (atomic JSON write; recovery branches per spec §8.3). Wire `TranscriptWriter.resetGeneration` to prepare→batch+fsync→commit. Keep `GenerationLedger` allocation unchanged.

- [ ] **Step 4: Run green** — same + `npx vitest run server/transcript-writer.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/reset-journal.ts server/reset-journal.test.ts server/transcript-writer.ts
git commit -m "feat(transcript): persisted reset journal with two-phase generation reset"
```

---

### Task 2: Native in-place compact via reset journal (no sidecar deletion)

**Files:**
- Modify: `server/session-manager.ts` (`maybeAutoCompact` ~5257-5343), `server/transcript-sidecar.ts` (startup fence read)
- Test: `server/session-manager.test.ts` (native auto-compact describe), `server/transcript-sidecar.test.ts`

**Interfaces:**
- Consumes: Task 1 `ResetJournal`, `writer.resetGeneration`; existing `compactInPlace`, `pushCompactFrames`, `broadcastSessionCleared`.
- Produces: `maybeAutoCompact` replaces `removeTranscriptState` (deletion) with: `journal.prepare({generation: prev+1, reason:'compact', seedBoundaryUuid})` → `compactInPlace` → `writer.resetGeneration('compact')` (reset batch + commit + fsync, sidecar KEPT) → `journal.commit` → switch memory + `broadcastSessionCleared` + `pushCompactFrames`. Startup: `ensureTranscriptReconciled` runs `journal.recover(providerFloorExists)` BEFORE reconcile; a journal ahead of the sidecar completes the reset first (Review Focus 2).

- [ ] **Step 1: Write the failing test** — `server/session-manager.test.ts`

```ts
it('native compact writes a reset batch and keeps the sidecar (no deletion)', async () => {
  // drive maybeAutoCompact over the native harness; after: sidecar file STILL exists,
  // fold adopts the reset generation, journal committed, clearEpoch advanced, session-cleared broadcast
})
it('crash after provider compact before reset commit: restart completes reset, no pre-clear republish', async () => {
  // journal prepared + provider floor present, sidecar still old generation; fresh manager → reset completed, old content not republished
})
```

- [ ] **Step 2: Run red** — targeted Vitest. Expected: FAIL (current path deletes sidecar).

- [ ] **Step 3: Implement** per signatures + spec §8.3/§11 compact. The synchronous publish block (continueGeneration → wipe → broadcast → pushCompactFrames) keeps its no-await invariant; the reset batch + journal commit happen BEFORE it.

- [ ] **Step 4: Run green** — targeted + native e2e suites. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/transcript-sidecar.ts server/session-manager.test.ts server/transcript-sidecar.test.ts
git commit -m "feat(transcript): native in-place compact via reset journal, sidecar preserved"
```

---

### Task 3: In-band SDK clear via reset journal

**Files:**
- Modify: `server/session-manager.ts` (the `session-cleared` / `store.reset()` producer ~8266), `server/session-broadcaster.ts`
- Test: `server/session-manager.test.ts`

**Interfaces:**
- Consumes: Task 1–2 journal + reset batch path.
- Produces: the in-band clear path (SDK `cleared` control event, same session id) writes a `reset` batch (`reason:'clear'`, empty projection) via `writer.resetGeneration('clear')` + journal commit instead of bare `store.reset()`; sidecar kept. App `/clear` (X→Y) is UNCHANGED (no journal on X). `session-cleared` frame gains `clearedGeneration` (spec §8.3).

- [ ] **Step 1: Write the failing test**

```ts
it('in-band clear writes an empty reset batch, bumps generation, keeps sidecar', async () => {
  // SDK cleared event → fold adopts reset generation, projection empty, sidecar exists, clearedGeneration carried
})
```

- [ ] **Step 2: Run red** — targeted. Expected: FAIL.
- [ ] **Step 3: Implement** per signatures. Distinguish in-band clear (same id → journal) from app `/clear` (new id → no journal).
- [ ] **Step 4: Run green** — targeted. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/session-broadcaster.ts server/session-manager.test.ts
git commit -m "feat(transcript): in-band clear via reset journal with clearedGeneration"
```

---

### Task 4: Fork/discard pre-seed via ordered projection + spawn markers

**Files:**
- Modify: `server/session-manager.ts` (`preseedForkTranscript` ~8406, fork/discard callers), new `server/fork-seed-store.ts` (persist snapshot + spawnStarted/targetLogObserved)
- Test: `server/session-manager.test.ts` (createSideChat / discard describes), `server/fork-seed-store.test.ts`

**Interfaces:**
- Consumes: `buildOrderedProjection` (existing), `composeTranscriptEntries`, `bridgeInheritedPromptUuids`.
- Produces:
  - `preseedForkTranscript` uses `buildOrderedProjection` (not `backfillFromEntries`) over the composed canonical + inherited aliases; persists a pre-seed snapshot + `spawnStarted:false`.
  - `ForkSeedStore.markSpawnStarted(forkId)` at spawn start; `.markTargetLogObserved(forkId)` at first confirmed target-log read; recovery: only `spawnStarted:false` allows snapshot canonical fallback; `spawnStarted:true` + no `targetLogObserved` → source-lost.
  - discard turn-boundary slicer: cut at assistant A of `A,R,C,U` keeps R,C (turn terminal result/completion before next root), shared with rebuild placement.

- [ ] **Step 1: Write the failing test**

```ts
it('discard at assistant A of A,R,C,U keeps R and C in the pre-seed', async () => {
  // seed [A,R,C,U]; discard cut at A → pre-seed uuids [A,R,C] (U dropped, R/C kept)
})
it('fork whose spawn never started recovers from the pre-seed snapshot; started+missing log is source-lost', async () => {
  // spawnStarted:false + no target log → snapshot fallback; spawnStarted:true + no targetLogObserved → source-lost (degraded)
})
```

- [ ] **Step 2: Run red** — targeted. Expected: FAIL.
- [ ] **Step 3: Implement** per signatures + spec §11. `rebuildAdmissionPending` rejects fork/discard pre-seed with REBUILD_REQUIRED (consume the holder state from the live-rebuild increment).
- [ ] **Step 4: Run green** — targeted + createSideChat/discard suites. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/fork-seed-store.ts server/fork-seed-store.test.ts server/session-manager.test.ts
git commit -m "feat(transcript): fork/discard pre-seed via ordered projection with spawn markers"
```

---

### Task 5: Envelope/attached epochs + TRANSCRIPT_RESYNC convergence

**Files:**
- Modify: `server/session-manager.ts` (envelope emission ~8274, `transcriptHead`), `server/frame-bridge.ts` (`sendAttached`), `shared/ws-protocol.ts`
- Modify: `src/session-sync/session-synchronizer.ts` (attached epoch compare, rebase fullReset)
- Test: `server/frame-bridge.test.ts`, `src/session-sync/session-synchronizer.seq.test.ts`

**Interfaces:**
- Consumes: Task 1–3 reset history (clearEpoch/rebaseEpoch/lastFullResetGeneration), existing `WsAttached` epoch fields + `REBASE_TRANSCRIPT`/`TRANSCRIPT_RESYNC` actions.
- Produces:
  - envelope gains `lastFullResetGeneration` (latest committed clear/compact/recovery generation), `rebaseEpoch`, `clearEpoch`.
  - `attached` carries `tombstoneEpoch/lifecycleEpoch/rebaseEpoch/clearEpoch` + `reason:'ordered-rebuild'|'clear'` computed from generationHistory vs the subscribe's reported `{adoptedGeneration, lastFullResetGeneration}`.
  - client: rebase `fullReset = frame.lastFullResetGeneration > localFloor`; attached tombstoneEpoch advance (same generation) → `TRANSCRIPT_RESYNC`; clearEpoch advance → full reset.

- [ ] **Step 1: Write the failing test** — `session-synchronizer.seq.test.ts`

```ts
it('rebase with lastFullResetGeneration above the local floor forces full reset (missed clear)', async () => {
  // intent.error set; rebase {generation:7, lastFullResetGeneration:6} > floor → intent wiped (fullReset)
})
it('attached tombstoneEpoch advance at same generation triggers TRANSCRIPT_RESYNC', async () => {
  // adopted gen 5; attached {generation:5, tombstoneEpoch: prev+1} → window reset, intent preserved, refetch
})
```

- [ ] **Step 2: Run red** — targeted. Expected: FAIL.
- [ ] **Step 3: Implement** per signatures + spec §8.3. Client tracks `lastFullResetGeneration` floor (monotonic, max with clearedGeneration).
- [ ] **Step 4: Run green** — targeted. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/frame-bridge.ts shared/ws-protocol.ts src/session-sync/session-synchronizer.ts server/frame-bridge.test.ts src/session-sync/session-synchronizer.seq.test.ts
git commit -m "feat(transcript): rebase/attached epoch convergence and TRANSCRIPT_RESYNC"
```

---

### Task 6: Degraded read-only fence (server) + state surfacing

**Files:**
- Modify: `server/session-manager.ts` (`recordTranscriptFor`, `send`/`sendContent`, `evictTranscript`, fork/discard, `getTranscriptWindow`), `shared/transcript-page.ts`, `server/session-types.ts` (SessionInfo degraded flag)
- Test: `server/session-manager.test.ts`, `server/routes/sessions.test.ts`

**Interfaces:**
- Consumes: holder `degraded`/`rebuildBlocked` (existing from the live-rebuild increment).
- Produces:
  - `recordTranscriptFor` skips durable record + broadcast when `holder.degraded` (failed frame enters no ring/WS, §10).
  - `send`/`sendContent`/`evictTranscript`/fork/discard throw `HttpError(423, 'transcript-degraded')` when degraded (mutation fence).
  - `TranscriptPageResponse` gains `degraded?: boolean`, `rebuildBlocked?: 'client-upgrade-required'`; `getTranscriptWindow` populates from the holder.
  - `SessionInfo` gains `transcriptDegraded?: boolean` for the live `session-update` signal (live degradation surfaces without waiting for a fetch).

- [ ] **Step 1: Write the failing test**

```ts
it('a degraded session refuses send and eviction, and the page carries degraded', async () => {
  // force holder.degraded (corrupt JSONL reconcile); send → 423; evictTranscript → 423; getTranscriptWindow.degraded === true
})
it('recordTranscriptFor drops frames (no ring/seq) while degraded', async () => {
  // degraded holder; emit assistant → headSeq unchanged, ring unchanged
})
```

- [ ] **Step 2: Run red** — targeted. Expected: FAIL.
- [ ] **Step 3: Implement** per signatures + spec §10. The fence lifts only after a successful `retryTranscriptReconcile` (existing) clears degraded.
- [ ] **Step 4: Run green** — targeted. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts shared/transcript-page.ts server/session-types.ts server/session-manager.test.ts server/routes/sessions.test.ts
git commit -m "feat(transcript): degraded read-only fence and page/session surfacing"
```

---

### Task 7: Client Retry recovery UI (banner + retry flow + send-disable)

**Files:**
- Modify: `src/session-store/{types,reducer}.ts` (`transcriptRecovery` state), `src/session-sync/session-synchronizer.ts` (set recovery from page/session-update), `src/components/Composer.tsx` (recovery banner), `src/components/Chat.tsx` (wire retry + composerDisabled), `src/hooks/useApi.ts` (retry call)
- Test: `src/session-store/reducer.test.ts`, `src/session-sync/session-synchronizer.seq.test.ts`, `src/components/Composer.test.tsx`

**Interfaces:**
- Consumes: Task 6 page `degraded`/`rebuildBlocked` + `SessionInfo.transcriptDegraded`; existing `POST /sessions/:id/transcript/reconcile` (200/409/503/404); Composer `.session-ended` / `.chat-panel-resume-btn` banner pattern.
- Produces:
  - store snapshot field `transcriptRecovery: { kind:'degraded'|'blocked'; message?:string } | null` (mirror, independent of transient `intent.error`); action `TRANSCRIPT_RECOVERY` set/clear.
  - synchronizer sets `degraded` from page response + `session-update.transcriptDegraded`; sets `blocked` from a `client-upgrade-required` error frame; clears on a clean page.
  - Composer renders a recovery banner when `transcriptRecovery` present: degraded → "Transcript rebuild failed — history may be incomplete. Sending is disabled." + **Retry rebuild** button; blocked → passive "Waiting for an older tab to reload" notice (NO button). `composerDisabled` includes `transcriptRecovery?.kind === 'degraded'`.
  - Retry handler: `POST /transcript/reconcile` → 200: refetchTail + clear recovery; 409: set blocked message; 503: keep degraded + "still failing"; 404: surface gone.

- [ ] **Step 1: Write the failing test** — `src/components/Composer.test.tsx`

```tsx
it('renders a Retry rebuild banner and disables input when transcriptRecovery is degraded', () => {
  // render Composer with transcriptRecovery={kind:'degraded'} → banner text + Retry button present, editor disabled
})
it('renders a passive blocked notice without a Retry button', () => {
  // transcriptRecovery={kind:'blocked'} → notice present, NO Retry button, editor NOT disabled
})
```

and `session-synchronizer.seq.test.ts`:

```ts
it('a degraded page sets transcriptRecovery and a successful retry clears it', async () => {
  // page.degraded true → snapshot.transcriptRecovery.kind==='degraded'; retry resolves 200 → refetch + recovery null
})
```

- [ ] **Step 2: Run red** — targeted Vitest. Expected: FAIL.
- [ ] **Step 3: Implement** per signatures. Reuse the `.session-ended` banner structure; the Retry button calls the endpoint via the synchronizer/host handler (NOT a plain refetch). Blocked state never disables send (capable tabs keep working on the old generation).
- [ ] **Step 4: Run green** — targeted. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add src/session-store/types.ts src/session-store/reducer.ts src/session-sync/session-synchronizer.ts src/components/Composer.tsx src/components/Chat.tsx src/hooks/useApi.ts src/session-store/reducer.test.ts src/session-sync/session-synchronizer.seq.test.ts src/components/Composer.test.tsx
git commit -m "feat(transcript): client degraded recovery banner with Retry rebuild"
```

---

### Task 8: Plugin typed reset signal

**Files:**
- Modify: `server/session-plugin-subscription.ts`, `shared/app-plugins/*` (SessionEventOut variant), `server/app-plugins/event-bus.ts`
- Test: `server/session-plugin-subscription.test.ts`

**Interfaces:**
- Consumes: Task 5 envelope; existing `pluginSubscribers` (separate from browser hub).
- Produces: `SessionEventOut` gains typed `transcript-rebased` variant; `SessionSubscriptionRegistry.notify` forwards it unwrapped (not `{kind:'message'}`); only plugins declaring orderedRebaseV1 receive it; incapable plugins get `reset-required` and must re-subscribe. ordered-rebuild/recovery does NOT cancel invocations or clear the task-list snapshot (spec §8.3).

- [ ] **Step 1: Write the failing test**

```ts
it('a capable plugin receives a typed transcript-rebased; an incapable one gets reset-required', async () => {
  // rebuild envelope → capable registry notify({kind:'transcript-rebased',...}); incapable → reset-required, invocation NOT cancelled
})
```

- [ ] **Step 2: Run red** — targeted. Expected: FAIL.
- [ ] **Step 3: Implement** per signatures + spec §8.3 plugin protocol.
- [ ] **Step 4: Run green** — targeted. Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add server/session-plugin-subscription.ts server/app-plugins/event-bus.ts shared/app-plugins server/session-plugin-subscription.test.ts
git commit -m "feat(transcript): typed plugin reset signal with reset-required for incapable plugins"
```

---

## Self-Review

**1. Spec coverage:** §8.3 reset journal two-phase + recovery + startup fence → Tasks 1–3; envelope/attached epochs + TRANSCRIPT_RESYNC + lastFullResetGeneration → Task 5; §11 fork/discard pre-seed + spawn markers + turn-boundary slicer → Task 4; §10 degraded fence + Retry → Tasks 6–7; §8.3 plugin typed reset → Task 8. App `/clear` X→Y explicitly excluded from journal (Task 3). lifecycleEpoch dedicated counter remains carried by existing lifecycle frames (noted in T7b plan; not re-built here).

**2. Step scan:** each step is one action; implementation steps give signatures + spec pointers, not bodies. No TBD lines.

**3. Type consistency:** `ResetJournal` methods, `GenerationRecord`, `resetGeneration`, `TranscriptPageResponse.degraded/rebuildBlocked`, `transcriptRecovery`, `WsAttached` epochs, `REBASE_TRANSCRIPT`/`TRANSCRIPT_RESYNC` consumed by name match existing modules + Task definitions. `HttpError(423,'transcript-degraded')` used consistently in Task 6.

**4. Review Focus:** RF1 Task 1/2, RF2 Task 2, RF3 Task 6/7, RF4 Task 4, RF5 Task 5 — each has a test.

**5. Proportion:** eight tasks wiring/extending existing tested machinery (writer, sidecar reset batches, reducer actions, Composer banner). Tasks 6–7 are independent and deliver the user-visible recovery alone; the plan pins files/signatures/tests and points to spec sections for algorithm detail.

**Known coupling risks for the executor:** Task 2 must preserve the synchronous publish block's no-await invariant (continueGeneration → wipe → broadcast → pushCompactFrames) while moving the reset batch + journal commit BEFORE it. Task 6's fence strands users unless Task 7's Retry UI lands with it — execute 6+7 together. Task 4's `spawnStarted`/`targetLogObserved` ordering is load-bearing for source-lost correctness. Task 5's client `lastFullResetGeneration` floor must be monotonic (max with clearedGeneration, never lower).