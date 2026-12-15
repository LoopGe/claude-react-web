// The OpenAI Chat Completions wire adapter (P2): neutral request → the
// Chat Completions request shape, and execution with the same retry / restart
// contract as the Anthropic streamer. All OpenAI-specific semantics live here:
// system-as-message, tool_calls / role:'tool' projection, image_url data URLs,
// `stream_options.include_usage`, reasoning_content → thinking blocks, and the
// SSE chunk → CanonicalEvent translation.
//
// Raw UI dialect: `src/session-store/live-turn.ts` parses the Anthropic-shaped
// stream_event payloads (message_start / content_block_* / message_delta), so
// every canonical event this adapter emits carries a `raw` of that shape —
// OpenAI chunk objects themselves would be invisible to the live draft UI.

import { openAIChatEndpoint } from '../../../../shared/openai-chat.js'
import {
  isNativeFileBlock,
  nativeFileHandleText,
  resolveImageAttachment,
  type NativeProjectionOptions,
} from '../attachment-projection.js'
import type { CanonicalEvent, CanonicalUsagePartial } from '../canonical.js'
import { parseSseStream } from '../sse.js'
import type { RequestMessage, ToolResultMessage } from '../vocabulary/message.js'
import type {
  NativeStreamRequest,
  PreparedWireRequest,
  WirePrepareContext,
  WireProtocol,
  WireRuntime,
} from './protocol.js'
import { classifyAttemptFailure, createRetryPolicy, isRetryableStreamDrop, retryAfterDelayMs } from './retry.js'

type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

type OpenAIToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | OpenAIContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: OpenAIToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

/** Convert one neutral image block (store-backed OR legacy inline base64) into
 *  an OpenAI `data:` URL. Store-backed refs go through the same verified
 *  resolution (and one-shot prepared handoff) the Anthropic projection uses. */
async function imageDataUrl(
  block: unknown,
  projection: NativeProjectionOptions,
  signal: AbortSignal,
  toolUseId?: string,
): Promise<string> {
  const typed = block as { type: 'image'; attachment?: unknown; source?: { type?: unknown; data?: unknown; media_type?: unknown } }
  if (typed.attachment !== undefined) {
    const resolved = await resolveImageAttachment(
      typed as { type: 'image'; attachment: Parameters<typeof resolveImageAttachment>[0]['attachment'] },
      projection,
      signal,
      toolUseId,
    )
    return `data:${resolved.mediaType};base64,${resolved.base64}`
  }
  const legacy = typed.source
  if (legacy?.type === 'base64' && typeof legacy.data === 'string' && typeof legacy.media_type === 'string') {
    return `data:${legacy.media_type};base64,${legacy.data}`
  }
  throw new Error('openai chat wire adapter: malformed image block')
}

/** Project one user-visible content-block list to OpenAI parts, preserving
 *  text/image order. File occurrences (handle AND pdf-document) degrade to
 *  their handle text: the Chat Completions protocol has no document block, so
 *  a PDF stays reachable through the AttachmentRead tool instead of killing
 *  the turn. */
async function projectUserParts(
  blocks: readonly unknown[],
  projection: NativeProjectionOptions,
  signal: AbortSignal,
  toolUseId?: string,
): Promise<{ parts: OpenAIContentPart[]; hasImage: boolean }> {
  const parts: OpenAIContentPart[] = []
  let hasImage = false
  for (const block of blocks) {
    const type = (block as { type?: unknown } | null)?.type
    if (type === 'text') {
      const text = (block as { text?: unknown }).text
      parts.push({ type: 'text', text: typeof text === 'string' ? text : '' })
      continue
    }
    if (type === 'image') {
      const url = await imageDataUrl(block, projection, signal, toolUseId)
      parts.push({ type: 'image_url', image_url: { url } })
      hasImage = true
      continue
    }
    if (isNativeFileBlock(block)) {
      parts.push({ type: 'text', text: nativeFileHandleText(block.attachment) })
      continue
    }
    throw new Error(`openai chat wire adapter: unsupported content block "${String(type)}"`)
  }
  return { parts, hasImage }
}

/** Collapse an all-text part list to the classic string content (widest
 *  gateway compatibility); keep the part array only when an image rides. */
