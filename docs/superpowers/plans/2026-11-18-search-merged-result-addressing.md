# Search Merged-Result Addressing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the transcript search match-space addressing for tool_result content rendered INSIDE tool cards (merged state), then delete the search preview's un-merge hack so previews keep the merged form with scrollable, countable, active-highlightable hits.

**Architecture:** One pure shared function derives the exact text runs a tool_result renders (`toolResultBodyParts` / `toolResultTextRuns`); server search segments, client match counts, ordinal walks and the renderer all consume that single view. A new client module (`search-addressing.ts`) owns cross-message attribution: row-level match counts (own segments + consumed results), member ordinal splits (diff vs result), and result-hit → member-space ordinal conversion. The preview stops deleting `toolResults[resultId]` and instead seeks the owning card row and converts the hit ordinal.

**Tech Stack:** TypeScript, React 19, vitest (jsdom for client), Hono server tests in Node. No wire-protocol change.

**Spec:** this conversation's investigation (2026-11-18): root cause = "one renderable row = one message = one ordinal space" invariant; merged rendering is cross-message; render-side prop chain (`ToolUseBlock activeMatchIdx → ToolCard → ToolResultSection → ToolResultDetails → AnsiText`) already exists and is starved of ordinals.

## Global Constraints

- CLAUDE.md: no speculative defensive code; single-writer architecture; every commit preceded by review of its diff; `npm run typecheck` runs BOTH tsconfigs; diagnostics via `createLogger`, never bare `console.*` (client exception list unchanged).
- Result text view is RAW rendered runs (truncated at 4000 visible chars per text buffer, buffers joined `\n\n`, text-only bodies collapse to ONE run, empty text-only body falls back to `formatJson(content)`), NOT markdown-flattened. Markdown text blocks keep the markdown view unchanged.
- `extractMessagePlainText` (prompt editing/dedup canonical view) is NOT changed; only `extractMessageSearchSegments`' tool_result branch switches to runs.
- Fold contract: group members are tool-only assistant messages (`transcript-rows.ts` fold); ordinal walks for members may assume no text blocks.
- Existing prop names stay: `BlockView.activeMatchIdx` = diff-local, `BlockView.toolResultActiveMatchIdx` = result-global (across that result's runs); `ToolResultDetails.activeMatchIdx` = result-global, rebased internally per run.
- Commands: `npx vitest run <files>` for tests; `npm run typecheck`; `npm run lint`.

## Review Focus

- Result longer than 4000 visible chars: matches past the truncation must not be counted or navigated (count view == rendered view).
- Interleaved text+image result: ordinal rebases across text runs in render order; image rows contribute no matches.
- Edit/Write member: active ordinal prefix includes the tool_use diff matches before the result body; a diff match must not light a result mark and vice versa.
- One user frame carrying several tool_result blocks: hit ordinal rebases past preceding blocks' runs before entering the owning id's result.
- Closed tool group whose ONLY match is in a merged result: group force-opens and the row receives the query (passive marks visible without an active target).
- Result text containing markdown syntax (`**`, `#`, `_`): server hit ordinals and client marks agree (single raw view end-to-end).

---

### Task 1: Preview keeps the merged form (delete un-merge, seek owning row)

**Files:**
- Modify: `src/components/SessionSearchPreview.tsx:122-187` (lifecycle rewrite + targetItemIndex)
- Test: `src/components/SessionSearchPreview.test.tsx`

**Interfaces:**
- Consumes: `useMessagePreview`, `updateIndexesMirror`/`drainPendingResults` (unchanged), `hit.ownerToolUseId`, `hit.matchOrdinal`.
- Produces: preview renders ONE lifecycle (`base`); `targetItemIndex` = owning card row's item index for any consumed result (generalizes the existing plan/question owner-seek); `searchActiveMatchInItem` still `hit.matchOrdinal` (converted in Task 5).

- [ ] **Step 1: Rewrite the failing preview tests**

In `SessionSearchPreview.test.tsx`, change the consumed-result cases (the ones asserting a standalone result bubble / `toolResults` deletion, incl. the async-ack and canonical-result cases at ~L368-490) to assert:
- no standalone orphan bubble for a result whose `tool_use_id` is in `base.toolResults`: assert no `.tool-result-details` element exists outside a `.tool-card-result-inner` ancestor (orphan bubbles render `ToolResultDetails` bare; merged results render it inside `.tool-card-result-inner`);
- the matched text renders INSIDE the owning tool card (`.tool-card-result-inner` contains the match mark);
- the group/card row is the scroll/active target: `searchActiveMsgIdx` resolves to the owner item index (assert via the active row class or the existing test harness's seek spy, matching how plan/question owner-seek is pinned today).
Keep the sidechain drill-in cases unchanged.

- [ ] **Step 2: Run tests, verify FAIL**

Run: `npx vitest run src/components/SessionSearchPreview.test.tsx`
Expected: FAIL on the rewritten cases (standalone bubble still present).

- [ ] **Step 3: Implement**

In `SessionSearchPreview.tsx`:
- Delete the un-merge block (L127-161): `lifecycles` returns `base` only; remove `detailLifecycle`/`contentLifecycle` split — sidechain and main view both use `base` (the comment's "detail view retains canonical result" distinction disappears with the rewrite). Keep `targetInfo.resultId` computation (matchedBlock + ownerId fallback) — still needed for owner-seek and sidechain join.
- Generalize `targetItemIndex`'s owner-seek: currently gated on `lifecycle.planStatus.has(resultId) || lifecycle.questionAnswers.has(resultId)`; extend the condition to `|| lifecycle.toolResults.has(resultId)` (same owner lookup by `tool_use` block id).
- Pass `searchActiveMatchInItem={targetMatchOrdinal}` unchanged.

- [ ] **Step 4: Run tests, verify PASS**

Run: `npx vitest run src/components/SessionSearchPreview.test.tsx`
Expected: PASS. (Active mark inside merged results for zero-diff tools already works via the raw ordinal passthrough; Edit-member precision lands in Task 5.)

- [ ] **Step 5: Commit**

```bash
git add src/components/SessionSearchPreview.tsx src/components/SessionSearchPreview.test.tsx
git commit -m "fix(search): preview keeps merged tool results, seeks owning card row"
```

### Task 2: Single shared result text view

**Files:**
- Create: `shared/tool-result-text.ts`, `shared/tool-result-text.test.ts`
- Modify: `shared/text.ts` (create; move `truncate`/`stripAnsi` from `src/utils/text.ts`, re-export there), `shared/format.ts` (create; move `formatJson` from `src/utils/format.ts`, re-export there), `shared/image-block.ts` (create; move `imageBlockToDataUrl` from `src/utils/image-block.ts`, re-export there)
- Modify: `src/components/ToolCard.tsx:276-345` (body from parts; per-run active rebase), `shared/search/extract.ts:270-278` (segments tool_result branch → runs), `src/components/message-list/MessageView.tsx:245-271` (orphan walk → runs)
- Test: `shared/tool-result-text.test.ts`, `src/components/ToolCard` tests if present else add cases to `src/components/message-list/MessageView.split.test.tsx`, `server/session-search-index.test.ts`

**Interfaces:**
- Produces:
  - `type ToolResultPart = { kind: 'text'; text: string } | { kind: 'images'; srcs: string[] }`
  - `toolResultBodyParts(content: unknown): ToolResultPart[]` — exact current `buildToolResultBody` string/image derivation, pure: string content → `[{kind:'text',text:truncate(content,4000)}]`; array/object → text buffers (text blocks' `.text`, other non-image NON-FILE blocks `formatJson(block)`) joined `\n\n` + `truncate(...,4000)`, flushed at image runs (`imageBlockToDataUrl(b) != null`); no image runs → single text part = buffers.join(`\n\n`), empty → `formatJson(content)`; interleaved → parts in source order. AMENDMENT (controller ruling, Task 2): `isFileBlock(b)` blocks are skipped entirely (native-internal payloads must never enter the search view — privacy pin `shared/search/segments.test.ts`); when the remaining blocks are empty and the original contained file blocks, return `[]` with NO formatJson fallback.
  - `toolResultTextRuns(content: unknown): string[]` = text parts' texts.
- Consumes (later tasks): `toolResultTextRuns` everywhere a result is counted/walked/probed.

- [ ] **Step 1: Write failing runs tests**

`shared/tool-result-text.test.ts` pins: string >4000 visible chars truncates with ANSI-aware `truncate`; `[{text:a},{text:b}]` → ONE run `a\n\nb`; `[{text:a},{image},{text:b}]` → runs `[a, b]` + images part between; non-text non-image block → `formatJson` text; empty text-only array → `[formatJson(content)]`; null elements skipped.

- [ ] **Step 2: Run, verify FAIL** — `npx vitest run shared/tool-result-text.test.ts` (module missing).

- [ ] **Step 3: Implement moves + helper**

Move the three pure utils to `shared/` with re-exports from their old paths (keep all existing import sites compiling). Implement `toolResultBodyParts`/`toolResultTextRuns` per the signature contract above.

- [ ] **Step 4: Run helper tests, verify PASS** — same command.

- [ ] **Step 5: Switch renderer + extractor + orphan walk**

- `ToolCard.tsx`: `buildToolResultBody` replaced by mapping `toolResultBodyParts(content)` → `AnsiText` per text part / `MsgImage` row per images part (preserve `.tool-result-images` grouping and keys). Delete `singleTextRun`; rebase `activeMatchIdx` across text parts with `countMatches(part.text, q)` (shared `countMatches`), passing part-local idx to each `AnsiText`; keep the `.search-hl-active` scroll effect.
- `shared/search/extract.ts` `extractMessageSearchSegments`: tool_result branch pushes one `{type:'text', text: run}` per `toolResultTextRuns(rc)` entry (raw, no `pushMarkdown`). `extractMessagePlainText` untouched.
- `MessageView.tsx` `toolResultActiveMatchIdx`: user-frame walk counts per `tool_result` block via runs (replace the inline raw-join at L259-263).

- [ ] **Step 6: Add/adjust integration tests**

- `server/session-search-index.test.ts`: new case — result content `say **hi** now` queried `**hi**` yields a hit with `matchOrdinal` in raw space (markdown view would miss it); existing `boom` case still passes.
- `MessageView.split.test.tsx` (or ToolCard test): multi-run result with active ordinal in second run lights exactly that run's mark; >4000-char result: query matching only past truncation yields 0 row matches.

- [ ] **Step 7: Run full affected suites + typecheck**

Run: `npx vitest run shared/tool-result-text.test.ts server/session-search-index.test.ts src/components/message-list/MessageView.split.test.tsx src/components/SessionSearchPreview.test.tsx && npm run typecheck`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add shared src/components/ToolCard.tsx src/components/message-list/MessageView.tsx shared/search/extract.ts server/session-search-index.test.ts
git commit -m "feat(search): single raw-runs text view for tool_result across index and renderer"
```

### Task 3: Row-level match counts + group probe see consumed results

**Files:**
- Create: `src/components/message-list/search-addressing.ts`, `src/components/message-list/search-addressing.test.ts`
- Modify: `src/components/message-list/tool-grouping.ts:187-200` (`groupMayMatchSearch`), `src/components/message-list/ToolGroupCard.tsx:289-292`, `src/components/MessageList.tsx:1428,1598`
- Test: `search-addressing.test.ts`, `src/components/message-list/ToolGroupCard.test.tsx`

**Interfaces:**
- Consumes: `toolResultTextRuns` (Task 2), `ToolResultEntry` (`session-store/types.ts:351`), `useToolResults()` (`hooks/usePlanStatus.ts:130`), `countCachedMessageSearchMatches`.
- Produces: `rowSearchMatchCount(msg: SdkMessage, members: readonly SdkMessage[] | undefined, toolResults: ReadonlyMap<string, ToolResultEntry>, query: string): number` = sum of `countCachedMessageSearchMatches(m, query)` over `(members ?? [msg])` (AMENDMENT, controller ruling: a folded group row renders ALL members, so head-only counting missed non-head diff matches) + for each `tool_use` id in block order of `(members ?? [msg])` with `toolResults.has(id)`: sum of `countMatches(run, query)` over its runs. (User rows carry no tool_use → no double count.)

- [ ] **Step 1: Write failing tests**

`search-addressing.test.ts`: assistant tool_use row + consumed Grep result containing needle → count = result matches; same row without entry in map → 0; group with two members → sum in member order; Edit member → diff matches + result matches; user tool_result row → own segments only (no double add).
`ToolGroupCard.test.tsx`: closed group, query matching ONLY merged result, no active target → group opens (force-open path) and marks render.

- [ ] **Step 2: Run, verify FAIL** — `npx vitest run src/components/message-list/search-addressing.test.ts src/components/message-list/ToolGroupCard.test.tsx`.

- [ ] **Step 3: Implement**

- `search-addressing.ts`: `rowSearchMatchCount` per signature.
- `tool-grouping.ts`: `groupMayMatchSearch(toolBlocks, searchQuery, toolResults?: ReadonlyMap<string, ToolResultEntry>)` — after input probe, per block id with entry: any run `toLowerCase().includes(needle)`.
- `ToolGroupCard.tsx`: `const toolResults = useToolResults()`; pass into `groupMayMatchSearch` memo.
- `MessageList.tsx` L1428 (`searchQueryForRow`) and L1598 (`searchTick`): replace `countCachedMessageSearchMatches(item.msg, …)` with `rowSearchMatchCount(item.msg, item.toolGroup?.members, toolResults, …)`. L1405 human-row fold gate unchanged.

- [ ] **Step 4: Run, verify PASS** — same command as Step 2.

- [ ] **Step 5: Commit**

```bash
git add src/components/message-list/search-addressing.ts src/components/message-list/search-addressing.test.ts src/components/message-list/tool-grouping.ts src/components/message-list/ToolGroupCard.tsx src/components/message-list/ToolGroupCard.test.tsx src/components/MessageList.tsx
git commit -m "feat(search): row match space and group probe include consumed tool results"
```

### Task 4: Ordinal routing into merged results (MessageView + group members)

**Files:**
- Modify: `src/components/message-list/search-addressing.ts` (add split), `src/components/message-list/MessageView.tsx:219-271`, `src/components/message-list/ToolGroupCard.tsx:190-227,516-533`
- Test: `search-addressing.test.ts`, `src/components/message-list/MessageView.split.test.tsx`, `src/components/message-list/ToolGroupCard.test.tsx`

**Interfaces:**
- Consumes: `rowSearchMatchCount`'s attribution order (Task 3), `useToolResults()`.
- Produces: `splitMemberOrdinal(memberMsg: SdkMessage, toolResults: ReadonlyMap<string, ToolResultEntry>, ordinal: number, query: string): { diffIdx: number | undefined; resultIdx: number | undefined }` — AMENDED ORDER (controller ruling): the ordinal space is own segments (text+diff, block order) THEN consumed results (tool_use block order), matching rowSearchMatchCount/blockActiveIdx/assistantResultIdxByBlock; two passes: diffs first, then results; route falling ordinal to diffIdx (diff-local) or resultIdx (result-global across that id's runs); out of range → both undefined. Precondition: tool-only member (fold contract). Also produces `assistantResultIdxByBlock(msg, toolResults, ordinal, query): (number|undefined)[]` (same space), passed by MessageList ONLY to the active non-group assistant row as `activeResultIdxByBlock` (MessageView never subscribes to toolResults — row-identity pin).

- [ ] **Step 1: Write failing tests**

- `search-addressing.test.ts`: Edit member (diff 2 matches, result 3): ordinals 0,1 → diffIdx 0,1; 2,3,4 → resultIdx 0,1,2; 5 → undefined. Grep member: ordinal 0 → resultIdx 0, diffIdx undefined.
- `MessageView.split.test.tsx`: non-folded assistant row (text + Edit tool_use) with consumed result: active ordinal in result lights the merged card's mark, text/diff marks stay default.
- `ToolGroupCard.test.tsx`: two-member group, active ordinal in second member's result → only second member's card shows `.search-hl-active`.

- [ ] **Step 2: Run, verify FAIL** — the three files.

- [ ] **Step 3: Implement**

- `search-addressing.ts`: `splitMemberOrdinal` per signature.
- `MessageView.tsx`: assistant-side `toolResultActiveMatchIdx` walk: after text subtraction, per block: tool_use → consume diff count, then consumed-result runs counts → return remaining as result-global idx; keep `blockActiveIdx` as-is. User-frame walk unchanged from Task 2.
- `ToolGroupCard.tsx`: in the member render loop, for the active member compute `splitMemberOrdinal(members[mi], toolResults, activeMatchInItem, searchQuery)` and pass `BlockView activeMatchIdx={diffIdx} toolResultActiveMatchIdx={resultIdx}` (replace the raw double passthrough at L222-223); non-active members get undefined pair.

- [ ] **Step 4: Run, verify PASS** — same three files.

- [ ] **Step 5: Commit**

```bash
git add src/components/message-list/search-addressing.ts src/components/message-list/search-addressing.test.ts src/components/message-list/MessageView.tsx src/components/message-list/MessageView.split.test.tsx src/components/message-list/ToolGroupCard.tsx src/components/message-list/ToolGroupCard.test.tsx
git commit -m "feat(search): route active match ordinals into merged tool results"
```

### Task 5: Preview converts result-hit ordinals into member space

**Files:**
- Modify: `src/components/message-list/search-addressing.ts` (add converter), `src/components/SessionSearchPreview.tsx:172-198,216-217`
- Test: `search-addressing.test.ts`, `src/components/SessionSearchPreview.test.tsx`

**Interfaces:**
- Consumes: `splitMemberOrdinal`'s order (Task 4), `hit.ownerToolUseId`, `hit.matchOrdinal`, centered result message (`targetInfo`'s centered msg), owner member msg (owner-seek item from Task 1).
- Produces: `resultHitMemberOrdinal(memberMsg: SdkMessage, toolResults: ReadonlyMap<string, ToolResultEntry>, resultMsg: SdkMessage, ownerToolUseId: string, ordinal: number, query: string): number | undefined` = prefix (AMENDED to the segments-then-results space: ALL own-segment counts of memberMsg (text+diff, block order) + consumed-result runs counts of tool_use ids BEFORE owner) + local (ordinal minus runs counts of preceding `tool_result` blocks in `resultMsg`); undefined when owner absent or local out of range. Applies to BOTH MessageList renders (main and sidechain — controller ruling).

- [ ] **Step 1: Write failing tests**

- `search-addressing.test.ts`: Edit member + result msg with two tool_result blocks (owner second): ordinal in owner rebases past first block's runs; prefix includes Edit diff count; unknown owner → undefined.
- `SessionSearchPreview.test.tsx`: Edit-tool hit on its result → exactly one `.search-hl-active` inside the merged card at the queried occurrence; multi-run result hit → active mark in the correct run; >4000-char result hit past truncation → preview shows the owner row with no active mark (not a crash, not a wrong mark).

- [ ] **Step 2: Run, verify FAIL** — both files.

- [ ] **Step 3: Implement**

- `search-addressing.ts`: converter per signature.
- `SessionSearchPreview.tsx`: compute `activeOrdinal = target.kind === 'hit' && target.hit.ownerToolUseId && ownerItem ? resultHitMemberOrdinal(ownerItem.msg, base.toolResults, centeredMsg, target.hit.ownerToolUseId, targetMatchOrdinal, target.query) : targetMatchOrdinal`; pass as `searchActiveMatchInItem` (main view; sidechain path keeps `targetMatchOrdinal`).

- [ ] **Step 4: Run, verify PASS** — both files, then `npx vitest run src/components/SessionSearchPanel.test.tsx src/hooks/useSessionSearch.test.tsx`.

- [ ] **Step 5: Commit**

```bash
git add src/components/message-list/search-addressing.ts src/components/message-list/search-addressing.test.ts src/components/SessionSearchPreview.tsx src/components/SessionSearchPreview.test.tsx
git commit -m "feat(search): preview hits keep merged form with precise active match"
```

### Task 6: Full verification, review, decision note

**Files:**
- Create: `.agents/notes/implemented/architecture/2026-11-18-search-merged-result-addressing.md`
- Modify: none (fixes from review land in their owning task's files)

- [ ] **Step 1: Full gate** — `npm run typecheck && npm run lint && npm run test`
Expected: all green.
- [ ] **Step 2: Manual repro** — `npm run dev`, open a session with Grep/Edit tool output, search a term present only in tool output: results list unchanged (index-level Tool cards are a separate open decision), preview shows merged card, scrolls to it, orange active mark on the exact occurrence; closed group force-opens.
- [ ] **Step 3: code-review skill on the full branch diff** (`git diff main...HEAD`), verify findings, fix confirmed ones, re-review non-trivial fixes.
- [ ] **Step 4: Write the decision note** — why raw-runs single view, why un-merge died, what the row=message invariant gave up, alternatives rejected (client-only filter; markdown view for results; keeping un-merge).
- [ ] **Step 5: Commit note + any review fixes**

```bash
git add .agents/notes/implemented/architecture/2026-11-18-search-merged-result-addressing.md
git commit -m "docs(notes): search merged-result addressing decision record"
```
