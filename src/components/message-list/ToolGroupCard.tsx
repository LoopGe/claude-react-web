// Collapsible container for a folded run of tool-only assistant rows
// (see ./transcript-rows.ts foldToolGroupRows).
//
// Settled groups collapse to a one-line header; a running tool keeps the
// group open — unless `autoExpandRunningGroups` is off, in which case a
// RUNNING tool no longer opens the group (the header badge still reports
// it). AskUserQuestion and ExitPlanMode never enter a group at all (they
// are run boundaries in isToolGroupEligible and render as their own
// QuestionCard / PlanCard). Search force-expands when the group's own
// name/input OR a member's consumed tool_result may match (the result
// renders inside the member's card, so a result-only hit must open the
// group too; ToolResultDetails force-expands its own body on the query).
// Children are existing BlockView / ToolUseBlock cards — no tool view is
// rewritten. A Monitor EVENT batch member (user-role injection, attributed
// here by the row model) renders as its MonitorEventView card instead.
//
// Collapsed header still surfaces running / failed so a failure is never
// hidden. (A pending decision can no longer be buried either — AskUserQuestion
// and ExitPlanMode are run boundaries and render as their own always-visible
// cards.) The automatic post-turn fold also waits out a pointer resting on
// the card or a selection running through it — see isEngaged.
//
// A group of ONE tool keeps the chrome too. It does stack a second header on
// the inner ToolCard, which is a real cost — but vertical space is the
// scarcer resource here: folded, ANY single tool is one 36px line, whether it
// carries an empty Read header or a 40-line Edit diff plus its result body.
// Rendering a lone tool bare would put that payload back in the transcript.

import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useId,
} from 'react'
import { AnimatedCollapse } from '../AnimatedCollapse'
import { HoverHint } from '../HoverHint'
import { useRevealClass } from '../../hooks/useRevealClass'
import { BlockView } from './blocks'
import { MonitorEventView } from './views/frame-views'
import { useToolStatuses, useToolResults } from '../../hooks/usePlanStatus'
import { useT } from '../../i18n/useT'
import { groupMayMatchSearch, summarizeToolGroup } from './tool-grouping'
import { memberBlockOrdinals } from './search-addressing'
import { extractToolUseId, getBlocks } from '../../session-store/normalize'
import {
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconLoader,
} from '../icons/ToolIcons'
import { monitorBatchMatchCount, parseMonitorEventBatch, type MonitorEventBatch } from '../../../shared/user-frames'
import { countMatches } from '../../../shared/search/match'
import type { Block, SdkMessage } from '../../types'
import type { ActiveSubagent, WorkflowRecord } from '../../session-store/types'

/** Grace period after the whole turn ends before a live group auto-folds,
 *  so results stay readable. Mid-turn tool gaps never collapse (see
 *  `wasLive && turnActive` below). */
const SETTLE_HOLD_MS = 2200

/** How often to re-ask whether the user is still on the card once the grace
 *  period has elapsed. Short enough that letting go feels like it folds
 *  immediately, long enough to be free. */
const ENGAGED_RECHECK_MS = 300

/** How long the failed member stays tinted after the badge points at it. */
const FLASH_MS = 1400

/** AnimatedCollapse's default open animation (240ms) plus a frame. */
const REVEAL_AFTER_FOLD_MS = 260

interface ToolGroupCardProps {
  members: SdkMessage[]
  memberItemIndices: number[]
  activeMemberItemIndex?: number
  activeMatchInItem?: number
  searchQuery?: string
  /** Session turn-in-flight flag from MessageList. A group that was live
   *  stays expanded for the whole turn (tool gaps included); only after
   *  the turn ends does the settle-hold collapse fire — UNLESS `closed` is
   *  true (see below). */
  working?: boolean
  /** Lifecycle records for tools that never appear in the generic toolStatus
   *  map. Passed as props rather than read from their contexts because the
   *  subagent context value also carries `messages` and so changes on every
   *  streaming flush — consuming it here would re-render every group card in
   *  the transcript per token. These two maps are identity-stable. */
  subagentStatuses?: ReadonlyMap<string, ActiveSubagent>
  workflowStatuses?: ReadonlyMap<string, WorkflowRecord>
  /** True when a non-foldable row (assistant text / thinking / a user message
   *  / AskUserQuestion / ExitPlanMode) follows this group. The row model folds
   *  ALL consecutive tool-only rows into one group, so once a boundary row
   *  lands the group's membership is FINAL — future tool-only rows start a NEW
   *  group. Under that signal a settled group folds mid-turn instead of
   *  staying pinned open until the whole turn ends. Last row (nothing
   *  follows) is `false`, so live growth is still held open. */
  closed?: boolean
  /** Whether a group holding a RUNNING tool auto-expands (the transcript's
   *  `autoExpandRunningGroups` UI pref). True = a running member force-opens
   *  the group and the turn-latch keeps it open through the turn. False =
   *  running groups stay folded (the header badge still reports running and
   *  clicking opens them) — the latch/settle-fold machinery itself is
   *  unchanged. Defaults to true. */
  autoExpandRunningGroups?: boolean
}

