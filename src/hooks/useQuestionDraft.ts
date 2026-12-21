// React binding for the pure question-draft transitions (utils/question-draft).
// Shared by QuestionDialog (overlay) and the Team approvals card's inline
// question form so both answer flows shape identical wire payloads.

import { useCallback, useMemo, useState } from 'react'
import type { QuestionSpec } from '../../shared/question-spec.js'
import {
  createQuestionDraft,
  hasAnyAnswer,
  selectSingleChoice,
  setOtherTextChoice,
  toggleMultiChoice,
  toggleOtherChoice,
  type QuestionDraft,
} from '../utils/question-draft'

export interface UseQuestionDraft {
  draft: QuestionDraft
  setSingle: (qIdx: number, label: string) => void
  toggleMulti: (qIdx: number, label: string) => void
  toggleOther: (qIdx: number) => void
  setOtherText: (qIdx: number, text: string) => void
  hasAnyAnswer: boolean
}

export function useQuestionDraft(
  questions: readonly QuestionSpec[] | undefined,
  initialDraft?: QuestionDraft,
): UseQuestionDraft {
  const [draft, setDraft] = useState<QuestionDraft>(() => createQuestionDraft(questions, initialDraft))
  const setSingle = useCallback((qIdx: number, label: string) => {
    setDraft((prev) => selectSingleChoice(prev, qIdx, label))
  }, [])
  const toggleMulti = useCallback((qIdx: number, label: string) => {
    setDraft((prev) => toggleMultiChoice(prev, qIdx, label))
  }, [])
  const toggleOther = useCallback(
    (qIdx: number) => {
      setDraft((prev) => {
        const question = questions?.[qIdx]
        return question ? toggleOtherChoice(prev, question, qIdx) : prev
      })
    },
    [questions],
  )
  const setOtherText = useCallback(
    (qIdx: number, text: string) => {
      setDraft((prev) => {
        const question = questions?.[qIdx]
        return question ? setOtherTextChoice(prev, question, qIdx, text) : prev
      })
    },
    [questions],
  )
  return useMemo(
    () => ({
      draft,
      setSingle,
      toggleMulti,
      toggleOther,
      setOtherText,
      hasAnyAnswer: hasAnyAnswer(draft),
    }),
    [draft, setSingle, toggleMulti, toggleOther, setOtherText],
  )
}
