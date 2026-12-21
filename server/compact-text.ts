// Compact input/output text pipeline — the pure serialisation behind the
// in-place compact summary and the retained recent-context tail.
//
// Two jobs, one module so the serialisation grammar cannot drift between the
// summarizer input and the verbatim tail the model keeps beside the summary:
//
//   1. `buildCompactTranscript` renders the compaction input (everything
//      except the kept tail) as a tool-aware transcript with graded clipping.
//      Unlike the recap extractor in `recap.ts` (kept short for the away
//      summary), this one preserves tool calls, tool results and errors,
//      exact paths/commands, and a CJK-aware token budget — the summary is the
//      model's only memory of the compacted span.
//   2. `selectCompactTail` picks the newest whole messages within the `keep`
//      token budget and renders them as the `<recent-context>` block stored on
//      the `session/compact` event and replayed as the model's recent tail.
//      `fingerprintCompactMessages` lets a background precomputed summary
//      prove its prefix still matches the conversation at swap time.
//
// Pure and provider-agnostic: imports only shared pure modules and the crypto
// hash, never config or provider code.

import { createHash } from 'node:crypto'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { estimateText } from '../shared/token-estimate.js'
import { detectLanguage } from '../shared/language-detect.js'

/** Per-part clip for user/assistant prose in the summary transcript. */
const COMPACT_MESSAGE_CLIP_CHARS = 4_000
/** Per-part clip for tool inputs and tool outputs in the summary transcript. */
const COMPACT_PART_CLIP_CHARS = 2_000
/** CJK-aware token budget for the summarizer transcript (excludes the previous summary). */
const COMPACT_TRANSCRIPT_BUDGET_TOKENS = 24_000
/** Per-part clip for tool inputs/outputs and text in the retained tail. */
const TAIL_PART_CLIP_CHARS = 2_000
const TAIL_MESSAGE_CLIP_CHARS = 4_000

/** Per-message additive overhead covering the separator and rounding. */
const MESSAGE_SEPARATOR_TOKENS = 1
/** Tightening thresholds for the summary transcript's older exchanges. */
const LEVEL_OUTPUT_CLIP_CHARS = 600
const LEVEL_INPUT_CLIP_CHARS = 500
const LEVEL_TEXT_CLIP_CHARS = 1_000

/** Source kinds that are re-emitted after compaction (or are prompt/setup
 *  assembly) and therefore do not belong in the summarizer transcript or the
 *  retained tail. */
const SKIPPED_SOURCE_KINDS = new Set([
  'agent-instructions',
  'skill-catalog',
  'connector-context',
  'context',
  'system-prompt',
])

type CompactMessage = SDKMessage & {
  compactSourceKind?: string
  compactSourcePart?: string
  isCompactSummary?: boolean
  isCompactRecent?: boolean
}

interface MessageView {
  readonly role: 'user' | 'assistant'
  readonly texts: readonly string[]
  readonly toolCalls: readonly { name: string; input: string }[]
  readonly toolResults: readonly { error: boolean; output: string }[]
  readonly media: readonly string[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function clips(value: string, max: number): string {
  if (value.length <= max) return value
  // Iterate by code point so a surrogate pair is never split.
  const chars = Array.from(value)
  if (chars.length <= max) return value
  const half = Math.floor(max / 2)
  const kept = half * 2
  const omitted = chars.length - kept
  return `${chars.slice(0, half).join('')}\n[… ${omitted} characters omitted …]\n${chars.slice(-half).join('')}`
}

function mediaReference(block: Record<string, unknown>): string {
  const attachment = isObject(block.attachment) ? block.attachment : undefined
  const mime =
    (typeof attachment?.mediaType === 'string' && attachment.mediaType) ||
    (typeof attachment?.mime === 'string' && attachment.mime) ||
    (isObject(block.source) && typeof block.source.media_type === 'string' && block.source.media_type) ||
    'media'
  const name = typeof attachment?.name === 'string' ? attachment.name : undefined
  const id = typeof attachment?.id === 'string' ? attachment.id : undefined
  if (block.type === 'image') return `[image omitted: ${mime}]`
  const parts = [name, id ? `upload id: ${id}` : undefined].filter(Boolean).join(', ')
  // The public projection strips mediaType; the hydration join supplies it.
  return mime === 'media' ? `[Attached ${parts || 'file'}]` : `[Attached ${mime}${parts ? `: ${parts}` : ''}]`
}

function contentText(block: Record<string, unknown>): string {
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'image' || block.type === 'file') return mediaReference(block)
  return ''
}

function toolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((part) => (isObject(part) ? [contentText(part)] : []))
    .filter(Boolean)
    .join('\n')
}

