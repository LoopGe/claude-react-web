import { createLogger } from '../../log.js'
import { EFFORT_LEVEL_VALUES, type ModelCapabilities } from '../../../shared/model-capability.js'
import type { ThinkingDisplay, ThinkingSetting } from '../../../shared/session-info.js'
import { parseSseStream, type SseEvent } from './sse.js'
import type { CanonicalEvent } from './canonical.js'

const log = createLogger('native-stream')

export const MAX_API_RETRIES = 10
const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 60_000

/** Extended-thinking token config for one request. `RequestThinking` IS the
 *  shared `ThinkingSetting` (the same type `SessionMeta.thinking` carries);
 *  `buildRequestBody` maps it to the wire's snake_case form. The display mode
 *  is NOT read from here — it travels as `StreamRequest.thinkingDisplay`, so
 *  the live control can distinguish "keep" from "reset". */
export type RequestThinking = ThinkingSetting

/** The API's reasoning-effort ladder (same union as the SDK's EffortLevel). */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Structured-output constraint for one request (the prompt hook's verdict
 *  json_schema). Wire form: `output_config.format` — the API deprecated the
 *  top-level `output_format` field (binary-verified: the pinned SDK migrates
 *  `output_format` into `output_config.format` and rejects sending both). */
export interface RequestOutputFormat {
  type: 'json_schema'
  schema: Record<string, unknown>
}

/** Runtime membership list for the union above — the live-control path
 *  validates against it so an invalid level fails loudly instead of being
 *  silently omitted from the request. */
export const EFFORT_LEVELS: readonly EffortLevel[] = EFFORT_LEVEL_VALUES

/** The beta gate fast mode rides on. */
export const FAST_MODE_BETA = 'fast-mode-2026-02-01'

export interface StreamRequest {
  baseUrl: string
  authToken: string
  model: string
  system: string
  tools: unknown[]
  messages: unknown[]
  /** The route's DECLARED capability set, resolved once by the caller
   *  (`native-session` streamFor). Required, not optional: the wire gates below
   *  must read one resolved fact, and a missing field would silently re-enable
   *  the old id-guessing. There is no fallback from `model` here by design. */
  capabilities: ModelCapabilities
  /** Fork tail appended AFTER the prefix breakpoint logic, verbatim and
   *  WITHOUT cache_control (skipCacheWrite equivalent): a breakpoint here
   *  would cache-write ephemeral suggestion content at 1.25x cost. The
   *  suggestion fork uses it to carry the final assistant response + prompt. */
  appendMessages?: unknown[]
  maxTokens: number
  thinking?: RequestThinking
  /** The session's display mode, tracked apart from the token config:
   *  undefined = API default, 'highlights' is a CLI-only value the API does
   *  not accept. Forwarded only when it is 'summarized' | 'omitted'. */
  thinkingDisplay?: ThinkingDisplay
  /** Reasoning effort. Model-gated at build time: a level the model does not
   *  support is OMITTED, never sent (the API answers 400 for it). */
  effort?: EffortLevel
  /** Fast-mode intent. Model-gated at build time, like `effort`: the
   *  `speed` field AND the beta header are omitted together. */
  fastMode?: boolean
  /** Per-request structured-output constraint (hook verdict rounds). Merged
   *  into `output_config.format` alongside any effort level. */
  outputFormat?: RequestOutputFormat
  signal: AbortSignal
  /** When true, a failed attempt that already yielded events (a mid-stream body
   *  drop, a retryable stream `error` event, or a body that ended before
   *  message_end) is retried by re-issuing the request and emitting a
   *  `{kind:'restart'}` marker, so the caller can rewind its per-round
   *  assembler before the replay. A failure before any event is ALWAYS retried
   *  transparently (the consumer saw nothing) whether or not this is set.
   *  Non-opting consumers keep the surface-the-error behavior for an
   *  already-yielded failure. Set only by the runTurn round stream. */
  supportsRestart?: boolean
  /** Wall-clock budget across ALL retries of ONE request. Bounds the
   *  pathological "hard connection ceiling × many attempts" stall (e.g. a
   *  gateway that kills a stream at ~6 min, so 10 attempts ≈ 60 min). When the
   *  budget is spent the failure is surfaced, not retried. Defaults to
   *  RETRY_BUDGET_MS. */
  retryBudgetMs?: number
}

/** Default wall-clock cap on all retries of one request. Generous enough that
 *  the attempt cap normally binds first; tight enough to end a turn rather than
 *  stall it for an hour on a persistently-dropping upstream. */
