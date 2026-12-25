// Pure context-usage derivation, reconciliation, and auto-compact fact helpers.
// Extracted from server/session-pump.ts so SessionUsageCompactionCoordinator
// (and tests) can depend on the accounting math without pulling in the pump loop.

import { AUTOCOMPACT_BUFFER_TOKENS, AUTOCOMPACT_MAX_OUTPUT_FLOOR } from '../shared/auto-compact.js'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import type { Session } from './session-types.js'
import { getParentToolUseId } from './history-utils.js'
import { createLogger } from './log.js'

const log = createLogger('pump')

/** Subset of getContextUsage's response that ContextBar actually renders.
 *  See src/hooks/useChatStream.ts:ContextUsage — these are the four fields
 *  the chat-side bar reads (totalTokens, maxTokens, percentage, model).
 *  rawMaxTokens is included because ContextBar prefers it over maxTokens. */
export interface LiteContextUsage {
  totalTokens: number
  /** The provider's MEASURED prompt tokens, present only when `totalTokens`
   *  may be priced rather than measured (native's pre-first-turn and
   *  post-compact answers). The auto-compact gate reads this lens, never the
   *  priced total: fixed sections (system prompt, tool schemas, memory) are
   *  exactly what compaction cannot remove, so gating on a price lets an
   *  over-pinned session re-trigger forever. Absent = `totalTokens` is the
   *  measurement. */
  measuredTotalTokens?: number
  maxTokens: number
  rawMaxTokens: number
  percentage: number
  model: string
  /** Tokens written to the cache on this turn (cache write). Present when
   *  the source iteration reports it; absent on turns that lack the field. */
  cacheCreationTokens?: number
  /** Tokens served from cache on this turn (cache read / hit). Present when
   *  the source iteration reports it; absent on turns that lack the field. */
  cacheReadTokens?: number
  /** Output tokens the model generated on this API call. Surfaced so the
   *  bar can show throughput alongside context fill. */
  outputTokens?: number
  /** Token count at which the SDK's auto-compact triggers, derived from
   *  the model's effective context window or supplied by SDK facts. Zero is an
   *  authoritative "no viable proactive threshold"; undefined means no fact. */
  autoCompactThreshold?: number
  /** The picked model's advertised max output tokens (from
   *  `modelUsage[model].maxOutputTokens`). Carried forward like the
   *  threshold; also rides the wire to the client for display. */
  maxOutputTokens?: number
  /** Whether the CLI says auto-compact is on (`isAutoCompactEnabled`). Three
   *  state: `true`/`false` are CLI-authoritative (from getContextUsage facts);
   *  `null` / absent means unknown — the bar must not claim "off" from a
   *  formula-only reading. `null` is the explicit "cleared" form so a WS
   *  frame can overwrite a stale detailed-payload carry in a spread merge
   *  (JSON drops `undefined` keys, so delete-unknown would lose the race).
   *  Carried forward onto mid-turn snapshots like the threshold. */
  autoCompactEnabled?: boolean | null
  /** Set when Guard 1 dropped a corrupt cache bucket, so this snapshot is the
   *  input-only fallback rather than the true prompt size. The pump uses this
   *  to avoid overwriting a healthy last-good value: an intermittently corrupt
   *  proxy must not flip-flop the ContextBar between the real fill level and
   *  the under-reported fallback on every turn. Present only on the affected
   *  snapshot — a healthy snapshot leaves it undefined. */
  degraded?: boolean
  /** Which lens produced this snapshot — the result/assistant derivation
   *  (window = the advertised modelUsage window) or the reconcile probe
   *  (window = the CLI response's own maxTokens). The reconcile builder keys
   *  its window carry on this: a derived last refreshes its window every
   *  ordinary turn (safe to carry), a probe-sourced last would pin a stale
   *  window forever (always adopt the response's). Optional — pre-existing
   *  snapshots and test seeds without it are treated as derived-lens. */
  source?: 'result' | 'assistant' | 'probe'
}

/** Compute the auto-compact threshold (in tokens) from a model's advertised
 *  context window and max output, mirroring the CLI's formula:
 *    effectiveContextWindow = contextWindow - min(maxOutputTokens, 20000)
 *  Returns undefined when contextWindow is missing/non-positive. When
 *  maxOutputTokens is absent we assume the floor, so the threshold degrades
 *  gracefully instead of going undefined. */
function computeAutoCompactThreshold(
  contextWindow: number,
  maxOutputTokens?: number,
): number | undefined {
  if (!contextWindow || contextWindow <= 0) return undefined
  const outputHeadroom = Math.min(
    maxOutputTokens ?? AUTOCOMPACT_MAX_OUTPUT_FLOOR,
    AUTOCOMPACT_MAX_OUTPUT_FLOOR,
  )
  return Math.max(0, contextWindow - outputHeadroom - AUTOCOMPACT_BUFFER_TOKENS)
}

/** Authoritative auto-compact facts read from the SDK's `getContextUsage()`
 *  control response — the CLI's OWN numbers, as opposed to the local replica
 *  `computeAutoCompactThreshold()` derives above.
 *
 *  Why this exists: the THRESHOLD we render on the ContextBar was a hardcoded
 *  copy of a CLI-INTERNAL formula (window − output headroom − 13000 buffer)
 *  with nothing verifying it. The SDK exposes
 *  `autoCompactThreshold` / `isAutoCompactEnabled` / `rawMaxTokens` directly on
 *  the getContextUsage response, so whenever we make that call we keep the
 *  answer, prefer it over the replica, and warn when the two disagree — which
 *  is the drift alarm the copied formula never had.
 *
 *  Opportunistic by design. getContextUsage() is a BLOCKING control request
 *  with no SDK-side timeout (see SessionManager.timeSdkControl), so nothing
 *  here puts one on the per-turn hot path. Facts arrive from the calls the app
 *  already makes: the REST `/sessions/:id/context-usage` endpoint (SettingsPanel
 *  breakdown) and one background probe after a pin/clear. Sessions that never
 *  trigger either keep the formula fallback, exactly as before. */