function finishUserContent(parts: OpenAIContentPart[]): string | OpenAIContentPart[] {
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => (part as { type: 'text'; text: string }).text).join('\n')
  }
  return parts
}

function projectAssistantMessage(message: RequestMessage): OpenAIMessage | null {
  let text = ''
  const toolCalls: OpenAIToolCall[] = []
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        text += block.text
        break
      case 'tool-call':
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: block.arguments },
        })
        break
      case 'reasoning':
        // No Chat Completions replay equivalent: reasoning blocks are dropped.
        break
      default:
        throw new Error(`openai chat wire adapter: assistant block kind "${block.type}" is not an emission`)
    }
  }
  // A message with nothing sendable is a failed-attempt artifact (or only
  // dropped reasoning): omit it rather than sending an empty assistant turn.
  if (text === '' && toolCalls.length === 0) return null
  return {
    role: 'assistant',
    content: text === '' ? null : text,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  }
}

/** Project a contiguous run of neutral messages to OpenAI messages. Tool
 *  results with images ride as tool messages plus one follow-up user message
 *  carrying the images (role:'tool' content is text-only in this protocol). */
async function projectOpenAIMessages(
  messages: readonly RequestMessage[],
  projection: NativeProjectionOptions,
  signal: AbortSignal,
): Promise<OpenAIMessage[]> {
  const out: OpenAIMessage[] = []
  let pendingToolImages: OpenAIContentPart[] = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    out.push({ role: 'user', content: pendingToolImages })
    pendingToolImages = []
  }

  for (const message of messages) {
    if (message.role === 'tool') {
      const result = message as ToolResultMessage
      const texts: string[] = []
      const imageParts: OpenAIContentPart[] = []
      for (const block of result.content) {
        const type = (block as { type?: unknown }).type
        if (type === 'text') {
          const text = (block as { text?: unknown }).text
          if (typeof text === 'string' && text !== '') texts.push(text)
          continue
        }
        if (type === 'image') {
          const url = await imageDataUrl(block, projection, signal, result.toolCallId)
          imageParts.push({ type: 'image_url', image_url: { url } })
          continue
        }
        if (isNativeFileBlock(block)) {
          texts.push(nativeFileHandleText(block.attachment))
          continue
        }
        // Non-user-output block kinds (e.g. reasoning) have no tool-result
        // content meaning; drop them.
      }
      out.push({
        role: 'tool',
        tool_call_id: result.toolCallId,
        content: texts.length > 0 ? texts.join('\n') : imageParts.length > 0 ? '(image output follows)' : '',
      })
      if (imageParts.length > 0) {
        pendingToolImages.push({ type: 'text', text: `Image output from tool call ${result.toolCallId}:` }, ...imageParts)
      }
      continue
    }
    flushToolImages()
    switch (message.role) {
      case 'user': {
        const { parts } = await projectUserParts(message.content, projection, signal)
        out.push({ role: 'user', content: finishUserContent(parts) })
        break
      }
      case 'assistant': {
        const projected = projectAssistantMessage(message)
        if (projected !== null) out.push(projected)
        break
      }
      case 'system':
      case 'developer':
        throw new Error(
          `openai chat wire adapter: role "${message.role}" is not a conversation message (the system prompt rides the system field)`,
        )
    }
  }
  flushToolImages()
  return out
}

/** Neutral request → the prepared OpenAI wire view. `appendMessages` fold into
 *  the message list (no explicit cache-breakpoint concept). */
export async function prepareOpenAIRequest(
  req: NativeStreamRequest,
  ctx: WirePrepareContext,
): Promise<PreparedWireRequest> {
  const messages: OpenAIMessage[] = []
  if (req.system !== '') messages.push({ role: 'system', content: req.system })
  messages.push(...await projectOpenAIMessages(req.messages, ctx.projection, req.signal))
  if (req.appendMessages !== undefined) {
    messages.push(...await projectOpenAIMessages(req.appendMessages, ctx.projection, req.signal))
  }
  return {
    model: req.model,
    system: req.system,
    tools: req.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.schema },
    })),
    messages,
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    ...(req.thinking !== undefined ? { thinking: req.thinking } : {}),
    ...(req.outputFormat !== undefined ? { outputFormat: req.outputFormat } : {}),
    capabilities: ctx.capabilities,
    signal: req.signal,
  }
}

