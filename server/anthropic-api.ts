// Shared Anthropic Messages API caller for the small handful of server
// features that need an LLM round-trip (recap, commit-message, compact,
// session titles, ...). Text-only calls retain the original JSON response path.
// Native image/document input uses streaming Messages with a 60-second no-data
// timeout so a large upload does not inherit the auxiliary caller's 30-second
// total wait.
//
// Retry is opt-in (`retry: true`): when enabled, transient HTTP/network
// failures run through the same policy as the streaming wire adapters
// (`server/retry.ts`) — attempt cap, wall-clock budget, backoff and
// `retry-after`. Callers stay one-shot by default so their fail-open and
// local-fallback latency contracts are unchanged unless they opt in.

import { config as serverConfig, requireAuthToken } from './config.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { metrics } from './metrics.js'
import { LOG_PREVIEW_CAP } from './constants.js'
import {
  ApiRequestError,
  anthropicStreamError,
  apiHttpError,
  createRetryPolicy,
  isRetryableStreamDrop,
} from './retry.js'
import type { UsageAuxReading } from '../shared/usage.js'
import { openAIChatEndpoint } from '../shared/openai-chat.js'
import type { ProviderProtocol } from '../shared/profile.js'

const log = createLogger('anthropic-api')
const STREAM_IDLE_TIMEOUT_MS = 60_000
/** Total wait for a text-only call with no caller-owned deadline. */
const REQUEST_TIMEOUT_MS = 30_000

/** Endpoint + credential + model for ONE auxiliary LLM call, resolved per
 *  session. See the session-manager's auxTargetFor for the profile/model chain. */
export interface AuxLlmTarget {
  model?: string
  baseUrl: string
  authToken: string
  /** The profile's wire protocol; absent = anthropic (the history of this
   *  caller). openai-chat takes the Chat Completions branch below. */
  protocol?: ProviderProtocol
}

type AuxContent = string | unknown[]

export interface CallOptions {
  model: string
  system: string
  /** Single-turn user message. Required unless `messages` is provided. */
  userContent?: AuxContent
  maxTokens: number
  temperature: number
  /** Optional caller-owned deadline for the whole call (retries included).
   *  Without one, each attempt of a text-only call gets a 30s total default
   *  and each streaming attempt the 60s no-data idle cap; a caller signal
   *  overrides the text-only default (streaming keeps the idle cap alongside
   *  it), while a retrying call keeps the 30s per-attempt cap alongside the
   *  caller signal so a stalled attempt cannot outlive the retry budget. */
  signal?: AbortSignal
  /** Multi-turn messages. When provided, takes precedence over userContent. */
  messages?: Array<{ role: string; content: AuxContent }>
  /** Finite metrics label supplied by the feature caller. */
  caller?: string
  /** Per-session endpoint + credential. See AuxLlmTarget. */
  target?: AuxLlmTarget
  /** Observes the response's usage bucket (input/output/cache) for auxiliary
   *  accounting. Fires per answered request — including a stream attempt that
   *  later fails, because the upstream has already billed it — so a retried
   *  call reports each attempt that produced usage. */
  onUsage?: (usage: UsageAuxReading, model: string) => void
  /** Opt in to the shared transient-failure retry policy (`server/retry.ts`):
   *  10 attempts / 900s budget / capped exponential backoff / `retry-after`.
   *  Off by default — callers whose failures fall open or fall back locally
   *  keep their existing single-attempt latency contract. */
  retry?: boolean
}

/** Wire usage as the Anthropic API spells it (snake_case). */
type ApiUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

const API_USAGE_KEYS = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
] as const

/** Overwrite-style merge: a later event's present field wins; absent fields
 *  keep the earlier reading (message_start carries input/cache, message_delta
 *  carries output). `message_end` never adds the two together. */
function mergeApiUsage(base: ApiUsage, next: unknown): ApiUsage {
  if (typeof next !== 'object' || next === null) return base
  const source = next as Record<string, unknown>
  const merged: ApiUsage = { ...base }
  for (const key of API_USAGE_KEYS) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value)) merged[key] = value
  }
  return merged
}

