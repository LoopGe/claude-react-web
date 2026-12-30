// server/providers/native/image-documents.test.ts
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  IMAGE_MAX_BYTES,
  IMAGE_MAX_DIMENSION,
  PREPARED_IMAGE_MAX_BYTES,
  PreparedImageStore,
  estimateImageTokens,
  imageBase64Length,
  imageRefBlockOf,
  sniffNativeMediaKind,
  validateImageForModel,
} from './image-documents.js'
import { PdfBudgetLedger } from './pdf-documents.js'
import { neutralImageOccurrences } from './session-log/neutral-read.js'
import { brandString } from './vocabulary/brand.js'

/** Minimal header-only PNG: real signature + IHDR with the given dimensions.
 *  Good enough for the inspector, which never decodes pixels. */
function pngHeader(width: number, height: number, extraBytes = 0): Buffer {
  const head = Buffer.alloc(24 + extraBytes)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0)
  head.writeUInt32BE(13, 8)
  head.write('IHDR', 12, 'latin1')
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  return head
}

function digestOf(label: string): string {
  return createHash('sha256').update(label).digest('hex')
}

describe('sniffNativeMediaKind', () => {
  it('identifies the four model-visible image containers by magic, not extension', () => {
    expect(sniffNativeMediaKind(pngHeader(2, 2))).toBe('image')
    expect(sniffNativeMediaKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image')
    expect(sniffNativeMediaKind(Buffer.from('GIF89a0000', 'latin1'))).toBe('image')
    expect(sniffNativeMediaKind(Buffer.from('RIFF0000WEBPVP8 ', 'latin1'))).toBe('image')
  })

  it('separates PDF, text and short heads', () => {
    expect(sniffNativeMediaKind(Buffer.from('%PDF-1.7\n', 'latin1'))).toBe('pdf')
    expect(sniffNativeMediaKind(Buffer.from('hello, world', 'utf8'))).toBe('text')
    expect(sniffNativeMediaKind(Buffer.from([0xff]))).toBe('text')
    expect(sniffNativeMediaKind(Buffer.alloc(0))).toBe('text')
  })
})

describe('validateImageForModel', () => {
  it('declares the measured container and dimensions', () => {
    expect(validateImageForModel(pngHeader(320, 200))).toEqual({
      mediaType: 'image/png',
      width: 320,
      height: 200,
    })
  })

  it('refuses over-cap dimensions with an actionable reason', () => {
    expect(() => validateImageForModel(pngHeader(IMAGE_MAX_DIMENSION + 1, 10)))
      .toThrow(/at most 8000 px per side/)
  })

  it('refuses unsupported and malformed bytes', () => {
    expect(() => validateImageForModel(Buffer.from('not an image at all', 'utf8')))
      .toThrow(/unsupported image format/)
    expect(() => validateImageForModel(pngHeader(4, 4).subarray(0, 20)))
      .toThrow(/truncated or corrupt/)
  })
})

describe('image request-media accounting', () => {
  it('converts bytes to base64 characters and prices by the vision density', () => {
    expect(imageBase64Length(3)).toBe(4)
    expect(imageBase64Length(4)).toBe(8)
    expect(estimateImageTokens(1500, 1500)).toBe(3000)
    expect(estimateImageTokens(1, 1)).toBe(1)
  })

  it('dedupes the same digest and never refuses on the shared ceiling', () => {
    const ledger = new PdfBudgetLedger()
    const digest = digestOf('dedupe')
    expect(ledger.reserveImageBudget('main', 10, digest).ok).toBe(true)
    expect(ledger.reserveImageBudget('main', 10, digest)).toMatchObject({ ok: false, reason: 'duplicate' })
    // PDF and images share one per-history partition.
    expect(ledger.reservePdfBudget('main', 10, digestOf('pdf')).ok).toBe(true)
    // Any size is accepted regardless of the history media total.
    const huge = 20_999_991
    expect(ledger.reserveImageBudget('main', huge, digestOf('huge')).ok).toBe(true)
    expect(ledger.reserveImageBudget('agent-1', huge, digestOf('huge')).ok).toBe(true)
  })
})

describe('PreparedImageStore', () => {
  const meta = { mediaType: 'image/png' as const, width: 4, height: 4 }
  const attachmentOf = (label: string, bytes: number) =>
    imageRefBlockOf(digestOf(label), { ...meta, bytes }).attachment
  const setup = () => {
    const ledger = new PdfBudgetLedger()
    const store = new PreparedImageStore(ledger)
    const reserve = (toolUseId: string, attachment: ReturnType<typeof attachmentOf>, historyKey = 'main') => {
      const digest = attachment.id.slice('sha256:'.length)
      const attempt = ledger.reserveImageBudget(historyKey, attachment.bytes, digest)
      if (!attempt.ok) throw new Error('expected reservation')
      return store.reserve(toolUseId, attachment, attempt.reservation)
    }
    return { ledger, store, reserve }
  }

  it('holds one verified image per tool_use and consumes it exactly once', () => {
    const { store, reserve } = setup()
    const attachment = attachmentOf('img', 10)
    const reservation = reserve('t1', attachment)
    store.complete(reservation, { type: 'image', source: { type: 'base64', data: 'AAAAAAAAAAAAAA==', media_type: 'image/png' } })
    expect(() => store.consume('t1', attachment)).toThrow(/not ready/)
    store.confirmPersisted('t1')
    const block = store.consume('t1', attachment)
    expect(block?.source.data).toBe('AAAAAAAAAAAAAA==')
    expect(store.consume('t1', attachment)).toBeUndefined()
  })

  it('refuses a base64 payload that does not match the declared byte length', () => {
    const { store, reserve } = setup()
    // 4 bytes encode to 8 base64 characters; a 4-character payload is short.
    const reservation = reserve('t2', attachmentOf('img2', 4))
    expect(() => store.complete(reservation, { type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } }))
      .toThrow(/length mismatch/)
  })

  it('bounds the session-wide prepared raw bytes before buffering', () => {
    const { reserve } = setup()
    expect(() => reserve('t3', attachmentOf('big', PREPARED_IMAGE_MAX_BYTES + 1))).toThrow(/session budget exceeded/)
  })

  it('holds several distinct images for one tool_use and consumes each once', () => {
    const { store, reserve } = setup()
    const firstAttachment = attachmentOf('multi-1', 10)
    const secondAttachment = attachmentOf('multi-2', 20)
    const first = reserve('multi', firstAttachment)
    const second = reserve('multi', secondAttachment)
    store.complete(first, { type: 'image', source: { type: 'base64', data: 'A'.repeat(16), media_type: 'image/png' } })
    store.complete(second, { type: 'image', source: { type: 'base64', data: 'B'.repeat(28), media_type: 'image/png' } })
    store.confirmPersisted('multi')
    expect(store.consume('multi', firstAttachment)?.source.data).toBe('A'.repeat(16))
    expect(store.consume('multi', secondAttachment)?.source.data).toBe('B'.repeat(28))
    expect(store.consume('multi', firstAttachment)).toBeUndefined()
  })

  it('releases the ledger digest of slots whose attachments are absent when confirming retained images', () => {
    const { ledger, store, reserve } = setup()
    const keptAttachment = attachmentOf('kept', 10)
    const droppedAttachment = attachmentOf('dropped', 20)
    const kept = reserve('rewrite', keptAttachment)
    const dropped = reserve('rewrite', droppedAttachment)
    store.complete(kept, { type: 'image', source: { type: 'base64', data: 'A'.repeat(16), media_type: 'image/png' } })
    store.complete(dropped, { type: 'image', source: { type: 'base64', data: 'B'.repeat(28), media_type: 'image/png' } })
    store.confirmPersisted('rewrite', new Set([keptAttachment.id]))
    expect(store.consume('rewrite', droppedAttachment)).toBeUndefined()
    expect(() => store.complete(dropped, { type: 'image', source: { type: 'base64', data: 'B'.repeat(28), media_type: 'image/png' } }))
      .toThrow(/no longer active/)
    // The kept image's hold was confirmed; the dropped image's digest was released.
    expect(ledger.reserveImageBudget('main', 10, digestOf('kept'))).toMatchObject({ ok: false, reason: 'duplicate' })
    expect(ledger.reserveImageBudget('main', 20, digestOf('dropped')).ok).toBe(true)
    expect(store.consume('rewrite', keptAttachment)?.source.data).toBe('A'.repeat(16))
  })

  it('clears one finished history and releases its unpersisted holds only', () => {
    const { ledger, store, reserve } = setup()
    const mainAttachment = attachmentOf('main', 4)
    const agentAttachment = attachmentOf('agent', 4)
    const mainReservation = reserve('main-read', mainAttachment, 'main')
    const agentReservation = reserve('agent-read', agentAttachment, 'agent-1')
    store.clearHistory('main')
    expect(() => store.complete(mainReservation, { type: 'image', source: { type: 'base64', data: 'AAAAAAAA', media_type: 'image/png' } }))
      .toThrow(/no longer active/)
    // The main digest is free again; the active sidechain digest stays held.
    expect(ledger.reserveImageBudget('main', 4, digestOf('main')).ok).toBe(true)
    expect(ledger.reserveImageBudget('agent-1', 4, digestOf('agent'))).toMatchObject({ ok: false, reason: 'duplicate' })
    store.complete(agentReservation, { type: 'image', source: { type: 'base64', data: 'AAAAAAAA', media_type: 'image/png' } })
    store.confirmPersisted('agent-read')
    expect(store.consume('agent-read', agentAttachment)?.source.data).toBe('AAAAAAAA')
  })

  it('counts a single image at exactly the API per-image byte cap', () => {
    expect(IMAGE_MAX_BYTES).toBe(5 * 1024 * 1024)
  })
})

