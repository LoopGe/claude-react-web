// Server-side resolver for cross-session references (`@[Label](claude-session:…)`).
//
// The token is parsed out of the user's text at send time (the composer string is
// the single source of truth — see shared/session-mention.ts). What we inject is
// a BOUNDED, clearly-delimited SNAPSHOT of the referenced sessions' transcript,
// prepended to the user's own text in the SAME text block (one SDK turn, one
// opLock — two messages would be two turns).
//
// Design constraints that shape this file:
// - Untrusted: the snapshot is other-conversation content. It is wrapped in a
//   marker pair, declared untrusted, and `<` is escaped to `\u003c` so a payload
//   cannot open/close the marker or forge tags.
// - Bounded: per-ref and total byte budgets, oldest messages dropped first, so a
//   huge session cannot blow the prompt.
// - Fail-open: a missing/erroring source session becomes an `unavailable` note,
//   never a failed send. The user's text always goes out.
// - No nested stacks: a snapshot's own `[mention-context …]` block is stripped,
//   so depth stays 1 and a reference chain cannot amplify.

import { splitMentionContext } from '../shared/session-mention.js'
import {
  MENTION_CONTEXT_MAX_BYTES,
  escapeUntrusted,
  renderMentionContext,
  type ContextGroup,
  type ContextTotals,
} from './mention-context.js'

/** Per-reference snapshot budget. Product decision (spec §6), not a protocol. */
export const SESSION_REF_MAX_BYTES = 64 * 1024
/** Total snapshot budget across all references in one message: the shared
 *  envelope ceiling, so this family can never compose past it alone. */
export const SESSION_REF_TOTAL_MAX_BYTES = MENTION_CONTEXT_MAX_BYTES
/** How many transcript messages we read per reference (newest page). */
const WINDOW_LIMIT = 60

/** The narrow slice of SessionManager this module needs (fake-able in tests). */
export interface SessionTranscriptSource {
  getTranscriptWindow(
    id: string,
    before?: number,
    limit?: number,
  ): Promise<{
    messages: Array<{ seq: number; uuid: string | null; msg: unknown }>
    totalCount: number
    degraded: boolean
    rebuildBlocked?: 'client-upgrade-required'
  }>
}

interface Excerpt {
  role: 'user' | 'assistant'
  text: string
}

const encoder = new TextEncoder()

function bytesOf(text: string): number {
  return encoder.encode(text).length
}

/** A raw transcript row is the CLI's JSONL entry (or a stream-json frame). We
 *  take only human/assistant prose: tool traffic, thinking, images, meta rows and
 *  sidechains would waste the budget without helping the reader. */
function excerptOf(raw: unknown): Excerpt | null {
  if (raw === null || typeof raw !== 'object') return null
  const row = raw as {
    type?: unknown
    isMeta?: unknown
    isSidechain?: unknown
    isCompactSummary?: unknown
    parent_tool_use_id?: unknown
    message?: { role?: unknown; content?: unknown }
  }
  if (row.isMeta === true || row.isSidechain === true || row.isCompactSummary === true) return null
  if (row.parent_tool_use_id != null) return null
  const role = row.message?.role ?? row.type
  if (role !== 'user' && role !== 'assistant') return null
  const content = row.message?.content
  let text: string
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      const b = block as { type?: unknown; text?: unknown }
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    }
    text = parts.join('\n')
  } else {
    return null
  }
  if (text.trim() === '') return null
  // A snapshot is depth-1: strip a nested reference block, keep the human text.
  return { role, text: splitMentionContext(text).body }
}

interface RefSnapshot {
  label: string
  id: string
  /** Newest-last transcript, already trimmed to the per-ref budget. */
  lines: string[]
  kept: number
  dropped: number
  bytes: number
  unavailable: string | null
  note: string | null
}