export const RETRY_BUDGET_MS = 900_000

/** One decision point for fast mode: both the `speed: 'fast'` body field and
 *  the `anthropic-beta` header follow this answer, so a model switch can never
 *  leave half a fast-mode request behind. The fact comes from the route's
 *  declared capabilities — the same set the UI chip reads, resolved once by
 *  the session. */
function fastModeEnabled(req: StreamRequest): boolean {
  return req.fastMode === true && req.capabilities.fastMode
}

export interface AnthropicApiError extends Error {
  status: number
  retryable: boolean
  retryDelayMs?: number
}

export function apiError(status: number, body: string, retryAfterHeader?: string | null): AnthropicApiError {
  const retryable = status === 408 || status === 429 || status >= 500
  const headerMs = retryAfterHeader !== undefined && retryAfterHeader !== null && retryAfterHeader !== ''
    ? Number(retryAfterHeader) * 1_000
    : NaN
  const err = new Error(`Anthropic API ${status}: ${body.slice(0, 500)}`) as AnthropicApiError
  err.status = status
  err.retryable = retryable
  if (Number.isFinite(headerMs)) err.retryDelayMs = headerMs
  return err
}

/** Is this a thrown-from-body-read TRANSIENT network drop (the upstream closed
 *  a started response stream), as opposed to a genuine parse/logic error?
 *  undici surfaces a remote close as `TypeError: terminated` (cause: a socket
 *  error); the same event also appears as 'other side closed', ECONNRESET, or
 *  'socket hang up'. A bad-SSE `invalid sse data` is NOT a drop and stays
 *  fail-visible — never silently retried. Checks message AND cause (undici
 *  nests the real socket reason under `cause`). */
export function isRetryableStreamDrop(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const cause = (err as { cause?: unknown }).cause
  const causeMsg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  const blob = `${err.message} ${causeMsg}`.toLowerCase()
  return blob.includes('terminated')
    || blob.includes('other side closed')
    || blob.includes('econnreset')
    || blob.includes('socket hang up')
    || blob.includes('premature close')
    || blob.includes('network')
}

/** One mid-stream `error` event type's classification (status + retryability
 *  travel together so adding a type is a single edit). The Anthropic streaming
 *  protocol delivers mid-generation failures as an `error` event on an
 *  otherwise-200 stream: overloaded (529) / rate_limit (429) / api_error (500)
 *  are transient; every other type — invalid request, auth, unknown vendor
 *  types — is a deterministic failure that must surface on its first
 *  occurrence. An unclassified type is deliberately terminal. */
const STREAM_ERROR_CLASSIFICATION = new Map<string, { status: number; retryable: boolean }>([
  ['overloaded_error', { status: 529, retryable: true }],
  ['rate_limit_error', { status: 429, retryable: true }],
  ['api_error', { status: 500, retryable: true }],
])

/** The SSE data types the translator intentionally maps to nothing: `ping`
 *  keepalives, and `message_stop` (message_delta already closed the message).
 *  A type outside this set is logged — gateways deliver real failures as
 *  error/vendor events, and those must never vanish silently. */
const KNOWN_DROPPED_SSE_TYPES = new Set(['ping', 'message_stop'])

/** Turn one mid-stream `error` event payload into the retryable/terminal
 *  shape the attempt classifier understands. Dropping the event would end the
 *  attempt "cleanly" with zero canonical events, which the loop settles as an
 *  EMPTY successful assistant turn — the 2026-12-07 silent-stall incident. */
function streamErrorEvent(data: unknown): AnthropicApiError {
  const detail = (data as { error?: { type?: unknown; message?: unknown } } | null)?.error
  const type = typeof detail?.type === 'string' ? detail.type : 'unknown_error'
  const message = typeof detail?.message === 'string' ? detail.message : ''
  const classification = STREAM_ERROR_CLASSIFICATION.get(type) ?? { status: 400, retryable: false }
  const err = new Error(`Anthropic stream error (${type})${message !== '' ? `: ${message}` : ''}`) as AnthropicApiError
  err.status = classification.status
  err.retryable = classification.retryable
  return err
}

/** Is this one of OUR stream-error-event errors (status + retryable both set)?
 *  Checked before the drop matcher so an error payload whose TEXT happens to
 *  contain a network keyword (e.g. invalid_request_error "bad network config")
 *  is classified by its declared retryability, never by the string heuristic. */