/** API usage bucket → the shared auxiliary reading. Null when the response
 *  carried no usable counters at all. */
function auxReadingOf(usage: ApiUsage): UsageAuxReading | null {
  const reading: UsageAuxReading = {
    ...(typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
    ...(typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
    ...(typeof usage.cache_read_input_tokens === 'number'
      ? { cacheReadInputTokens: usage.cache_read_input_tokens }
      : {}),
    ...(typeof usage.cache_creation_input_tokens === 'number'
      ? { cacheCreationInputTokens: usage.cache_creation_input_tokens }
      : {}),
  }
  return Object.keys(reading).length > 0 ? reading : null
}

function carriesNativeMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(carriesNativeMedia)
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { type?: unknown; content?: unknown }
  if (candidate.type === 'image' || candidate.type === 'document') return true
  return candidate.content !== undefined && carriesNativeMedia(candidate.content)
}

interface RetryDirective {
  reason: string
  delayMs?: number
}

/** One attempt's outcome: the caller-facing text, or the failure plus the
 *  retry directive the shared policy needs. Expected transient failures are
 *  values, not exceptions, so the retry loop never re-parses messages. */
type AttemptResult =
  | ({ ok: true } & AuxCallResult)
  | { ok: false; error: Error; retryDirective?: RetryDirective }

/** One auxiliary call's answer: the text plus the provider's stop/finish
 *  reason. Callers whose output is load-bearing (the compact summary, which
 *  becomes the model's whole post-compaction context) must treat a truncated
 *  stop reason as a failure instead of accepting a partial answer. An empty
 *  `text` with a truncated `stopReason` is a real outcome (thinking consumed
 *  the whole budget) and must reach the caller so it can retry. */
export interface AuxCallResult {
  text: string
  stopReason?: string
}

/** Both wire vocabularies for "the answer stopped because it hit the output
 *  cap": Anthropic's `max_tokens` and OpenAI chat's `length`. */
export function isTruncatedStopReason(reason: string | undefined): boolean {
  return reason === 'max_tokens' || reason === 'length'
}

/** Fetch deadline: a caller-owned signal replaces the 30s default for
 *  one-shot calls; a retrying call additionally keeps the 30s per-attempt cap
 *  alongside it (a cancel signal such as the session abort must not remove
 *  the stalled-attempt bound). */
function requestSignal(opts: CallOptions): AbortSignal {
  if (opts.signal === undefined) return AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  if (!opts.retry) return opts.signal
  return AbortSignal.any([opts.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}

/** Caller aborts and an attempt's own timeout are terminal — retrying would
 *  ignore the deadline the caller (or the default cap) chose. */
function isDeadlineFailure(error: Error, callerSignal?: AbortSignal): boolean {
  return callerSignal?.aborted === true || error.name === 'TimeoutError'
}

function fetchFailure(error: Error, callerSignal?: AbortSignal): AttemptResult {
  return isDeadlineFailure(error, callerSignal)
    ? { ok: false, error }
    : { ok: false, error, retryDirective: { reason: 'network error' } }
}

function apiRequestFailure(error: ApiRequestError): AttemptResult {
  return error.retryable
    ? { ok: false, error, retryDirective: { reason: `api ${error.status}`, delayMs: error.retryDelayMs } }
    : { ok: false, error }
}

function responseFailure(
  label: string,
  res: Response,
  body: string,
  model: string,
  baseUrl: string,
  attemptStart: number,
): AttemptResult {
  log.error(`api error status=${res.status} elapsed=${Date.now() - attemptStart}ms model=${model} baseUrl=${baseUrl} body=${body.slice(0, LOG_PREVIEW_CAP)}`)
  return apiRequestFailure(apiHttpError(label, res.status, body, res.headers.get('retry-after'), LOG_PREVIEW_CAP))
}

function emptyResponse(model: string, baseUrl: string, attemptStart: number, message: string): AttemptResult {
  log.error(`empty response elapsed=${Date.now() - attemptStart}ms model=${model} baseUrl=${baseUrl}`)
  return { ok: false, error: new Error(message) }
}

/** Turn one attempt's extracted text + stop reason into its outcome. An
 *  empty answer stopped by the output cap is returned to the caller (empty
 *  text + the truncation reason) instead of failing here: a load-bearing
 *  caller can retry with a larger budget, while the text-only wrapper still
 *  turns it into the ordinary empty-response error for everyone else. */
function finishAttempt(
  text: string | undefined,
  stopReason: string | undefined,
  label: 'Anthropic' | 'OpenAI',
  opts: CallOptions,
  baseUrl: string,
  attemptStart: number,
): AttemptResult {
  if (!text) {
    if (isTruncatedStopReason(stopReason)) {
      log.warn(`empty response truncated at ${stopReason} elapsed=${Date.now() - attemptStart}ms model=${opts.model} baseUrl=${baseUrl}`)
      return { ok: true, text: '', stopReason }
    }
    return emptyResponse(opts.model, baseUrl, attemptStart, `Empty response from ${label} API`)
  }
  return { ok: true, text, stopReason }
}

/** A failure while consuming a 2xx body (JSON parse, SSE read, transient
 *  stream error event). Only declared-retryable stream errors and transport
 *  drops retry; parse errors, timeouts and aborts stay fail-visible. */
function bodyFailure(error: Error, callerSignal?: AbortSignal): AttemptResult {
  if (isDeadlineFailure(error, callerSignal)) return { ok: false, error }
  if (error instanceof ApiRequestError) return apiRequestFailure(error)
  if (isRetryableStreamDrop(error)) {
    return { ok: false, error, retryDirective: { reason: `stream dropped (${error.message})` } }
  }
  return { ok: false, error }
}

/** Resettable deadline for each network read, not for the whole response.
 * Aborting the fetch also reaches real Response readers; the rejection race
 * keeps the deadline authoritative for gateways/test readers that ignore it. */
class StreamIdleDeadline {
  readonly controller = new AbortController()
  private readonly onExternalAbort = () => this.controller.abort(this.external?.reason)

  constructor(private readonly external?: AbortSignal) {
    if (external?.aborted) this.onExternalAbort()
    else external?.addEventListener('abort', this.onExternalAbort, { once: true })
  }

  async run<T>(operation: Promise<T>): Promise<T> {
    if (this.controller.signal.aborted) throw this.controller.signal.reason
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('Anthropic streaming response had no data for 60 seconds')
        error.name = 'TimeoutError'
        this.controller.abort(error)
        reject(error)
      }, STREAM_IDLE_TIMEOUT_MS)
      timer.unref?.()
      const onAbort = () => reject(this.controller.signal.reason)
      this.controller.signal.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => {
        clearTimeout(timer)
        this.controller.signal.removeEventListener('abort', onAbort)
      }
      operation.then(
        (value) => { cleanup(); resolve(value) },
        (err) => { cleanup(); reject(err) },
      )
    })
  }

  close(): void {
    this.external?.removeEventListener('abort', this.onExternalAbort)
  }
}

