// Session recap generator — state machine.
//
// This module is the single owner of `session.recap`. Three things live
// here:
//   1. The pure transcript-extraction + LLM-call helpers (extractHistory,
//      buildTranscript, callAnthropic, detectLanguage).
//   2. `RecapManager` — a small state machine whose two public verbs are
//      `invalidate(sessionId)` and `requestGenerate(sessionId)`. It owns
//      the lifecycle (`pending → ready/error`), the in-flight dedup, and
//      the broadcast.
//   3. The recap is not a synthetic `type:'recap'` SDK message in
//      session.history any more. It lives on `session.recap` and is
//      pushed to clients via the `session-recap-update` WS frame
//      (carried inside SessionInfo on full updates too).
//
// Invariants (enforced by the route layer + this module):
//   - We NEVER generate a recap while `phaseOf(session) !== 'idle'`.
//     The route returns 409/410/412 in those cases; clients also gate
//     auto-fire on phase. Belt + braces.
//   - We NEVER store an error in cache. A failed run leaves
//     session.recap with `status:'error'`; the next requestGenerate
//     re-tries from scratch.
//   - We do NOT persist recap to disk (per spec). Server restart drops
//     all recaps; the client's idle timer will re-arm and regenerate.

import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { config as serverConfig } from './config.js'
import { callAnthropicMessages, type AuxLlmTarget } from './anthropic-api.js'
import type { SessionRecap, SessionRecapStats } from '../shared/session-info.js'
import type { UsageAuxReading } from '../shared/usage.js'
import { stripHandles } from '../shared/attachment-handle.js'
import { HttpError } from './errors.js'

// ── Types ──────────────────────────────────────────────────────────

export type { SessionRecap, SessionRecapStats } from '../shared/session-info.js'

/** Hooks the recapManager calls back into the SessionManager.
 *  Kept as a thin interface so this module never imports
 *  SessionManager and the unit tests can mock both sides. */
export interface RecapManagerDeps {
  /** Current SessionPhase. recapManager refuses to generate when not 'idle'. */
  getPhase: (sessionId: string) => 'idle' | 'working' | 'terminated' | 'dormant' | 'unknown'
  /** Live message history for the session (snapshot). Returns null
   *  when the session is dormant — recapManager surfaces a 412. */
  getHistory: (sessionId: string) => SDKMessage[] | null
  /** Endpoint + credential + resolved model for a session's recap call, from
   *  SessionManager.auxTargetFor — see AuxLlmTarget. */
  getTarget?: (sessionId: string) => AuxLlmTarget | undefined
  /** Mutator: write the session's recap field. The caller is expected
   *  to also broadcast (via broadcastRecap). recapManager calls these
   *  in pairs after every transition. */
  setRecap: (sessionId: string, recap: SessionRecap | undefined) => void
  /** Push a `session-recap-update` to the session's subscribers AND
   *  fan out a session-update on the global channel so the sidebar
   *  recap-status indicator (if any) stays current. */
  broadcastRecap: (sessionId: string, recap: SessionRecap | undefined) => void
  /** Optional auxiliary-usage sink: one reading per recap LLM call. The
   *  SessionManager forwards it to its AuxUsageTracker under 'recap'. */
  recordUsage?: (sessionId: string, usage: UsageAuxReading, model: string) => void
}

// ── Language detection ─────────────────────────────────────────────
//
// (Unchanged from the previous revision — see git history for the long
// design note. Counts non-Latin script characters in user-role text and
// returns a language label, or null for Latin-script transcripts where
// the LLM has to infer English/French/Spanish/etc. from context.)