function isStreamApiError(err: unknown): err is AnthropicApiError {
  return err instanceof Error
    && typeof (err as AnthropicApiError).status === 'number'
    && typeof (err as AnthropicApiError).retryable === 'boolean'
}

export type RetryCallback = (info: { attempt: number; maxRetries: number; delayMs: number }) => Promise<void>

const EPHEMERAL = { type: 'ephemeral' } as const

const THINKING_MIN_BUDGET = 1024

/** The wire form of one thinking config. Bare `{type:'enabled'}` (no budget)
 *  has no valid wire form and maps to adaptive. `display` comes from the
 *  separately tracked session display and forwards only the API-supported
 *  'summarized' | 'omitted' — 'highlights' is a CLI-only value.
 *  The enabled budget is clamped to `[1024, max_tokens - 1]`; when
 *  `max_tokens <= 1024` that range is empty, so the budget is left as-is
 *  (1024 wins only when the upper bound is above it). */
function thinkingBody(
  thinking: RequestThinking,
  maxTokens: number,
  display?: ThinkingDisplay,
): Record<string, unknown> {
  if (thinking.type === 'disabled') return { type: 'disabled' }
  const extra = display === 'summarized' || display === 'omitted' ? { display } : {}
  if (thinking.type === 'adaptive' || thinking.budgetTokens === undefined) {
    return { type: 'adaptive', ...extra }
  }
  const budget = maxTokens > THINKING_MIN_BUDGET
    ? Math.max(THINKING_MIN_BUDGET, Math.min(thinking.budgetTokens, maxTokens - 1))
    : thinking.budgetTokens
  return { type: 'enabled', budget_tokens: budget, ...extra }
}

/** Build the Anthropic Messages request body, adding prompt-cache breakpoints
 *  on the stable prefix: system prompt, the last tool, and the last content
 *  block. Never mutates the caller's `tools` / `messages` — the agent loop
 *  reuses its history across turns. */
export function buildRequestBody(req: StreamRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens,
    stream: true,
    system: req.system,
    tools: req.tools,
    messages: req.messages,
  }

  // Thinking is gated on the route's DECLARED capability, not on its id: a
  // session switched to a non-thinking route must stop sending the config,
  // and a route that declared `thinking: true` must keep it even though its id
  // is nothing the old keyword table recognised.
  if (req.thinking && req.capabilities.thinking) {
    body.thinking = thinkingBody(req.thinking, req.maxTokens, req.thinkingDisplay)
  }

  // Effort is likewise declared per route. An unsupported level is omitted
  // rather than sent as a 400, so pinning 'xhigh' survives a switch to a route
  // that only offers 'max'.
  if (req.effort !== undefined && req.capabilities.effort.includes(req.effort)) {
    body.output_config = { effort: req.effort }
  }

  // Structured output shares output_config with effort (the API's single
  // home for both; the deprecated top-level output_format is never sent).
  if (req.outputFormat) {
    body.output_config = { ...(body.output_config as Record<string, unknown> | undefined), format: req.outputFormat }
  }

  if (fastModeEnabled(req)) body.speed = 'fast'

  if (req.system !== '') {
    body.system = [{ type: 'text', text: req.system, cache_control: EPHEMERAL }]
  }

  if (req.tools.length > 0) {
    body.tools = req.tools.map((tool, i) =>
      i === req.tools.length - 1
        ? { ...(tool as Record<string, unknown>), cache_control: EPHEMERAL }
        : { ...(tool as Record<string, unknown>) })
  }

  if (req.messages.length > 0) {
    const last = req.messages[req.messages.length - 1] as Record<string, unknown>
    const content = last.content
    let cachedContent: unknown
    if (typeof content === 'string') {
      cachedContent = [{ type: 'text', text: content, cache_control: EPHEMERAL }]
    } else if (Array.isArray(content) && content.length > 0) {
      const blocks = content.slice()
      blocks[blocks.length - 1] = { ...(blocks[blocks.length - 1] as Record<string, unknown>), cache_control: EPHEMERAL }
      cachedContent = blocks
    }
    if (cachedContent !== undefined) {
      body.messages = [...req.messages.slice(0, -1), { ...last, content: cachedContent }]
    }
  }

  // Append the fork tail to whatever body.messages became above (the cached
  // prefix version, or req.messages when no breakpoint applied). With an empty
  // prefix the tail becomes body.messages directly. Never breakpointed, never
  // mutating the caller's arrays.
  if (req.appendMessages?.length) {
    body.messages = [...(body.messages as unknown[]), ...req.appendMessages]
  }

  return body
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }, { once: true })
  })

