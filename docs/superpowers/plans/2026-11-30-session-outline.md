# Session Outline（问答清单）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the session a server-authoritative index of every human prompt (plus a bounded response preview), so the pinned-header dropdown lists the whole session before any transcript page loads, and long prompts/responses never bloat the list.

**Architecture:** One shared in-place fold (`shared/session-outline.ts`) turns transcript rows into `{seq, uuid, preview, response, …}`. The server folds the seq store (all rows, tombstones included) behind `GET /sessions/:id/outline`; the client takes that snapshot on attach and appends live durable `message` rows through the *same* fold, with an `ownerSeq` cursor carrying response ownership across the snapshot boundary. No new WS frame, no projection registry, no persistence.

**Tech Stack:** TypeScript, Hono route (`server/routes/sessions.ts`), `TranscriptStore`/sidecar (`server/transcript-store.ts`, `server/transcript-sidecar.ts`), React 19 store + synchronizer (`src/session-store/*`, `src/session-sync/session-synchronizer.ts`), vitest (node + jsdom).

**Spec:** `docs/superpowers/specs/2026-11-30-session-outline-design.md`

## Global Constraints

- **One fold implementation.** Server full fold and client live-row append MUST call `applyOutlineRow` from `shared/session-outline.ts`. Never duplicate preview extraction or ownership logic on either side; the equivalence property test (Task 1) is the gate.
- **Mutation contract.** `applyOutlineRow` mutates the passed `SessionOutlineState` in place and returns `boolean`. Server owns a private work state; the client reducer must copy `entries` (and the entry it writes) before calling. Do not "fix" this into an immutable reducer — that reintroduces O(n²) on the server.
- **Response ownership is `ownerSeq`, not "last visible entry".** A tombstoned human row must still advance the cursor; an assistant text row only writes when an entry with that exact seq exists. Never fall back to an earlier entry.
- **Previews are bounded.** `OUTLINE_PREVIEW_LIMIT = 80`, `OUTLINE_RESPONSE_PREVIEW_LIMIT = 120`, `OUTLINE_MAX_ENTRIES = 1000`. Nothing full-text goes into the outline payload or list DOM.
- **No protocol change.** No new WS frame kind; `attached` shape untouched; `/messages` untouched.
- **Old-client safety.** A missing/failed outline must degrade to today's loaded-window behavior (`outline: null`), never an empty menu.
- **Shared text helpers move, not duplicate.** `extractUserText`'s logic moves to `shared/user-frames.ts`; `src/components/message-list/rendering.ts` re-exports. Any change to attachment-handle stripping must not change existing rendering.
- **CSS:** theme variables only, no hardcoded hex; light+dark both defined. Two-line list item uses existing muted tokens.
- **TDD:** failing test first, run it, see it fail for the stated reason, then implement.
- **Commits:** conventional, lowercase verb subject; footer `Co-Authored-By: Claude Code <noreply@anthropic.com>` after one blank line. Never commit unreviewed code — run `code-review` over the final diff.

## Review Focus

1. **Snapshot/tail equivalence.** `fold(all rows)` vs `snapshot(asOfSeq) + apply(rows > asOfSeq)` must be field-identical, `ownerSeq` included. → Task 1 property test.
2. **Tombstone ownership across restart.** `ownerSeq` relies on tombstone rows knowing they were human; sidecar must persist `human` and hydrate must carry it. → Task 2.
3. **Snapshot race.** Rows arriving while the snapshot is in flight must be buffered and applied only when `seq > asOfSeq`, or a new question is lost until the next reconnect. → Task 4.
4. **Generation discipline.** Outline must reset on `/clear`, rebase, resync; a same-generation `attached` refetch keeps the old entries until the new snapshot lands (no menu flicker). → Task 4.
5. **Two-source merge.** Loaded rows join by `uuid`; outline is the base list and the only source of `response`. No duplicate entries, no full-text resurrection. → Task 5.
6. **Unloaded jump stays low-risk.** Clicking an unloaded entry opens a read-only preview overlay; it MUST NOT touch the transcript window (that is P3). → Task 6.

---

### Task 1: Shared outline core + bounded previews

**Files:**
- Create: `shared/session-outline.ts`
- Modify: `shared/user-frames.ts` (add text/preview helpers; keep `isHumanUserMessage` unchanged)
- Modify: `src/components/message-list/rendering.ts` (`extractUserText` delegates to shared)
- Test: `shared/session-outline.test.ts`

