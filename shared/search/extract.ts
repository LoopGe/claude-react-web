// Canonical "markdown -> plain searchable text" extractor.
//
// MUST stay aligned with what react-markdown actually renders.  We
// guarantee that by running the same unified pipeline (remark-parse +
// remark-gfm + remark-rehype + rehype-strip-structural-whitespace) and
// walking the resulting hast tree through the SAME walker the rehype
// highlight plugin uses at render time.  An alignment test in
// __tests__/alignment.test.ts asserts the contract holds against a
// representative sample of markdown.
//
// `rehypeStripStructuralWhitespace` MUST match the render pipeline in
// Markdown.tsx — both sides strip structural-whitespace text nodes,
// otherwise the two trees would diverge and the search counter would
// desync from the visible highlights.
//
// KNOWN, DELIBERATE EXCEPTION — math. The render pipeline
// (src/utils/markdown-cache.ts) also runs remark-math + rehype-katex; this
// ingest processor does NOT, on purpose. Math is the first construct where
// the rendered text is not the source text: katex replaces `$5 and $10`
// with glyph spans, so flattening a katex tree would index mangled text
// like "5and10" and make the raw LaTeX unsearchable. Keeping the
// delimiters here means:
//   * queries against LaTeX source (`\int`, `frac`) match the index, but
//     the find bar cannot visually mark them (the render-path query
//     marker runs BEFORE rehype-katex, and katex then replaces the math
//     element's children wholesale, erasing any mark inside it);
//   * inside a math-bearing message, ingest offsets and render-tree text
//     drift by the delimiter count after the first formula.
// Both effects are confined to messages that actually contain `$…$` /
// `$$…$$` and are accepted as the cost of searchable LaTeX. If that ever
// changes, the alignment test is where the divergence gets pinned.

import { unified, type Processor } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkRehype from 'remark-rehype'

import { flattenHast, type HastNode } from './hast-walk.js'
import { lineDiff } from './line-diff.js'
import { rehypeStripStructuralWhitespace } from './rehype-strip-structural-whitespace.js'
import { htmlAsTextHandlers } from '../markdown-html-text.js'
import { stripHandles } from '../attachment-handle.js'
import { isFileBlock } from '../attachments.js'
import { splitFileHandleText, type MessageSearchSegment } from './segments.js'
import { toolResultTextRuns } from '../tool-result-text.js'
import { parseMonitorEventBatch, monitorEventSearchText, teamMessageOrigin } from '../user-frames.js'
import {
  formatTeamDeliveryBlockText,
  parseTeamDeliveryBatch,
  splitTeamNoticePrefix,
  teamDeliveryBody,
  type TeamDeliveryBatchBlock,
} from '../team.js'

interface SearchableMessage {
  type?: string
  subtype?: string
  error?: unknown
  message?: unknown
  parent_tool_use_id?: string | null
  origin?: unknown
}

interface SearchableBlock {
  type?: unknown
  text?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  is_error?: unknown
}

/** Lazy-built processor.  Parsing is synchronous; we keep one
 *  shared instance because the compiled pipeline is non-trivial to
 *  build and is fully reusable across calls. */
let _processor: Processor | null = null
function getProcessor(): Processor {
  if (_processor) return _processor
  _processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    // htmlAsTextHandlers: keep the index aligned with the renderer, which
    // shows raw HTML as literal text (see shared/markdown-html-text.ts for
    // the contract).
    .use(remarkRehype, { handlers: htmlAsTextHandlers })
    .use(rehypeStripStructuralWhitespace) as unknown as Processor
  return _processor
}

/** Build the canonical hast tree for a markdown source.  Used by
 *  both the extractor here and the alignment test (which compares
 *  the result against react-markdown's own output). */
export function parseMarkdownToHast(markdown: string): HastNode {
  const proc = getProcessor()
  const mdast = proc.parse(markdown)
  const hast = proc.runSync(mdast) as unknown as HastNode
  return hast
}

/** Extract the canonical plain-text view of a markdown string.  The
 *  result has all markdown syntax characters stripped and block
 *  boundaries collapsed to single newlines — i.e. what the user
 *  would see if they selected the rendered output and copied it. */
export function extractPlainText(markdown: string): string {
  if (!markdown) return ''
  try {
    return flattenHast(parseMarkdownToHast(markdown))
  } catch {
    // Pathological markdown that crashes the parser shouldn't break
    // ingest — fall back to the raw source.  An exact alignment with
    // the rehype highlighter is preferred but the user still gets a
    // searchable string.
    return markdown
  }
}

