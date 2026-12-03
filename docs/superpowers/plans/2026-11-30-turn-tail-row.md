# Turn-Tail Row Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the transcript's divider family (result / error / rate-limit / permission-denied) with a left-aligned turn-tail action row: copy / fork / rewind ghost buttons + a usage indicator (hover detail card) + a context-usage ring, with warn/danger status variants.

**Architecture:** Three server changes feed the row truthful data — native's success result carries turn-accumulated usage, the native host adapter attaches the core's in-process context facts to each projected result frame, and the pump stamps a derived `context_usage_lite` onto the frame before durable ingest / ring append / broadcast so live, reconnect replay, and restart replay agree. The client resolves per-turn anchors in the existing transcript-row backward scan and renders the row through two new components (`TurnTailRow`, `StatusRow`) composed from the existing `.pill` / `.icon-btn` / `HoverPopover` vocabulary.

**Tech Stack:** TypeScript, React 19, Hono, vitest (server Node / client happy-dom), existing CSS token system.

**Spec:** `docs/superpowers/specs/2026-11-30-turn-tail-row-design.md` (read it; the plan argues from it). DSH research: `docs/research/2026-11-30-dsh-turn-result-line.md`.

> **Revision (2026-12-01, shipped):** `12164062` replaced the usage/ctx *pill* faces with
> hover-reveal **icon indicators** — a `DatabaseGlyph` (`.turn-tail-usage`, `tabIndex=0`,
> `aria-label="Turn usage details"`, no click action) and a usage-proportional ctx ring
> (`.turn-tail-ctx` + collapsed `.turn-tail-ctx-detail`), both on a 26×26 slot at
> `--gap-actions`. No token text sits on the resting row; exact accounting is in the
> hover/focus card only. The implementation is authoritative, so the face-level clauses
> below are read through this revision.

## Global Constraints

- No new color hex: every color rides existing tokens; dark (`:root`) and light (`[data-theme="light"]`) both follow automatically.
- Pill anatomy: `.pill` base + semantic class carrying ONLY color deltas, for status and provenance pills; the usage/ctx indicators are icon slots (26×26, revised 2026-12-01) and are not `.pill` members. Buttons ride `.icon-btn` (26×26 ghost), no bespoke geometry. Update `pill-anatomy.test.ts` / `radius-roles.test.ts` / `card-btn-anatomy.test.ts` pins for new members.
- Fail-closed: missing input/output → no usage indicator; missing ctx facts → no ctx ring; missing anchor → the dependent button does not render. Cache buckets are optional detail rows, never guessed.
- The pump is the SINGLE writer of `context_usage_lite`; no post-append mutation. Capacity metadata never enters the neutral native session log.
- Native context accounting (`lastUsage` / `endUsage`) keeps LAST-round facts; only the emitted result frame's usage becomes turn-accumulated.
- UI copy is plain English, sentence case. Token shorthand lowercase k (`formatTokens`); detail values exact with thousands separators.
- `TurnChangesCard` stays unchanged, rendered after the tail row. No cost display. No process folding.
- Execution happens in an isolated worktree (shared dirty tree — see `superpowers:using-git-worktrees` at execution time).
- Every commit passes self-review; the final task runs the `code-review` skill on the full branch diff (CLAUDE.md mandate).

## Review Focus

- Old persisted result frames (pre-change sidecar entries) replay with no stamp → row renders, ctx ring absent, no crash. Pinned in Task 3.
- Interrupted turn whose last assistant dangles a `tool_use` → fork never POSTs that uuid; it resolves the previous safe anchor or hides. Pinned in Task 7.
- Non-caching transport (no cache buckets in usage) → pill shows input+output total; detail omits cache rows and hit rate. Pinned in Task 5.
- Result row at a history page head (turn content partially loaded) → anchors null → action buttons absent, pills still render. Pinned in Task 4.
- Adapter's `getContextUsage` probe rejects mid-projection → the result frame still yields, facts absent, turn-end delivery not blocked. Pinned in Task 2.

---

### Task 1: Native success result carries turn-accumulated usage

**Files:**
- Modify: `server/providers/native/loop.ts:337-342,683-701`
- Test: `server/providers/native/loop.test.ts`

**Interfaces:**
- Consumes: existing `addUsage(a, b)` helper (used at loop.ts:341), `TokenUsage` from vocabulary.
- Produces: the neutral `result` event's `usage` = turn total on BOTH success and error paths (error path already does this via `turnStats.usage`, native-session.ts:3381). The loop's RETURN value `{usage, ...}` stays last-round — `native-session.ts:3321-3323` (`lastUsage`/`endUsage`) and subagent consumers are untouched.

