// Chat draft persistence and module-level permission predicates.
// Extracted from Chat.tsx so draft storage/body construction is independent of the panel.

import type { PastedImage, PermissionRequest } from '../types'
import type { ScheduledSendBody } from '../../shared/scheduled-send'
import type { PromptCommentMetadata } from '../../shared/prompt-comments'
import { composeOutgoing } from '../utils/outgoing-text'
import { buildOutgoingBody } from '../utils/message-body'
import { parseQuoteReferences, parseReferences, type PastedTextMap } from '../utils/pastedText'
import { DRAFT_KEY_PREFIX, DRAFT_BODIES_KEY_PREFIX } from '../constants/storageKeys'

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

/**
 * Read a session's draft: the composer text — which keeps its
 * `[Pasted text #N]` / `[Quote #N]` references, so the collapse and the quote
 * chips survive a reload or a panel switch — plus the bodies those references
 * resolve against.
 *
 * A reference whose body did not survive (over quota, storage cleared) is
 * dropped from the text rather than restored. Restoring it would leave a
 * reference that expands to nothing, and the literal placeholder is what would
 * reach the model.
 */
export function readDraft(sessionId: string): { text: string; texts: PastedTextMap } {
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

  const refs = parseReferences(text)
  for (let i = refs.length - 1; i >= 0; i--) {
    const ref = refs[i]!
    const entry = texts[ref.id]
    if (entry && (entry.kind ?? 'paste') === 'paste') continue
    text = text.slice(0, ref.index) + text.slice(ref.index + ref.match.length)
  }
  const quoteRefs = parseQuoteReferences(text)
  for (let i = quoteRefs.length - 1; i >= 0; i--) {
    const ref = quoteRefs[i]!
    if (texts[ref.id]?.kind === 'quote') continue
    text = text.slice(0, ref.index) + text.slice(ref.index + ref.match.length)
  }

  return { text, texts }
}

/** Persist (or clear) a session's draft text, in memory and in sessionStorage. */
export function writeDraft(sessionId: string, draft: string): void {
  if (draft) pendingDrafts.set(sessionId, draft)
  else pendingDrafts.delete(sessionId)
  try {
    if (draft) window.sessionStorage.setItem(DRAFT_KEY_PREFIX + sessionId, draft)
    else window.sessionStorage.removeItem(DRAFT_KEY_PREFIX + sessionId)
  } catch {
    /* quota or SecurityError ?drafts are best-effort */
  }
}

/** Persist the bodies a draft's references resolve against (pastes + quotes). */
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

/** Build the exact POST /messages body for the current composer state.
 *  Shares composeOutgoing with send() so scheduling ships the same
 *  text-preamble + expanded pastes an immediate send would.
 *  Returns null when there is nothing to send. */
export function buildScheduledBody(
  input: string,
  pastedImages: PastedImage[],
  expand: (text: string) => string,
  metadata?: PromptCommentMetadata,
): ScheduledSendBody | null {
  const { full } = composeOutgoing(input, expand)
  if (!full.trim() && pastedImages.length === 0) return null
  const body = buildOutgoingBody(full, pastedImages)
  return metadata === undefined ? body : { ...body, metadata }
}
