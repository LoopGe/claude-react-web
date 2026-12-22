// SessionUsageCompactionCoordinator: per-session context-usage cache/probes,
// auxiliary usage accounting, idle/in-turn compaction and background summary
// precompute extracted from SessionManager.
//
// Owns usage/compaction state and flows only; SessionManager keeps lifecycle
// orchestration and injects host callbacks through SessionUsageCompactionHost.

import { randomUUID } from 'node:crypto'
import type { SDKCompactBoundaryMessage, SDKMessage, SDKUserMessage } from '../shared/sdk-shapes/index.js'
import { COMPACT_SUMMARY_TIMEOUT_MS } from '../shared/compact-deadline.js'
import { pushBounded, stampReceivedAt } from './history-utils.js'
import { AuxUsageTracker } from './aux-usage.js'
import type { UsageAuxCaller, UsageAuxReading } from '../shared/usage.js'
import { mergeCompactInstructions, summarizeForCompact } from './compact-summary.js'
import { buildCompactAttachmentContent } from './compact-attachments.js'
import { fingerprintCompactMessages, selectCompactTail, serializeRecentContext } from './compact-text.js'
import { estimateText } from '../shared/token-estimate.js'
import { config as defaultConfig } from './config.js'
import type { AuxLlmTarget } from './anthropic-api.js'
import type { ProviderCompactSeed, ProviderSessionHandle, ProviderCapabilities } from './providers/types.js'
import type { Session, SessionInfo, SessionPhase } from './session-types.js'
import type { SessionStats } from '../shared/session-stats.js'
import type { UploadStore } from './upload-store.js'
import { loadNativeSessionLog } from './providers/native/session-log/log.js'
import { neutralEventsOf } from './providers/native/session-log/neutral-read.js'
import { foldSessionStats, sameSessionStats } from './providers/native/session-stats.js'
import { HttpError, type ControlWrapOpts } from './errors.js'
import { metrics } from './metrics.js'
import { createLogger } from './log.js'
import type { SessionTranscriptCoordinator } from './session-transcript.js'
import {
  applyContextUsage,
  applySdkAutoCompactFacts,
  liteContextUsageFromSdkUsage,
  parseSdkAutoCompactFacts,
  type LiteContextUsage,
} from './session-context-usage.js'

const log = createLogger('session-usage-compaction')

export interface SessionUsageCompactionHost {
  getSession(id: string): Session | undefined
  isCurrentSession(s: Session): boolean
  requireSession(id: string): Session
  requireLive(id: string): Session
  phaseOf(s: Session): SessionPhase
  clear(id: string, opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] }): Promise<SessionInfo>
  capsOf(providerName: string): ProviderCapabilities
  requireHandleMethod<T extends (...args: never[]) => unknown>(session: Session, method: keyof ProviderSessionHandle, action: string, capability?: keyof ProviderCapabilities, opts?: ControlWrapOpts): T
  timeSdkControl<T>(id: string, label: string, fn: () => Promise<T>): Promise<T>
  mergedHistory(s: Session): SDKMessage[]
  assertSendCurrent(s: Session, lifecycle: { controller: AbortController }): void
  broadcastSessionUpdate(s: Session): void
  touchMeta(s: Session): void
}

export interface SessionUsageCompactionDeps {
  historyCap: number
  getTranscript: () => SessionTranscriptCoordinator
  getUploadStore: () => UploadStore
  getStateDir: () => string | undefined
  auxTargetFor: (id: string, field: 'recap' | 'commitMessage' | 'classifier' | 'pluginAi') => AuxLlmTarget | undefined
  host: SessionUsageCompactionHost
}

/** How long a background getContextUsage() probe (auto-compact facts /
 *  turn-end context-usage reconciliation) may wait for the subprocess before
 *  giving up. Control requests have no SDK-side timeout and a busy subprocess
 *  typically answers within a few hundred ms (the SettingsPanel's live pull
 *  measures 250–400ms), so 10s is generous headroom, not a tuned value. */
const CONTEXT_USAGE_PROBE_TIMEOUT_MS = 10_000

/** Min interval between zero-turn context-usage SEED attempts for one
 *  session. The subscribe and init triggers fire on every fresh attach /
 *  init landing; without this backstop a backend whose summary answer is
 *  always refused would pay one control round-trip per reconnect / panel
 *  remount forever (the in-flight flag only dedups concurrent attempts).
 *  Equal to the probe timeout so a TIMED-OUT spawn attempt's window expires
 *  exactly when its flag releases — no dead zone between "probe gave up"
 *  and "retry allowed" (a 15s window would leave init landings at t=10–15s
 *  suppressed for nothing). */
const CONTEXT_USAGE_SEED_MIN_INTERVAL_MS = CONTEXT_USAGE_PROBE_TIMEOUT_MS

/** Max consecutive stale re-arms per fired reconcile probe (see
 *  reconcileContextUsage). */
const MAX_RECONCILE_REARMS = 3

interface AutoCompactPressure {
  totalTokens: number
  maxTokens: number
  model: string
  autoCompactThreshold?: number
  /** The provider's MEASURED prompt tokens when its total may be priced.
   *  Providers that always report a measured total leave it undefined. */
  measuredTotalTokens?: number
}

/** A background summary of everything before `prefixKeys`, held until the
 *  session actually compacts. `prefixKeys` fingerprints the summarized prefix
 *  so a swap can prove the conversation still starts the same way. */
interface PrecomputedCompactSummary {
  readonly summary: string
  readonly prefixKeys: readonly string[]
  readonly createdAt: number
}

/** Threshold + MEASURED prompt tokens for one usage snapshot. Auto-compact and
 *  background precompute must read the same numbers so precompute can never
 *  start outside the band the gate compacts in. */
function compactPressureNumbers(usage: AutoCompactPressure): { threshold: number; measured: number } {
  return {
    threshold: usage.autoCompactThreshold
      ?? Math.floor(usage.maxTokens * defaultConfig.nativeAutoCompactRatio),
    measured: usage.measuredTotalTokens ?? usage.totalTokens,
  }
}

interface PrecomputeCompactOperation {
  readonly controller: AbortController
  readonly prefixKeys: readonly string[]
  settled: boolean
  /** Set by cancelPrecomputed (lifecycle teardown / instructions): an abort
   *  that is NOT a cancellation is the background timeout and counts as a
   *  failure. */
  cancelled: boolean
  promise: Promise<string | null>
}

/** Background summary timeout — longer than the aux default because the
 *  richer transcript can take a while, and nothing is waiting on it. */
const COMPACT_BACKGROUND_TIMEOUT_MS = 60_000

/** Share of the compact threshold a precomputed summary's tail may occupy. */
const PRECOMPUTED_TAIL_SHARE = 0.4

/** Consecutive background failures after which no new summary starts. */
const PRECOMPUTE_MAX_FAILURES = 2

/** Narrow only the raw control response used for compaction. Unlike the UI
 *  snapshot parser, an old history larger than a newly selected model window
 *  is valid pressure and must not be rejected. */
function autoCompactPressureFromRaw(raw: unknown): AutoCompactPressure | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as {
    totalTokens?: unknown
    measuredTotalTokens?: unknown
    maxTokens?: unknown
    model?: unknown
    autoCompactThreshold?: unknown
  }
  if (typeof r.totalTokens !== 'number' || !Number.isFinite(r.totalTokens) || r.totalTokens < 0) return null
  if (typeof r.maxTokens !== 'number' || !Number.isFinite(r.maxTokens) || r.maxTokens <= 0) return null
  if (typeof r.model !== 'string' || r.model.length === 0) return null
  if (
    r.autoCompactThreshold !== undefined &&
    (typeof r.autoCompactThreshold !== 'number' || !Number.isFinite(r.autoCompactThreshold) || r.autoCompactThreshold < 0)
  ) return null
  // Optional, validated like the threshold: a malformed value must not poison
  // the gate, and dropping it falls back to totalTokens.
  const measuredValid =
    typeof r.measuredTotalTokens === 'number'
    && Number.isFinite(r.measuredTotalTokens)
    && r.measuredTotalTokens >= 0
  return {
    totalTokens: r.totalTokens,
    maxTokens: r.maxTokens,
    model: r.model,
    ...(r.autoCompactThreshold !== undefined ? { autoCompactThreshold: r.autoCompactThreshold } : {}),
    ...(measuredValid ? { measuredTotalTokens: r.measuredTotalTokens as number } : {}),
  }
}
export class SessionUsageCompactionCoordinator {
  private readonly deps: SessionUsageCompactionDeps
  private readonly historyCap: number
  private readonly auxUsage = new AuxUsageTracker()
  private autoCompactOperations = new WeakMap<Session, { promise: Promise<void>; hasLanded: () => boolean }>()
  private precomputedSummaries = new WeakMap<Session, PrecomputedCompactSummary>()
  private precomputeOperations = new WeakMap<Session, PrecomputeCompactOperation>()
  private precomputeFailures = new WeakMap<Session, number>()

  constructor(deps: SessionUsageCompactionDeps) {
    this.deps = deps
    this.historyCap = deps.historyCap
  }

  /** Shared tracker for provider/classifier/recap wiring at construction. */
  get auxUsageTracker(): AuxUsageTracker {
    return this.auxUsage
  }

  /** Clear one session's auxiliary usage counters (delete/clear/live teardown). */
  clearAuxUsage(id: string): void {
    this.auxUsage.clear(id)
  }

