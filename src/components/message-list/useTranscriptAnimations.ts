/**
 * Transcript entrance animations.
 *
 * Three independent one-shot animations:
 *
 *   ROW ENTRANCE  `.msg-enter` on a row that genuinely just arrived live.
 *   TRANSCRIPT REVEAL  a whole-list fade for the first ready transcript of a
 *                      key — a session switch is one transition, not a batch
 *                      of arrivals. Driven by React STATE: a pending hold at
 *                      opacity 0, then a flip that (in ONE commit) puts
 *                      `.chat-messages-reveal` on the container and the
 *                      snapshot-scoped `.transcript-reveal-row` class on the
 *                      rows that were in the DOM at the flip. React is the
 *                      single writer of every class — an imperatively-added
 *                      class here was being stripped by the next className
 *                      commit before the animation ever started.
 *   KEEP-ALIVE RE-SHOW  a rAF-scanned WAAPI cascade for visible rows after a
 *                      real hidden→visible cycle of the same mounted panel.
 *
 * Row-entrance bookkeeping still happens DURING render (so the armed flag
 * commits in the same pass as the row it belongs to) and is cleaned up by
 * writing classes straight onto the DOM node (so a later re-render or a
 * scroll-driven re-mount can't replay them).
 *
 * Extracted from MessageList because the hard part isn't the CSS, it's the set
 * of cases that must NOT animate; keeping that reasoning in one file is the
 * only way it stays reviewable.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type AnimationEvent, type RefObject } from 'react'
import { shouldArmEnterAnimation } from '../../utils/enter-animation'
import { motionSuppressed } from '../../utils/reduced-motion'
import type { TranscriptRow } from './transcript-rows'

/** Entrance-animation gate tunables.
 *  MAX_ENTER_BATCH — only animate when the tail grows by at most this many ids
 *    at once; a larger jump means a bulk load (replay / page), not a live
 *    trickle.
 *  ENTER_MAX_AGE_MS — a tail id only animates if its receivedAt is within this
 *    window, so disk-restored history can't animate even if it somehow reaches
 *    the tail path.
 *  KNOWN_IDS_CAP — hard bound on the seen-id set for very long sessions. */
const MAX_ENTER_BATCH = 4
const ENTER_MAX_AGE_MS = 10_000
const KNOWN_IDS_CAP = 4000

/** Fallback window for clearing an armed flag when `animationend` never fires
 *  (the row was scrolled out and unmounted mid-animation). The CSS animation is
 *  ~240ms, so this is comfortably past it. */
const ENTER_CLEANUP_MS = 400

/** Tail window and step for the reveal stagger, applied once at the flip
 *  (DOM-order formula over the rows present, frozen into the snapshot) —
 *  module-private because nothing outside this hook reads them. */
const REVEAL_STAGGER_TAIL = 8
const REVEAL_STAGGER_STEP_MS = 24

/** The transcript row wrapper class. Single source for MessageList's
 *  itemContent (where it's applied), this hook's release poll (where its
 *  presence in the DOM is the "Virtuoso has rendered rows" gate), and
 *  chat.css's `.transcript-reveal-row` companion rule (textual — CSS can't
 *  import TS; a rename here must be mirrored there). */
export const TRANSCRIPT_ROW_CLASS = 'virtuoso-item-wrapper'

/** Row class applied — via MessageList's itemContent, from React state — to
 *  the rows present in the DOM at the reveal flip. Drives the per-row
 *  transcript-item-reveal animation (chat.css). Snapshot-scoped ON PURPOSE:
 *  rows that mount AFTER the flip are live arrivals and keep their own
 *  msg-enter semantics instead of inheriting a staggered reveal whose
 *  time-boxed window can't cover them. */
export const TRANSCRIPT_REVEAL_ROW_CLASS = 'transcript-reveal-row'

/** Fallback close for `.chat-messages-reveal`, used only when a snapshot
 *  row's animationend never arrives (it was unmounted mid-animation by a
 *  scroll). The primary close is the LAST row's animationend
 *  (handleRevealRowAnimationEnd), so a token retune that lengthens the row
 *  animation extends the real window automatically; this fallback just needs
 *  to outlive the plausible maximum (delay 7×24 + --motion-duration-moderate
 *  240ms ≈ 408ms per tokens.css — keep the comment in sync) plus margin. */
const REVEAL_WINDOW_FALLBACK_MS = (REVEAL_STAGGER_TAIL - 1) * REVEAL_STAGGER_STEP_MS + 240 + 900