- [ ] **Step 1: Write the failing test**

In `loop.test.ts`, a two-round turn (reuse the existing multi-round fixture pattern; `num_turns` 2): assert the emitted `result` event's `usage.input_tokens` equals the SUM of both rounds' input tokens (and same for output), while the value returned by `runTurn` (the accounting lens) equals the SECOND round's usage. Existing single-round tests must stay green (sum of one = that round).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run server/providers/native/loop.test.ts -t "turn-accumulated"`
Expected: FAIL — emitted usage equals last round only.

- [ ] **Step 3: Implement**

In the round loop, accumulate a local `let turnUsage: TokenUsage` via `addUsage(turnUsage, roundUsage)` beside the existing `deps.turnStats` accumulation (loop.ts:338-342). At the success emission (loop.ts:684-699) emit `usage: turnUsage`; keep `return { usage, numTurns, finalText, isError }` unchanged. Do NOT change the neutral event's field set.

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/providers/native/loop.test.ts server/providers/native/native-session.test.ts server/providers/native/e2e-slash.test.ts`
Expected: PASS (the e2e/native-session suites pin result usage shapes — if a pin asserted last-round-on-success, update it to the turn total with a comment citing the spec).

- [ ] **Step 5: Commit**

```bash
git add server/providers/native/loop.ts server/providers/native/loop.test.ts
git commit -m "fix(native): success result carries turn-accumulated usage"
```

---

### Task 2: Native adapter attaches context facts to projected result frames

**Files:**
- Modify: `server/providers/native-host-frame-adapter.ts` (wrapNativeCore's messages projection loop, ~788+)
- Test: `server/providers/native-host-frame-adapter.test.ts`

**Interfaces:**
- Consumes: `core.getContextUsage?.({detail:'summary'})` (core-contract.ts:159) resolving `{totalTokens, measuredTotalTokens, maxTokens, model, autoCompactThreshold, ...}` (native-session.ts:4334-4346).
- Produces: projected SDK result frames gain a host-only field `context_usage_facts?: { totalTokens: number; maxTokens: number; model: string }`. Host-frame vocabulary only — the neutral event and v3 log are untouched. Task 3 reads this exact field name.

- [ ] **Step 1: Write the failing tests**

In `native-host-frame-adapter.test.ts`: (a) a core stub whose `getContextUsage` resolves `{totalTokens: 50000, maxTokens: 1000000, model: 'm'}` → the projected result frame carries `context_usage_facts` with those three values; (b) a core stub whose `getContextUsage` REJECTS → the result frame still yields, `context_usage_facts` absent; (c) a core with no `getContextUsage` → field absent. Non-result frames never carry the field.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/providers/native-host-frame-adapter.test.ts -t "context_usage_facts"`
Expected: FAIL — field undefined.

- [ ] **Step 3: Implement**

In wrapNativeCore's async messages loop, when the projected frame is `type: 'result'`, `await core.getContextUsage?.({ detail: 'summary' })` and attach the three fields. On rejection: `log.debug` and omit (fail-closed is the contract — the pill hides; a real probe failure must not block turn-end delivery). Keep the pure projection functions sync; the await lives in the loop only.

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/providers/native-host-frame-adapter.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/providers/native-host-frame-adapter.ts server/providers/native-host-frame-adapter.test.ts
git commit -m "feat(native): attach in-process context facts to projected result frames"
```

---

### Task 3: Pump stamps context_usage_lite before durable ingest

**Files:**
- Modify: `server/session-pump.ts` (hoist the result derivation block 1744-1816 above the ingest at 1685; new helper beside `liteContextUsageFromResult` ~2842)
- Test: `server/session-pump.test.ts` (locate the existing pump test file; if named differently, follow the repo's pump-test convention)

**Interfaces:**
- Consumes: Task 2's `context_usage_facts`; existing `liteContextUsageFromResult(msg, lastSdkAutoCompact, opts)` and `LiteContextUsage {totalTokens, maxTokens, percentage, ...}` (session-pump.ts:2179).
- Produces: result frames carry `context_usage_lite?: { percentage: number; totalTokens: number; maxTokens: number }` on ALL publication paths — `deps.onDurableMessage` (seq store), `pushBounded` ring, subscriber broadcast, and `deps.recordResultFrame` sidecar (1900) — because the stamp lands on the msg object BEFORE the ingest block at 1685. New exported helper `liteContextUsageFromFacts(facts: unknown): LiteContextUsage | null`.

- [ ] **Step 1: Write the failing tests**

(a) Claude-shaped result (usage + modelUsage + iterations) → the frame passed to `onDurableMessage`, the ring entry, the broadcast frame, and the `recordResultFrame` payload ALL carry the same `context_usage_lite` (percentage/totalTokens/maxTokens from the derivation). (b) Native-shaped result (no modelUsage) WITH `context_usage_facts: {totalTokens: 50000, maxTokens: 1000000, model: 'm'}` → stamped with percentage 5. (c) Facts absent + derivation null (aggregate wire) → NO stamp, and the reconcile probe still fires. (d) Malformed facts (`maxTokens: 0`, negative, non-finite, missing) → no stamp. (e) A result frame with NO stamp (simulating an old sidecar entry) passes through ingest unchanged — the stamp is additive, never required.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/session-pump.test.ts -t "context_usage_lite"`
Expected: FAIL — field undefined / derivation still post-append.

