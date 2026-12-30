import { describe, expect, it } from 'vitest'
import {
  imageOffloadedText,
  mediaBlockBase64Chars,
  nativeFileHandleText,
  offloadReplacementFor,
  offloadedIndexesByMessage,
  planMediaOffload,
  withOffloadedBlocks,
} from './media-offload.js'
import { nativeFileHandleText as reexportedHandleText } from './attachment-projection.js'
import {
  createToolResultMessage,
  createUserMessage,
  type RequestMessage,
  type ToolResultMessage,
  type UserMessage,
} from './vocabulary/message.js'
import { brandString } from './vocabulary/brand.js'
import type { ContentBlock } from './vocabulary/types.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { NativeFileAttachment } from '../../../shared/attachment-types.js'
import type { ImageAttachmentRef } from '../../../shared/image-attachment.js'

const digest = (char: string) => char.repeat(64)
const msgId = (id: string) => brandString<'MessageId'>(id)
const callId = (id: string) => brandString<'ToolCallId'>(id)
const TS = '2026-12-30T00:00:00.000Z'

const imageRef = (bytes: number, width = 800, height = 600): ImageAttachmentRef => ({
  id: `sha256:${digest('a')}`, mediaType: 'image/png', bytes, width, height,
})
const refBlock = (bytes: number, width = 800, height = 600): ContentBlock => ({
  type: 'image', attachment: imageRef(bytes, width, height),
})
const legacyBlock = (data: string, mediaType = 'image/png'): ContentBlock => ({
  type: 'image', source: { type: 'base64', data, media_type: mediaType },
})
const nativeAttachment = (
  overrides: Partial<NativeFileAttachment> = {},
): NativeFileAttachment => ({
  id: 'up-1', name: 'notes.txt', size: 3, digest: digest('c'), path: '/registry/notes.txt',
  mediaType: 'text/plain', modelForm: 'handle', ...overrides,
})
const pdfAttachment = (size = 3): NativeFileAttachment => nativeAttachment({
  id: 'up-pdf', name: 'spec.pdf', size, digest: digest('d'), path: '/registry/spec.pdf',
  mediaType: 'application/pdf', modelForm: 'pdf-document',
})
const fileBlock = (attachment: NativeFileAttachment): ContentBlock => ({ type: 'file', attachment })
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

function userMessage(id: string, content: ContentBlock[]): UserMessage {
  return { role: 'user', id: msgId(id), content, source: { kind: 'user' } }
}

function toolMessage(id: string, content: ContentBlock[]): ToolResultMessage {
  return {
    role: 'tool',
    id: msgId(id),
    content,
    source: { kind: 'tool', callId: callId('call-1') },
    toolCallId: callId('call-1'),
    isError: false,
  }
}

describe('mediaBlockBase64Chars', () => {
  it('sizes store-backed image refs as 4*ceil(bytes/3)', () => {
    expect(mediaBlockBase64Chars(refBlock(3))).toBe(4)
    expect(mediaBlockBase64Chars(refBlock(10))).toBe(16)
    expect(mediaBlockBase64Chars(refBlock(0))).toBe(0)
  })

  it('sizes legacy inline images by their stored data length', () => {
    expect(mediaBlockBase64Chars(legacyBlock('abcdefgh'))).toBe(8)
    expect(mediaBlockBase64Chars(legacyBlock(''))).toBe(0)
  })

  it('sizes PDF-document file blocks as 4*ceil(size/3) and handle files as 0', () => {
    expect(mediaBlockBase64Chars(fileBlock(pdfAttachment(3)))).toBe(4)
    expect(mediaBlockBase64Chars(fileBlock(pdfAttachment(10)))).toBe(16)
    expect(mediaBlockBase64Chars(fileBlock(nativeAttachment()))).toBe(0)
  })

  it('returns 0 for non-media blocks', () => {
    expect(mediaBlockBase64Chars(text('hello'))).toBe(0)
  })
})