export interface UseTranscriptAnimationsOptions {
  rows: readonly TranscriptRow[]
  /** False while the initial replay is still streaming in. Gates both
   *  animations so a bulk load never animates. */
  replayReady: boolean
  /** Transcript identity. A new key is a new whole-list reveal. */
  transcriptRevealKey: string | undefined
  /** False while the owning keep-alive panel is hidden. A real false→true
   *  cycle replays the visible-row cascade without re-running initial reveal. */
  panelVisible?: boolean
  /** App-owned show sequence. Undefined keeps standalone false→true semantics. */
  showEpoch?: number
  /** Draft-row aliases (the live scope's draftRowKeys). The entrance gate skips a split
   *  heir ONLY when it actually adopts a draft alias (the continuing draft DOM);
   *  a bystander tab's heir is a genuine arrival and animates. */
  draftRowKeys?: Readonly<Record<string, string>> | null
}

/** Frozen reveal state: the row ids present in the DOM at the flip (the only
 *  rows that play the entrance) and each one's stagger delay in ms. Null
 *  before the flip and after the close window. */
export interface RevealSnapshot {
  rowIds: ReadonlySet<string>
  staggerById: ReadonlyMap<string, number>
}

export interface TranscriptAnimationsApi {
  /** Attach to the `.chat-messages` element — the reveal operates on it. */
  messagesElRef: RefObject<HTMLDivElement | null>
  /** True while the transcript is armed but not yet revealed, i.e. rendered at
   *  opacity 0. Callers also use this to suppress chrome that would otherwise
   *  flash over the invisible list. */
  isTranscriptRevealPending: boolean
  /** Non-null while `.chat-messages-reveal` is on the container (declared by
   *  the caller's className from this state) and the snapshot rows are
   *  animating. Shrinks as rows report their animationend; null once every
   *  row finished (or via the fallback timer). */
  reveal: RevealSnapshot | null
  /** Is this row playing its one-shot entrance animation? */
  isRowEntering: (rowId: string) => boolean
  /** Ref callback for an entering row's wrapper (arms the fallback cleanup). */
  enterNodeRef: (node: HTMLDivElement | null) => void
  handleEnterAnimationEnd: (e: AnimationEvent<HTMLDivElement>) => void
  /** Record a snapshot row's transcript-item-reveal animationend: drops it
   *  from the snapshot (so a scroll-driven remount inside the window renders
   *  plain instead of replaying) and closes the reveal entirely when it was
   *  the last one. */
  handleRevealRowAnimationEnd: (rowId: string) => void
}