function firstTextBlock(content: Array<{ type?: string; text?: string }> | undefined): string | undefined {
  return (content ?? []).find((block) => typeof block?.text === 'string' && block.text)?.text
}

/** Incremental SSE parser. Text is grouped by content-block index so the first
 *  non-empty text block wins, matching the JSON caller's reasoning-block rule.
 *  Usage accumulates from `message_start.message.usage` and `message_delta.usage`
 *  so a stream that later aborts still reports what the upstream billed. */
class AnthropicSseText {
  private buffer = ''
  private readonly textByIndex = new Map<number, string>()
  private usage: ApiUsage = {}
  private stopReason: string | undefined

  feed(chunk: string): void {
    this.buffer += chunk
    this.drain(false)
  }

  finish(): AuxCallResult {
    this.drain(true)
    for (const text of this.textByIndex.values()) {
      if (text) return { text, stopReason: this.stopReason }
    }
    return { text: '', stopReason: this.stopReason }
  }

  usageReading(): UsageAuxReading | null {
    return auxReadingOf(this.usage)
  }

  private drain(final: boolean): void {
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer)
      if (!match) break
      const event = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      this.consumeEvent(event)
    }
    if (final && this.buffer.trim()) {
      this.consumeEvent(this.buffer)
      this.buffer = ''
    }
  }

  private consumeEvent(event: string): void {
    const data = event.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!data || data === '[DONE]') return
    const parsed = JSON.parse(data) as {
      type?: string
      index?: number
      delta?: { type?: string; text?: string; stop_reason?: string }
      content_block?: { type?: string; text?: string }
      message?: { usage?: unknown }
      usage?: unknown
      error?: { type?: string; message?: string }
    }
    if (parsed.type === 'error') {
      // Same classification as the streaming wire adapter: declared transient
      // error types retry, everything else (and an untyped error) is terminal.
      const type = typeof parsed.error?.type === 'string' ? parsed.error.type : 'unknown_error'
      const message = typeof parsed.error?.message === 'string' ? parsed.error.message : ''
      throw anthropicStreamError(type, message)
    }
    if (parsed.type === 'message_start') {
      this.usage = mergeApiUsage(this.usage, parsed.message?.usage)
    }
    if (parsed.type === 'message_delta') {
      if (typeof parsed.delta?.stop_reason === 'string' && parsed.delta.stop_reason) {
        this.stopReason = parsed.delta.stop_reason
      }
      this.usage = mergeApiUsage(this.usage, parsed.usage)
    }
    if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'text'
      && typeof parsed.content_block.text === 'string' && typeof parsed.index === 'number') {
      this.append(parsed.index, parsed.content_block.text)
    }
    if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta'
      && typeof parsed.delta.text === 'string' && typeof parsed.index === 'number') {
      this.append(parsed.index, parsed.delta.text)
    }
  }

  private append(index: number, text: string): void {
    this.textByIndex.set(index, (this.textByIndex.get(index) ?? '') + text)
  }
}

