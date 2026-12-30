// server/providers/native/mcp/result.ts
//
// Project one MCP tool call result into the native tool outcome. Text-only
// results keep the existing `{ text }` shape; results carrying image blocks
// are ingested through the same image store and immediate-projection handoff
// as Read/AttachmentRead, preserving the MCP content order as text +
// store-backed image refs. Per-result image limits still apply; the history
// media total never refuses ingest.

import { imageBase64Length, IMAGE_MAX_BYTES } from '../image-documents.js'
import type { PdfBudgetReservation } from '../pdf-documents.js'
import type { ImageMeta } from '../ports.js'
import { HEAD_CHARS, TAIL_CHARS, TRUNCATION_MARK } from '../tools/process-output.js'
import {
  imageSummaryText,
  ingestImageBytes,
  safeMediaReadReason,
  type IngestImageOutcome,
  type NativeMediaReadDeps,
} from '../tools/media-read.js'
import { ToolInputError, type ToolContext, type ToolOutcome } from '../tools/types.js'
import type { ImageRefBlock, TextBlock } from '../vocabulary/types.js'
import type { NativeMcpCallResult } from './connections.js'

/** Maximum image blocks accepted from one MCP tool result. */
export const MCP_RESULT_MAX_IMAGES = 8
/** Maximum total decoded image bytes accepted from one MCP tool result. */
export const MCP_RESULT_IMAGE_MAX_TOTAL_BYTES = 20 * 1024 * 1024

/** Exact decoded byte length of one base64 payload without allocating it. */
function decodedBytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor((data.length * 3) / 4) - padding
}

/** Cap the total text volume across ordered blocks at the same head+tail budget
 *  the text-only path uses, preserving block positions (a boundary block keeps
 *  its kept head/tail separated by the truncation marker). */
function capTextSegments(segments: readonly string[]): string[] {
  const total = segments.reduce((sum, segment) => sum + segment.length, 0)
  if (total <= HEAD_CHARS + TAIL_CHARS) return [...segments]
  const out = segments.map(() => '')
  let head = HEAD_CHARS
  for (let i = 0; i < segments.length && head > 0; i++) {
    const segment = segments[i]
    const keep = Math.min(segment.length, head)
    out[i] = segment.slice(0, keep)
    head -= keep
  }
  let tail = TAIL_CHARS
  for (let i = segments.length - 1; i >= 0 && tail > 0; i--) {
    const segment = segments[i]
    if (out[i].length === segment.length) continue
    const start = Math.max(0, segment.length - tail)
    if (start < out[i].length) {
      const rest = segment.slice(out[i].length)
      if (rest !== '') out[i] += TRUNCATION_MARK + rest
      tail -= rest.length
    } else {
      const tailPart = segment.slice(start)
      out[i] = out[i] === ''
        ? (start > 0 ? TRUNCATION_MARK : '') + tailPart
        : `${out[i]}${TRUNCATION_MARK}${tailPart}`
      tail -= tailPart.length
    }
  }
  return out
}

export type McpResultMediaDeps = Pick<NativeMediaReadDeps, 'imagePort' | 'pdfBudgets' | 'preparedImages'>

/** Convert one MCP result to a native ToolOutcome. Callers handle `isError`
 *  before calling this (an error result keeps its text-only throw path). */
export async function projectMcpToolResult(
  result: NativeMcpCallResult,
  deps: McpResultMediaDeps,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  if (!result.content.some((block) => block.type === 'image')) return { text: result.text }
  const imageBlocks = result.content.flatMap((block, index) => block.type === 'image' ? [{ block, index }] : [])
  if (imageBlocks.length > MCP_RESULT_MAX_IMAGES) {
    throw new ToolInputError(
      `MCP tool result contains ${imageBlocks.length} image blocks; at most ${MCP_RESULT_MAX_IMAGES} images are supported per result`,
    )
  }
  const perImageBase64Limit = imageBase64Length(IMAGE_MAX_BYTES)
  let totalDecoded = 0
  for (const [ordinal, { block, index }] of imageBlocks.entries()) {
    const label = `MCP tool result image ${ordinal + 1} (content index ${index})`
    if (block.data.length === 0) throw new ToolInputError(`${label} has empty data`)
    if (block.data.length > perImageBase64Limit) {
      throw new ToolInputError(`${label} exceeds the per-image limit; resize or re-encode it before returning it`)
    }
    if (!/^image\//.test(block.mimeType)) {
      throw new ToolInputError(`${label} has non-image mimeType "${block.mimeType}"`)
    }
    totalDecoded += decodedBytes(block.data)
    if (totalDecoded > MCP_RESULT_IMAGE_MAX_TOTAL_BYTES) {
      throw new ToolInputError(
        `${label} pushes the result over the ${MCP_RESULT_IMAGE_MAX_TOTAL_BYTES / (1024 * 1024)} MiB total decoded-image limit`,
      )
    }
  }

  const rawTexts = result.content.map((block) => {
    if (block.type === 'text') return block.text
    return block.type === 'image' ? null : JSON.stringify(block)
  })
  const cappedTexts = capTextSegments(rawTexts.filter((text): text is string => text !== null))
  let textCursor = 0
  const content: Array<TextBlock | ImageRefBlock> = []
  const ingested: Array<{ meta: ImageMeta; bytes: number }> = []
  const externalBudgets: PdfBudgetReservation[] = []
  let imageOrdinal = 0
  try {
    for (const [index, block] of result.content.entries()) {
      if (block.type !== 'image') {
        const text = cappedTexts[textCursor++]!
        if (text !== '') content.push({ type: 'text', text })
        continue
      }
      imageOrdinal += 1
      const label = `MCP tool result image ${imageOrdinal} (content index ${index})`
      const bytes = Buffer.from(block.data, 'base64')
      if (bytes.length === 0) throw new ToolInputError(`${label} is empty or not valid base64`)
      let outcome: IngestImageOutcome
      try {
        outcome = await ingestImageBytes(deps, ctx, { bytes, name: `image ${imageOrdinal}` })
      } catch (err) {
        if (ctx.signal.aborted) throw err
        const reason = safeMediaReadReason(err)
        if (reason !== undefined) throw new ToolInputError(`${label}: ${reason}`)
        if (err instanceof ToolInputError) throw new ToolInputError(`${label}: ${err.message}`)
        throw err
      }
      if (outcome.kind === 'duplicate') {
        content.push({
          type: 'text',
          text: `Image ${imageOrdinal} is already included in the conversation above (${outcome.meta.width}x${outcome.meta.height} ${outcome.meta.mediaType}); refer to it there instead of returning it again.`,
        })
        continue
      }
      if (outcome.image.budget !== undefined) externalBudgets.push(outcome.image.budget)
      ingested.push({ meta: outcome.image.meta, bytes: outcome.image.bytes })
      content.push(outcome.image.ref)
    }
  } catch (err) {
    if (ctx.toolUseId !== undefined && deps.preparedImages !== undefined) {
      deps.preparedImages.release(ctx.toolUseId)
    }
    for (const budget of externalBudgets) deps.pdfBudgets?.release(budget)
    throw err
  }

  const hasText = content.some((block) => block.type === 'text')
  if (!hasText) {
    const metadata = ingested
      .map((image, index) => imageSummaryText(`image ${index + 1}`, image.meta, image.bytes))
      .join('\n\n')
    const text = result.text !== '(no output)' ? result.text : metadata
    content.unshift({ type: 'text', text })
    return { text, content }
  }
  return {
    text: result.text !== '(no output)'
      ? result.text
      : content.find((block): block is TextBlock => block.type === 'text')!.text,
    content,
  }
}