/** Build the Chat Completions request body. `thinking` / `fastMode` have no
 *  Chat Completions wire equivalent and are ignored; a DECLARED effort level
 *  maps to `reasoning_effort` (clamped to OpenAI's low/medium/high ladder). */
export function buildOpenAIBody(prepared: PreparedWireRequest, runtime: WireRuntime): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: prepared.model,
    messages: prepared.messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: prepared.maxTokens ?? runtime.maxTokens,
  }
  if (prepared.tools.length > 0) body.tools = prepared.tools
  if (prepared.outputFormat) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: 'response', schema: prepared.outputFormat.schema },
    }
  }
  const effort = runtime.effort
  if (effort !== undefined && prepared.capabilities.effort.includes(effort)) {
    body.reasoning_effort = effort === 'low' || effort === 'medium' ? effort : 'high'
  }
  return body
}

export interface OpenAIWireError extends Error {
  status: number
  retryable: boolean
  retryDelayMs?: number
}

export function openAIApiError(status: number, body: string, retryAfterHeader?: string | null): OpenAIWireError {
  const retryable = status === 408 || status === 429 || status >= 500
  const headerMs = retryAfterDelayMs(retryAfterHeader)
  const err = new Error(`OpenAI API ${status}: ${body.slice(0, 500)}`) as OpenAIWireError
  err.status = status
  err.retryable = retryable
  if (Number.isFinite(headerMs)) err.retryDelayMs = headerMs
  return err
}

function isOpenAIWireError(err: unknown): err is OpenAIWireError {
  return err instanceof Error
    && typeof (err as OpenAIWireError).status === 'number'
    && typeof (err as OpenAIWireError).retryable === 'boolean'
}

/** One mid-stream error payload (a chunk carrying `error`, or a `data:`
 *  payload with an `error` envelope) → retryable/terminal shape. Rate-limit /
 *  server-side failures are retryable; everything else is terminal on first
 *  sight. */
function openAIStreamError(payload: unknown): OpenAIWireError {
  const envelope = payload as { error?: { type?: unknown; code?: unknown; message?: unknown } } | null
  const detail = envelope?.error
  const type = typeof detail?.type === 'string' ? detail.type : typeof detail?.code === 'string' ? detail.code : 'unknown_error'
  const code = typeof detail?.code === 'string' ? detail.code : ''
  const message = typeof detail?.message === 'string' ? detail.message : ''
  const blob = `${type} ${code}`.toLowerCase()
  const retryable = blob.includes('rate_limit')
    || blob.includes('server_error')
    || blob.includes('overloaded')
    || blob.includes('timeout')
    || blob.includes('temporar')
  const err = new Error(`OpenAI stream error (${type})${message !== '' ? `: ${message}` : ''}`) as OpenAIWireError
  err.status = retryable ? (blob.includes('rate_limit') ? 429 : 500) : 400
  err.retryable = retryable
  return err
}

/** OpenAI usage → canonical (Anthropic-shaped) usage. `prompt_tokens`
 *  INCLUDES cached tokens while Anthropic's `input_tokens` EXCLUDES them, so
 *  the cached count is subtracted to keep downstream totals from double
 *  counting. */
export function mapOpenAIUsage(raw: unknown): CanonicalUsagePartial | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const u = raw as Record<string, unknown>
  const input = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined
  const output = typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined
  const details = u.prompt_tokens_details as { cached_tokens?: unknown } | undefined
  const cached = typeof details?.cached_tokens === 'number' ? details.cached_tokens : undefined
  const partial: CanonicalUsagePartial = {}
  if (input !== undefined) partial.input_tokens = Math.max(0, input - (cached ?? 0))
  if (output !== undefined) partial.output_tokens = output
  if (cached !== undefined) partial.cache_read_input_tokens = cached
  return Object.keys(partial).length > 0 ? partial : undefined
}

function mapFinishReason(reason: string): string {
  switch (reason) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'length':
      return 'max_tokens'
    default:
      // stop, content_filter, unknown vendor values settle as a normal end.
      return 'end_turn'
  }
}

function rawMessageDelta(stopReason: string | null, usage?: CanonicalUsagePartial): Record<string, unknown> {
  return {
    type: 'message_delta',
    delta: { stop_reason: stopReason },
    ...(usage ? { usage } : {}),
  }
}