describe('image occurrences in the neutral log', () => {
  const ref = imageRefBlockOf(digestOf('persisted'), { mediaType: 'image/png', width: 8, height: 8, bytes: 40 })
  const userEvent = (seq: number, parentToolUseId: string | null, content: unknown[]) => ({
    seq,
    type: 'user/message',
    time: 1,
    parentToolUseId,
    data: {
      role: 'user',
      id: brandString<'MessageId'>(`m${seq}`),
      content,
      source: { kind: 'user' },
    },
  })

  it('scans direct and tool_result image refs, ignoring legacy inline base64', () => {
    const events = [
      userEvent(0, null, [ref, { type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }]),
      {
        seq: 1,
        type: 'tool/result',
        time: 1,
        parentToolUseId: 'read-1',
        data: {
          message: {
            role: 'tool',
            id: brandString<'MessageId'>('t1'),
            toolCallId: brandString<'ToolCallId'>('read-1'),
            content: [{ type: 'text', text: 'Image: a.png' }, ref],
          },
        },
      },
    ]
    const occurrences = neutralImageOccurrences(events as never)
    expect(occurrences).toHaveLength(2)
    expect(occurrences[0]).toMatchObject({ messageUuid: 'm0', parentToolUseId: null, blockPath: [0] })
    expect(occurrences[1]).toMatchObject({ messageUuid: 't1', parentToolUseId: 'read-1', blockPath: [0, 1] })
    expect(occurrences[0].attachment.id).toBe(`sha256:${digestOf('persisted')}`)
  })

  it('rebuilds request-media accounting from the post-compact floor', () => {
    const digest = digestOf('persisted')
    const events = [
      userEvent(0, null, [ref]),
      { seq: 1, type: 'session/compact', time: 1, data: { text: 'summary', context: 'context', uuid: 'c', timestamp: '2026-11-28T00:00:00.000Z' } },
      userEvent(2, 'agent-1', [ref]),
    ]
    const ledger = new PdfBudgetLedger()
    ledger.rebuildFromEvents(events as never)
    // The pre-compact occurrence fell below the floor; the sidechain one holds.
    expect(ledger.reserveImageBudget('main', 40, digest)).toMatchObject({ ok: true })
    expect(ledger.reserveImageBudget('agent-1', 40, digest)).toMatchObject({ ok: false, reason: 'duplicate' })
  })

  it('skips offloaded image occurrences on rebuild so a re-read is not a duplicate', () => {
    const digest = digestOf('persisted')
    const events = [
      userEvent(0, null, [{ type: 'text', text: 'look' }, ref]),
      {
        seq: 1,
        type: 'session/media-offload',
        time: 1,
        data: { occurrences: [{ messageId: 'm0', blockIndex: 1 }], timestamp: '2026-11-28T00:00:00.000Z' },
      },
    ]
    const ledger = new PdfBudgetLedger()
    ledger.rebuildFromEvents(events as never)
    expect(ledger.reserveImageBudget('main', 40, digest)).toMatchObject({ ok: true })
  })
})
