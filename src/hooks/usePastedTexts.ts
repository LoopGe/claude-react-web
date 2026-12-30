import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { expandPastedTextRefs, type PastedTextMap } from '../utils/pastedText'

/**
 * Side map backing the composer's placeholder references — collapsed pastes
 * (`[Pasted text #N …]`) and select-to-quote passages (`[Quote #N]`).
 *
 * The real text is kept here, keyed by the reference's id, and spliced back in
 * when the message is sent. Nothing here reaches the model — only `expand`'s
 * output does. Both kinds share one id counter and one map; entries carry a
 * `kind` tag so a label only resolves against its own grammar.
 *
 * There is deliberately NO orphan sweep. Claude Code prunes orphaned *images*
 * only, and sweeping text bodies is unsafe: `input` changes for reasons other
 * than deletion — history browse (Ctrl+P/N swaps the whole value and swaps it
 * back), native undo/redo, or a single keystroke inside the token. Any of
 * those stops the reference matching, and since a swept body can never be
 * restored, the user is later left holding a reference that expands to
 * nothing — and a literal placeholder is what reaches the model. Bodies
 * are kept for the life of the mount, bounded by how often the user pasted
 * or quoted.
 *
 * The map is ref-only: nothing renders it, the composer's own `setInput` is
 * what redraws the reference, so there is no state to mirror. The one read
 * path is `contentOf`, which the quote chip's render layer uses to resolve its
 * decoded-excerpt display.
 */
export interface UsePastedTexts {
  /** Store `content` and return the id to build its reference from. `comment`
   *  (quote entries only) rides the same entry: draft persistence is free, and
   *  send-time expansion / metadata collection read it from here. */
  add: (content: string, kind?: 'paste' | 'quote', comment?: string) => number
  /** Splice the stored content back in (both placeholder kinds). Stable identity. */
  expand: (text: string) => string
  /** The stored body for `id`, or undefined. With `kind`, an entry of the
   *  other kind resolves to undefined — the quote display/copy paths pass
   *  'quote' so a hand-typed label colliding with a paste id never shows or
   *  copies the paste body (send already ships such a label verbatim).
   *  Stable identity. */
  contentOf: (id: number, kind?: 'paste' | 'quote') => string | undefined
  /** The quote comment for `id` (trimmed; undefined when absent/empty). */
  commentOf: (id: number) => string | undefined
  /** Set or clear the quote comment on an existing quote entry (empty string
   *  deletes the field). Bumps `revision` so the chip DOM rebuilds. */
  setComment: (id: number, comment: string) => void
  /** Monotonic counter bumped when a comment edits the map without changing
   *  the draft string (the chip render layer keys its rebuild on it). */
  revision: number
  /** Live snapshot of the whole map (metadata building at send time). */
  snapshot: () => PastedTextMap
}

export function usePastedTexts(
  /** Bodies restored from a draft, if any. */
  initialTexts: PastedTextMap = {},
  /** Called whenever the map changes, so the caller can persist it. */
  onBodiesChange?: (texts: PastedTextMap) => void,
): UsePastedTexts {
  // The ref is the source of truth: `expand` runs in the same tick as `add`
  // (a paste stores its body and immediately needs it), so it must not read
  // through a rendered closure.
  const textsRef = useRef<PastedTextMap>(initialTexts)
  const onChangeRef = useRef(onBodiesChange)
  useEffect(() => {
    onChangeRef.current = onBodiesChange
  })
  // Continue past any id restored from a draft. Reusing one would make an
  // existing reference in the composer resolve to whatever is pasted next.
  const nextIdRef = useRef(
    1 + Object.keys(initialTexts).reduce((max, k) => Math.max(max, Number(k) || 0), 0),
  )
  // Comment edits change neither the draft string nor the entry body, so the
  // composer's value-driven reconcile would keep drawing a stale chip. A
  // revision counter makes the host pass a new prop and rebuild the chip.
  const [revision, setRevision] = useState(0)

  const add = useCallback((content: string, kind: 'paste' | 'quote' = 'paste', comment?: string): number => {
    const id = nextIdRef.current++
    const trimmed = comment?.trim() ?? ''
    textsRef.current = {
      ...textsRef.current,
      [id]: {
        id,
        content,
        kind,
        ...(kind === 'quote' && trimmed !== '' ? { comment: trimmed } : {}),
      },
    }
    onChangeRef.current?.(textsRef.current)
    return id
  }, [])

  const expand = useCallback(
    (text: string) => expandPastedTextRefs(text, textsRef.current),
    [],
  )

  const contentOf = useCallback((id: number, kind?: 'paste' | 'quote'): string | undefined => {
    const entry = textsRef.current[id]
    if (entry === undefined) return undefined
    if (kind !== undefined && (entry.kind ?? 'paste') !== kind) return undefined
    return entry.content
  }, [])

  const commentOf = useCallback((id: number): string | undefined => {
    const entry = textsRef.current[id]
    if (entry === undefined || (entry.kind ?? 'paste') !== 'quote') return undefined
    const trimmed = entry.comment?.trim() ?? ''
    return trimmed === '' ? undefined : trimmed
  }, [])

  const setComment = useCallback((id: number, comment: string) => {
    const entry = textsRef.current[id]
    if (entry === undefined || (entry.kind ?? 'paste') !== 'quote') return
    const trimmed = comment.trim()
    const next: PastedTextMap = { ...textsRef.current }
    if (trimmed === '') {
      const { comment: _drop, ...rest } = entry
      next[id] = rest
    } else {
      next[id] = { ...entry, comment: trimmed }
    }
    textsRef.current = next
    onChangeRef.current?.(next)
    setRevision((r) => r + 1)
  }, [])

  const snapshot = useCallback(() => textsRef.current, [])

  // All callbacks are `useCallback([])`-stable, so this object is stable for
  // the life of the mount (a comment edit bumps `revision`).
  return useMemo(
    () => ({ add, expand, contentOf, commentOf, setComment, revision, snapshot }),
    [add, expand, contentOf, commentOf, setComment, revision, snapshot],
  )
}
