# Queued Messages Above Composer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Queued-not-published user prompts render as compact cards above the composer (like scheduled-send chips) instead of as bubbles inside the transcript; they enter the transcript when the SDK consumes/materializes them.

**Architecture:** Pure client render-layer relocation (research note's 方案 A). The server/protocol already keep queued prompts out of the ring/seq space (`message-queued` signal frame → `intent.pendingPlaceholders`); their transcript membership today is solely the render-time merge in `SessionStore.buildSnapshot`. We partition that merge: `snapshot.items`/`messages` exclude `deliveryStatus === 'queued'` placeholders (render truth), a new `snapshot.queuedItems` feeds a new `QueuedMessages` composer row, and a new `snapshot.fullMessages` (the unchanged full chronological merge) serves export + the Stop-button queue count. No server, protocol, reducer-lifecycle, reconnect, withdrawal, or disk-replay changes.

**Tech Stack:** React 19, existing `SessionStore`/`useSessionField` selectors, vitest (store tests Node, component tests happy-dom), theme-var CSS.

**Spec:** `docs/research/2026-11-30-queued-message-above-composer.md` (read §1.3, §2 constraint table, §4.1, §5 pitfalls before starting).

## Global Constraints

- Only `deliveryStatus === 'queued'` **intent placeholders** move. Pre-ack `sending` placeholders, acked-`consumed` placeholders awaiting echo, steered mirror items (`injecting`/`injected`), and requeued steered mirror items (`requeuedAt` set → derives `queued` but lives in `mirror.items`) ALL stay in the transcript render merge.
- `snapshot.items` and `snapshot.messages` stay index-aligned (both filtered by the same id set).
- Reference identity: with no queued placeholders, `items`/`messages`/`fullMessages` are the merged (or mirror) arrays BY REFERENCE and `queuedItems` is a shared stable empty array; a `LIVE_TURN_FLUSH` must not reallocate any of them (existing memo on the three input refs extends to the partition).
- `countQueuedUserTurns` (normalize.ts) and `mergePlaceholdersChronologically` (placeholder-placement.ts) are NOT modified.
- CSS: theme variables only, every new color in both `:root` and `[data-theme="light"]`; radius via `--radius-*` role tokens (`.queued-msg` = in-flow card → `var(--radius-md)`, add its row to `radius-roles.test.ts`).
- UI strings English (repo convention). No per-message cancel button — withdrawal is the existing Stop (`interrupt cancelQueued`) affordance, whose tooltip already names the queued count.
- Server code, `shared/ws-protocol.ts`, reducers, `user-message-lifecycle.ts`, `message-pipeline.ts`, `transcript-log.ts` are untouched.

## Review Focus

- A mid-turn send's pre-ack optimistic bubble must still appear in the transcript (rule: only acked-queued moves) — Task 1 test.
- A consumed-but-not-yet-echoed placeholder must render in the transcript (no vanish window between `message-consumed` and the materialization echo) — Task 1 test.
- A requeued steered message (mirror item deriving `queued`) must stay in the transcript AND still count toward Stop's withdrawal note — Task 1 test.
- Export must include queued prompts at their chronological position; Stop count must include queued + injecting — Task 1 (`fullMessages`) + Task 4 wiring.
- Interrupt withdrawal (`EVICT_MESSAGES`) and session termination must clear the dock cards — Task 1 test.
- Side chat (its own session/store, optimistic sends too) must show the dock row — Task 5.

---

### Task 1: Store render partition — `queuedItems` + `fullMessages`

**Files:**
- Modify: `src/session-store/types.ts` (`SessionSnapshot`, ~line 849)
- Modify: `src/session-store/store.ts:44-47` (cache field), `:121-136` (buildSnapshot), `:198-220` (mergePlaceholders)
- Test: `src/session-store/store.test.ts:457-509` (existing describe rewritten + extended)

**Interfaces:**
- Consumes: `mergePlaceholdersChronologically(items, messages, placeholders)` (unchanged), `TranscriptItem.deliveryStatus`, intent Map send order.
- Produces:
  - `SessionSnapshot.queuedItems: TranscriptItem[]` — queued placeholders in Map send order; stable empty constant when none.
  - `SessionSnapshot.fullMessages: SdkMessage[]` — full chronological merge including queued placeholders.
  - `snapshot.items` / `snapshot.messages` — same merge MINUS queued-placeholder entries (id-set filter, index-aligned).

- [ ] **Step 1: Rewrite/extend the failing tests** in `store.test.ts` describe `'SessionStore: queued placeholder chronological placement'` (keep its `seed`/`queue` helpers):

```ts
it('queued placeholder is excluded from the render merge but kept in queuedItems/fullMessages', () => {
  const store = new SessionStore('s-place-pos'); seed(store); queue(store, 200)
  const snap = store.getSnapshot()
  expect(snap.items.map((i) => i.id)).toEqual(['u1', 'u2', 'u3'])
  expect(snap.messages.map((m) => m.uuid)).toEqual(['u1', 'u2', 'u3'])
  expect(snap.queuedItems.map((i) => i.id)).toEqual(['q'])
  expect(snap.fullMessages.map((m) => m.uuid)).toEqual(['u1', 'q', 'u2', 'u3'])
})
```

Extend the existing materialization test: before `WINDOW_LIVE`, assert `queuedItems` ids `['q']` and `items` WITHOUT `q`; after, `queuedItems` `[]` and `items` `['u1','u2','u3','q']` (keep the intent-size assertion). Keep the flush-identity test as-is (it must still pass). Add:

```ts
it('pre-ack sending placeholder stays in the render merge', () => {
  // OPTIMISTIC_USER_MESSAGE with a timeless user msg (no receivedAt on msg)
  // → items contains the placeholder id; queuedItems is empty.
})
it('consumed placeholder (echo pending) stays in the render merge', () => {
  // queue(store, 200) then MESSAGE_CONSUMED { uuid:'q', consumedAt: 250 }
  // → items ids ['u1','q','u2','u3']; queuedItems [].
})
it('requeued steered mirror item stays in the render merge and in fullMessages', () => {
  // WINDOW_PAGE seed a user msg with steeredAt + requeuedAt, no consumedAt
  // (derives 'queued') → it stays in items AND fullMessages; queuedItems []
  // (it is a mirror member, not an intent placeholder).
})
it('EVICT_MESSAGES clears the dock card', () => {
  // queue(store, 200) then EVICT_MESSAGES { uuids: ['q'] } → queuedItems [].
})
it('SESSION_TERMINATED clears the dock card', () => {
  // queue(store, 200) then SESSION_TERMINATED → queuedItems [] (intent wiped).
})
it('queuedItems/fullMessages identity is stable across LIVE_TURN_FLUSH', () => {
  // same shape as the existing items-identity test, for both new fields.
})
it('no placeholders: queuedItems is a stable empty array and fullMessages === messages', () => {
  // two stores / two snapshots → toBe on the empty array; fullMessages toBe messages.
})
```

Write the bodies following the file's existing `userMsg`/`asstMsg`/`WINDOW_PAGE` helpers (the requeued case needs `userMsg` spread with `steeredAt: 150, requeuedAt: 180` and a `receivedAt`).

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/session-store/store.test.ts` → new/rewritten cases FAIL (`queuedItems` undefined), unchanged cases pass.

- [ ] **Step 3: Implement.**
  - `types.ts` `SessionSnapshot`: add `queuedItems: TranscriptItem[]` and `fullMessages: SdkMessage[]` with doc comments stating the render/export split and the "only intent queued placeholders move" rule.
  - `store.ts`: module-level `const EMPTY_QUEUED_ITEMS: TranscriptItem[] = []`. Extend `cachedMerged` to `{ items; messages; queuedItems; fullMessages }`. In `mergePlaceholders`: size-0 fast path returns `{ items: mirror.items, messages: mirror.messages, queuedItems: EMPTY_QUEUED_ITEMS, fullMessages: mirror.messages }`; otherwise compute the full merge exactly as today, then collect queued placeholders from `intent.pendingPlaceholders.values()` (send order) into `queuedItems` + an id Set; if the Set is empty reuse the merged arrays by reference, else filter `merged.items`/`merged.messages` in one index-aligned pass (`!queuedIds.has(item.id)`). Cache the whole partition on the same three input refs.
  - `buildSnapshot`: destructure the four arrays; `items`/`messages` = filtered pair; add `queuedItems`, `fullMessages` to the returned snapshot.

- [ ] **Step 4: Run to verify pass** — `npx vitest run src/session-store/store.test.ts src/session-store/placeholder-placement.test.ts src/session-store/queued-placeholder-sweep.test.ts src/session-store/user-message-lifecycle.test.ts` → all PASS (the last three are untouched regression guards).

- [ ] **Step 5: Commit** — `git add src/session-store/types.ts src/session-store/store.ts src/session-store/store.test.ts && git commit -m "feat(store): partition queued placeholders out of the render merge"`

---

### Task 2: `QueuedMessages` dock component + styles

**Files:**
- Create: `src/components/QueuedMessages.tsx`, `src/components/QueuedMessages.test.tsx`
- Modify: `src/components/icons/ToolIcons.tsx` (add `Image` lucide import + `export const IconImage = L(Image)` beside the existing entries)
- Modify: `src/styles/chat.css` (new block after the scheduled-send chips ~line 1762; add `.composer-main .queued-messages` to the padding-top selector list at `:1250-1256`)
- Modify: `src/styles/radius-roles.test.ts` (add `'.queued-msg'` to the `card.selectors` list ~line 174)

**Interfaces:**
- Consumes: `TranscriptItem` (`src/session-store/types`), `SdkMessage` (`src/types`).
- Produces: `QueuedMessages = memo(function QueuedMessages({ items }: { items: TranscriptItem[] }))` — renders `null` when empty; also exports `queuedPreviewOf(msg: SdkMessage): { text: string; images: number; files: number }` (pure, unit-tested).

- [ ] **Step 1: Write the failing component test** (`QueuedMessages.test.tsx`, happy-dom via the broad `src/**` rule; global cleanup in test-setup — do NOT add per-file `afterEach(cleanup)`):

```tsx
it('renders nothing when empty', () => {
  const { container } = render(<QueuedMessages items={[]} />)
  expect(container.firstChild).toBeNull()
})
it('renders one card per queued item in send order with text preview', () => {
  // two TranscriptItems (user msgs 'first', 'second') → two .queued-msg nodes,
  // textContent order first→second, container role="status" with aria-label "2 queued messages".
})
it('counts image and file blocks as badges', () => {
  // content array: [text 'look', image ref block, file block] → .queued-msg-text 'look',
  // two .queued-msg-badge nodes showing 1 and 1.
})
it('attachment-only message falls back to a summary label', () => {
  // image-only content → text '1 image', no empty card.
})
it('queuedPreviewOf joins text blocks and counts attachments', () => {
  // string content → { text, images: 0, files: 0 }; array with 2 text blocks → '\n'-joined.
})
```

Build `TranscriptItem` fixtures literally (`{ id, msg, plainText: null, isCompactSummary: false, hiddenByDefault: false, deliveryStatus: 'queued' }`), mirroring `placeholder-placement.test.ts`'s fixture style. Image block shape: `{ type: 'image', attachment: { id: 'sha256:…', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }`; file block: `{ type: 'file', attachment: { id: 'u1', name: 'a.txt', size: 1 } }`.

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/components/QueuedMessages.test.tsx` → FAIL (module missing).

- [ ] **Step 3: Implement.**
  - `queuedPreviewOf`: `msg.message?.content` string → `{ text: content, images: 0, files: 0 }`; array → join `type === 'text'` blocks' `text` with `'\n'`, count `type === 'image'` / `type === 'file'`; anything else → empty text. NO markdown stripping (the heavy `extractMessagePlainText` remark parse is deliberately avoided — this is a raw clamped preview, same register as scheduled chips).
  - Component: container `<div className="queued-messages" role="status" aria-label={...}>`; per item `<div className="queued-msg" key={item.id} title={fullText}>` holding `IconClock size={12}`, `<span className="queued-msg-text">` (preview, or the `${n} image(s)`/`${n} file(s)`/`'Message'` fallback when text is empty), one `<span className="queued-msg-badge">` per non-zero attachment kind (`IconImage`/`IconPaperclip` size={12} + count), and a trailing `<span className="queued-msg-status">Queued</span>`. Badges are omitted when the fallback summary already names the attachments (text empty). No buttons.
  - CSS (theme vars only; no new colors needed — reuse `--bg-elev-2`/`--border`/`--fg`/`--fg-muted`): `.queued-messages` flex column `gap: var(--space-1-5)`; `.queued-msg` inline-flex row, `background: var(--bg-elev-2)`, `border: 1px solid var(--border)`, `border-radius: var(--radius-md)`, `padding: 4px 10px`, `font-size: var(--fs-sm)`, `animation: chip-enter var(--motion-duration-base) var(--motion-ease-enter) both` (same entrance as `.scheduled-chip`); `.queued-msg-text` `flex: 1; min-width: 0; white-space: pre-line; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden`; badge/status `flex-shrink: 0; color: var(--fg-muted)`. Add `.composer-main .queued-messages` to the padding-top list. Add the `.queued-msg` row to `radius-roles.test.ts`'s card selectors.

- [ ] **Step 4: Run to verify pass** — `npx vitest run src/components/QueuedMessages.test.tsx src/styles/radius-roles.test.ts src/styles/pill-anatomy.test.ts` → PASS.

- [ ] **Step 5: Commit** — `git add src/components/QueuedMessages.tsx src/components/QueuedMessages.test.tsx src/components/icons/ToolIcons.tsx src/styles/chat.css src/styles/radius-roles.test.ts && git commit -m "feat(ui): QueuedMessages dock cards for queued prompts"`

---

### Task 3: Composer row wiring

**Files:**
- Modify: `src/components/Composer.tsx` (`Props` ~line 58, destructure ~line 240, `composerRows` ~line 936)
- Test: `src/components/Composer.test.tsx` (append a describe using the existing `render`/`defaultProps` harness)

**Interfaces:**
- Consumes: `QueuedMessages` (Task 2), `TranscriptItem[]`.
- Produces: Composer prop `queuedMessages?: TranscriptItem[]` (default `[]`).

- [ ] **Step 1: Write the failing test** in `Composer.test.tsx`:

```tsx
describe('queued messages row', () => {
  it('renders queued cards above the scheduled-sends row', () => {
    // render(<Composer {...defaultProps} queuedMessages={[queuedItem('q1', 'hello')]}
    //   scheduled={{ schedules: [pendingSchedule], now: Date.now(), cancel: noop, dismiss: noop }} />)
    // → one .queued-msg with 'hello'; compareDocumentPosition: .queued-messages precedes .scheduled-sends.
  })
  it('renders no queued row when the prop is empty/absent', () => {
    // render(<Composer {...defaultProps} />) → container.querySelector('.queued-messages') === null.
  })
})
```

Reuse the file's existing scheduled-send fixture shape (grep `scheduled-chip` in the test for the exact `ScheduledSend` stub) and build the `TranscriptItem` fixture as in Task 2.

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/components/Composer.test.tsx` → new cases FAIL.

- [ ] **Step 3: Implement** — add `queuedMessages?: TranscriptItem[]` to `Props` (doc comment: queued-not-published prompts, rendered above the editor instead of the transcript; withdrawal is the Stop button), destructure with `queuedMessages = []`, and push the row after the recovery banners and BEFORE the scheduled-sends block:

```tsx
if (queuedMessages.length > 0) {
  composerRows.push(<QueuedMessages key="queued-messages" items={queuedMessages} />)
}
```

- [ ] **Step 4: Run to verify pass** — `npx vitest run src/components/Composer.test.tsx` → all PASS.

- [ ] **Step 5: Commit** — `git add src/components/Composer.tsx src/components/Composer.test.tsx && git commit -m "feat(composer): queued-messages row above the editor"`

---

### Task 4: Chat wiring — count/export source + dock feed

**Files:**
- Modify: `src/components/Chat.tsx:736-769` (field subscriptions + queuedCount), `:2195,2203` (export handlers), `:2561` area (Composer props)

**Interfaces:**
- Consumes: `snapshot.queuedItems`, `snapshot.fullMessages` (Task 1); Composer `queuedMessages` prop (Task 3).
- Produces: nothing new — wiring only.

- [ ] **Step 1: Implement.**
  - Add `const queuedItems = useSessionField(session.id, 'queuedItems')` and `const fullMessages = useSessionField(session.id, 'fullMessages')` beside the existing narrow subscriptions (comment: fullMessages is the export/queue-count source — the render pair excludes queued placeholders).
  - `queuedCount` memo → `countQueuedUserTurns(fullMessages)`, deps `[fullMessages]` (function unchanged; it still counts queued + injecting, including requeued mirror items).
  - Both export handlers → `exportConversation(fullMessages, …)` / `exportConversationJson(fullMessages, …)`.
  - Composer JSX → `queuedMessages={queuedItems}`.
  - Leave `messages`/`messagesRef`/`subagentCtxValue` on the filtered `messages` (placeholders are irrelevant to auto-title and subagent drill-in).

- [ ] **Step 2: Verify** — `npm run typecheck` (BOTH tsconfigs) clean; `npx vitest run src/session-store src/components/Composer.test.tsx src/components/QueuedMessages.test.tsx` PASS. (Chat has no unit harness; the store tests pin the data contract and typecheck pins the wiring.)

- [ ] **Step 3: Commit** — `git add src/components/Chat.tsx && git commit -m "feat(chat): feed queued dock cards; count/export read the full merge"`

---

### Task 5: Side Chat wiring

**Files:**
- Modify: `src/components/SideChatDrawer.tsx` (field subscription near `:92`, footer `:369-375`)
- Test: `src/components/SideChatDrawer.test.tsx` (extend the existing harness)

**Interfaces:**
- Consumes: `snapshot.queuedItems` (Task 1), `QueuedMessages` (Task 2). The side chat is its own session/store and dispatches the same optimistic-send actions, so its queued prompts need the same dock row.

- [ ] **Step 1: Write the failing test** — extend `SideChatDrawer.test.tsx` following its existing render harness (it already exercises `pendingPlaceholders`): seed the drawer's session store with a `MESSAGE_QUEUED` dispatch (or the harness's existing equivalent) and assert a `.queued-msg` renders in the footer; with no queued placeholder, none renders. If the existing harness mounts the drawer with a mocked store, follow that mock's shape exactly.

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/components/SideChatDrawer.test.tsx` → new case FAILS.

- [ ] **Step 3: Implement** — `const queuedItems = useSessionField(session.id, 'queuedItems')` in the drawer body; in `.side-chat-drawer-footer`, render `{queuedItems.length > 0 && <QueuedMessages items={queuedItems} />}` ABOVE `ComposerImagePreviews`. (`SideChatAutoScroll` needs no change — items.length simply no longer grows on a queued send.)

- [ ] **Step 4: Run to verify pass** — `npx vitest run src/components/SideChatDrawer.test.tsx` → PASS.

- [ ] **Step 5: Commit** — `git add src/components/SideChatDrawer.tsx src/components/SideChatDrawer.test.tsx && git commit -m "feat(side-chat): queued dock cards in the drawer footer"`

---

### Task 6: Full verification + decision record

**Files:**
- Create: `.agents/notes/implemented/feature/2026-11-30-queued-messages-above-composer.md`

- [ ] **Step 1: Full gate** — `npm run typecheck && npm run lint && npm run test` → all clean. Fix any fallout (e.g. a snapshot-shape assertion elsewhere) before proceeding; report failures honestly.

- [ ] **Step 2: Manual smoke** (`npm run dev`, real session): mid-turn send with an image attachment (non-steerable → queued) → card appears above the composer, NOT in the transcript; turn ends → card disappears and the bubble lands at the transcript tail; Stop while queued → card disappears (withdrawal) and the Stop tooltip named the count; export MD includes the queued prompt mid-turn; a plain-text mid-turn send (steered) still appears in the transcript immediately. Note results in the decision record.

- [ ] **Step 3: Write the decision record** — why render-partition (server already decoupled; 方案 B converged to A), the rule "only acked-queued intent placeholders move" (sending/consumed/requeued stay), the `fullMessages` single full-merge accessor for export/count (vs split counting), search deliberately follows the rendered rows (queued prompts are not yet history; server index already excludes them), no per-card cancel (withdrawal is Stop's cancelQueued). Link the research note. Run `npm run verify:agent-notes`.

- [ ] **Step 4: Code review** — run the `code-review` skill on the full branch diff (`git diff main...HEAD` or the commit range), verify findings, fix confirmed ones, re-review non-trivial fixes.

- [ ] **Step 5: Commit the note** — `git add .agents/notes/implemented/feature/2026-11-30-queued-messages-above-composer.md && git commit -m "docs(notes): queued-messages-above-composer decision record"`