/** Split a string into lines the way the diff renderer does ("" → [], "\n" →
 *  ["", ""]). Mirrors DiffChunk's oldLines/newLines derivation so the lines we
 *  count here are exactly the lines rendered there. */
function toLines(s: string): string[] {
  return s === '' ? [] : s.split('\n')
}

/** The del+add lines (the actual modifications) of an Edit, in unified-diff
 *  reading order — the same order DiffChunk renders them. eq (common) lines
 *  are excluded so the count describes only what changed, not the surrounding
 *  fragment. Joined with "\n". */
function editDiffText(oldString: string, newString: string): string {
  const ops = lineDiff(toLines(oldString), toLines(newString))
  const out: string[] = []
  for (const op of ops) {
    if (op.type === 'del' || op.type === 'add') out.push(op.text)
  }
  return out.join('\n')
}

/** Extract the searchable text for a single `tool_use` block's INPUT — the
 *  diff/modification content, in the order the renderer draws it. Returns ''
 *  when the tool carries no searchable diff (Bash/Read/Grep/etc., or a
 *  delete-mode NotebookEdit).
 *
 *  This is the render-side counterpart to what `extractMessagePlainText` adds
 *  to `plainText` for `tool_use` blocks — the offset-walk in MessageList calls
 *  this per-block to rebase the active-match index, so the two MUST stay
 *  aligned: same text, same order. Edit/MultiEdit index only del+add lines
 *  (the modifications) because the rendered Edit diff's context lines come
 *  from async server hunks not available at ingest; NotebookEdit renders its
 *  new_source as a pure-additions diff, so its full content is indexed.
 *  Write renders the compact file card — no content on screen — so it
 *  indexes nothing (indexing it would count matches the renderer can never
 *  reach; the card's click opens the live file preview instead). */
export function extractToolUseDiffText(input: unknown, name: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const i = input as Record<string, unknown>
  if (name === 'Edit') {
    const o = typeof i.old_string === 'string' ? i.old_string : ''
    const n = typeof i.new_string === 'string' ? i.new_string : ''
    if (!o && !n) return ''
    return editDiffText(o, n)
  }
  if (name === 'MultiEdit') {
    const edits = i.edits
    if (!Array.isArray(edits)) return ''
    const parts: string[] = []
    for (const e of edits) {
      if (!e || typeof e !== 'object') continue
      const eo = e as Record<string, unknown>
      const o = typeof eo.old_string === 'string' ? eo.old_string : ''
      const n = typeof eo.new_string === 'string' ? eo.new_string : ''
      if (!o && !n) continue
      const t = editDiffText(o, n)
      if (t) parts.push(t)
    }
    return parts.join('\n\n')
  }
  if (name === 'Write') {
    // Neither render branch draws searchable content: the compact card
    // (usable path) shows no text, and the path-less fallback shows
    // formatJson — escaped JSON, not the raw string — so matching it
    // against indexed raw text could never light up either. Counted-but-
    // unreachable is the failure this exclusion prevents; the fallback's
    // visible-uncounted direction matches the non-object branch's
    // long-standing contract.
    return ''
  }
  if (name === 'NotebookEdit') {
    // delete-mode carries no new content to search.
    if (i.edit_mode === 'delete') return ''
    return typeof i.new_source === 'string' ? i.new_source : ''
  }
  return ''
}

/** Extract the searchable plain text for an entire SDK message.
 *
 *  `text`-type content blocks are extracted through the markdown
 *  pipeline.  `tool_result` blocks also contribute — their `content`
 *  field (string or nested text blocks) is extracted as plain text
 *  so tool output (e.g. bash stdout/stderr) is searchable.
 *  `tool_use` blocks contribute their diff/modification text (see
 *  `extractToolUseDiffText`) so code edits are searchable too.
 *
 *  Multiple contributing blocks in the same message are joined
 *  with a double newline so cross-block phrase matches don't fire
 *  (and so paragraph separation reads naturally to the user). */
/** Raw text of a team-delivery user frame when its content is a plain string
 *  or a text-block array (the shapes TeamService delivers). */
