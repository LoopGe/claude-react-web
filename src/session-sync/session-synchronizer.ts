// SessionSynchronizer — the framework-free WS/REST synchronization owner.
//
// This module owns the per-session WS listener, force subscribe/release,
// REST tail page, generation/clear-epoch page validation, and loadOlder
// paging. It is deliberately React-free: a Task-4 React adapter
// (useSessionSynchronizer) will drive start/stop from a `running` effect and
// expose paging via useSyncExternalStore.
//
// The full WS frame-routing switch (message, attached, permission-*,
// session-cleared, …), the REST gap-fill worker, and the terminated
// replayReady-gated sweep all live here. Every async closure captures its
// SyncRunState so a stop/start cycle cannot let a late result from the old
// run dispatch a page or clobber the new run's state.

import type { SessionStore } from '../session-store/store'
import type { TFunction } from '../i18n/useT'
import type { WsServerFrame } from '../ws-types'
import type { TranscriptPageResponse } from '../../shared/transcript-page'
import type {
  DialogResolved,
  ElicitationRequestUi,
  ElicitationResolved,
  PermissionRequest,
  PermissionResolved,
  SdkMessage,
  UserDialogRequestUi,
} from '../types'
import type { ContextUsage } from '../types/context-usage'
import type { SessionStats } from '../../shared/session-stats'
import { extractMessagePlainText } from '../../shared/search/extract'
import type { TaskRecordUi } from '../../shared/tasks'

// ── Public interfaces (verbatim from the task brief) ──────────────

export interface SessionSyncHub {
  addSessionListener(sessionId: string, listener: (frame: WsServerFrame) => void): () => void
  subscribe(sessionId: string, opts?: { force?: boolean }): () => void
}

import type { SessionOutlineSnapshot } from '../../shared/session-outline'

export type SessionSyncGet = <T>(path: string) => Promise<T>
export type SessionSyncPost = <T>(path: string, body?: unknown) => Promise<T>

/** Transcript recovery state (spec §10), derived from the page response.
 *  `degraded` — reconcile failed, read-only snapshot, Retry rebuild offered;
 *  `blocked` — an incapable legacy tab blocks the rebuild, passive notice
 *  (capable tabs keep working on the old generation, no Retry). View-local
 *  (synchronizer paging snapshot), independent of the transient intent.error. */
/** Page size of a jump — the same 200 the tail page, loadOlder and the gap
 *  fill use. Not a product knob (DSH fixes its page budgets in the Host too). */
const JUMP_PAGE_LIMIT = 200
/** Defensive bound on a jump (500 × 200 = 100k messages). The real stop
 *  conditions are `target reached` (loaded) and `history exhausted`; this
 *  only guarantees the loop terminates if some future bug defeats both. */
const MAX_JUMP_PAGES = 500

export interface TranscriptRecovery {
  kind: 'degraded' | 'blocked'
  message?: string
}

/** Progress of an in-flight `loadThroughSeq` (pinned-dropdown jump). Null
 *  when nothing is jumping. `loaded` counts messages pulled in so far. */
export interface TranscriptJumpProgress {
  uuid: string
  targetSeq: number
  /** Seq of the window front when the jump started. */
  fromSeq: number
  /** Messages pulled in so far (fromSeq - current oldestSeq). */
  loaded: number
}

export interface TranscriptPagingSnapshot {
  loadingOlder: boolean
  olderError: string | null
  recovery: TranscriptRecovery | null
  jump: TranscriptJumpProgress | null
}

/** Outcome of a jump. `loaded` is the only success; every other value leaves
 *  the window where it was and hands the user the preview path instead. */
export type TranscriptJumpResult =
  /** Target seq is inside the rendered window — scroll to it. */
  | 'loaded'
  /** History exhausted (or a zero-progress page) before reaching the target:
   *  the seq was tombstoned / trimmed server-side. */
  | 'not-found'
  /** Defensive page cap hit (≈100k messages). Not a product limit. */
  | 'exhausted-guard'
  /** The window's generation moved (clear/rebase) or the run was stopped. */
  | 'generation-changed'

function recoveryFromPage(page: { degraded?: boolean; rebuildBlocked?: 'client-upgrade-required' }): TranscriptRecovery | null {
  if (page.degraded) return { kind: 'degraded' }
  if (page.rebuildBlocked) return { kind: 'blocked' }
  return null
}

function sameJump(a: TranscriptJumpProgress | null, b: TranscriptJumpProgress | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.uuid === b.uuid && a.targetSeq === b.targetSeq && a.fromSeq === b.fromSeq && a.loaded === b.loaded
}

function sameRecovery(a: TranscriptRecovery | null, b: TranscriptRecovery | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.kind === b.kind && a.message === b.message
}

/** The handler callbacks the host (useSessionSynchronizer) supplies —
 *  kept here so this module has no React import. */
export interface SessionSyncHandlers {
  onRequest: (req: PermissionRequest) => void
  onResolved: (res: PermissionResolved) => void
  onCleared?: () => void
  onElicitationRequest?: (req: ElicitationRequestUi) => void
  onElicitationResolved?: (res: ElicitationResolved) => void
  onDialogRequest?: (req: UserDialogRequestUi) => void
  onDialogResolved?: (res: DialogResolved) => void
  onEditPrompt?: (text: string) => void
}

// ── Run state ─────────────────────────────────────────────────────

/** Per-run mutable state. A new instance is created on every `start()`; the
 *  validated fetch and loadOlder capture this reference and bail (return
 *  null / 0) once `cancelled` is set or `this.run` no longer points here —
 *  so a stop/start cycle cannot let a late result from the old run dispatch
 *  a page or clobber the new run's paging snapshot. */
