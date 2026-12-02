// Split one user message's content blocks into what the UI renders:
// plain text, images, and file references. File references arrive either as
// app-level FileBlocks (live ring/broadcast) or as the handle text the SDK
// persisted (replay/restart); both become the same chip row.

import { isFileBlock, type FileAttachmentRef } from '../../shared/attachments'
import { parseFileHandle } from '../../shared/upload-handle'
import { stripHandles } from '../../shared/attachment-handle'
import { splitFileHandleText } from '../../shared/search/segments'
import { MENTION_PATTERN_G, parseFileMention } from '../../shared/file-mention'
import { findSessionMentions, splitMentionContext } from '../../shared/session-mention'
import { messageInertRegions } from './quote-text'
import type { Block } from '../types'

export type UserContentSegment =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly block: Block }
  | { readonly type: 'file'; readonly file: FileAttachmentRef }
  | { readonly type: 'mention'; readonly text: string; readonly path: string; readonly dir: boolean }
  /** A cross-session reference. `text` is the canonical token (for search
   *  counting), `label` is what the chip shows (`@label`). */
  | { readonly type: 'session'; readonly text: string; readonly id: string; readonly label: string }
  /** A line-leading blockquote run. `text` is the EXACT run (`> …` verbatim);
   *  the render layer decodes the displayed excerpt (`quoteTextOf` via
   *  QuotePreview). The run is opaque: a file-handle or mention string inside
   *  it stays literal text, never re-parsed into a file/mention segment. */
  | { readonly type: 'quote'; readonly text: string }

/** Strip a server-injected `[mention-context …]` prefix from the message's FIRST
 *  text block. Returns the reply's own blocks plus the raw prefix (null when the
 *  message carries none), so the bubble can render a provenance card instead of
 *  dumping another session's transcript into the user's prose. Every consumer of
 *  user text must do the same (spec §7.1). */
export function extractMentionContext(
  blocks: readonly Block[],
): { blocks: Block[]; context: string | null } {
  const firstText = blocks.findIndex((b) => b.type === 'text')
  if (firstText < 0) return { blocks: blocks as Block[], context: null }
  const text = (blocks[firstText] as { text?: string }).text ?? ''
  const split = splitMentionContext(text)
  if (split.context === null) return { blocks: blocks as Block[], context: null }
  const next = blocks.slice()
  next[firstText] = { ...(blocks[firstText] as object), text: split.body } as Block
  return { blocks: next, context: split.context }
}

/** Split one text run on @file/@folder mentions and cross-session references.
 *  `text` keeps the serialized span verbatim (quotes / trailing slash included);
 *  `path`/`dir` are the parsed facts the click-to-preview path resolves. The
 *  two grammars are disjoint (`@[` is a structured token, not a path), so hits
 *  merge into one document-order walk without nesting. */
function splitMentionText(text: string): UserContentSegment[] {
  type Hit = { index: number; length: number; segment: UserContentSegment }
  const hits: Hit[] = []
  for (const mention of findSessionMentions(text)) {
    hits.push({
      index: mention.index,
      length: mention.length,
      segment: {
        type: 'session',
        text: mention.text,
        id: mention.id,
        label: mention.label,
      },
    })
  }
  for (const match of text.matchAll(MENTION_PATTERN_G)) {
    const token = match[0]
    const parsed = parseFileMention(token)
    // Every MENTION_PATTERN_G match is parseable by construction (the two
    // share one grammar source); a null here means the grammar drifted.
    if (parsed === null) throw new Error(`unparseable mention token: ${JSON.stringify(token)}`)
    hits.push({
      index: match.index,
      length: token.length,
      segment: { type: 'mention', text: token, path: parsed.path, dir: parsed.dir },
    })
  }
  if (hits.length === 0) return [{ type: 'text', text }]
  hits.sort((a, b) => a.index - b.index)
  const out: UserContentSegment[] = []
  let consumed = 0
  for (const hit of hits) {
    // First start wins, exactly like `tokenize`: a hit swallowed by an earlier
    // token can never double-render.
    if (hit.index < consumed) continue
    if (hit.index > consumed) out.push({ type: 'text', text: text.slice(consumed, hit.index) })
    out.push(hit.segment)
    consumed = hit.index + hit.length
  }
  if (consumed < text.length) out.push({ type: 'text', text: text.slice(consumed) })
  return out
}

