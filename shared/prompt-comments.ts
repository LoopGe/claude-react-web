// Structured prompt comments: the unified annotation model for a user message.
//
// A user message may carry `metadata.comments` — a bounded list of Quote / File
// / Note records (the same family opencode's `PromptComment` uses). The message
// text still carries the rendered quote block + comment paragraph, because that
// text IS the model input; these records are what the transcript renders as
// one-piece comment cards and what the server persists for replay and
// post-send editing.
//
// Neutral module (no host/node imports): imported by the server validators,
// the session-meta coercion, and the browser bundle alike.

/** Where a quote came from when it is NOT the current transcript (rendered
 *  markdown file, terminal, plugin attachment). `subject` is the unlocalized
 *  phrase model-facing text can use. */
export interface QuoteCommentSource {
  label?: string
  icon?: string
  subject?: string
}

/** One quoted passage plus its optional comment. `text` is the plain quoted
 *  text (no `> ` markers); the blockquote run is re-derived with
 *  `formatQuoteText` when needed. */
export interface QuoteComment {
  type: 'quote'
  text: string
  comment?: string
  source?: QuoteCommentSource
}

/** Line range of a file comment (1-based, inclusive). `side` only matters for
 *  a diff view. */
export interface FileCommentSelection {
  startLine: number
  endLine: number
  side?: 'additions' | 'deletions'
}

/** A comment on a whole file or a line range. */
export interface FileComment {
  type: 'file'
  path: string
  selection?: FileCommentSelection
  comment: string
  preview?: string
}

/** A comment attached to a non-transcript surface (browser selection, plugin
 *  note). */
export interface NoteComment {
  type: 'note'
  origin: string
  label: string
  subject: string
  comment: string
  title?: string
  subtitle?: string
  href?: string
}

export type PromptComment = QuoteComment | FileComment | NoteComment

/** The machine-readable metadata a user message carries. `body` is the
 *  human-facing prose with the quote placeholders removed (the display body);
 *  `comments` are the structured records rendered after it. */
export interface PromptCommentMetadata {
  body?: string
  comments: PromptComment[]
}

/** Bounds for persisted prompt-comment metadata (untrusted input). */
export const PROMPT_COMMENTS_MAX = 20
export const PROMPT_COMMENT_QUOTE_TEXT_MAX = 20_000
export const PROMPT_COMMENT_MAX = 4_000
export const PROMPT_COMMENT_BODY_MAX = 50_000
/** Maximum message-metadata entries kept per session (oldest dropped). */
export const MESSAGE_METADATA_PER_SESSION_MAX = 200

const PATH_MAX = 1_000
const PREVIEW_MAX = 500
const SHORT_FIELD_MAX = 200
const UUID_MAX = 200

type Rec = Record<string, unknown>

function asRecord(raw: unknown): Rec | null {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Rec) : null
}

function trimmedString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  if (t === '') return undefined
  return t.length > max ? t.slice(0, max) : t
}

function optionalComment(v: unknown): string | undefined {
  return trimmedString(v, PROMPT_COMMENT_MAX)
}