export function detectLanguage(userText: string): string | null {
  let cjk = 0
  let kana = 0
  let hangul = 0
  let cyrillic = 0
  let arabic = 0
  let hebrew = 0
  let thai = 0
  let devanagari = 0
  for (const ch of userText) {
    const cp = ch.codePointAt(0)
    if (cp == null) continue
    if (
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0x1100 && cp <= 0x11ff) ||
      (cp >= 0x3130 && cp <= 0x318f) ||
      (cp >= 0xa960 && cp <= 0xa97f) ||
      (cp >= 0xd7b0 && cp <= 0xd7ff)
    ) hangul++
    else if (cp >= 0x3040 && cp <= 0x30ff) kana++
    else if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x20000 && cp <= 0x2ebef) ||
      (cp >= 0x30000 && cp <= 0x3134f) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x2f800 && cp <= 0x2fa1f)
    ) cjk++
    else if (cp >= 0x0400 && cp <= 0x04ff) cyrillic++
    else if (cp >= 0x0600 && cp <= 0x06ff) arabic++
    else if (cp >= 0x0590 && cp <= 0x05ff) hebrew++
    else if (cp >= 0x0e00 && cp <= 0x0e7f) thai++
    else if (cp >= 0x0900 && cp <= 0x097f) devanagari++
  }
  const MIN = 4
  if (hangul >= MIN) return 'Korean (한국어)'
  if (kana >= MIN) return 'Japanese (日本語)'
  if (cjk >= MIN) return 'Chinese (中文)'
  if (cyrillic >= MIN) return 'Russian (Русский)'
  if (arabic >= MIN) return 'Arabic (العربية)'
  if (hebrew >= MIN) return 'Hebrew (עברית)'
  if (thai >= MIN) return 'Thai (ไทย)'
  if (devanagari >= MIN) return 'Hindi (हिन्दी)'
  return null
}

// ── History extraction ─────────────────────────────────────────────

export interface ExtractedLine {
  role: 'User' | 'Assistant' | 'System'
  text: string
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return stripHandles(content)
  if (!Array.isArray(content)) return ''
  const joined = (content as Array<{ type?: string; text?: string }>)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
  return stripHandles(joined)
}