  /** Record a native /compact control request for the next idle settle. */
  requestManualCompact(id: string, instructions?: string): void {
    const s = this.host.getSession(id)
    if (s) s.runtime.compaction.manualCompactRequest = { instructions }
  }

  private get host(): SessionUsageCompactionHost {
    return this.deps.host
  }

  private get transcript(): SessionTranscriptCoordinator {
    return this.deps.getTranscript()
  }

  private get uploadStore(): UploadStore {
    return this.deps.getUploadStore()
  }

  /** Refresh native pressure before an idle dispatch. An in-flight post-turn
   *  compact is joined first, and operation identity is compared across the
   *  usage await so no stale snapshot can bypass compaction. The usage control
   *  call is authoritative and its errors surface to the sender; only the
   *  compact / summary stage is fail-open so a summarizer outage cannot eat
   *  user input. */
  async autoCompactBeforeSend(
    s: Session,
    lifecycle: { controller: AbortController },
  ): Promise<void> {
    if (!this.host.capsOf(s.meta.provider).hostDrivenAutoCompact || this.host.phaseOf(s) !== 'idle') return
    let joined: Promise<void> | undefined
    for (;;) {
      const inFlight = this.autoCompactOperations.get(s)
      if (inFlight !== undefined && inFlight.promise !== joined) {
        try {
          await inFlight.promise
        } catch (err) {
          log.warn(`[session ${s.meta.id}] auto-compact before send failed:`, err)
        }
        this.host.assertSendCurrent(s, lifecycle)
        joined = inFlight.promise
        continue
      }
      const operationBeforeUsage = this.autoCompactOperations.get(s)
      const raw = await this.contextUsage(s.meta.id)
      this.host.assertSendCurrent(s, lifecycle)
      // A post-turn trigger may have compacted while the control call was in
      // flight. Its raw snapshot is now stale even if the operation has already
      // settled, so join the latest handle and fetch pressure again.
      if (this.autoCompactOperations.get(s) !== operationBeforeUsage) continue
      const pressure = autoCompactPressureFromRaw(raw)
      try {
        const landed = await this.maybeAutoCompact(s, pressure)
        if (!landed) this.maybePrecomputeCompact(s, pressure)
      } catch (err) {
        log.warn(`[session ${s.meta.id}] auto-compact before send failed:`, err)
      }
      this.host.assertSendCurrent(s, lifecycle)
      return
    }
  }

  /** `/compact` — summarise the conversation, then continue in a fresh session
   *  seeded with the summary (CLI `/compact` semantics).
   *
   *  The SDK has no programmatic compact (auto-compact is CLI-internal), so we
   *  implement it as "summarise + clear-with-seed": summarize X's history via
   *  the LLM, spawn a fresh session Y carrying the same settings, seed Y with
   *  the hand-off summary (as a `shouldQuery:false` user message that merges
   *  into the next real turn), and detach X exactly like /clear. The client
   *  renders the synthetic compact divider + summary; the next user message
   *  continues the conversation with the summary in context.
   *
   *  Phase-guarded like recap auto-generation: unknown → 404, terminated →
   *  410, dormant → 412, working (in-flight turn / queued input / unanswered
   *  permission prompt / running background subagent) → 409. */
  async compact(id: string, opts?: { handoff?: boolean }): Promise<SessionInfo> {
    const s = this.host.requireSession(id)
    switch (this.host.phaseOf(s)) {
      case 'terminated':
        throw new HttpError(410, `session ${id} is terminated`)
      case 'dormant':
        throw new HttpError(412, `session ${id} is dormant; resume it before compacting`)
      case 'working':
        throw new HttpError(409, `session ${id} is working; retry when idle`)
    }
    // PreCompact BEFORE summarization (RS §13.3), same placement as the auto
    // path. A blocking hook aborts the manual compact with a user-facing 409
    // (the CLI throws before the summary request); exit-0 stdout shapes it.
    const pre = await this.preCompactDispatch(s, 'manual')
    if (pre.blockedBy !== undefined) {
      throw new HttpError(409, pre.blockedBy.trim() !== '' ? pre.blockedBy : 'compact blocked by PreCompact hook')
    }
    // Merged view — behavior parity with the old single mixed ring (the
    // summarizer always saw subagent tool frames; it still sees subagent
    // frames, including the now-forwarded text/thinking ones).
    const merged = this.mergedHistoryForCompaction(s)
    // Interactive /handoff: one controller owns both the cancel handle and
    // the deadline, and its presence on the session is the busy marker
    // (phaseOf → working, requireSendable → 409) so input cannot race the
    // seeded clear. The marker is released BEFORE doClear — the clear/spawn
    // tail is not cancellable. The plugin's automatic compact (no handoff
    // flag) rides a 60s host-RPC cap and the send-blocking native auto-compact
    // is fail-open, so both keep the auxiliary caller's short 30s default.
    const handoff = opts?.handoff === true ? new AbortController() : undefined
    let summary: string
    if (handoff) {
      s.runtime.compaction.handoffAbort = handoff
      const timer = setTimeout(
        () => handoff.abort(new HttpError(504, `handoff summary timed out after ${COMPACT_SUMMARY_TIMEOUT_MS / 60_000} minutes`)),
        COMPACT_SUMMARY_TIMEOUT_MS,
      )
      timer.unref?.()
      try {
        summary = await this.summarizeMergedForCompact(s, merged, handoff.signal, pre.instructions)
      } finally {
        clearTimeout(timer)
        s.runtime.compaction.handoffAbort = undefined
      }
    } else {
      summary = await this.summarizeMergedForCompact(s, merged, undefined, pre.instructions)
    }
    // No post-await phase re-check here: doClear owns that invariant (a
    // seeded clear 409s when input raced the summarize window) and runs it
    // under the op lock immediately before its drain — a check here would
    // leave a check-to-drain gap doClear's own guard closes.
    if (!summary) {
      // The idle-compact plugin's AUTOMATIC path may treat an empty history as
      // "nothing to keep" and fall through to a plain clear. /handoff cannot:
      // its contract is "summarize the conversation and continue in a fresh
      // session", and a silent bare clear would wipe X with no boundary and no
      // summary card. Refuse instead — the user can /clear explicitly.
      if (opts?.handoff === true) {
        throw new HttpError(422, 'nothing to summarize in this conversation')
      }
      log.info(`[session ${id}] compact: no compressible content, falling back to plain clear`)
      return this.host.clear(id)
    }
    log.info(`[session ${id}] compact: summarised ${merged.length} messages, seeding fresh session`)
    const attachments = s.services.handle.getAttachmentCatalog?.()
    return this.host.clear(id, { seedText: summary, handoff: opts?.handoff === true, attachments })
  }

  /** Abort an in-flight /handoff summarisation (POST /handoff/cancel).
   *  Returns true when the abort fired — the handoff POST rejects with the
   *  409 carried as the abort reason and X survives untouched. False when no
   *  summarize window is open: nothing in flight, a plugin-style compact, or
   *  already past it (the clear/spawn tail is not cancellable). Idempotent. */
  cancelHandoff(id: string): boolean {
    const s = this.host.getSession(id)
    if (!s?.runtime.compaction.handoffAbort) return false
    s.runtime.compaction.handoffAbort.abort(new HttpError(409, 'handoff cancelled'))
    return true
  }