async function readStreamingText(
  res: Response,
  idle: StreamIdleDeadline,
  onUsage?: (usage: UsageAuxReading) => void,
): Promise<AuxCallResult> {
  if (!res.body) throw new Error('Empty streaming response from Anthropic API')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const parser = new AnthropicSseText()
  try {
    for (;;) {
      const next = await idle.run(reader.read())
      if (next.done) break
      parser.feed(decoder.decode(next.value, { stream: true }))
    }
    parser.feed(decoder.decode())
    return parser.finish()
  } finally {
    // Report even on an abort/idle-timeout throw: message_start already
    // witnessed a billed request. Absent counters stay unreported.
    const reading = parser.usageReading()
    if (reading) onUsage?.(reading)
  }
}

/** Project one aux-caller content value (string, or Anthropic-shaped blocks:
 *  text / base64 image) to the OpenAI chat message content. Document/store-ref
 *  blocks have no OpenAI chat equivalent here — the aux caller has no
 *  attachment-projection pipeline — and fail loudly. */
function toOpenAIContent(content: unknown, caller: string): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    throw new Error(`OpenAI chat protocol cannot project ${caller} content of type ${typeof content}`)
  }
  const parts: Array<Record<string, unknown>> = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      parts.push({ type: 'text', text: raw })
      continue
    }
    if (typeof raw !== 'object' || raw === null) {
      throw new Error(`OpenAI chat protocol cannot project a ${typeof raw} content item for ${caller} calls`)
    }
    const block = raw as { type?: unknown; text?: unknown; source?: { type?: unknown; media_type?: unknown; data?: unknown } }
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'image' && block.source?.type === 'base64'
      && typeof block.source.data === 'string' && typeof block.source.media_type === 'string') {
      parts.push({ type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } })
      continue
    }
    throw new Error(`OpenAI chat protocol does not support "${String(block.type)}" content for ${caller} calls`)
  }
  return parts.every((part) => part.type === 'text')
    ? parts.map((part) => (part as { text: string }).text).join('\n')
    : parts
}