export interface SdkAutoCompactFacts {
  /** Main-loop model the CLI computed these for. The facts are only trusted
   *  while the live snapshot's model still matches — a model switch (explicit
   *  or a CLI-side fallback) changes the window and invalidates them. */
  model: string
  /** Token count at which the CLI actually triggers auto-compact. Zero means
   *  no viable proactive threshold; absent means the CLI reported no fact. */
  threshold?: number
  /** The CLI's RESOLVED auto-compact window (the model's believed limit, or a
   *  smaller compaction-policy window). Recorded for diagnostics — it is
   *  deliberately NOT used as the bar's denominator, which stays the model's
   *  advertised window (see liteContextUsageFromResult). */
  rawMaxTokens?: number
  /** Whether auto-compact is on at all, per the CLI. */
  enabled?: boolean
}

/** Pick the auto-compact facts out of a raw getContextUsage response. Returns
 *  null when the payload isn't a usable response (non-object, or no model to
 *  gate the facts on) so callers can simply skip. Every field is validated
 *  independently — a backend that omits `autoCompactThreshold` still gives us
 *  a usable `model` + `enabled` pair. */
export function parseSdkAutoCompactFacts(raw: unknown): SdkAutoCompactFacts | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as {
    model?: unknown
    autoCompactThreshold?: unknown
    rawMaxTokens?: unknown
    isAutoCompactEnabled?: unknown
  }
  if (typeof r.model !== 'string' || r.model.length === 0) return null
  const facts: SdkAutoCompactFacts = { model: r.model }
  if (typeof r.autoCompactThreshold === 'number' && Number.isFinite(r.autoCompactThreshold) && r.autoCompactThreshold >= 0) {
    facts.threshold = Math.round(r.autoCompactThreshold)
  }
  if (typeof r.rawMaxTokens === 'number' && Number.isFinite(r.rawMaxTokens) && r.rawMaxTokens > 0) {
    facts.rawMaxTokens = Math.round(r.rawMaxTokens)
  }
  if (typeof r.isAutoCompactEnabled === 'boolean') facts.enabled = r.isAutoCompactEnabled
  return facts
}

/** How far the local replica may drift from the CLI's reported threshold
 *  before we log about it. A few hundred tokens is rounding; a kilotoken means
 *  the copied buffer/headroom constants no longer match the CLI. */
const AUTOCOMPACT_DRIFT_TOLERANCE = 1000

/** The threshold to render: the CLI's own number when we have a trustworthy
 *  one, else the local formula.
 *
 *  `facts` are only trusted when their model matches the snapshot's — the CLI
 *  computed them for a specific window, and a model switch (or a CLI-side
 *  fallback to another model mid-session) makes them describe a window that is
 *  no longer in play.
 *
 *  `logDrift` is off on the per-turn path (a mismatch would warn on every
 *  result) and on for the rare paths that just fetched fresh facts. */
function resolveAutoCompactThreshold(
  facts: SdkAutoCompactFacts | undefined,
  model: string,
  effectiveWindow: number,
  maxOutputTokens?: number,
  logDrift = false,
): number | undefined {
  const derived = computeAutoCompactThreshold(effectiveWindow, maxOutputTokens)
  if (!facts || facts.model !== model || facts.threshold === undefined) return derived
  if (logDrift && derived !== undefined && Math.abs(derived - facts.threshold) > AUTOCOMPACT_DRIFT_TOLERANCE) {
    log.warn(
      `[context-usage] auto-compact threshold drift: CLI reports ${facts.threshold}, ` +
      `local formula derived ${derived} ` +
      `(model=${model}, effectiveWindow=${effectiveWindow}, ` +
      `maxOutputTokens=${maxOutputTokens ?? 'n/a'}) — using the CLI value. ` +
      `If this persists, shared/auto-compact.ts's constants no longer match the CLI.`,
    )
  }
  return facts.threshold
}

/** Record authoritative facts on the session and fold the CLI's threshold into
 *  the cached snapshot, re-broadcasting so every live ContextBar switches from
 *  the replica to the real number without waiting for another turn.
 *
 *  Mutates the cached snapshot's threshold only — no-op when nothing moved.
 *
 *  `logDrift` forwards to resolveAutoCompactThreshold — keep the default
 *  (true) for rare paths (REST pull); per-turn callers (the reconcile probe)
 *  pass false so a persistently-drifted threshold doesn't warn on every
 *  single turn. */
