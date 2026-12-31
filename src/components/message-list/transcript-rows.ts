/**
 * L1 of the transcript list: the ROW MODEL.
 *
 * `MessageList` used to derive its Virtuoso `data` array inline, in the same
 * component that owns virtualization, imperative scroll control and the
 * entrance-animation gate. That coupling is why every rendering bug in the
 * transcript had to be fixed twice — once for the main list and once for the
 * SubagentOverlay drawer, which feeds the same component a differently-shaped
 * input.
 *
 * This module owns exactly one question: **given the raw transcript plus the
 * live lifecycle maps, which rows exist, in what order, and under what
 * identity?** It is pure and synchronous so it can be unit-tested without a
 * DOM, and so the answer is the same for every caller.
 *
 * After filtering, consecutive tool-only assistant rows are folded into one
 * group row (see `foldToolGroupRows`) so the UI can collapse historical tool
 * cascades. Length-1 runs are folded too: a lone tool is the most common row
 * in a transcript and folding it is what keeps a 40-line Edit diff from
 * owning the viewport, and it keeps row identity + the rendered component
 * stable when a second tool lands (see I1/I3).
 *
 * The invariants the virtualization layer depends on:
 *
 *  I1  `row.id` is stable and unique within a build. It is the React/Virtuoso
 *      key (see `computeItemKey` in MessageList). Stability is what lets a row
 *      keep its own DOM node — and therefore its measured height and mounted
 *      subtree state — when other rows appear or disappear around it.
 *
 *  I2  Synthetic rows (SubagentOverlay's injected prompt/result) are
 *      ordinary rows with ordinary ids. Callers must hand in referentially
 *      stable `TranscriptItem`s for them; a fresh object per flush defeats
 *      both the row memo and the front-anchor bookkeeping.
 *
 *  I3  Rows are NOT append-only. Three independent filters can remove a row
 *      that was previously rendered:
 *      (a) `willRenderEmpty(…, isResultConsumed)` drops a row once its
 *          tool_result has been merged into the owning card, and
 *          `isResultConsumed` keeps changing during a turn;
 *      (b) the orphan-`result` guard in `pushRow` drops a turn's result
 *          footer when that turn's user/assistant rows vanish (EVICT_MESSAGES,
 *          trimFront, messages-withdrawn) — including the TAIL row, which also
 *          moves `lastItemId` (edge-padding classes);
 *      (c) the fused-recap pairing drops a compact_boundary row once its
 *          summary frame is in the window (the summary row renders both).
 *      Both are deliberate (they keep the transcript from accumulating blank
 *      gaps), and both are why I1 is mandatory: Virtuoso's size cache is
 *      index-keyed and cannot be told about a middle removal, so the only
 *      defence is that surviving rows keep their identity and their
 *      measurement.
 */
import type { SdkMessage } from '../../types'
import type { ActiveSubagent, ToolResultEntry, TranscriptItem } from '../../session-store/types'
import type { DraftState, FrozenDraft, ThinkingDraftState } from '../../session-store/draft-state'
import type { WorkRun } from './work-run'
import { extractToolUseId, getBlocks, userMessageHasToolResult } from '../../session-store/normalize'
import { extractMessagePlainText } from '../../search'
import { isContentRun, isToolRun, splitMixedAssistantMessage } from './message-split'
import { QUESTION_TOOL_NAME } from '../../utils/question-answers'
import { MARKER_TOOL_NAMES, PLAN_PROPOSAL_TOOL_NAMES, REPORT_FINDINGS_TOOL_NAME } from '../../constants/toolNames'
import { parseMonitorEventBatch, parseMonitorTaskId, parseUnroutableCompletion } from '../../../shared/user-frames'
import { toolResultTextRuns } from '../../../shared/tool-result-text'
import { taskResultVersionForText } from '../../../shared/tasks'
import { willRenderEmpty } from './rendering'
import { withoutHiddenToolUses } from './hidden-tool-uses'

/**
 * One row of the rendered transcript — an entry in Virtuoso's `data` array.
 *
 * `isCompactSummary` is pre-computed here so `itemContent` doesn't need a
 * `rows[i - 1]` look-back. `itemIndex` maps back to the original `items[]`
 * position for search-result scrolling (search indices reference the full,
 * unfiltered list); synthetic rows get negative sentinels since they have no
 * position there.
 */
export interface TranscriptRow {
  /** Stable per-row id (SdkMessage uuid, or a synthetic id). Doubles as the
   *  virtualization key (I1) and drives the entrance-animation gate. */
  id: string
  msg: SdkMessage
  isCompactSummary: boolean
  /** On a compact-summary row: the `system/compact_boundary` frame whose
   *  metadata (trigger, tokens, duration) the fused recap card renders.
   *  The boundary's own row is dropped when its summary is in the window. */
  compactBoundary?: SdkMessage
  renderableIndex: number
  itemIndex: number
  /** Optimistic placeholder still in flight — drives the user bubble's
   *  "sending" spinner. Cleared automatically by the reducer when the
   *  server's broadcast lands and the optimistic gets swapped out. */
  sending?: boolean
  /** Original optimistic id preserved across the REST ack re-key. */
  optimisticSourceId?: string
  /** Queue-delivery state of a top-level user turn ('queued' = waiting
   *  behind an in-flight turn, 'consumed' = SDK has started processing,
   *  'injecting'/'injected' = mid-run steering states, spec §10).
   *  Undefined for everything else. Drives the queued/processing chip. */
  deliveryStatus?: 'queued' | 'consumed' | 'injecting' | 'injected'
  /** Result rows only: the turn's rewind anchor (its head user message) and
   *  fork/copy anchor (its last assistant). Either is null when the backward
   *  scan cannot see it (a partially-loaded history page) — the dependent
   *  action button then does not render (fail-closed). */
  turnAnchors?: { userUuid: string | null; assistantUuid: string | null }
  /** Wall-clock ms when first observed. Carried from the TranscriptItem so
   *  the entrance-animation gate can tell a live arrival (timestamp present)
   *  from disk-restored history (undefined). */
  receivedAt?: number
  /** Split-run marker (see message-split.ts): the first VISIBLE content run of
   *  a mixed assistant message — the row that adopts the in-place draft's alias
   *  key at settle (rowDraftAlias); falls back to a visible non-tool run when
   *  the message has no content. Undefined on unsplit rows and tool runs. */
  draftHeir?: boolean
  /** Canonical markdown-stripped text view, carried from TranscriptItem
   *  (the documented search SSOT — session-store/types.ts). Consumed by
   *  itemContent's foldSearchHit predicate so the user-body force-open
   *  uses exactly the text the match counter and <mark> renderer see. */
  plainText: string | null
  /** Search-highlight tick. When the search query changes, matching rows get
   *  a new `searchTick` value (new object identity) so Virtuoso re-renders
   *  ONLY those rows. Non-matching rows keep their identity and skip the
   *  re-render — this is what prevents the "Ctrl+F 全部卡片闪烁" mass-flash. */
  searchTick?: string
  /** Present only on a folded group of >=2 consecutive tool-only assistant
   *  rows. `id` stays the FIRST member's uuid so live 1->2 growth is a
   *  same-key height change + mid-list removal of the second row (I3). */
  toolGroup?: {
    members: SdkMessage[]
    memberItemIndices: number[]
    memberIds: string[]
  }
  /** This row is a Monitor EVENT batch (user-role `<task-notification>` with
   *  `<event>` lines). Eligible for tool-group folding: attributed to the
   *  group holding its launching Monitor call, else to an adjacent group.
   *  ToolGroupCard renders it as a MonitorEventView member instead of a
   *  BlockView card. */
  monitorEvent?: boolean
  /** Synthetic turn-level work summary (see work-run.ts). The header owns the
   *  summary; members are separate rows when the run is open. */
  workRun?: WorkRun
}