- [ ] **Step 3: Implement**

1. Add `liteContextUsageFromFacts`: validate `totalTokens`/`maxTokens` finite, `maxTokens > 0`, `totalTokens >= 0`; compute `percentage` with the SAME rounding `liteContextUsageFromResult` uses (extract the shared computation if it is inline there). Return null on any violation.
2. Hoist the whole `if (msg.type === 'result') { ... }` derivation block (emptyResult/zeroUsage classification, aggregate-wire latch, `liteContextUsageFromResult`, firstTurn instrumentation, `applyContextUsage`) to immediately BEFORE `if (isTranscriptMessage(msg))` at 1685. Extend the derivation: `resultUsage = liteContextUsageFromResult(...) ?? liteContextUsageFromFacts((msg as { context_usage_facts?: unknown }).context_usage_facts)`.
3. Immediately after the derivation, stamp: when `resultUsage` is non-null, write `context_usage_lite = { percentage, totalTokens, maxTokens }` onto msg. The downstream reconcile gate (1922-1927) keeps reading `resultUsage` unchanged.

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/session-pump.test.ts`
Expected: PASS — including the existing context-usage / reconcile / aggregate-wire suites (the hoist must not change their behavior).

- [ ] **Step 5: Commit**

```bash
git add server/session-pump.ts server/session-pump.test.ts
git commit -m "feat(pump): stamp context_usage_lite on result frames before publication"
```

---

### Task 4: Client types + per-turn anchors in the row model

**Files:**
- Modify: `src/types.ts` (SdkMessage result narrowing), `src/components/message-list/transcript-rows.ts:74-99,378-389`
- Test: `src/components/message-list/transcript-rows.test.ts` (locate existing; follow repo convention)

**Interfaces:**
- Consumes: Task 3's `context_usage_lite` field name.
- Produces: `TranscriptRow.turnAnchors?: { userUuid: string | null; assistantUuid: string | null }` — set ONLY on result rows. `userUuid` = the turn's top-level user message uuid (rewind anchor); `assistantUuid` = the turn's last assistant uuid (fork/copy anchor). Either is null when the backward scan cannot see it (page head). SdkMessage gains optional `context_usage_lite?: { percentage: number; totalTokens: number; maxTokens: number }`.

- [ ] **Step 1: Write the failing tests**

(a) A normal turn (user → assistant → result) → the result row's `turnAnchors` = both uuids. (b) A result whose turn content is cut off at the page head (no user/assistant above within the window) → the existing orphan guard still drops the row when NOTHING is visible; when only an assistant is visible, `userUuid` is null and `assistantUuid` is set. (c) Multi-assistant turn → `assistantUuid` is the LAST assistant. (d) Non-result rows never carry `turnAnchors`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/components/message-list/transcript-rows.test.ts -t "turnAnchors"`
Expected: FAIL — field undefined.

- [ ] **Step 3: Implement**