function rawTeamText(content: unknown, blocks: SearchableBlock[] | null): string | null {
  if (typeof content === 'string') return content
  if (blocks && blocks.length > 0 && blocks.every((b) => b.type === 'text' && typeof b.text === 'string')) {
    return blocks.map((b) => b.text as string).join('')
  }
  return null
}

/** Visible text of a single team-notice frame: `Team notice: ` prefix
 *  restored, completion boilerplate dropped when a summary follows
 *  (teamDeliveryBody). Takes only the text blocks — the transcript card is
 *  handed just the frame's text content (userContent), so a notice mixing
 *  text with other blocks still indexes the text it shows. */
function teamNoticeVisibleText(content: unknown, blocks: SearchableBlock[] | null): string | null {
  let raw: string | null = null
  if (typeof content === 'string') {
    raw = content
  } else if (blocks && blocks.length > 0) {
    const texts = blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
    if (texts.length > 0) raw = texts.join('')
  }
  if (raw == null) return null
  const split = splitTeamNoticePrefix(raw)
  return split.prefix + teamDeliveryBody('notice', split.body)
}

/** Parsed blocks of a coalesced Team delivery, or null for a single-item or
 *  non-team user frame. Envelope header and per-batch delimiters are framing,
 *  not rendered text, so they are dropped from search/plain views; each block
 *  contributes its visible legacy single-delivery text instead. */
function teamDeliveryBatchBlocks(
  msg: SearchableMessage,
  content: unknown,
  blocks: SearchableBlock[] | null,
): TeamDeliveryBatchBlock[] | null {
  if (msg.type !== 'user' || teamMessageOrigin(msg) == null) return null
  const raw = rawTeamText(content, blocks)
  if (raw == null) return null
  return parseTeamDeliveryBatch(raw)
}

function teamDeliveryBatchText(blocks: readonly TeamDeliveryBatchBlock[]): string {
  return blocks
    .map((block) => extractPlainText(formatTeamDeliveryBlockText(block)))
    .filter(Boolean)
    .join('\n\n')
}

export function extractMessagePlainText(msg: SearchableMessage): string | null {
  const message = msg.message
  const content = message && typeof message === 'object' ? (message as { content?: unknown }).content : undefined
  const blocks = Array.isArray(content) ? content as SearchableBlock[] : null
  const teamBatch = teamDeliveryBatchBlocks(msg, content, blocks)
  if (teamBatch) return teamDeliveryBatchText(teamBatch) || null
  // Single Team notice: the canonical plain text matches the visible card
  // body (completion boilerplate dropped when a summary follows), keeping it
  // consistent with the batch path above.
  if (msg.type === 'user' && teamMessageOrigin(msg)?.kind === 'team-notice') {
    const visible = teamNoticeVisibleText(content, blocks)
    if (visible != null) {
      const text = extractPlainText(stripHandles(visible))
      return text || null
    }
  }
  if (typeof content === 'string') {
    const text = extractPlainText(stripHandles(content))
    return text || null
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const b of content as SearchableBlock[]) {
      if (b.type === 'text' && typeof b.text === 'string') {
        // Attachment handles (file/image) are model-facing plumbing; the UI renders a chip.
        const text = extractPlainText(stripHandles(b.text))
        if (text) parts.push(text)
      } else if (b.type === 'tool_result') {
        // tool_result content can be a string or an array of nested blocks.
        const rc = (b as { content?: unknown }).content
        if (typeof rc === 'string') {
          const text = extractPlainText(rc)
          if (text) parts.push(text)
        } else if (Array.isArray(rc)) {
          for (const inner of rc as SearchableBlock[]) {
            if (inner.type === 'text' && typeof inner.text === 'string') {
              const text = extractPlainText(inner.text)
              if (text) parts.push(text)
            }
          }
        }
      } else if (b.type === 'tool_use') {
        const text = extractToolUseDiffText(b.input, b.name)
        if (text) parts.push(text)
      }
    }
    return parts.length ? parts.join('\n\n') : null
  }
  // System error frames carry their text in a different field — keep
  // searching them for parity with the previous extractor.
  if (msg.type === 'system' && typeof msg.error === 'string') {
    return msg.error || null
  }
  return null
}