/** Rows for the LIVE in-place draft card (inline streaming): synthetic
 *  assistant messages marked `isDraft`, keyed by their draft key (the settled
 *  message later adopts that key via its scope's draftRowKeys, so the hand-off never
 *  remounts — see docs/superpowers/specs/2026-10-28-inplace-streaming-card-design.md
 *  §5.1). The live THINKING row comes first, then the live text draft (block
 *  order: thinking precedes text within a response). `renderableIndex` is
 *  relative to the returned group — the caller offsets it when appending after
 *  settled rows. `msg.message.content` is a placeholder: the draft body renders
 *  from the store (`draft.text` / `thinkingDraft.text`), not from the message.
 *
 *  Frozen interrupted TEXT half-cards are NOT part of this tail: they are
 *  anchored to the result frame that closed their turn and re-inserted there by
 *  `mergeFrozenDraftRows`, so they never sit below later turns. Thinking is
 *  never frozen. */
export function buildDraftRows(
  draft: DraftState | null,
  thinkingDraft: ThinkingDraftState | null = null,
): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  if (thinkingDraft) {
    rows.push({
      id: thinkingDraft.key,
      msg: {
        type: 'assistant',
        uuid: thinkingDraft.key,
        isDraft: true,
        isThinkingDraft: true,
        parent_tool_use_id: null,
        // The live row passes '' (the body leaf reads the store's
        // thinkingDraft.text) — same convention as the live text draft.
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: '' }] },
      } as unknown as SdkMessage,
      isCompactSummary: false,
      plainText: '',
      renderableIndex: rows.length,
      itemIndex: -1,
    })
  }
  if (draft) {
    rows.push({
      id: draft.key,
      msg: {
        type: 'assistant',
        uuid: draft.key,
        isDraft: true,
        parent_tool_use_id: null,
        // The live row passes '' (MessageList feeds the store's live text
        // instead) — see MessageView's draft branch.
        message: { role: 'assistant', content: [{ type: 'text', text: '' }] },
      } as unknown as SdkMessage,
      isCompactSummary: false,
      plainText: '',
      renderableIndex: rows.length,
      itemIndex: -1,
    })
  }
  return rows
}

/** Synthetic row for one anchored, frozen TEXT half-card. Carries its text
 *  statically (MessageView renders frozen text from the placeholder content). */
function frozenDraftRow(d: Extract<FrozenDraft, { kind: 'text' }>): TranscriptRow {
  return {
    id: d.key,
    msg: {
      type: 'assistant',
      uuid: d.key,
      isDraft: true,
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: d.text }] },
    } as unknown as SdkMessage,
    isCompactSummary: false,
    plainText: '',
    // Draft rows are not search-indexed; a mid-list insertion must not
    // renumber the settled rows' dense renderable indices.
    renderableIndex: -1,
    itemIndex: -1,
  }
}

/**
 * Re-insert frozen TEXT half-cards at the turn they were interrupted in.
 *
 * Each entry is anchored to the `result` frame that closed its turn. The row
 * belongs immediately BEFORE that result footer (the result row itself is the
 * first settled row at/after the anchor item); when the footer row was dropped
 * as an orphan, the next turn's first row (or the end) takes the slot — still
 * the end of the interrupted turn, never the transcript tail.
 *
 * Anchors resolve against `items`, the loaded transcript window: an entry whose
 * anchor is paged out is omitted until that page loads. Unanchored legacy
 * entries and thinking entries (no longer produced) are skipped. Rows are
 * returned unchanged (same reference) when nothing is anchored.
 */
export function mergeFrozenDraftRows(
  rows: readonly TranscriptRow[],
  frozenDrafts: readonly FrozenDraft[],
  items: readonly TranscriptItem[],
): TranscriptRow[] {
  const byInsertAt = new Map<number, TranscriptRow[]>()
  const tailRows: TranscriptRow[] = []
  for (const d of frozenDrafts) {
    if (d.kind !== 'text') continue
    // A sidechain scope has no `result` frame to anchor to: its frozen
    // interrupted half-card is explicitly placed at the tail of that scope's
    // list. Legacy main-scope entries without an anchor stay skipped.
    if (d.placement === 'tail') {
      tailRows.push(frozenDraftRow(d))
      continue
    }
    if (!d.anchorUuid) continue
    const anchorIndex = items.findIndex((item) => item.id === d.anchorUuid)
    if (anchorIndex < 0) continue
    let at = rows.findIndex((row) => row.itemIndex >= anchorIndex)
    if (at < 0) at = rows.length
    const list = byInsertAt.get(at)
    if (list) list.push(frozenDraftRow(d))
    else byInsertAt.set(at, [frozenDraftRow(d)])
  }
  if (byInsertAt.size === 0 && tailRows.length === 0) return rows as TranscriptRow[]
  const out: TranscriptRow[] = []
  for (let i = 0; i <= rows.length; i++) {
    const frozen = byInsertAt.get(i)
    if (frozen) out.push(...frozen)
    if (i < rows.length) out.push(rows[i]!)
  }
  if (tailRows.length > 0) out.push(...tailRows)
  return out
}

export interface BuildTranscriptRowsInput {
  /** The session's full transcript, unfiltered. */
  items: readonly TranscriptItem[]
  /**
   * Filter on `parent_tool_use_id`:
   *  - null / undefined: only root messages. The main transcript — a
   *    subagent's internals are surfaced as a SubagentCard in the parent's
   *    tool_use slot, and the full inner stream lives in SubagentOverlay.
   *  - string: only DIRECT children of that tool_use id. Nested subagents
   *    inside it surface as SubagentCards again, allowing drill-down.
   */
  parentToolUseIdFilter?: string | null
  /** Has this tool_use_id's result already been consumed by a card? See
   *  `makeResultConsumed`. */
  isResultConsumed: (id: string) => boolean
  /** Rows prepended BEFORE the parent-filtered children, bypassing the
   *  filter (SubagentOverlay's injected input prompt, which the SDK never
   *  echoes as a child frame for an async subagent). */
  leadingItems?: readonly TranscriptItem[]
  /** Rows appended AFTER the parent-filtered children, bypassing the filter
   *  (a synchronous subagent's reply, which lands as the Agent tool_result on
   *  the MAIN thread and so has parent_tool_use_id = null). */
  trailingItems?: readonly TranscriptItem[]
  /** Content generation of the result each `session.tasks` record holds,
   *  keyed by taskId (inline or paged via resultRef — same generation
   *  function on both sides). An unroutable completion — a
   *  `<task-notification>` with a `<result>` but no `<tool-use-id>` — keeps
   *  its neutral card UNLESS the record under its `<task-id>` holds THIS
   *  payload (generation equal to the injection's result): the report has a
   *  home in the TasksPanel, so the raw-XML row is dropped. A record holding
   *  a DIFFERENT result, or none, keeps the card — fail-visible, never
   *  silently drop a report. Absent/empty (overlays, static transcripts)
   *  keeps every such card visible. Monitor `<event>`-only notifications are
   *  not completions and are never dropped here. */
  taskResultVersions?: ReadonlyMap<string, number>
  /** Merged tool_result payloads (ToolResultProvider's map). The fold reads
   *  Monitor launch acks from it to attribute event batches to the group
   *  that launched the watch. Omit it (static transcripts) and attribution
   *  falls back to adjacency. */
  toolResults?: ReadonlyMap<string, ToolResultEntry>
  /** 'flat' keeps every tool-only assistant row separate (Verbose mode);
   *  'grouped' (default) folds consecutive runs into ToolGroupCard rows. */
  toolGrouping?: 'grouped' | 'flat'
}