describe('planMediaOffload', () => {
  it('returns [] when the total base64 payload is within budget (boundary inclusive)', () => {
    const messages: RequestMessage[] = [
      userMessage('u1', [text('look'), refBlock(6)]), // 8 chars
      toolMessage('t1', [refBlock(3)]), // 4 chars
    ]
    expect(planMediaOffload(messages, 12)).toEqual([])
    expect(planMediaOffload(messages, 100)).toEqual([])
  })

  it('selects the oldest media occurrences first until the remaining payload fits', () => {
    const messages: RequestMessage[] = [
      userMessage('u1', [text('look'), refBlock(6)]), // 8 chars at block 1
      toolMessage('t1', [refBlock(3), refBlock(3)]), // 4 + 4 chars
    ]
    // Total 16 > 8: dropping the oldest block (8) leaves 8 <= 8.
    expect(planMediaOffload(messages, 8)).toEqual([{ messageId: 'u1', blockIndex: 1 }])
    // Total 16 > 4: drop the oldest (8), then the next oldest (4) → remaining 4.
    expect(planMediaOffload(messages, 4)).toEqual([
      { messageId: 'u1', blockIndex: 1 },
      { messageId: 't1', blockIndex: 0 },
    ])
    // Zero budget offloads everything in order.
    expect(planMediaOffload(messages, 0)).toEqual([
      { messageId: 'u1', blockIndex: 1 },
      { messageId: 't1', blockIndex: 0 },
      { messageId: 't1', blockIndex: 1 },
    ])
  })

  it('stops as soon as the remaining payload reaches the budget exactly', () => {
    const messages: RequestMessage[] = [
      userMessage('u1', [refBlock(9)]), // 12 chars at block 0
      userMessage('u2', [refBlock(9)]), // 12 chars
    ]
    // Total 24 > 12: one offload brings remaining to exactly 12.
    expect(planMediaOffload(messages, 12)).toEqual([{ messageId: 'u1', blockIndex: 0 }])
  })

  it('counts legacy inline images and PDF documents, ignores handle files and text', () => {
    const messages: RequestMessage[] = [
      userMessage('u1', [text('x'), legacyBlock('12345678')]), // 8 chars
      userMessage('u2', [fileBlock(nativeAttachment()), fileBlock(pdfAttachment(3))]), // 0 + 4
    ]
    // Total 12 > 10 → drop the oldest (8), remaining 4 <= 10.
    expect(planMediaOffload(messages, 10)).toEqual([{ messageId: 'u1', blockIndex: 1 }])
    // Within budget (12 <= 12) regardless of media kinds.
    expect(planMediaOffload(messages, 12)).toEqual([])
    // A request with only handle files never offloads.
    expect(planMediaOffload([userMessage('u3', [fileBlock(nativeAttachment())])], 0)).toEqual([])
  })

  it('skips messages without a durable string id', () => {
    const ephemeral: RequestMessage = { role: 'user', content: [refBlock(30)] } // 40 chars, no id
    const durable = userMessage('u1', [refBlock(3)]) // 4 chars
    // Budget 4: only the durable message's media is counted/selected.
    expect(planMediaOffload([ephemeral, durable], 4)).toEqual([])
    expect(planMediaOffload([ephemeral, durable, userMessage('u2', [refBlock(3)])], 4)).toEqual([
      { messageId: 'u1', blockIndex: 0 },
    ])
  })

  it('returns [] for an empty message list', () => {
    expect(planMediaOffload([], 0)).toEqual([])
  })
})

describe('imageOffloadedText', () => {
  it('renders a deterministic one-line placeholder for an image ref', () => {
    const block = refBlock(4096, 800, 600)
    const line = imageOffloadedText(block)
    expect(line).toBe(imageOffloadedText(block))
    expect(line).toContain('image/png')
    expect(line).toContain('800x600')
    expect(line).toContain('4.0 KB')
    expect(line).toContain(`sha256:${digest('a').slice(0, 8)}`)
    expect(line.toLowerCase()).toContain('take a fresh screenshot or read the file again')
    expect(line).not.toContain('\n')
  })

  it('omits unknown dimensions and renders legacy inline images without a digest', () => {
    const ref = imageOffloadedText(refBlock(512, 0, 0))
    expect(ref).not.toContain('0x0')
    expect(ref).toContain('0.5 KB')
    const legacy = imageOffloadedText(legacyBlock('a'.repeat(1024), 'image/jpeg'))
    expect(legacy).toContain('image/jpeg')
    expect(legacy).toContain('0.8 KB') // 768 bytes
    expect(legacy).not.toContain('sha256:')
    expect(legacy.toLowerCase()).toContain('take a fresh screenshot or read the file again')
  })
})

describe('nativeFileHandleText', () => {
  it('is the fixed handle text and stays the same function through the attachment-projection re-export', () => {
    const attachment = nativeAttachment()
    const body = nativeFileHandleText(attachment)
    expect(body).toContain('Name: notes.txt')
    expect(body).toContain('Upload id: up-1')
    expect(body).toContain('Size: 3 bytes')
    expect(body).toContain(`Digest: ${digest('c').slice(0, 8)}`)
    expect(body).toContain('Read-only path: /registry/notes.txt')
    expect(reexportedHandleText).toBe(nativeFileHandleText)
  })
})