// ── Fold state machine ───────────────────────────────────────────────────
//
// Three signals decide whether a group is open, and they arrive on different
// clocks: per-tool status (context), the session's turn flag (prop), and a
// timer. Keeping them in one reducer means the transitions are named and read
// in one place instead of being spread across a pile of latch effects.

interface FoldState {
  /** Latch: this group had a RUNNING tool at some point during the CURRENT
   *  turn. (Pending decisions never latch — they are run boundaries outside
   *  the group.) Survives the gaps between sequential tools (result landed,
   *  next tool_use not yet emitted); reset when a new turn starts so a
   *  previous turn's tail group can't flash back open. */
  wasLive: boolean
  /** Post-turn grace window is running (see SETTLE_HOLD_MS). */
  held: boolean
  /** The user's explicit toggle. `null` = follow the automatic policy. */
  userOpen: boolean | null
  /** Last observed `working`, so a false→true edge (= new turn) is visible
   *  to the reducer without a companion ref. */
  prevWorking: boolean
}

type FoldEvent =
  | { type: 'sync'; live: boolean; working: boolean }
  | { type: 'hold'; on: boolean }
  | { type: 'toggle'; open: boolean }

function foldReducer(state: FoldState, event: FoldEvent): FoldState {
  switch (event.type) {
    case 'sync': {
      let wasLive = state.wasLive || event.live
      // A working false→true edge starts a NEW turn: drop the latch. Applied
      // after the live latch so a turn boundary wins on a simultaneous
      // commit; if the group really is live, the next sync re-latches it.
      if (event.working && !state.prevWorking) wasLive = false
      if (wasLive === state.wasLive && event.working === state.prevWorking) return state
      return { ...state, wasLive, prevWorking: event.working }
    }
    case 'hold':
      return state.held === event.on ? state : { ...state, held: event.on }
    case 'toggle':
      return state.userOpen === event.open ? state : { ...state, userOpen: event.open }
  }
}

/** True when a non-collapsed text selection intersects `el`. */
function selectionTouches(el: HTMLElement | null): boolean {
  if (!el) return false
  const sel = window.getSelection?.()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false
  for (let i = 0; i < sel.rangeCount; i++) {
    if (el.contains(sel.getRangeAt(i).commonAncestorContainer)) return true
  }
  return false
}

/** Is the user currently *on* this card — pointer over it, or a selection
 *  running through it? Asked at the moment the fold would happen, so it needs
 *  no state, no listeners, and costs nothing for the hundreds of cards that
 *  are not about to fold. `:hover` also covers the case a pointer-enter
 *  listener would miss: a stationary cursor that the card grew underneath. */
function isEngaged(el: HTMLElement | null): boolean {
  if (!el) return false
  return el.matches(':hover') || selectionTouches(el)
}

function initFoldState({ live, working }: { live: boolean; working: boolean }): FoldState {
  // A group that mounts already live counts as having participated; mounting
  // mid-turn is not a turn boundary (prevWorking seeds from the current flag).
  return { wasLive: live, held: false, userOpen: null, prevWorking: working }
}