export interface TranscriptRowsResult {
  rows: TranscriptRow[]
  /** First / last row ids, so `itemContent` can apply the outer-edge padding
   *  classes without depending on the rows array reference. */
  firstItemId: string | undefined
  lastItemId: string | undefined
  /** rowId → the NEXT row's `msg.type`. Same reason: keeps `itemContent` off
   *  the array reference, which changes on every append and would defeat the
   *  row-level memo. */
  nextItemTypeMap: Map<string, string>
}

/** Parse + content-generation of an unroutable completion, memoized per
 *  frame object. `buildTranscriptRows` re-runs on every transcript append;
 *  without the memo a folded large report would be re-hashed on each
 *  rebuild. Keyed by the msg object (stable across appends; a replaced
 *  frame re-parses). Observationally pure — same frame, same answer — and
 *  weak, so it retains nothing. */
const completionIdentityCache = new WeakMap<object, { taskId: string; version: number } | null>()

function unroutableCompletionIdentity(msg: SdkMessage): { taskId: string; version: number } | null {
  const cached = completionIdentityCache.get(msg)
  if (cached !== undefined) return cached
  const completion = parseUnroutableCompletion(msg as Parameters<typeof parseUnroutableCompletion>[0])
  const identity = completion
    ? { taskId: completion.taskId, version: taskResultVersionForText(completion.result) }
    : null
  completionIdentityCache.set(msg, identity)
  return identity
}

function pushRow(
  out: TranscriptRow[],
  item: TranscriptItem,
  itemIndex: number,
  isResultConsumed: (id: string) => boolean,
  toolResults: ReadonlyMap<string, ToolResultEntry> | undefined,
  taskResultVersions?: ReadonlyMap<string, number>,
  compactContext?: { boundaryForSummary: ReadonlyMap<number, SdkMessage>; summarizedBoundaries: ReadonlySet<number> },
): void {
  if (item.hiddenByDefault) return
  // Hidden tool calls (a successful Present — see hidden-tool-uses.ts) are
  // projected out of the message BEFORE visibility is judged: a message that
  // carried only the hidden call renders empty and drops here, and a mixed
  // message keeps its remaining blocks for splitting, grouping and summaries.
  const msg = withoutHiddenToolUses(item.msg, toolResults)
  // The fused recap card: a boundary whose summary frame is in this window
  // has no row of its own — the summary row renders both (one event, one
  // card). A boundary with no summary in the window keeps its stats card.
  if (compactContext?.summarizedBoundaries.has(itemIndex)) return
  // An unroutable completion whose payload already lives in a task record
  // (the server folded it into session.tasks) has no transcript row — the
  // TasksPanel is its render surface. The generation match ensures the
  // record holds THIS report, not an older/different one. State-dependent,
  // so it lives here beside the other visibility filters rather than in the
  // content-only `shouldHideByDefault` gate the server search index shares.
  if (taskResultVersions && taskResultVersions.size > 0 && msg.type === 'user') {
    const identity = unroutableCompletionIdentity(msg)
    if (identity) {
      const held = taskResultVersions.get(identity.taskId)
      if (held !== undefined && held === identity.version) return
    }
  }
  // Drop messages MessageView would render as null (merged tool_result
  // frames, subagent heartbeats, empty assistant shells). Otherwise each
  // leaves an empty `.virtuoso-item-wrapper` whose padding doubles the gap
  // after every tool call. Kept in lockstep with MessageView via the shared
  // willRenderEmpty.
  if (willRenderEmpty(msg, item.isCompactSummary, isResultConsumed)) return
  // Orphan `result` footer: a result closes ITS OWN turn, so it is suppressed
  // when that turn produced no visible user/assistant row — a lone frame, the
  // head of a partially-loaded history page, or a turn whose content is all
  // hidden (e.g. only a task-notification user frame and an empty assistant
  // shell). Turn-scoped, not "any content anywhere above": a result must not
  // be kept merely because an EARLIER turn has rows. Suppressed uniformly —
  // interrupted/error orphans go too (the `!` marker is not a carve-out).
  // System banners do not count as turn content.
  //
  // NOT folded into `willRenderEmpty` (which stays the per-message SSOT for
  // MessageView): orphanhood is a property of the row's neighbours, which a
  // single-message predicate cannot see. So the layering is two-level —
  // willRenderEmpty answers "would MessageView paint this message at all",
  // this guard answers "is there a turn for this footer to close". A caller
  // that filters on willRenderEmpty alone will keep orphan footers the
  // transcript drops.
  //
  // Lives in pushRow alongside the other visibility filters so a dropped row
  // never enters the array at all — no post-pass, no index bookkeeping to
  // renumber afterwards.
  let turnAnchors: { userUuid: string | null; assistantUuid: string | null } | undefined
  if (msg.type === 'result') {
    let hasTurnContent = false
    let userUuid: string | null = null
    let assistantUuid: string | null = null
    for (let i = out.length - 1; i >= 0; i--) {
      const row = out[i]!
      const t = row.msg.type
      if (t === 'result') break
      if (t === 'user' || t === 'assistant') {
        hasTurnContent = true
        if (row.isCompactSummary) continue
        const uuid = typeof row.msg.uuid === 'string' ? row.msg.uuid : null
        // First assistant seen walking back = the turn's LAST assistant.
        if (t === 'assistant' && assistantUuid === null) assistantUuid = uuid
        // Keep overwriting: the walk ends at the turn head, so the final
        // value is the head user message — not a mid-turn steering supplement.
        if (t === 'user') userUuid = uuid
      }
    }
    if (!hasTurnContent) return
    turnAnchors = { userUuid, assistantUuid }
  }
  // Mixed assistant message → one row per block-kind run (native's combined
  // frames; claude's split frames return null and keep the single-row path).
  // Reasoning runs fold as process, content runs are boundaries, tool runs
  // fold as tool groups. Runs share the item's items[] position — search
  // routing rebases the whole-message ordinal onto the owning run
  // (routeSplitItemOrdinal).
  const runs = msg.type === 'assistant' && !item.isCompactSummary
    ? splitMixedAssistantMessage(msg)
    : null
  if (runs) {
    // The draft's settled DOM continues on the content run — a reasoning run can
    // precede it in the same message. Only fall back to another visible
    // non-tool run when the message has no reply content.
    const replyHeir = runs.findIndex(
      (run) => isContentRun(run) && !willRenderEmpty(run, false, isResultConsumed),
    )
    const heirIndex = replyHeir >= 0
      ? replyHeir
      : runs.findIndex((run) => !isToolRun(run) && !willRenderEmpty(run, false, isResultConsumed))
    for (let ri = 0; ri < runs.length; ri++) {
      const run = runs[ri]
      // An all-whitespace run paints nothing — drop it here, keeping the run
      // enumeration (and thus the derived ids / search run indices) positional.
      if (willRenderEmpty(run, false, isResultConsumed)) continue
      let runPlainMemo: string | null | undefined
      out.push({
        id: `${item.id}:r${ri}`,
        msg: run,
        isCompactSummary: false,
        get plainText(): string | null {
          if (runPlainMemo === undefined) runPlainMemo = extractMessagePlainText(run)
          return runPlainMemo
        },
        renderableIndex: out.length,
        itemIndex,
        draftHeir: ri === heirIndex ? true : undefined,
        receivedAt: item.receivedAt,
      })
    }
    return
  }
  out.push({
    id: item.id,
    msg,
    isCompactSummary: item.isCompactSummary,
    compactBoundary: item.isCompactSummary ? compactContext?.boundaryForSummary.get(itemIndex) : undefined,
    monitorEvent: msg.type === 'user' && parseMonitorEventBatch(msg) != null ? true : undefined,
    // Delegate rather than copy: `item.plainText` is a lazy memoised getter
    // (see toTranscriptItem) and `buildTranscriptRows` runs on every transcript
    // render. Copying the value here would force the markdown extraction for
    // every visible row — exactly the cost the lazy getter exists to avoid.
    // Same treatment in `foldToolGroupRows`'s group head.
    get plainText(): string | null {
      return item.plainText
    },
    renderableIndex: out.length,
    itemIndex,
    sending: item.sending,
    optimisticSourceId: item.optimisticSourceId,
    deliveryStatus: item.deliveryStatus,
    turnAnchors: msg.type === 'result' ? turnAnchors : undefined,
    receivedAt: item.receivedAt,
  })
}

