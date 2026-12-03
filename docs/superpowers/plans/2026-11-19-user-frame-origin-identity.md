# User-Frame Origin Identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the pump's content-shape echo inference with positive frame-origin identity so CLI synthetic user frames can never hijack prompt pairing or turn state, and compact summaries reach the transcript as themselves.

**Architecture:** One classifier at ingestion decides a null-parent user frame's origin (tool-result / task-notification / host-echo by send-ledger uuid membership / cli-synthetic by SDK markers / cli-other). Synthetic frames are forwarded with server-stamped visibility markers matching disk truth; `turnActive` follows input consumption for both providers; turn-end semantics are passed explicitly from the pump; withdrawal and the interrupt heal read a new consumption fact `c` on ledger entries instead of echo-pairing residue. The client's boundary-adjacency heuristic is deleted in favor of the frame marker.

**Tech Stack:** TypeScript (Node server + React client, two tsconfigs), vitest (`globals: false`, jsdom for client hooks), Hono, `@anthropic-ai/claude-agent-sdk` 0.3.311 (external, spawns CLI 2.1.311).

**Spec:** `.agents/notes/proposed/architecture/2026-11-19-user-frame-origin-identity.md` (design record + verified runtime facts; read it first — the probe evidence is the argument for every decision here).

## Global Constraints

- Supported SDK contract is the pinned 0.3.311 / CLI 2.1.311 behavior verified in the spec: host prompt echoes do not stream; synthetic frames carry `isSynthetic`/`isReplay` live but lack `isCompactSummary`/`isMeta`; disk preserves host-minted uuids. No speculative fallbacks for older SDK shapes.
- Never add defensive guards for unproven states; unknown frame classes fail visible (forward + debug log), never silent turn-state mutation.
- All diagnostic logging via `createLogger(scope)`; never bare `console.*` on the server.
- Git never through a shell; `runGit()` only (untouched by this plan, but any test fixture must obey).
- CSS colors only via theme variables (no CSS changes expected).
- `npm run typecheck` runs BOTH tsconfigs; `npm run test` = vitest run; `npm run verify:agent-notes` gates the note.
- Do not touch the uncommitted `server/transcript-writer.ts` / `server/session-manager.test.ts` T7b work-in-progress beyond what a task explicitly names; rebase conflicts around it are resolved by keeping both changes.
- Every task ends green: `npm run typecheck && npm run test` before its commit. Full-diff `code-review` skill run is Task 6, before any commit lands on main per CLAUDE.md (task commits during execution are on a feature branch).

## Review Focus