export function applySdkAutoCompactFacts(
  session: Session,
  facts: SdkAutoCompactFacts,
  logDrift = true,
): void {
  // Merge into the facts cache: a threshold-less set (the disabled shape) must
  // not drop a previously seen real threshold, or the next result would
  // resolve the formula replica over it.
  const prev = session.runtime.usage.lastSdkAutoCompact
  session.runtime.usage.lastSdkAutoCompact =
    prev && prev.model === facts.model
      ? {
          ...facts,
          threshold: facts.threshold ?? prev.threshold,
          enabled: facts.enabled ?? prev.enabled,
          rawMaxTokens: facts.rawMaxTokens ?? prev.rawMaxTokens,
        }
      : facts
  const last = session.runtime.usage.lastContextUsage
  if (!last) return
  // Drift comparison must derive against the same effective window the
  // fallback derivation uses (the spawn-intent window when set) — deriving
  // against the model window on a pinned session would "drift" permanently
  // and warn on every probe with the wrong diagnosis.
  const pinned = session.meta.autoCompactWindow
  const effectiveWindow = pinned && pinned > 0 ? pinned : last.maxTokens
  // A threshold-less fact set (the disabled shape), or one for a different
  // model, must NOT resolve the local formula here — that would overwrite a
  // real CLI number with the replica. Keep the threshold we already show and
  // only fold the enabled bit.
  const next =
    facts.threshold !== undefined && facts.model === last.model
      ? resolveAutoCompactThreshold(facts, last.model, effectiveWindow, last.maxOutputTokens, logDrift)
      : last.autoCompactThreshold
  // Same-model boolean facts stamp enabled; a silent or mismatched answer
  // leaves the last known state alone (never flip to unknown from one probe).
  const nextEnabled =
    facts.model === last.model && typeof facts.enabled === 'boolean'
      ? facts.enabled
      : last.autoCompactEnabled
  if (next === last.autoCompactThreshold && nextEnabled === last.autoCompactEnabled) return
  const updated: LiteContextUsage = { ...last }
  if (typeof next === 'number') updated.autoCompactThreshold = next
  else delete updated.autoCompactThreshold
  if (typeof nextEnabled === 'boolean' || nextEnabled === null) updated.autoCompactEnabled = nextEnabled
  else delete updated.autoCompactEnabled
  applyContextUsage(session, updated)
}

/** Guard 1's bucket rule, shared by the result-derivation path and the
 *  reconcile builder so the two lenses cannot drift: a cache bucket larger
 *  than its lens window is BY DEFINITION garbage (a full prompt must fit in
 *  the window), and so is anything negative or non-finite; a bucket EQUAL to
 *  the window is a fully-cached prompt and is kept. The lens window is
 *  whatever window the number was measured against — the derived
 *  `contextWindow` for the result path, the response's own maxTokens for the
 *  reconcile builder.
 *  @internal — exported for unit tests; not part of the module's public API. */
export function saneCacheBucket(value: unknown, lensWindow: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= lensWindow
    ? value
    : undefined
}

/** The spawn/restart warm-up result carries an ALL-ZERO usage payload — not a
 *  user-visible turn end. Zero-ness of the raw buckets is the wire-independent
 *  discriminator: derivation-success used to gate the cold-start anchor, but
 *  the aggregate wire refuses every real result's derivation, so success can't
 *  distinguish a warm-up from a real turn anymore.
 *  @internal — exported for unit tests; not part of the module's public API. */
export function isZeroUsageResult(msg: unknown): boolean {
  const u = (msg as { usage?: Record<string, unknown> } | null | undefined)?.usage
  if (!u || typeof u !== 'object') return true
  const buckets = [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]
  return buckets.every((v) => typeof v !== 'number' || v === 0)
}

/** Shared assembly for both `result`- and `assistant`-derived snapshots.
 *  Sums the three input buckets (the true prompt size per Anthropic docs),
 *  defensively clamps against an impossible >100% reading, computes the
 *  percentage, and forwards cache/output/threshold buckets only when present
 *  (so "not reported" stays distinguishable from "zero"). Returns null when
 *  the prompt size exceeds the context window — unparseable SDK data, where
 *  we keep the last known good value rather than showing a false 100%. */