function extractToolNames(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return (content as Array<{ type?: string; name?: string }>)
    .filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
    .map((b) => b.name as string)
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

export function extractHistory(messages: SDKMessage[]): {
  lines: ExtractedLine[]
  stats: SessionRecapStats
  language: string | null
} {
  const lines: ExtractedLine[] = []
  const toolSet = new Set<string>()
  let userTurns = 0
  let assistantTurns = 0
  let totalCost = 0
  let totalDuration = 0
  let userTextBuf = ''

  for (const msg of messages) {
    const m = msg as Record<string, unknown>
    const type = m.type as string

    if (type === 'user') {
      const content = (m as { message?: { content?: unknown } }).message?.content
      if (m.isCompactSummary === true) {
        const text = extractText(content)
        // Keep prior compaction context for the NEXT recap/compaction, but do
        // not count it as a human turn or use it to infer the user's language.
        if (text) lines.push({ role: 'System', text: text.trim() })
        continue
      }
      if (Array.isArray(content)) {
        const hasToolResult = (content as Array<{ type?: string }>).some((b) => b.type === 'tool_result')
        const hasText = (content as Array<{ type?: string; text?: string }>).some(
          (b) => b.type === 'text' && b.text,
        )
        if (hasToolResult && !hasText) continue
      }
      const text = extractText(content)
      if (!text) continue
      userTurns++
      userTextBuf += text + '\n'
      lines.push({ role: 'User', text: truncate(text.trim(), 500) })
    } else if (type === 'assistant') {
      const content = (m as { message?: { content?: unknown } }).message?.content
      const text = extractText(content)
      for (const name of extractToolNames(content)) toolSet.add(name)
      if (text) {
        assistantTurns++
        lines.push({ role: 'Assistant', text: truncate(text.trim(), 500) })
      }
    } else if (type === 'result') {
      const cost = (m as { total_cost_usd?: number }).total_cost_usd
      if (typeof cost === 'number') totalCost = cost
      const dur = (m as { duration_ms?: number }).duration_ms
      if (typeof dur === 'number') totalDuration += dur
    }
  }

  const stats: SessionRecapStats = {
    messageCount: messages.length,
    userTurns,
    assistantTurns,
    totalCostUsd: Math.round(totalCost * 10000) / 10000,
    durationMs: Math.round(totalDuration),
    toolsUsed: [...toolSet].sort(),
  }
  const language = detectLanguage(userTextBuf)
  return { lines, stats, language }
}

export function buildTranscript(
  lines: ExtractedLine[],
  language: string | null,
  opts?: { tailHint?: string },
): string {
  const CHAR_BUDGET = 12_000
  const formatted = lines.map((l, i) => `[${i + 1}] ${l.role}: ${l.text}`)
  const tailHint =
    opts?.tailHint ??
    (language
      ? `\n\n---\nWrite the recap summary in ${language}.`
      : `\n\n---\nWrite the recap summary in the same language the user uses in their messages above.`)
  const effectiveBudget = CHAR_BUDGET - tailHint.length
  const total = formatted.reduce((n, s) => n + s.length + 1, 0)
  if (total <= effectiveBudget) return formatted.join('\n') + tailHint

  // Compact summaries are prior context, not disposable middle chatter.
  // Reserve their full text first, then apply the ordinary head/tail window
  // to User/Assistant lines with the budget that remains. If the summaries
  // alone exceed the soft budget, preserving that context takes precedence;
  // truncating them would lose the next-step state a later recap needs.
  const preserved = new Set(lines.flatMap((line, i) => line.role === 'System' ? [i] : []))
  const ordinary = lines.flatMap((line, i) => line.role !== 'System' ? [i] : [])
  const selected = new Set(preserved)
  let budget = effectiveBudget - [...selected].reduce((n, i) => n + formatted[i].length + 1, 0) - 40
  const head: number[] = []
  for (const i of ordinary.slice(0, 3)) {
    if (budget - formatted[i].length - 1 < 0) break
    head.push(i)
    selected.add(i)
    budget -= formatted[i].length + 1
  }
  const tail: number[] = []
  for (const i of ordinary.slice(head.length).reverse()) {
    const line = formatted[i]
    if (budget - line.length - 1 < 0) break
    tail.unshift(i)
    selected.add(i)
    budget -= line.length + 1
  }
  const omitted = ordinary.length - head.length - tail.length
  const tailSet = new Set(tail)
  const body: string[] = []
  let omissionWritten = omitted === 0
  for (let i = 0; i < formatted.length; i++) {
    if (!selected.has(i)) continue
    if (!omissionWritten && tailSet.has(i)) {
      body.push(`[... ${omitted} messages omitted ...]`)
      omissionWritten = true
    }
    body.push(formatted[i])
  }
  if (!omissionWritten) body.push(`[... ${omitted} messages omitted ...]`)
  return body.join('\n') + tailHint
}

// ── Anthropic API ──────────────────────────────────────────────────

function buildSystemPrompt(language: string | null): string {
  // Philosophy borrowed from Claude Code's away-summary: lead with the
  // high-level task and the next step, not a status-report inventory.
  // Our twist — the UI already surfaces message count / cost / duration /
  // tool list as stats, so we tell the model NOT to restate them. That
  // retires the old "list every file & tool involved" bullet, which
  // produced inventory-style recaps redundant with the stats row.
  const intro = `You write a session recap for someone returning to a Claude Code session after stepping away. They already see the message count, cost, duration, and tool list in the UI, so do NOT restate those. Write 2-4 short sentences in plain prose:
1. The high-level task — what they are building or debugging, not implementation details.
2. Where things stand — completed, in progress, blocked, or errored.
3. The concrete next step, if one is apparent.
Name a file or code element only when it is load-bearing for understanding the task. Skip status-report prose, commit-style recaps, greetings, and sign-offs. Start directly.`

  const formatRule = `FORMAT: Write in natural prose only — no JSX or HTML tags (no <>, </>, <Component>). Reference code elements by wrapping them in backticks, not angle brackets.`

  const languageRule = language
    ? `LANGUAGE: Write the entire summary in ${language}. Keep file paths, error messages, and code identifiers verbatim, but write all surrounding prose in ${language} — even if most of the transcript is English.`
    : `LANGUAGE: Write in the same language the user uses in their "User:" turns. Do not default to English unless the user writes in English. Keep file paths, error messages, and code identifiers verbatim.`

  return `${intro}

${formatRule}

${languageRule}`
}

async function callAnthropic(
  transcript: string,
  language: string | null,
  target?: AuxLlmTarget,
  onUsage?: (usage: UsageAuxReading, model: string) => void,
): Promise<string> {
  // The model arrives fully resolved (profile override → session model)
  // together with the credentials of the SESSION's own profile — see
  // SessionManager.auxTargetFor.
  const model = target?.model
  if (!model) throw new Error('No recap model configured and the session has no model')
  const text = await callAnthropicMessages({
    model,
    target,
    system: buildSystemPrompt(language),
    userContent: transcript,
    // 2048: reasoning models (GLM / DeepSeek on Anthropic-compatible
    // gateways) emit a `thinking` block that consumes max_tokens BEFORE the
    // summary text. 1000 was sized for the summary alone; measured thinking
    // runs 100–500+ tokens, so the extra headroom keeps the summary itself
    // from being truncated (stop_reason=max_tokens) on reasoning models.
    maxTokens: 2048,
    temperature: 0,
    caller: 'recap',
    onUsage,
  })
  return text.replace(/<\/?React\.Fragment\s*>|<>|<\/>/g, '').replace(/\s{2,}/g, ' ').trim()
}

// ── State machine ──────────────────────────────────────────────────

/** Owns the recap lifecycle for every session. One instance per
 *  SessionManager. Public surface is intentionally tiny — `invalidate`
 *  on every conversation mutation, `requestGenerate` on every recap
 *  trigger (manual or automatic). All edge cases (concurrent requests,
 *  busy session, dormant session, missing auth) are handled inside.
 *
 *  Why a class rather than module-level state: the previous file used
 *  module-scope Maps for cache + inflight, which made per-instance
 *  isolation in tests painful and tied recap lifetime to the process
 *  rather than the SessionManager that owns it. */
export class RecapManager {
  private deps: RecapManagerDeps
  /** In-flight LLM calls keyed by sessionId. A second concurrent
   *  requestGenerate hits the same promise — no double-spend. */
  private inflight = new Map<string, Promise<SessionRecap>>()
  /** Monotonic generation counter per session. Bumped on every
   *  invalidate(); the in-flight #doGenerate snapshots the value at
   *  start and #applyResult drops the final ready/error write when the
   *  current generation has moved on. The transient 'pending' write is
   *  still broadcast so the UI can show progress before invalidation. */
  private generation = new Map<string, number>()

  constructor(deps: RecapManagerDeps) {
    this.deps = deps
  }

  /** Drop any stored recap for a session. Called from SessionManager
   *  on every conversation mutation (send, sendContent, delete,
   *  unload). The next requestGenerate triggers a fresh LLM call. */
  invalidate(sessionId: string): void {
    this.deps.setRecap(sessionId, undefined)
    this.deps.broadcastRecap(sessionId, undefined)
    // Bump the generation so any in-flight LLM call landing after this
    // point is recognised as stale and discarded by #applyResult. We do
    // NOT cancel the in-flight call itself — the network round-trip is
    // already paid for, dropping the result is cleaner than tearing
    // down the AbortController plumbing.
    this.generation.set(sessionId, (this.generation.get(sessionId) ?? 0) + 1)
  }

  /** Remove all in-memory state for a session. Called from SessionManager
   *  unload() after invalidate() to prevent the generation map from growing
   *  unboundedly across many session lifecycles. */
  cleanup(sessionId: string): void {
    this.generation.delete(sessionId)
  }

  /**
   * Request a recap for a session. Returns the resulting `SessionRecap`.
   * Throws `HttpError` for unrecoverable cases the route layer should
   * surface verbatim:
   *   409 — phase !== 'idle' (working / queued / pending permission)
   *   410 — phase === 'terminated'
   *   412 — phase === 'dormant' (session unloaded; resume first)
   *   404 — phase === 'unknown' (session not in the manager's map)
   *
   * Dispatch rules: every call on a session with no in-flight generation
   * dispatches a FRESH generation (there is no ready-cache here — the
   * uuid-fingerprint cache exists only in the legacy generateRecap shim
   * below). Re-spending is prevented client-side: the auto-fire path only
   * fires when session.recap is undefined, and a manual Alt+R
   * re-generating on purpose is the documented behavior (its fresh stamp
   * is what reopens a dismissed window).
   *   - status:'pending' from a previous in-flight call dedups — a
   *     concurrent second caller awaits the same promise.
   */
  async requestGenerate(sessionId: string): Promise<SessionRecap> {
    const phase = this.deps.getPhase(sessionId)
    switch (phase) {
      case 'unknown':
        throw new HttpError(404, `session ${sessionId} not found`)
      case 'terminated':
        throw new HttpError(410, `session ${sessionId} is terminated — recap unavailable`)
      case 'dormant':
        throw new HttpError(
          412,
          `session ${sessionId} is dormant — resume it before generating a recap`,
        )
      case 'working':
        throw new HttpError(
          409,
          `session ${sessionId} is busy — wait for the current turn to finish before generating a recap`,
        )
      case 'idle':
        break
      default: {
        const _exhaustive: never = phase
        throw new HttpError(500, `unexpected phase: ${_exhaustive}`)
      }
    }

    // In-flight dedup — second concurrent caller reuses the first's
    // promise instead of double-spending on the LLM.
    const existing = this.inflight.get(sessionId)
    if (existing) return existing

    const history = this.deps.getHistory(sessionId)
    if (!history) {
      // Race: phase said idle but history disappeared (session was
      // unloaded between the phase check and here). Treat as 412.
      throw new HttpError(412, `session ${sessionId} is no longer available`)
    }

    const promise = this.#doGenerate(sessionId, history)
    this.inflight.set(sessionId, promise)
    try {
      return await promise
    } finally {
      this.inflight.delete(sessionId)
    }
  }

  /** Drive one generation cycle: extract → call LLM → apply.
   *  Sets `pending` immediately so live subscribers see the loading
   *  state without waiting for the API round-trip. */
  async #doGenerate(sessionId: string, history: SDKMessage[]): Promise<SessionRecap> {
    const { lines, stats, language } = extractHistory(history)
    // Snapshot the generation at dispatch. invalidate() bumps it; the
    // final ready/error apply is then recognised as stale and dropped.
    const gen = this.generation.get(sessionId) ?? 0
    // Generation identity: stamped ONCE at dispatch and reused on every
    // recap write of this cycle (pending/ready/error). The client keys the
    // recap window's dismissal on it (ChatPanel's recapDismissedAt): the
    // pending frame must carry it — a pending recap without a stamp cannot
    // be dismissed (its undefined collapses to the "no dismissal" null
    // sentinel, making the close button a no-op while loading) — and
    // ready/error must REUSE it, so a card dismissed while loading stays
    // dismissed when that same generation completes. A new generation
    // (invalidate → fresh requestGenerate) stamps fresh, which is what
    // auto-reopens the window for a genuinely new recap.
    const generatedAt = Date.now()

    // Empty session: synthesize a ready recap with no LLM call. Same
    // behaviour as the old empty-session shortcut, but now the result
    // also lands on session.recap so the UI can render it consistently.
    if (lines.length === 0) {
      const empty: SessionRecap = {
        status: 'ready',
        summary: 'No messages yet.',
        stats,
        generatedAt,
      }
      this.#applyResult(sessionId, empty, gen)
      return empty
    }

    // One target lookup for the whole cycle: the SESSION's profile (endpoint +
    // token) and its resolved model. Not the globally active profile — a
    // session pinned elsewhere must not spend this profile's key.
    const target = this.deps.getTarget?.(sessionId)

    // Auth check up-front — the LLM call would fail anyway, but failing
    // here gives a sharper error message than the generic fetch error.
    if (!target?.authToken) {
      const errored: SessionRecap = {
        status: 'error',
        error: "Recap unavailable: the session's profile has no authToken configured. Set authToken in config.json.",
        generatedAt,
      }
      this.#applyResult(sessionId, errored, gen)
      // Throw so the route returns the error to the explicit caller too.
      throw new Error(errored.error ?? 'authToken not configured')
    }

    // Mark pending so live clients show the loading state immediately.
    // The write passes `gen` like the final applies — it is safe to drop
    // when stale; in practice the gate cannot trip here because this runs
    // synchronously before the first await, so nothing can bump the
    // generation between the snapshot above and this write. It carries
    // the dispatch stamp (see `generatedAt` above) so the card can be
    // dismissed while loading.
    const pending: SessionRecap = { status: 'pending', generatedAt }
    this.#applyResult(sessionId, pending, gen)

    try {
      const transcript = buildTranscript(lines, language)
      const summary = await callAnthropic(transcript, language, target, (usage, model) => {
        this.deps.recordUsage?.(sessionId, usage, model)
      })
      const ready: SessionRecap = {
        status: 'ready',
        summary,
        stats,
        generatedAt,
      }
      this.#applyResult(sessionId, ready, gen)
      return ready
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const errored: SessionRecap = {
        status: 'error',
        error: message,
        generatedAt,
      }
      this.#applyResult(sessionId, errored, gen)
      // Re-throw so the route caller sees the failure too.
      throw err
    }
  }

  /** Write + broadcast in one place. Two staleness gates:
   *
   *  1. `gen` — if invalidate() bumped the generation while this LLM
   *     call was in flight, the result is stale; drop it instead of
   *     overwriting the freshly-cleared cache with a stale ready/error.
   *     The gate is bypassed when no `gen` is supplied (legacy callers).
   *
   *  2. phase — if the session has gone away (terminated/dormant/
   *     unknown) between dispatch and result, the setRecap target may
   *     not exist; skip the write and broadcast. */
  #applyResult(sessionId: string, recap: SessionRecap, gen?: number): void {
    if (gen !== undefined) {
      const current = this.generation.get(sessionId) ?? 0
      if (current !== gen) return
    }
    const phase = this.deps.getPhase(sessionId)
    if (phase === 'unknown' || phase === 'terminated' || phase === 'dormant') return
    this.deps.setRecap(sessionId, recap)
    this.deps.broadcastRecap(sessionId, recap)
  }
}