/** A row eligible for tool-group folding: a root assistant message whose
 *  only visible content is one or more tool_use blocks — or a Monitor EVENT
 *  batch row (see `monitorEvent`), which folds into the group that launched
 *  the watch so a chatty monitor doesn't flood the transcript with cards.
 *  Thinking, text, and anything else break the run (SDK emits those as
 *  separate messages).
 *
 *  AskUserQuestion is also a boundary — like thinking, it always renders
 *  as its own QuestionCard so the prompt is never buried in a fold.
 *
 *  SubmitPlan (PLAN_PROPOSAL_TOOL_NAMES) is a boundary for the same reason: a plan
 *  proposal is a decision the turn parks on, and it renders as its own full
 *  PlanCard. The plan-approval transition also separates the planning work
 *  before it from the execution work after it, so it splits the run.
 *
 *  The inline-marker tools (MARKER_TOOL_NAMES: the retired EnterPlanMode plus the
 *  worktree pair) are boundaries too: they render as thin mode-transition
 *  cues (tool-views/markers.tsx), not tool cards, and a mode transition
 *  separates the work done before it from the work done after it — so they
 *  stand alone AND split the run. */
export function isToolGroupEligible(row: TranscriptRow): boolean {
  if (row.monitorEvent) return true
  if (row.msg.type !== 'assistant') return false
  if (row.isCompactSummary) return false
  if (row.msg.parent_tool_use_id != null) return false
  const blocks = getBlocks(row.msg)
  let hasToolUse = false
  for (const b of blocks) {
    if (b == null) return false
    if (b.type === 'tool_use') {
      if (b.name === QUESTION_TOOL_NAME) return false
      if (b.name === REPORT_FINDINGS_TOOL_NAME) return false
      if (b.name != null && PLAN_PROPOSAL_TOOL_NAMES.has(b.name)) return false
      if (b.name != null && MARKER_TOOL_NAMES.has(b.name)) return false
      hasToolUse = true
      continue
    }
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) return false
    if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim().length > 0) return false
    // image / unknown / empty text / empty thinking -> not a pure tool row
    return false
  }
  return hasToolUse
}

/** taskId → the id of the group holding that Monitor's launching tool_use.
 *  Built per fold from each group's Monitor tool_use blocks joined against
 *  the launch-ack tool_result (`Monitor started (task <id>, …)`) — the same
 *  correlation the MonitorBar uses. Only groups that actually launched a
 *  Monitor contribute; the result text is read through the shared
 *  tool-result view so the ack sentence is found in both wire shapes. */
function monitorGroupOwners(
  groups: readonly (readonly TranscriptRow[])[],
  toolResults: ReadonlyMap<string, ToolResultEntry>,
): Map<string, string> {
  const owners = new Map<string, string>()
  for (const members of groups) {
    for (const m of members) {
      if (m.msg.type !== 'assistant') continue
      for (const b of getBlocks(m.msg)) {
        if (b.type !== 'tool_use' || b.name !== 'Monitor') continue
        const id = extractToolUseId(b)
        const entry = id ? toolResults.get(id) : undefined
        if (!entry) continue
        for (const run of toolResultTextRuns(entry.content)) {
          const taskId = parseMonitorTaskId(run)
          if (taskId) {
            owners.set(taskId, members[0]!.id)
            break
          }
        }
      }
    }
  }
  return owners
}

/** Fold consecutive eligible runs — including length-1 — into one group
 *  row. A lone tool still gets the collapsible chrome so settled history
 *  stays scannable; live 1→2 growth keeps the first row's id (same-key
 *  height change + mid-list removal of the second).
 *
 *  Monitor EVENT rows fold too, with attribution: a batch whose `<task-id>`
 *  matches a group's launching Monitor call joins THAT group (appended at
 *  its tail — events read chronologically under their watch); a batch with
 *  no resolvable launch (native batches are task-id-free by design, or the
 *  launch is paged out) joins the nearest ADJACENT group, preferring the
 *  preceding one. With no group anywhere in the window it stays its own
 *  card — fail-visible, never dropped.
 *
 *  The group head is the first TOOL member: monitor rows only ever append
 *  to a group's tool-seeded member list, so a leading batch can never
 *  become the head that head-only consumers render. */