function assembleLiteUsage(opts: {
  inputTokens: number
  cacheCreation: number | null | undefined
  cacheRead: number | null | undefined
  outputTokens?: number | null
  contextWindow: number
  model: string
  autoCompactThreshold?: number
  maxOutputTokens?: number
  autoCompactEnabled?: boolean | null
  /** Caller tag so the diagnostic log can tell us which path produced a
   *  suspicious payload ('result' = end-of-turn, 'assistant' = mid-turn). */
  source?: 'result' | 'assistant'
}): LiteContextUsage | null {
  // Guard 1 — drop impossible cache buckets. A single prompt-side bucket can
  // never exceed the context window in a valid Anthropic response (the full
  // prompt = input + cache_read + cache_creation must fit in the window), so
  // a bucket larger than the window is garbage. Some proxies return a garbage
  // cache_read_input_tokens (millions of tokens — neither a per-request cache
  // hit nor a monotonic cumulative counter); summing it against the window
  // would make every snapshot look >100% and get rejected below, leaving the
  // ContextBar empty forever. Drop the bad bucket and recompute from the
  // survivors.
  //
  // A bucket over the window is *by definition* invalid: a legitimate cache
  // hit reports cache_read <= window and is summed normally below, so dropping
  // an over-window bucket never under-reports a genuinely cached conversation.
  // `totalTokens = inputTokens` is then only the non-cached portion — the best
  // non-blocking estimate available for a corrupt turn (the authoritative
  // breakdown comes from the on-demand SettingsPanel REST endpoint). The
  // earlier "reject the whole snapshot" version of this guard froze the
  // ContextBar empty on proxies that return a corrupt bucket on EVERY turn,
  // because there was never a last-good value to keep.
  let { cacheCreation, cacheRead } = opts
  // True when Guard 1 dropped a corrupt bucket, so this snapshot is the
  // input-only fallback rather than the true prompt size. The pump refuses to
  // let a degraded snapshot overwrite a healthy last-good (see
  // applyContextUsage), which stops an intermittently corrupt proxy from
  // flip-flopping the ContextBar every turn.
  let degraded = false
  if (cacheCreation != null && saneCacheBucket(cacheCreation, opts.contextWindow) === undefined) {
    log.debug(
      `[context-usage] cache_creation bucket outside contextWindow → dropping ` +
      `(source=${opts.source ?? 'unknown'}, model=${opts.model}, ` +
      `inputTokens=${opts.inputTokens}, cacheCreation=${cacheCreation}, ` +
      `cacheRead=${cacheRead}, contextWindow=${opts.contextWindow})`,
    )
    cacheCreation = undefined
    degraded = true
  }
  if (cacheRead != null && saneCacheBucket(cacheRead, opts.contextWindow) === undefined) {
    log.debug(
      `[context-usage] cache_read bucket outside contextWindow → dropping ` +
      `(source=${opts.source ?? 'unknown'}, model=${opts.model}, ` +
      `inputTokens=${opts.inputTokens}, cacheCreation=${cacheCreation}, ` +
      `cacheRead=${cacheRead}, contextWindow=${opts.contextWindow})`,
    )
    cacheRead = undefined
    degraded = true
  }
  const totalTokens = opts.inputTokens + (cacheCreation ?? 0) + (cacheRead ?? 0)
  if (totalTokens > opts.contextWindow) {
    log.debug(
      `[context-usage] raw total ${totalTokens} > contextWindow ${opts.contextWindow} for model ${opts.model}; skipping update`,
    )
    return null
  }
  // Guard 2 — zero-total → keep the last good value. The SDK emits
  // placeholder frames with an all-zero usage payload: every turn's opening
  // `assistant` message and the spawn/restart `result` warm-up both carry
  // `input_tokens: 0` (sometimes with `iterations: []`). Broadcasting those
  // would clobber the last good snapshot and drop the ContextBar to
  // `0 / N · 0.0%`. A real turn's `result` always has input_tokens > 0, so
  // returning null here is safe and only affects the placeholders. Log level:
  // warn for end-of-turn zero (still suspicious), debug for mid-turn zero
  // (expected every turn — would spam at warn).
  if (totalTokens <= 0) {
    const msg =
      `[context-usage] zero totalTokens → skipping ` +
      `(source=${opts.source ?? 'unknown'}, model=${opts.model}, ` +
      `inputTokens=${opts.inputTokens}, ` +
      `cacheCreation=${opts.cacheCreation === undefined ? 'undef' : opts.cacheCreation}, ` +
      `cacheRead=${opts.cacheRead === undefined ? 'undef' : opts.cacheRead}, ` +
      `outputTokens=${opts.outputTokens === undefined ? 'undef' : opts.outputTokens}, ` +
      `contextWindow=${opts.contextWindow})`
    if (opts.source === 'result') log.warn(msg)
    else log.debug(msg)
    return null
  }
  const out: LiteContextUsage = {
    totalTokens,
    maxTokens: opts.contextWindow,
    rawMaxTokens: opts.contextWindow,
    percentage: (totalTokens / opts.contextWindow) * 100,
    model: opts.model,
    source: opts.source ?? 'result',
  }
  if (degraded) out.degraded = true
  // Forward the cache buckets only when the proxy reported a number, so
  // "absent" stays distinguishable from "zero". Corrupt buckets were dropped
  // to undefined by Guard 1 and naturally fall out of the typeof check.
  if (typeof cacheCreation === 'number') out.cacheCreationTokens = cacheCreation
  if (typeof cacheRead === 'number') out.cacheReadTokens = cacheRead
  if (typeof opts.outputTokens === 'number') out.outputTokens = opts.outputTokens
  if (typeof opts.autoCompactThreshold === 'number') out.autoCompactThreshold = opts.autoCompactThreshold
  if (typeof opts.maxOutputTokens === 'number') out.maxOutputTokens = opts.maxOutputTokens
  if (typeof opts.autoCompactEnabled === 'boolean' || opts.autoCompactEnabled === null) {
    out.autoCompactEnabled = opts.autoCompactEnabled
  }
  return out
}

/** Build a LiteContextUsage from the native adapter's in-process context
 *  facts (`context_usage_facts` on a projected result frame). The result
 *  derivation needs SDK modelUsage/iterations that native never emits; the
 *  core's own accounting is the truthful source there. Same guards and
 *  percentage math as the derivation (assembleLiteUsage). Null on malformed
 *  input — fail-closed: the ctx pill hides. */
export function liteContextUsageFromFacts(facts: unknown): LiteContextUsage | null {
  if (!facts || typeof facts !== 'object') return null
  const f = facts as { totalTokens?: unknown; maxTokens?: unknown; model?: unknown }
  if (typeof f.totalTokens !== 'number' || !Number.isFinite(f.totalTokens) || f.totalTokens < 0) return null
  if (typeof f.maxTokens !== 'number' || !Number.isFinite(f.maxTokens) || f.maxTokens <= 0) return null
  if (typeof f.model !== 'string') return null
  return assembleLiteUsage({
    inputTokens: f.totalTokens,
    cacheCreation: undefined,
    cacheRead: undefined,
    contextWindow: f.maxTokens,
    model: f.model,
    source: 'result',
  })
}

/** Apply a freshly-derived context-usage snapshot to the session: cache it on
 *  `lastContextUsage` (so a tab attaching LATER gets it via the
 *  subscribeContextUsage snapshot) and broadcast it to every live subscriber.
 *
 *  Guards against a degraded snapshot (Guard 1 dropped a corrupt cache bucket)
 *  overwriting a healthy last-good value. Without this, an intermittently
 *  corrupt proxy flip-flops the ContextBar between the true fill level and the
 *  input-only fallback on every turn — e.g. 67% on a turn where a bogus
 *  0.67M cache_read is under the window, then 0.04% on the next turn where
 *  the same proxy reports 1.3M and Guard 1 drops it. The healthy reading is
 *  the closest estimate of reality; a corrupt turn's fallback tells us nothing
 *  new, so we keep the last good bar and log instead.
 *
 *  A degraded snapshot still lands when there is no last-good at all (a proxy
 *  that returns a corrupt bucket on EVERY turn — the very case 1dd57aa fixed,
 *  where rejecting the snapshot froze the bar empty forever). In that situation
 *  `lastContextUsage` is either undefined (first turn) or already degraded, so
 *  the guard below doesn't fire and the input-only estimate is what the bar
 *  shows, keeping it live. */