describe('offloadReplacementFor', () => {
  it('replaces image blocks (ref and legacy inline) with the image placeholder text', () => {
    const ref = refBlock(4096)
    expect(offloadReplacementFor(ref)).toEqual({ type: 'text', text: imageOffloadedText(ref) })
    const legacy = legacyBlock('aGk=')
    expect(offloadReplacementFor(legacy)).toEqual({ type: 'text', text: imageOffloadedText(legacy) })
  })

  it('replaces PDF-document file blocks with the native handle text', () => {
    const pdf = pdfAttachment(2048)
    expect(offloadReplacementFor(fileBlock(pdf))).toEqual({ type: 'text', text: nativeFileHandleText(pdf) })
  })

  it('returns null for handle files, text, and other non-offloadable blocks', () => {
    expect(offloadReplacementFor(fileBlock(nativeAttachment()))).toBeNull()
    expect(offloadReplacementFor(text('hello'))).toBeNull()
  })
})

describe('withOffloadedBlocks', () => {
  it('returns a new message with selected blocks replaced and others untouched', () => {
    const image = refBlock(4096)
    const original = createUserMessage({
      content: [text('look'), image, text('after')],
      source: { kind: 'user' },
    })
    const updated = withOffloadedBlocks(original, new Set([1]))
    expect(updated).not.toBe(original)
    expect(updated.id).toBe(original.id)
    expect(updated.role).toBe('user')
    expect(updated.source).toBe(original.source)
    expect(updated.content).toEqual([text('look'), { type: 'text', text: imageOffloadedText(image) }, text('after')])
    // The input message is never mutated.
    expect(original.content[1]).toEqual(image)
  })

  it('keeps the original block for unselectable or out-of-range indexes', () => {
    const image = refBlock(4096)
    const original = createUserMessage({ content: [text('look'), image], source: { kind: 'user' } })
    const updated = withOffloadedBlocks(original, new Set([0, 5, 1]))
    expect(updated.content[0]).toBe(original.content[0])
    expect(updated.content[1]).toEqual({ type: 'text', text: imageOffloadedText(image) })
    expect(updated.content).toHaveLength(2)
  })

  it('returns a new object even with an empty selection', () => {
    const original = createUserMessage({ content: [text('hi')], source: { kind: 'user' } })
    const updated = withOffloadedBlocks(original, new Set())
    expect(updated).not.toBe(original)
    expect(updated.content).toEqual(original.content)
  })

  it('works on tool-role messages too', () => {
    const pdf = pdfAttachment(3)
    const original = createToolResultMessage({
      callId: callId('call-1'),
      content: [text('File: spec.pdf'), fileBlock(pdf)],
      isError: false,
    })
    const updated = withOffloadedBlocks(original, new Set([1]))
    expect(updated.id).toBe(original.id)
    expect(updated.toolCallId).toBe(original.toolCallId)
    expect(updated.content[1]).toEqual({ type: 'text', text: nativeFileHandleText(pdf) })
  })
})

describe('offloadedIndexesByMessage', () => {
  const mediaOffload = (seq: number, occurrences: { messageId: string; blockIndex: number }[]): NativeSessionEvent => ({
    type: 'session/media-offload', seq, time: 1, data: { occurrences, timestamp: TS },
  })

  it('returns an empty map when there are no offload events', () => {
    const events: NativeSessionEvent[] = [
      { type: 'session/context', seq: 0, time: 1, data: { text: 'ctx' } },
    ]
    expect(offloadedIndexesByMessage(events).size).toBe(0)
  })

  it('unions occurrences across multiple events, ignoring other event types', () => {
    const events: NativeSessionEvent[] = [
      mediaOffload(0, [{ messageId: 'u1', blockIndex: 1 }, { messageId: 't1', blockIndex: 0 }]),
      { type: 'session/context', seq: 1, time: 1, data: { text: 'ctx' } },
      mediaOffload(2, [{ messageId: 'u1', blockIndex: 2 }, { messageId: 'u1', blockIndex: 1 }]),
    ]
    const map = offloadedIndexesByMessage(events)
    expect([...map.keys()].sort()).toEqual(['t1', 'u1'])
    expect([...(map.get('u1') ?? [])].sort()).toEqual([1, 2])
    expect([...(map.get('t1') ?? [])]).toEqual([0])
  })
})