/** One wrapper per tool card inside the group body: the anchor the header's
 *  failed badge scrolls to (`data-member-tool-use-id`) and the thing it tints
 *  (`tool-group-member-flash`).
 *
 *  Also owns the one-shot entrance for a member that APPENDED into the group
 *  while it is open (a sequential tool call landing in a live run). `entering`
 *  comes from the parent's mount-seen member gate — never from this wrapper's
 *  own mount: a Virtuoso scroll-back remount renders the whole group with
 *  every member already present, and those must not replay the reveal (same
 *  contract as GridClipEnter's "gate in the persistent parent"). The class
 *  lifecycle (latch across streaming re-renders, animationend strip, fallback)
 *  lives in useRevealClass. Fade + rise only — the body's own height tween
 *  (AnimatedCollapse `animateResize`) carries the height change;
 *  opacity/translateY are layout-agnostic and can't fight it. */
function ToolGroupMember({
  toolUseId,
  block,
  entering,
  flash,
  searchQuery,
  diffActiveMatchIdx,
  resultActiveMatchIdx,
}: {
  toolUseId: string | undefined
  block: Block
  entering: boolean
  flash: boolean
  searchQuery?: string
  /** Diff-local active match for this card's tool_use input. Undefined unless
   *  the active ordinal routes into THIS card's diff — routing is per-card
   *  WITHIN the member (memberBlockOrdinals): the parent gates non-active
   *  members AND non-active cards of the active member to undefined. */
  diffActiveMatchIdx?: number
  /** Result-global active match for this card's consumed result. Undefined
   *  unless the active ordinal routes into THIS card's result — the same
   *  per-card-within-the-member split as diffActiveMatchIdx. */
  resultActiveMatchIdx?: number
}) {
  const { revealing, handleAnimationEnd } = useRevealClass(entering, 'item-enter')

  return (
    <div
      className={
        'tool-group-member' +
        (revealing ? ' tool-group-member-enter' : '') +
        (flash ? ' tool-group-member-flash' : '')
      }
      data-member-tool-use-id={toolUseId}
      onAnimationEnd={handleAnimationEnd}
    >
      <BlockView
        block={block}
        searchQuery={searchQuery}
        activeMatchIdx={diffActiveMatchIdx}
        toolResultActiveMatchIdx={resultActiveMatchIdx}
      />
    </div>
  )
}

/** One rendered card in the group body: a tool_use block (bi = its position
 *  within the member, indexing memberBlockOrdinals) or a whole Monitor event
 *  batch (its match space is the batch's own parts, routed whole). */
type FlatMember =
  | { kind: 'tool'; block: Block; mi: number; bi: number }
  | { kind: 'monitor'; monitor: MonitorEventBatch; mi: number }

/** Monitor-event sibling of ToolGroupMember: same entrance/anchor wrapper,
 *  but the card is MonitorEventView (the batch owns its own match space, so
 *  no per-block ordinal split). No flash anchor — the failed badge only
 *  ever points at tool members. */
function ToolGroupMonitorMember({
  batch,
  entering,
  searchQuery,
  activeMatchIdx,
}: {
  batch: MonitorEventBatch
  entering: boolean
  searchQuery?: string
  activeMatchIdx?: number
}) {
  const { revealing, handleAnimationEnd } = useRevealClass(entering, 'item-enter')
  return (
    <div
      className={'tool-group-member' + (revealing ? ' tool-group-member-enter' : '')}
      onAnimationEnd={handleAnimationEnd}
    >
      <MonitorEventView batch={batch} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
    </div>
  )
}