/** Stateful OpenAI chunk → CanonicalEvent translator. Every emitted event
 *  carries a `raw` in the Anthropic-shaped stream_event dialect the client's
 *  live-turn parser understands. */
export function createOpenAITranslator() {
  let started = false
  let nextIndex = 0
  let current: { index: number; kind: 'text' | 'thinking' } | null = null
  const toolBlocks = new Map<number, { index: number; id: string; name: string }>()
  let finishReason: string | null = null
  let usage: CanonicalUsagePartial | undefined
  let finished = false

  const start = (chunk: unknown): CanonicalEvent[] => {
    const events: CanonicalEvent[] = []
    if (!started) {
      started = true
      const mapped = mapOpenAIUsage((chunk as { usage?: unknown } | null)?.usage)
      if (mapped) usage = mapped
      events.push({
        kind: 'message_start',
        ...(usage ? { usage } : {}),
        raw: { type: 'message_start', ...(usage ? { message: { usage } } : {}) },
      })
    }
    return events
  }

  const closeCurrent = (): CanonicalEvent[] => {
    if (current === null) return []
    const closing = current
    current = null
    return [
      { kind: 'block_end', index: closing.index, raw: { type: 'content_block_stop', index: closing.index } },
    ]
  }

  return {
    hasFinishReason(): boolean {
      return finishReason !== null
    },
    push(chunk: unknown): CanonicalEvent[] {
      const c = (typeof chunk === 'object' && chunk !== null ? chunk : {}) as Record<string, unknown>
      if (c.error !== undefined) throw openAIStreamError(c)
      const events: CanonicalEvent[] = start(c)
      const mapped = mapOpenAIUsage(c.usage)
      if (mapped) usage = mapped
      const choices = Array.isArray(c.choices) ? c.choices as Array<Record<string, unknown>> : []
      const choice = choices[0]
      if (choice === undefined) return events
      const delta = (typeof choice.delta === 'object' && choice.delta !== null ? choice.delta : {}) as Record<string, unknown>

      const reasoning = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : ''
      if (reasoning !== '') {
        if (current?.kind !== 'thinking') {
          events.push(...closeCurrent())
          const index = nextIndex++
          current = { index, kind: 'thinking' }
          events.push({
            kind: 'block_start',
            index,
            block: { type: 'thinking' },
            raw: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } },
          })
        }
        const index = current.index
        events.push({
          kind: 'block_delta',
          index,
          delta: { type: 'thinking', thinking: reasoning },
          raw: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: reasoning } },
        })
      }

      const content = typeof delta.content === 'string' ? delta.content : ''
      if (content !== '') {
        if (current?.kind !== 'text') {
          events.push(...closeCurrent())
          const index = nextIndex++
          current = { index, kind: 'text' }
          events.push({
            kind: 'block_start',
            index,
            block: { type: 'text' },
            raw: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
          })
        }
        const index = current.index
        events.push({
          kind: 'block_delta',
          index,
          delta: { type: 'text', text: content },
          raw: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: content } },
        })
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawCall of delta.tool_calls as Array<Record<string, unknown>>) {
          const toolIndex = typeof rawCall.index === 'number' ? rawCall.index : 0
          const fn = (typeof rawCall.function === 'object' && rawCall.function !== null
            ? rawCall.function
            : {}) as Record<string, unknown>
          let block = toolBlocks.get(toolIndex)
          if (block === undefined) {
            events.push(...closeCurrent())
            const index = nextIndex++
            const id = typeof rawCall.id === 'string' && rawCall.id !== '' ? rawCall.id : `call_${toolIndex}`
            const name = typeof fn.name === 'string' ? fn.name : ''
            block = { index, id, name }
            toolBlocks.set(toolIndex, block)
            events.push({
              kind: 'block_start',
              index,
              block: { type: 'tool_use', id, name },
              raw: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
            })
          }
          const argsDelta = typeof fn.arguments === 'string' ? fn.arguments : ''
          if (argsDelta !== '') {
            events.push({
              kind: 'block_delta',
              index: block.index,
              delta: { type: 'tool_input', json: argsDelta },
              raw: {
                type: 'content_block_delta',
                index: block.index,
                delta: { type: 'input_json_delta', partial_json: argsDelta },
              },
            })
          }
        }
      }

      if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
        finishReason = mapFinishReason(choice.finish_reason)
      }
      return events
    },
    finish(): CanonicalEvent[] {
      if (finished) return []
      finished = true
      const events: CanonicalEvent[] = []
      events.push(...closeCurrent())
      for (const block of toolBlocks.values()) {
        events.push({ kind: 'block_end', index: block.index, raw: { type: 'content_block_stop', index: block.index } })
      }
      events.push({
        kind: 'message_end',
        stopReason: finishReason,
        ...(usage ? { usage } : {}),
        raw: rawMessageDelta(finishReason, usage),
      })
      return events
    },
  }
}

