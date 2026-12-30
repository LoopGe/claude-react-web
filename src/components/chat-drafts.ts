// Chat draft persistence and module-level permission predicates.
// Extracted from Chat.tsx so draft storage/body construction is independent of the panel.

import type { PastedImage, PermissionRequest } from '../types'
import type { ScheduledSendBody } from '../../shared/scheduled-send'
import { PROMPT_COMMENTS_MAX } from '../../shared/prompt-comments'
import { composeOutgoing } from '../utils/outgoing-text'
import { buildOutgoingBody } from '../utils/message-body'
import { parseReferences, type PastedTextMap } from '../utils/pastedText'
import {
  buildPromptMetadata,
  composePromptModelText,
  migrateLegacyQuoteDraft,
  type PendingQuote,
} from '../utils/prompt-comments'
import { DRAFT_KEY_PREFIX, DRAFT_BODIES_KEY_PREFIX, DRAFT_QUOTES_KEY_PREFIX } from '../constants/storageKeys'

// Module-level predicates for the three minimize/reopen sets (questions,
// plan-permissions, non-plan permissions). Stable identity so useMinimizedSet
// can take them as deps without re-binding callbacks/memos on every render.
export const isQuestion = (p: PermissionRequest): boolean => p.kind === 'question'
export const isPlanPermission = (p: PermissionRequest): boolean =>
  p.kind === 'plan-review'
export const isNonPlanPermission = (p: PermissionRequest): boolean =>
  p.kind === 'permission'

/**
 * In-memory mirror of every draft, kept in step synchronously.
 *
 * sessionStorage writes are debounced, but a keyed `<Chat>` remount renders
 * the NEW component (running `readDraft`) before the old one's cleanup flushes
 * — so switching away from a panel and straight back would otherwise restore a
 * draft that is missing the last few keystrokes. This map is what makes the
 * read see the live text.
 */
export const pendingDrafts = new Map<string, string>()

export interface RestoredDraft {
  /** The composer prose: keeps its `[Pasted text #N]` references (quotes are
   *  cards now, not tokens in the text). */
  text: string
  /** Side-map bodies for the paste references in `text`. */
  texts: PastedTextMap
  /** Pending quote cards (composer quote strip). */
  quotes: PendingQuote[]
  /** True when a legacy `[Quote #N]` draft was migrated to quote cards; the
   *  caller persists the cleaned shape once so the migration is not re-run. */
  migratedQuoteDraft: boolean
}

type StoredQuote = { text: string; comment?: string }

function parseStoredQuotes(raw: unknown): StoredQuote[] {
  if (!Array.isArray(raw)) return []
  const out: StoredQuote[] = []
  for (const item of raw) {
    if (out.length >= PROMPT_COMMENTS_MAX) break
    if (typeof item !== 'object' || item === null) continue
    const r = item as { text?: unknown; comment?: unknown }
    const text = typeof r.text === 'string' ? r.text.trim() : ''
    if (text === '') continue
    const comment = typeof r.comment === 'string' ? r.comment.trim() : ''
    out.push({ text, ...(comment !== '' ? { comment } : {}) })
  }
  return out
}

function withKeys(quotes: readonly StoredQuote[], startKey = 1): PendingQuote[] {
  return quotes.map((q, index) => ({
    key: startKey + index,
    text: q.text,
    ...(q.comment !== undefined ? { comment: q.comment } : {}),
  }))
}

/**
 * Read a session's draft: the composer text + the paste bodies its references
 * resolve against + the pending quote cards.
 *
 * A paste reference whose body did not survive (over quota, storage cleared)
 * is dropped from the text rather than restored. Restoring it would leave a
 * reference that expands to nothing, and the literal placeholder is what would
 * reach the model.
 *
 * Legacy drafts (pre-quote-cards) may still carry `[Quote #N]` labels in the
 * text and `kind:'quote'` side-map entries: those migrate once into pending
 * quote cards (`migratedQuoteDraft` flags it for the caller's persist pass).
 */