function ToolGroupCardInner({
  members,
  memberItemIndices,
  activeMemberItemIndex,
  activeMatchInItem,
  searchQuery,
  working,
  subagentStatuses,
  workflowStatuses,
  closed = false,
  autoExpandRunningGroups = true,
}: ToolGroupCardProps) {
  const toolStatuses = useToolStatuses()
  const toolResults = useToolResults()

  // Stable, page-unique id for the folded body, so the header button can point
  // aria-controls at it (multiple group cards can coexist in one transcript).
  const bodyId = useId()

  // One pass over the members' content: the per-member split renders the body,
  // the flattened list feeds the header summary / search probe. `getBlocks`
  // allocates a fresh array per call, so this must not run in render twice.
  // A Monitor EVENT batch member (user-role injection) has no tool_use
  // blocks; it renders as one MonitorEventView entry instead.
  const perMember = useMemo<Array<{ blocks: Block[]; monitor: MonitorEventBatch | null }>>(
    () => members.map((m) => {
      const monitor = m.type === 'user' ? parseMonitorEventBatch(m) : null
      return {
        blocks: monitor ? [] : getBlocks(m).filter((b) => b.type === 'tool_use'),
        monitor,
      }
    }),
    [members],
  )
  // One entry per rendered card, carrying the member message's index (mi);
  // a tool entry also carries the block's position within that member (bi)
  // for the search-active join (a monitor entry's ordinal space is the
  // batch's own parts, routed whole). The entrance gate and the body render
  // both work on this flat list so a message with several tool_use blocks
  // is gated per-card, not per-message; bi indexes the member's per-block
  // ordinal array (memberBlockOrdinals).
  const flatMembers = useMemo(
    () => perMember.flatMap(({ blocks, monitor }, mi): FlatMember[] =>
      monitor
        ? [{ kind: 'monitor', monitor, mi }]
        : blocks.map((b, bi) => ({ kind: 'tool', block: b, mi, bi }))),
    [perMember],
  )
  // Block projection of the TOOL entries — the header summary / search probe
  // read this. Deriving it (rather than flattening perMember a second time)
  // keeps the two views row-order-aligned by construction.
  const toolBlocks = useMemo(
    () => flatMembers.flatMap((e) => (e.kind === 'tool' ? [e.block] : [])),
    [flatMembers],
  )
  const monitorMembers = useMemo(
    () => flatMembers.flatMap((e) => (e.kind === 'monitor' ? [e.monitor] : [])),
    [flatMembers],
  )

  // Live-arrival gate for member entrances (see ToolGroupMember): seeded with
  // the card count at mount, so a group that mounts with its members already
  // present — initial replay, Virtuoso scroll-back remount, manual open of a
  // group whose members arrived while folded — arms nobody; only cards that
  // APPEND while this instance is alive play the one-shot entrance. The
  // baseline is bumped in a layout effect, NOT at render time like
  // everOpenedRef below: render-time writes survive a discarded pass, and an
  // entrance lost to a discarded render never comes back. Reading the ref
  // during render is the deliberate half-ref-lag that makes the flags below
  // true for exactly the commits that grew the list (ToolGroupMember latches
  // its flag in state, so the follow-up render settling the baseline doesn't
  // cut the animation short).
  const seenMembersRef = useRef(flatMembers.length)
  useLayoutEffect(() => {
    seenMembersRef.current = flatMembers.length
  }, [flatMembers.length])

  const summary = useMemo(
    () => summarizeToolGroup(toolBlocks, toolStatuses, subagentStatuses, workflowStatuses, monitorMembers),
    [toolBlocks, toolStatuses, subagentStatuses, workflowStatuses, monitorMembers],
  )

  const hasSearchHit = useMemo(() => {
    if (groupMayMatchSearch(toolBlocks, searchQuery, toolResults)) return true
    const q = searchQuery?.trim()
    if (!q) return false
    return monitorMembers.some((b) => monitorBatchMatchCount(b, (part) => countMatches(part, q)) > 0)
  }, [toolBlocks, searchQuery, toolResults, monitorMembers])

  // Route the active navigation ordinal into the one CARD that owns it. The
  // ordinal is member-local; memberBlockOrdinals walks that member's
  // segments-then-results match space and returns one { diffIdx, resultIdx }
  // entry per tool_use block. The render loop indexes it by the card's position
  // within the active member, so exactly one card lights the orange active mark
  // even when the member carries several parallel tool_use blocks.
  const activeMemberOrdinals = useMemo(() => {
    const q = searchQuery?.trim()
    if (!q || activeMatchInItem == null || activeMatchInItem < 0 || activeMemberItemIndex == null) return undefined
    const mi = memberItemIndices.indexOf(activeMemberItemIndex)
    const member = mi >= 0 ? members[mi] : undefined
    if (!member) return undefined
    // A monitor member's match space IS the batch's parts (the cached
    // search segments) — the whole ordinal routes to its card.
    if (perMember[mi]?.monitor) return undefined
    return memberBlockOrdinals(member, toolResults, activeMatchInItem, q)
  }, [members, memberItemIndices, activeMemberItemIndex, activeMatchInItem, searchQuery, toolResults, perMember])
  const activeMonitorMatchIdx = useMemo(() => {
    const q = searchQuery?.trim()
    if (!q || activeMatchInItem == null || activeMatchInItem < 0 || activeMemberItemIndex == null) return undefined
    const mi = memberItemIndices.indexOf(activeMemberItemIndex)
    if (mi < 0 || !perMember[mi]?.monitor) return undefined
    return activeMatchInItem
  }, [memberItemIndices, activeMemberItemIndex, activeMatchInItem, searchQuery, perMember])
  // `live` is the signal that force-opens the group AND (via the turn latch
  // in the reducer) keeps it pinned through the turn + triggers the
  // post-turn settle fold. The pref gates the running half: with the pref
  // off a running member no longer opens the group, so gating the latch
  // with the same signal is what keeps `autoOpen` from re-opening it
  // mid-turn (`wasLive && turnActive`).
  const live = autoExpandRunningGroups && summary.anyRunning
  const turnActive = working === true

  const [fold, dispatch] = useReducer(foldReducer, { live, working: turnActive }, initFoldState)

  useEffect(() => {
    dispatch({ type: 'sync', live, working: turnActive })
  }, [live, turnActive])

  const cardRef = useRef<HTMLDivElement | null>(null)

  // Post-turn grace: only when the session is no longer working AND this
  // group is no longer live AND it participated in the turn.
  useEffect(() => {
    if (live || turnActive) {
      dispatch({ type: 'hold', on: false })
      return
    }
    if (!fold.wasLive) return
    dispatch({ type: 'hold', on: true })
    let timer = 0
    const foldNow = () => {
      // Collapsing what someone is reading (or is mid-selection over) is the
      // one moment this animation actively gets in the way. Wait them out
      // instead — polling only ever runs for the single card that is both in
      // its grace window and under the cursor.
      if (isEngaged(cardRef.current)) {
        timer = window.setTimeout(foldNow, ENGAGED_RECHECK_MS)
        return
      }
      dispatch({ type: 'hold', on: false })
    }
    timer = window.setTimeout(foldNow, SETTLE_HOLD_MS)
    return () => window.clearTimeout(timer)
  }, [live, turnActive, fold.wasLive])

  // Automatic policy, used until the user expresses a preference:
  //  - participated in this turn and can still grow → no mid-turn fold
  //  - post-turn settle hold
  // A boundary-closed group is FINAL: it is neither pinned open for the rest
  // of the turn nor reopened by the hold (that flashed it open 2.2s after the
  // turn ended).
  const autoOpen = !closed && ((fold.wasLive && turnActive) || fold.held)

  // Search hits and live state are hard overrides — a folded running tool
  // would hide work the user can't see happening. Anything softer than that
  // yields to an explicit toggle, so clicking the header always does
  // something visible.
  const revealMember = activeMemberItemIndex != null && memberItemIndices.includes(activeMemberItemIndex)
  const open = hasSearchHit || live || revealMember || (fold.userOpen ?? autoOpen)

  // Body-mount latch. The header is always rendered, but members (BlockView →
  // tool diffs, lineDiff, useEditDiffInfo) mount only once the group has been
  // opened at least once. A historical folded group is therefore header-only —
  // which is the point: a folded `toolGroup:5` row used to pay for five tool
  // cards to show one 36px header line (149ms avg / 443ms max per row in the
  // whiteout probe). After the first open the latch stays true so a fold does
  // NOT tear members down (AnimatedCollapse's unmountOnExit={false}
  // state-survival contract).
  //
  // A monotonic ref rather than state-in-an-effect: the latch only ever needs
  // to be read in the SAME render that flips `open` to true, so there is
  // nothing to schedule and no cascading render to pay for. (The effect form
  // also trips react-hooks/set-state-in-effect.) The write is idempotent and
  // monotonic, so a discarded concurrent render can at worst leave the latch
  // set for a group that ends up committed closed — the body mounts one fold
  // early, which is a cost, never a correctness change.
  /* eslint-disable react-hooks/refs -- render-time ref write; documented above */
  const everOpenedRef = useRef(open)
  if (open) everOpenedRef.current = true
  const bodyMounted = everOpenedRef.current
  /* eslint-enable react-hooks/refs */

  const [flashToolUseId, setFlashToolUseId] = useState<string | null>(null)
  const revealTimersRef = useRef<number[]>([])
  useEffect(() => () => revealTimersRef.current.forEach(window.clearTimeout), [])

  // Per-card entrance flags for THIS render, computed at statement level —
  // the refs rule forbids consuming ref-derived values inside a nested
  // closure, so the .map below receives plain booleans. Gated on `open`: a
  // member that appended while the group was FOLDED (including the
  // body-mounted case — opened once, then folded) must not animate invisibly
  // inside the hidden body and then double-animate over the fold-open on
  // reopen; the fold-open is the reveal for those.
  /* eslint-disable react-hooks/refs -- render-time read IS the mechanism: the
     baseline (seenMembersRef above) deliberately lags one commit behind so
     the arrival render sees the pre-growth count. */
  const enteringFlags: boolean[] = []
  for (let i = 0; i < flatMembers.length; i++) {
    enteringFlags[i] = open && i >= seenMembersRef.current
  }
  /* eslint-enable react-hooks/refs */

  // Expand (if needed) and point at the member that failed. The flash is
  // transient on purpose: it answers "which one?" at the moment it is asked,
  // while the card's own error badge remains the standing signal.
  const revealFirstError = () => {
    const target = summary.firstErrorToolUseId
    if (!target) return
    revealTimersRef.current.forEach(window.clearTimeout)
    revealTimersRef.current = []
    if (!open) dispatch({ type: 'toggle', open: true })
    setFlashToolUseId(target)
    revealTimersRef.current.push(
      window.setTimeout(() => setFlashToolUseId(null), FLASH_MS),
      // Scrolling before the fold animation settles measures a row that is
      // still growing and lands short, so wait it out when we just opened.
      // `block: 'nearest'` is a no-op when the card is already on screen —
      // the common case for a small group, and the one where yanking the
      // transcript would be unwelcome.
      window.setTimeout(() => {
        const members = cardRef.current?.querySelectorAll('[data-member-tool-use-id]') ?? []
        for (const el of members) {
          if (el.getAttribute('data-member-tool-use-id') === target) {
            el.scrollIntoView({ block: 'nearest' })
            return
          }
        }
      }, REVEAL_AFTER_FOLD_MS),
    )
  }

  const t = useT('transcript')
  const badge = summary.anyRunning ? (
    <HoverHint label={t('msg.groupRunningHint')} side="top">
      <span className="tool-status-slot">
        <span className="tool-status tool-status-running" aria-label={t('msg.groupRunningAria')}>
          <IconLoader size={12} />
        </span>
      </span>
    </HoverHint>
  ) : summary.anyError ? (
    // Clickable: knowing the group failed is only half an answer when the body
    // holds a dozen cards. This takes the user to the one that did.
    <HoverHint label={t('msg.groupFailedHint')} side="top">
      <span className="tool-status-slot">
        <button
          type="button"
          className="tool-status tool-status-error tool-group-failed-jump"
          aria-label={t('msg.groupFailedAria')}
          onClick={revealFirstError}
        >
          <IconAlertCircle size={12} />
        </button>
      </span>
    </HoverHint>
  ) : null

  return (
    <div
      ref={cardRef}
      className="tool-group-card"
      data-state={open ? 'open' : 'closed'}
      data-crw-reveal={revealMember ? 'true' : undefined}
    >
      {/* Two targets, so a real <button> for each rather than one role=button
          row with a nested control (invalid, and it would swallow the jump). */}
      <div className="tool-group-summary-inner">
        <HoverHint label={summary.fullSummary} side="top" disabled={!summary.fullSummary}>
        <button
          type="button"
          className="tool-group-toggle"
          aria-expanded={open}
          aria-controls={bodyMounted ? bodyId : undefined}
          aria-label={`${summary.count} tool call${summary.count === 1 ? '' : 's'}${summary.fullSummary ? `: ${summary.fullSummary}` : ''}`}
          onClick={() => dispatch({ type: 'toggle', open: !open })}
          // Hover on the WHOLE title row (not just the names text) surfaces
          // the full summary — a nowrap ellipsis line whose tail the budget
          // may have dropped. AT gets the same list via aria-label above.
        >
          <span className="tool-group-chevron" aria-hidden>
            {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          </span>
          {/* The tally is the group's one count signal — but on a single call
              it only ever reads "1", which the entry beside it already
              implies. Give the width to the target instead. */}
          {summary.count > 1 && (
            <span className="tool-group-count" aria-hidden>
              {summary.count}
            </span>
          )}
          <span className="tool-group-names">
            {summary.entries.map((entry, i) => (
              <span key={`${entry.name}-${i}`}>
                {i > 0 ? ' · ' : ''}
                <span className="tool-group-entry-name">
                  {entry.target || entry.extra === 0
                    ? entry.name
                    : `${entry.name}×${entry.extra + 1}`}
                </span>
                {entry.target ? (
                  <>
                    {' '}
                    <span className="tool-group-entry-target">{entry.target}</span>
                  </>
                ) : null}
                {entry.target && entry.extra > 0 ? ` +${entry.extra}` : ''}
              </span>
            ))}
            {summary.overflow > 0 ? ` +${summary.overflow}` : ''}
          </span>
        </button>
        </HoverHint>
        {badge}
      </div>
      {/* Animated height fold. unmountOnExit=false keeps children mounted so
          nested ToolCard / PlanCard / permission state survives a fold.
          animateResize tweens intrinsic growth while open — a member card
          appending to a live group glides the body taller instead of snapping
          (the composer's attachment stack and the TaskList card opt in the
          same way). The open/close fold still takes precedence, and rapid
          successive growth cancels-and-replaces rather than stacking tweens. */}
      <AnimatedCollapse
        open={open}
        unmountOnExit={false}
        className="tool-group-collapse"
        contentClassName="tool-group-body"
        id={bodyId}
        animateResize
      >
        {bodyMounted
          ? flatMembers.map((entry, i) => {
              const { mi } = entry
              const isActive =
                activeMemberItemIndex != null && memberItemIndices[mi] === activeMemberItemIndex
              if (entry.kind === 'monitor') {
                return (
                  <ToolGroupMonitorMember
                    key={members[mi]?.uuid ?? `mon${i}`}
                    batch={entry.monitor}
                    entering={enteringFlags[i]}
                    searchQuery={searchQuery}
                    activeMatchIdx={isActive ? activeMonitorMatchIdx : undefined}
                  />
                )
              }
              const { block, bi } = entry
              const toolUseId = extractToolUseId(block)
              // Index the active member's per-block array by this card's position
              // within that member; non-active members get undefined.
              const ordinals = isActive ? activeMemberOrdinals?.[bi] : undefined
              return (
                <ToolGroupMember
                  key={toolUseId ?? `m${i}`}
                  toolUseId={toolUseId ?? undefined}
                  block={block}
                  entering={enteringFlags[i]}
                  flash={toolUseId != null && toolUseId === flashToolUseId}
                  searchQuery={searchQuery}
                  diffActiveMatchIdx={ordinals?.diffIdx}
                  resultActiveMatchIdx={ordinals?.resultIdx}
                />
              )
            })
          : null}
      </AnimatedCollapse>
    </div>
  )
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** `foldToolGroupRows` rebuilds `members` / `memberItemIndices` as fresh
 *  arrays on every row-model build, and the row model is rebuilt on every
 *  streaming flush. A default shallow compare therefore never hits, so every
 *  group card in the transcript re-rendered on every token. The lifecycle
 *  maps this card reads from context ARE identity-stable while nothing about
 *  them changes (see the session store's toolStatus identity tests), so
 *  comparing the two arrays by content is what makes the memo real. */
function propsEqual(a: ToolGroupCardProps, b: ToolGroupCardProps): boolean {
  return (
    a.working === b.working &&
    a.closed === b.closed &&
    a.autoExpandRunningGroups === b.autoExpandRunningGroups &&
    a.searchQuery === b.searchQuery &&
    a.activeMemberItemIndex === b.activeMemberItemIndex &&
    a.activeMatchInItem === b.activeMatchInItem &&
    a.subagentStatuses === b.subagentStatuses &&
    a.workflowStatuses === b.workflowStatuses &&
    sameItems(a.members, b.members) &&
    sameItems(a.memberItemIndices, b.memberItemIndices)
  )
}

export const ToolGroupCard = memo(ToolGroupCardInner, propsEqual)
