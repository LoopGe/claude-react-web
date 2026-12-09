// Server-authoritative session outline: one human prompt per entry, with a
// bounded prompt preview and a bounded preview of that span's answer.
//
// ── One fold, two callers ───────────────────────────────────────────
// The server folds the whole transcript seq store (`getSessionOutline`) and
// the client appends live durable rows to the snapshot it received
// (`OUTLINE_LIVE_ROW`). Both MUST call `applyOutlineRow` — the equivalence
// property test in `session-outline.test.ts` pins that
// `fold(all) === snapshot(cut) + apply(rows above cut)`.
//
// ── Mutation contract ──────────────────────────────────────────────
// `applyOutlineRow` mutates the passed state IN PLACE (and returns whether
// anything changed). The server's O(n) fold must never copy the growing
// entries array per row, or a long session becomes O(n²). Callers that must
// stay immutable (the client reducer) shallow-copy `entries` and the entry
// they are about to write before calling.
//
// ── Response ownership ─────────────────────────────────────────────
// A human row opens a span; `ownerSeq` is the LAST human row's seq, INCLUDING
// tombstoned (evicted) human rows. Only an entry whose seq equals `ownerSeq`
// may receive a response. Two consequences:
//   · a refused/evicted prompt leaves an owner-less span, so the answer text
//     that follows is dropped — it must never back-fill the previous
//     question's response;
//   · a reconnecting client needs `ownerSeq` in the snapshot, or the first
//     assistant row after reconnect would land on the wrong entry.
// A tombstone whose human-ness is unknown (legacy sidecar row with no
// `human` flag) does NOT advance the cursor: prefer no attribution over a
// wrong attribution. Live tombstones always know (the store retains the msg).

import { isHumanUserMessage, type UserFrameShape } from './user-frames'
import { stripHandles } from './attachment-handle'

export const OUTLINE_PREVIEW_LIMIT = 80
export const OUTLINE_RESPONSE_PREVIEW_LIMIT = 120

/** One transcript row as the fold consumes it — visible rows and tombstones. */
export interface OutlineRow {
  seq: number
  uuid?: string | null
  msg?: unknown
  evicted?: boolean
  /** Persisted human-ness of a tombstone (seq store / sidecar). Undefined on
   *  a tombstone means "unknown" (legacy row) → the cursor is not advanced. */
  human?: boolean
}

export interface SessionOutlineEntry {
  seq: number
  uuid: string | null
  preview: string
  truncated: boolean
  response: string
  responseTruncated: boolean
  /** Epoch ms of the human row that opened this span. Undefined for legacy
   *  rows without a parseable receive/ISO timestamp; consumers hide the
   *  relative time rather than guessing. */
  ts?: number
}

export interface SessionOutlineState {
  entries: SessionOutlineEntry[]
  ownerSeq: number | null
}

export interface SessionOutlineSnapshot extends SessionOutlineState {
  generation: number
  /** Newest seq covered by the fold; live rows apply only when seq > this. */
  asOfSeq: number
  /** Human rows in the whole transcript. */
  totalCount: number
  /** DEPRECATED, always 0: the snapshot is complete (no tail cap). Kept on the
   *  wire so an older client keeps a valid shape; the dropdown hint that reads
   *  it simply never renders. A future cursor-paged outline can revive it. */
  omittedCount: number
}

interface Preview {
  text: string
  truncated: boolean
}

/** Collapse runs of whitespace (including newlines) to single spaces. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Bounded preview of already-extracted text parts. Parts that are empty
 *  after handle stripping are dropped, and parts are joined WITHOUT a
 *  separator so a prompt split across text blocks reads as one sentence. */
export function buildPreview(parts: readonly string[], limit: number): Preview {
  const joined = collapseWhitespace(parts.map(stripHandles).filter((part) => part !== '').join(''))
  if (joined.length <= limit) return { text: joined, truncated: false }
  return { text: `${joined.slice(0, limit).trimEnd()}…`, truncated: true }
}