  /** Seed a freshly-spawned session Y with a compact hand-off summary.
   *
   *  Two artifacts, both broadcast to Y's subscribers and appended to Y's
   *  history ring, in this exact order (the client computes `isCompactSummary`
   *  from the PREVIOUS transcript item, so the boundary MUST precede the
   *  summary):
   *
   *   1. A synthetic `system/compact_boundary` divider. Client-only — the SDK
   *      never sees it (the CLI emits its own boundary when IT compacts; here
   *      we fabricate one so the UI shows the familiar divider).
   *   2. A user-role summary carrying the LLM hand-off text, pushed to the SDK
   *      via `sendControlMessage` with `shouldQuery:false` — the SDK appends
   *      it to the transcript WITHOUT triggering an assistant turn and merges
   *      it into the next user message that does query. `isSynthetic: true`
   *      makes the client render it as a neutral card, not a "you" bubble.
   *
   *  The pump's drop-filter discards the seed's eventual text-only echo
   *  (`parent_tool_use_id === null`), so the ring holds exactly one copy. */
  async seedCompactSummary(
    sessionId: string,
    summary: string,
    handoff: boolean,
    attachments?: ProviderCompactSeed['attachments'],
  ): Promise<void> {
    const s = this.host.getSession(sessionId)
    if (!s || !s.runtime.turn.running) return
    const seedUuid = randomUUID()
    const timestamp = new Date().toISOString()
    const durableSeed = s.services.handle.seedCompactSummary
    if (durableSeed) {
      await durableSeed.call(s.services.handle, summary, {
        uuid: seedUuid,
        timestamp,
        attachments: attachments ?? [],
      })
    }

    // 1) Client-facing divider — never sent to the SDK. pre_tokens reflects
    //    the session's last-known context usage (or 0 before any snapshot).
    //    A user-invoked /handoff (handoff: true, from the route) gets trigger
    //    'manual' + the app-level `handoff` flag, which rides the JSON to the
    //    client (the SDK never sees this frame) so CompactBoundary renders
    //    its own identity. The idle-compact plugin's AUTOMATIC compaction
    //    (handoff: false, the default) keeps the pre-handoff shape: trigger
    //    'auto', no flag — an automatic compaction must not render as a
    //    user-invoked handoff.
    const boundary: SDKCompactBoundaryMessage & { handoff?: boolean } = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: randomUUID(),
      session_id: s.meta.id,
      ...(handoff ? { handoff: true } : {}),
      compact_metadata: {
        trigger: handoff ? 'manual' : 'auto',
        pre_tokens: s.runtime.usage.lastContextUsage?.totalTokens ?? 0,
      },
    }
    stampReceivedAt(boundary)
    pushBounded(s.runtime.transcript.history, boundary, this.historyCap)
    // Seq-assign the synthetic divider before broadcast (Task 3) — it is a
    // renderable system frame (compact_boundary) the client shows as a
    // top-level transcript row.
    this.transcript.recordTranscriptFor(s.meta.id, boundary)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(boundary) } catch { /* dropped */ }
    }

    // 2) User-role summary — seed the SDK (no turn) AND broadcast locally.
    // Native already persisted it through the durable barrier above.
    const control = s.services.handle.sendControlMessage
    if (!durableSeed && typeof control !== 'function') {
      throw new HttpError(501, `provider ${s.meta.provider} does not support compact seeding`)
    }
    const seed: SDKUserMessage & { isCompactSummary: true } = {
      type: 'user',
      message: { role: 'user', content: summary },
      parent_tool_use_id: null,
      isSynthetic: true,
      isCompactSummary: true,
      shouldQuery: false,
      uuid: seedUuid,
      session_id: s.meta.id,
    }
    if (!durableSeed) {
      control.call(s.services.handle, seed)
      // Dispatch ledger (spec §8.1 drain-preserve): a compact hand-off seed
      // riding the host input queue is preserved by a rebuild quiesce and
      // replayed via sendControlMessage BEFORE its dependent user turn.
      const ledger = (s.runtime.dispatch.dispatchLedger ??= new Map())
      ledger.set(seedUuid, { kind: 'control', dispatchOrdinal: this.transcript.writerFor(s.meta.id).nextDispatchOrdinal(), payload: seed })
    }
    stampReceivedAt(seed)
    pushBounded(s.runtime.transcript.history, seed, this.historyCap)
    // Seq-assign the hand-off seed before broadcast (Task 3).
    this.transcript.recordTranscriptFor(s.meta.id, seed)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(seed) } catch { /* dropped */ }
    }
    this.host.touchMeta(s) // restart the idle clock on Y
  }

  /** Native auto-compact (P1.1): when an IDLE session has crossed its
   *  auto-compact window, summarize the conversation and swap the model
   *  history IN PLACE — same session id, append-only `session/compact`
   *  boundary, no fresh subprocess. Replaces the CLI's own compaction for the
   *  native provider, whose transcript lives in the host log rather than a
   *  CLI-managed JSONL.
   *
   *  Fire-and-forget from `onTurnSettling` (via setImmediate, so the pump has
   *  already cleared `turnActive` / decremented `pendingTurns`), or awaited
   *  before an idle native dispatch with freshly fetched raw pressure. Raw
   *  pressure may exceed the new model window after a down-switch; it does not
   *  pass through the UI snapshot parser. Every guard is a cheap early return:
   *  config off, provider without the capability, not idle, or a prior trigger
   *  still in flight. The provider is the single writer of the effective
   *  threshold (pin-aware for native); the manager falls back to the legacy
   *  ratio only when the provider reports none, and zero disables proactive
   *  compaction. After the summary await the identity +
   *  phase are re-checked — a user turn can start during the LLM round-trip,
   *  and the provider refuses a compact while a turn is in flight or input is
   *  queued. `autoCompacting` is released in `finally` on every path.
   *
   *  Compact is an APPEND, not a universe reset (retain-history design): the
   *  provider appends its durable marker and swaps its model history, then the
   *  manager appends the client-facing divider + summary to the ring and the
   *  SAME seq space. The pre-compact conversation stays visible (scrollback,
   *  reopen, resume, fork, search), matching the claude provider's compact
   *  presentation; only the model's context floors at the marker. No reset
   *  journal, no generation bump, no sidecar deletion, no `session-cleared`.
   *  The cached context usage IS cleared so a turn that settles without a
   *  fresh usage payload cannot re-trigger on the stale pre-compact high; the
   *  compact tail immediately fires a reconcile probe whose priced answer
   *  refreshes the ContextBar and restores the cached window/model.
   *  Crash safety rides the append-only log: the reader synthesizes the marker
   *  from the provider's `session/compact` event if the manager frames never
   *  landed. Legacy compact-reset journals are still recovered at startup
   *  (`recoverResetJournal`) for sessions compacted under the old design. */
  async maybeAutoCompact(s: Session, pressure?: AutoCompactPressure | null): Promise<boolean> {
    if (!defaultConfig.nativeAutoCompact) return false
    // Degraded fence (spec §10): a degraded holder accepts no durable append,
    // so compacting would append the provider marker + ring frames with no seq
    // rows. A degraded session compacts only after recovery lifts the fence.
    if (this.transcript.isDegradedSync(s.meta.id)) return false
    const compactInPlace = s.services.handle.compactInPlace
    if (!compactInPlace) return false
    if (this.host.phaseOf(s) !== 'idle') return false
    if (s.runtime.compaction.autoCompacting) return false
    s.runtime.compaction.autoCompacting = true
    return this.trackAutoCompact(s, this.runAutoCompact(s, pressure, compactInPlace))
  }

  /** Start a background summary when the session is within the precompute
   *  lead of its auto-compact threshold. Held, never applied immediately: the
   *  summary is swapped in only when compaction actually runs. Never awaits and
   *  never throws; failures are counted and capped. */
  maybePrecomputeCompact(s: Session, pressure?: AutoCompactPressure | null): void {
    if (!defaultConfig.nativeAutoCompact || !defaultConfig.nativeAutoCompactBackground) return
    const leadConfig = defaultConfig.nativeAutoCompactPrecomputeLeadTokens
    if (leadConfig <= 0) return
    if (this.transcript.isDegradedSync(s.meta.id)) return
    if (this.host.phaseOf(s) !== 'idle') return
    if (s.runtime.compaction.autoCompacting || s.runtime.compaction.manualCompactRequest) return
    if (!this.host.isCurrentSession(s)) return
    if ((this.precomputeFailures.get(s) ?? 0) >= PRECOMPUTE_MAX_FAILURES) return
    if (this.precomputeOperations.has(s)) return
    const usage = pressure ?? this.getCachedContextUsage(s.meta.id) ?? s.runtime.usage.lastContextUsage
    if (!usage) return
    const { threshold, measured } = compactPressureNumbers(usage)
    if (threshold <= 0 || measured >= threshold) return
    const lead = Math.min(leadConfig, Math.floor(threshold / 2))
    if (lead <= 0 || measured < threshold - lead) return
    const span = s.services.handle.getCompactionInput?.()
    if (!span || span.length === 0) return
    const existing = this.precomputedSummaries.get(s)
    if (existing) {
      const currentKeys = fingerprintCompactMessages(span)
      if (this.prefixMatches(currentKeys, existing.prefixKeys)) return
      this.precomputedSummaries.delete(s)
    }
    const split = selectCompactTail(span, defaultConfig.nativeAutoCompactKeepTokens)
    const prefix = span.slice(0, split.tailStart)
    if (prefix.length === 0) return
    const prefixKeys = fingerprintCompactMessages(prefix)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), COMPACT_BACKGROUND_TIMEOUT_MS)
    timer.unref?.()
    const operation: PrecomputeCompactOperation = {
      controller,
      prefixKeys,
      settled: false,
      cancelled: false,
      promise: Promise.resolve(null),
    }
    operation.promise = (async () => {
      try {
        const summary = await this.summarizeMergedForCompact(s, prefix, controller.signal)
        if (!summary) {
          if (!operation.cancelled) this.precomputeFailures.set(s, (this.precomputeFailures.get(s) ?? 0) + 1)
          return null
        }
        if (controller.signal.aborted) {
          // Timed out while the request was in flight: count it so a hanging
          // summarizer cannot re-run on every settle forever.
          if (!operation.cancelled) this.precomputeFailures.set(s, (this.precomputeFailures.get(s) ?? 0) + 1)
          return null
        }
        if (!this.host.isCurrentSession(s) || this.precomputeOperations.get(s) !== operation) return null
        this.precomputedSummaries.set(s, { summary, prefixKeys, createdAt: Date.now() })
        this.precomputeFailures.delete(s)
        return summary
      } catch (err) {
        if (!operation.cancelled) {
          this.precomputeFailures.set(s, (this.precomputeFailures.get(s) ?? 0) + 1)
          log.warn(`[session ${s.meta.id}] background compact summary failed:`, err)
        }
        return null
      } finally {
        clearTimeout(timer)
        operation.settled = true
        if (this.precomputeOperations.get(s) === operation) this.precomputeOperations.delete(s)
      }
    })()
    this.precomputeOperations.set(s, operation)
  }

  /** Abort and drop any background summary / in-flight precompute for `s`. */
  cancelPrecomputed(s: Session): void {
    const op = this.precomputeOperations.get(s)
    if (op) op.cancelled = true
    op?.controller.abort()
    this.precomputeOperations.delete(s)
    this.precomputedSummaries.delete(s)
  }

  private prefixMatches(currentKeys: readonly string[], prefixKeys: readonly string[]): boolean {
    if (prefixKeys.length === 0 || currentKeys.length < prefixKeys.length) return false
    for (let i = 0; i < prefixKeys.length; i++) {
      if (currentKeys[i] !== prefixKeys[i]) return false
    }
    return true
  }

  /** Use a valid held summary for this compaction, or undefined to summarize
   *  synchronously. Awaits an in-flight summary whose prefix still matches. */
  private async consumePrecomputedSummary(
    s: Session,
    opts: { span: SDKMessage[]; instructions?: string; budget: number },
  ): Promise<{ summary: string; recentText?: string } | undefined> {
    const op = this.precomputeOperations.get(s)
    if (opts.instructions) {
      if (op || this.precomputedSummaries.has(s)) this.cancelPrecomputed(s)
      return undefined
    }
    const spanKeys = fingerprintCompactMessages(opts.span)
    if (op && !op.settled) {
      if (!this.prefixMatches(spanKeys, op.prefixKeys)) {
        this.cancelPrecomputed(s)
        return undefined
      }
      await op.promise
    } else if (op) {
      this.precomputeOperations.delete(s)
    }
    const held = this.precomputedSummaries.get(s)
    if (!held) return undefined
    this.precomputedSummaries.delete(s)
    if (!this.prefixMatches(spanKeys, held.prefixKeys)) {
      log.info(`[session ${s.meta.id}] background compact summary discarded: history changed`)
      return undefined
    }
    const tail = opts.span.slice(held.prefixKeys.length)
    const recentText = tail.length > 0 ? serializeRecentContext(tail) : undefined
    if (recentText) {
      if (opts.budget <= 0) {
        log.info(`[session ${s.meta.id}] background compact summary discarded: compact budget unknown`)
        return undefined
      }
      const tailLimit = Math.floor(opts.budget * PRECOMPUTED_TAIL_SHARE)
      if (estimateText(recentText) > tailLimit) {
        log.info(`[session ${s.meta.id}] background compact summary discarded: tail too long`)
        return undefined
      }
    }
    log.info(`[session ${s.meta.id}] using background compact summary (age ${Date.now() - held.createdAt}ms)`)
    return { summary: held.summary, ...(recentText ? { recentText } : {}) }
  }

  /** Register a running auto-compact operation (idle auto, manual, or
   *  mid-turn): record its landed outcome and clear `autoCompacting` in
   *  finally, so a mid-turn join can trust the outcome even after settlement
   *  and `autoCompactBeforeSend` can re-loop on operation identity. */
  private trackAutoCompact(s: Session, operation: Promise<boolean>): Promise<boolean> {
    let landed = false
    const settled = operation.then((result) => {
      landed = result
      return result
    })
    const tracked = settled.finally(() => {
      s.runtime.compaction.autoCompacting = false
    })
    // Handle the rejection on the stored completion so an unjoined failure is
    // not an unhandled rejection; joiners still observe it through `promise`.
    const completion = tracked.then(() => undefined)
    completion.catch(() => {})
    this.autoCompactOperations.set(s, { promise: completion, hasLanded: () => landed })
    return tracked
  }

  /** PreCompact host seam (RS §13.3): dispatch BEFORE summarization so an exit-0
   *  hook's plain stdout shapes the summary (merged custom instructions) and an
   *  exit-2 / decision:block aborts the compaction before any LLM round or
   *  journal prepare. Returns `blockedBy` (the block reason, possibly empty)
   *  when a hook blocked, otherwise the merged `instructions` (undefined when no
   *  hook contributed). Providers without a host-side hook engine (claude — the
   *  CLI fires its own compact hooks) omit dispatchHook, so this is a no-op that
   *  never blocks. The matcher target is `trigger` (RS §3). */
  private async preCompactDispatch(s: Session, trigger: 'auto' | 'manual', customInstructions?: string): Promise<{ instructions?: string; blockedBy?: string }> {
    const dispatchHook = s.services.handle.dispatchHook
    if (!dispatchHook) return {}
    const decision = await dispatchHook.call(s.services.handle, 'PreCompact', {
      session_id: s.meta.id,
      cwd: s.meta.cwd,
      hook_event_name: 'PreCompact',
      trigger,
      // CLI parity: the hook sees the user's `/compact` focus instructions
      // (null when none — auto path and bare /compact alike).
      custom_instructions: customInstructions ?? null,
    })
    if (decision.action === 'block') {
      const reason = decision.block?.reason ?? ''
      log.info(`[session ${s.meta.id}] ${trigger} compact blocked by PreCompact hook: ${reason}`)
      return { blockedBy: reason }
    }
    return { instructions: decision.customInstructions }
  }

  private async runAutoCompact(
    s: Session,
    pressure: AutoCompactPressure | null | undefined,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
  ): Promise<boolean> {
    const usage = pressure === undefined
      ? this.getCachedContextUsage(s.meta.id) ?? s.runtime.usage.lastContextUsage
      : pressure
    if (!usage) return false
    const { threshold, measured } = compactPressureNumbers(usage)
    // Gate on the MEASURED prompt tokens, never the priced total: the fixed
    // sections an estimate must include (system prompt, tool schemas, memory)
    // are exactly what compaction cannot remove, so pricing them would make
    // an over-pinned session re-trigger forever — one summary round-trip per
    // turn, with nothing left to compact. Providers that report a priced
    // total say so via measuredTotalTokens.
    if (threshold <= 0 || measured < threshold) return false
    return this.runInPlaceCompact(s, compactInPlace, measured, 'auto', threshold)
  }

  /** User-invoked `/compact` (the native control turn's recorded request).
   *  The SAME in-place flow as auto-compact — summarize + compactInPlace +
   *  appended divider/summary, same session id, history retained — minus the
   *  pressure gate and the nativeAutoCompact policy toggle: an explicit user
   *  request compacts regardless of context fullness. The idle/degraded/
   *  in-flight guards are identical to maybeAutoCompact's. DEFER-CONSUME: the
   *  request is read from `s.manualCompactRequest` and cleared only when
   *  compaction actually starts; a busy-guard skip (e.g. input queued behind the
   *  control turn keeps the session working) leaves it pending so the next idle
   *  settle retries it — the user's typed focus instructions survive the common
   *  busy case. interrupt() clears the request (user cancel). Residuals: a
   *  post-start abort (post-summarize phase recheck / summarize failure / hook
   *  block) consumes the request without retry, and the retry fires only at a
   *  turn settle, so a non-turn idle transition (terminal exit) does not retry. */
  async runManualCompact(s: Session): Promise<void> {
    const request = s.runtime.compaction.manualCompactRequest
    if (!request) return
    if (!this.host.isCurrentSession(s)) return
    if (this.transcript.isDegradedSync(s.meta.id)) return
    const compactInPlace = s.services.handle.compactInPlace
    if (!compactInPlace) return
    if (this.host.phaseOf(s) !== 'idle') return
    if (s.runtime.compaction.autoCompacting) return
    s.runtime.compaction.manualCompactRequest = undefined
    s.runtime.compaction.autoCompacting = true
    return this.trackAutoCompact(s, this.runInPlaceCompact(
      s, compactInPlace, s.runtime.usage.lastContextUsage?.totalTokens ?? 0, 'manual', undefined, request.instructions,
    )).then(() => undefined)
  }

  /** Set the live-only `compacting` flag and broadcast a session update on a
   *  real change. The single writer for the host-driven compaction paths:
   *  runInPlaceCompact (idle auto / idle manual / mid-turn) and
   *  compactDuringTurn's join window. Broadcasts only when the session is
   *  still in the live map (a session removed mid-compact has no listeners). */
  private setCompacting(s: Session, value: boolean | undefined): void {
    if (s.runtime.compaction.compacting === value) return
    s.runtime.compaction.compacting = value
    if (this.host.isCurrentSession(s)) {
      this.host.broadcastSessionUpdate(s)
    }
  }

  /** The shared in-place compaction tail (auto AND manual, idle OR mid-turn):
   *  summarize the authoritative model history (or the capped ring-slice
   *  fallback), re-check identity + guards after the LLM round-trip, then the
   *  provider compact + the appended client-facing frames. Returns true only
   *  when compaction actually landed (the mid-turn loop uses the result to
   *  decide whether to retry). Compact is an APPEND, not a universe reset —
   *  see maybeAutoCompact's doc for the retain-history contract.
   *
   *  Sets `s.runtime.compaction.compacting` for the whole host work window
   *  (and clears it in finally) unless the caller already owns the flag — the
   *  mid-turn path sets it around its join wait so the WorkingBubble stays in
   *  "Recap…" without a false→true flicker between joining and starting. The
   *  idle paths (auto post-settle / pre-send, manual /compact) rely on this
   *  tail so the WorkingBubble stays mounted while the summary is produced
   *  after the turn already settled. Background precompute never sets it. */
  private async runInPlaceCompact(
    s: Session,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
    preTokens: number,
    trigger: 'auto' | 'manual',
    threshold?: number,
    focusInstructions?: string,
    opts?: { mode?: 'idle' | 'turn'; signal?: AbortSignal },
  ): Promise<boolean> {
    const turnMode = opts?.mode === 'turn'
    const ownsCompacting = s.runtime.compaction.compacting !== true
    if (ownsCompacting) this.setCompacting(s, true)
    try {
      return await this.runInPlaceCompactBody(
        s, compactInPlace, preTokens, trigger, threshold, focusInstructions, turnMode, opts?.signal,
      )
    } finally {
      if (ownsCompacting) this.setCompacting(s, undefined)
    }
  }

  private async runInPlaceCompactBody(
    s: Session,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
    preTokens: number,
    trigger: 'auto' | 'manual',
    threshold: number | undefined,
    focusInstructions: string | undefined,
    turnMode: boolean,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    // PreCompact BEFORE summarization (RS §13.3): exit-0 stdout shapes the
    // summary (merged custom instructions); exit-2 / decision:block aborts
    // here, before the LLM round. Both triggers ride this shared tail — the
    // pressure-gated auto path and the native /compact control action — so
    // the hook sees the real trigger and a block aborts either compact. The
    // hook payload carries the user's focus instructions (CLI parity), and
    // the summarizer receives them merged Ryt-style: user text first, hook
    // exit-0 stdout appended after.
    const pre = await this.preCompactDispatch(s, trigger, focusInstructions)
    if (pre.blockedBy !== undefined) return false
    // Authoritative input first: the provider's model history. An idle compact
    // reads the uncapped log replay (getCompactionInput — native), already
    // floored at the last compact; a mid-turn compact reads the LIVE in-memory
    // history (getLiveCompactionInput), which also carries live-only context
    // the replay omits. Both exclude sidechain internals (subagent RESULTS
    // remain as main-history tool_results), so ring eviction can never starve
    // the summarizer. Providers without these methods fall back to the capped
    // ring slice (ringSliceForCompact), preserving today's behavior.
    let span: SDKMessage[]
    let revision: number | undefined
    if (turnMode) {
      // Mid-turn compaction requires the live-history input and its revision
      // guard (native implements both); fail closed otherwise.
      revision = s.services.handle.getCompactionInputRevision?.()
      const liveInput = s.services.handle.getLiveCompactionInput?.()
      if (revision === undefined || liveInput === undefined) return false
      span = liveInput
    } else {
      span = s.services.handle.getCompactionInput?.() ?? this.ringSliceForCompact(s)
    }
    const mergedInstructions = mergeCompactInstructions(focusInstructions, pre.instructions)
    // Manual compacts carry no threshold: measure against the cached MEASURED
    // prompt tokens (never the priced total) for the tail-share check.
    const cachedUsage = this.getCachedContextUsage(s.meta.id) ?? s.runtime.usage.lastContextUsage
    const compactBudget = threshold ?? (cachedUsage ? compactPressureNumbers(cachedUsage).measured : preTokens)
    const reused = await this.consumePrecomputedSummary(s, {
      span,
      instructions: mergedInstructions,
      budget: compactBudget,
    })
    let summary: string
    let recentText: string | undefined
    if (reused) {
      summary = reused.summary
      recentText = reused.recentText
    } else {
      // Retain the newest whole messages within the keep budget as a verbatim
      // `<recent-context>` tail; summarize only the prefix before it so the
      // tail is not duplicated into the summary.
      const split = selectCompactTail(span, defaultConfig.nativeAutoCompactKeepTokens)
      const summaryInput = split.tailStart < span.length ? span.slice(0, split.tailStart) : span
      recentText = split.recentText
      summary = await this.summarizeMergedForCompact(s, summaryInput, signal, mergedInstructions)
    }
    if (!summary) return false
    // A user turn (or a load/clear/delete) can win the summarization window.
    // Idle compacts re-check identity + idle phase; mid-turn compacts re-check
    // identity, the turn signal, and that the live history did not move.
    if (!this.host.isCurrentSession(s)) return false
    if (turnMode) {
      if (signal?.aborted) return false
      if (s.services.handle.getCompactionInputRevision?.() !== revision) return false
    } else if (this.host.phaseOf(s) !== 'idle') return false
    const uuid = randomUUID()
    // D8: one summary identity for both halves — the provider persists it on
    // the session/compact event (the reader synthesizes the disk summary with
    // it) and the live summary frame carries it, so a restart dedupes to one
    // card instead of appending the disk summary as a second copy.
    const summaryUuid = randomUUID()
    const timestamp = new Date().toISOString()
    await compactInPlace.call(s.services.handle, summary, {
      uuid,
      timestamp,
      summaryUuid,
      trigger,
      ...(recentText ? { recentText } : {}),
    })
    this.precomputeFailures.delete(s)
    // Append, not reset: the provider swapped its model history and appended
    // its durable marker; the ring, seq space and app sidecars keep the
    // pre-compact conversation, and the boundary + summary append normally.
    // Clearing the cached usage prevents a turn that settles without a fresh
    // usage payload from re-triggering on the stale pre-compact high.
    s.runtime.usage.lastContextUsage = undefined
    this.pushCompactFrames(s, summary, uuid, timestamp, preTokens, summaryUuid, trigger)
    // The cleared snapshot also carried the window/model the pump's mid-turn
    // assistant derivation needs (liteContextUsageFromAssistant returns null
    // without cached.maxTokens), so leaving it empty froze the ContextBar on
    // the pre-compact high until a later result/probe. Reconcile right away:
    // the provider answers with its post-compact priced total and native
    // marks measuredTotalTokens=0, so the measured-lens auto-compact gate
    // cannot re-trigger on that priced total; the bar refreshes and the
    // cached window returns for mid-turn assistant-frame updates.
    this.reconcileContextUsage(s)
    log.info(
      `[session ${s.meta.id}] ${trigger === 'manual' ? 'manual compact' : 'auto-compact'}: appended compact marker, history retained ` +
      `(pre_tokens=${preTokens}${threshold !== undefined ? `, threshold=${threshold}` : ''})`,
    )
    return true
  }

  /** Host-bound mid-turn compaction (native loop round boundary). Shares the
   *  in-place flow with the idle paths but runs while the turn is live: the
   *  loop awaits it with the shared history quiescent, so no idle-phase
   *  recheck applies — only session identity, the turn AbortSignal, and the
   *  live-history revision. Fail-open: every failure logs and returns false so
   *  the loop keeps its original error/flow. Serialized against idle compactions
   *  through autoCompacting/autoCompactOperations; shows the working bubble's
   *  "Recap…" state via `s.runtime.compaction.compacting` while the host work
   *  runs. */
  async compactDuringTurn(
    id: string,
    req: {
      trigger: 'pressure' | 'context-overflow'
      signal: AbortSignal
      pressure?: { totalTokens: number; maxTokens: number; threshold: number; model: string }
    },
  ): Promise<boolean> {
    if (!defaultConfig.nativeAutoCompact) return false
    if (req.trigger === 'context-overflow' && defaultConfig.nativeAutoCompactOverflowRetries <= 0) return false
    if (req.signal.aborted) return false
    const s = this.host.getSession(id)
    if (!s) return false
    // Degraded fence (spec §10): no durable append is accepted here.
    if (this.transcript.isDegradedSync(s.meta.id)) return false
    const compactInPlace = s.services.handle.compactInPlace
    if (!compactInPlace) return false
    // Turn-mode compaction requires the live-history input and its revision
    // guard (native implements both); fail closed otherwise.
    if (!s.services.handle.getCompactionInputRevision || !s.services.handle.getLiveCompactionInput) return false
    const wasCompacting = s.runtime.compaction.compacting === true
    if (!wasCompacting) this.setCompacting(s, true)
    try {
      // Join any in-flight idle compaction instead of racing its history
      // splice. If it landed while we waited, the splice itself is the success
      // signal (an overflow retry continues from it, pressure re-measures next
      // round). Otherwise start our own compaction: an idle op may have skipped
      // precisely because this turn already made the session non-idle.
      if (s.runtime.compaction.autoCompacting) {
        const inFlight = this.autoCompactOperations.get(s)
        if (inFlight !== undefined) {
          try {
            await inFlight.promise
          } catch (err) {
            log.warn(`[session ${s.meta.id}] joined auto-compact failed:`, err)
          }
          if (req.signal.aborted || !this.host.isCurrentSession(s)) return false
          // The joined operation records its own outcome, so a splice that
          // landed before this join was requested still counts as success.
          if (inFlight.hasLanded()) return true
        }
        if (s.runtime.compaction.autoCompacting) return false
      }
      s.runtime.compaction.autoCompacting = true
      const preTokens = req.pressure?.totalTokens ?? s.runtime.usage.lastContextUsage?.totalTokens ?? 0
      const threshold = req.trigger === 'pressure' ? req.pressure?.threshold : undefined
      const operation = this.runInPlaceCompact(
        s, compactInPlace, preTokens, 'auto', threshold, undefined, { mode: 'turn', signal: req.signal },
      ).catch((err) => {
        log.warn(`[session ${s.meta.id}] in-turn compaction failed:`, err)
        return false
      })
      return await this.trackAutoCompact(s, operation)
    } finally {
      if (!wasCompacting) this.setCompacting(s, undefined)
    }
  }

  /** Fallback summarizer input for providers without an authoritative model
   *  history (getCompactionInput): the capped merged ring floored at the last
   *  compact boundary. D6 local floor — the ring RETAINS pre-compact history,
   *  so the summarizer must see only what the model still sees (the span after
   *  the last boundary, headed by the previous summary, which is part of the
   *  model's post-compact context). Local to the in-place path (auto AND manual
   *  share the retain semantics): the shared mergedHistoryForCompaction also
   *  feeds /handoff + plugin-compact (incl. claude), whose input must stay the
   *  full merged ring. Backward loop — repo lib is ES2022 (no
   *  Array.findLastIndex). */
  private ringSliceForCompact(s: Session): SDKMessage[] {
    const merged = this.mergedHistoryForCompaction(s)
    let lastBoundary = -1
    for (let i = merged.length - 1; i >= 0; i--) {
      const m = merged[i]
      if (m.type === 'system' && m.subtype === 'compact_boundary') { lastBoundary = i; break }
    }
    return lastBoundary >= 0 ? merged.slice(lastBoundary + 1) : merged
  }

  /** Push the client-facing half of an in-place compact (auto or manual): the
   *  synthetic `system/compact_boundary` divider followed by the user-role
   *  summary, APPENDED to the retained ring + seq space (no reset). Push-only —
   *  unlike `seedCompactSummary` this must NOT call `sendControlMessage`: the
   *  provider's `compactInPlace` already replaced its model history, so the
   *  summary is UI/ring content only. The boundary MUST precede the summary
   *  (the client derives `isCompactSummary` from the previous transcript item).
   *  `uuid` is the provider log's compact-event uuid so the frame and the
   *  durable boundary share an identity; `summaryUuid` is the summary's own
   *  identity, persisted on the same event so the disk-synthesized summary
   *  dedupes to this exact frame on restart (D8). `trigger` rides
   *  compact_metadata so a user-invoked /compact renders its own identity. */
  private pushCompactFrames(
    s: Session,
    summary: string,
    uuid: ReturnType<typeof randomUUID>,
    timestamp: string,
    preTokens: number,
    summaryUuid: ReturnType<typeof randomUUID>,
    trigger: 'auto' | 'manual',
  ): void {
    const boundary: SDKCompactBoundaryMessage = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid,
      session_id: s.meta.id,
      compact_metadata: {
        trigger,
        pre_tokens: preTokens,
      },
    }
    stampReceivedAt(boundary)
    pushBounded(s.runtime.transcript.history, boundary, this.historyCap)
    this.transcript.recordTranscriptFor(s.meta.id, boundary)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(boundary) } catch { /* dropped */ }
    }

    const seed: SDKUserMessage & { isCompactSummary: true } = {
      type: 'user',
      message: { role: 'user', content: summary },
      parent_tool_use_id: null,
      isSynthetic: true,
      isCompactSummary: true,
      shouldQuery: false,
      uuid: summaryUuid,
      session_id: s.meta.id,
    }
    stampReceivedAt(seed)
    pushBounded(s.runtime.transcript.history, seed, this.historyCap)
    this.transcript.recordTranscriptFor(s.meta.id, seed)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(seed) } catch { /* dropped */ }
    }
    this.host.touchMeta(s)
    log.info(`[session ${s.meta.id}] ${trigger === 'manual' ? 'manual compact' : 'auto-compact'}: pushed compact frames at ${timestamp}`)
  }

  /** `contextUsage()` calls requireLive() and throws for a dormant or
   *  terminated session. Inspecting one is normal, so the debug snapshot
   *  reports null instead of failing the whole call. */
  async contextUsageOrNull(id: string): Promise<unknown | null> {
    try {
      return await this.contextUsage(id)
    } catch (e) {
      if (e instanceof HttpError) {
        log.debug(`[session ${id}] contextUsage unavailable: ${e.message}`)
        return null
      }
      throw e
    }
  }

  async contextUsage(id: string) {
    const s = this.host.requireLive(id)
    const fn = this.host.requireHandleMethod<() => Promise<unknown>>(
      s,
      'getContextUsage',
      'context usage',
      'supportsContextUsage',
    )
    const raw = await this.host.timeSdkControl(id, 'getContextUsage', fn)
    // Harvest the CLI's own auto-compact numbers on the way past. This response
    // is the only place the SDK exposes them, and the ContextBar otherwise
    // renders a local replica of a CLI-internal formula. Caching them here
    // means every caller of this endpoint (SettingsPanel's breakdown, the
    // post-pin probe) silently upgrades the live bar to the real threshold.
    const facts = parseSdkAutoCompactFacts(raw)
    if (facts) applySdkAutoCompactFacts(s, facts)
    // Surface the CLI's on/off as `autoCompactEnabled` (our ContextUsage key).
    // The raw SDK field is `isAutoCompactEnabled`; clients merging this
    // detailed payload with the live lite snapshot need the mapped name so the
    // first paint of the orb popover / settings Context tab already knows.
    // Read the boolean straight off the payload — parseSdkAutoCompactFacts is
    // model-gated and would drop a model-less response's answer.
    const rawEnabled = (raw as { isAutoCompactEnabled?: unknown } | null | undefined)
      ?.isAutoCompactEnabled
    if (typeof rawEnabled !== 'boolean') return raw
    return { ...(raw as Record<string, unknown>), autoCompactEnabled: rawEnabled }
  }

  /** Wire-order raw context index for the Context tab's Raw inspector. */
  async contextUsageRaw(id: string, opts?: { includePrompt?: boolean }) {
    const s = this.host.requireLive(id)
    const fn = this.host.requireHandleMethod<(opts?: { includePrompt?: boolean }) => Promise<unknown>>(
      s,
      'getContextUsageRaw',
      'raw context index',
    )
    return this.host.timeSdkControl(id, 'getContextUsageRaw', () => fn(opts))
  }

  /** Resolve one raw context reference to its bounded text/previews. */
  async contextUsagePart(id: string, ref: unknown) {
    const s = this.host.requireLive(id)
    const fn = this.host.requireHandleMethod<(ref: unknown) => Promise<unknown>>(
      s,
      'getContextUsagePart',
      'raw context part',
    )
    return this.host.timeSdkControl(id, 'getContextUsagePart', () => fn(ref))
  }

  /** Fire-and-forget getContextUsage() that REPLACES the pump-derived
   *  context snapshot with the CLI's OWN accounting, fired by the pump after
   *  every non-empty result whose derivation failed (see
   *  PumpDeps.reconcileContextUsage) — primarily the aggregate-reporting
   *  wire, where this probe is the bar's only source. The manager also fires
   *  it right after an in-place compact (runInPlaceCompact) to refresh the
   *  post-compact snapshot and restore the cached window/model the pump's
   *  mid-turn assistant derivation needs.
   *
   *  Why: on aggregate-reporting backends (SDK 0.3.278 + e.g. mify proxies)
   *  a result's top-level `usage` is the turn's BILLING SUM across all API
   *  calls, and the pump's mid-turn assistant correction path cannot be
   *  trusted there — depending on the proxy the stream assistant messages
   *  carry no `message.usage` at all, or only the partial message_start usage
   *  (a non-zero input_tokens with no cache buckets) that under-reports the
   *  prompt. Deriving from the result would put an inflated reading on the bar
   *  (99.5% vs the CLI's 16% on a real session), so the derivation refuses the
   *  wire and this probe feeds it instead. The pump also latches
   *  Session.aggregateUsageWire from the first real such result to disable the
   *  partial assistant derivation mid-turn (see session-pump.ts).
   *
   *  Unlike the zero-turn seed probe this deliberately does NOT skip while
   *  pendingTurns > 0: queued-input sessions flow from turn to turn without
   *  ever going idle, so a pendingTurns guard would starve the correction
   *  forever — the exact scenario it exists for. Control requests do get
   *  answered mid-turn (interrupt/setModel rely on it); the response may be
   *  slower, which the staleness guard below makes safe. Every failure is
   *  swallowed to debug — the pump-derived snapshot stays as the fallback,
   *  which is the pre-fix behaviour.
   *
   *  `timeoutMs` exists for tests only (the default is 10s); it overrides how
   *  long the probe may take before giving up. */
  reconcileContextUsage(s: Session, timeoutMs?: number, rearmDepth = 0): void {
    // Staleness capture: the correction may only land on the snapshot this
    // probe was fired FOR. A control response has no SDK-side timeout, so a
    // slow one can arrive after turn N+1's own (fresher — even if aggregate)
    // snapshot replaced the cache; applying then would drag the bar
    // backwards. Identity works because applyContextUsage always REPLACES
    // the object. On a skip, the re-arm below re-fires against the newest.
    const lastAtFire = s.runtime.usage.lastContextUsage
    let stale = false
    this.fireContextUsageProbe(s, {
      flag: 'contextUsageProbeInFlight',
      timeoutMs,
      label: 'context-usage reconcile probe',
      onResolved: (raw) => {
        if (s.runtime.usage.lastContextUsage !== lastAtFire) {
          // A newer snapshot landed while this probe was in flight (a
          // hybrid wire whose assistant frames carry usage, a resume
          // re-seed, an assistant-derived update). Mark stale — the re-arm
          // below runs after the flag releases — because applying would
          // drag the bar backwards. Capped at MAX_RECONCILE_REARMS per
          // fired probe so a snapshot that keeps churning cannot loop
          // control requests indefinitely.
          stale = true
          return
        }
        const corrected = liteContextUsageFromSdkUsage(raw, s.runtime.usage.lastContextUsage)
        if (corrected) {
          const last = s.runtime.usage.lastContextUsage
          // No-churn: an identical reading (same totals, window, model,
          // threshold) replaces the object and re-broadcasts for nothing —
          // steady-state turns that only consumed cache reads hit this
          // every turn. Identity still matters for the staleness capture
          // above, so a real change replaces; equality skips.
          if (
            last
            && !last.degraded
            && last.totalTokens === corrected.totalTokens
            && last.maxTokens === corrected.maxTokens
            && last.model === corrected.model
            && last.autoCompactThreshold === corrected.autoCompactThreshold
            && last.autoCompactEnabled === corrected.autoCompactEnabled
          ) {
            return
          }
          applyContextUsage(s, corrected)
        }
        // The same response also carries the CLI's auto-compact facts.
        // Fold when it reports a threshold OR an enabled bit (shared rule —
        // see foldSdkAutoCompactFacts). Runs after the correction so the
        // fold lands on the corrected snapshot.
        this.foldSdkAutoCompactFacts(s, raw)
      },
      onSettled: () => {
        if (!stale) return
        if (rearmDepth >= MAX_RECONCILE_REARMS) {
          log.debug(
            `[session ${s.meta.id}] context-usage reconcile re-arm cap (${rearmDepth}) hit — waiting for the next result`,
          )
          return
        }
        log.debug(
          `[session ${s.meta.id}] context-usage reconcile skipped (newer snapshot in flight) — re-arming against it`,
        )
        this.reconcileContextUsage(s, timeoutMs, rearmDepth + 1)
      },
    })
  }

  /** Fire-and-forget getContextUsage() that seeds the FIRST context snapshot
   *  for a session with an empty cache. Three triggers funnel into this one
   *  method: spawn completion (SessionManager's spawned path), the pump's
   *  init handshake (PumpDeps.seedContextUsage — a retry when the spawn-time
   *  probe timed out; on slow-init backends init lands after the cooldown
   *  window, which is exactly where this retry matters), and a client
   *  subscribing while the cache is empty (ensureContextUsageSeed, the
   *  self-heal for server restarts).
   *
   *  Why: every pre-existing snapshot path is downstream of a turn — the pump
   *  derives from `result` frames, the reconcile probe fires after non-empty
   *  results, and the WS subscribe seed serves only the already-cached value —
   *  so a brand-new session showed no Context bar until its first turn
   *  completed, while the Settings panel (on-demand blocking fetch) did. This
   *  probe closes that zero-turn gap with the same fire-and-forget shape as
   *  reconcile; failures swallowed.
   *
   *  Spawn-time (not init-time) is the PRIMARY trigger: on proxy backends the
   *  pump's `system/init` frame can arrive minutes late or never, while
   *  control requests answer in ~2s — keying the seed on init made it dead
   *  there (measured: 8+ minutes of zero frames with supportedCommands
   *  resolving fine at 2.2s). The spawn leg ALWAYS fires pre-turn (input can
   *  only be enqueued after spawn() returns), so the mid-turn skip below
   *  gates the init and subscribe legs only; a first message sent
   *  immediately after create simply means the seed answer lands mid-turn,
   *  where the staleness check decides.
   *
   *  Guards, in order:
   *  - Cache-empty: a cached snapshot is what the bar serves, so a re-seed
   *    would be a wasted control round-trip (this also stops the init hook
   *    double-probing after every successful spawn-time probe).
   *  - Cooldown (lastContextUsageSeedAt): bounds the subscribe and init
   *    triggers on a backend whose answer is always refused — one attempt
   *    per window instead of one per reconnect, forever. Stamped ONLY when
   *    the probe actually starts (fireContextUsageProbe's boolean return):
   *    a mid-turn skip or flag-busy no-op must not consume the window, or
   *    the post-turn self-heal would wait out the cooldown for an attempt
   *    that never ran.
   *  - OWN in-flight flag, not the reconcile's: on an aggregate-reporting
   *    wire the reconcile is a slow turn's ONLY corrector, and a seed still
   *    in flight when that turn's result landed would otherwise silently
   *    drop it (the flag-busy early return never reaches onSettled, so no
   *    re-arm runs). With separate flags both probes proceed; the ordering
   *    hazard that creates — the seed's pre-turn answer invalidating the
   *    reconcile's fire-time identity — is absorbed by reconcile's
   *    stale→re-arm.
   *
   *  Staleness at resolve time: the cache was empty at fire (guard above),
   *  so ANY snapshot present at resolve landed mid-flight and wins — skip.
   *  The `lastTurnAt` identity capture covers the subtler case: a turn
   *  COMPLETED mid-flight but every snapshot for it failed to land — the
   *  zero-turn reading must not paint itself as post-turn truth. */
  seedContextUsage(s: Session): void {
    if (s.runtime.usage.lastContextUsage) return
    if (Date.now() - (s.runtime.usage.lastContextUsageSeedAt ?? 0) < CONTEXT_USAGE_SEED_MIN_INTERVAL_MS) return
    const lastTurnAtFire = s.meta.lastTurnAt
    const started = this.fireContextUsageProbe(s, {
      flag: 'contextUsageSeedInFlight',
      skipMidTurn: true,
      label: 'context-usage seed probe',
      onResolved: (raw) => {
        if (s.runtime.usage.lastContextUsage || s.meta.lastTurnAt !== lastTurnAtFire) return
        // allowZeroTotal: a backend with nothing to measure yet answers an
        // exact zero (native prices its pre-turn total and only answers 0
        // when it has no sections either; a claude backend can answer 0
        // before its CLI settles). The cache is empty here by definition, so
        // painting 0 / window is safe — and the window is what the pump's
        // mid-turn assistant derivation divides against, so the FIRST turn
        // refreshes per round instead of staying empty until the turn-end
        // reconcile probe.
        const seeded = liteContextUsageFromSdkUsage(raw, undefined, { allowZeroTotal: true })
        if (seeded) applyContextUsage(s, seeded)
        this.foldSdkAutoCompactFacts(s, raw)
      },
    })
    if (started) s.runtime.usage.lastContextUsageSeedAt = Date.now()
  }

  /** Public seed entry for the WS subscribe path: a tab attached to a session
   *  whose cache is still empty (fresh spawn under a slow-init backend, or a
   *  server restart that wiped the in-memory snapshot) asks for a seed at the
   *  exact moment the bar becomes visible. No-op for unknown sessions; all
   *  guards live in seedContextUsage. */
  ensureContextUsageSeed(id: string): void {
    const s = this.host.getSession(id)
    if (s) this.seedContextUsage(s)
  }

  /** The probe-response facts-fold rule, shared by every getContextUsage
   *  consumer: only a response that REPORTS a threshold may override the
   *  local formula replica — a threshold-less response would resolve the
   *  local FORMULA and overwrite a real number (see reconcile's note).
   *  logDrift=false: probes fire per-turn/periodically — the drift warning
   *  is for the rare paths (REST pull). */
  private foldSdkAutoCompactFacts(s: Session, raw: unknown): void {
    const facts = parseSdkAutoCompactFacts(raw)
    if (!facts) return
    // Fold when the response reports a threshold (overrides the formula
    // replica) OR an enabled bit (the disabled shape has no threshold — the
    // bit alone is still the CLI's answer and must survive the next result).
    if (facts.threshold !== undefined || typeof facts.enabled === 'boolean') {
      applySdkAutoCompactFacts(s, facts, false)
    }
  }

  /** Control requests carry no SDK-side timeout (a busy/wedged subprocess can
   *  delay control_response indefinitely), so background probes race their
   *  own timer — without it, one wedged subprocess would hold the in-flight
   *  flag for the session's remaining life and silently disable the probe
   *  forever. Shared scaffolding for reconcileContextUsage (turn-end
   *  correction) and seedContextUsage (zero-turn bar paint): running/terminated
   *  guard, optional mid-turn skip, per-flag in-flight dedup, sync-throw
   *  containment, timeout race, and flag release in finally. Returns whether
   *  the probe actually started — skipped attempts (mid-turn, flag-busy,
   *  non-running, missing capability) report false so callers that meter
   *  attempts (the seed cooldown) don't charge for them. */
  private fireContextUsageProbe(
    s: Session,
    opts: {
      flag: 'contextUsageProbeInFlight' | 'contextUsageSeedInFlight'
      label: string
      onResolved: (raw: unknown) => void
      /** Called AFTER the in-flight flag has been released (both success and
       *  failure paths). Runs outside the flag guard, so a callback that
       *  wants to fire another probe (the reconcile re-arm) can. NOT called
       *  when the handle threw synchronously — the probe never started, and
       *  a re-arm there would recurse on a permanently-throwing handle. */
      onSettled?: () => void
      skipMidTurn?: boolean
      timeoutMs?: number
    },
  ): boolean {
    if (!s.runtime.turn.running || s.meta.terminated) return false
    if (opts.skipMidTurn && s.runtime.turn.pendingTurns > 0) return false
    if (s.runtime.usage[opts.flag]) return false
    const fn = s.services.handle.getContextUsage
    if (typeof fn !== 'function') return false
    s.runtime.usage[opts.flag] = true
    const timeoutMs = opts.timeoutMs ?? CONTEXT_USAGE_PROBE_TIMEOUT_MS
    let timer: NodeJS.Timeout | undefined
    // try/catch as well as .catch(): a handle that throws SYNCHRONOUSLY
    // (closed transport) must neither escape as an unhandled rejection of the
    // caller's turn path nor leave the in-flight flag stuck on.
    try {
      // `detail: 'summary'` (SDK ≥0.3.257) answers with local estimates —
      // no per-category token-count API calls. Both consumers only need the
      // scalar totals/facts, not the SettingsPanel breakdown.
      const startedAt = Date.now()
      const call = fn.call(s.services.handle, { detail: 'summary' })
      // Observe the ACTUAL round-trip in the same series timeSdkControl
      // records for every other control op — the timeout race below may
      // settle first, but the underlying call's duration (and this probe
      // being the most frequent control call in the app) belongs in the
      // histogram. Distinct op label so per-turn probe load is visible.
      void call
        .then(() => metrics.observe('sdk_control_ms', Date.now() - startedAt, { op: 'getContextUsage.probe' }))
        .catch(() => metrics.observe('sdk_control_ms', Date.now() - startedAt, { op: 'getContextUsage.probe' }))
      void Promise.race([
        call,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${opts.label} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          )
          // A probe timer must never hold the process open.
          timer.unref?.()
        }),
      ])
        .then((raw) => {
          // Response-handler containment lives HERE, once: a bug inside a
          // consumer's onResolved must not masquerade as a transport/timeout
          // failure (the .catch below), nor escape as an unhandled rejection.
          try {
            opts.onResolved(raw)
          } catch (err) {
            log.debug(`[session ${s.meta.id}] ${opts.label} handler failed:`, err)
          }
        })
        .catch((err) => {
          // Transport/timeout only — response-handler errors are contained
          // above with their own label.
          log.debug(`[session ${s.meta.id}] ${opts.label} failed (transport/timeout):`, err)
        })
        .finally(() => {
          if (timer != null) clearTimeout(timer)
          s.runtime.usage[opts.flag] = false
          // Flag FIRST, then the hook — a re-arm here must pass the guard.
          // Contained: a synchronous throw here would otherwise become an
          // unhandled rejection on the already-chained promise (fatal on
          // Node 20) for what is still just a background probe.
          try {
            opts.onSettled?.()
          } catch (err) {
            log.debug(`[session ${s.meta.id}] ${opts.label} onSettled failed:`, err)
          }
        })
    } catch (err) {
      if (timer != null) clearTimeout(timer)
      s.runtime.usage[opts.flag] = false
      log.debug(`[session ${s.meta.id}] ${opts.label} threw synchronously:`, err)
    }
    // "Started" = past every guard with the flag held. A synchronous handle
    // throw above still counts as started (the cooldown/flag machinery
    // treats it as a failed attempt — bounded, same as a transport error).
    return true
  }

  /** Structured /usage data for one session: the provider's MAIN-conversation
   *  per-model totals plus this manager's auxiliary-call aggregate. Mirrors
   *  contextUsage — a capability-gated passthrough to the provider handle. */
  async usage(id: string) {
    const s = this.host.requireLive(id)
    const fn = this.host.requireHandleMethod<() => Promise<unknown>>(
      s,
      'getUsage',
      'session usage',
      'supportsUsage',
    )
    const payload = await this.host.timeSdkControl(id, 'getUsage', fn)
    const auxiliary = this.auxUsage.snapshot(id)
    if (Object.keys(auxiliary).length === 0) return payload
    // Provider payloads are plain objects today; spread defensively so a
    // future provider that already reports auxiliary usage keeps its fields.
    return { ...(payload as Record<string, unknown>), auxiliary }
  }

  /** Whole-log session statistics for one session: folded live from the
   *  provider's neutral log when the session is live, or from the durable log
   *  on disk for dormant / terminated sessions. Null when no native log
   *  exists. */
  async sessionStats(id: string): Promise<SessionStats | null> {
    const live = this.host.getSession(id)
    if (
      live
      && !live.meta.terminated
      && this.host.capsOf(live.meta.provider).supportsSessionStats
    ) {
      const fn = this.host.requireHandleMethod<() => Promise<unknown>>(
        live,
        'getSessionStats',
        'session stats',
        'supportsSessionStats',
      )
      return (await this.host.timeSdkControl(id, 'getSessionStats', fn)) as SessionStats
    }
    const stateDir = this.deps.getStateDir()
    if (!stateDir) return null
    const snapshot = await loadNativeSessionLog(stateDir, id)
    if (snapshot == null) return null
    return foldSessionStats(neutralEventsOf(snapshot))
  }

  /** Recompute + push session statistics after a step/tool/turn settles.
   *  Fire-and-forget: sequence-guarded so a stale fold never overwrites a
   *  newer snapshot, equality-guarded so subscribers only see real movement. */
  refreshSessionStats(id: string): void {
    const s = this.host.getSession(id)
    const handle = s?.services.handle
    if (!s || !handle || typeof handle.getSessionStats !== 'function') return
    if (!this.host.capsOf(s.meta.provider).supportsSessionStats) return
    const seq = (s.runtime.usage.sessionStatsRefreshSeq ?? 0) + 1
    s.runtime.usage.sessionStatsRefreshSeq = seq
    void handle.getSessionStats().then((raw) => {
      if (s.runtime.usage.sessionStatsRefreshSeq !== seq || !this.host.isCurrentSession(s)) return
      const stats = raw as SessionStats
      if (s.runtime.usage.lastSessionStats !== undefined && sameSessionStats(s.runtime.usage.lastSessionStats, stats)) return
      s.runtime.usage.lastSessionStats = stats
      for (const sub of s.runtime.channels.sessionStatsSubscribers) {
        try { sub.push(stats) } catch { /* subscriber dead — skip */ }
      }
    }).catch((err: unknown) => {
      log.debug(`[session ${id}] session stats refresh failed:`, err)
    })
  }

  /** Record one auxiliary LLM call's usage for a session (recap is wired via
   *  RecapManager; manager-level callers such as commit-message and plugin AI
   *  call this directly). Safe for dormant sessions: the entry survives until
   *  delete/clear and shows once the session is live again. */
  recordAuxUsage(id: string, caller: UsageAuxCaller, usage: UsageAuxReading, model: string): void {
    this.auxUsage.record(id, caller, usage, model)
  }

  /** Shared manual/auto compact input. Claude has no occurrence provider and
   * retains byte-for-byte legacy summarizer input; native gets a private,
   * bounded attachment projection and an effective-model media request. */
  private async summarizeMergedForCompact(s: Session, merged: SDKMessage[], signal?: AbortSignal, customInstructions?: string): Promise<string> {
    let hasAttachments = false
    let options: {
      attachmentContent: readonly unknown[]
      effectiveModel?: string
      hasNativeMedia: boolean
    } | undefined
    const occurrences = s.services.handle.getAttachmentOccurrences?.()
    if (occurrences) {
      const projection = await buildCompactAttachmentContent(merged, occurrences, {
        uploadStore: this.uploadStore,
        stateDir: this.deps.getStateDir()!,
      })
      hasAttachments = projection.hasAttachments
      if (hasAttachments) {
        options = {
          attachmentContent: projection.content,
          effectiveModel: s.services.handle.getEffectiveSettings?.().model ?? s.meta.model,
          hasNativeMedia: projection.hasNativeMedia,
        }
      }
    }
    const summary = await summarizeForCompact(merged, this.deps.auxTargetFor(s.meta.id, 'recap'), {
      ...options,
      signal,
      customInstructions,
      onUsage: (usage, model) => this.auxUsage.record(s.meta.id, 'compactSummary', usage, model),
    })
    // A summarizer mock/provider that resolves blank must never turn an
    // attachment-bearing compact into a destructive plain clear.
    if (!summary && hasAttachments) {
      throw new HttpError(422, 'empty compact summary for attachment input')
    }
    return summary
  }

  /** Compact summarizer input: the ordinary main+subagent merged view plus
   *  durable native skill instructions anchored to their raw user turns. The
   *  projection is deliberately a copy — the rings, disk history and search
   *  continue to expose only the user's original invocation. */
  private mergedHistoryForCompaction(s: Session): SDKMessage[] {
    const merged = this.host.mergedHistory(s)
    const entries = s.services.handle.getSkillCompactionEntries?.()
    if (!entries?.length) return merged

    const bodiesByAnchor = new Map<string, string[]>()
    for (const entry of entries) {
      const bodies = bodiesByAnchor.get(entry.afterUserUuid)
      if (bodies) bodies.push(entry.body)
      else bodiesByAnchor.set(entry.afterUserUuid, [entry.body])
    }
    const projected: SDKMessage[] = []
    for (const message of merged) {
      projected.push(message)
      if (message.type !== 'user' || message.parent_tool_use_id !== null || !message.uuid) continue
      const bodies = bodiesByAnchor.get(message.uuid)
      if (!bodies) continue
      for (const body of bodies) {
        projected.push({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: body }] },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: s.meta.id,
        })
      }
    }
    return projected
  }

  /** Cached context-usage snapshot for a session, or null when the session is
   *  unknown or has no snapshot yet. Cheap: reads the value the pump cached
   *  from the last context-usage frame — never touches the SDK (contrast the
   *  live `contextUsage(id)` above, which round-trips to the subprocess). */
  getCachedContextUsage(id: string): LiteContextUsage | null {
    return this.host.getSession(id)?.runtime.usage.lastContextUsage ?? null
  }
}