export function applyContextUsage(session: Session, usage: LiteContextUsage): void {
  const last = session.runtime.usage.lastContextUsage
  if (usage.degraded && last && !last.degraded) {
    log.debug(
      `[context-usage] degraded snapshot over healthy last-good → keeping ` +
      `last-good (model=${last.model}, ` +
      `totalTokens=${last.totalTokens}/${last.maxTokens}) ` +
      `instead of degraded (totalTokens=${usage.totalTokens}/${usage.maxTokens})`,
    )
    return
  }
  session.runtime.usage.lastContextUsage = usage
  for (const sub of session.runtime.channels.contextUsageSubscribers) {
    try { sub.push(usage) } catch { /* subscriber dead — skip */ }
  }
}

/** Build a corrected LiteContextUsage from a raw getContextUsage() response —
 *  the CLI's OWN accounting (categories + totals), as opposed to the result
 *  payload's API-usage lens that liteContextUsageFromResult reads.
 *
 *  Why this exists: on aggregate-reporting backends (SDK 0.3.278 + e.g. mify
 *  proxies) a result's top-level `usage` is the turn's BILLING SUM across all
 *  API calls (`input_tokens` == per-call inputs summed, `cache_read` ==
 *  per-call cache reads summed, `iterations: []`), so the empty-iterations
 *  fallback in liteContextUsageFromResult treats the sum as one prompt and
 *  inflates the bar by the call count — a real session cached 995,023/1M =
 *  99.5% while the CLI's own accounting said 155,641/1M = 16%. This builder
 *  turns the authoritative response into the replacement snapshot.
 *
 *  DENOMINATOR CONTRACT: keyed on the LAST SNAPSHOT'S SOURCE (see
 *  LiteContextUsage.source).
 *    - last derived (source result/assistant, or unknown on pre-existing
 *      seeds): its window is the advertised modelUsage one and refreshes
 *      every ordinary turn, so it is carried — model-keyed (a model switch
 *      adopts the response's window; carrying would label the new model with
 *      the old one's denominator) and only while the reading fits (an
 *      over-carried-window reading means the window grew; carrying would
 *      print an impossible >100%).
 *    - last probe-sourced: every snapshot on that wire comes from a probe,
 *      so the response refreshes the window each time — carrying would pin a
 *      stale window forever; the response's own window is adopted.
 *    - standalone (no last snapshot): the response's own window, seeding a
 *      bar on backends whose results lack modelUsage entirely.
 *  In every branch rawMaxTokens is emitted EQUAL to maxTokens — the client's
 *  contextWindowTokens() prefers rawMaxTokens as its denominator, so a
 *  divergent pair would render a fill that disagrees with the served
 *  percentage. The resolved-vs-advertised distinction lives in the
 *  auto-compact THRESHOLD only (and a carried threshold that does not fit
 *  the adopted window is dropped — the client clamps nothing).
 *
 *  Per-call lens buckets (cache read/creation, output) come from the
 *  response's `apiUsage` ONLY, per-field and sanity-checked (finite, >= 0,
 *  < the rendered window — the same corruption class Guard 1 drops in the
 *  result path). They are deliberately NOT carried forward from `last`: on
 *  the aggregate wire that motivated this builder, `last`'s buckets are
 *  themselves billing sums (a 913k cache-read next to a 155k context total),
 *  so carrying them would render an internally inconsistent "authoritative"
 *  snapshot; a bucket the response doesn't report is simply omitted.
 *  maxOutputTokens always carries from `last` (a model limit, not a billing
 *  sum; the response doesn't report it).
 *
 *  Returns null when the response carries no usable reading — non-object,
 *  missing/zero/non-finite totalTokens or maxTokens, a total that exceeds the
 *  response's OWN maxTokens (the lens the CLI measured the total against —
 *  the same impossible-reading guard as assembleLiteUsage; validating against
 *  the carried window would both admit false-low readings and reject true
 *  over-window ones), or no model to attribute the reading to when no last
 *  snapshot exists — callers keep the derived snapshot, exactly as before.
 *  The zero-total refusal has ONE exception: `opts.allowZeroTotal` (the
 *  zero-turn SEED path only) accepts an EXACT zero total, because the cache
 *  is empty by definition there — nothing to clobber — and the painted window
 *  is what lets the mid-turn assistant derivation run before the first turn
 *  ends. Native now prices its own pre-turn total (it answers 0 only when it
 *  genuinely has nothing to measure), so what this mainly serves is a
 *  zero-answer claude backend.
 *  @internal — exported for the SessionManager's reconcile probe and unit
 *              tests. */
