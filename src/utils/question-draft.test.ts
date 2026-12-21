import { describe, expect, it } from 'vitest'
import type { QuestionSpec } from '../../shared/question-spec.js'
import {
  createQuestionDraft,
  hasAnyAnswer,
  selectSingleChoice,
  setOtherTextChoice,
  skipAllAnswers,
  toggleMultiChoice,
  toggleOtherChoice,
} from './question-draft'

function single(): QuestionSpec {
  return {
    question: 'Pick one',
    options: [{ label: 'A' }, { label: 'B' }],
  }
}

function multi(): QuestionSpec {
  return {
    question: 'Pick many',
    multiSelect: true,
    options: [{ label: 'A' }, { label: 'B' }],
  }
}

describe('question-draft', () => {
  it('creates null/false/empty entries per question and honors an initial draft', () => {
    expect(createQuestionDraft([single(), multi()])).toEqual({
      choices: [null, null],
      otherActive: [false, false],
      otherTexts: ['', ''],
    })
    const initial = { choices: ['A', null], otherActive: [false, true], otherTexts: ['', 'custom'] }
    expect(createQuestionDraft([single(), multi()], initial)).toEqual(initial)
    expect(createQuestionDraft(undefined)).toEqual({ choices: [], otherActive: [], otherTexts: [] })
  })

  it('single-select toggles a choice off and on', () => {
    const q = single()
    const picked = selectSingleChoice(createQuestionDraft([q]), 0, 'A')
    expect(picked.choices).toEqual(['A'])
    expect(selectSingleChoice(picked, 0, 'A').choices).toEqual([null])
    expect(selectSingleChoice(picked, 0, 'B').choices).toEqual(['B'])
  })

  it('single-select clears "Other" text when a preset option is picked', () => {
    let draft = createQuestionDraft([single()])
    draft = toggleOtherChoice(draft, single(), 0)
    draft = setOtherTextChoice(draft, single(), 0, 'custom')
    expect(draft.choices).toEqual(['custom'])
    expect(draft.otherActive).toEqual([true])

    const picked = selectSingleChoice(draft, 0, 'A')
    expect(picked.choices).toEqual(['A'])
    expect(picked.otherActive).toEqual([false])
    expect(picked.otherTexts).toEqual([''])
  })

  it('multi-select toggles labels and collapses an empty selection to null', () => {
    let draft = createQuestionDraft([multi()])
    draft = toggleMultiChoice(draft, 0, 'A')
    draft = toggleMultiChoice(draft, 0, 'B')
    expect(draft.choices).toEqual([['A', 'B']])
    draft = toggleMultiChoice(draft, 0, 'A')
    expect(draft.choices).toEqual([['B']])
    draft = toggleMultiChoice(draft, 0, 'B')
    expect(draft.choices).toEqual([null])
  })

  it('multi-select "Other" keeps preset picks and replaces the custom entry', () => {
    let draft = createQuestionDraft([multi()])
    draft = toggleMultiChoice(draft, 0, 'A')
    draft = toggleOtherChoice(draft, multi(), 0)
    draft = setOtherTextChoice(draft, multi(), 0, 'custom')
    expect(draft.choices).toEqual([['A', 'custom']])
    draft = setOtherTextChoice(draft, multi(), 0, 'updated')
    expect(draft.choices).toEqual([['A', 'updated']])

    // Deactivating "Other" strips the custom entry and keeps the preset pick.
    const off = toggleOtherChoice(draft, multi(), 0)
    expect(off.choices).toEqual([['A']])
    expect(off.otherActive).toEqual([false])
    expect(off.otherTexts).toEqual([''])
  })

  it('single-select activating "Other" clears the preset choice', () => {
    let draft = selectSingleChoice(createQuestionDraft([single()]), 0, 'A')
    draft = toggleOtherChoice(draft, single(), 0)
    expect(draft.otherActive).toEqual([true])
    expect(draft.choices).toEqual([null])
  })

  it('reports whether any question is answered and builds skip-all nulls', () => {
    const draft = createQuestionDraft([single(), multi()])
    expect(hasAnyAnswer(draft)).toBe(false)
    expect(hasAnyAnswer(selectSingleChoice(draft, 0, 'A'))).toBe(true)
    expect(skipAllAnswers([single(), multi()])).toEqual([null, null])
    expect(skipAllAnswers(undefined)).toEqual([])
  })
})