function messageContent(message: CompactMessage): unknown {
  const inner = (message as { message?: { content?: unknown } }).message
  return inner?.content
}

function readView(message: CompactMessage): MessageView | null {
  if ((message as { parent_tool_use_id?: unknown }).parent_tool_use_id != null) return null
  const type = (message as { type?: unknown }).type
  if (type !== 'user' && type !== 'assistant') return null
  const role = type as 'user' | 'assistant'
  const content = messageContent(message)
  const blocks: Record<string, unknown>[] =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content)
        ? content.filter(isObject)
        : []
  const texts: string[] = []
  const toolCalls: { name: string; input: string }[] = []
  const toolResults: { error: boolean; output: string }[] = []
  const media: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
      case 'thinking':
      case 'redacted_thinking':
        if (block.type === 'text' && typeof block.text === 'string' && block.text) texts.push(block.text)
        break
      case 'tool_use': {
        const name = typeof block.name === 'string' ? block.name : 'tool'
        const input = JSON.stringify(block.input ?? {})
        toolCalls.push({ name, input })
        break
      }
      case 'tool_result': {
        const error = block.is_error === true
        toolResults.push({ error, output: toolResultContent(block.content) })
        break
      }
      case 'image':
      case 'file':
        media.push(mediaReference(block))
        break
      default:
        break
    }
  }
  return { role, texts, toolCalls, toolResults, media }
}

/** True when the message carries human text (a task input), not just tool results. */
function hasUserText(view: MessageView): boolean {
  return view.role === 'user' && view.texts.length > 0
}

function isCheckpointSummary(message: CompactMessage): boolean {
  return (
    message.isCompactSummary === true ||
    (message.compactSourceKind === 'compaction-checkpoint' && message.compactSourcePart === 'summary')
  )
}

function isCheckpointRecent(message: CompactMessage): boolean {
  return (
    message.isCompactRecent === true ||
    (message.compactSourceKind === 'compaction-checkpoint' && message.compactSourcePart === 'recent')
  )
}

function isSkippedMessage(message: CompactMessage): boolean {
  if (message.compactSourceKind && SKIPPED_SOURCE_KINDS.has(message.compactSourceKind)) return true
  return isCheckpointSummary(message) || isCheckpointRecent(message)
}

type Level = 0 | 1 | 2 | 3 | 4

function renderView(view: MessageView, level: Level, partClip: number, textClip: number): string {
  if (level === 4) return ''
  if (level === 3 && view.role !== 'user') return ''
  const lines: string[] = []
  for (const text of view.texts) {
    const clip = level <= 1 ? clips(text, textClip) : clips(text, LEVEL_TEXT_CLIP_CHARS)
    lines.push(`[${view.role === 'user' ? 'User' : 'Assistant'}]: ${clip}`)
  }
  if (level < 3) {
    for (const call of view.toolCalls) {
      if (level >= 2) lines.push('[Assistant tool call]: omitted')
      else {
        const clip = level === 1 ? clips(call.input, LEVEL_INPUT_CLIP_CHARS) : clips(call.input, partClip)
        lines.push(`[Assistant tool call]: ${call.name}(${clip})`)
      }
    }
    for (const result of view.toolResults) {
      const label = result.error ? 'Tool error' : 'Tool result'
      if (level >= 2) lines.push(`[${label} omitted]`)
      else {
        const clip = level === 1 ? clips(result.output, LEVEL_OUTPUT_CLIP_CHARS) : clips(result.output, partClip)
        lines.push(`[${label}]: ${clip}`)
      }
    }
    for (const media of view.media) lines.push(media)
  } else if (view.media.length > 0) {
    for (const media of view.media) lines.push(media)
  }
  return lines.join('\n')
}

/** One serialized message for the retained tail (tool-aware, clipped). */
function serializeCompactMessage(message: SDKMessage): string {
  const view = readView(message as CompactMessage)
  if (!view) return ''
  return renderView(view, 0, TAIL_PART_CLIP_CHARS, TAIL_MESSAGE_CLIP_CHARS)
}