/** Translate one raw Anthropic SSE event into canonical events (0 or 1).
 *  message_stop is dropped — message_end already closes the message. */
function translate(ev: SseEvent): CanonicalEvent | null {
  const d = ev.data as Record<string, unknown>
  switch (d.type) {
    case 'message_start': {
      const usage = (d.message as { usage?: Record<string, number> } | undefined)?.usage
      return usage ? { kind: 'message_start', usage, raw: d } : { kind: 'message_start', raw: d }
    }
    case 'content_block_start': {
      const cb = d.content_block as { type: string; id?: string; name?: string; data?: string }
      const block = cb.type === 'tool_use'
        ? { type: 'tool_use' as const, id: cb.id!, name: cb.name! }
        : cb.type === 'thinking'
          ? { type: 'thinking' as const }
          : cb.type === 'redacted_thinking' ? { type: 'redacted_thinking' as const, data: cb.data! } : { type: 'text' as const }
      return { kind: 'block_start', index: d.index as number, block, raw: d }
    }
    case 'content_block_delta': {
      const delta = d.delta as { type: string; text?: string; thinking?: string; signature?: string; partial_json?: string }
      const cd = delta.type === 'text_delta'
        ? { type: 'text' as const, text: delta.text ?? '' }
        : delta.type === 'thinking_delta'
          ? { type: 'thinking' as const, thinking: delta.thinking ?? '' }
          : delta.type === 'signature_delta'
            ? { type: 'signature' as const, signature: delta.signature ?? '' }
            : { type: 'tool_input' as const, json: delta.partial_json ?? '' }
      return { kind: 'block_delta', index: d.index as number, delta: cd, raw: d }
    }
    case 'content_block_stop':
      return { kind: 'block_end', index: d.index as number, raw: d }
    case 'message_delta': {
      const usage = d.usage as Record<string, number> | undefined
      return {
        kind: 'message_end',
        stopReason: (d.delta as { stop_reason?: string } | undefined)?.stop_reason ?? null,
        ...(usage ? { usage } : {}),
        raw: d,
      }
    }
    default:
      return null // message_stop, ping, unknown events
  }
}

/** Stream one Anthropic Messages response as canonical events. Every retryable
 *  failure funnels through ONE decision point (`shouldRetry` + `doRetry`) so the
 *  attempt cap, the wall-clock budget, the backoff formula and the `onRetry`
 *  affordance can never diverge between cases:
 *
 *  - fetch-establishment error (DNS/connect/TLS) → retry
 *  - non-OK retryable status (429/5xx) → retry, honoring `retry-after`
 *  - mid-stream `error` event (overloaded / rate_limit / api_error) → retry;
 *    any other error type is terminal on its first occurrence
 *  - an attempt that ends WITHOUT observing `message_end` — a body that drops,
 *    a truncated body, an all-pings keepalive stream, or a gateway stall the
 *    server closed cleanly — is a FAILED attempt, never a successful empty
 *    message. Retry with two guards:
 *      • before ANY canonical event was yielded it is transparent for EVERY
 *        caller (the consumer saw nothing, so a re-request is invisible and
 *        safe);
 *      • after events were yielded it retries ONLY for a caller that set
 *        `supportsRestart`, emitting a `{kind:'restart'}` marker so the round
 *        owner can rewind its assembler before the replayed request lands. A
 *        non-opting caller surfaces the error.
 *
 *  A genuine parse error (bad SSE) is never a retryable failure — surfaced
 *  fail-visible. `retryBudgetMs` bounds total wall-clock across ALL retries so
 *  a persistently stalling upstream ends the request instead of stalling the
 *  turn for an hour. */
