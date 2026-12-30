// `@quote` candidates: the current transcript's own messages, offered as the
// payload family's cheapest source (spec §11 phase 2). Picking one reuses the
// existing select-to-quote destination — a pending quote card in the composer
// strip (quotes are not tokens in the draft text) — so there is no server
// resolver and the send/render pipeline is untouched.
//
// The candidate list is derived from the store's `TranscriptItem.plainText`
// (the canonical mangled-to-plain view search already agrees on), not from
// re-parsing SDK content blocks: one reader, one wording.

import { splitMentionContext } from '../../shared/session-mention'
import type { TranscriptItem } from '../session-store/types'

/** One quotable message. `text` is the full passage (what the chip stores);
 *  `excerpt` is the single-line menu row. */
export interface QuoteCandidate {
  /** Transcript item id (stable across reloads). */
  id: string
  role: 'user' | 'assistant'
  excerpt: string
  text: string
}

const DEFAULT_LIMIT = 8
const EXCERPT_CHARS = 96

/** Collapse whitespace to one line and cut at a word boundary when one is
 *  close to the cap. Excerpts are for scanning, not for reading. */
function excerptOf(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  if (flat.length <= maxChars) return flat
  const slice = flat.slice(0, maxChars)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace > maxChars / 2 ? slice.slice(0, lastSpace) : slice
  return `${cut.trimEnd()}…`
}

/**
 * Newest-first, bounded list of quotable messages.
 *
 * Skips anything with no visible prose (tool results, thinking-only frames),
 * frames the transcript hides by default, subagent traffic, and compact
 * summaries. A user turn that carries a `[mention-context …]` snapshot is
 * stripped to its own words first — quoting a message must not re-quote the
 * injected references (spec §7.1).
 */
export function buildQuoteCandidates(
  items: readonly TranscriptItem[],
  { limit = DEFAULT_LIMIT, excerptChars = EXCERPT_CHARS }: { limit?: number; excerptChars?: number } = {},
): QuoteCandidate[] {
  if (limit <= 0) return []
  const out: QuoteCandidate[] = []
  for (let i = items.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const item = items[i]!
    if (item.hiddenByDefault || item.isCompactSummary) continue
    const msg = item.msg
    if (msg.type !== 'user' && msg.type !== 'assistant') continue
    if (msg.parent_tool_use_id != null) continue
    const raw = item.plainText?.trim()
    if (!raw) continue
    const text = msg.type === 'user' ? splitMentionContext(raw).body.trim() : raw
    if (text === '') continue
    out.push({ id: item.id, role: msg.type, excerpt: excerptOf(text, excerptChars), text })
  }
  return out
}