/** Build the independent search document for a message. Canonical plainText
 * above deliberately stays unchanged for prompt editing and dedup; this view
 * adds only user-visible attachment names and keeps every renderer's matches
 * in its own segment.
 *
 *  `hiddenToolUseIds` are tool_use ids whose transcript card is hidden
 *  (`isTranscriptHiddenToolName` — Present): their NON-error tool_result
 *  content renders nowhere, so it must not match a search either. A failed
 *  result stays visible (fail-visible) and stays searchable. The caller owns
 *  collecting the ids (the index tracks them across messages; the catalog
 *  pre-scans the session's entries). */
export function extractMessageSearchSegments(
  msg: SearchableMessage,
  hiddenToolUseIds?: ReadonlySet<string>,
): MessageSearchSegment[] {
  const out: MessageSearchSegment[] = []
  // A monitor event batch renders as the compact MonitorEventView card
  // (title + verbatim event lines), NOT as markdown — index exactly the
  // card's visible strings so search ordinals land on real marks.
  const monitorBatch = msg.type === 'user' ? parseMonitorEventBatch(msg) : null
  if (monitorBatch) {
    const text = monitorEventSearchText(monitorBatch)
    if (text) out.push({ type: 'text', text })
    return out
  }
  const pushMarkdown = (markdown: string): void => {
    const text = extractPlainText(markdown)
    if (text) out.push({ type: 'text', text })
  }
  const message = msg.message
  const content = message && typeof message === 'object' ? (message as { content?: unknown }).content : undefined
  const blocks = Array.isArray(content) ? content as SearchableBlock[] : null
  // Coalesced Team delivery: index each visible block as its own segment with
  // the envelope framing stripped (the renderer shows the same per-block text).
  const teamBatch = teamDeliveryBatchBlocks(msg, content, blocks)
  if (teamBatch) {
    for (const block of teamBatch) {
      const text = extractPlainText(formatTeamDeliveryBlockText(block))
      if (text) out.push({ type: 'text', text })
    }
    return out
  }
  // Single Team delivery: a completion notice drops its `teammate "…" finished
  // a turn.` boilerplate from the rendered body (the card label already names
  // sender and kind), so index only the visible summary — the same text the
  // card renders — to keep match counts and ordinals aligned.
  if (msg.type === 'user' && teamMessageOrigin(msg)?.kind === 'team-notice') {
    const visible = teamNoticeVisibleText(content, blocks)
    if (visible != null) {
      const text = extractPlainText(visible)
      if (text) out.push({ type: 'text', text })
      return out
    }
  }

  const isRealUser = msg.type === 'user' && msg.parent_tool_use_id == null &&
    !(blocks?.some((block) => block.type === 'tool_result') ?? false)
  const pushUserText = (raw: string): void => {
    if (!isRealUser) {
      pushMarkdown(stripHandles(raw))
      return
    }
    for (const segment of splitFileHandleText(raw)) {
      if (segment.type === 'text') pushMarkdown(segment.text)
      else out.push({
        type: 'attachment',
        text: segment.file.name,
        attachment: { id: segment.file.id, name: segment.file.name, size: segment.file.size },
      })
    }
  }

  if (typeof content === 'string') {
    pushUserText(content)
  } else if (blocks) {
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string') {
        pushUserText(b.text)
      } else if (isRealUser && isFileBlock(b)) {
        const file = b.attachment
        out.push({
          type: 'attachment',
          text: file.name,
          attachment: { id: file.id, name: file.name, size: file.size },
        })
      } else if (b.type === 'tool_result') {
        // A successful result of a transcript-hidden tool (Present) is
        // rendered by no surface: skip it so search never points at a card
        // that is not there. A failed result keeps its error text searchable.
        if (typeof b.tool_use_id === 'string'
          && hiddenToolUseIds?.has(b.tool_use_id)
          && b.is_error !== true) continue
        // RAW rendered runs (shared/tool-result-text), one segment per run —
        // the same view ToolResultDetails renders, so markdown syntax in tool
        // output (`**`, `#`, `_`) stays searchable and ordinals agree end to
        // end. extractMessagePlainText keeps the markdown view for prompt
        // editing/dedup.
        const rc = (b as { content?: unknown }).content
        for (const run of toolResultTextRuns(rc)) {
          out.push({ type: 'text', text: run })
        }
      } else if (b.type === 'tool_use') {
        const text = extractToolUseDiffText(b.input, b.name)
        if (text) out.push({ type: 'text', text })
      }
    }
  } else if (msg.type === 'system' && typeof msg.error === 'string' && msg.error) {
    out.push({ type: 'text', text: msg.error })
  }
  return out
}
