// Pure answer-shaping state behind a question form.
//
// QuestionDialog and the Team approvals card's inline question form share
// these transitions so single-select, multi-select, "Other" free text and
// skip/null semantics cannot drift between the modal and the side panel.
// Pure / no React imports so it can be unit-tested in isolation.

import type { QuestionSpec } from '../../shared/question-spec.js'

/** Wire-format answer for one question, aligned by index with `questions`:
 *  single-select → label string; multi-select → string[]; skipped → null. */
export type QuestionAnswer = string | string[] | null

/** In-progress answer state for one question form. Lifted out of the
 *  component so a caller can persist or reuse it (Chat keeps it across
 *  dialog minimize/re-open). */
export interface QuestionDraft {
  choices: QuestionAnswer[]
  otherActive: boolean[]
  otherTexts: string[]
}

export function createQuestionDraft(
  questions: readonly QuestionSpec[] | undefined,
  initial?: QuestionDraft,
): QuestionDraft {
  const count = (questions ?? []).length
  return {
    choices: initial?.choices ?? Array.from({ length: count }, () => null),
    otherActive: initial?.otherActive ?? Array.from({ length: count }, () => false),
    otherTexts: initial?.otherTexts ?? Array.from({ length: count }, () => ''),
  }
}

/** Single-select: clicking the active option again clears it; picking a
 *  preset option deactivates "Other" and clears its text. */
export function selectSingleChoice(draft: QuestionDraft, qIdx: number, label: string): QuestionDraft {
  const choices = draft.choices.slice()
  choices[qIdx] = draft.choices[qIdx] === label ? null : label
  if (!draft.otherActive[qIdx]) return { ...draft, choices }
  const otherActive = draft.otherActive.slice()
  const otherTexts = draft.otherTexts.slice()
  otherActive[qIdx] = false
  otherTexts[qIdx] = ''
  return { choices, otherActive, otherTexts }
}

/** Multi-select: toggle a label; an empty selection collapses to null so the
 *  wire payload is consistent with skip. */
export function toggleMultiChoice(draft: QuestionDraft, qIdx: number, label: string): QuestionDraft {
  const current = Array.isArray(draft.choices[qIdx]) ? (draft.choices[qIdx] as string[]) : []
  const next = current.includes(label) ? current.filter((x) => x !== label) : [...current, label]
  const choices = draft.choices.slice()
  choices[qIdx] = next.length === 0 ? null : next
  return { ...draft, choices }
}

/** Toggle the "Other" option. Deactivating clears the custom text and strips
 *  any non-preset pick from the selection; activating clears a single-select
 *  preset pick so the free-text answer is the only selection. */
export function toggleOtherChoice(draft: QuestionDraft, question: QuestionSpec, qIdx: number): QuestionDraft {
  const otherActive = draft.otherActive.slice()
  const activating = !draft.otherActive[qIdx]
  otherActive[qIdx] = activating
  if (!activating) {
    const otherTexts = draft.otherTexts.slice()
    otherTexts[qIdx] = ''
    const choices = draft.choices.slice()
    const cur = choices[qIdx]
    if (typeof cur === 'string') {
      choices[qIdx] = null
    } else if (Array.isArray(cur)) {
      const presetLabels = new Set((question.options ?? []).map((o) => o.label))
      const filtered = cur.filter((v) => presetLabels.has(v))
      choices[qIdx] = filtered.length > 0 ? filtered : null
    }
    return { choices, otherActive, otherTexts }
  }
  if (!question.multiSelect) {
    const choices = draft.choices.slice()
    choices[qIdx] = null
    return { ...draft, choices, otherActive }
  }
  return { ...draft, otherActive }
}

/** Update the "Other" free text and mirror it into the question's choice.
 *  For multi-select, the custom text replaces any previous custom entry while
 *  preserving the preset labels that are still selected. */
export function setOtherTextChoice(
  draft: QuestionDraft,
  question: QuestionSpec,
  qIdx: number,
  text: string,
): QuestionDraft {
  const otherTexts = draft.otherTexts.slice()
  otherTexts[qIdx] = text
  const choices = draft.choices.slice()
  if (question.multiSelect !== true) {
    choices[qIdx] = text || null
  } else {
    const presetLabels = new Set((question.options ?? []).map((o) => o.label))
    const existing = Array.isArray(choices[qIdx]) ? (choices[qIdx] as string[]) : []
    const presetPicks = existing.filter((v) => presetLabels.has(v))
    if (text) presetPicks.push(text)
    choices[qIdx] = presetPicks.length > 0 ? presetPicks : null
  }
  return { choices, otherActive: draft.otherActive, otherTexts }
}

/** Submitting is only meaningful once at least one question has an answer. */
export function hasAnyAnswer(draft: QuestionDraft): boolean {
  return draft.choices.some((c) => c != null)
}

/** "Skip all": one null answer per question, positionally aligned. */
export function skipAllAnswers(questions: readonly QuestionSpec[] | undefined): QuestionAnswer[] {
  return (questions ?? []).map(() => null)
}