export function liteContextUsageFromSdkUsage(
  raw: unknown,
  last?: LiteContextUsage,
  opts?: {
    /** Accept an exact-zero totalTokens as a real pre-turn reading (seed
     *  only). A fraction rounding to zero stays refused, and the reconcile
     *  path never sets this — a mid-turn zero there would drag a healthy bar
     *  down, which is the clobber the zero guard exists to prevent. */
    allowZeroTotal?: boolean
  },
): LiteContextUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as {
    totalTokens?: unknown
    measuredTotalTokens?: unknown
    maxTokens?: unknown
    // rawMaxTokens is deliberately NOT read: the builder always emits
    // rawMaxTokens === maxTokens (see the doc) — the resolved-vs-advertised
    // distinction lives in the auto-compact threshold, never the denominator.
    model?: unknown
    autoCompactThreshold?: unknown
    isAutoCompactEnabled?: unknown
    apiUsage?: unknown
  }
  if (typeof r.totalTokens !== 'number' || !Number.isFinite(r.totalTokens) || r.totalTokens < 0) return null
  if (typeof r.maxTokens !== 'number' || !Number.isFinite(r.maxTokens) || r.maxTokens <= 0) return null
  const totalTokens = Math.round(r.totalTokens)
  // A fractional total in (0, 0.5) passes the raw guard but rounds to 0 —
  // that would land a "0 / N · 0.0%" snapshot, the exact clobber shape Guard
  // 2 prevents on the result path. An EXACT zero is a real pre-turn reading
  // when the seed path opts in (see opts.allowZeroTotal).
  if (totalTokens <= 0 && !(opts?.allowZeroTotal && r.totalTokens === 0)) return null
  const responseMax = Math.round(r.maxTokens)
  if (totalTokens > responseMax) return null
  const model = typeof r.model === 'string' && r.model.length > 0 ? r.model : last?.model
  if (!model) return null
  // The window/threshold fields of `last` are only trustworthy for THIS model
  // — a model switch adopts the response's regime wholesale.
  const sameModel = last != null && last.model === model
  // Denominator: KEYED ON THE LAST SNAPSHOT'S SOURCE.
  //  - last derived (source result/assistant, or unknown — pre-existing
  //    seeds): its window is the advertised modelUsage one and refreshes
  //    every ordinary turn, so carrying it never goes stale; adopting the
  //    CLI's (possibly compaction-shrunk) response window here would make the
  //    bar oscillate between two lenses around every compaction cycle. Carry —
  //  but only while the reading fits (an over-carried-window reading means
  //  the window grew; carrying would print an impossible >100%).
  //  - last probe-sourced: every snapshot on that wire comes from a probe,
  //    so the response refreshes the window each time — carrying would pin a
  //    stale window forever. Adopt the response's own window.
  const derivedLens = last != null && last.source !== 'probe'
  const maxTokens =
    derivedLens && sameModel && last.maxTokens > 0 && totalTokens <= last.maxTokens
      ? last.maxTokens
      : responseMax
  // NOTE on a compaction-shrunk backend (response window ≠ advertised): the
  // first correction after a derived snapshot carries the advertised window,
  // and every correction after that (last is probe-sourced) uses the CLI's
  // own lens — a ONE-TIME jump to the operative denominator, then stable.
  // That is deliberate: the CLI's own window is what its auto-compact timing
  // actually uses.
  // rawMaxTokens ALWAYS equals maxTokens. The client's contextWindowTokens()
  // prefers rawMaxTokens as its denominator, and the derived snapshots set
  // both to the same context window — a divergent pair would make the bar
  // render a different fill than the served percentage. The resolved-vs-
  // advertised distinction lives in the auto-compact THRESHOLD only.
  const out: LiteContextUsage = {
    totalTokens,
    maxTokens,
    rawMaxTokens: maxTokens,
    percentage: (totalTokens / maxTokens) * 100,
    model,
    source: 'probe',
  }
  // Carried only when the provider had to price the total: an absent field
  // means totalTokens IS the measurement, so the gate can use one expression.
  const measured = r.measuredTotalTokens
  if (typeof measured === 'number' && Number.isFinite(measured) && measured >= 0 && measured !== totalTokens) {
    out.measuredTotalTokens = Math.round(measured)
  }
  if (typeof r.autoCompactThreshold === 'number' && Number.isFinite(r.autoCompactThreshold) && r.autoCompactThreshold >= 0) {
    out.autoCompactThreshold = Math.round(r.autoCompactThreshold)
  } else if (
    sameModel
    && typeof last?.autoCompactThreshold === 'number'
    // A threshold computed for a LARGER window must not tag along onto a
    // smaller adopted one — the client renders the marker at
    // threshold/maxTokens with no clamp, and 967000/200000 pins it at 483%.
    && last.autoCompactThreshold <= maxTokens
  ) {
    // Carry even when the response says auto-compact is DISABLED: the marker
    // is the drag handle that re-enables + pins, so it needs a position. The
    // readout says "off"; dropping the threshold would hide the handle.
    out.autoCompactThreshold = last.autoCompactThreshold
  }
  if (typeof last?.maxOutputTokens === 'number' && sameModel) out.maxOutputTokens = last.maxOutputTokens
  // `isAutoCompactEnabled` is the CLI's own on/off. Only a present boolean
  // stamps it; a silent response carries the previous same-model answer rather
  // than wiping a known state when applyContextUsage replaces the snapshot.
  if (typeof r.isAutoCompactEnabled === 'boolean') out.autoCompactEnabled = r.isAutoCompactEnabled
  else if (sameModel && last && last.autoCompactEnabled !== undefined) {
    out.autoCompactEnabled = last.autoCompactEnabled
  }
  // Per-call lens buckets: fresh from the response where reported and sane
  // (same shared rule Guard 1 applies on the result path — a bucket must fit
  // BOTH its measuring lens (the response's window) and the rendered
  // denominator, whichever is smaller), omitted otherwise (never carried
  // from `last` — see the doc above).
  const api = r.apiUsage
  const a = (api && typeof api === 'object' ? api : undefined) as {
    cache_read_input_tokens?: unknown
    cache_creation_input_tokens?: unknown
    output_tokens?: unknown
  } | undefined
  const bucketBound = Math.min(responseMax, maxTokens)
  const cacheRead = saneCacheBucket(a?.cache_read_input_tokens, bucketBound)
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead
  const cacheCreation = saneCacheBucket(a?.cache_creation_input_tokens, bucketBound)
  if (cacheCreation !== undefined) out.cacheCreationTokens = cacheCreation
  const output = saneCacheBucket(a?.output_tokens, bucketBound)
  if (output !== undefined) out.outputTokens = output
  return out
}