export function readDraft(sessionId: string): RestoredDraft {
  let text = pendingDrafts.get(sessionId)
  if (text === undefined) {
    try {
      text = window.sessionStorage.getItem(DRAFT_KEY_PREFIX + sessionId) ?? ''
    } catch {
      text = ''
    }
  }

  let texts: PastedTextMap = {}
  try {
    const raw = window.sessionStorage.getItem(DRAFT_BODIES_KEY_PREFIX + sessionId)
    if (raw) texts = JSON.parse(raw) as PastedTextMap
  } catch {
    texts = {}
  }

  let rawQuotes: unknown = null
  try {
    const raw = window.sessionStorage.getItem(DRAFT_QUOTES_KEY_PREFIX + sessionId)
    if (raw) rawQuotes = JSON.parse(raw)
  } catch {
    rawQuotes = null
  }
  const storedQuotes = parseStoredQuotes(rawQuotes)
  let quotes = withKeys(storedQuotes)
  // Legacy labels may coexist with stored cards (e.g. a partial writeback or
  // an upgrade mid-draft): migrate them too, sharing the per-message cap.
  const migrated = migrateLegacyQuoteDraft(
    text,
    texts,
    Math.max(0, PROMPT_COMMENTS_MAX - quotes.length),
  )
  quotes = [...quotes, ...withKeys(migrated.quotes, quotes.length + 1)]
  text = migrated.text
  texts = migrated.texts
  const migratedQuoteDraft = migrated.changed

  const refs = parseReferences(text)
  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i]!
    const entry = texts[ref.id]
    if (entry && (entry.kind ?? 'paste') === 'paste') continue
    text = text.slice(0, ref.index) + text.slice(ref.index + ref.match.length)
  }

  return { text, texts, quotes, migratedQuoteDraft }
}

/** Persist (or clear) a session's draft text, in memory and in sessionStorage. */
export function writeDraft(sessionId: string, draft: string): void {
  if (draft) pendingDrafts.set(sessionId, draft)
  else pendingDrafts.delete(sessionId)
  try {
    if (draft) window.sessionStorage.setItem(DRAFT_KEY_PREFIX + sessionId, draft)
    else window.sessionStorage.removeItem(DRAFT_KEY_PREFIX + sessionId)
  } catch {
    /* quota or SecurityError — drafts are best-effort */
  }
}

/** Persist the bodies a draft's paste references resolve against. */
export function writeDraftBodies(sessionId: string, texts: PastedTextMap): void {
  try {
    if (Object.keys(texts).length === 0) {
      window.sessionStorage.removeItem(DRAFT_BODIES_KEY_PREFIX + sessionId)
    } else {
      window.sessionStorage.setItem(DRAFT_BODIES_KEY_PREFIX + sessionId, JSON.stringify(texts))
    }
  } catch {
    /* quota — readDraft drops references it cannot resolve */
  }
}

/** Persist (or clear) a session's pending quote cards. */
export function writeDraftQuotes(sessionId: string, quotes: readonly PendingQuote[]): void {
  try {
    if (quotes.length === 0) {
      window.sessionStorage.removeItem(DRAFT_QUOTES_KEY_PREFIX + sessionId)
    } else {
      const stored: StoredQuote[] = quotes.map((q) => ({
        text: q.text,
        ...(q.comment !== undefined ? { comment: q.comment } : {}),
      }))
      window.sessionStorage.setItem(DRAFT_QUOTES_KEY_PREFIX + sessionId, JSON.stringify(stored))
    }
  } catch {
    /* quota — drafts are best-effort */
  }
}

/** Build the exact POST /messages body for the current composer state.
 *  Shares composeOutgoing with send() so scheduling ships the same expanded
 *  prose; quote cards are prepended as `> …` blocks (`composePromptModelText`)
 *  and carried as metadata, exactly like an immediate send.
 *  Returns null when there is nothing to send. */
export function buildScheduledBody(
  input: string,
  pastedImages: PastedImage[],
  expand: (text: string) => string,
  quotes: readonly PendingQuote[] = [],
): ScheduledSendBody | null {
  const { text: bodyExpanded } = composeOutgoing(input, expand)
  const full = composePromptModelText(bodyExpanded, quotes)
  if (!full.trim() && pastedImages.length === 0) return null
  const metadata = buildPromptMetadata(bodyExpanded, quotes)
  const body = buildOutgoingBody(full, pastedImages)
  return metadata === undefined ? body : { ...body, metadata }
}