// ── Backwards-compat shim ──────────────────────────────────────────
//
// A few legacy call sites (the test file, and recap.test.ts) still
// import `generateRecap` and `invalidateRecapCache` from this module.
// We keep them as thin wrappers around a module-local RecapManager
// instance that mocks the SessionManager interaction so the existing
// pure-extraction tests keep working without rewriting them.
//
// New code should NOT import these — go through SessionManager's
// recapManager instance instead.

interface LegacyEntry { history: SDKMessage[] }
const legacyState = new Map<string, LegacyEntry>()
const legacyRecaps = new Map<string, SessionRecap>()
const legacyManager = new RecapManager({
  getPhase: (id) => (legacyState.has(id) || legacyRecaps.has(id) ? 'idle' : 'unknown'),
  getHistory: (id) => legacyState.get(id)?.history ?? null,
  // Standalone tests exercise the recap pipeline, not profile resolution, so
  // the shim synthesises a target from the global config — the behaviour the
  // pre-refactor pipeline had. Real sessions go through SessionManager, which
  // resolves the target from the session's OWN profile.
  getTarget: () => ({
    model: serverConfig.recapModel || undefined,
    baseUrl: serverConfig.baseUrl,
    authToken: serverConfig.authToken ?? '',
  }),
  setRecap: (id, recap) => {
    if (recap === undefined) legacyRecaps.delete(id)
    else legacyRecaps.set(id, recap)
  },
  broadcastRecap: () => { /* legacy shim — no broadcast */ },
})

