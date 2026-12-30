// Pending quote cards for the composer (the opencode composer model): quotes
// live above the editor as cards, NOT as placeholder tokens inside the draft
// string. Chat owns one list per session; it is persisted with the draft
// (`DRAFT_QUOTES_KEY_PREFIX`) and turned into the model text + metadata at send
// time (`composePromptModelText` / `buildPromptMetadata`).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PROMPT_COMMENTS_MAX } from '../../shared/prompt-comments'
import type { PendingQuote } from '../utils/prompt-comments'

export interface UsePendingQuotes {
  quotes: PendingQuote[]
  /** Append a card; returns its key, or null when the text is empty or the
   *  per-message cap (PROMPT_COMMENTS_MAX) is reached. */
  add: (text: string, comment?: string) => number | null
  /** Replace (or clear, with an empty string) one card's comment. */
  setComment: (key: number, comment: string) => void
  /** Remove one card (quote + comment). */
  remove: (key: number) => void
  /** Remove every card. */
  clear: () => void
  /** Remove exactly the given cards (a successful send / schedule consumes
   *  only the cards it captured, leaving any added while it was in flight). */
  consume: (keys: readonly number[]) => void
}

export function usePendingQuotes(
  initialQuotes: PendingQuote[] = [],
  onQuotesChange?: (quotes: PendingQuote[]) => void,
): UsePendingQuotes {
  const [quotes, setQuotes] = useState<PendingQuote[]>(initialQuotes)
  // Mirror for the stable callbacks: they must read the newest list without
  // being re-created on every edit.
  const quotesRef = useRef(quotes)
  const onChangeRef = useRef(onQuotesChange)
  // `commit` updates the mirror synchronously; this effect only covers an
  // external list change (a restored draft for a new session).
  useEffect(() => {
    quotesRef.current = quotes
  }, [quotes])
  useEffect(() => {
    onChangeRef.current = onQuotesChange
  })
  const nextKeyRef = useRef(1 + initialQuotes.reduce((max, q) => Math.max(max, q.key), 0))

  const commit = useCallback((next: PendingQuote[]) => {
    quotesRef.current = next
    setQuotes(next)
    onChangeRef.current?.(next)
  }, [])

  const add = useCallback((text: string, comment?: string): number | null => {
    const trimmed = text.trim()
    if (trimmed === '') return null
    const current = quotesRef.current
    if (current.length >= PROMPT_COMMENTS_MAX) return null
    const key = nextKeyRef.current++
    const trimmedComment = comment?.trim() ?? ''
    commit([
      ...current,
      { key, text: trimmed, ...(trimmedComment !== '' ? { comment: trimmedComment } : {}) },
    ])
    return key
  }, [commit])

  const setComment = useCallback((key: number, comment: string) => {
    const trimmed = comment.trim()
    commit(quotesRef.current.map((q) => {
      if (q.key !== key) return q
      if (trimmed === '') {
        const { comment: _drop, ...rest } = q
        return rest
      }
      return { ...q, comment: trimmed }
    }))
  }, [commit])

  const remove = useCallback((key: number) => {
    const current = quotesRef.current
    const next = current.filter((q) => q.key !== key)
    if (next.length !== current.length) commit(next)
  }, [commit])

  const clear = useCallback(() => {
    if (quotesRef.current.length === 0) return
    commit([])
  }, [commit])

  const consume = useCallback((keys: readonly number[]) => {
    if (keys.length === 0) return
    const drop = new Set(keys)
    const current = quotesRef.current
    const next = current.filter((q) => !drop.has(q.key))
    if (next.length !== current.length) commit(next)
  }, [commit])

  return useMemo(
    () => ({ quotes, add, setComment, remove, clear, consume }),
    [quotes, add, setComment, remove, clear, consume],
  )
}
