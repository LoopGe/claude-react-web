// SessionContextUsageService: context-usage reads/probes, session statistics
// and aux-usage aggregation for one SessionManager. Extracted from
// SessionUsageCompactionCoordinator so compaction execution stays focused on
// summarization and history splicing while this service owns the read/probe
// lifecycle and the pure helpers in session-context-usage.ts.

import type { Session } from './session-types.js'
import type { AuxUsageTracker } from './aux-usage.js'
import type { SessionStats } from '../shared/session-stats.js'
import { loadNativeSessionLog } from './providers/native/session-log/log.js'
import { neutralEventsOf } from './providers/native/session-log/neutral-read.js'
import { foldSessionStats, sameSessionStats } from './providers/native/session-stats.js'
import { HttpError } from './errors.js'
import { metrics } from './metrics.js'
import { createLogger } from './log.js'
import {
  applyContextUsage,
  applySdkAutoCompactFacts,
  liteContextUsageFromSdkUsage,
  parseSdkAutoCompactFacts,
  type LiteContextUsage,
} from './session-context-usage.js'
import type { SessionUsageCompactionHost } from './session-usage-compaction.js'

const log = createLogger('session-usage-compaction')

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


export interface SessionContextUsageServiceDeps {
  host: SessionUsageCompactionHost
  getStateDir: () => string | undefined
  auxUsage: AuxUsageTracker
}

export class SessionContextUsageService {
  private readonly deps: SessionContextUsageServiceDeps

  constructor(deps: SessionContextUsageServiceDeps) {
    this.deps = deps
  }

  private get host(): SessionUsageCompactionHost {
    return this.deps.host
  }

  private get auxUsage(): AuxUsageTracker {
    return this.deps.auxUsage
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

  
/** Cached context-usage snapshot for a session, or null when the session is
   *  unknown or has no snapshot yet. Cheap: reads the value the pump cached
   *  from the last context-usage frame — never touches the SDK (contrast the
   *  live `contextUsage(id)` above, which round-trips to the subprocess). */
  getCachedContextUsage(id: string): LiteContextUsage | null {
    return this.host.getSession(id)?.runtime.usage.lastContextUsage ?? null
  }
}