export function foldToolGroupRows(
  rows: readonly TranscriptRow[],
  toolResults?: ReadonlyMap<string, ToolResultEntry>,
): TranscriptRow[] {
  // Pass 1 — the ordinary consecutive eligible runs, kept as index ranges
  // so pass 2 can re-attribute monitor rows without rebuilding row objects.
  const runs: Array<{ start: number; end: number }> = []
  let i = 0
  while (i < rows.length) {
    if (!isToolGroupEligible(rows[i]!)) {
      i += 1
      continue
    }
    let j = i + 1
    while (j < rows.length && isToolGroupEligible(rows[j]!)) j += 1
    runs.push({ start: i, end: j })
    i = j
  }

  // Pass 2 — attribute each run's members. Tool members always stay with
  // their own run; monitor rows may migrate to their launching group.
  const memberRows: TranscriptRow[][] = runs.map(({ start, end }) =>
    rows.slice(start, end).filter((r) => !r.monitorEvent),
  )
  const owners = toolResults
    ? monitorGroupOwners(memberRows, toolResults)
    : new Map<string, string>()
  // Keyed by the EMITTED head id (first tool member) — monitorGroupOwners
  // records owners under that same id, and a run whose leading rows are
  // monitor-only would otherwise key a row that never becomes a head.
  const groupIdxById = new Map<string, number>()
  memberRows.forEach((members, gi) => {
    if (members.length > 0) groupIdxById.set(members[0]!.id, gi)
  })
  const orphanAt = new Map<number, TranscriptRow[]>()
  runs.forEach(({ start, end }, gi) => {
    for (let k = start; k < end; k++) {
      const row = rows[k]!
      if (!row.monitorEvent) continue
      const taskId = parseMonitorEventBatch(row.msg)?.taskId
      const ownerGroup = taskId ? owners.get(taskId) : undefined
      const ownerIdx = ownerGroup !== undefined ? groupIdxById.get(ownerGroup) : undefined
      if (ownerIdx !== undefined) {
        memberRows[ownerIdx]!.push(row)
        continue
      }
      if (memberRows[gi]!.length > 0) {
        memberRows[gi]!.push(row)
        continue
      }
      // Monitor-only run with no task-id match: join the nearest adjacent
      // group (prefer the preceding one — the watch was usually launched
      // just above), else stay a standalone card at its original position.
      const prev = gi > 0 && memberRows[gi - 1]!.length > 0 ? gi - 1 : undefined
      const next = gi + 1 < runs.length && memberRows[gi + 1]!.length > 0 ? gi + 1 : undefined
      const target = prev ?? next
      if (target !== undefined) memberRows[target]!.push(row)
      else {
        const list = orphanAt.get(k)
        if (list) list.push(row)
        else orphanAt.set(k, [row])
      }
    }
  })

  const out: TranscriptRow[] = []
  const emitGroup = (members: readonly TranscriptRow[]) => {
    // memberRows seeds each group with its TOOL members and only ever
    // APPENDS monitor rows, so members[0] is always the first tool member.
    const first = members[0]!
    // Build the group head by hand rather than `{ ...first, toolGroup }`:
    // `plainText` is a lazy memoised getter and an object spread EVALUATES it,
    // which would pay the full markdown extraction for every tool-group head
    // on first render — exactly the Write/Edit bodies the getter exists to
    // keep lazy. The getter below delegates instead. (Same reason `pushRow`
    // installs one.) The copied fields must stay in step with TranscriptRow;
    // a new field added there and forgotten here is the trade-off for keeping
    // the group head lazy.
    out.push({
      id: first.id,
      msg: first.msg,
      isCompactSummary: first.isCompactSummary,
      renderableIndex: first.renderableIndex,
      itemIndex: first.itemIndex,
      sending: first.sending,
      optimisticSourceId: first.optimisticSourceId,
      deliveryStatus: first.deliveryStatus,
      receivedAt: first.receivedAt,
      // Keep in step with TranscriptRow (a tool-run head is never the heir,
      // but a field added there and forgotten here is the documented trade-off).
      draftHeir: first.draftHeir,
      searchTick: first.searchTick,
      get plainText(): string | null {
        return first.plainText
      },
      toolGroup: {
        members: members.map((m) => m.msg),
        memberItemIndices: members.map((m) => m.itemIndex),
        memberIds: members.map((m) => m.id),
      },
    })
  }
  // Pass 3 — emit in original order. A group sits at its run's original
  // position; orphan monitors and non-eligible rows keep theirs.
  let ri = 0
  for (let k = 0; k <= rows.length; k++) {
    const orphans = orphanAt.get(k)
    if (orphans) out.push(...orphans)
    if (ri < runs.length && runs[ri]!.start === k) {
      const members = memberRows[ri]!
      if (members.length > 0) emitGroup(members)
      ri += 1
    }
    if (k < rows.length && !isToolGroupEligible(rows[k]!)) out.push(rows[k]!)
  }
  return out
}

/** True when the item belongs to the main-thread transcript. The main view
 *  renders only these rows (`parentToolUseIdFilter == null` branch above);
 *  subagent inner-stream frames and disk-normalized tool_result frames carry
 *  a non-null `parent_tool_use_id` and are rendered inside their owning card
 *  or overlay instead. In-chat search shares this predicate so it skips the
 *  frames that have no main-view row. */
export function isRootTranscriptItem(item: TranscriptItem): boolean {
  return item.msg.parent_tool_use_id == null
}

