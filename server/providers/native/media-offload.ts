// server/providers/native/media-offload.ts
//
// Pure request media budget offload: decide which media blocks in a request's
// message list exceed the inline base64 budget (oldest-first), render the
// deterministic text placeholder that replaces each offloaded block, and apply
// a persisted offload selection to replay's active-epoch messages.
//
// Neutral and host-free: imports ONLY vocabulary types, shared attachment
// shapes and (type-only) the session-event vocabulary. No I/O, no logging, no
// host services. The durable record of a selection lives in the v3-only
// `session/media-offload` event; replay (session-log/replay.ts) applies it.

import type { ContentBlock } from './vocabulary/types.js'
import type { RequestMessage } from './vocabulary/message.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { NativeFileAttachment } from '../../../shared/attachment-types.js'

/** One offloaded media occurrence: the durable neutral message id plus the
 *  index of the block in that message's neutral `content` array. */
export interface MediaOffloadOccurrence {
  messageId: string
  blockIndex: number
}

/** The native handle is deliberately fixed text: changing the active tool
 *  profile must not rewrite an earlier history prefix on a later API round.
 *  Moved verbatim from attachment-projection.ts (which re-exports it so
 *  existing importers/tests keep working). */
export function nativeFileHandleText(attachment: NativeFileAttachment): string {
  return [
    `Name: ${attachment.name}`,
    `Upload id: ${attachment.id}`,
    `Size: ${attachment.size} bytes`,
    `Digest: ${attachment.digest.slice(0, 8)}`,
    `Read-only path: ${attachment.path}`,
    `If AttachmentRead is available in the current turn, call it with ${JSON.stringify({ id: attachment.id })} to read text content. Otherwise, the current tool configuration cannot read the attachment content; enable AttachmentRead instead of guessing at the bytes.`,
    'Do not pass this path to Read or use it to bypass the working-directory boundary. The path is only for host tools that explicitly support it.',
    'When delegating attachment reading, include the upload id so the subagent can call AttachmentRead; do not delegate only this path outside the working directory.',
    'Copy the attachment to a writable location before modifying it.',
  ].join('\n')
}

/** The inline base64 payload size of one media block, in characters:
 *  - store-backed image ref: 4 * ceil(bytes / 3) (base64 expansion),
 *  - legacy inline base64 image: the stored data string's length,
 *  - PDF-document file block: 4 * ceil(size / 3),
 *  - everything else (text, handle files, tool calls, …): 0. */
export function mediaBlockBase64Chars(block: ContentBlock): number {
  if (block.type === 'image') {
    if ('attachment' in block) return 4 * Math.ceil(block.attachment.bytes / 3)
    return block.source.data.length
  }
  if (block.type === 'file') {
    const attachment = block.attachment as NativeFileAttachment
    if (attachment.modelForm === 'pdf-document') return 4 * Math.ceil(attachment.size / 3)
  }
  return 0
}

/** Choose the media occurrences to offload for one request. Messages are
 *  scanned in order (messages without a durable string id — an ephemeral
 *  request-only user input — are skipped), media blocks are collected in block
 *  order, and when the summed base64 payload exceeds `maxBase64Chars` the
 *  OLDEST occurrences are selected one by one until the remaining payload fits
 *  the budget. Returns [] when the request is within budget. */
export function planMediaOffload(
  messages: readonly RequestMessage[],
  maxBase64Chars: number,
): MediaOffloadOccurrence[] {
  const candidates: Array<{ occurrence: MediaOffloadOccurrence; chars: number }> = []
  let total = 0
  for (const message of messages) {
    const id = (message as { id?: unknown }).id
    if (typeof id !== 'string' || id.length === 0) continue
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
      const chars = mediaBlockBase64Chars(message.content[blockIndex])
      if (chars <= 0) continue
      candidates.push({ occurrence: { messageId: id, blockIndex }, chars })
      total += chars
    }
  }
  if (total <= maxBase64Chars) return []
  const selected: MediaOffloadOccurrence[] = []
  let remaining = total
  for (const candidate of candidates) {
    if (remaining <= maxBase64Chars) break
    selected.push(candidate.occurrence)
    remaining -= candidate.chars
  }
  return selected
}

function kbText(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** Deterministic one-line placeholder for an offloaded image block (store
 *  ref or legacy inline base64): media type, dimensions when known, payload
 *  size, a short content digest for refs — plus the guidance to re-acquire the
 *  image (fresh screenshot or re-read the file) when it is actually needed. */
export function imageOffloadedText(block: ContentBlock): string {
  if (block.type !== 'image') {
    throw new Error(`imageOffloadedText expects an image block, got ${block.type}`)
  }
  if ('attachment' in block) {
    const ref = block.attachment
    const parts: string[] = [ref.mediaType]
    pushDimensions(ref.width, ref.height, parts)
    parts.push(kbText(ref.bytes))
    const digest = ref.id.startsWith('sha256:') ? ref.id.slice('sha256:'.length) : ref.id
    parts.push(`sha256:${digest.slice(0, 8)}`)
    return `[image omitted to save request budget: ${parts.join(', ')} — take a fresh screenshot or read the file again if you need to see it]`
  }
  const source = block.source
  const parts: string[] = [source.media_type, kbText(Math.floor((source.data.length * 3) / 4))]
  return `[image omitted to save request budget: ${parts.join(', ')} — take a fresh screenshot or read the file again if you need to see it]`
}

function pushDimensions(width: number, height: number, parts: string[]): void {
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    parts.push(`${width}x${height}`)
  }
}

/** The text block that replaces one offloaded media block, or null when the
 *  block is not an offloadable media block (text, tool call, handle file). */
export function offloadReplacementFor(block: ContentBlock): ContentBlock | null {
  if (block.type === 'image') return { type: 'text', text: imageOffloadedText(block) }
  if (block.type === 'file') {
    const attachment = block.attachment as NativeFileAttachment
    if (attachment.modelForm === 'pdf-document') {
      return { type: 'text', text: nativeFileHandleText(attachment) }
    }
  }
  return null
}

/** Return a NEW message (same id/role/source/… fields) whose content blocks at
 *  the selected indexes are replaced via {@link offloadReplacementFor}. An
 *  index that is out of range or does not point at an offloadable block keeps
 *  the original block. The input message is never mutated. */
export function withOffloadedBlocks<T extends RequestMessage>(
  message: T,
  indexes: ReadonlySet<number>,
): T {
  const content = message.content.map((block, index) => {
    if (!indexes.has(index)) return block
    return offloadReplacementFor(block) ?? block
  })
  return { ...message, content } as T
}

/** Union of every `session/media-offload` selection in the given events:
 *  message id -> set of offloaded block indexes. */
export function offloadedIndexesByMessage(
  events: readonly NativeSessionEvent[],
): Map<string, Set<number>> {
  const byMessage = new Map<string, Set<number>>()
  for (const event of events) {
    if (event.type !== 'session/media-offload') continue
    for (const occurrence of event.data.occurrences) {
      let indexes = byMessage.get(occurrence.messageId)
      if (!indexes) {
        indexes = new Set<number>()
        byMessage.set(occurrence.messageId, indexes)
      }
      indexes.add(occurrence.blockIndex)
    }
  }
  return byMessage
}