interface OpenAIChatBody {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>
  usage?: Record<string, unknown>
}

/** Chat Completions branch of the auxiliary caller: one non-streaming
 *  POST /chat/completions, the first choice's text, usage mapped to the
 *  shared auxiliary reading (same billing semantics as the Anthropic path). */
async function callOpenAIChatAttempt(
  opts: CallOptions,
  baseUrl: string,
  token: string,
  messages: Array<{ role: string; content: AuxContent | undefined }>,
): Promise<AttemptResult> {
  const caller = opts.caller ?? 'unknown'
  const openAIMessages: Array<{ role: string; content: unknown }> = [
    ...(opts.system !== '' ? [{ role: 'system', content: opts.system }] : []),
    ...messages.map((message) => ({ role: message.role, content: toOpenAIContent(message.content, caller) })),
  ]
  const attemptStart = Date.now()
  log.debug(`request protocol=openai-chat model=${opts.model} baseUrl=${baseUrl} maxTokens=${opts.maxTokens}`)
  let res: Response
  try {
    res = await fetch(openAIChatEndpoint(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: opts.model,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
        messages: openAIMessages,
      }),
      signal: requestSignal(opts),
    })
  } catch (err) {
    return fetchFailure(asError(err), opts.signal)
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    return responseFailure('OpenAI API', res, body, opts.model, baseUrl, attemptStart)
  }
  let body: OpenAIChatBody
  try {
    body = (await res.json()) as OpenAIChatBody
  } catch (err) {
    return bodyFailure(asError(err), opts.signal)
  }
  // OpenAI usage → Anthropic-semantics counters → the shared aux reading.
  // `prompt_tokens` includes cached tokens; the reading's inputTokens is the
  // uncached remainder (matching the Anthropic path's semantics).
  const rawUsage = body.usage
  const prompt = typeof rawUsage?.prompt_tokens === 'number' ? rawUsage.prompt_tokens : undefined
  const completion = typeof rawUsage?.completion_tokens === 'number' ? rawUsage.completion_tokens : undefined
  const details = rawUsage?.prompt_tokens_details as { cached_tokens?: unknown } | undefined
  const cached = typeof details?.cached_tokens === 'number' ? details.cached_tokens : undefined
  const reading = auxReadingOf({
    ...(prompt !== undefined ? { input_tokens: Math.max(0, prompt - (cached ?? 0)) } : {}),
    ...(completion !== undefined ? { output_tokens: completion } : {}),
    ...(cached !== undefined ? { cache_read_input_tokens: cached } : {}),
  })
  if (reading) opts.onUsage?.(reading, opts.model)
  const choice = body.choices?.[0]
  const rawContent = choice?.message?.content
  const text = typeof rawContent === 'string'
    ? rawContent
    : Array.isArray(rawContent)
      ? rawContent
        .map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''))
        .join('')
      : undefined
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined
  return finishAttempt(text, finishReason, 'OpenAI', opts, baseUrl, attemptStart)
}

/** POST /v1/messages. Returns the first non-empty text block, skipping
 *  reasoning blocks on Anthropic-compatible gateways. */