export function buildTranscriptRows({
  items,
  parentToolUseIdFilter,
  isResultConsumed,
  leadingItems,
  trailingItems,
  taskResultVersions,
  toolResults,
  toolGrouping = 'grouped',
}: BuildTranscriptRowsInput): TranscriptRowsResult {
  const out: TranscriptRow[] = []

  // Fused recap pairing: each compact-summary item claims the NEAREST
  // preceding compact_boundary (the SDK emits them adjacent; a scan back
  // tolerates interleaved frames). The claimed boundary's row is dropped
  // and its metadata rides the summary row's card. Root transcript only —
  // overlays never carry compact frames.
  const boundaryForSummary = new Map<number, SdkMessage>()
  const summarizedBoundaries = new Set<number>()
  if (parentToolUseIdFilter == null) {
    for (let i = 0; i < items.length; i++) {
      if (!items[i]!.isCompactSummary || !isRootTranscriptItem(items[i]!)) continue
      for (let j = i - 1; j >= 0; j--) {
        if (!isRootTranscriptItem(items[j]!)) continue
        const m = items[j]!.msg
        if (m.type === 'system' && m.subtype === 'compact_boundary' && !summarizedBoundaries.has(j)) {
          boundaryForSummary.set(i, m)
          summarizedBoundaries.add(j)
          break
        }
      }
    }
  }
  const compactContext = { boundaryForSummary, summarizedBoundaries }

  if (leadingItems) {
    // Negative sentinel itemIndex: these rows have no position in `items[]`,
    // and the values must not collide with real indices or with the trailing
    // block's sentinels (search's itemIndex → row index reverse map is keyed
    // on them).
    for (let li = 0; li < leadingItems.length; li++) {
      pushRow(out, leadingItems[li], -1 - li, isResultConsumed, toolResults, taskResultVersions)
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (parentToolUseIdFilter == null) {
      if (!isRootTranscriptItem(item)) continue
    } else {
      if (item.msg.parent_tool_use_id !== parentToolUseIdFilter) continue
    }
    pushRow(out, item, i, isResultConsumed, toolResults, taskResultVersions, compactContext)
  }

  if (trailingItems) {
    for (let ti = 0; ti < trailingItems.length; ti++) {
      pushRow(out, trailingItems[ti], -1000 - ti, isResultConsumed, toolResults, taskResultVersions)
    }
  }

  // Fold tool-only assistant runs. Must run before nextItemTypeMap so the
  // map keys on the surviving (group) ids.
  const folded = toolGrouping === 'flat' ? out : foldToolGroupRows(out, toolResults)

  const nextItemTypeMap = new Map<string, string>()
  for (let i = 0; i < folded.length - 1; i++) {
    nextItemTypeMap.set(folded[i]!.id, folded[i + 1]!.msg.type)
  }

  // I1 is load-bearing now that rows are keyed by id: a duplicate would give
  // React a duplicate key AND make Virtuoso's index-based size cache resolve
  // two rows to one measurement — the exact failure mode keying by id exists to
  // prevent, but silent. `nextItemTypeMap` is also keyed by id, so a duplicate
  // corrupts the last-row detection too. Dev-only: Vite tree-shakes it out of
  // the shipped bundle (same pattern as the store's debug dump).
  if (import.meta.env.DEV && nextItemTypeMap.size < folded.length - 1) {
    const seen = new Set<string>()
    const dupes = folded.map((r) => r.id).filter((id) => !seen.add(id))
    console.error(
      '[transcript-rows] duplicate row ids break virtualization (invariant I1):',
      Array.from(new Set(dupes)),
    )
  }

  return {
    rows: folded,
    firstItemId: folded[0]?.id,
    lastItemId: folded[folded.length - 1]?.id,
    nextItemTypeMap,
  }
}

// ─── Subagent synthetic rows ────────────────────────────────────────────
//
// A subagent's inner conversation is the parent-filtered slice of the session
// transcript — but two of its most important messages are NOT in that slice,
// so the row model synthesises them:
//
//   prompt  The SDK does not echo an ASYNC/background subagent's input prompt
//           back as a child frame, so the filter leaves the subagent's reply
//           with no question for context. Skipped for synchronous subagents,
//           where the SDK does echo it (injecting anyway would show it twice).
//
//   result  A SYNCHRONOUS subagent's reply lands as the Agent tool_result on
//           the MAIN thread (parent_tool_use_id = null), so the filter hides
//           it and the overlay would show a prompt with no answer. An ASYNC
//           reply normally streams as a child assistant frame; when it does
//           not (for example a notification-only completion), the captured
//           notification result supplies the missing trailing row instead.
//
// These live here rather than in SubagentOverlay so the whole "which rows
// exist" question has one home, and so the referential-stability contract (I2)
// is enforced next to the anchor logic that depends on it. The identity
// memoisation itself is in `useSubagentSyntheticRows`.

/** Synthetic row ids. Derived from the subagent's tool_use id, so they're
 *  stable across rebuilds and unique within the overlay's list. */
export const subagentPromptRowId = (toolUseId: string) => `${toolUseId}:prompt`
export const subagentResultRowId = (toolUseId: string) => `${toolUseId}:result`

/**
 * Did the SDK already echo this subagent's prompt as a child user frame?
 *
 * Tool-result-bearing child frames are excluded: a subagent's internal
 * tool_results are child user frames whose plainText is the tool output, which
 * would otherwise trip the probe and wrongly suppress the injection — leaving
 * any async subagent that uses tools with no input bubble at all.
 */
export function sdkEchoedSubagentPrompt(
  items: readonly TranscriptItem[],
  toolUseId: string,
): boolean {
  return items.some(
    (it) =>
      it.msg.parent_tool_use_id === toolUseId &&
      it.msg.type === 'user' &&
      !userMessageHasToolResult(it.msg) &&
      typeof it.plainText === 'string' &&
      it.plainText.length > 0 &&
      !it.isCompactSummary,
  )
}

/**
 * The subagent's input prompt as a synthetic leading row.
 *
 * `parent_tool_use_id` is set to the subagent's own id so MessageView renders
 * it through the subagent-internal branch (label "subagent"), identical to the
 * sync echo. A null parent would label it "you", which misrepresents the
 * message — it's the parent agent's input to the subagent, not a human turn.
 */
export function subagentPromptItem(
  toolUseId: string,
  prompt: string,
  startedAt: number | undefined,
): TranscriptItem {
  return {
    id: subagentPromptRowId(toolUseId),
    msg: {
      type: 'user',
      uuid: subagentPromptRowId(toolUseId),
      parent_tool_use_id: toolUseId,
      receivedAt: startedAt,
      message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    } as unknown as SdkMessage,
    plainText: prompt,
    isCompactSummary: false,
    hiddenByDefault: false,
    receivedAt: startedAt,
  } as TranscriptItem
}

function missingResultText(text: string, sidechainText: string): string {
  const result = text.trim()
  const visible = sidechainText.trim()
  if (!result || !visible) return result
  if (visible === result || visible.endsWith(`\n${result}`)) return ''

  // Longest suffix-of-visible / prefix-of-result overlap, computed in linear
  // time. Only paragraph-boundary overlaps are removable; repeated slicing and
  // joining would make paragraph-heavy transcripts quadratic.
  const combined = `${result}\0${visible}`
  const prefix = new Array<number>(combined.length).fill(0)
  for (let i = 1, matched = 0; i < combined.length; i++) {
    while (matched > 0 && combined[i] !== combined[matched]) matched = prefix[matched - 1]
    if (combined[i] === combined[matched]) matched++
    prefix[i] = matched
  }
  let overlap = prefix[prefix.length - 1]
  while (overlap > 0) {
    const visibleStart = visible.length - overlap
    const startsAtParagraph = visibleStart === 0 ||
      (visible[visibleStart - 2] === '\n' && visible[visibleStart - 1] === '\n')
    if (startsAtParagraph && result[overlap] === '\n') {
      return result.slice(overlap).trim()
    }
    overlap = prefix[overlap - 1]
  }
  return result
}

interface SidechainResultProjection {
  text: string
  /** NUL-separated block keys, kept primitive for the hook's I2 dependencies. */
  nonTextKeys?: string
}

function resultBlockKey(block: unknown): string {
  return JSON.stringify(block) ?? ''
}

/**
 * Project a terminal result into the rows missing from the visible sidechain.
 * Matching text already present in the sidechain is omitted; supplemental
 * image and other blocks remain. If the source row was trimmed or is outside a
 * bounded preview, the captured result becomes the fallback row instead.
 */
export function subagentResultContent(record: Pick<ActiveSubagent, 'status' | 'resultOrigin' | 'isAsync' | 'result'> | undefined, sidechain: SidechainResultProjection = { text: '' }): {
  content: NonNullable<ActiveSubagent['result']>['content']
  text: string
} | undefined {
  if (!record || (record.status !== 'done' && record.status !== 'rejected' && record.status !== 'interrupted' && record.status !== 'dismissed')) {
    return undefined
  }
  if (record.status === 'done' && record.result?.isError) return undefined
  if (record.resultOrigin === 'async_metadata') return undefined
  if (record.isAsync === true && record.resultOrigin == null) {
    // An async main-thread tool_result without provenance is launch/detach
    // metadata, not a final assistant response.
    return undefined
  }
  const content = record.result?.content
  if (typeof content !== 'string' && !Array.isArray(content)) return undefined
  const parts: string[] = []
  let hasRenderableBlock = false
  if (typeof content === 'string') {
    parts.push(content)
    hasRenderableBlock = content.trim().length > 0
  } else {
    for (const b of content as Array<Record<string, unknown>>) {
      if (b?.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text)
        if (b.text.trim()) hasRenderableBlock = true
      } else {
        hasRenderableBlock = true
      }
    }
  }
  if (!hasRenderableBlock) return undefined
  const text = parts.join('\n\n')
  const normalizedText = typeof content === 'string'
    ? content.trim()
    : (content as Array<Record<string, unknown>>)
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => (b.text as string).trim())
        .filter(Boolean)
        .join('\n\n')
  const projectedText = missingResultText(normalizedText, sidechain.text)
  const hasCoveredText = normalizedText.length > 0 && projectedText !== normalizedText
  if (typeof content === 'string') {
    return hasCoveredText
      ? (projectedText ? { content: projectedText, text: projectedText } : undefined)
      : { content, text }
  }

  const visibleNonText = new Set(sidechain.nonTextKeys ? sidechain.nonTextKeys.split('\0') : [])
  if (!hasCoveredText) {
    const projected = content.filter((b) => b?.type === 'text' || !visibleNonText.has(resultBlockKey(b)))
    return projected.length === content.length
      ? { content, text }
      : (projected.length > 0 ? { content: projected, text } : undefined)
  }

  // Keep the uncovered suffix at its original block positions; non-text
  // blocks already visible in the sidechain drop out too.
  const coveredLength = normalizedText.length - projectedText.length
  let offset = 0
  const projectedBlocks: Array<Record<string, unknown>> = []
  for (const block of content as Array<Record<string, unknown>>) {
    if (block?.type !== 'text' || typeof block.text !== 'string') {
      if (!visibleNonText.has(resultBlockKey(block))) projectedBlocks.push(block)
      continue
    }
    const blockText = block.text.trim()
    const start = offset
    offset += blockText.length + 2
    if (!blockText || start + blockText.length <= coveredLength) continue
    if (start < coveredLength) {
      const remaining = blockText.slice(coveredLength - start).trim()
      if (remaining) projectedBlocks.push({ ...block, text: remaining })
    } else {
      projectedBlocks.push(block)
    }
  }
  return projectedBlocks.length > 0 ? { content: projectedBlocks, text: projectedText } : undefined
}

