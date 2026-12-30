// server/providers/native/mcp/result.test.ts
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { IMAGE_MAX_BYTES, imageBase64Length, PreparedImageStore } from '../image-documents.js'
import { PdfBudgetLedger } from '../pdf-documents.js'
import type { ImageMeta, NativeImagePort } from '../ports.js'
import type { ToolContext } from '../tools/types.js'
import { ToolInputError } from '../tools/types.js'
import {
  MCP_RESULT_MAX_IMAGES,
  projectMcpToolResult,
  type McpResultMediaDeps,
} from './result.js'

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function imageBlock(bytes: Buffer, mimeType = 'image/png') {
  return { type: 'image' as const, data: bytes.toString('base64'), mimeType }
}

function digestOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeDeps() {
  const ledger = new PdfBudgetLedger()
  const preparedImages = new PreparedImageStore(ledger)
  const published = new Map<string, { base64: string; meta: ImageMeta }>()
  const imagePort: NativeImagePort = {
    publishImage: async (bytes, meta) => {
      const digest = digestOf(Buffer.from(bytes))
      published.set(digest, { base64: Buffer.from(bytes).toString('base64'), meta })
      return { digest, bytes: bytes.byteLength }
    },
    readImage: async (attachment) => {
      const digest = attachment.id.slice('sha256:'.length)
      const record = published.get(digest)
      if (!record) throw new Error(`missing published image ${attachment.id}`)
      return { mediaType: record.meta.mediaType, base64: record.base64 }
    },
  }
  const deps: McpResultMediaDeps = { imagePort, pdfBudgets: ledger, preparedImages }
  return { deps, ledger, preparedImages, published }
}

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: '/tmp',
    signal: new AbortController().signal,
    toolUseId: 't1',
    historyKey: 'main',
    ...overrides,
  }
}

