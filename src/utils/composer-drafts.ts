// One-shot composer draft seeds for brand-new sessions.
//
// App creates a session and wants its composer pre-filled before the Chat for
// that session mounts (the `/automation <placeholder>` entry). The persisted
// text rides the normal draft key (`DRAFT_KEY_PREFIX + sessionId`), which
// Chat's readDraft hydrates on mount; the optional selection lives only in
// memory and is consumed once by that mount so a later remount does not
// re-select stale text.

import { DRAFT_KEY_PREFIX } from '../constants/storageKeys'

export interface ComposerDraftSelection {
  start: number
  end: number
}

export interface ComposerDraftSeed {
  text: string
  /** Slot to select after the composer mounts and focuses (e.g. the example
   *  request after `/automation `, so typing replaces it immediately). */
  selection?: ComposerDraftSelection
}

const seeds = new Map<string, ComposerDraftSeed>()

/** Persist the draft text for a new session and remember the one-shot
 *  selection. Best-effort on storage failure (drafts are disposable). */
export function seedComposerDraft(sessionId: string, seed: ComposerDraftSeed): void {
  seeds.set(sessionId, seed)
  try {
    window.sessionStorage.setItem(DRAFT_KEY_PREFIX + sessionId, seed.text)
  } catch {
    /* drafts are best-effort */
  }
}

/** Read the seed on Chat mount without consuming it (StrictMode runs the
 *  initializer twice in development). */
export function peekComposerDraftSeed(sessionId: string): ComposerDraftSeed | undefined {
  return seeds.get(sessionId)
}

/** Forget the seed after the session's Chat has mounted. */
export function clearComposerDraftSeed(sessionId: string): void {
  seeds.delete(sessionId)
}