/** The subagent's reply as a synthetic trailing row. */
export function subagentResultItem(
  toolUseId: string,
  content: NonNullable<ActiveSubagent['result']>['content'],
  text: string,
  receivedAt: number | undefined,
): TranscriptItem {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  return {
    id: subagentResultRowId(toolUseId),
    msg: {
      type: 'assistant',
      uuid: subagentResultRowId(toolUseId),
      parent_tool_use_id: toolUseId,
      receivedAt,
      message: { role: 'assistant', content: blocks },
    } as unknown as SdkMessage,
    plainText: text,
    isCompactSummary: false,
    hiddenByDefault: false,
    receivedAt,
  } as TranscriptItem
}

// ─── Virtuoso front anchor ──────────────────────────────────────────────
//
// Virtuoso addresses rows in an "offset space": the row at `data[0]` has index
// `firstItemIndex`. Prepending N rows therefore requires DECREASING
// firstItemIndex by exactly N in the SAME render that grows `data` at the
// front; removing N from the front requires INCREASING it by N. Get it wrong
// and Virtuoso's index-keyed size tree is shifted relative to the data, which
// paints as blank bands / overlapping rows while scrolling.
//
// The previous implementation compared the first row by `msg` OBJECT identity
// and had only two outcomes: decrement, or hard-reset to the initial anchor.
// Two consequences:
//   - Any caller that rebuilt the first row's `msg` object per flush (which
//     SubagentOverlay did, before `useSubagentSyntheticRows` stabilised it)
//     took the reset branch on EVERY message, so the prepend compensation was
//     effectively dead in the overlay.
//   - A genuine front REMOVAL — the first row being dropped by
//     `willRenderEmpty` while the rest of the list stays put — also landed on
//     the reset branch, which is a no-op whenever the anchor is already at its
//     initial value. The size tree then stayed misaligned by one row.
//
// Keying on `row.id` fixes the first, and tracking the previous id list fixes
// the second.
//
// Not one of the cases: the overlay's synthetic prompt row being superseded by
// the SDK's echo. Both happen in the same build (the echo row is what flips
// `sdkEchoedSubagentPrompt` true), so the head is REPLACED, not removed — row
// count before the head is unchanged and `firstItemIndex` genuinely shouldn't
// move. The surviving-tail scan answers that with frontShift 0 (nothing
// shifted, no reset), which is the right answer.

/** Starting anchor. A large value so `loadOlder` prepends can decrement for a
 *  very long time without approaching zero (Virtuoso rejects negatives).
 *  Task 9: now the FALLBACK — the main transcript's anchor is the store's
 *  `oldestSeq` (server seq space) whenever a seq window exists; overlays and
 *  empty windows still start here. */
export const INITIAL_FIRST_ITEM_INDEX = 1_000_000

export interface RowAnchor {
  /** Value to hand Virtuoso's `firstItemIndex`. */
  index: number
  /** Row ids from the build this anchor was computed for, in order. */
  rowIds: readonly string[]
  /** Data-space shift of THIS build relative to the previous one: +N when N
   *  rows were inserted ahead of the previous front (the previous first row
   *  when it survives, else the first SURVIVING row — the swallowed-head
   *  case), -N when N rows were dropped off the front, 0 when no row moved
   *  (a head swap that inserts nothing ahead of the survivors included).
   *  null when the list was rebuilt (replay replace / clear swap / emptied)
   *  and the whole index space is invalid — callers holding data-space
   *  indices into the previous build (the pinned header's visible-top ref)
   *  must reset, not shift. */
  frontShift: number | null
}

export const initialRowAnchor = (): RowAnchor => ({
  index: INITIAL_FIRST_ITEM_INDEX,
  rowIds: [],
  frontShift: 0,
})

/** A re-anchor: the previous index space is invalid (replay replace, clear
 *  swap, emptied list). frontShift null tells index holders to RESET, not
 *  shift. `rowIds` empty = fully empty list; otherwise the rebuild's ids.
 *  The new index comes from the caller's external seq anchor when one is
 *  available, falling back to the 1e6 constant (empty window / overlay
 *  callers with no seq window). */
const reanchoredAnchor = (rowIds: readonly string[], externalAnchor?: number | null): RowAnchor => ({
  index: externalAnchor ?? INITIAL_FIRST_ITEM_INDEX,
  rowIds,
  frontShift: null,
})