**Interfaces:**
- Consumes: `shared/user-frames.ts` `isHumanUserMessage`; `shared/attachment-handle.ts` `stripHandles`.
- Produces:
  - `OUTLINE_PREVIEW_LIMIT`, `OUTLINE_RESPONSE_PREVIEW_LIMIT`, `OUTLINE_MAX_ENTRIES`
  - `userMessageText(msg): string | null`, `previewText(parts, limit): string`, `userMessagePreview(msg, limit): string`
  - `assistantTextPreview(msg, limit): string`
  - `SessionOutlineEntry`, `SessionOutlineState`, `SessionOutlineSnapshot`, `applyOutlineRow(state, row)`

- [ ] **Step 1: Write failing tests**

`shared/session-outline.test.ts` — table-driven cases:
- preview: 79/80/81 chars (ellipsis only when clipped), whitespace collapse, `trimEnd` before appending `…`, multi text-block join, `content: string`, image-only → `''`, attachment handle stripped.
- user rows: every `isHumanUserMessage` discriminator (tool_result, `parent_tool_use_id`, `<task-notification>`, `<command-name>`, `origin.kind`, `isSynthetic`) → no entry; a real human row pushes `{seq, uuid, preview, response: '', …}` and sets `ownerSeq`.
- response rows: root assistant text replaces the owner entry's response; a second text row in the same span wins; sidechain (`parent_tool_use_id != null`) ignored; `tool_use`-only ignored; text before any entry ignored; 120-char clip sets `responseTruncated`.
- tombstone owner: `row.evicted === true` human row advances `ownerSeq` but pushes nothing; the following assistant text changes nothing (the previous entry's response is untouched).
- mutation: after calling, the caller's `state` reflects `ownerSeq`/entries changes.
- equivalence property: generate 200 random row sequences (mix of human/steer/tool/assistant/tombstones), fold all; then pick a random cut, build a snapshot state, apply the tail; assert deep-equal `entries` + `ownerSeq`.

- [ ] **Step 2: Run and watch it fail**

```bash
npx vitest run shared/session-outline.test.ts
```

- [ ] **Step 3: Implement**

Move the `extractUserText` body into `shared/user-frames.ts` as `userMessageText` (same `stripHandles`, same empty-part filtering). Add `previewText` (clamp to `limit * 2` per part before joining, collapse `\s+`, `trimEnd`, append `…` when clipped — mirror DSH's rule). `assistantTextPreview` collects `text` blocks from a root assistant message.

`shared/session-outline.ts` exports the types from the spec and:

```ts
export function applyOutlineRow(state: SessionOutlineState, row: OutlineRow): boolean
```

Rules: human row → `state.ownerSeq = row.seq`, push entry only when `!row.evicted`;
root assistant text row → find entry with `seq === state.ownerSeq`, replace `response`/`responseTruncated`,
else no-op; everything else no-op. Return whether anything changed.

`src/components/message-list/rendering.ts`:

```ts
export { userMessageText as extractUserText } from '../../../shared/user-frames'
```

(adjust the export so the existing return type stays `string | null`).

- [ ] **Step 4: Re-run the shared tests + typecheck**

```bash
npx vitest run shared/session-outline.test.ts
npm run typecheck
```

- [ ] **Step 5: Commit**

```bash
git add shared/session-outline.ts shared/user-frames.ts shared/session-outline.test.ts src/components/message-list/rendering.ts
git commit -m "feat(shared): add session outline fold with bounded prompt/response previews" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: Tombstone `human` flag + full-row iteration in the seq store

**Files:**
- Modify: `server/transcript-store.ts` (`InternalEntry.human`, `SeqRow` iterator, hydrate)
- Modify: `server/transcript-sidecar.ts` (`HydrateRow.human`, tombstone row carrying `human`, `foldSidecarRows`)
- Modify: `server/session-manager.ts` (`evictTranscript` writes `{ seq, evicted: true, human }`)
- Test: `server/transcript-store.test.ts` (extend), `server/transcript-sidecar.test.ts` (extend)

**Interfaces:**
- Produces:
  - `TranscriptStore.forEachRow(cb: (row: SeqRow) => void): void` where
    `SeqRow = { seq: number; uuid: string | null; msg: unknown; evicted: boolean; human?: boolean }`,
    ascending by seq, **including tombstones**, one pass.
  - `HydrateRow.human?: boolean`; hydrate installs it on tombstone-only entries.
  - sidecar tombstone row shape `{ seq: number; evicted: true; human?: boolean }`.

- [ ] **Step 1: Write failing tests**

- Store: record human + assistant + tool rows; evict the human one; `forEachRow` yields ascending seqs, marks the tombstone `evicted`, and its `human` is `true` (live path, from retained msg).
- Sidecar: append a tombstone row with `human: true`, reload, `foldSidecarRows` returns an entry with `evicted: true, human: true`; a legacy row without `human` yields `human: undefined`; `TranscriptStore.hydrate` then `forEachRow` shows the tombstone with the flag.
- Regression: existing evict/hydrate tests keep passing (no `human` change to non-evicted rows).

- [ ] **Step 2: Run and watch it fail**

```bash
npx vitest run server/transcript-store.test.ts server/transcript-sidecar.test.ts
```

- [ ] **Step 3: Implement**

- `TranscriptStore`: add `human?: boolean` to `InternalEntry`; `forEachRow` iterates `seq = 0 … headSeq - 1` via `messageAt(seq)`, skipping holes, emitting `human: entry.human ?? (entry.msg ? isHumanUserMessage(entry.msg) : undefined)`; `hydrate` copies `row.human` into tombstone-only entries.
- `foldSidecarRows`: carry `human` from tombstone rows (`if (row.evicted) … existing.evicted = true; existing.human ??= row.human`), and from v1 stickiness fallbacks.
- `evictTranscript`: after `store.evict(uuids)`, write each tombstone as
  `{ seq, evicted: true, human: isHumanUserMessage(t.store.messageAt(seq)?.msg) }`.
  Import `isHumanUserMessage` from `shared/user-frames.js`.

- [ ] **Step 4: Re-run tests**

```bash
npx vitest run server/transcript-store.test.ts server/transcript-sidecar.test.ts
```

- [ ] **Step 5: Commit**

```bash
git checkout -b feat/session-outline 2>/dev/null || true
git add server/transcript-store.ts server/transcript-sidecar.ts server/session-manager.ts server/transcript-store.test.ts server/transcript-sidecar.test.ts
git commit -m "feat(server): persist the human flag on transcript tombstones and expose full-row iteration" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: `getSessionOutline` + `GET /sessions/:id/outline`

**Files:**
- Modify: `server/session-manager.ts` (new method + memo)
- Modify: `server/routes/sessions.ts` (route next to `GET /sessions/:id/messages`, ~line 662)
- Test: `server/session-outline.test.ts` (new)

**Interfaces:**
- Consumes: `ensureTranscriptReconciled` (same holder path as `getTranscriptWindow`), `TranscriptStore.forEachRow`, `applyOutlineRow`.
- Produces: `SessionManager.getSessionOutline(id): Promise<SessionOutlineSnapshot>`, route returning it verbatim (200) / `HttpError(404)` for unknown ids.

- [ ] **Step 1: Write failing tests**

`server/session-outline.test.ts` (use the existing manager test harness; seed rows via `recordTranscriptMessage` / `store.record`):
- Empty session → `{ generation: 0, asOfSeq: -1, ownerSeq: null, entries: [], totalCount: 0, omittedCount: 0 }`.
- Human-only: injected/tool/sidechain user rows never produce entries; ordering ascending; `asOfSeq = headSeq - 1`.
- Response: text in span N; steering message cuts span N; response of span N is the last text row before the steering row.
- Tombstone: evict the human row → entry gone, `ownerSeq` still points at it, the following assistant text does not appear on the previous entry.
- Cap: 1100 human rows → newest 1000 + `omittedCount = 100`, `totalCount = 1100`.
- Cache invalidation: second call after one new assistant text row / one evict / one reset differs.
- Degraded holder → empty snapshot (no throw).

Route test: 404 for unknown; body shape equals the manager's return.

- [ ] **Step 2: Run and watch it fail**

```bash
npx vitest run server/session-outline.test.ts
```

- [ ] **Step 3: Implement**

```ts
async getSessionOutline(id: string): Promise<SessionOutlineSnapshot> {
  const t = await this.ensureTranscriptReconciled(id)
  const key = `${t.store.generation}:${t.store.headSeq}:${t.store.tombstoneEpoch}`
  const cached = this.outlineCache.get(t.store)
  if (cached?.key === key) return cached.snapshot
  const state: SessionOutlineState = { entries: [], ownerSeq: null }
  t.store.forEachRow((row) => { applyOutlineRow(state, row) })
  const totalCount = state.entries.length
  const tail = totalCount > OUTLINE_MAX_ENTRIES ? state.entries.slice(-OUTLINE_MAX_ENTRIES) : state.entries
  const snapshot = { generation: t.store.generation, asOfSeq: t.store.headSeq - 1, ownerSeq: state.ownerSeq,
    entries: tail, totalCount, omittedCount: totalCount - tail.length }
  this.outlineCache.set(t.store, { key, snapshot })
  return snapshot
}
```

`outlineCache` is `WeakMap<TranscriptStore, { key: string; snapshot: SessionOutlineSnapshot }>` (no manual cleanup; a new generation/head changes the key). Degraded: return the empty shape with the store's generation and `asOfSeq`.

Route:

```ts
app.get('/sessions/:id/outline', async (c) => {
  const id = c.req.param('id')
  sm.get(id) // 404 for unknown
  return c.json(await sm.getSessionOutline(id))
})
```

- [ ] **Step 4: Re-run + typecheck**

```bash
npx vitest run server/session-outline.test.ts
npm run typecheck
```

- [ ] **Step 5: Commit**

```bash
git add server/session-manager.ts server/routes/sessions.ts server/session-outline.test.ts
git commit -m "feat(server): add GET /sessions/:id/outline folded from the transcript seq store" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: Client outline slice + synchronizer wiring

**Files:**
- Create: `src/session-store/outline.ts`
- Modify: `src/session-store/types.ts` (`ServerMirror.outline` + `outlinePending` + action variants)
- Modify: `src/session-store/reducer.ts` (action branches; reset on WINDOW_BUMP/REBASE/RESYNC; prune on WINDOW_EVICT)
- Modify: `src/session-sync/session-synchronizer.ts` (fetch, live row, refetch triggers)
- Test: `src/session-store/outline.test.ts`, `src/session-sync/session-synchronizer.outline.test.ts`

**Interfaces:**
- Produces:
  - `ServerMirror.outline: { generation; asOfSeq; ownerSeq: number | null; entries; totalCount; omittedCount } | null`
  - `ServerMirror.outlinePending: OutlineRow[]` (cap 200)
  - actions: `OUTLINE_SNAPSHOT { generation, asOfSeq, ownerSeq, entries, totalCount, omittedCount }`,
    `OUTLINE_LIVE_ROW { generation, seq, uuid, msg }`
  - `SessionSynchronizer` private `refetchOutline(run)`.

- [ ] **Step 1: Write failing reducer tests**

`src/session-store/outline.test.ts`:
- snapshot adopts generation; mismatched generation dropped.
- live human row appends; duplicate uuid/seq idempotent; out-of-order seqs still ascending; `seq <= asOfSeq` dropped.
- live assistant row replaces the owner entry's response; `ownerSeq` entry missing → no-op.
- pending: live rows before the snapshot land are buffered; snapshot landing applies `seq > asOfSeq` in order, drops `<= asOfSeq`, and clears pending.
- `WINDOW_EVICT` prunes entries but preserves `ownerSeq`.
- `WINDOW_BUMP` / `REBASE_TRANSCRIPT` / `TRANSCRIPT_RESYNC` reset outline + pending.

`src/session-sync/session-synchronizer.outline.test.ts` (extend existing fake hub/store harness):
- `start()` issues `GET /sessions/:id/outline` alongside the tail page; failed fetch leaves `outline: null` and does not error the panel.
- `attached` same generation triggers one refetch, keeps old entries until the new snapshot lands.
- generation change (`WINDOW_BUMP` path) clears immediately and refetches.
- durable `message` frame with seq dispatches `OUTLINE_LIVE_ROW`; ephemeral frame (no seq) does not.

- [ ] **Step 2: Run and watch it fail**

```bash
npx vitest run src/session-store/outline.test.ts src/session-sync/session-synchronizer.outline.test.ts
```

- [ ] **Step 3: Implement**

`src/session-store/outline.ts` exports pure helpers used by the reducer:
`outlineSnapshot(mirror, snapshot)`, `outlineLiveRow(mirror, row, generation)`, `outlineEvict(mirror, seqs)`.
They clone `entries` (and the entry being written) before `applyOutlineRow`. Generation mismatch returns the same mirror.

Reducer:
- `outlineSnapshot` replaces `outline`; if `generation !== mirror.window.generation`, ignore.
- `outlineLiveRow`: if no outline → push into `outlinePending` (dedupe by seq, cap 200); else shallow-copy state, apply, advance `asOfSeq = max(asOfSeq, seq)`.
- On snapshot landing, replay pending rows with `seq > asOfSeq`.
- `windowEvict` branch also calls `outlineEvict` (keep `ownerSeq`).
- `WINDOW_BUMP` / `REBASE_TRANSCRIPT` / `TRANSCRIPT_RESYNC` already spread `createInitialServerMirror()`; extend it with `outline: null, outlinePending: []`.

Synchronizer:
- `refetchOutline(run)`: `api.get('/sessions/{id}/outline')` through the same run-scoped validity checks as `fetchValidatedPage`; dispatch `OUTLINE_SNAPSHOT`; swallow 404/failure with `outline: null` (no error band).
- Call it in `start()` next to `void this.refetchTail(run)`.
- In `case 'attached'`: after existing generation/tombstone handling, `void this.refetchOutline(run)`; on generation change the mirror already cleared, so the refetch is the only source.
- In the `message` branch: when the frame carries `seq` + `generation`, also dispatch `OUTLINE_LIVE_ROW`; skip when `isStaleGeneration(frame)`.

- [ ] **Step 4: Re-run + typecheck**

```bash
npx vitest run src/session-store/outline.test.ts src/session-sync/session-synchronizer.outline.test.ts
npm run typecheck
```

- [ ] **Step 5: Commit**

```bash
git add src/session-store/outline.ts src/session-store/types.ts src/session-store/reducer.ts src/session-sync/session-synchronizer.ts src/session-store/outline.test.ts src/session-sync/session-synchronizer.outline.test.ts
git commit -m "feat(ui): carry the server session outline through the store and synchronizer" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: Two-line pinned dropdown fed by the outline

**Files:**
- Create: `src/utils/outline-merge.ts`
- Modify: `src/components/Chat.tsx` (merge `mirror.outline.entries` with lifted loaded rows; pass through)
- Modify: `src/components/PinnedUserMessage.tsx` (two-line item, click routing)
- Modify: `src/components/PinnedUserMessageHeader.tsx` if it owns the list props
- Modify: `src/styles/chat.css` (item layout; theme tokens only)
- Test: `src/utils/outline-merge.test.ts`, `src/components/PinnedUserMessage.test.tsx`, `src/components/MessageList.test.tsx` (fallback pin)

**Interfaces:**
- Consumes: `SessionOutlineEntry`, loaded `{ id, text, index }` rows from `MessageList`.
- Produces: `PinnedUserMessageInfo` with `uuid`, `seq`, `response`, `loaded`, `index: number | null`;
  `mergeOutlineRows(outline, loaded): PinnedUserMessageInfo[]`.

- [ ] **Step 1: Write failing tests**

- `mergeOutlineRows`: outline-only entries (no loaded rows) keep order and response; loaded row with matching uuid is marked `loaded`, keeps its `index`, does not duplicate; loaded row without uuid/seq is inserted at its position; response always comes from the outline (loaded rows never overwrite it); empty outline → falls back to loaded rows only.
- UI: dropdown lists 20 entries while the store holds 3 loaded rows; entry with empty `response` renders one line; entry with response renders a second muted line clamped; `responseTruncated` surfaces via aria-label; clicking a loaded item calls the navigator; clicking an unloaded item fires `onPreview`.
- Regression: `outline: null` → current behavior (loaded rows, full? — no: preview only) and no empty menu.

- [ ] **Step 2: Run and watch it fail**

```bash
npx vitest run src/utils/outline-merge.test.ts src/components/PinnedUserMessage.test.tsx
```

- [ ] **Step 3: Implement**

- `mergeOutlineRows` keys on `uuid`; outline is the base and the only `response` source; loaded rows add `index`/`loaded`.
- `Chat.tsx`: derive `userMessages` from `mergeOutlineRows(session.mirror.outline?.entries ?? null, liftedLoadedRows)`; `activeId` stays unchanged; pass `onJumpTo` and a new `onPreviewEntry(uuid)`.
- `PinnedUserMessage`: two-line layout; response line only when non-empty; `max-height` holds ~4 two-line rows.
- CSS: reuse `--fg-muted`, `--border`, existing radius/motion tokens; add light+dark behavior via variables only.

- [ ] **Step 4: Re-run + typecheck**

```bash
npx vitest run src/utils/outline-merge.test.ts src/components/PinnedUserMessage.test.tsx src/components/MessageList.test.tsx
npm run typecheck
```

- [ ] **Step 5: Commit**

```bash
git add src/utils/outline-merge.ts src/components/Chat.tsx src/components/PinnedUserMessage.tsx src/components/PinnedUserMessageHeader.tsx src/styles/chat.css src/utils/outline-merge.test.ts src/components/PinnedUserMessage.test.tsx src/components/MessageList.test.tsx
git commit -m "feat(ui): feed the pinned question dropdown from the full-session outline" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: Preview overlay for unloaded entries (P2)

**Files:**
- Create: `src/components/MessagePreviewCard.tsx` (presentational card extracted from `SessionSearchPreview`)
- Modify: `src/components/SessionSearchPreview.tsx` (delegate to the new card; keep search props)
- Modify: `src/components/Chat.tsx` (local `previewTarget` state + `PanelOverlay variant="panel"` mount, Esc/backdrop closes)
- Test: `src/components/MessagePreviewCard.test.tsx`, `src/components/Chat.outline-preview.test.tsx`

**Interfaces:**
- Consumes: `useMessagePreview(sessionId, { kind: 'uuid', uuid })`, `MessagePreviewTarget`.
- Produces: `MessagePreviewCard({ sessionId, target, onClose })`; Chat opens it on `onPreviewEntry(uuid)`.

- [ ] **Step 1: Write failing tests**

- Card: renders around-page messages from a fake hook; not-found and failed states; no live following.
- Chat: clicking an unloaded entry sets the target and opens the overlay; Escape closes; clicking a loaded entry still scrolls and never opens the overlay.

- [ ] **Step 2: Implement, run, typecheck**

```bash
npx vitest run src/components/MessagePreviewCard.test.tsx src/components/Chat.outline-preview.test.tsx
npm run typecheck
```

- [ ] **Step 3: Commit**

```bash
git add src/components/MessagePreviewCard.tsx src/components/SessionSearchPreview.tsx src/components/Chat.tsx src/components/MessagePreviewCard.test.tsx src/components/Chat.outline-preview.test.tsx
git commit -m "feat(ui): preview an unloaded outline entry without touching the transcript window" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: Docs + full gate

**Files:**
- Modify: `CLAUDE.md` (route inventory `GET /sessions/:id/outline`; one-line behavior note: outline is server-folded, previews bounded, jump only for loaded entries)
- Modify: `docs/superpowers/specs/2026-11-30-session-outline-design.md` (status → implemented, note any deviation)

- [ ] **Step 1: Update docs**

Route list entry + the invariant "outline previews are bounded; full text lives only in the transcript".

- [ ] **Step 2: Run every touched guard + the full suite**

```bash
npm run typecheck
npm run lint
npm test
```

- [ ] **Step 3: Review**

Run `code-review` over the full diff (`main...HEAD`). Fix findings before the final commit.

- [ ] **Step 4: Commit**

```bash
git add CLAUDE.md docs/superpowers/specs/2026-11-30-session-outline-design.md
git commit -m "docs: document the session outline route and preview invariants" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Manual verification (after Task 5, before Task 6)

1. Open a long session (>300 messages) with a fresh panel: dropdown shows the full question list before scrolling; each item has a response line where one exists.
2. Scroll to the bottom and send a message: a new entry appears with the preview; the response line fills as the turn's durable text lands, and stays put after the turn ends.
3. Open a second tab on the same session, send from tab A: tab B's list gains the entry without reconnect.
4. `/clear`: list empties; send again: list repopulates.
5. Kill and restart the server, reopen: list still complete (fold from seq store), and the most recent response preview matches the transcript's final answer.
6. Click an unloaded entry: preview overlay opens at the right message; transcript scroll position unchanged.