/** Split one text run on file handles, then mentions. Mentions split AFTER the
 * file-handle split, so a handle's own text is never re-scanned. Bash-mode
 * synthetic frames carry machine XML (<bash-input>…) that BashMessage parses by
 * tag; a `@run` inside the command or stdout is code/output, not a user
 * reference, so those tags stay intact. */
function splitHandlesAndMentions(text: string): UserContentSegment[] {
  const out: UserContentSegment[] = []
  for (const segment of splitFileHandleText(text)) {
    if (segment.type === 'text') {
      if (segment.text.includes('<bash-input>')) {
        if (segment.text !== '') out.push(segment)
        continue
      }
      out.push(...splitMentionText(segment.text))
    } else {
      out.push(segment)
    }
  }
  return out
}

/** Split one text block, recognizing inert material FIRST — a line-leading
 * blockquote run, or a fenced code block — so both are opaque to the file-handle
 * and mention parsers: a quoted file-handle or `@path` string, and one pasted
 * inside a snippet, stay literal text, never resurrected into a file/mention
 * segment. This is the same span list the send path masks, so the bubble never
 * chips a token the model was told to ignore.
 *
 * Non-inert pieces between spans go through the ordinary handle/mention split.
 * A quote becomes its own segment (the render layer decodes the excerpt); a
 * fence stays an opaque TEXT segment — there is no code-block renderer here, so
 * the only thing to get right is that nothing inside it is re-parsed.
 *
 * Bash-mode frames are exempt: a line-leading `>` inside a command or stdout is
 * shell syntax/output, not a user quote, and fragmenting it would break
 * BashMessage's tag slicing (the same rationale as the mention guard). */
function splitTextBlock(text: string): UserContentSegment[] {
  if (text.includes('<bash-input>')) return splitHandlesAndMentions(text)
  const regions = messageInertRegions(text)
  if (regions.length === 0) return splitHandlesAndMentions(text)
  const out: UserContentSegment[] = []
  let cursor = 0
  for (const region of regions) {
    if (region.start > cursor) out.push(...splitHandlesAndMentions(text.slice(cursor, region.start)))
    out.push({ type: region.kind === 'quote' ? 'quote' : 'text', text: text.slice(region.start, region.end) })
    cursor = region.end
  }
  if (cursor < text.length) out.push(...splitHandlesAndMentions(text.slice(cursor)))
  return out
}

/** Project user blocks into render order. Unlike splitUserBlocks, this keeps
 * every text/file/image/mention/quote occurrence in place, including handles
 * embedded in a larger persisted text block. */
export function splitUserContentSegments(blocks: readonly Block[]): UserContentSegment[] {
  const out: UserContentSegment[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push(...splitTextBlock(block.text))
      continue
    }
    if (block.type === 'image') {
      out.push({ type: 'image', block })
      continue
    }
    if (isFileBlock(block)) out.push({ type: 'file', file: block.attachment })
  }
  return out
}

export interface UserContentParts {
  /** Concatenated non-handle text, or null when nothing visible remains. */
  readonly text: string | null
  readonly images: Block[]
  readonly files: FileAttachmentRef[]
}

/** Split blocks without reordering either group. */
export function splitUserBlocks(blocks: readonly Block[]): UserContentParts {
  const text: string[] = []
  const images: Block[] = []
  const files: FileAttachmentRef[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const parsed = parseFileHandle(block.text)
      if (parsed !== null) files.push(parsed.attachment)
      else {
        const cleaned = stripHandles(block.text)
        if (cleaned !== '') text.push(cleaned)
      }
      continue
    }
    if (block.type === 'image') {
      images.push(block)
      continue
    }
    if (isFileBlock(block)) files.push(block.attachment)
  }
  return { text: text.join('') || null, images, files }
}