function normalizeSource(raw: unknown): QuoteCommentSource | undefined {
  const r = asRecord(raw)
  if (r === null) return undefined
  const label = trimmedString(r.label, SHORT_FIELD_MAX)
  const icon = trimmedString(r.icon, SHORT_FIELD_MAX)
  const subject = trimmedString(r.subject, SHORT_FIELD_MAX)
  if (label === undefined && icon === undefined && subject === undefined) return undefined
  return {
    ...(label !== undefined ? { label } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(subject !== undefined ? { subject } : {}),
  }
}

function normalizeSelection(raw: unknown): FileCommentSelection | undefined {
  const r = asRecord(raw)
  if (r === null) return undefined
  const startLine = r.startLine
  const endLine = r.endLine
  if (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1) return undefined
  if (typeof endLine !== 'number' || !Number.isInteger(endLine) || endLine < startLine) return undefined
  const side = r.side === 'additions' || r.side === 'deletions' ? r.side : undefined
  return {
    startLine,
    endLine,
    ...(side !== undefined ? { side } : {}),
  }
}

/** Narrow one untrusted entry into a bounded comment, or undefined. */
export function normalizePromptComment(raw: unknown): PromptComment | undefined {
  const r = asRecord(raw)
  if (r === null) return undefined
  const type = r.type
  if (type === 'quote' || type === undefined) {
    // Quote is the default shape when `type` is absent (opencode parity).
    const text = trimmedString(r.text, PROMPT_COMMENT_QUOTE_TEXT_MAX)
    if (text === undefined) return undefined
    const comment = optionalComment(r.comment)
    const source = normalizeSource(r.source)
    return {
      type: 'quote',
      text,
      ...(comment !== undefined ? { comment } : {}),
      ...(source !== undefined ? { source } : {}),
    }
  }
  if (type === 'file') {
    const path = trimmedString(r.path, PATH_MAX)
    const comment = optionalComment(r.comment)
    if (path === undefined || comment === undefined) return undefined
    const selection = normalizeSelection(r.selection)
    const preview = trimmedString(r.preview, PREVIEW_MAX)
    return {
      type: 'file',
      path,
      ...(selection !== undefined ? { selection } : {}),
      comment,
      ...(preview !== undefined ? { preview } : {}),
    }
  }
  if (type === 'note') {
    const origin = trimmedString(r.origin, SHORT_FIELD_MAX)
    const label = trimmedString(r.label, SHORT_FIELD_MAX)
    const subject = trimmedString(r.subject, SHORT_FIELD_MAX)
    const comment = optionalComment(r.comment)
    if (origin === undefined || label === undefined || subject === undefined || comment === undefined) {
      return undefined
    }
    const title = trimmedString(r.title, SHORT_FIELD_MAX)
    const subtitle = trimmedString(r.subtitle, SHORT_FIELD_MAX)
    const href = trimmedString(r.href, PATH_MAX)
    return {
      type: 'note',
      origin,
      label,
      subject,
      comment,
      ...(title !== undefined ? { title } : {}),
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(href !== undefined ? { href } : {}),
    }
  }
  return undefined
}

/** Narrow untrusted JSON into a bounded comment list. Invalid entries are
 *  dropped; the count is capped at PROMPT_COMMENTS_MAX (keeping the first N). */
export function normalizePromptComments(raw: unknown): PromptComment[] {
  if (!Array.isArray(raw)) return []
  const out: PromptComment[] = []
  for (const item of raw) {
    if (out.length >= PROMPT_COMMENTS_MAX) break
    const comment = normalizePromptComment(item)
    if (comment !== undefined) out.push(comment)
  }
  return out
}

/** True when the metadata carries anything worth persisting. */
function isEmptyMetadata(m: PromptCommentMetadata): boolean {
  return m.comments.length === 0 && m.body === undefined
}

/** Narrow untrusted JSON into prompt-comment metadata, or undefined when
 *  nothing usable remains (no comments and no body). The ONE validator for the
 *  wire, the comments route, and the session-meta coercion. */
export function normalizePromptCommentMetadata(raw: unknown): PromptCommentMetadata | undefined {
  const r = asRecord(raw)
  if (r === null) return undefined
  const comments = normalizePromptComments(r.comments)
  let body: string | undefined
  if (typeof r.body === 'string') {
    // An explicit body stays present even when empty: a quote-only message has
    // an empty display body, and after its last card is deleted the body-only
    // entry must survive so the bubble does not fall back to parsing the raw
    // expanded text (which still carries the quote + comment for the model).
    const trimmed = r.body.trim()
    body = trimmed.length > PROMPT_COMMENT_BODY_MAX
      ? trimmed.slice(0, PROMPT_COMMENT_BODY_MAX)
      : trimmed
  }
  const metadata: PromptCommentMetadata = {
    ...(body !== undefined ? { body } : {}),
    comments,
  }
  return isEmptyMetadata(metadata) ? undefined : metadata
}

/** Narrow untrusted JSON into the persisted per-session map keyed by user
 *  message uuid. Keeps the newest entries up to
 *  MESSAGE_METADATA_PER_SESSION_MAX; undefined when nothing usable remains. */
export function coerceMessageMetadataMap(
  raw: unknown,
): Record<string, PromptCommentMetadata> | undefined {
  const r = asRecord(raw)
  if (r === null) return undefined
  const entries: Array<[string, PromptCommentMetadata]> = []
  for (const [key, value] of Object.entries(r)) {
    if (key === '' || key.length > UUID_MAX) continue
    const metadata = normalizePromptCommentMetadata(value)
    if (metadata !== undefined) entries.push([key, metadata])
  }
  if (entries.length === 0) return undefined
  const kept = entries.slice(-MESSAGE_METADATA_PER_SESSION_MAX)
  const out: Record<string, PromptCommentMetadata> = {}
  for (const [key, value] of kept) out[key] = value
  return out
}
