import { useCallback, useMemo } from 'react'
import {
  chipTrailingSpace,
  formatPastedTextRef,
  planPaste,
  type PastePlan,
} from '../utils/pastedText'

/**
 * Paste policy for `[Pasted text #N]` references, shared by the main
 * composer and the side-chat drawer.
 *
 * The policy lives in `utils/pastedText.ts`; this hook owns the decision
 * of what to insert: verbatim text for short pastes, a reference (plus the
 * shared chip trailing space) for long ones.
 */
export interface PastedTextEditing {
  /** Store a clipboard text and insert whatever should land in the composer:
   *  the paste verbatim when small, else a reference plus the shared chip
   *  trailing space. Exposed so a caller with a different caret target (the
   *  context menu's saved selection) can reuse the same decision.
   *
   *  `after` is the draft text following the insertion point; the collapsed
   *  reference uses it for the same trailing-space guard quote insertion uses
   *  (`chipTrailingSpace`), so the two chip kinds behave identically. Absent →
   *  treated as end-of-draft (a space is appended). */
  placePastedText: (
    raw: string,
    insert: (text: string) => void,
    plan?: PastePlan,
    after?: string,
  ) => void
}

export function usePastedTextEditing({
  addPastedText,
}: {
  addPastedText: (content: string) => number
}): PastedTextEditing {
  const placePastedText = useCallback(
    (
      raw: string,
      insert: (text: string) => void,
      plan: PastePlan = planPaste(raw),
      after = '',
    ) => {
      if (!plan.collapsed) {
        // Verbatim — the exact string the browser would have inserted itself.
        insert(raw)
        return
      }
      const id = addPastedText(plan.normalized)
      insert(formatPastedTextRef(id, plan.numLines) + chipTrailingSpace(after))
    },
    [addPastedText],
  )

  return useMemo(
    () => ({ placePastedText }),
    [placePastedText],
  )
}
