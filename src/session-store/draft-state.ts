/** Pure lifecycle helpers for the in-place draft (the growing message card
 *  that renders the live turn). The reducer owns the live-scope fields; these
 *  functions compute the next values so the transitions are unit-testable
 *  without a store. See docs/superpowers/specs/2026-10-28-inplace-streaming-card-design.md §5.2/§5.6/§5.7. */

import type { LiveScope } from './types'
import { MAIN_LIVE_SCOPE } from './types'

/** One live scope's in-flight response draft: a stable row key plus the text
 *  accumulated so far. */
export type DraftState = { key: string; text: string }

/** The in-flight response's streaming thinking row: a stable row key
 *  (`thinking:<n>`, independent of the draft sequence), the accumulated
 *  thinking text for one live scope, and `done` — set when the thinking block's
 *  content_block_stop arrives (the row folds closed at that point, before
 *  the finalized frame takes over). See
 *  docs/superpowers/specs/2026-11-23-streaming-thinking-design.md §5.3. */
export type ThinkingDraftState = { key: string; text: string; done: boolean }

/** Interrupted half-cards frozen at turn end, in interrupt order. One ordered
 *  list (not per-kind arrays) so a thinking interrupt and a text interrupt
 *  keep their chronological row order above the next response. */
export type FrozenDraft =
  | {
    kind: 'text'
    key: string
    text: string
    /** The `result` frame that closed the interrupted turn. The row builder
     *  resolves it against the loaded transcript window and re-inserts the
     *  half-card at that turn instead of appending it to the live tail.
     *  Optional for legacy entries frozen before this anchor existed. */
    anchorUuid?: string
    /** Where the row belongs when `anchorUuid` cannot place it. Main-scope
     *  interrupted halves anchor to their `result` frame; a sidechain scope
     *  has no result frame, so its residual text is frozen with `'tail'`
     *  (appended after the scope's rows). Legacy entries omit it and are
     *  skipped unless anchored. */
    placement?: 'tail'
  }
  | {
    kind: 'thinking'
    key: string
    text: string
    done: boolean
    /** Legacy-only: thinking is no longer frozen (internal, never model-visible
     *  or persisted). Kept so old in-memory entries stay type-valid. */
    anchorUuid?: string
  }

function scopedDraftKey(scope: LiveScope, kind: 'draft' | 'thinking', seq: number): string {
  return scope === MAIN_LIVE_SCOPE ? `${kind}:${seq}` : `${scope}:${kind}:${seq}`
}

/** Append draft text for one live scope. Main-scope keys stay `draft:<seq>`;
 *  sidechain scopes use `<scope>:draft:<seq>` so keys never collide. */
export function appendDraftText(
  draft: DraftState | null,
  seq: number,
  text: string,
  scope: LiveScope = MAIN_LIVE_SCOPE,
): DraftState {
  if (draft) return { key: draft.key, text: draft.text + text }
  return { key: scopedDraftKey(scope, 'draft', seq), text }
}

/** Append thinking text for one live scope. Main-scope keys stay
 *  `thinking:<seq>`; sidechain scopes use `<scope>:thinking:<seq>`. */
export function appendDraftThinking(
  draft: ThinkingDraftState | null,
  seq: number,
  text: string,
  scope: LiveScope = MAIN_LIVE_SCOPE,
): ThinkingDraftState {
  if (draft) return { ...draft, text: draft.text + text }
  return { key: scopedDraftKey(scope, 'thinking', seq), text, done: false }
}

/** A finalized message takes over the draft row: the message uuid is aliased
 *  to the draft key (so the row keeps its key across the hand-off) and the
 *  live draft is cleared. Accepts any keyed draft (text or thinking). */
export function supersedeDraft(
  draft: { key: string },
  messageUuid: string,
): { cleared: null; aliasEntry: [string, string] } {
  return { cleared: null, aliasEntry: [messageUuid, draft.key] }
}