async function callAnthropicAttempt(
  opts: CallOptions,
  baseUrl: string,
  token: string,
  messages: Array<{ role: string; content: AuxContent | undefined }>,
): Promise<AttemptResult> {
  const streaming = messages.some((message) => carriesNativeMedia(message.content))
  const attemptStart = Date.now()
  log.debug(`request model=${opts.model} baseUrl=${baseUrl} maxTokens=${opts.maxTokens} streaming=${streaming}`)
  const idle = streaming ? new StreamIdleDeadline(opts.signal) : undefined
  try {
    let res: Response
    try {
      const request = fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: opts.model,
          max_tokens: opts.maxTokens,
          temperature: opts.temperature,
          system: opts.system,
          messages,
          ...(streaming ? { stream: true } : {}),
        }),
        signal: idle ? idle.controller.signal : requestSignal(opts),
      })
      res = idle ? await idle.run(request) : await request
    } catch (err) {
      return fetchFailure(asError(err), opts.signal)
    }
    if (!res.ok) {
      let body = ''
      try {
        body = idle ? await idle.run(res.text()) : await res.text().catch(() => '')
      } catch (err) {
        return bodyFailure(asError(err), opts.signal)
      }
      return responseFailure('Anthropic API', res, body, opts.model, baseUrl, attemptStart)
    }
    let text: string | undefined
    let stopReason: string | undefined
    try {
      if (idle) {
        const streamed = await readStreamingText(res, idle, (usage) => opts.onUsage?.(usage, opts.model))
        text = streamed.text
        stopReason = streamed.stopReason
      } else {
        const body = (await res.json()) as {
          content?: Array<{ type?: string; text?: string }>
          usage?: unknown
          stop_reason?: string
        }
        const reading = auxReadingOf(mergeApiUsage({}, body.usage))
        if (reading) opts.onUsage?.(reading, opts.model)
        text = firstTextBlock(body.content)
        stopReason = typeof body.stop_reason === 'string' ? body.stop_reason : undefined
      }
    } catch (err) {
      return bodyFailure(asError(err), opts.signal)
    }
    return finishAttempt(text, stopReason, 'Anthropic', opts, baseUrl, attemptStart)
  } finally {
    idle?.close()
  }
}

/** POST /v1/messages (or Chat Completions for an openai-chat target). Returns
 *  the first non-empty text block, skipping reasoning blocks on
 *  Anthropic-compatible gateways, plus the provider's stop/finish reason.
 *  With `retry: true`, transient failures run through the shared policy
 *  (`server/retry.ts`) — the same attempt cap, wall-clock budget, backoff and
 *  `retry-after` handling as the streaming wire adapters. */
export async function callAnthropicMessagesDetailed(opts: CallOptions): Promise<AuxCallResult> {
  if (!opts.model) throw new Error(`no model resolved for the ${opts.caller ?? 'unknown'} call`)
  const baseUrl = opts.target?.baseUrl ?? serverConfig.baseUrl
  let token: string
  if (opts.target) {
    token = opts.target.authToken
    if (!token) {
      throw new HttpError(
        401,
        `no authToken for the ${opts.caller ?? 'unknown'} call — the session's profile has none configured`,
      )
    }
  } else {
    token = requireAuthToken()
  }
  const messages = opts.messages ?? [{ role: 'user', content: opts.userContent }]
  const protocol: ProviderProtocol = opts.target?.protocol === 'openai-chat' ? 'openai-chat' : 'anthropic'
  const policy = opts.retry
    ? createRetryPolicy({ signal: opts.signal, onRetry: async () => {} })
    : null
  const start = Date.now()
  for (;;) {
    const attemptStart = Date.now()
    let result: AttemptResult
    try {
      result = protocol === 'openai-chat'
        ? await callOpenAIChatAttempt(opts, baseUrl, token, messages)
        : await callAnthropicAttempt(opts, baseUrl, token, messages)
    } finally {
      metrics.observe('anthropic_api_ms', Date.now() - attemptStart, { caller: opts.caller ?? 'unknown' })
    }
    if (result.ok) {
      log.info(`success protocol=${protocol} model=${opts.model} baseUrl=${baseUrl} elapsed=${Date.now() - start}ms textLen=${result.text.length} stopReason=${result.stopReason ?? 'unknown'}`)
      return { text: result.text, stopReason: result.stopReason }
    }
    if (policy === null || result.retryDirective === undefined || !policy.shouldRetry()) throw result.error
    await policy.retry(result.retryDirective.reason, result.retryDirective.delayMs)
  }
}

/** Text-only view of `callAnthropicMessagesDetailed` for callers that do not
 *  need the stop reason (recap, titles, commit messages, the neutral aux port).
 *  Preserves the historical empty-response failure: only the detailed view
 *  sees an empty truncated answer. */
export async function callAnthropicMessages(opts: CallOptions): Promise<string> {
  const result = await callAnthropicMessagesDetailed(opts)
  if (result.text === '') throw new Error('Empty response from the auxiliary API')
  return result.text
}
