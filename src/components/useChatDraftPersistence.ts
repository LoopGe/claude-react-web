// Composer draft persistence for one Chat mount: restores the stored text,
// paste bodies and quote cards once, writes edits through a debounced
// sessionStorage setter, and flushes on pagehide / visibility loss / unmount.

import { useCallback, useEffect, useRef, useState } from 'react'
import { DRAFT_WRITE_DEBOUNCE_MS } from '../constants/storageKeys'
import {
  pendingDrafts,
  readDraft,
  writeDraft,
  writeDraftBodies,
  writeDraftQuotes,
} from './chat-drafts'

export function useChatDraftPersistence(sessionId: string) {
  // Read once per mount; ChatPanel remounts Chat on session switch.
  const [restoredDraft] = useState(() => readDraft(sessionId))
  // One-time legacy draft migration ([Quote #N] labels → quote cards): write
  // the cleaned shape back so labels are not re-migrated on mount.
  useEffect(() => {
    if (!restoredDraft.migratedQuoteDraft) return
    writeDraft(sessionId, restoredDraft.text)
    writeDraftBodies(sessionId, restoredDraft.texts)
    writeDraftQuotes(sessionId, restoredDraft.quotes)
  }, [sessionId, restoredDraft])

  const [input, setInputState] = useState(restoredDraft.text)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDraftRef = useRef<string | null>(null)

  const flushDraft = useCallback(() => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    if (pendingDraftRef.current === null) return
    writeDraft(sessionId, pendingDraftRef.current)
    pendingDraftRef.current = null
  }, [sessionId])

  /** Write-through setter: mirror every change to sessionStorage so the draft
   *  survives reload / switch-and-back. The stored draft keeps the short
   *  `[Pasted text #N]` reference form; paste bodies persist separately. */
  const setInput = useCallback(
    (v: string) => {
      setInputState(v)
      if (v) pendingDrafts.set(sessionId, v)
      else pendingDrafts.delete(sessionId)
      // Clearing is immediate: a send consumes the draft, and a deferred write
      // would leave it in storage to be restored as a phantom draft later.
      if (v === '') {
        pendingDraftRef.current = ''
        flushDraft()
        return
      }
      pendingDraftRef.current = v
      if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current)
      draftTimerRef.current = setTimeout(flushDraft, DRAFT_WRITE_DEBOUNCE_MS)
    },
    [sessionId, flushDraft],
  )

  useEffect(() => {
    // `pagehide` covers tab close / navigation; `visibilitychange` covers the
    // bfcache path where `pagehide` does not fire.
    const flush = () => flushDraft()
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', flush)
      flushDraft()
    }
  }, [flushDraft])

  return { restoredDraft, input, setInput, flushDraft }
}