- **Host compact seed echo** (uuid ∉ ledger, `isSynthetic+isCompactSummary`, same text as the app-broadcast seed): must not render a second recap card — Task 2 keeps and tests the `duplicateCompactSummary` dedup ahead of the classifier.
- **Mid-turn steering still works**: a supplement sent during a live turn injects at the next hook boundary and flips to `injected` — Task 3 pins it (the admission change must not close mid-turn).
- **Fork/resume with historical re-minted mappings**: `v`-keyed exact rewrite still bridges old rows; the new `c` stamp never disturbs `v` — Task 4 pins it alongside the existing bridge tests.
- **Queued-then-consumed prompt**: delivery badge flips queued→consumed (ring `consumedAt`, pinned by Task 6's capstone) and Stop never withdraws it (ledger `c`, pinned by Task 4).
- **A new CLI synthetic frame class with no markers** (`cli-other`): renders or hides via existing predicates, is logged, and never pairs or arms a turn — Task 2 pins the forwarding + no-side-effect contract.

## File Structure

- `shared/user-frames.ts` — gains `classifyUserFrameOrigin` (the single origin decision) and `isHumanUserMessage` + `userMessageOriginKind` (moved verbatim from the client; dependencies already shared). One responsibility: classify user-role frames for every consumer.
- `shared/task-list.ts` — loses `isGenuineUserInputFrame` (deleted once its last consumer migrates).
- `server/session-pump.ts` — ingestion rewiring: classifier call, synthetic marker stamping, boundary flag, explicit `settlesTurn` to `onTurnSettling`.
- `server/session-manager.ts` — `onPromptEcho` exact-uuid + no turn state; `onInputConsumed` turnActive + `c` stamp; withdrawal/heal consumption facts; `drainAndRequeueSteered(settlesTurn)`.
- `server/prompt-uuid-store.ts` — `PromptUuidEntry` gains optional `c?: number`.
- `server/tasklist-state.ts`, `src/utils/task-events.ts` — task-staleness scanners migrate to `isHumanUserMessage`.
- `src/session-store/normalize.ts` — marker-only `isCompactSummary`, `isMeta` hide, re-export moved predicates.
- Tests live beside each file (existing convention).

---

### Task 1: Shared origin classifier + human-frame predicate move

**Files:**
- Modify: `shared/user-frames.ts`, `shared/user-frames.test.ts`
- Modify: `src/session-store/normalize.ts:367-409` (move out, re-export), `src/session-store/normalize.test.ts` (imports follow)
- Modify: `server/tasklist-state.ts:30,50-51`, `src/utils/task-events.ts:11` (scanner migration)
- NOT yet: `shared/task-list.ts` deletion (pump still imports it until Task 2)

**Interfaces:**
- Produces: `classifyUserFrameOrigin(msg: UserFrameClassifierShape, isSentUuid: (uuid: string) => boolean): 'tool-result' | 'task-notification' | 'host-echo' | 'cli-synthetic' | 'cli-other'` — null-parent user frames only; caller checks `type === 'user' && parent_tool_use_id == null` first. Ladder: `userMessageHasToolResult` → `isTaskNotificationUserMessage` → `isSynthetic === true || isReplay === true || isCompactSummary === true` → `isSentUuid(msg.uuid)` → `'cli-other'`.
- Produces: `isHumanUserMessage(msg)` and `userMessageOriginKind(msg)` exported from `shared/user-frames.ts` (bodies unchanged from `normalize.ts`; loose structural msg type matching the file's existing style). `normalize.ts` re-exports both so existing client imports keep working.

- [ ] **Step 1: Write failing classifier tests** in `shared/user-frames.test.ts` — table-driven over the probe-verified shapes:
```ts
// isSentUuid = (u) => u === 'sent-1'
expect(classifyUserFrameOrigin(userText('sent-1'), isSent)).toBe('host-echo')
expect(classifyUserFrameOrigin({ ...userText('foreign'), isSynthetic: true }, isSent)).toBe('cli-synthetic')
expect(classifyUserFrameOrigin({ ...userText('foreign'), isReplay: true }, isSent)).toBe('cli-synthetic')
expect(classifyUserFrameOrigin({ ...userText('foreign'), isCompactSummary: true }, isSent)).toBe('cli-synthetic')
expect(classifyUserFrameOrigin(userText('foreign'), isSent)).toBe('cli-other')
expect(classifyUserFrameOrigin(toolResultFrame('t1'), isSent)).toBe('tool-result')
expect(classifyUserFrameOrigin(taskNotificationFrame(), isSent)).toBe('task-notification')
// marker outranks ledger: a marked frame with a sent uuid is still synthetic
expect(classifyUserFrameOrigin({ ...userText('sent-1'), isSynthetic: true }, isSent)).toBe('cli-synthetic')
```
- [ ] **Step 2: Run** `npx vitest run shared/user-frames.test.ts` — expect FAIL (function not exported).
- [ ] **Step 3: Implement** `classifyUserFrameOrigin` with the ladder above; move `userMessageOriginKind` + `isHumanUserMessage` bodies into `shared/user-frames.ts`; `normalize.ts` imports and re-exports them (delete the local bodies).
- [ ] **Step 4: Migrate scanners** — `server/tasklist-state.ts` and `src/utils/task-events.ts` replace `isGenuineUserInputFrame(line)` with `isHumanUserMessage(line)` (keep the existing `isSidechain !== true` guard in tasklist-state). Add one test per scanner: a synthetic skill-injection frame (`isSynthetic:true`, text "Base directory for this skill: …") after the last real prompt does NOT move the last-user-input boundary.
- [ ] **Step 5: Run** `npm run typecheck && npx vitest run shared/user-frames.test.ts server/tasklist-state.test.ts src/utils/task-events.test.ts src/session-store/normalize.test.ts` — expect PASS (adapt test-file names to what exists; find with glob if a named test file is absent).
- [ ] **Step 6: Commit** `feat(shared): user-frame origin classifier + human-frame predicate`.

### Task 2: Pump ingestion rewiring

**Files:**
- Modify: `server/session-pump.ts:1156-1181` (dedup + echo branch), ring-append path ~1558-1577, `PumpDeps.onTurnSettling` signature `:816` (signature only; semantics in Task 3)
- Modify: `server/session-manager.ts:4324-4337` (`onPromptEcho`)
- Modify: `shared/task-list.ts` (delete `isGenuineUserInputFrame`), `shared/task-list.test.ts` (delete its describe block), pump import `:36`
- Test: `server/session-pump.test.ts`, `server/session-manager.test.ts` (echo-pairing tests)

**Interfaces:**
- Consumes: `classifyUserFrameOrigin` (Task 1); `isLocalCommandLogUserMessage` from `shared/message-visibility.ts`.
- Produces: pump forwards `cli-synthetic`/`cli-other` user frames into ring/broadcast/seq with stamped markers; `deps.onPromptEcho(session, echoUuid)` now means "exact-uuid echo of a ledger send" only.

- [ ] **Step 1: Write failing pump tests** (fake-handle style already in `session-pump.test.ts`):
  - summary: feed `system/compact_boundary` then a user frame `{uuid:'sum-1', isSynthetic:true, message:{role:'user',content:[{type:'text',text:'This session is being continued…'}]}}` → frame enters `session.history` with `isCompactSummary === true`; `onPromptEcho` NOT called; `turnActive` untouched.
  - stdout after result: feed a non-empty result, then `{uuid:'out-1', isReplay:true, content:'<local-command-stdout>Compacted</local-command-stdout>'}` → in history, NOT marked `isCompactSummary`, `turnActive === false` after.
  - skill injection: `{uuid:'skill-1', isSynthetic:true, text:'Base directory for this skill: …'}` with no preceding boundary → in history with `isMeta === true`.
  - ledger echo: send-ledger entry `u:'sent-1'`, feed `{uuid:'sent-1', type:'user', text:'hello'}` → dropped from history, `onPromptEcho` called with `'sent-1'`.
  - cli-other: `{uuid:'foreign', text:'plain'}`, no markers, not in ledger → in history unchanged, no pairing, no turn stamp.
  - host seed dedup: pre-seed history with an app-broadcast `{isSynthetic:true, isCompactSummary:true, text:'SEED'}`, feed the same-text echo with a foreign uuid → NOT appended twice.
- [ ] **Step 2: Run** the new tests — expect FAIL.
- [ ] **Step 3: Rewire the pump.** Keep `duplicateCompactSummary` dedup first (unchanged). Replace the `isGenuineUserInputFrame` branch with: build `isSentUuid` from `session.promptUuids` `u` values; call `classifyUserFrameOrigin`. `host-echo` → existing `onPromptEcho` + drop. `cli-synthetic` → stamp markers, then fall through to normal ring/broadcast/seq (no `continue`): pump-local `let pendingCompactSummary = false`, set true when a `system/compact_boundary` passes; the first `cli-synthetic` user frame while true gets `isCompactSummary = true` and clears the flag; any other `cli-synthetic` user frame failing `isLocalCommandLogUserMessage` gets `isMeta = true`. `cli-other` → `log.debug` with uuid, fall through unchanged. `tool-result`/`task-notification` → existing paths unchanged. Delete `isGenuineUserInputFrame` and its tests/import.
- [ ] **Step 4: `onPromptEcho` exact pairing.** Find the entry with `e.u === echoUuid && e.v == null`; set `v = echoUuid`; save sidecar. Delete the oldest-unpaired FIFO lookup and the `s.turnActive = true` line. Update the docblock (echo no longer proves turn start — consumption does, Task 3).
- [ ] **Step 5: Run** `npm run typecheck && npx vitest run server/session-pump.test.ts server/session-manager.test.ts shared/task-list.test.ts` — expect PASS; fix any existing test that encoded FIFO pairing or echo-driven turnActive to the new contract (name the changed assertions in the commit message).
- [ ] **Step 6: Commit** `fix(pump): classify user-frame origin by identity; forward synthetic frames`.

### Task 3: Turn lifecycle — consumption arms, explicit settle closes

**Files:**
- Modify: `server/session-manager.ts:7864-7909` (`onInputConsumed`), `:7830-7839` (`drainAndRequeueSteered`), `:10242-10253` (`onTurnSettling` dep)
- Modify: `server/session-pump.ts:816` (`PumpDeps.onTurnSettling?: (session: Session, settlesTurn: boolean) => void`), `:1797` (call site)
- Modify: `server/prompt-uuid-store.ts:36` (`PromptUuidEntry` gains `c?: number`)
- Test: `server/session-manager-steering.test.ts`, `server/session-manager.test.ts`, `server/providers/claude/steering.test.ts`

**Interfaces:**
- Consumes: ledger entries `{u, v?, c?}`; `localCommandOf` from `shared/results.ts` (already imported in pump).
- Produces: `turnActive === true` after consumption of a `shouldQuery !== false` top-level prompt (both providers); `c` stamped on the matching ledger entry; `onTurnSettling(s, settlesTurn)` where the pump computes `settlesTurn = !(emptyResult && localCommandOf(msg) === null)`.

- [ ] **Step 1: Write failing tests:**
  - admission: drive a turn whose result is `{num_turns:0, usage:all-zero, local_command:'compact'}` (the probe-verified empty shape) → `handle.noteTurnSettled` called once; a subsequent plain-text send while idle goes to `enqueueUserMessage`, NOT `enqueueSupplement`.
  - bookend preserved: an empty result with NO `local_command` mid-turn → `noteTurnSettled` NOT called; a pending supplement still injects at the next hook boundary (existing steering test pattern).
  - consumption: `onInputConsumed` on a claude handle (`echoesUserPrompts` true/undefined) sets `turnActive === true` and stamps `c` on the ledger entry with matching `u`; a `{shouldQuery:false}` seed consumption sets neither.
  - phantom regression: after a result clears state, a synthetic stdout frame through the pump leaves `turnActive === false` (overlaps Task 2's pump test; here assert the manager-level gate: `trySteerMessage` returns false for the next send).
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.** `onInputConsumed`: replace the `echoesUserPrompts === false` gate on `turnActive` with an unconditional `s.turnActive = true` guarded by `(msg as {shouldQuery?:boolean}).shouldQuery !== false`; keep native's `v := uuid` self-pairing inside its existing branch; stamp `c = consumedAt` on the exact-`u` ledger entry for both providers. Inspect the compact-seed message shape first (`sendControlMessage` / `seedCompactSummary` path) and confirm the `shouldQuery:false` guard matches reality — if the claude seed carries no such flag, gate on ledger membership instead (a seed has no entry) and pin that in the test. `drainAndRequeueSteered(s, settlesTurn)`: `if (!settlesTurn) return`; pump call site computes it as above.
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run server/session-manager-steering.test.ts server/session-manager.test.ts server/providers/claude/steering.test.ts` — expect PASS.
- [ ] **Step 5: Commit** `fix(turn): consumption arms turnActive; local-command results settle steering admission`.

### Task 4: Withdrawal + interrupt heal on consumption facts

**Files:**
- Modify: `server/session-manager.ts:4490-4552` (withdrawal set + `stillUnpaired`), `:4592-4608` (heal probe)
- Test: `server/session-manager.test.ts` (interrupt/withdrawal suites), `server/prompt-uuid-store.test.ts`

**Interfaces:**
- Consumes: ledger `c` (Task 3); `countQueuedUserTurns` is NOT used here (ring-based; the ledger is the authority for withdrawal).
- Produces: withdrawal eligibility = ledger entry with `c == null`; heal = `pendingTurns>0 && queueDepth===0 && !turnActive && !(s.promptUuids ?? []).some(e => e.c == null)`.

- [ ] **Step 1: Write failing tests:**
  - stuck-scenario heal: session with `pendingTurns=1`, `turnActive=false`, empty queue, ledger entries all `c`-stamped (or empty), a withdrawn steer → interrupt clears `pendingTurns`/`workingSince`.
  - consumed-not-withdrawable: a prompt with `c` stamped whose uuid appears in a fake interrupt receipt → NOT removed from history.
  - unconsumed-withdrawable: a ledger entry without `c` in the host queue → withdrawn, entry removed, `withdrawnUuids` updated (existing behavior, now keyed on `c`).
  - bridge intact: a historical `{u,v}` mapping with `v !== u` and no `c` still rewrites via `rewriteSeedPromptUuids` exactly (existing test stays green; add one where a `c`-stamped entry coexists with a re-minted `v`).
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.** Rename `queuedUserUuids`/`stillUnpaired` to consumption semantics (`c == null`), update the two comment blocks that teach echo-pairing semantics, swap the heal's unpaired condition for the unconsumed condition. Keep the steer-leftover withdrawal path (steers have no ledger entry) unchanged.
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run server/session-manager.test.ts server/prompt-uuid-store.test.ts` — expect PASS.
- [ ] **Step 5: Commit** `fix(interrupt): withdrawal and dead-state heal read consumption, not echo residue`.

### Task 5: Client — marker sole authority

**Files:**
- Modify: `src/session-store/normalize.ts:174-179` (isCompactSummary derivation), `shared/message-visibility.ts:64` (`shouldHideByDefault` gains `isMeta`)
- Test: `src/session-store/normalize.test.ts`, `src/components/message-list/views/compact-boundary.test.tsx`, `src/session-store/transcript-log.test.ts:730-750` (adjacency-encoded test)

**Interfaces:**
- Consumes: server-stamped `isCompactSummary`/`isMeta` (Task 2); disk frames already carry both.
- Produces: `TranscriptItem.isCompactSummary === (msg.isCompactSummary === true)`; `shouldHideByDefault` true for `isMeta` user frames.

- [ ] **Step 1: Write failing tests:**
  - user message immediately after a `compact_boundary` item with NO marker → `isCompactSummary === false`, renders as a user row (the exact mislabel regression).
  - marked summary after boundary → `isCompactSummary === true` (existing test, keep).
  - `isMeta:true` user frame → `shouldHideByDefault === true`.
  - Update `transcript-log.test.ts`'s boundary+user fold test to the marker contract (its comment already disclaims the derivation).
- [ ] **Step 2: Run** — expect FAIL on the no-marker case.
- [ ] **Step 3: Implement.** Delete the adjacency clause (keep `msg.isCompactSummary ||` → `msg.isCompactSummary === true`); add `if (msg.type === 'user' && (msg as {isMeta?:boolean}).isMeta === true) return true` to `shouldHideByDefault` (mirror the existing loose-shape style).
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run src/session-store/normalize.test.ts src/session-store/transcript-log.test.ts src/components/message-list/views/compact-boundary.test.tsx` — expect PASS.
- [ ] **Step 5: Commit** `fix(client): compact-summary marker is the sole authority; hide isMeta frames`.

### Task 6: End-to-end regression, docs, review

**Files:**
- Test: `server/session-manager.test.ts` (new integration suite)
- Modify: `CLAUDE.md` (echo docblock in Conventions; steering frame-list note), `docs/superpowers/specs/2026-10-14-mid-run-steering-design.md` (§6.3 FIFO-echo invariant → consumption facts)
- Modify: `.agents/notes/proposed/architecture/2026-11-19-user-frame-origin-identity.md` → move to `implemented/`, rewrite per the notes README (Proposal→Decision, Acceptance/Risks→Consequences, present tense)

**Interfaces:**
- Consumes: everything above.
- Produces: the shipped invariant, documented where the next contributor reads it.

- [ ] **Step 1: Write the failing end-to-end test** (fake handle emitting the probe-verified sequence): send `/compact` → handle emits `compact_boundary`, summary user frame (`isSynthetic:true`, unmarked), stdout user frame (`isReplay:true`) AFTER the empty `local_command:'compact'` result → assert: summary in history marked `isCompactSummary`, stdout in history unmarked, `turnActive===false`, admission closed. Then `sm.send(id,'继续')` → assert the message reached `enqueueUserMessage` (SDK input), `steeredInFlight` empty, ring entry gains `consumedAt` on the handle's consume callback; emit the next result → `pendingTurns===0`, `workingSince===undefined`. Client-side: build items from the resulting history → the summary item `isCompactSummary===true`, the "继续" item `isCompactSummary===false`.
- [ ] **Step 2: Run** — expect PASS if Tasks 1-5 are correct (this is the capstone; if it fails, the failing assertion names the task to revisit — do not patch around it).
- [ ] **Step 3: Update docs.** CLAUDE.md: replace the "SDK 0.3 does echo top-level user input" convention with the verified contract (no host echoes on the pinned SDK; synthetic frames classified by identity; consumption arms turn state). Steering spec §6.3: requeue backfill still records ledger entries, but pairing/withdrawal read `c`, not FIFO echoes. Move + rewrite the agent note; run `npm run verify:agent-notes`.
- [ ] **Step 4: Full verification** `npm run typecheck && npm run test && npm run lint && npm run verify:agent-notes` — expect all PASS.
- [ ] **Step 5: Review.** Run the `code-review` skill on the full branch diff (`git diff main...HEAD`), verify each finding against the code, fix confirmed issues, re-run review on non-trivial fixes. Only then merge/commit to main per CLAUDE.md.
- [ ] **Step 6: Commit** docs + note move (`docs: user-frame origin identity contract`); the review-fix commits precede it.
