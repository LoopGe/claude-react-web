import { useCallback, useEffect, useMemo, useRef } from 'react'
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
  /** Store `content` and return the id to build its reference from. */
  add: (content: string, kind?: 'paste' | 'quote') => number
  /** Splice the stored content back in (both placeholder kinds). Stable identity. */
  expand: (text: string) => string
  /** The stored body for `id`, or undefined. With `kind`, an entry of the
   *  other kind resolves to undefined — the quote display/copy paths pass
   *  'quote' so a hand-typed label colliding with a paste id never shows or
   *  copies the paste body (send already ships such a label verbatim).
   *  Stable identity. */
  contentOf: (id: number, kind?: 'paste' | 'quote') => string | undefined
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

  const add = useCallback((content: string, kind: 'paste' | 'quote' = 'paste'): number => {
    const id = nextIdRef.current++
    textsRef.current = { ...textsRef.current, [id]: { id, content, kind } }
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

  // All callbacks are `useCallback([])`-stable, so this object is stable for
  // the life of the mount.
  return useMemo(() => ({ add, expand, contentOf }), [add, expand, contentOf])
}