/** The wire shape where the top-level usage CANNOT be verified: the SDK type
 *  is `iterations?: IterationUsage[] | null`, and both degenerate values ride
 *  the aggregate bug — an EMPTY array and a NULL array are what
 *  aggregate-reporting backends emit atop a billing-sum top-level usage (a
 *  real session cached 995,023/1M = 99.5% off it while the CLI's own
 *  accounting said 16%), while an ABSENT field means a pre-iteration CLI
 *  whose top-level usage IS the one call's prompt. Populated arrays gave the
 *  derivation an exact last-iteration snapshot. Kept as a predicate so the
 *  derive gate and the reconcile fire gate can't drift apart when the wire
 *  evolves.
 *  @internal — exported for unit tests; not part of the module's public API. */
export function resultUsageUnverifiable(msg: unknown): boolean {
  const usage = (msg as { usage?: { iterations?: unknown } } | null | undefined)?.usage
  if (usage?.iterations === undefined) return false
  if (usage.iterations === null) return true
  return Array.isArray(usage.iterations) && usage.iterations.length === 0
}

/** Build a LiteContextUsage from a `result` SDK message. Returns null when
 *  the message lacks the expected fields (e.g. result errors before the
 *  API call landed).
 *
 *  `facts` are the CLI's own auto-compact numbers when a previous
 *  getContextUsage() supplied them (see SdkAutoCompactFacts). They win over
 *  the locally-derived threshold whenever their model still matches this
 *  turn's; otherwise the formula is the fallback, as it always was.
 *  @internal — exported only for unit tests; not part of the module's
 *              public API. */
export function liteContextUsageFromResult(
  msg: SDKMessage,
  facts?: SdkAutoCompactFacts,
  opts?: {
    allowUnverifiableFallback?: boolean
    /** The session's spawn-intent auto-compact window (absolute tokens,
     *  Options.settings.autoCompactWindow). When positive it REPLACES the
     *  model's advertised context window in the threshold FALLBACK derivation
     *  only — the bar's maxTokens/percentage keep the model's real window —
     *  so a 1M model spawned with a 200k window warns at ~167k, not ~967k.
     *  CLI-reported facts still win over either derivation. */
    windowOverride?: number
    /** Prior snapshot to carry `autoCompactEnabled` from when facts cannot
     *  stamp it (no facts / model mismatch). A result rebuilds the snapshot
     *  from scratch — without this carry, a probe-painted `off` is wiped the
     *  moment a turn ends. Only the enabled bit is read; `model` gates the
     *  carry so a switch cannot paint the old model's config on the new bar. */
    cached?: { model?: string; autoCompactEnabled?: boolean | null }
  },
): LiteContextUsage | null {
  if (msg.type !== 'result') return null
  // The result message's `usage` and `modelUsage` shapes are SDK-specific
  // and broader than what we read here — cast through unknown so we can
  // pick out only the numeric fields we care about. Missing fields fall
  // back to 0 below.
  type IterationUsage = {
    type?: string
    input_tokens?: number
    cache_creation_input_tokens?: number | null
    cache_read_input_tokens?: number | null
    output_tokens?: number
  }
  const result = msg as unknown as {
    usage?: IterationUsage & { iterations?: IterationUsage[] | null }
    modelUsage?: Record<string, { contextWindow?: number; maxOutputTokens?: number }>
  }
  const usage = result.usage
  const modelUsage = result.modelUsage
  if (!usage || !modelUsage) return null

  // Always log the raw payload so we can diagnose context-usage issues.
  // This fires once per turn (when a result message lands). The JSON.stringify
  // calls are gated behind an enabled() check because the variadic log.debug
  // would otherwise evaluate them eagerly at the default info level —
  // `usage.iterations` can be a sizable array, so building it per turn is
  // pure waste when debug is off. Deliberately BEFORE the aggregate-capable
  // refusal below — the payload shape on that wire is exactly what this dump
  // exists to diagnose. (model/contextWindow are picked further down, so
  // this dump logs the modelUsage keys instead.)
  if (log.enabled('debug')) {
    log.debug(
      `[context-usage] raw payload (models=${JSON.stringify(Object.keys(modelUsage))}): ` +
      `top-level=${JSON.stringify({
        input_tokens: usage.input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
      })} ` +
      `iterations=${JSON.stringify(usage.iterations ?? null)}`,
    )
  }

  // Aggregate-capable wire: `iterations` present and EMPTY (or null — the
  // SDK type allows both, and aggregate backends serialize the empty list as
  // either). On this wire the top-level usage is UNVERIFIABLE — a turn's
  // billing sum (multi-call) and an honest single-call prompt are
  // indistinguishable, and on the backends that report this shape it is in
  // fact the billing sum (a real session cached 995,023/1M = 99.5% here
  // while the CLI's own accounting said 16%). The turn-end reconcile probe
  // is the source of truth on this wire; deriving here would broadcast a
  // possibly-inflated number that the probe then corrects ~300ms later — a
  // guaranteed near-100% flicker every turn. See resultUsageUnverifiable /
  // PumpDeps.reconcileContextUsage.
  //
  // Providers whose handle exposes NO getContextUsage can never be probed —
  // for them the unverifiable fallback stays available (a live, possibly
  // inflated bar beats a frozen one). The pump decides.
  if (resultUsageUnverifiable(result) && !opts?.allowUnverifiableFallback) return null

  // Pick the model with a contextWindow set. In practice modelUsage has
  // exactly one entry per turn — but we iterate defensively.
  let model = ''
  let contextWindow = 0
  let maxOutputTokens: number | undefined
  for (const [name, info] of Object.entries(modelUsage)) {
    if (info?.contextWindow && info.contextWindow > 0) {
      model = name
      contextWindow = info.contextWindow
      maxOutputTokens = info.maxOutputTokens
      break
    }
  }
  if (contextWindow <= 0) return null

  // Context-window usage = the prompt size of the most recent regular
  // sampling iteration. We must:
  //   1. Skip non-'message' iteration types. 'compaction' iterations
  //      report the SIZE OF THE SUMMARIZED SOURCE MATERIAL in
  //      `input_tokens` (can be many millions — far past any model's
  //      window). 'advisor_message' iterations are internal sub-calls
  //      that don't reflect what the user-facing model "saw".
  //   2. Fall back to top-level `usage` only when iterations is absent
  //      or empty (single-call turn — top-level == that one call).
  // Per Anthropic SDK docs: "Calculate the true context window size
  // from the last iteration." — but only the last `message` iteration.
  let source: IterationUsage = usage
  if (usage.iterations && usage.iterations.length > 0) {
    let pickedMessage = false
    for (let i = usage.iterations.length - 1; i >= 0; i--) {
      if (usage.iterations[i].type === 'message') {
        source = usage.iterations[i]
        pickedMessage = true
        break
      }
    }
    // No 'message' iteration in this turn (e.g. a turn that's purely
    // compaction). Return null rather than reporting a bogus 100% — the
    // previous fallback to "last iteration of any kind" silently clamped
    // to contextWindow, producing the 1000k/1000k bug.
    if (!pickedMessage) {
      log.debug(
        `[context-usage] no 'message' iteration found ` +
        `(types=${usage.iterations.map((it) => it.type).join(', ')}); ` +
        `skipping update to avoid false 100% reading`,
      )
      return null
    }
  }
  // Surface the cache buckets of the picked iteration so the UI can show
  // cache hit rate, plus its output_tokens for the throughput readout, and
  // resolve the auto-compact threshold — the CLI's own value when we have a
  // matching one cached, else derived from the effective window (the
  // spawn-intent window when one is set, else the model's context window).
  const effectiveWindow =
    opts?.windowOverride && opts.windowOverride > 0 ? opts.windowOverride : contextWindow
  return assembleLiteUsage({
    inputTokens: source.input_tokens ?? 0,
    cacheCreation: source.cache_creation_input_tokens,
    cacheRead: source.cache_read_input_tokens,
    outputTokens: source.output_tokens,
    contextWindow,
    model,
    autoCompactThreshold: resolveAutoCompactThreshold(facts, model, effectiveWindow, maxOutputTokens),
    maxOutputTokens,
    // Only a same-model fact set may stamp enabled — a model switch makes the
    // cached answer describe a different CLI configuration. Otherwise carry
    // the prior snapshot's state so a probe-painted `off` survives turn end.
    autoCompactEnabled:
      facts && facts.model === model && typeof facts.enabled === 'boolean'
        ? facts.enabled
        : opts?.cached && opts.cached.model === model
          ? opts.cached.autoCompactEnabled
          : undefined,
    source: 'result',
  })
}