/** Stream one Chat Completions response as canonical events with the same
 *  retry/restart contract as the Anthropic streamer: every retryable failure
 *  funnels through one retry policy (attempt cap, wall-clock budget, backoff,
 *  `retry-after`, onRetry affordance); a failed attempt that already yielded
 *  events restarts (with a `{kind:'restart'}` marker) only for a
 *  restart-capable caller; a clean end without a `finish_reason` is a failed
 *  attempt, never a silent empty success. */
export async function* streamOpenAIChat(prepared: PreparedWireRequest, runtime: WireRuntime): AsyncIterable<CanonicalEvent> {
  const policy = createRetryPolicy({ signal: prepared.signal, onRetry: runtime.onRetry, budgetMs: runtime.retryBudgetMs })
  const classify = (err: Error, yieldedAny: boolean): 'retry' | 'restart' =>
    classifyAttemptFailure({ signal: prepared.signal, supportsRestart: runtime.supportsRestart, policy }, err, yieldedAny)
  const endpoint = openAIChatEndpoint(runtime.baseUrl)
  const { authToken } = runtime
  for (;;) {
    let res: Response
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(buildOpenAIBody(prepared, runtime)),
        signal: prepared.signal,
      })
    } catch (err) {
      if (prepared.signal.aborted || !policy.shouldRetry()) throw err
      await policy.retry('network error')
      continue
    }
    if (res.ok && res.body) {
      let yieldedAny = false
      let completed = false
      let rawEvents = 0
      const translator = createOpenAITranslator()
      try {
        for await (const ev of parseSseStream(res.body, { rawSentinels: ['[DONE]'] })) {
          rawEvents++
          if (ev.data === '[DONE]') {
            if (translator.hasFinishReason()) {
              const final = translator.finish()
              completed = true
              for (const canonical of final) {
                yieldedAny = true
                yield canonical
              }
            }
            break
          }
          for (const canonical of translator.push(ev.data)) {
            yieldedAny = true
            yield canonical
          }
        }
      } catch (err) {
        if (prepared.signal.aborted) throw err
        if (completed) return
        const streamError = isOpenAIWireError(err)
        if (streamError ? !err.retryable : !isRetryableStreamDrop(err)) throw err
        const plan = classify(err as Error, yieldedAny)
        if (plan === 'restart') yield { kind: 'restart' }
        await policy.retry(streamError ? (err as Error).message : `stream dropped (${(err as Error).message})`)
        continue
      }
      if (completed) return
      // The body ended cleanly but no finish_reason was observed (a truncated
      // body, a stall closed by the gateway, or a [DONE] without a finish):
      // a FAILED attempt, never a silent empty success.
      if (translator.hasFinishReason()) {
        for (const canonical of translator.finish()) {
          yieldedAny = true
          yield canonical
        }
        return
      }
      const incomplete = new Error(`OpenAI stream ended before finish_reason (${rawEvents} SSE events received)`)
      const plan = classify(incomplete, yieldedAny)
      if (plan === 'restart') yield { kind: 'restart' }
      await policy.retry(`stream ended before finish_reason (${rawEvents} SSE events received)`)
      continue
    }
    const body = await res.text().catch(() => '')
    const err = openAIApiError(res.status, body, res.headers.get('retry-after'))
    if (err.retryable && policy.shouldRetry()) {
      await policy.retry(`api ${res.status}`, err.retryDelayMs)
      continue
    }
    throw err
  }
}

export const OPENAI_CHAT_PROTOCOL: WireProtocol = {
  id: 'openai-chat',
  prepare: prepareOpenAIRequest,
  stream(prepared, runtime) {
    return streamOpenAIChat(prepared, runtime)
  },
}