async function snapshotOne(
  source: SessionTranscriptSource,
  ref: { id: string; label: string },
  signal?: AbortSignal,
): Promise<RefSnapshot> {
  const base: RefSnapshot = {
    label: ref.label, id: ref.id, lines: [], kept: 0, dropped: 0, bytes: 0,
    unavailable: null, note: null,
  }
  if (signal?.aborted) return { ...base, unavailable: 'request aborted' }
  let window
  try {
    window = await source.getTranscriptWindow(ref.id, undefined, WINDOW_LIMIT)
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    return { ...base, unavailable: typeof code === 'string' ? code : 'transcript unavailable' }
  }
  if (window.degraded) base.note = 'session index is degraded — excerpt may be partial'
  else if (window.rebuildBlocked) base.note = `session transcript is read-only (${window.rebuildBlocked})`

  const excerpts: Excerpt[] = []
  for (const message of window.messages) {
    const excerpt = excerptOf(message.msg)
    if (excerpt !== null) excerpts.push(excerpt)
  }
  if (excerpts.length === 0) {
    return { ...base, unavailable: 'no readable text in the transcript' }
  }

  // Keep the NEWEST messages that fit: the tail is what a reference is usually
  // about. Drop whole messages (never mid-sentence) from the oldest end.
  const kept: string[] = []
  let bytes = 0
  for (let i = excerpts.length - 1; i >= 0; i--) {
    const excerpt = excerpts[i]!
    const line = `${excerpt.role === 'user' ? 'User' : 'Assistant'}: ${escapeUntrusted(excerpt.text)}`
    const cost = bytesOf(line) + 1
    if (bytes + cost > SESSION_REF_MAX_BYTES) break
    kept.unshift(line)
    bytes += cost
  }
  return { ...base, lines: kept, kept: kept.length, dropped: excerpts.length - kept.length, bytes }
}

/** The session resolver's contribution to the shared envelope. `null` for an
 *  empty ref list; never throws (a resolver error must not fail the send). */
export interface SessionContextGroup {
  group: ContextGroup
  totals: ContextTotals
}

/**
 * Resolve session references into one envelope group. Used directly by the
 * send route (which merges groups per payload kind); `composeSessionContext`
 * is the single-kind convenience wrapper.
 */
export async function buildSessionContextGroup(
  source: SessionTranscriptSource,
  targetId: string,
  refs: Array<{ id: string; label: string }>,
  options: { signal?: AbortSignal; totalBudgetBytes?: number } = {},
): Promise<SessionContextGroup | null> {
  if (refs.length === 0) return null
  if (options.signal?.aborted) return null
  void targetId // self-refs are already excluded by collectSessionReferences
  // The caller may hand over what is left of the ONE envelope ceiling after
  // actions and earlier families spent theirs; never exceed the family cap.
  const budget = Math.max(
    0,
    Math.min(SESSION_REF_TOTAL_MAX_BYTES, options.totalBudgetBytes ?? SESSION_REF_TOTAL_MAX_BYTES),
  )

  const snapshots: RefSnapshot[] = []
  let total = 0
  for (const ref of refs) {
    if (options.signal?.aborted) break
    const snap = await snapshotOne(source, ref, options.signal)
    // Total budget: a later ref may push us over; trim from ITS oldest kept
    // lines. Earlier refs stay whole (they were cited first).
    if (total + snap.bytes > budget) {
      const room = Math.max(0, budget - total)
      const trimmed: string[] = []
      let used = 0
      for (let i = snap.lines.length - 1; i >= 0; i--) {
        const line = snap.lines[i]!
        if (used + bytesOf(line) + 1 > room) break
        trimmed.unshift(line)
        used += bytesOf(line) + 1
      }
      snap.dropped += snap.lines.length - trimmed.length
      snap.lines = trimmed
      snap.bytes = used
    }
    total += snap.bytes
    snapshots.push(snap)
  }

  if (snapshots.length === 0) return null
  return {
    group: {
      heading: 'Referenced sessions',
      refs: snapshots.map((snap) => ({
        label: snap.label,
        detail: `session ${snap.id}`,
        lines: snap.lines,
        note: snap.note,
        unavailable: snap.unavailable,
      })),
    },
    totals: {
      refCount: refs.length,
      bytes: total,
      trimmed: snapshots.some((snap) => snap.dropped > 0),
    },
  }
}

/** Build the `<prefix>` for a message that cites only other sessions. Returns
 *  `null` when there is nothing to inject (empty ref list). */
export async function composeSessionContext(
  source: SessionTranscriptSource,
  targetId: string,
  refs: Array<{ id: string; label: string }>,
  options: { signal?: AbortSignal } = {},
): Promise<string | null> {
  const built = await buildSessionContextGroup(source, targetId, refs, options)
  if (built === null) return null
  return renderMentionContext([built.group], built.totals)
}

/** Prefix a body with the composed context, separated by exactly one blank line
 *  (the same shape `splitMentionContext` strips). An action-only message can
 *  leave the body empty (the token WAS the message); send the block alone
 *  rather than a trailing blank line. */
export function withMentionContext(context: string | null, body: string): string {
  if (context === null || context === '') return body
  if (body === '') return context
  return `${context}\n\n${body}`
}