Extend the orphan-guard backward scan (transcript-rows.ts:378-389) to capture, in the SAME walk: the first `assistant` uuid encountered (= last assistant) and the first top-level `user` uuid encountered (= the turn's user message; skip synthetic/injection user frames using the existing classification helpers in scope). Attach `turnAnchors` to the result row when the guard keeps it. Add the optional field to `TranscriptRow` and the result narrowing in `src/types.ts`.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/message-list/transcript-rows.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/components/message-list/transcript-rows.ts src/components/message-list/transcript-rows.test.ts
git commit -m "feat(transcript): resolve per-turn anchors on result rows"
```

---

### Task 5: TurnTailRow + StatusRow components

**Files:**
- Create: `src/components/message-list/TurnTailRow.tsx`, `src/components/message-list/StatusRow.tsx`
- Create: `src/components/message-list/TurnTailRow.test.tsx`
- Modify: `src/styles/messages.css` (add `.turn-tail` family; deletion of the old family happens in Task 6)
- Modify: `src/utils/exportConversation.ts:101` (export `extractText`)

**Interfaces:**
- Consumes: Task 4's `turnAnchors` + `context_usage_lite`; `formatTokens` (`src/utils/format.ts`), `useCopy` (`src/hooks/useCopy.ts`), `HoverPopover` (`src/components/HoverPopover.tsx`, triggerRef API), `HoverHint`, `.pill` / `.icon-btn` bases, `extractText`.
- Produces:
  ```tsx
  export function TurnTailRow(props: {
    sessionId: string
    msg: SdkMessage                      // the result frame
    anchors: { userUuid: string | null; assistantUuid: string | null }
    forkAnchorUuid: string | null        // Chat-resolved safe anchor (Task 7)
    forkIsTurnEnd: boolean               // true → "Fork from here"; false → "Fork from last completed turn"
    onCopyTurn?: (assistantUuid: string) => void
    onForkTurn?: (assistantUuid: string) => void
    onRewindTurn?: (userUuid: string) => void
    isRewindable?: (userUuid: string) => boolean
  }): JSX.Element | null

  export function StatusRow(props: {
    tone: 'ok' | 'warn' | 'danger'
    mark: string                         // e.g. '✕ error', '✕ denied', '! interrupted'
    text?: string                        // ellipsis-truncated; HoverHint carries full text
    ariaLabel: string
  }): JSX.Element
  ```

- [ ] **Step 1: Write the failing tests** (`TurnTailRow.test.tsx`)

(a) Success result with full usage + stamp → renders copy/fork/rewind buttons, usage **icon** (`.turn-tail-usage`, `aria-label="Turn usage details"`, no token text on the resting face — revised 2026-12-01), ctx ring; NO status word, NO divider element, NO cost. (b) Hover the usage icon (fire pointerenter, advance timers past HoverPopover's 200ms dwell) → detail card shows exact thousands-separated values: uncached input, cache read, cache write, output, duration `87.7s`, API round-trips `10`, cache hit `92%` (= cache_read / (input+cache_read+cache_creation), integer percent). (c) Usage WITHOUT cache buckets → icon still renders (presence, not text, is the signal); detail omits cache rows and hit rate. (d) No usage at all → no usage icon; no stamp → no ctx ring; row still renders buttons. (e) `interrupted` terminal_reason → warn status pill `! interrupted` + buttons retained. (f) `anchors.userUuid` null or `isRewindable` false → no rewind button; `forkAnchorUuid` null → no fork button; `anchors.assistantUuid` null → no copy button. (g) Provenance: `local_command: 'compact'` → `/compact` pill; `resume_reason` → `resumed` pill. (h) Empty result frame (num_turns 0 bookend) → returns null.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/components/message-list/TurnTailRow.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`TurnTailRow`: left-aligned flex row. Buttons = `.icon-btn` with inline SVG icons (copy / git-branch / undo), titles in sentence case. Usage indicator = focusable span (`.turn-tail-usage`, 26×26 slot, `DatabaseGlyph`, `tabIndex=0`, `aria-label="Turn usage details"`, no click action, `total > 0` only); no `formatTokens` text on the resting row — revised 2026-12-01. total = input+cache_read+cache_creation+output (sum present buckets). Detail = `HoverPopover` (side top, non-interactive) with a `dl`: exact values via `toLocaleString('en-US')`; duration reuses the current format (`≥1000ms → (ms/1000).toFixed(1)+'s'`, else `ms+'ms'`); round-trips = `num_turns`. ctx indicator = usage-proportional ring (`.turn-tail-ctx`, 26×26 slot) with `.turn-tail-ctx-detail` mounted collapsed (`aria-hidden="true"`) holding `{percentage}%` + exact `totalTokens / maxTokens`, expanding rightward on hover/focus; the container `aria-label` carries `Context usage {percentage} percent, {exact total} of {exact max} tokens` (the detail itself is `aria-hidden`). Status pill only for interrupted (`terminal_reason ∈ {aborted_streaming, aborted_tools}` — reuse MessageView's existing `isInterrupted` classification). Provenance pills per (g). Rewind renders only when `anchors.userUuid && isRewindable?.(userUuid)`; fork only when `forkAnchorUuid != null` (tooltip switches on `forkIsTurnEnd`); copy only when `anchors.assistantUuid != null`. Export `extractText` from exportConversation.ts (no behavior change).

`StatusRow`: `.pill` semantic tone variant + mark + optional truncated text span (ellipsis, `HoverHint` full text). No actions, no divider.

CSS: `.turn-tail { display:flex; align-items:center; gap: var(--gap-actions); }`, with `.turn-tail-pills` on the same `--gap-actions` (the five icons space evenly — revised 2026-12-01, no `--space-2` pocket); semantic classes carry ONLY color deltas (warn/danger ride `--warn-text`/`--danger-text` + tinted border via color-mix, matching the retired interrupted/error divider tones). Add the new selectors to the anatomy test pins.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/message-list/TurnTailRow.test.tsx src/styles/pill-anatomy.test.ts src/styles/card-btn-anatomy.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/message-list/TurnTailRow.tsx src/components/message-list/StatusRow.tsx src/components/message-list/TurnTailRow.test.tsx src/styles/messages.css src/utils/exportConversation.ts src/styles/pill-anatomy.test.ts src/styles/card-btn-anatomy.test.ts
git commit -m "feat(transcript): TurnTailRow and StatusRow components"
```

---

### Task 6: Render-site swap + divider family retirement

**Files:**
- Modify: `src/components/message-list/MessageView.tsx:760-837` (result + system/error branches), `src/components/message-list/views/frame-views.tsx` (RateLimitErrorDivider ~268-277, PermissionDeniedView ~311-337, rate-limit event card ~676-680)
- Modify: `src/styles/messages.css:70-145` (delete `.msg.result` family), `src/styles/radius-roles.test.ts` (remove retired selectors)
- Test: `src/components/MessageList.test.tsx` (update divider assertions), `src/components/message-list/views/frame-views.test.tsx` (locate existing)

**Interfaces:**
- Consumes: Task 5's `TurnTailRow` / `StatusRow`.
- Produces: no `.msg.result` DOM anywhere; `TurnChangesCard` still rendered immediately after `TurnTailRow` with the same `sessionId`/`resultUuid` props. MessageView's result branch passes `turnAnchors` through a new optional prop `turnAnchors?: { userUuid: string | null; assistantUuid: string | null }` (Task 7 wires the callbacks; until then the row renders pills-only with no actions — tests here assert structure, not action behavior).

- [ ] **Step 1: Update/extend tests (failing)**

MessageList.test.tsx: replace every `.msg.result` / `result-mark` / `result-meta` assertion with the new structure — result row renders `.turn-tail`; `system/error` renders a StatusRow with `✕ error` + the raw text; 429 error renders `✕ rate limited`; permission_denied renders `✕ denied` + tool/reason; rate_limit_event renders the tone-mapped StatusRow. Add: NO element with class `msg result` exists in any of these renders; empty/bookend results still render nothing (orphan guard intact).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/components/MessageList.test.tsx -t "tail"`
Expected: FAIL — old divider DOM still rendered.

- [ ] **Step 3: Implement**

MessageView result branch → `<TurnTailRow sessionId msg anchors={turnAnchors ?? {userUuid:null,assistantUuid:null}} forkAnchorUuid={null} forkIsTurnEnd={false} />` + existing `<TurnChangesCard>`. system/error → `StatusRow tone="danger" mark="✕ error"` (429 path → `mark="✕ rate limited"`, keep the canned copy). frame-views: RateLimitErrorDivider → StatusRow; PermissionDeniedView → StatusRow danger with existing tool/reason text + HoverHint detail; rate-limit event card → StatusRow with its existing ok/warn/danger tone. Delete the `.msg.result` CSS family and the retired radius-roles entries. Thread `turnAnchors` from the row into MessageView (MessageList passes `row.turnAnchors`).

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/MessageList.test.tsx src/styles/radius-roles.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/message-list/MessageView.tsx src/components/message-list/views/frame-views.tsx src/styles/messages.css src/styles/radius-roles.test.ts src/components/MessageList.test.tsx
git commit -m "feat(transcript): retire the divider family for tail/status rows"
```

---

### Task 7: Chat/App action wiring + safe fork anchor

**Files:**
- Modify: `src/App.tsx:2173-2209` (handleFork), `src/components/Chat.tsx` (handlers + prop pass-through), `src/components/MessageList.tsx` (prop pass-through), `src/components/message-list/MessageView.tsx` (callback props → TurnTailRow)
- Test: `src/components/Chat.test.tsx` (locate existing), `src/components/message-list/TurnTailRow.test.tsx` (action cases)

**Interfaces:**
- Consumes: Task 5's callback props; Chat's existing `rewindAnchors` / `isRewindableWithSnapshot` / `openRewindConfirm` (Chat.tsx:1283-1334), `discardAnchors` map (Chat.tsx:1236-1245), `useCopy`, `extractText`; App's `handleFork`.
- Produces: App `handleFork(id: string, resumeSessionAt?: string)` — POST body `{...(resumeSessionAt ? { resumeSessionAt } : {})}`, rest unchanged. New Chat prop `onForkFromAnchor?: (sessionId: string, assistantUuid: string) => void` wired to it. Chat resolves the tail row's fork anchor: success result → the row's `assistantUuid` (`forkIsTurnEnd: true`); interrupted/error result → the newest uuid in `discardAnchors` that precedes this result in transcript order (`forkIsTurnEnd: false`); none → null.

- [ ] **Step 1: Write the failing tests**

(a) Copy click → `navigator.clipboard.writeText` receives the turn's last assistant text (extractText join). (b) Rewind click → `openRewindConfirm` fires with the turn's USER uuid (dry-run POST follows existing flow). (c) Fork on a success turn → `onForkFromAnchor(sessionId, lastAssistantUuid)`. (d) Fork on an interrupted turn whose last assistant dangles a tool_use → the callback receives the PREVIOUS success turn's assistant uuid (from discardAnchors), never the dangling one; with no prior success anchor the fork button is absent. (e) App handleFork with anchor → POST body carries `resumeSessionAt`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/components/Chat.test.tsx -t "tail"`
Expected: FAIL — handlers undefined.

- [ ] **Step 3: Implement**

Chat: `handleCopyTurn(assistantUuid)` looks the message up in the session store mirror, `extractText`, `useCopy().copy`; `handleRewindTurn(userUuid)` = `openRewindConfirm(userUuid)`; fork-anchor resolution per Interfaces (walk the store messages backward from the result to find the newest discardAnchor uuid). Pass `onCopyTurn/onForkTurn/onRewindTurn/isRewindable/forkAnchorUuid/forkIsTurnEnd` down MessageList → MessageView → TurnTailRow (mirror the existing `onSwitchModel` prop chain). App: extend handleFork, pass `onForkFromAnchor` to Chat.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/components/Chat.test.tsx src/components/message-list/TurnTailRow.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/App.tsx src/components/Chat.tsx src/components/MessageList.tsx src/components/message-list/MessageView.tsx src/components/Chat.test.tsx src/components/message-list/TurnTailRow.test.tsx
git commit -m "feat(chat): wire turn-tail copy/fork/rewind actions with safe fork anchors"
```

---

### Task 8: Parity pins + full verification + branch review

**Files:**
- Test: `shared/search` text-extraction test (locate existing), `src/utils/exportConversation.test.ts` (locate existing)
- No production changes expected — this task VERIFIES the spec's parity requirement and pins it.

**Interfaces:**
- Consumes: the whole branch.
- Produces: green full suite + a reviewed branch.

- [ ] **Step 1: Parity pins**

Verify and pin: result frames contribute NO text to the search index (shared/search extraction switches on user/assistant/system content; confirm no result-meta path exists) and export skips them (`extractText` returns null for result frames — no `message.content`). Add one assertion each so a future regression is caught. If verification finds result meta IS extracted somewhere, stop and reconcile with the spec before proceeding.

- [ ] **Step 2: Full verification**

Run: `npm run typecheck && npm run lint && npm run test`
Expected: all PASS (both tsconfigs; server + client suites).

- [ ] **Step 3: Branch review**

Run the `code-review` skill on the full branch diff (merge-base..HEAD). Verify each finding against the code, fix confirmed issues, re-run the review on non-trivial fixes (CLAUDE.md mandate).

- [ ] **Step 4: Commit any review fixes, then final commit**

```bash
git add -A
git commit -m "test: pin search/export parity for result frames"
```