export interface CompactTranscript {
  /** Tool-aware transcript body (no language tail hint). */
  readonly transcript: string
  readonly language: string | null
  readonly hasPreviousSummary: boolean
  /** True when the transcript is empty (no conversational content). */
  readonly empty: boolean
}

type Renders = readonly [string, string, string, string, string]

/** Render a message group at every shrink level (4 = omitted). */
function renderGroup(group: readonly MessageView[]): Renders {
  return ([0, 1, 2, 3, 4] as const).map((level) =>
    group
      .map((view) => renderView(view, level, COMPACT_PART_CLIP_CHARS, COMPACT_MESSAGE_CLIP_CHARS))
      .filter(Boolean)
      .join('\n'),
  ) as unknown as Renders
}

/**
 * Render the compaction input as a transcript for the summarizer.
 *
 * Prior checkpoint blocks are split out: the previous summary is preserved in
 * full (never clipped), while the previous `<recent-context>` rides as the
 * oldest exchange and can be shortened/omitted only after newer history. The
 * latest exchange is never omitted (mirrors opencode's flatten ladder).
 */
export function buildCompactTranscript(
  messages: readonly SDKMessage[],
  options?: { readonly budgetTokens?: number },
): CompactTranscript {
  const budget = options?.budgetTokens ?? COMPACT_TRANSCRIPT_BUDGET_TOKENS
  let previousSummary = ''
  let previousRecent = ''
  const views: MessageView[] = []
  const userTextForLanguage: string[] = []

  for (const raw of messages) {
    const message = raw as CompactMessage
    if (isCheckpointSummary(message)) {
      const view = readView(message)
      const text = view ? [...view.texts, ...view.toolResults.map((r) => r.output)].filter(Boolean).join('\n') : ''
      if (text) previousSummary = text
      continue
    }
    if (isCheckpointRecent(message)) {
      const view = readView(message)
      const text = view ? view.texts.join('\n') : ''
      if (text) previousRecent = text
      continue
    }
    if (isSkippedMessage(message)) continue
    const view = readView(message)
    if (!view) continue
    if (hasUserText(view)) userTextForLanguage.push(...view.texts)
    if (view.texts.length === 0 && view.toolCalls.length === 0 && view.toolResults.length === 0 && view.media.length === 0) continue
    views.push(view)
  }

  const language = detectLanguage(userTextForLanguage.join('\n'))

  // Group into exchanges: a human-text user message and everything after it
  // until the next human-text user message. A leading tool-result-only run
  // forms its own group so it is still reachable by the shrink ladder.
  const groups: MessageView[][] = []
  for (const view of views) {
    if (hasUserText(view) || groups.length === 0) groups.push([view])
    else groups[groups.length - 1]!.push(view)
  }
  const exchanges: Renders[] = groups.map(renderGroup)

  // The previous recent-context is already shortened text: keep it whole until
  // the ladder drops it (matches opencode's kept-tail exchange handling).
  const recentExchange: Renders | null = previousRecent
    ? [previousRecent, previousRecent, previousRecent, previousRecent, '']
    : null

  const all: Renders[] = recentExchange ? [recentExchange, ...exchanges] : exchanges
  const levels = all.map(() => 0)
  const size = (text: string) => (text ? estimateText(text) + MESSAGE_SEPARATOR_TOKENS : 0)
  let total = all.reduce((sum, exchange) => sum + size(exchange[0]), 0)
  const note = (omitted: number) =>
    omitted ? `[... ${omitted} ${omitted === 1 ? 'exchange' : 'exchanges'} omitted ...]\n` : ''
  // Reserve room for the longest possible omission note before shrinking.
  const target = budget - estimateText(note(all.length))
  const newest = all.length - 1
  for (const level of [1, 2, 3, 4] as const) {
    for (let index = 0; index < all.length && total > target; index++) {
      // The newest exchange is shortened but never left out.
      if (index === newest && level === 4) continue
      if (index === newest && level > 0 && !all[index]![level]) continue
      const next = all[index]![level]!
      const current = all[index]![levels[index]!]!
      total += size(next) - size(current)
      levels[index] = level
    }
    if (total <= target) break
  }

  const omitted = levels.filter((level, index) => !all[index]![level]).length
  const body = all
    .map((exchange, index) => exchange[levels[index]!]!)
    .filter(Boolean)
    .join('\n\n')

  const parts: string[] = []
  if (previousSummary) parts.push(`[Previous summary]:\n${previousSummary}`)
  const transcript = [...parts, `${note(omitted)}${body}`.trim()].filter(Boolean).join('\n\n')
  return {
    transcript,
    language,
    hasPreviousSummary: previousSummary !== '',
    empty: transcript === '',
  }
}