export async function* streamAnthropicMessages(req: StreamRequest, onRetry: RetryCallback): AsyncIterable<CanonicalEvent> {
  let attempt = 0
  const budgetMs = req.retryBudgetMs ?? RETRY_BUDGET_MS
  const startedAt = Date.now()
  // The single "may I try again?" gate shared by every retryable failure.
  const shouldRetry = (): boolean => attempt < MAX_API_RETRIES && Date.now() - startedAt < budgetMs
  // The single "try again" action: bump the counter, compute the backoff (a
  // `retry-after` override wins when supplied), fire the affordance, wait.
  const doRetry = async (reason: string, delayOverride?: number): Promise<void> => {
    attempt++
    const delayMs = Math.min(BACKOFF_CAP_MS, delayOverride ?? BACKOFF_BASE_MS * 2 ** (attempt - 1))
    log.warn(`${reason}, retry ${attempt}/${MAX_API_RETRIES} in ${delayMs}ms`)
    await onRetry({ attempt, maxRetries: MAX_API_RETRIES, delayMs })
    await sleep(delayMs, req.signal)
  }
  // The single classifier for a failed attempt (drop / stream error event /
  // clean end without message_end): throws when the failure is terminal for
  // this consumer, otherwise answers whether the caller must emit the rewind
  // marker (content was already yielded) before retrying.
  const classifyAttemptFailure = (err: Error, yieldedAny: boolean): 'retry' | 'restart' => {
    if (req.signal.aborted) throw err
    // An already-yielded failure needs a restart-capable caller; a zero-yield
    // failure is transparent for everyone (nothing downstream to rewind).
    if (yieldedAny && !req.supportsRestart) throw err
    if (!shouldRetry()) throw err
    return yieldedAny ? 'restart' : 'retry'
  }
  for (;;) {
    let res: Response
    try {
      res = await fetch(`${req.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          Authorization: `Bearer ${req.authToken}`,
          ...(fastModeEnabled(req) ? { 'anthropic-beta': FAST_MODE_BETA } : {}),
        },
        body: JSON.stringify(buildRequestBody(req)),
        signal: req.signal,
      })
    } catch (err) {
      if (req.signal.aborted || !shouldRetry()) throw err
      await doRetry('network error')
      continue
    }
    if (res.ok && res.body) {
      // The body read is inside the retry scope: a transient socket close after
      // the response started is undici's `TypeError: terminated`; a genuine parse
      // error is surfaced untouched. `completed` is the attempt's success
      // criterion — a clean end alone is NOT success.
      let yieldedAny = false
      let completed = false
      let rawEvents = 0
      try {
        for await (const ev of parseSseStream(res.body)) {
          rawEvents++
          const dataType = (ev.data as { type?: unknown } | null)?.type
          // Mid-stream failure ride an otherwise-200 stream as an `error`
          // event; translate() cannot map it, and ignoring it would settle an
          // empty successful turn (see streamErrorEvent).
          if (dataType === 'error') throw streamErrorEvent(ev.data)
          const canonical = translate(ev)
          if (canonical) {
            if (canonical.kind === 'message_end') completed = true
            yieldedAny = true
            yield canonical
          } else {
            // Unmapped: warn unless it is one of the intentional drops. The
            // SSE event name is the fallback identity when data.type is absent.
            const droppedName = typeof dataType === 'string' ? dataType : ev.event
            if (!KNOWN_DROPPED_SSE_TYPES.has(droppedName)) {
              log.warn(`unmapped SSE event "${droppedName || '(untyped)'}" ignored`)
            }
          }
        }
      } catch (err) {
        // The user's stop outranks a just-finished message: an aborted signal
        // still unwinds as an interrupt.
        if (req.signal.aborted) throw err
        // message_end already completed the message: a transport error or
        // trailing malformed frame AFTER it (the message_delta → message_stop
        // window) must not rewind and replay a finished round.
        if (completed) return
        const streamError = isStreamApiError(err)
        if (streamError ? !err.retryable : !isRetryableStreamDrop(err)) throw err
        const plan = classifyAttemptFailure(err as Error, yieldedAny)
        // Signal the rewind BEFORE the backoff, so the re-issued request's events
        // replay onto a clean assembler.
        if (plan === 'restart') yield { kind: 'restart' }
        await doRetry(streamError ? (err as Error).message : `stream dropped (${(err as Error).message})`)
        continue
      }
      if (completed) return
      // The body ended without message_delta: the message never completed (a
      // stall the gateway closed, a truncated body, or pings only). Same
      // classification as a drop — settling it as an empty round is the
      // silent "stuck session" failure mode this contract exists to prevent.
      const incomplete = new Error(`Anthropic stream ended before message_end (${rawEvents} SSE events received)`)
      const plan = classifyAttemptFailure(incomplete, yieldedAny)
      if (plan === 'restart') yield { kind: 'restart' }
      await doRetry(`stream ended before message_end (${rawEvents} SSE events received)`)
      continue
    }
    const body = await res.text().catch(() => '')
    const err = apiError(res.status, body, res.headers.get('retry-after'))
    if (err.retryable && shouldRetry()) {
      await doRetry(`api ${res.status}`, err.retryDelayMs)
      continue
    }
    throw err
  }
}