interface SyncRunState {
  /** True once `stop()` invalidated this run — every late result bails. */
  cancelled: boolean
  /** Armed by session-cleared and attached-generation-bump: a page at a
   *  LOWER generation is stale (pre-clear content that must not resurrect).
   *  Null until armed. */
  minGeneration: number | null
  /** Monotonic counter bumped by the session-cleared handler; invalidates
   *  in-flight page requests that were REQUESTED before the clear (the only
   *  signal that works before any generation has been adopted). */
  clearEpoch: number
  /** Highest missing seq the current gap-fill must reach (from an attached
   *  frame's headSeq - 1); null when no attached-driven gap is open. */
  gapTarget: number | null
  /** Serial gap-fill worker latch (at most one fillGap loop per run). */
  fillGapRunning: boolean
  fillGapRerun: boolean
  /** Older-history in-flight guard (at most one loadOlder per run). */
  olderInFlight: boolean
  /** A jump owns the head-paging lane: loadOlder yields while it runs. */
  jumpInFlight: boolean
  /** Supersedes in-flight jumps. Every jump captures the value it started
   *  with and bails once it changes (the UI's second click wins). */
  jumpToken: number
}

function createRun(): SyncRunState {
  return {
    cancelled: false,
    minGeneration: null,
    clearEpoch: 0,
    gapTarget: null,
    fillGapRunning: false,
    fillGapRerun: false,
    olderInFlight: false,
    jumpInFlight: false,
    jumpToken: 0,
  }
}

// ── Implementation ────────────────────────────────────────────────

export class SessionSynchronizer {
  private readonly sessionId: string
  private readonly store: SessionStore
  private readonly hub: SessionSyncHub
  private readonly get: SessionSyncGet

  private handlers: SessionSyncHandlers
  private terminated = false

  /** The current run. Null when stopped; replaced on every start(). */
  private run: SyncRunState | null = null

  /** Teardown for the current run's WS listener + subscribe release. */
  private teardown: (() => void) | null = null

  /** Unsubscribe for the terminated-replayReady store gate. */
  private storeUnsub: (() => void) | null = null

  // Paging snapshot (owned here, NOT in the store reducer).
  private paging: TranscriptPagingSnapshot = { loadingOlder: false, olderError: null, recovery: null, jump: null }
  private readonly post: SessionSyncPost
  private readonly t: TFunction<'runtime'>
  /** Monotonic local floor of the last full reset (clear/compact/recovery) the
   *  client has applied (spec §8.3). A rebase whose lastFullResetGeneration is
   *  above this floor missed a clear → full reset (wipe pre-clear intent).
   *  Never lowered; max'd with every clearedGeneration / rebase floor. */
  private lastFullResetGeneration = -1
  /** Last adopted durable tombstoneEpoch (spec §8.3). An attached frame at the
   *  SAME generation with a higher epoch means an eviction was missed while
   *  disconnected → TRANSCRIPT_RESYNC (full-projection reconcile, intent kept). */
  private adoptedTombstoneEpoch: number | null = null
  private taskBaselineId: string | null = null
  private taskChunks: string[] = []
  private taskChunksReceived = 0
  private pagingListeners = new Set<() => void>()