describe('projectMcpToolResult', () => {
  it('keeps the text-only shape when a result carries no image blocks', async () => {
    const { deps, published } = makeDeps()
    const outcome = await projectMcpToolResult(
      { content: [{ type: 'text', text: 'hello' }], text: 'hello' },
      deps,
      ctx(),
    )
    expect(outcome).toEqual({ text: 'hello' })
    expect(published.size).toBe(0)
  })

  it('preserves text/image order and turns an image block into a durable ref', async () => {
    const { deps, preparedImages } = makeDeps()
    const bytes = png(640, 480)
    const outcome = await projectMcpToolResult(
      {
        content: [
          { type: 'text', text: 'before' },
          imageBlock(bytes),
          { type: 'text', text: 'after' },
        ],
        text: 'before\nafter',
      },
      deps,
      ctx(),
    )
    expect(outcome.text).toBe('before\nafter')
    expect(outcome.content).toHaveLength(3)
    expect(outcome.content?.[0]).toEqual({ type: 'text', text: 'before' })
    expect(outcome.content?.[1]).toMatchObject({
      type: 'image',
      attachment: {
        id: `sha256:${digestOf(bytes)}`,
        mediaType: 'image/png',
        bytes: bytes.length,
        width: 640,
        height: 480,
      },
    })
    expect(outcome.content?.[2]).toEqual({ type: 'text', text: 'after' })
    const ref = outcome.content?.[1] as { type: 'image'; attachment: { id: string; bytes: number } }
    // The prepared handoff is only consumable after persistence confirmation.
    expect(() => preparedImages.consume('t1', ref.attachment as never)).toThrow(/not ready/)
    preparedImages.confirmPersisted('t1', new Set([ref.attachment.id]))
    const block = preparedImages.consume('t1', ref.attachment as never)
    expect(block?.source.data).toBe(bytes.toString('base64'))
  })

  it('adds an image metadata summary when an image-only result has no text block', async () => {
    const { deps } = makeDeps()
    const bytes = png(10, 20)
    const outcome = await projectMcpToolResult(
      { content: [imageBlock(bytes)], text: '(no output)' },
      deps,
      ctx(),
    )
    expect(outcome.content?.[0]).toMatchObject({ type: 'text' })
    expect((outcome.content?.[0] as { text: string }).text).toContain('Image: image 1')
    expect((outcome.content?.[0] as { text: string }).text).toContain('Dimensions: 10x20')
    expect(outcome.content?.[1]).toMatchObject({ type: 'image' })
    expect(outcome.text).toContain('Dimensions: 10x20')
  })

  it('supports multiple distinct images in one tool call', async () => {
    const { deps, preparedImages } = makeDeps()
    const first = png(10, 20)
    const second = png(30, 40)
    const outcome = await projectMcpToolResult(
      {
        content: [imageBlock(first), { type: 'text', text: 'between' }, imageBlock(second)],
        text: 'between',
      },
      deps,
      ctx({ toolUseId: 'multi' }),
    )
    const refs = (outcome.content ?? []).filter((block) => block.type === 'image') as Array<{
      type: 'image'
      attachment: { id: string; bytes: number }
    }>
    expect(refs).toHaveLength(2)
    expect(refs.map((ref) => ref.attachment.id)).toEqual([
      `sha256:${digestOf(first)}`,
      `sha256:${digestOf(second)}`,
    ])
    preparedImages.confirmPersisted('multi', new Set(refs.map((ref) => ref.attachment.id)))
    expect(preparedImages.consume('multi', refs[0].attachment as never)?.source.data).toBe(first.toString('base64'))
    expect(preparedImages.consume('multi', refs[1].attachment as never)?.source.data).toBe(second.toString('base64'))
  })

  it('skips a duplicate image with a text note instead of double-counting budget', async () => {
    const { deps, ledger } = makeDeps()
    const bytes = png(40, 50)
    const digest = digestOf(bytes)
    const first = ledger.reserveImageBudget('main', bytes.length, digest)
    expect(first.ok).toBe(true)
    const outcome = await projectMcpToolResult(
      { content: [imageBlock(bytes)], text: '(no output)' },
      deps,
      ctx(),
    )
    expect((outcome.content ?? []).some((block) => block.type === 'image')).toBe(false)
    expect(JSON.stringify(outcome.content)).toContain('already included in the conversation above')
    // Only the pre-existing reservation holds the digest; projection added none.
    expect(ledger.reserveImageBudget('main', bytes.length, digest)).toMatchObject({ ok: false, reason: 'duplicate' })
  })

  it('keeps non-image non-text blocks as JSON text in mixed results', async () => {
    const { deps } = makeDeps()
    const bytes = png(12, 12)
    const audio = { type: 'audio' as const, data: 'AAAA', mimeType: 'audio/wav' }
    const outcome = await projectMcpToolResult(
      { content: [imageBlock(bytes), audio], text: '(no output)' },
      deps,
      ctx(),
    )
    expect(outcome.content?.[0]).toMatchObject({ type: 'image' })
    expect(outcome.content?.[1]).toEqual({ type: 'text', text: JSON.stringify(audio) })
  })

  it('releases ledger reservations on failure even without a prepared store', async () => {
    const ledger = new PdfBudgetLedger()
    const published = new Map<string, { base64: string; meta: ImageMeta }>()
    const imagePort: NativeImagePort = {
      publishImage: async (bytes, meta) => {
        const digest = digestOf(Buffer.from(bytes))
        published.set(digest, { base64: Buffer.from(bytes).toString('base64'), meta })
        return { digest, bytes: bytes.byteLength }
      },
      readImage: async (attachment) => {
        const record = published.get(attachment.id.slice('sha256:'.length))
        if (!record) throw new Error('missing')
        return { mediaType: record.meta.mediaType, base64: record.base64 }
      },
    }
    const valid = png(8, 8)
    await expect(projectMcpToolResult(
      { content: [imageBlock(valid), imageBlock(Buffer.from('bad', 'utf8'))], text: '(no output)' },
      { imagePort, pdfBudgets: ledger },
      ctx({ toolUseId: undefined }),
    )).rejects.toThrow('image 2 (content index 1)')
    // The earlier image's digest was released, so a re-read is a fresh occurrence.
    expect(ledger.reserveImageBudget('main', valid.length, digestOf(valid)).ok).toBe(true)
  })

  it('rejects an invalid image and releases earlier reservations from the same result', async () => {
    const { deps, ledger, preparedImages } = makeDeps()
    const valid = png(10, 10)
    const invalid = Buffer.from('not an image at all', 'utf8')
    await expect(projectMcpToolResult(
      {
        content: [imageBlock(valid), imageBlock(invalid)],
        text: '(no output)',
      },
      deps,
      ctx({ toolUseId: 'partial' }),
    )).rejects.toThrow(/image 2 \(content index 1\).*unsupported image format/)
    // The first image's ledger room and prepared slot were released.
    expect(ledger.reserveImageBudget('main', valid.length, digestOf(valid)).ok).toBe(true)
    expect(preparedImages.consume('partial', { id: `sha256:${digestOf(valid)}` } as never)).toBeUndefined()
  })

  it('still projects images after the history media total is exceeded', async () => {
    const { deps, ledger } = makeDeps()
    // Fill the partition far past the former 28M base64-character ceiling.
    expect(ledger.reserveImageBudget('main', 30_000_000, 'f'.repeat(64)).ok).toBe(true)
    const bytes = png(20, 30)
    const outcome = await projectMcpToolResult(
      { content: [imageBlock(bytes)], text: '(no output)' },
      deps,
      ctx({ toolUseId: 'over-budget' }),
    )
    expect((outcome.content ?? []).some((block) => block.type === 'image')).toBe(true)
  })

  it('caps the number of images per result', async () => {
    const { deps } = makeDeps()
    const bytes = png(1, 1)
    const content = Array.from({ length: MCP_RESULT_MAX_IMAGES + 1 }, () => imageBlock(bytes))
    await expect(projectMcpToolResult({ content, text: '(no output)' }, deps, ctx()))
      .rejects.toThrow(/at most 8 images/)
  })

  it('caps the total decoded image bytes per result before ingesting', async () => {
    const { deps } = makeDeps()
    // Reuse one max-size (5 MiB exact) base64 string reference; five of them
    // exceed the 20 MiB decoded total before any image is decoded.
    const maxBlock = {
      type: 'image' as const,
      data: `${'A'.repeat(imageBase64Length(IMAGE_MAX_BYTES) - 1)}=`,
      mimeType: 'image/png',
    }
    await expect(projectMcpToolResult(
      { content: [maxBlock, maxBlock, maxBlock, maxBlock, maxBlock], text: '(no output)' },
      deps,
      ctx(),
    )).rejects.toThrow(/total decoded-image limit/)
  })

  it('accepts an exact 20 MiB decoded total and lets per-image validation run', async () => {
    const { deps } = makeDeps()
    const maxBlock = {
      type: 'image' as const,
      data: `${'A'.repeat(imageBase64Length(IMAGE_MAX_BYTES) - 1)}=`,
      mimeType: 'image/png',
    }
    await expect(projectMcpToolResult(
      { content: [maxBlock, maxBlock, maxBlock, maxBlock], text: '(no output)' },
      deps,
      ctx(),
    )).rejects.toThrow(/image 1 \(content index 0\): unsupported image format/)
  })

  it('caps mixed text and JSON fallback blocks alongside images', async () => {
    const { deps } = makeDeps()
    const bytes = png(6, 6)
    const audio = { type: 'audio' as const, data: 'A'.repeat(100_000), mimeType: 'audio/wav' }
    const outcome = await projectMcpToolResult(
      {
        content: [{ type: 'text', text: 'x'.repeat(100_000) }, imageBlock(bytes), audio],
        text: 'x'.repeat(100_000),
      },
      deps,
      ctx(),
    )
    const texts = (outcome.content ?? []).filter(
      (block): block is { type: 'text'; text: string } => block.type === 'text',
    )
    expect(texts.length).toBeGreaterThan(0)
    expect(texts.reduce((sum, block) => sum + block.text.length, 0)).toBeLessThan(60_000)
    expect(JSON.stringify(outcome.content)).toContain('truncated')
  })

  it('fails with an actionable error when no image store is wired', async () => {
    const bytes = png(2, 2)
    await expect(projectMcpToolResult(
      { content: [imageBlock(bytes)], text: '(no output)' },
      {},
      ctx(),
    )).rejects.toThrow(ToolInputError)
  })

  it('rejects malformed image blocks with non-image mimeType or empty data', async () => {
    const { deps } = makeDeps()
    await expect(projectMcpToolResult(
      { content: [{ type: 'image', data: 'AAAA', mimeType: 'text/plain' }], text: 'x' },
      deps,
      ctx(),
    )).rejects.toThrow(/non-image mimeType/)
    await expect(projectMcpToolResult(
      { content: [{ type: 'image', data: '', mimeType: 'image/png' }], text: 'x' },
      deps,
      ctx(),
    )).rejects.toThrow(/empty data/)
  })
})