export function useTranscriptAnimations({
  rows,
  replayReady,
  transcriptRevealKey,
  panelVisible,
  showEpoch,
  draftRowKeys,
}: UseTranscriptAnimationsOptions): TranscriptAnimationsApi {
  // --- Row entrance gate --------------------------------------------------
  // Goal: play a one-shot "rise + blur-in" on rows that genuinely just
  // ARRIVED live — never on the initial replay, session switches, loadOlder
  // history prepends, the optimistic echo user-message swap, or Virtuoso
  // re-mounting an off-screen row as the user scrolls.
  //
  // The discriminator is "a small batch of previously-unseen ids appended at
  // the TAIL of a non-empty list, each stamped with a recent wall-clock
  // receivedAt". That single rule excludes every non-arrival case:
  //   - initial replay / session switch — grows from empty (prevLen 0) or adds
  //     many ids at once — skipped by the prevLen>0 + batch-size guards.
  //   - loadOlder prepend — ids appear at the FRONT, not at indices >= prevLen
  //     — not tail-appends — skipped.
  //   - optimistic echo swap — the optimistic insert never armed a pop (see
  //     the row.sending guard in the arming loop), and the replace is
  //     length-preserving, so there is no flag to transfer to the server
  //     uuid — skipped.
  //   - scroll re-mount — id already in knownIdsRef and already consumed from
  //     enterIdsRef — skipped.
  // receivedAt recency disambiguates a freshly-typed first message (animate)
  // from a replayed single-message session (history timestamp is stale).
  const knownIdsRef = useRef<Set<string>>(new Set())
  const enterIdsRef = useRef<Set<string>>(new Set())
  // ids for which the post-animation cleanup timeout has already been
  // scheduled, so we schedule exactly one per armed row (see enterNodeRef).
  const enterCleanupScheduledRef = useRef<Set<string>>(new Set())
  const prevLenRef = useRef(0)
  // Last row's id — lets the delta===0 consumption block below recognise the
  // optimistic→server-uuid echo swap (rationale lives with that block).
  const prevLastIdRef = useRef<string | null>(null)
  // Whole-transcript reveal gate. It arms only for the first ready transcript
  // for a key, so an empty session's first live message keeps using the
  // row-level msg-enter animation instead of also fading the whole scroller.
  const consumedTranscriptKeyRef = useRef<string | undefined>(undefined)
  const pendingTranscriptRevealKeyRef = useRef<string | undefined>(undefined)
  const messagesElRef = useRef<HTMLDivElement | null>(null)
  // Release phase in React STATE — the single writer of the reveal classes.
  // Flipping state (instead of adding classes from the rAF poll) means the
  // className commit that removes the pending hold ALSO applies the reveal —
  // atomically and declaratively — so later re-renders re-commit the identical
  // strings instead of stripping DOM-written classes before the animation
  // starts. The snapshot freezes WHICH rows animate (those in the DOM at the
  // flip) and their stagger (original DOM-order tail formula), so the
  // time-boxed window only ever covers rows that existed when it opened —
  // rows mounting later keep their own msg-enter semantics.
  const [reveal, setReveal] = useState<RevealSnapshot | null>(null)
  // Reset the phase when the transcript identity changes (session switch /
  // overlay retarget — the key CAN change within one MessageList instance,
  // e.g. SubagentOverlay's `subagent:${currentId}`). Render-phase adjustment
  // (setState-during-render for the SAME component), mirroring the
  // expandedBodies reset above it in MessageList.
  const [prevRevealPhaseKey, setPrevRevealPhaseKey] = useState(transcriptRevealKey)
  if (prevRevealPhaseKey !== transcriptRevealKey) {
    setPrevRevealPhaseKey(transcriptRevealKey)
    setReveal(null)
  }

  /* eslint-disable react-hooks/refs -- ref reads/writes during render commit
     the enter-set together with the row list, mirroring the row-anchor block
     in MessageList. Both are idempotent w.r.t. the current render. */
  {
    const prevLen = prevLenRef.current
    const curLen = rows.length
    // Tail-append candidates: ids at index >= prevLen that we've never seen.
    // Only considered when the list grew by a small delta (live arrivals
    // trickle in 1-2 at a time; bulk loads add many at once).
    //
    // prevLen may be 0 for the very first message in a session — that case is
    // fine because receivedAt recency (ENTER_MAX_AGE_MS) and the batch-size
    // guard (MAX_ENTER_BATCH) together prevent initial replay / session-switch
    // bulk loads from animating. A disk-restored single-message session also
    // won't animate (receivedAt is undefined).
    const delta = curLen - prevLen
    const armed = shouldArmEnterAnimation(replayReady, delta, prevLen, MAX_ENTER_BATCH)
    if (armed) {
      // eslint-disable-next-line react-hooks/purity -- Date.now() gates animation recency; a stale value at worst skips one animation, never corrupts state.
      const now = Date.now()
      let heirSkippedAt = -1
      for (let i = prevLen; i < curLen; i++) {
        const row = rows[i]
        if (knownIdsRef.current.has(row.id)) continue
        // Optimistic sends never pop: the placeholder row lives only until the
        // server echo / POST ack re-keys it to the server uuid (typically tens
        // of ms later), and that re-key REMOUNTS the row. A 240ms entrance pop
        // started here would be cut short mid-flight by the remount, snapping
        // the bubble from near-transparent to full opacity — the "sending →
        // acked" flash. The user's own send should render settled immediately.
        if (row.sending) continue
        // A split heir that ADOPTS a draft alias continues the in-place draft's
        // DOM (same React key) — not a new arrival; arming it would pop the
        // draft's continuing body. Gated on the alias actually existing: a
        // bystander tab (no draft) sees a genuine arrival and animates normally.
        if (row.draftHeir && row.msg.uuid != null && draftRowKeys?.[row.msg.uuid] != null) {
          heirSkippedAt = i
          continue
        }
        if (typeof row.receivedAt === 'number' && now - row.receivedAt < ENTER_MAX_AGE_MS) {
          enterIdsRef.current.add(row.id)
        }
      }
      // Tool-first split settle ([draft] → [tool run, heir], delta +1): the
      // heir lands at the only scanned index and is skipped above, while the
      // genuine newcomer — the tool run — sits at prevLen-1, below the window.
      // Arm it explicitly so the new tool card still pops.
      if (heirSkippedAt === prevLen && prevLen > 0) {
        const row = rows[prevLen - 1]
        if (
          !knownIdsRef.current.has(row.id) &&
          !row.sending &&
          typeof row.receivedAt === 'number' &&
          now - row.receivedAt < ENTER_MAX_AGE_MS
        ) {
          enterIdsRef.current.add(row.id)
        }
      }
    }
    // Tail-swap bookkeeping. When the server echo (or the POST ack) re-keys
    // the optimistic placeholder to the server uuid, the tail row's React key
    // changes and Virtuoso REMOUNTS it. The arming guard above (`row.sending`)
    // means the optimistic insert never armed a pop, so the remount lands
    // settled on its own — there is no flag to transfer. What remains here:
    //
    // Scoped to delta === 0 (the swap is length-preserving: one item appended
    // to mirror.items, the placeholder dropped from intent). A genuine tail
    // append (delta > 0) changes the tail id too, but the PREVIOUS tail row is
    // still mounted and possibly mid-animation — consuming its flag there
    // would strip `.msg-enter` mid-flight and truncate the running pop.
    // delta === 0 alone isn't a perfect discriminator: a net-zero
    // remove+append batch (eviction + optimistic send coalesced into one
    // commit) also lands here with the old tail STILL MOUNTED at an earlier
    // index. The precise signature of the swap is that the previous tail id
    // has LEFT the list entirely — gated on a presence scan. The scan runs
    // only when the tail id actually changed at delta 0 (the swap itself, or
    // a same-length replay reshape), so its O(n) cost is negligible.
    //
    // Two independent effects, both keyed on that swap shape:
    //   1. Record the swapped-in uuid as seen — unconditionally, not gated on
    //      any pop flag: a slow ack lands after the optimistic placeholder has
    //      already been replaced, and the uuid must still be marked seen so a
    //      later evict + re-append inside the recency window (e.g. a retraction
    //      followed by a narrow reconnect replay) can't re-arm a pop the user
    //      already saw. This is the load-bearing half for the optimistic→server
    //      swap.
    //   2. Consume the previous tail's entering flag — a no-op for the
    //      optimistic swap (it never armed) but still real for the general
    //      delta-0 tail swap where the departed tail was a genuine armed
    //      arrival.
    // A swap that landed MID-LIST (second send queued before the first echo)
    // matches neither shape here — its swapped-in id is recorded by the next
    // delta!==0 render and its dead flag lives out ENTER_CLEANUP_MS. The
    // residual hole (that message evicted + re-appended before any
    // length-changing render, all inside the 10s recency window) re-plays one
    // pop at worst and needs a store-level re-key signal to close exactly —
    // accepted.
    const curLastId = curLen > 0 ? rows[curLen - 1].id : null
    const prevLastId = prevLastIdRef.current
    if (
      delta === 0 &&
      // When prevLastId is set the list was non-empty last render, so
      // delta===0 keeps it non-empty and curLastId is non-null too — the
      // explicit check just makes that invariant visible (and satisfies TS).
      curLastId != null &&
      prevLastId != null &&
      curLastId !== prevLastId &&
      !rows.some((r) => r.id === prevLastId)
    ) {
      knownIdsRef.current.add(curLastId)
      enterIdsRef.current.delete(prevLastId)
    }
    prevLastIdRef.current = curLastId
    // Record every current id so a later in-place swap / re-mount of the same
    // message is recognised as already-seen and never re-animates.
    //
    // Gated on `delta !== 0` (the list actually grew or shrank) so the O(n)
    // loop doesn't run on every streaming-token render — during streaming the
    // row list keeps the same length (LIVE_TURN_FLUSH only mutates liveTurn,
    // not items), so the set is already fully populated and every add here
    // would be a no-op. For a 1000-message transcript at ~12fps streaming
    // that's ~12k wasted Set.add calls/sec otherwise.
    //
    // A length-preserving tail swap (delta === 0) skips this — the swap block
    // above records its own swapped-in uuid; mid-list swap-ins and their
    // residual hole are documented there too.
    if (delta !== 0) {
      for (const row of rows) knownIdsRef.current.add(row.id)
      // Bound the set so a multi-thousand-message session doesn't leak ids.
      if (knownIdsRef.current.size > KNOWN_IDS_CAP) {
        const live = new Set(rows.map((r) => r.id))
        for (const id of enterIdsRef.current) live.add(id)
        knownIdsRef.current = live
      }
    }
    prevLenRef.current = curLen
  }

  // Whole-transcript reveal arming. Deliberately in render (not an effect) so
  // the pending flag — which renders the list at opacity 0 — commits in the
  // same pass as the ready transcript, and the first visible frame is hidden
  // until Virtuoso exposes its measured list.
  if (transcriptRevealKey == null) {
    pendingTranscriptRevealKeyRef.current = undefined
  } else if (
    pendingTranscriptRevealKeyRef.current === transcriptRevealKey &&
    rows.length === 0
  ) {
    // Armed but the transcript emptied before the release landed (EVICT_MESSAGES,
    // mid-replay /clear) — drop the hold so the empty state isn't stuck at
    // opacity 0 with the poll waiting on rows that will never come.
    pendingTranscriptRevealKeyRef.current = undefined
  } else if (replayReady && consumedTranscriptKeyRef.current !== transcriptRevealKey) {
    consumedTranscriptKeyRef.current = transcriptRevealKey
    pendingTranscriptRevealKeyRef.current = rows.length > 0 ? transcriptRevealKey : undefined
  }
  const isTranscriptRevealPending =
    transcriptRevealKey != null && pendingTranscriptRevealKeyRef.current === transcriptRevealKey
  // Ids of the CURRENT rows, refreshed every render of the pending window
  // (after the arming block above, so the render that arms is covered too).
  // The release poll cross-checks the wrappers it found in the DOM against
  // this set: on a reused MessageList whose transcriptRevealKey changes
  // (SubagentOverlay / WorkflowOverlay retargets), Virtuoso swaps its rows on
  // its own rAF-scheduled cycle, so the poll's tick can land while the DOM
  // still holds the OUTGOING transcript's rows — snapshotting those would
  // consume the one-shot against ids that are about to unmount, leaving the
  // new transcript's rows with no reveal. Requiring EVERY found wrapper to
  // belong to the current rows closes that stale-DOM variant the same way the
  // rowsRendered gate closed the empty-DOM one.
  const pendingRowIdsRef = useRef<Set<string>>(new Set())
  // Ids of the CURRENT rows that are optimistic placeholders — excluded from
  // the reveal snapshot so the user's own send renders settled instead of
  // fading in with the whole transcript (its echo re-key would cut that fade
  // short exactly like the msg-enter pop did). Same refresh contract as
  // pendingRowIdsRef below.
  const pendingSendingIdsRef = useRef<Set<string>>(new Set())
  if (isTranscriptRevealPending) {
    pendingRowIdsRef.current = new Set(rows.map((r) => r.id))
    pendingSendingIdsRef.current = new Set(
      rows.filter((r) => r.sending).map((r) => r.id),
    )
  }
  /* eslint-enable react-hooks/refs */

  const isRowEntering = useCallback((rowId: string) => enterIdsRef.current.has(rowId), [])

  // Consume an entrance flag when the animation ends and strip the class off
  // the DOM node directly, so the next render and any later scroll-driven
  // re-mount of the same row can't replay it.
  const handleEnterAnimationEnd = useCallback((e: AnimationEvent<HTMLDivElement>) => {
    const id = e.currentTarget.dataset.enterId
    if (id) {
      enterIdsRef.current.delete(id)
      enterCleanupScheduledRef.current.delete(id)
    }
    e.currentTarget.classList.remove('msg-enter')
  }, [])

  // Ref callback attached to the entering row's wrapper on mount. Schedules a
  // single fallback timeout that clears the armed flag after the animation
  // duration (+ buffer). Safety net for the case a "delete on first render"
  // approach was trying to plug: if Virtuoso unmounts the row before
  // `animationend` fires (the user scrolled it out mid-animation), the event
  // never arrives and the flag would linger in `enterIdsRef` — so a later
  // scroll-back remount would replay the entrance. The timeout clears the flag
  // so that remount renders without the class. (The common path — row stays
  // mounted — clears via animationend, well under the timeout.)
  const enterNodeRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const id = node.dataset.enterId
    if (!id) return
    if (enterCleanupScheduledRef.current.has(id)) return
    enterCleanupScheduledRef.current.add(id)
    setTimeout(() => {
      enterIdsRef.current.delete(id)
      enterCleanupScheduledRef.current.delete(id)
    }, ENTER_CLEANUP_MS)
  }, [])

  // Release the reveal once Virtuoso has actually exposed its measured list —
  // and has actually RENDERED rows into it.
  //
  // Two gates, because each alone mis-fires:
  //
  //  1. visibility — Virtuoso renders its item-list at `visibility: hidden`
  //     until it has scrolled to `initialTopMostItemIndex`, so revealing
  //     before then would fade in an empty box. Poll across frames for that
  //     visibility flip.
  //  2. rendered rows — the item-list ELEMENT mounts visible (the hidden-flip
  //     is applied asynchronously after mount), so on a warm transcript the
  //     first poll tick can pass gate 1 while Virtuoso's listState is still
  //     empty. Releasing there consumed the one-shot reveal into an empty
  //     container and left every subsequently-mounted row with NO entrance
  //     animation — the intermittent group-switch / reload skip. Requiring a
  //     rendered row wrapper closes it.
  //
  // The flip itself is React state, not a DOM class write: see `reveal`.
  // The stagger snapshot is taken from DOM order at the flip — the exact
  // formula the original imperative implementation used — and frozen there,
  // so a message arriving during the window can't shift an already-running
  // row's animation-delay.
  useLayoutEffect(() => {
    if (transcriptRevealKey == null || pendingTranscriptRevealKeyRef.current !== transcriptRevealKey) return

    let cancelled = false
    let raf1 = 0
    let raf2 = 0
    const waitForRenderedRows = () => {
      if (cancelled) return
      const el = messagesElRef.current
      const list = el?.querySelector('[data-testid="virtuoso-item-list"]')
      const exposed = list != null && getComputedStyle(list).visibility !== 'hidden'
      const wrappers = el?.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_ROW_CLASS}`)
      // EVERY wrapper must belong to the CURRENT rows — a reused MessageList
      // retargeting its key can briefly show the outgoing transcript's rows
      // (see pendingRowIdsRef above).
      const rowsRendered =
        (wrappers?.length ?? 0) > 0 &&
        Array.from(wrappers!).every((w) => {
          const id = w.dataset.messageId
          return id != null && pendingRowIdsRef.current.has(id)
        })
      if (!exposed || !rowsRendered) {
        raf2 = requestAnimationFrame(waitForRenderedRows)
        return
      }
      if (!el || pendingTranscriptRevealKeyRef.current !== transcriptRevealKey) return
      pendingTranscriptRevealKeyRef.current = undefined
      const snapshotRows = Array.from(wrappers!)
      const staggerFloor = Math.max(0, snapshotRows.length - REVEAL_STAGGER_TAIL)
      const rowIds = new Set<string>()
      const staggerById = new Map<string, number>()
      snapshotRows.forEach((row, index) => {
        const id = row.dataset.messageId
        if (!id) return
        // Optimistic sends render settled — never part of the reveal fade.
        if (pendingSendingIdsRef.current.has(id)) return
        rowIds.add(id)
        staggerById.set(id, Math.max(0, index - staggerFloor) * REVEAL_STAGGER_STEP_MS)
      })
      setReveal({ rowIds, staggerById })
    }
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(waitForRenderedRows)
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [transcriptRevealKey, replayReady, rows.length])

  // A snapshot row finished its entrance: drop it from the snapshot so a
  // scroll-driven remount inside the window renders plain instead of
  // replaying, and close the reveal entirely when it was the last one — the
  // primary window close, which tracks the ACTUAL animation end (the fallback
  // timer below only covers rows whose animationend never fires because a
  // scroll unmounted them mid-flight).
  const handleRevealRowAnimationEnd = useCallback((rowId: string) => {
    setReveal((prev) => {
      if (!prev || !prev.rowIds.has(rowId)) return prev
      const rowIds = new Set(prev.rowIds)
      rowIds.delete(rowId)
      if (rowIds.size === 0) return null
      const staggerById = new Map(prev.staggerById)
      staggerById.delete(rowId)
      return { rowIds, staggerById }
    })
  }, [setReveal])

  // Fallback close for the reveal window: fires only if some snapshot row's
  // animationend never arrives (it was unmounted mid-animation by a scroll).
  useEffect(() => {
    if (!reveal) return
    const timer = window.setTimeout(() => setReveal(null), REVEAL_WINDOW_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [reveal])

  // Row-entrance cascade on keep-alive re-show — ALL re-showing panels. The
  // sweep animates every visible row wrapper once per hide/show cycle (dedup
  // by MESSAGE id — Virtuoso's settle re-renders replace wrapper ELEMENTS, so
  // an element flag would re-animate the same message on every replacement),
  // with a top-down spatial stagger; rows carrying their own `msg-enter`
  // entrance (genuinely-new live arrivals) are skipped; reduced motion skips
  // everything. This is the third entrance mode owned by this hook, beside
  // initial reveal and live row arrival.
  const rowReplayRef = useRef<{
    raf: number | null
    animatedIds: Set<string>
    suppressedOptimisticIds: Set<string>
    lastKey: string | undefined
    lastEpoch: number | undefined
    /** Timestamp of the last hide; null = no hide since mount/swap. */
    lastHiddenAt: number | null
    animations: Set<Animation>
  }>({
    raf: null,
    animatedIds: new Set(),
    suppressedOptimisticIds: new Set(),
    lastKey: undefined,
    lastEpoch: showEpoch,
    lastHiddenAt: null,
    animations: new Set(),
  })
  const currentTransitionRef = useRef({ key: transcriptRevealKey, epoch: showEpoch })
  const revealOpen = reveal !== null
  useLayoutEffect(() => {
    // Commit the token before the browser can run rAF, but never during an
    // aborted render: an abandoned epoch must not cancel the active sweep.
    currentTransitionRef.current = { key: transcriptRevealKey, epoch: showEpoch }
  }, [transcriptRevealKey, showEpoch])
  useEffect(() => {
    const el = messagesElRef.current
    if (!el) return
    const state = rowReplayRef.current
    const effectEpoch = showEpoch
    const effectKey = transcriptRevealKey
    let cancelled = false
    const cancelWork = () => {
      cancelled = true
      if (state.raf != null) cancelAnimationFrame(state.raf)
      state.raf = null
      for (const animation of state.animations) {
        // WAAPI rejects BOTH promises on cancellation. Drain them before
        // cancel() so rapid re-hide/key cleanup cannot surface AbortError as
        // an unhandled rejection (the Vitest global shim is not a production fix).
        animation.finished.catch(() => {})
        animation.ready.catch(() => {})
        animation.cancel()
      }
      state.animations.clear()
    }
    const epochChanged = showEpoch !== undefined && state.lastEpoch !== showEpoch
    state.lastEpoch = showEpoch
    if (epochChanged && panelVisible !== false) {
      // A rapid transition can skip the hidden commit. The new epoch must also
      // reset both dedup layers, not just cancel the old epoch's animations.
      state.animatedIds.clear()
      state.suppressedOptimisticIds.clear()
      el.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_ROW_CLASS}`).forEach((w) => {
        delete w.dataset.crwReplay
      })
      // App already proved the keep-alive hide→show, so the local timestamp is
      // only a cascade-start marker, not a second visibility classifier.
      state.lastHiddenAt = performance.now()
    }
    // Transcript identity change: the keyed div below remounts and its rows
    // play the whole-transcript reveal — never cascade on top of it.
    const keyChanged = state.lastKey !== transcriptRevealKey
    state.lastKey = transcriptRevealKey
    if (keyChanged) {
      state.animatedIds.clear()
      state.suppressedOptimisticIds.clear()
      cancelWork()
      // A panel that is ALREADY hidden still has a future show to animate.
      // Clearing this marker was what let its reveal expire with no re-show.
      state.lastHiddenAt = panelVisible === false ? performance.now() : null
      if (panelVisible !== false) return
    }
    if (panelVisible === false) {
      state.lastHiddenAt = performance.now()
      state.animatedIds.clear()
      state.suppressedOptimisticIds.clear()
      cancelWork()
      // Best-effort element-flag clear: wrappers Virtuoso REUSES across the
      // hide must not keep a flag that would block the next sweep (the two
      // dedup layers have to agree at the layer boundary).
      el.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_ROW_CLASS}`).forEach((w) => {
        delete w.dataset.crwReplay
      })
      return
    }
    // Visible (or a caller that never passes the prop — treated as visible).
    // Sweep only after an actual hide; the first visibility and transcript
    // swaps own their entrances. (StrictMode's double mount run also lands
    // here with lastHiddenAt === null and correctly does nothing.)
    if (state.lastHiddenAt != null) {
      // The initial reveal owns the rows until it closes. Keep the hide marker
      // so this effect can start the re-show cascade on the reveal's state
      // transition instead of overlapping two opacity/transform writers.
      if (revealOpen || isTranscriptRevealPending) return
      state.lastHiddenAt = null
      if (motionSuppressed()) return
      if (state.raf != null) cancelAnimationFrame(state.raf)
      const styles = getComputedStyle(document.documentElement)
      const duration = parseFloat(styles.getPropertyValue('--motion-duration-moderate')) || 240
      const easing = styles.getPropertyValue('--motion-ease-standard').trim() || 'cubic-bezier(0.22, 1, 0.36, 1)'
      const deadline = performance.now() + 500
      const noteOptimistic = (w: HTMLElement) => {
        const mid = w.getAttribute('data-message-id') ?? ''
        if (!mid.startsWith('optimistic:') || state.suppressedOptimisticIds.has(mid)) return
        state.suppressedOptimisticIds.add(mid)
      }
      // Record before the first rAF too: an ack can replace the optimistic row
      // before the sweep's first callback observes it.
      el.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_ROW_CLASS}`).forEach(noteOptimistic)
      const tick = () => {
        if (cancelled || currentTransitionRef.current.epoch !== effectEpoch || currentTransitionRef.current.key !== effectKey) return
        if (performance.now() > deadline) return
        // Batch reads before writes: interleaving gBCR reads with dataset
        // writes forces a style recalc per wrapper per tick (layout thrash
        // on exactly the frame that should feel instant).
        const vr = el.getBoundingClientRect()
        const pending: { w: HTMLElement; delay: number }[] = []
        const wrappers = el.querySelectorAll<HTMLElement>(`.${TRANSCRIPT_ROW_CLASS}`)
        wrappers.forEach((w) => {
          // Two dedup layers, because wrappers fall into two failure modes:
          //  - Rows WITH a message id: Virtuoso's settle re-renders replace
          //    wrapper ELEMENTS (an element flag dies with it), so the same
          //    message must be deduped by id (survives element churn).
          //  - Rows WITHOUT one (task cards, system rows): only the element
          //    flag can dedup them — without it they would be re-animated on
          //    every sweep tick, each restart snapping opacity back to 0
          //    ("消息卡片抖动").
          if (w.dataset.crwReplay === '1') return
          const mid = w.getAttribute('data-message-id') ?? ''
          if (mid && state.animatedIds.has(mid)) return
          // Optimistic sends: skip the transient row (its server-echo
          // replacement renders settled by design); the echo lands after the
          // sweep's dedup would double-animate the swap.
          if (mid.startsWith('optimistic:')) {
            noteOptimistic(w)
            return
          }
          const r = w.getBoundingClientRect()
          if (r.bottom <= vr.top || r.top >= vr.bottom) return
          // An ack re-keys an optimistic row without msg-enter. Suppress that
          // one replacement too; visibility is checked first so an offscreen
          // overscan row cannot consume the acknowledgement's suppression.
          const optimisticSource = w.dataset.crwOptimisticSource
          if (mid && optimisticSource && state.suppressedOptimisticIds.has(optimisticSource) && !w.classList.contains('msg-enter')) {
            w.dataset.crwReplay = '1'
            state.animatedIds.add(mid)
            return
          }
          const delay = Math.min(Math.max(0, Math.round((r.top - vr.top) / 40)) * 20, 300)
          pending.push({ w, delay })
          w.dataset.crwReplay = '1'
          if (mid) state.animatedIds.add(mid)
        })
        // The scan intentionally covers the full settle window: Virtuoso can
        // replace or reveal wrappers several frames after the show.
        for (const { w, delay } of pending) {
          // A row carrying its own msg-enter entrance (genuinely-new live
          // arrival during the window) must not be double-animated.
          if (w.classList.contains('msg-enter')) continue
          const animation = w.animate(
            [
              { opacity: 0, transform: 'translateY(-14px)' },
              { opacity: 1, transform: 'translateY(0px)' },
            ],
            { duration, delay, easing, fill: 'backwards' },
          )
          state.animations.add(animation)
          const forget = () => { state.animations.delete(animation) }
          animation.addEventListener('finish', forget, { once: true })
          animation.addEventListener('cancel', forget, { once: true })
        }
        state.raf = requestAnimationFrame(tick)
      }
      state.raf = requestAnimationFrame(tick)
    }
    return cancelWork
  }, [panelVisible, transcriptRevealKey, revealOpen, isTranscriptRevealPending, showEpoch])

  return {
    messagesElRef,
    isTranscriptRevealPending,
    reveal,
    isRowEntering,
    enterNodeRef,
    handleEnterAnimationEnd,
    handleRevealRowAnimationEnd,
  }
}