  constructor(options: {
    sessionId: string
    store: SessionStore
    hub: SessionSyncHub
    get: SessionSyncGet
    post: SessionSyncPost
    handlers: SessionSyncHandlers
    t: TFunction<'runtime'>
  }) {
    this.sessionId = options.sessionId
    this.store = options.store
    this.hub = options.hub
    this.get = options.get
    this.post = options.post
    this.handlers = options.handlers
    this.t = options.t
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  start(): void {
    // Tear down any current run first. Callers should stop() first, but be
    // robust — a double-start must not leak a listener or orphan a run.
    this.stopInternal()

    const sessionId = this.sessionId
    // Empty session path stays inert: no subscribe, no fetch.
    if (!sessionId) return

    const run = createRun()
    this.run = run

    // Reset the paging snapshot for the new run. The setPaging call fires a
    // notification ONLY if a value actually changed (e.g. an olderError from
    // the previous run), so a clean start is silent.
    this.setPaging({ loadingOlder: false, olderError: null, recovery: null, jump: null })

    const { hub } = this

    // Tail subscription + listener setup. The open-path contract: subscribe
    // (force) and the REST tail fetch run concurrently. Frames that arrive
    // before the page lands are dropped by the window's generation guard.
    //
    // The full frame switch (message, attached, permission-*, session-cleared,
    // …) lives in handleFrame. Every async closure it spawns (refetchTail,
    // fillGap) captures `run` and bails once the run is invalidated, so a
    // stop/start cycle cannot let a late result from the old run dispatch a
    // page or clobber the new run's state.
    const off = hub.addSessionListener(sessionId, (frame: WsServerFrame) => {
      this.handleFrame(run, frame)
    })

    const release = hub.subscribe(sessionId, { force: true })
    void this.refetchTail(run)
    void this.refetchOutline(run)

    this.teardown = () => {
      run.cancelled = true
      off()
      release()
    }
  }

  stop(): void {
    this.stopInternal()
  }

  private stopInternal(): void {
    this.taskBaselineId = null
    this.taskChunks = []
    this.taskChunksReceived = 0
    if (this.teardown) {
      this.teardown()
      this.teardown = null
    }
    if (this.run) {
      this.run.cancelled = true
      this.run = null
    }
    // Cancel the terminated-replayReady store gate too — a late
    // replayReady must not sweep a torn-down run.
    if (this.storeUnsub) {
      this.storeUnsub()
      this.storeUnsub = null
    }
    // Reset the terminated flag so a subsequent setTerminated(true) after
    // a re-mount (stop → start → setTerminated) re-arms the replayReady
    // gate instead of early-returning on the stale `true`.
    this.terminated = false
  }

  // ── Handlers / terminated ───────────────────────────────────────

  setHandlers(handlers: SessionSyncHandlers): void {
    this.handlers = handlers
  }

  setTerminated(terminated: boolean): void {
    if (this.terminated === terminated) return
    this.terminated = terminated

    // Cancel any pending replayReady subscription from a prior call.
    if (this.storeUnsub) {
      this.storeUnsub()
      this.storeUnsub = null
    }
    if (!terminated) return

    const { store } = this
    if (store.getSnapshot().replayReady) {
      store.dispatch({ type: 'SESSION_TERMINATED' })
      return
    }
    // replayReady not yet true — wait for it via store subscription. A
    // terminated session never delivers the `result` frame that drives the
    // turn-end sweep, so the store must sweep itself once the tail page
    // has landed (records exist and payloads are applied). Waiting for
    // replayReady means the records exist; an early sweep on an empty
    // store would leave just-windowed records unswept.
    this.storeUnsub = store.subscribe(() => {
      if (!store.getSnapshot().replayReady) return
      if (this.storeUnsub) {
        this.storeUnsub()
        this.storeUnsub = null
      }
      if (this.terminated) {
        store.dispatch({ type: 'SESSION_TERMINATED' })
      }
    })
  }

  // ── Frame handling ───────────────────────────────────────────────

  /** Re-fetch the tail page and dispatch it. Run-scoped: bails (returns)
   *  once the run is invalidated so a late result from a stopped run cannot
   *  dispatch. The open-path fetch, the session-cleared re-fetch, and the
   *  attached-generation-bump re-fetch all go through here. */
  private async refetchTail(run: SyncRunState): Promise<void> {
    try {
      const page = await this.fetchValidatedPage(
        run,
        `/sessions/${this.sessionId}/messages?limit=200`,
      )
      if (page == null) return // run invalidated — don't dispatch
      this.store.dispatch({
        type: 'WINDOW_PAGE',
        at: 'tail',
        generation: page.generation,
        headSeq: page.headSeq,
        messages: page.messages,
        tombstones: page.tombstones,
        hasMore: page.hasMore,
      })
      // Surface the recovery state carried by the page (spec §10): a degraded
      // snapshot or a capability-blocked rebuild. A clean page clears it.
      this.setPaging({ ...this.paging, recovery: recoveryFromPage(page) })
    } catch {
      // Genuine fetch failure (network / retry exhaustion). Gate on the
      // run being active so a late failure from a stopped run doesn't
      // surface an error band on the new run's panel.
      if (!run.cancelled && this.run === run) {
        this.store.dispatch({ type: 'ERROR', message: this.t('connection.loadTranscriptFailed') })
      }
    }
  }

  /** REST gap-fill worker — the seq protocol's only hole-repair path.
   *
   *  One loop shape serves every caller:
   *   · a live frame whose seq jumped (the window parked it and marked
   *     `hole`) — anchor at the hole's top edge and walk down;
   *   · an `attached` reconnect catch-up (newestSeq < headSeq - 1, nothing
   *     parked yet) — anchor at headSeq and let the walk-down take over once
   *     the first page parks behind the hole.
   *  Every iteration re-reads the window snapshot, so frames that landed
   *  while a fetch was in flight are folded in without a second fetch chain.
   *
   *  Run-scoped: every await boundary checks `run.cancelled / this.run ===
   *  run` (via fetchValidatedPage returning null) so a late page from a
   *  stopped run never dispatches. The worker latch and rerun flag live on
   *  `run`, not on the instance — a new start() gets a fresh latch. */
  private async fillGap(run: SyncRunState): Promise<void> {
    if (run.fillGapRunning) {
      run.fillGapRerun = true
      return
    }
    run.fillGapRunning = true
    try {
      for (;;) {
        run.fillGapRerun = false
        for (;;) {
          if (run.cancelled || this.run !== run) return
          const snap = this.store.getSnapshot()
          const hole = snap.hole
          const target = run.gapTarget
          let before: number
          if (hole) {
            // The endpoint returns messages with seq < before, so anchoring
            // just above the missing range's top edge covers [from, to] on
            // the first page (limit 200) and walks further down on the next
            // iteration when the gap is wider than one page.
            before = hole[1] + 1
          } else if (target != null && snap.newestSeq != null && snap.newestSeq < target) {
            before = target + 1
          } else {
            run.gapTarget = null
            break
          }
          let page: TranscriptPageResponse | null
          try {
            page = await this.fetchValidatedPage(
              run,
              `/sessions/${this.sessionId}/messages?before=${before}&limit=200`,
            )
          } catch {
            // Network/parse error (or a generation floor that never
            // resolves) — stop; the next live frame (or the next attached
            // handshake) re-arms the fill.
            run.gapTarget = null
            return
          }
          if (page == null) return // run invalidated — don't dispatch
          const pre = this.store.getSnapshot()
          this.store.dispatch({
            type: 'WINDOW_PAGE',
            at: 'tail',
            generation: page.generation,
            headSeq: page.headSeq,
            messages: page.messages,
            // The page DECLARES the evicted seqs in its span (they can
            // never arrive): recording them lets the window's contiguity
            // check skip them, so a frame parked above a tombstoned hole
            // drains instead of stranding (the interrupt/withdraw vs
            // result race).
            tombstones: page.tombstones,
            // OR, not overwrite: a hole-fill page runs mid-transcript,
            // and the page's hasMore describes content below the PAGE —
            // which the window may already hold. OR-ing can only keep
            // hasOlder true (one wasted loadOlder at worst); overwriting
            // could flip it falsely false and strand the older history.
            hasMore: page.hasMore || pre.hasOlder,
          })
          const post = this.store.getSnapshot()
          const progressed =
            post.newestSeq !== pre.newestSeq ||
            post.hole?.[0] !== pre.hole?.[0] ||
            post.hole?.[1] !== pre.hole?.[1]
          if (!progressed) {
            // The page changed nothing (stale generation, all seqs already
            // owned, empty range): stop — otherwise this loops forever.
            // A tombstoned seq inside the hole is NOT a stall anymore: the
            // page declares it, the window records it, and recording
            // either drains the parked frames (advancing newestSeq or
            // clearing the hole) — so a pure tombstone gap converges in
            // one fetch. This closes the old "stranded until the panel is
            // reopened" residual.
            run.gapTarget = null
            break
          }
        }
        if (!run.fillGapRerun) return
      }
    } finally {
      run.fillGapRunning = false
    }
  }

  /** Stale-generation guard (spec §8.3): a msgstat/dialog frame stamped
   *  with a generation other than the adopted one is dropped WHOLE —
   *  applying it would evict or stamp same-uuid rows of the new seq space
   *  (a pre-rebuild withdrawal/consumed/resolution arriving late). Frames
   *  WITHOUT a generation (pre-rebase servers) and an unanchored window
   *  (generation < 0, no page adopted yet) apply unchanged. */
  private isStaleGeneration(frame: { generation?: number }): boolean {
    const g = frame.generation
    if (g == null) return false
    const adopted = this.store.getSnapshot().generation
    return adopted >= 0 && g !== adopted
  }

  /** The full WS frame switch, ported from useChatStream. Synchronous
   *  dispatches run inline; async paths (refetchTail, fillGap) are kicked
   *  off as fire-and-forget with `run` captured so a stopped run's late
   *  result cannot dispatch. Reads `this.handlers` at call time so
   *  setHandlers takes effect without re-subscribing. */
  private handleFrame(run: SyncRunState, frame: WsServerFrame): void {
    const { store, handlers } = this
    switch (frame.kind) {
      case 'attached': {
        // Seq-space handshake (server sends it after every successful
        // subscribe — the reconnect catch-up trigger, spec §6).
        const snap = store.getSnapshot()
        // Record the durable epoch baselines BEFORE the replayReady gate so the
        // open-path attached (page in flight) still establishes them — a later
        // same-generation advance is then detected (spec §8.3). max() keeps the
        // tombstone baseline monotonic even if a server epoch ever regresses.
        const tombstoneAdvanced = frame.tombstoneEpoch != null
          && this.adoptedTombstoneEpoch != null
          && frame.tombstoneEpoch > this.adoptedTombstoneEpoch
        if (frame.tombstoneEpoch != null) {
          this.adoptedTombstoneEpoch = Math.max(this.adoptedTombstoneEpoch ?? -1, frame.tombstoneEpoch)
        }
        // A full reset (clear/compact) above the local floor was missed; capture
        // it before advancing the floor so the generation-change branch below
        // can distinguish a clear (wipe intent) from a pure rebuild (preserve).
        const missedFullReset = frame.lastFullResetGeneration != null
          && frame.lastFullResetGeneration > this.lastFullResetGeneration
        if (frame.lastFullResetGeneration != null) {
          this.lastFullResetGeneration = Math.max(this.lastFullResetGeneration, frame.lastFullResetGeneration)
        }
        // The outline is generation-scoped like the window: every attach is a
        // cheap whole-value refetch (it also covers a snapshot that landed in
        // a generation the page has since left). Same generation keeps the
        // old entries until the new snapshot replaces them (no menu flicker).
        void this.refetchOutline(run)
        // replayReady is false while the open path's first page is in flight
        // (it adopts the server generation) AND after a failed open — that
        // failure surfaces as an error band and is retried by the next
        // start() (panel reopen / running flip), not here, where bootstrapping
        // an empty page would paint the empty state and lose a terminated
        // session's replayReady-gated turn-end sweep.
        if (!snap.replayReady) break
        if (frame.generation !== snap.generation) {
          if (missedFullReset) {
            // A clear/compact was missed → dead universe: full reset wipes
            // pre-clear intent (WINDOW_BUMP), then re-fetch the new tail.
            store.dispatch({ type: 'WINDOW_BUMP', generation: frame.generation, headSeq: frame.headSeq })
          } else {
            // A pure ordered-rebuild was missed → REBASE preserves ClientIntent
            // for reconciliation against the new projection (spec §8.3).
            store.dispatch({ type: 'REBASE_TRANSCRIPT', generation: frame.generation, headSeq: frame.headSeq, fullReset: false })
          }
          run.minGeneration = frame.generation
          void this.refetchTail(run)
        } else if (tombstoneAdvanced) {
          // Same generation, durable tombstoneEpoch advanced → full-projection
          // resync (TRANSCRIPT_RESYNC preserves intent, unlike WINDOW_BUMP),
          // then refetch to converge the missed evictions.
          store.dispatch({ type: 'TRANSCRIPT_RESYNC', generation: frame.generation, headSeq: frame.headSeq, tombstoneEpoch: frame.tombstoneEpoch })
          void this.refetchTail(run)
        } else if (snap.newestSeq == null) {
          // Post-open recovery with an empty window. A front hole (parked
          // live frames awaiting their prefix) is owned by fillGap — the
          // tail fetch would anchor ABOVE the parked run; re-arm the gap
          // worker instead. Otherwise nothing else fetches the missed
          // transcript (`headSeq > 0` keeps a genuinely empty session from
          // re-reading an empty page).
          if (snap.hole) void this.fillGap(run)
          else if (frame.headSeq > 0) void this.refetchTail(run)
        } else if (snap.newestSeq < frame.headSeq - 1) {
          // Missed live frames while disconnected: page the REST gap
          // [newestSeq + 1, headSeq - 1] closed — the same paging code
          // path scroll-up loadOlder uses.
          run.gapTarget = frame.headSeq - 1
          void this.fillGap(run)
        }
        break
      }
      case 'stream-events': {
        store.dispatch({ type: 'STREAM_EVENTS_BATCH', items: frame.items })
        break
      }
      case 'message': {
        const message = frame.message as SdkMessage
        // system/session_state_changed is an ephemeral liveness frame
        // (idle / running / requires_action), NOT transcript content — the
        // server early-continues it out of the ring, so mirror it and skip
        // the transcript pipeline entirely.
        if (message.type === 'system' && message.subtype === 'session_state_changed') {
          const state = (message as { state?: unknown }).state
          if (state === 'idle' || state === 'running' || state === 'requires_action') {
            store.dispatch({ type: 'SESSION_STATE', state })
          }
          break
        }
        if (frame.seq != null && frame.generation != null) {
          // Seq-carrying frame — the seq-window protocol path. WINDOW_LIVE
          // REPLACES the legacy MESSAGE dispatch here (dispatching both
          // would append the message to the ordered log twice).
          store.dispatch({ type: 'WINDOW_LIVE', seq: frame.seq, generation: frame.generation, message })
          // Same durable row feeds the outline fold — the client half of
          // `fold(all) === snapshot(cut) + apply(tail)`.
          const uuid = (message as { uuid?: unknown }).uuid
          store.dispatch({
            type: 'OUTLINE_LIVE_ROW',
            generation: frame.generation,
            seq: frame.seq,
            uuid: typeof uuid === 'string' ? uuid : null,
            msg: message,
          })
          // Hole detection, snapshot convention (Task 7's plan decision —
          // the reducer keeps returning SessionState; no return-value side
          // channel): the parked-frame hole travels on the window and is
          // read from the snapshot after the dispatch. liveAppend parks
          // any seq beyond newestSeq + 1 AND the first live frame of an
          // empty window above seq 0 (a front hole for the missed prefix);
          // the REST page over that range is fetched here.
          if (store.getSnapshot().hole) {
            void this.fillGap(run)
          }
        } else {
          // No seq on the frame (synthetic / ephemeral frame: stream
          // events, pump errors) — legacy ordered-log append, no window
          // engagement.
          store.dispatch({ type: 'MESSAGE', message })
        }
        break
      }
      case 'transcript-rebased': {
        // Ordered rebuild committed (spec §8.3): reset the seq window to the
        // new generation and refetch the tail. PRESERVE ClientIntent unless a
        // missed clear/compact forces a full reset: lastFullResetGeneration
        // above the local floor means a full reset happened before this rebase
        // (even if the independent clear notification was missed) → wipe
        // pre-clear intent. The floor is monotonic (never lowered).
        const fullReset = frame.lastFullResetGeneration != null && frame.lastFullResetGeneration > this.lastFullResetGeneration
        if (frame.lastFullResetGeneration != null) {
          this.lastFullResetGeneration = Math.max(this.lastFullResetGeneration, frame.lastFullResetGeneration)
        }
        store.dispatch({
          type: 'REBASE_TRANSCRIPT',
          generation: frame.generation,
          headSeq: frame.headSeq,
          fullReset,
        })
        run.minGeneration = frame.generation
        void this.refetchTail(run)
        break
      }
      case 'messages-evicted': {
        // Server tombstones by seq (refusal-fallback retraction, resolved
        // user-dialog eviction). The reducer maps the seqs to their uuids
        // and reuses the uuid eviction machinery, so the ordered log and
        // the lifecycle maps stay in lockstep with the window.
        if (this.isStaleGeneration(frame)) break
        store.dispatch({ type: 'WINDOW_EVICT', seqs: frame.seqs })
        break
      }
      case 'permission-request': {
        // The external onRequest handler drives modal state outside the
        // store; the store action records it for derived selectors.
        handlers.onRequest(frame.payload)
        store.dispatch({ type: 'PERMISSION_REQUEST', request: frame.payload })
        break
      }
      case 'permission-resolved': {
        const resolved = {
          id: frame.id,
          ...frame.decision,
        }
        handlers.onResolved(resolved)
        store.dispatch({ type: 'PERMISSION_RESOLVED', id: frame.id, decision: frame.decision })
        break
      }
      case 'elicitation-request': {
        // External handler drives the auth dialog's local state; unlike
        // permissions there is no transcript-side store action because
        // elicitations render no inline cards.
        handlers.onElicitationRequest?.(frame.payload)
        break
      }
      case 'elicitation-resolved': {
        handlers.onElicitationResolved?.({ id: frame.id, decision: frame.decision })
        break
      }
      case 'dialog-request': {
        // External handler drives the dialog's local state; dialogs render
        // no inline transcript cards (same as elicitations).
        handlers.onDialogRequest?.(frame.payload)
        break
      }
      case 'dialog-resolved': {
        // Eviction is resolution-driven (CLI contract: any choice evicts
        // the refused leg's already-streamed messages) and runs in ONE
        // place — here — so decide/abort/cross-tab all behave the same.
        // For edit_prompt we first lift the evicted leg's last user
        // message text so Chat can prefill the composer with the original
        // question.
        // A stale-generation resolution must not evict same-uuid rows of
        // the new space, nor prefill the composer from a dead leg (§8.3).
        if (this.isStaleGeneration(frame)) break
        if (frame.retractedMessageUuids?.length) {
          const uuidSet = new Set(frame.retractedMessageUuids)
          if (
            frame.decision.behavior === 'completed' &&
            frame.decision.result === 'edit_prompt'
          ) {
            const lastUserText = store
              .getSnapshot()
              .messages.filter(
                (m) =>
                  uuidSet.has((m as { uuid?: string }).uuid ?? '') &&
                  (m as { type?: string }).type === 'user',
              )
              .map((m) => extractMessagePlainText(m as Parameters<typeof extractMessagePlainText>[0]))
              .filter((t): t is string => !!t)
              .at(-1)
            if (lastUserText) handlers.onEditPrompt?.(lastUserText)
          }
          store.dispatch({ type: 'EVICT_MESSAGES', uuids: frame.retractedMessageUuids })
        }
        handlers.onDialogResolved?.({
          id: frame.id,
          decision: frame.decision,
          retractedMessageUuids: frame.retractedMessageUuids,
        })
        break
      }
      case 'context-usage': {
        store.dispatch({ type: 'CONTEXT_USAGE', usage: frame.usage as ContextUsage })
        break
      }
      case 'session-stats': {
        store.dispatch({ type: 'SESSION_STATS', stats: frame.stats as SessionStats })
        break
      }
      case 'rebuild-waiting': {
        // Actionable rebuild-waiting status (spec §8.1): a control frame on the
        // primary queue (no seq/generation). Non-empty blockers set the Composer
        // banner; an empty array clears it. The reducer's mirror resets provide
        // the generation guard (a committed rebuild drops the slot).
        store.dispatch({ type: 'REBUILD_WAITING', blockers: frame.blockers, pendingOperationCount: frame.pendingOperationCount })
        break
      }
      case 'prompt-suggestion': {
        store.dispatch({
          type: 'PROMPT_SUGGESTION',
          suggestion: frame.suggestion,
          suggestions: frame.suggestions,
        })
        break
      }
      case 'tasks-snapshot-chunk': {
        if (this.taskBaselineId !== frame.baselineId) {
          this.taskBaselineId = frame.baselineId
          this.taskChunks = []
          this.taskChunksReceived = 0
        }
        if (this.taskChunks[frame.chunk] === undefined) this.taskChunksReceived += 1
        this.taskChunks[frame.chunk] = frame.data
        if (this.taskChunksReceived === frame.totalChunks) {
          const tasks = JSON.parse(this.taskChunks.join('')) as TaskRecordUi[]
          this.taskBaselineId = null
          this.taskChunks = []
          this.taskChunksReceived = 0
          store.dispatch({ type: 'TASKS_SNAPSHOT', tasks })
        }
        break
      }
      case 'tasks-snapshot': {
        this.taskBaselineId = null
        this.taskChunks = []
        this.taskChunksReceived = 0
        // Full task-list snapshot from the dedicated `tasks` channel.
        // The reducer also enriches matching activeSubagent records
        // (taskId / lastToolName / background flip).
        store.dispatch({ type: 'TASKS_SNAPSHOT', tasks: frame.tasks ?? [] })
        break
      }
      case 'message-consumed': {
        // Flip the matching user bubble from "queued" to "consumed". If
        // the message itself hasn't arrived yet (frame raced ahead), the
        // reducer stashes the timestamp in pendingConsumedMessages and the
        // message's own broadcast / next page folds it in. Either way
        // the placeholder lookup in applyMessageConsumed self-heals.
        if (this.isStaleGeneration(frame)) break
        store.dispatch({ type: 'MESSAGE_CONSUMED', uuid: frame.uuid, consumedAt: frame.consumedAt })
        break
      }
      case 'message-queued': {
        // A mid-turn root prompt the server accepted but has not published to
        // the seq space yet (spec §8.1). Paint a queued bubble keyed by uuid
        // (no seq); the materialization `message` frame replaces it by uuid.
        // The sending tab already holds its optimistic placeholder, so the
        // reducer's exact-uuid / already-on-screen guards make this a no-op
        // there.
        if (this.isStaleGeneration(frame)) break
        store.dispatch({ type: 'MESSAGE_QUEUED', uuid: frame.uuid, message: frame.message as SdkMessage, clientOperationId: frame.clientOperationId })
        break
      }
      case 'message-steered': {
        // Steered delivery transition: 'injected' flips the bubble chip to
        // "injected"; 'requeued' means the turn ended before delivery and
        // the message went back to the SDK input queue (chip falls back to
        // the normal queued→consumed flow).
        if (this.isStaleGeneration(frame)) break
        store.dispatch({ type: 'MESSAGE_STEERED', uuid: frame.uuid, state: frame.state })
        break
      }
      case 'messages-withdrawn': {
        // Queued user turns withdrawn by an interrupt with cancelQueued —
        // the server already removed them from its replay ring, so evict
        // the bubbles here too (same machinery as the refusal-fallback
        // eviction). The frame may list CLI-internal uuids this tab never
        // sent; the reducer's lookup simply finds nothing for those.
        if (this.isStaleGeneration(frame)) break
        if (frame.uuids.length > 0) {
          store.dispatch({ type: 'EVICT_MESSAGES', uuids: frame.uuids })
        }
        break
      }
      case 'error': {
        // A channel-scoped refusal (the task-output pane) names its task; the
        // pane owns that note and its fallback. Painting it here would put a
        // session-level red band over routine conditions (a run from an
        // earlier server process) and, worse, force replayReady for a
        // transcript channel that never failed.
        if (frame.taskId !== undefined) break
        // If the transcript never became ready (e.g. the subscribe failed
        // because the session was already torn down), MessageList shows an
        // infinite skeleton. Force the ready state so the error becomes
        // visible. WINDOW_BUMP with the CURRENT cursor is the seq-protocol
        // equivalent of the old empty REPLAY_REPLACE: it wipes to the empty
        // live state and flips replayReady. Reached only while no tail page
        // has landed (a landed page sets replayReady) — so the window is
        // empty and nothing is lost by the wipe.
        const errorSnap = store.getSnapshot()
        if (!errorSnap.replayReady) {
          store.dispatch({ type: 'WINDOW_BUMP', generation: errorSnap.generation, headSeq: errorSnap.headSeq })
        }
        store.dispatch({ type: 'ERROR', message: frame.message })
        break
      }
      case 'subscribe-result': {
        // The state half of a subscribe answer (the `error` frame above
        // carries the prose). `ok` means this connection is being served —
        // so a band left by an earlier refusal is stale and must go, since
        // nothing else clears intent.error on a healed panel.
        if (frame.ok === true && store.getSnapshot().error != null) {
          store.dispatch({ type: 'ERROR', message: null })
        }
        break
      }
      case 'session-cleared': {
        // Monotonic full-reset floor (spec §8.3): a repeat/late clear at or
        // below the last applied full reset is ignored — a rebase may already
        // have forced the full reset before this independent notification
        // arrived. The floor never lowers.
        if (frame.clearedGeneration != null && frame.clearedGeneration <= this.lastFullResetGeneration) break
        if (frame.clearedGeneration != null) {
          this.lastFullResetGeneration = Math.max(this.lastFullResetGeneration, frame.clearedGeneration)
        }
        // SDK-emitted `cleared` control event (forwarded at server/ws.ts).
        // The local `/clear` command mints a fresh session under a new id
        // and the client swaps panels, so there is no in-place transcript
        // for that path; this handler stays for the SDK's own in-band
        // clears, which append a new init to the on-disk transcript. The
        // server's transcript store bumped its generation
        // (transcript-store.reset: generation+1, seq space zeroed). Wipe
        // to the empty live state (CLEAR_TRANSCRIPT preserves the cursor
        // values — meaningless until the next page re-anchors them), arm
        // the generation floor, and re-fetch the tail: an in-flight tail
        // page that was read BEFORE the clear carries pre-clear content
        // at the old generation, and adopting it on the emptied window
        // would resurrect the cleared transcript AND pin the dead
        // generation (every later page would then mismatch and be
        // ignored). The floor makes such a page retry — the role
        // clearedRef played before the seq protocol.
        store.dispatch({ type: 'CLEAR_TRANSCRIPT' })
        // Arm both stale signals: the floor (post-adoption case) and the
        // epoch — the epoch is what actually invalidates in-flight page
        // requests when NO generation has been adopted yet (the window's
        // cursor is still −1 here, so `generation + 1` degenerates to a
        // floor of 0 that a pre-clear gen-0 page would pass). Prefer the
        // server's authoritative clearedGeneration (spec §8.3) when present;
        // fall back to local+1 for pre-journal servers.
        run.minGeneration = frame.clearedGeneration ?? store.getSnapshot().generation + 1
        run.clearEpoch++
        handlers.onCleared?.()
        void this.refetchTail(run)
        // The stale failure pill must go with the transcript — its Retry
        // would refetch a cleared window and the pill would stick.
        this.setPaging({ ...this.paging, olderError: null })
        break
      }
      default:
        break
    }
  }

  // ── loadOlder (paging) ─────────────────────────────────────────

  async loadOlder(): Promise<number> {
    const run = this.run
    if (!run || run.cancelled) return 0

    const { store } = this
    const sessionId = this.sessionId
    const snap = store.getSnapshot()
    // Both guards read the WINDOW snapshot (single source of truth):
    //  · oldestSeq == null — the window is empty (hasOlder can be stale-true
    //    on an emptied window, and paging "before null" is meaningless);
    //  · !hasOlder — the last page reported nothing older.
    if (!snap.hasOlder || snap.oldestSeq == null) return 0

    // A jump owns the head-paging lane (it walks the same `before=` cursor;
    // two loops would fetch and dispatch the same pages twice).
    if (run.jumpInFlight) return 0

    // At most one in-flight request per run.
    if (run.olderInFlight) return 0
    run.olderInFlight = true

    // A new attempt supersedes the previous failure — the float flips from
    // the error pill to the loading pill while the retry runs.
    this.setPaging({ ...this.paging, loadingOlder: true, olderError: null })

    try {
      // Through the validated fetch like every other page read: a head page
      // in flight when a session-cleared lands is pre-clear content, and
      // pageLoaded bootstraps ANY generation onto an emptied window — the
      // same resurrection hazard the tail and gap-fill paths guard against.
      const page = await this.fetchValidatedPage(
        run,
        `/sessions/${sessionId}/messages?before=${snap.oldestSeq}&limit=200`,
      )
      if (page == null) return 0 // run invalidated — don't dispatch
      store.dispatch({
        type: 'WINDOW_PAGE',
        at: 'head',
        generation: page.generation,
        headSeq: page.headSeq,
        messages: page.messages,
        tombstones: page.tombstones,
        hasMore: page.hasMore,
      })
      // hasOlder needs no setter: WINDOW_PAGE (at:'head') writes hasMore
      // into the window and the snapshot mirrors it.
      return page.messages.length
    } catch {
      // Network/parse error — leave hasOlder as-is (store-owned) so the user
      // can retry. Non-fatal: don't surface to the error banner. Gate on the
      // run being active so a late failure from a stopped run doesn't set
      // olderError on the new run's paging snapshot.
      if (!run.cancelled && this.run === run) {
        this.setPaging({ ...this.paging, olderError: this.t('connection.loadEarlierFailed') })
      }
      return 0
    } finally {
      // Skip the latch-clear when the run was invalidated: the new run's
      // start() already reset paging, and this stale closure must not break
      // the NEW run's in-flight guard or hide its loading pill mid-fetch.
      if (!run.cancelled && this.run === run) {
        run.olderInFlight = false
        this.setPaging({ ...this.paging, loadingOlder: false })
      }
    }
  }

  // ── Paging snapshot external store ──────────────────────────────

  getPagingSnapshot(): TranscriptPagingSnapshot {
    return this.paging
  }

  subscribePaging(listener: () => void): () => void {
    this.pagingListeners.add(listener)
    return () => {
      this.pagingListeners.delete(listener)
    }
  }

  // ── Private: paging snapshot mutation ────────────────────────────

  /** Replace the paging snapshot ONLY when a value actually changes
   *  (Object.is per field). Prevents spurious notifications: calling
   *  setPaging({loadingOlder:false, olderError:null}) when the snapshot is
   *  already {false, null} is a silent no-op. */
  private setPaging(next: TranscriptPagingSnapshot): void {
    const prev = this.paging
    if (
      prev.loadingOlder === next.loadingOlder &&
      prev.olderError === next.olderError &&
      sameRecovery(prev.recovery, next.recovery) &&
      sameJump(prev.jump, next.jump)
    ) {
      return
    }
    this.paging = next
    for (const listener of this.pagingListeners) listener()
  }

  /** Explicit transcript rebuild retry (spec §10): calls the reconcile
   *  endpoint, NOT a plain refetch. On success the tail refetch re-anchors and
   *  clears recovery; 409 means a legacy tab blocks the rebuild (switch to the
   *  passive blocked notice); 503 keeps degraded (retryable); 404 surfaces a
   *  gone session. Run-scoped like every other async path here. */
  async retryReconcile(): Promise<void> {
    const run = this.run
    if (!run || run.cancelled) return
    try {
      await this.post(`/sessions/${this.sessionId}/transcript/reconcile`, {})
      if (run.cancelled || this.run !== run) return
      await this.refetchTail(run)
    } catch (err) {
      if (run.cancelled || this.run !== run) return
      const status = (err as { status?: number }).status
      if (status === 409) {
        this.setPaging({
          ...this.paging,
          recovery: { kind: 'blocked', message: this.t('connection.olderTabBlocking') },
        })
      } else if (status === 404) {
        this.setPaging({
          ...this.paging,
          recovery: { kind: 'degraded', message: this.t('connection.sessionGone') },
        })
      } else {
        this.setPaging({
          ...this.paging,
          recovery: { kind: 'degraded', message: this.t('connection.rebuildFailing') },
        })
      }
    }
  }

  // ── Private: validated fetch ────────────────────────────────────

  // ── loadThroughSeq (jump) ─────────────────────────────────────

  /** Pull older pages until `targetSeq` is inside the rendered window, so the
   *  pinned dropdown can land on a question that has never been loaded.
   *
   *  This is the DSH `loadThrough(seq)` shape: page backwards along the seq
   *  space instead of re-anchoring the window around the target. Keeping one
   *  contiguous window means every existing invariant (pending drain, hole
   *  fill, hasOlder, front-trim) keeps working untouched; the price is
   *  ceil(distance / 200) requests, all on loopback.
   *
   *  Cancellation: a new jump bumps `run.jumpToken` (this call then returns
   *  'generation-changed'), `stop()` invalidates the run, and a window
   *  generation change (clear/rebase) aborts rather than paging into a dead
   *  seq space. */
  async loadThroughSeq(targetSeq: number, uuid: string): Promise<TranscriptJumpResult> {
    const run = this.run
    if (!run || run.cancelled) return 'generation-changed'

    const { store, sessionId } = this
    const start = store.getSnapshot()
    // Inside the rendered window ⇒ already loaded (the window is contiguous
    // apart from tombstones). A target ABOVE newestSeq cannot be reached by
    // paging backwards — that is a caller/outline race, not a jump.
    if (start.oldestSeq != null && start.newestSeq != null && targetSeq >= start.oldestSeq && targetSeq <= start.newestSeq) {
      return 'loaded'
    }
    if (start.newestSeq != null && targetSeq > start.newestSeq) return 'not-found'

    const token = ++run.jumpToken
    run.jumpInFlight = true
    this.setPaging({
      ...this.paging,
      jump: { uuid, targetSeq, fromSeq: start.oldestSeq ?? 0, loaded: 0 },
    })

    const bail = (): boolean => run.cancelled || this.run !== run || run.jumpToken !== token

    try {
      // A defensive bound, not a product limit: 500 × 200 = 100k messages.
      // The real stop conditions are "target reached" and "history exhausted"
      // (DSH parity), plus the zero-progress guard below.
      for (let pages = 1; pages <= MAX_JUMP_PAGES; pages++) {
        if (bail()) return 'generation-changed'
        const cur = store.getSnapshot()
        const before = cur.oldestSeq
        // An empty window cannot be paged `before=null`; the open path has
        // already fetched the tail, so an empty window here means the
        // transcript is genuinely empty.
        if (before == null) return 'not-found'

        const page = await this.fetchValidatedPage(
          run,
          `/sessions/${sessionId}/messages?before=${before}&limit=${JUMP_PAGE_LIMIT}`,
        )
        // null = the run was stopped/replaced while the page was in flight.
        if (page == null) return 'generation-changed'
        if (bail()) return 'generation-changed'
        // A page from another seq universe must not be folded into this
        // window: pageLoaded would silently ignore it and the loop would spin
        // until the zero-progress guard misreported it as not-found.
        if (cur.generation >= 0 && page.generation !== cur.generation) return 'generation-changed'

        store.dispatch({
          type: 'WINDOW_PAGE',
          at: 'head',
          generation: page.generation,
          headSeq: page.headSeq,
          messages: page.messages,
          tombstones: page.tombstones,
          hasMore: page.hasMore,
        })

        const after = store.getSnapshot()
        const loaded = start.oldestSeq != null && after.oldestSeq != null
          ? Math.max(0, start.oldestSeq - after.oldestSeq)
          : 0
        this.setPaging({
          ...this.paging,
          jump: { uuid, targetSeq, fromSeq: start.oldestSeq ?? 0, loaded },
        })

        if (after.oldestSeq != null && after.oldestSeq <= targetSeq) return 'loaded'
        // Nothing older left: the target seq was tombstoned or never existed
        // in this generation.
        if (!after.hasOlder) return 'not-found'
        // Zero progress: the page was all tombstones / already applied. Never
        // loop on it — that is the one way this could hang.
        if (after.oldestSeq === before) return 'not-found'
      }
      return 'exhausted-guard'
    } finally {
      // Skip the state write when the run was replaced: start() already reset
      // the snapshot, and this stale closure must not clear the NEW run's jump.
      if (this.run === run && run.jumpToken === token) {
        run.jumpInFlight = false
        this.setPaging({ ...this.paging, jump: null })
      }
    }
  }

  /** Every transcript page read — tail, gap-fill, AND loadOlder — funnels
   *  through this validation. Returns null when the run was invalidated
   *  (stop/start), so every caller can bail without dispatching.
   *
   *  TWO stale signals guard a page served before the server's reset landed
   *  (pre-clear content that must never be applied):
   *  · clear epoch — a monotonic counter bumped by session-cleared. Each
   *    attempt captures the epoch at request time; a result under an
   *    advanced epoch was REQUESTED before the clear.
   *  · generation floor (minGeneration) — a page at a LOWER generation is
   *    stale even when this client's own request raced nothing (another
   *    tab's clear moved the universe between our attach and our read).
   *  Retry on either signal; the cap turns a server that never resets into
   *  a loud error instead of a spin. */
  private async fetchValidatedPage(
    run: SyncRunState,
    url: string,
  ): Promise<TranscriptPageResponse | null> {
    const { get } = this
    for (let retries = 0; ; retries++) {
      const epochAtRequest = run.clearEpoch
      const page = await get<TranscriptPageResponse>(url)
      // Run invalidated while we were waiting (stop/start) — bail without
      // dispatching. This is what makes the restart-during-deferred-loadOlder
      // race safe: the old run's late page never reaches the store or the
      // new run's paging snapshot.
      if (run.cancelled || this.run !== run) return null
      const stale =
        run.clearEpoch !== epochAtRequest ||
        (run.minGeneration != null && page.generation < run.minGeneration)
      if (!stale) return page
      if (retries >= 5) throw new Error('transcript generation moved')
    }
  }

  /** Whole-session prompt index (the pinned question dropdown). One small
   *  whole-value GET per start/attach; a failure is silent — the dropdown
   *  falls back to the loaded window rather than showing an error band. */
  private async refetchOutline(run: SyncRunState): Promise<void> {
    try {
      const snapshot = await this.get<SessionOutlineSnapshot>(`/sessions/${this.sessionId}/outline`)
      if (run.cancelled || this.run !== run) return
      if (snapshot == null || typeof snapshot.generation !== 'number') return
      this.store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot })
    } catch {
      // Enhancement only: keep whatever outline the store already holds.
    }
  }
}

// The class is exported as `SessionSynchronizer` so callers can `new` it
// directly. Task 4's React adapter will import this class and drive
// start/stop from a `running` effect.