/** Build a LiteContextUsage from an `assistant` SDK message, reusing the
 *  context-window / model / threshold carried by the last `result`-derived
 *  snapshot. This is what lets the bar refresh MID-TURN (per API response)
 *  instead of only at turn end dmatching the Claude CLI's cadence. Returns
 *  null when there is no cached context window yet (the very first turn,
 *  before any `result` has landed), when the assistant message lacks a
 *  usable usage payload, or when it is a subagent frame (parent_tool_use_id
 *  set) whose own context window would misrepresent the main thread.
 *
 *  NOT valid on the aggregate-reporting wire: there the live assistant frame
 *  carries the message_start usage, which under-reports the prompt (a non-zero
 *  input_tokens with no cache buckets). The pump gates this helper off on that
 *  wire (see Session.aggregateUsageWire) and lets the turn-end reconcile probe
 *  — the CLI's own accounting — be the sole authority, so the bar holds its
 *  last-good value mid-turn instead of oscillating down to the partial reading.
 *  @internal — exported only for unit tests; not part of the module's
 *              public API. */
export function liteContextUsageFromAssistant(
  msg: SDKMessage,
  cached: LiteContextUsage | undefined,
): LiteContextUsage | null {
  if (msg.type !== 'assistant') return null
  // Subagent assistant frames carry their own (smaller) context window;
  // updating the main-thread bar from them would be misleading.
  if (getParentToolUseId(msg) != null) return null
  if (!cached || !cached.maxTokens || cached.maxTokens <= 0) return null
  const beta = (
    msg as unknown as {
      message?: {
        usage?: {
          input_tokens?: number
          cache_creation_input_tokens?: number | null
          cache_read_input_tokens?: number | null
          output_tokens?: number | null
        }
      }
    }
  ).message?.usage
  if (!beta) return null
  // `input_tokens` on a BetaMessage usage is the non-cached prompt portion;
  // the true prompt size sums all three input buckets (Anthropic docs).
  return assembleLiteUsage({
    inputTokens: beta.input_tokens ?? 0,
    cacheCreation: beta.cache_creation_input_tokens,
    cacheRead: beta.cache_read_input_tokens,
    outputTokens: beta.output_tokens,
    contextWindow: cached.maxTokens,
    model: cached.model,
    // Carry the threshold forward from the last `result` so the warning
    // stays live between turn-end refreshes.
    autoCompactThreshold: cached.autoCompactThreshold,
    maxOutputTokens: cached.maxOutputTokens,
    autoCompactEnabled: cached.autoCompactEnabled,
    source: 'assistant',
  })
}