/**
 * Fold a fresh row list into the anchor.
 *
 * Pure, and idempotent for a given row list — folding the same rows twice does
 * not double-count a shift. Must be called during render (not in an effect) so
 * `index` and `data` commit together. Allocates a fresh `rowIds` array on every
 * non-empty call; that's O(n) alongside `buildTranscriptRows`' own O(n), and
 * it's what makes the front-removal case detectable.
 *
 * `externalAnchor` (Task 9) switches the anchor's VALUE SEMANTICS from the
 * legacy 1e6 constant to the server seq space: the caller passes the store's
 * `oldestSeq` (the seq of the first message that reached the ordered log —
 * see seq-window.ts's slot-routed skip). It is consulted ONLY on the initial
 * adoption and on re-anchors (rebuild / emptied list); every other branch
 * moves `index` by ROW counts, because Virtuoso shifts its size tree by row
 * count, not seq count. The server seq space is WIDER than the row grid
 * (slot-routed api_retry frames, suppressed empty results, tool-group folds),
 * so re-deriving the anchor from a changed seq mid-window would misalign the
 * index-keyed size tree by exactly the number of seqs that didn't become
 * rows. THE INVARIANT: after any prepend, `index` decreases by exactly the
 * number of newly RENDERED rows — never by the seq delta.
 *
 * `index` only ever DECREASES on a front insert, from a starting point of
 * 1e6 or the (much smaller) seq anchor, so it cannot realistically reach
 * zero (Virtuoso rejects negatives).
 *
 * A front insert is recognized even when the old head row's id has VANISHED —
 * a loadOlder page whose trailing tool run continues the head group re-keys
 * the folded group to its new first member. The surviving old tail then maps
 * contiguously onto the new rows, and the shift is read from its displacement
 * (see the swallowed-head branch in the body). Missing this pinned the offset
 * and permanently disarmed react-virtuoso's startReached (distinct-until-
 * changed over the first item's index), killing scroll-up paging.
 */
export function advanceRowAnchor(
  prev: RowAnchor,
  rows: readonly TranscriptRow[],
  externalAnchor?: number | null,
): RowAnchor {
  if (rows.length === 0) {
    // Empty list (session switch / cleared / replay rebuild) — re-anchor.
    // A null external anchor (empty seq window) takes the 1e6 fallback.
    if (prev.rowIds.length === 0 && prev.index === INITIAL_FIRST_ITEM_INDEX) return prev
    return reanchoredAnchor([], externalAnchor)
  }

  const rowIds = rows.map((r) => r.id)

  // First build for this list — adopt the ids and the external seq anchor.
  if (prev.rowIds.length === 0) {
    // When there is no seq anchor (a brand-new session whose first message
    // just landed, or a caller with no seq window), start at 0 — NOT the
    // 1e6 prepend reserve. Virtuoso's alignToBottom `deviation` (which feeds
    // the item-list's margin-top) is computed as `firstItemIndex *
    // itemHeight`; at 1e6 that is ~77M px, which Chrome clamps to its 2^25
    // scroll max, Virtuoso unmounts the row as "off-screen", and the list
    // rebuild resets the index to 0 — a visible first-message flicker. The
    // 1e6 reserve is only useful when prepending history into an EXISTING
    // conversation (where the external anchor is available anyway).
    return { index: externalAnchor ?? 0, rowIds, frontShift: 0 }
  }

  const prevFirst = prev.rowIds[0]
  if (rowIds[0] === prevFirst) {
    // Front unchanged. This is the hot path (ordinary appends, streaming
    // flushes, mid-list removals) — no offset adjustment.
    return { index: prev.index, rowIds, frontShift: 0 }
  }

  const movedTo = rows.findIndex((r) => r.id === prevFirst)
  if (movedTo > 0) {
    // `movedTo` rows were inserted ahead of the previous first row.
    return { index: prev.index - movedTo, rowIds, frontShift: movedTo }
  }

  // The previous first row is gone. If the new first row used to sit at some
  // position k > 0, then exactly k rows were dropped off the front — the
  // mirror image of a prepend, and Virtuoso's documented "items removed from
  // the top" case.
  const removed = prev.rowIds.indexOf(rowIds[0])
  if (removed > 0) {
    return { index: prev.index + removed, rowIds, frontShift: -removed }
  }

  // Both the old head and the new head are gone-from/absent-in the other
  // list. Before concluding a rebuild, rule out the loadOlder group-extend:
  // a page whose trailing tool run continues the head group folds those
  // members into it, RE-KEYING the group row to the page's first member —
  // the old head row's id vanishes even though the prepend is an ordinary
  // front insert (or, in the degenerate shape, inserts nothing ahead). The
  // surviving tail betrays it: find the first old row that still exists; if
  // the whole old tail from there maps contiguously onto the new rows, then
  // (new position − old position) rows were inserted ahead of it. Missing
  // this case pinned firstItemIndex at its current value, and react-virtuoso's
  // startReached — distinct-until-changed over the first item's index — never
  // re-armed, so scroll-up paging stopped for the life of the panel.
  const newIdSet = new Set(rowIds)
  let survivor = 1
  while (survivor < prev.rowIds.length && !newIdSet.has(prev.rowIds[survivor]!)) survivor++
  if (survivor < prev.rowIds.length) {
    const m = rowIds.indexOf(prev.rowIds[survivor]!)
    if (m >= survivor) {
      const tailLen = prev.rowIds.length - survivor
      let contiguous = m + tailLen <= rowIds.length
      for (let i = 0; contiguous && i < tailLen; i++) {
        if (rowIds[m + i] !== prev.rowIds[survivor + i]) contiguous = false
      }
      if (contiguous) {
        const inserted = m - survivor
        // inserted === 0 (the degenerate all-folded page) keeps the offset:
        // no row moved, so no reset — the head replacement is not a rebuild.
        // Known limit of that answer: firstItemIndex is unchanged, and
        // react-virtuoso arms startReached distinct-until-changed over the
        // first item's index, so a page that folds ENTIRELY into the head
        // group (zero rows of its own) still leaves scroll-up paging
        // disarmed. No offset change can fix that — any nonzero decrement
        // would misalign the survivors — so that shape needs a mechanism
        // outside the anchor (e.g. loadOlder chaining while still at top).
        return { index: prev.index - inserted, rowIds, frontShift: inserted }
      }
    }
  }

  // Neither a front insert nor a front removal nor a swallowed-head prepend —
  // an unrelated rebuild (replay replace, fork, /clear swap). Re-anchor;
  // Virtuoso resets its size tree.
  return reanchoredAnchor(rowIds, externalAnchor)
}

/** 向上加载触发判定：可视顶与窗口顶的距离 ≤ LOAD_OLDER_THRESHOLD 行。
 *  P0：firstItemIndex 仍是 1e6 锚定；P2 切 seq 后本函数不变（减法天然成立）。 */
export const LOAD_OLDER_THRESHOLD = 5
export function shouldLoadOlder(opts: {
  rangeStart: number
  firstItemIndex: number
  hasOlder: boolean
  loadingOlder: boolean
  itemCount: number
}): boolean {
  if (!opts.hasOlder || opts.loadingOlder || opts.itemCount === 0) return false
  return opts.rangeStart - opts.firstItemIndex <= LOAD_OLDER_THRESHOLD
}
