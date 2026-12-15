// Shared Anthropic Messages API caller for the small handful of server
// features that need an LLM round-trip (recap, commit-message, compact). Text-
// only calls retain the original JSON response path. Native image/document
// input uses streaming Messages with a 60-second no-data timeout so a large
// upload does not inherit the auxiliary caller's 30-second total wait.

import { config as serverConfig, requireAuthToken } from './config.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { metrics } from './metrics.js'
import { LOG_PREVIEW_CAP } from './constants.js'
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

interface CallOptions {
  model: string
  system: string
  /** Single-turn user message. Required unless `messages` is provided. */
  userContent?: AuxContent
  maxTokens: number
  temperature: number
  /** Optional caller-owned deadline. Without one, text-only calls get a 30s
   *  total default and streaming calls the 60s no-data idle cap; a caller
   *  signal overrides the text-only default (streaming keeps the idle cap
   *  alongside it). */
  signal?: AbortSignal
  /** Multi-turn messages. When provided, takes precedence over userContent. */
  messages?: Array<{ role: string; content: AuxContent }>
  /** Finite metrics label supplied by the feature caller. */
  caller?: string
  /** Per-session endpoint + credential. See AuxLlmTarget. */
  target?: AuxLlmTarget
  /** Observes the response's usage bucket (input/output/cache) for auxiliary
   *  accounting. Fires once per request — including a request whose stream
   *  later fails, because the upstream has already billed it. Extra calls may
   *  occur only when a streaming attempt is retried. */
  onUsage?: (usage: UsageAuxReading, model: string) => void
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

  feed(chunk: string): void {
    this.buffer += chunk
    this.drain(false)
  }

  finish(): string {
    this.drain(true)
    for (const text of this.textByIndex.values()) {
      if (text) return text
    }
    throw new Error('Empty response from Anthropic API')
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
      delta?: { type?: string; text?: string }
      content_block?: { type?: string; text?: string }
      message?: { usage?: unknown }
      usage?: unknown
      error?: { message?: string }
    }
    if (parsed.type === 'error') {
      throw new Error(`Anthropic API stream error: ${parsed.error?.message ?? 'unknown error'}`)
    }
    if (parsed.type === 'message_start') {
      this.usage = mergeApiUsage(this.usage, parsed.message?.usage)
    }
    if (parsed.type === 'message_delta') {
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
): Promise<string> {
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

/** Chat Completions branch of the auxiliary caller: one non-streaming
 *  POST /chat/completions, the first choice's text, usage mapped to the
 *  shared auxiliary reading (same billing semantics as the Anthropic path). */
async function callOpenAIChatMessages(
  opts: CallOptions,
  baseUrl: string,
  token: string,
  messages: Array<{ role: string; content: AuxContent | undefined }>,
): Promise<string> {
  const caller = opts.caller ?? 'unknown'
  const openAIMessages: Array<{ role: string; content: unknown }> = [
    ...(opts.system !== '' ? [{ role: 'system', content: opts.system }] : []),
    ...messages.map((message) => ({ role: message.role, content: toOpenAIContent(message.content, caller) })),
  ]
  const start = Date.now()
  log.debug(`request protocol=openai-chat model=${opts.model} baseUrl=${baseUrl} maxTokens=${opts.maxTokens}`)
  try {
    const res = await fetch(openAIChatEndpoint(baseUrl), {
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
      signal: opts.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      log.error(`api error status=${res.status} elapsed=${Date.now() - start}ms model=${opts.model} baseUrl=${baseUrl} body=${body.slice(0, LOG_PREVIEW_CAP)}`)
      throw new Error(`OpenAI API ${res.status}: ${body.slice(0, LOG_PREVIEW_CAP)}`)
    }
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>
      usage?: Record<string, unknown>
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
    const rawContent = body.choices?.[0]?.message?.content
    const text = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
          .map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : ''))
          .join('')
        : undefined
    if (!text) {
      log.error(`empty response elapsed=${Date.now() - start}ms model=${opts.model} baseUrl=${baseUrl}`)
      throw new Error('Empty response from OpenAI API')
    }
    log.info(`success protocol=openai-chat model=${opts.model} baseUrl=${baseUrl} elapsed=${Date.now() - start}ms textLen=${text.length}`)
    return text
  } finally {
    metrics.observe('anthropic_api_ms', Date.now() - start, { caller })
  }
}

/** POST /v1/messages. Returns the first non-empty text block, skipping
 * reasoning blocks on Anthropic-compatible gateways. */
export async function callAnthropicMessages(opts: CallOptions): Promise<string> {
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
  if (opts.target?.protocol === 'openai-chat') {
    return callOpenAIChatMessages(opts, baseUrl, token, messages)
  }
  const streaming = messages.some((message) => carriesNativeMedia(message.content))
  const start = Date.now()
  log.debug(`request model=${opts.model} baseUrl=${baseUrl} maxTokens=${opts.maxTokens} streaming=${streaming}`)
  const idle = streaming ? new StreamIdleDeadline(opts.signal) : undefined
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
      signal: idle?.controller.signal ?? opts.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const res = idle ? await idle.run(request) : await request
    if (!res.ok) {
      const body = idle ? await idle.run(res.text()) : await res.text().catch(() => '')
      log.error(`api error status=${res.status} elapsed=${Date.now() - start}ms model=${opts.model} baseUrl=${baseUrl} body=${body.slice(0, LOG_PREVIEW_CAP)}`)
      throw new Error(`Anthropic API ${res.status}: ${body.slice(0, LOG_PREVIEW_CAP)}`)
    }
    let text: string | undefined
    if (idle) {
      text = await readStreamingText(res, idle, (usage) => opts.onUsage?.(usage, opts.model))
    } else {
      const body = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>
        usage?: unknown
      }
      const reading = auxReadingOf(mergeApiUsage({}, body.usage))
      if (reading) opts.onUsage?.(reading, opts.model)
      text = firstTextBlock(body.content)
    }
    if (!text) {
      log.error(`empty response elapsed=${Date.now() - start}ms model=${opts.model} baseUrl=${baseUrl}`)
      throw new Error('Empty response from Anthropic API')
    }
    log.info(`success model=${opts.model} baseUrl=${baseUrl} elapsed=${Date.now() - start}ms textLen=${text.length}`)
    return text
  } finally {
    idle?.close()
    metrics.observe('anthropic_api_ms', Date.now() - start, { caller: opts.caller ?? 'unknown' })
  }
}