function contentOf(msg: unknown): unknown {
  return (msg as { message?: { content?: unknown } } | undefined)?.message?.content
}

/** User prompt text, identical to the client's `extractUserText` (the
 *  attachment-handle stripping is the only reason this is not
 *  `userMessageText`). */
export function userPromptText(msg: unknown): string {
  const content = contentOf(msg)
  if (typeof content === 'string') return stripHandles(content)
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => stripHandles(b.text as string))
    .filter((part) => part !== '')
    .join('')
}

export function userMessagePreview(msg: unknown, limit = OUTLINE_PREVIEW_LIMIT): Preview {
  return buildPreview([userPromptText(msg)], limit)
}

/** Text preview of a root assistant row; null when it carries no text
 *  (tool-only rows are common in this transcript, which lands one row per
 *  content block). */
export function assistantMessagePreview(msg: unknown, limit = OUTLINE_RESPONSE_PREVIEW_LIMIT): Preview | null {
  if ((msg as { type?: unknown } | undefined)?.type !== 'assistant') return null
  const content = contentOf(msg)
  if (!Array.isArray(content)) return null
  const parts = (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
  if (parts.length === 0) return null
  return buildPreview(parts, limit)
}

function uuidOf(msg: unknown): string | null {
  const uuid = (msg as { uuid?: unknown } | undefined)?.uuid
  return typeof uuid === 'string' ? uuid : null
}

function isRoot(msg: unknown): boolean {
  const parent = (msg as { parent_tool_use_id?: unknown } | undefined)?.parent_tool_use_id
  return parent == null
}

/** Epoch-ms time of an outline row: the server's local receive stamp when it
 *  exists, else the frame's ISO timestamp. Undefined when neither parses —
 *  the minimap hides the relative time instead of guessing. Mirrors
 *  `receivedAtOf` in the client's session-store normalizer. */
export function outlineTimestampOf(msg: unknown): number | undefined {
  if (typeof msg !== 'object' || msg === null) return undefined
  const o = msg as { receivedAt?: unknown; timestamp?: unknown }
  if (typeof o.receivedAt === 'number' && Number.isFinite(o.receivedAt)) return o.receivedAt
  if (typeof o.timestamp === 'string') {
    const t = Date.parse(o.timestamp)
    if (Number.isFinite(t)) return t
  }
  return undefined
}

export function applyOutlineRow(state: SessionOutlineState, row: OutlineRow): boolean {
  const msg = row.msg
  if (row.evicted === true) {
    const human = row.human ?? (msg === undefined || msg === null ? undefined : isHumanUserMessage(msg as UserFrameShape))
    if (human !== true) return false
    if (state.ownerSeq != null && row.seq <= state.ownerSeq) return false
    state.ownerSeq = row.seq
    return true
  }

  if (msg === undefined || msg === null) return false

  if (isHumanUserMessage(msg as UserFrameShape)) {
    // Replaying an already-applied row must be a no-op (and never reorder).
    if (state.ownerSeq != null && row.seq <= state.ownerSeq) return false
    const preview = userMessagePreview(msg)
    state.ownerSeq = row.seq
    state.entries.push({
      seq: row.seq,
      uuid: row.uuid ?? uuidOf(msg),
      preview: preview.text,
      truncated: preview.truncated,
      response: '',
      responseTruncated: false,
      ts: outlineTimestampOf(msg),
    })
    return true
  }

  if (!isRoot(msg)) return false
  const response = assistantMessagePreview(msg)
  if (response == null) return false
  const owner = state.ownerSeq
  if (owner == null) return false
  // The owner may have been tombstoned (no entry exists at that seq) — then
  // this text belongs to nobody, and back-filling an earlier entry is WRONG.
  const entry = state.entries[state.entries.length - 1]
  if (!entry || entry.seq !== owner) return false
  if (entry.response === response.text && entry.responseTruncated === response.truncated) return false
  entry.response = response.text
  entry.responseTruncated = response.truncated
  return true
}