export interface CompactTail {
  /** Index into the input messages where the retained tail begins. */
  readonly tailStart: number
  /** Full `<recent-context>` block, or undefined when nothing is kept. */
  readonly recentText?: string
  /** Estimated tokens of `recentText`. */
  readonly tailTokens: number
  /** Number of conversational messages kept verbatim. */
  readonly keptMessages: number
}

interface TailCandidate {
  readonly index: number
  readonly text: string
}

/**
 * Choose the newest whole messages that fit `keepTokens` and render them as
 * the `<recent-context>` checkpoint block. When the whole span fits inside
 * the budget, everything is summarized and no tail is kept.
 */
export function selectCompactTail(messages: readonly SDKMessage[], keepTokens: number): CompactTail {
  if (keepTokens <= 0) return { tailStart: messages.length, tailTokens: 0, keptMessages: 0 }
  const candidates: TailCandidate[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index] as CompactMessage
    if (isSkippedMessage(message)) continue
    const view = readView(message)
    if (!view) continue
    const text = renderView(view, 0, TAIL_PART_CLIP_CHARS, TAIL_MESSAGE_CLIP_CHARS)
    if (!text) continue
    candidates.push({ index, text })
  }
  if (candidates.length === 0) return { tailStart: messages.length, tailTokens: 0, keptMessages: 0 }

  // Oldest-to-newest accumulation from the newest candidate. One token more
  // per message covers the separator and rounding.
  let total = 0
  let start = candidates.length
  while (start > 0) {
    const next = total + estimateText(candidates[start - 1]!.text) + MESSAGE_SEPARATOR_TOKENS
    if (next > keepTokens) break
    total = next
    start--
  }
  // The newest message alone exceeds the keep budget, or the whole span fits
  // inside it: summarize everything and keep no verbatim tail. The summary
  // transcript is built from every message when the whole span fits keep.
  if (start === 0 || start >= candidates.length) {
    return { tailStart: messages.length, tailTokens: 0, keptMessages: 0 }
  }

  const first = candidates[start]!
  const tailStart = first.index
  const kept = candidates.slice(start)
  const recentText = wrapRecentContext(kept.map((candidate) => candidate.text).join('\n\n'))
  return {
    tailStart,
    recentText,
    tailTokens: estimateText(recentText),
    keptMessages: kept.length,
  }
}

/** Wrap serialized messages in the checkpoint's `<recent-context>` block. */
export function wrapRecentContext(body: string): string {
  const trimmed = body.trim()
  return trimmed ? `<recent-context>\n${trimmed}\n</recent-context>` : ''
}

/** Render arbitrary conversation messages as the retained `<recent-context>` block. */
export function serializeRecentContext(messages: readonly SDKMessage[]): string {
  const parts: string[] = []
  for (const raw of messages) {
    const message = raw as CompactMessage
    if (isSkippedMessage(message)) continue
    const text = serializeCompactMessage(message)
    if (text) parts.push(text)
  }
  return wrapRecentContext(parts.join('\n\n'))
}

/** Per-message stable identity for prefix validation. Hashing only the
 *  model-visible text/tool/attachment references keeps large base64 media out
 *  of the digest while still detecting any content rewrite. */
export function fingerprintCompactMessages(messages: readonly SDKMessage[]): string[] {
  return messages.map((raw) => {
    const message = raw as CompactMessage
    const view = readView(message)
    const identity = [
      (message as { type?: unknown }).type ?? '',
      message.compactSourceKind ?? '',
      message.compactSourcePart ?? '',
      message.isCompactSummary === true ? 'summary' : '',
      message.isCompactRecent === true ? 'recent' : '',
      view
        ? {
            texts: view.texts,
            toolCalls: view.toolCalls,
            toolResults: view.toolResults,
            media: view.media,
          }
        : null,
    ]
    return createHash('sha1').update(JSON.stringify(identity)).digest('hex')
  })
}