/** @deprecated Legacy shim for the standalone tests. New code should
 *  go through SessionManager.recapManager. */
export async function generateRecap(
  messages: SDKMessage[],
  sessionId: string,
): Promise<{ summary: string; stats: SessionRecapStats; cached: boolean; generatedAt: number }> {
  // Cache-hit emulation: if we already have a ready recap for this id
  // and the history hasn't changed, return it as cached. Mirrors the
  // pre-refactor test expectations.
  const prevHistory = legacyState.get(sessionId)?.history
  const prevReady = legacyRecaps.get(sessionId)
  if (
    prevReady?.status === 'ready' &&
    prevHistory &&
    prevHistory.length === messages.length &&
    prevHistory.every((m, i) => (m as { uuid?: string }).uuid === (messages[i] as { uuid?: string }).uuid)
  ) {
    return {
      summary: prevReady.summary ?? '',
      stats: prevReady.stats ?? emptyRecapStats(),
      cached: true,
      generatedAt: prevReady.generatedAt ?? Date.now(),
    }
  }
  legacyState.set(sessionId, { history: messages })
  // LRU cap mirrors the previous module-level CACHE_MAX_ENTRIES.
  if (legacyState.size > 200) {
    const oldest = legacyState.keys().next().value
    if (oldest) {
      legacyState.delete(oldest)
      legacyRecaps.delete(oldest)
    }
  }
  const recap = await legacyManager.requestGenerate(sessionId)
  // requestGenerate may return any RecapStatus. Only 'ready' carries
  // stats/generatedAt; other statuses surface through the return shape
  // below as defaulted values rather than crashing on a non-null
  // assertion.
  if (recap.status === 'ready') {
    return {
      summary: recap.summary ?? '',
      stats: recap.stats ?? emptyRecapStats(),
      cached: false,
      generatedAt: recap.generatedAt ?? Date.now(),
    }
  }
  // Non-ready (pending/error) — preserve the existing test contract
  // (string summary, zeroed stats) without throwing.
  return {
    summary: '',
    stats: emptyRecapStats(),
    cached: false,
    generatedAt: recap.generatedAt ?? Date.now(),
  }
}

function emptyRecapStats(): SessionRecapStats {
  return {
    messageCount: 0,
    userTurns: 0,
    assistantTurns: 0,
    totalCostUsd: 0,
    durationMs: 0,
    toolsUsed: [],
  }
}

/** @deprecated Legacy shim. Use RecapManager.invalidate via
 *  SessionManager.recapManager. */
export function invalidateRecapCache(sessionId: string): void {
  legacyState.delete(sessionId)
  legacyRecaps.delete(sessionId)
  legacyManager.invalidate(sessionId)
}
