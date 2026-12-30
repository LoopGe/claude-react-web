import { describe, expect, it } from 'vitest'
import {
  PLAN_REVIEW_ANNOTATIONS_MAX,
  PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX,
  PLAN_REVIEW_ANNOTATION_COMMENT_MAX,
  PLAN_REVIEW_ANNOTATION_QUOTE_MAX,
  coercePlanAnnotationsMap,
  coercePlanReviewAnnotations,
  planReviewNotes,
} from './permission-request.js'

function entry(i: number) {
  return { blockIndex: i, quote: `q${i}`, comment: `c${i}` }
}

describe('coercePlanReviewAnnotations', () => {
  it('trims entries and drops malformed or unanchored ones', () => {
    expect(coercePlanReviewAnnotations('nope')).toBeUndefined()
    expect(coercePlanReviewAnnotations([
      { blockIndex: 2, quote: '  passage  ', comment: '  tighten  ' },
      { blockIndex: 1, quote: '', comment: 'dropped' },
      { quote: 'no block index', comment: 'dropped' },
      { blockIndex: -1, quote: 'negative', comment: 'dropped' },
      { blockIndex: 1.5, quote: 'fractional', comment: 'dropped' },
    ])).toEqual([{ blockIndex: 2, quote: 'passage', comment: 'tighten' }])
  })

  it('caps the annotation count and per-field lengths', () => {
    const many = Array.from({ length: PLAN_REVIEW_ANNOTATIONS_MAX + 5 }, (_, i) => entry(i))
    expect(coercePlanReviewAnnotations(many)).toHaveLength(PLAN_REVIEW_ANNOTATIONS_MAX)
    const long = [{
      blockIndex: 0,
      quote: 'q'.repeat(PLAN_REVIEW_ANNOTATION_QUOTE_MAX + 10),
      comment: 'c'.repeat(PLAN_REVIEW_ANNOTATION_COMMENT_MAX + 10),
    }]
    const out = coercePlanReviewAnnotations(long)!
    expect(out[0]!.quote).toHaveLength(PLAN_REVIEW_ANNOTATION_QUOTE_MAX)
    expect(out[0]!.comment).toHaveLength(PLAN_REVIEW_ANNOTATION_COMMENT_MAX)
  })

  it('keeps only the last records of the persisted map and drops invalid entries inside that window', () => {
    const raw: Record<string, unknown> = {}
    for (let i = 0; i < PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX + 3; i++) raw[`tu-${i}`] = [entry(i)]
    // Invalid entry within the surviving window (last 64 keys).
    raw[`tu-${PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX + 2}`] = 'nope'
    const out = coercePlanAnnotationsMap(raw)!
    expect(Object.keys(out)).toHaveLength(PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX - 1)
    expect(out['tu-0']).toBeUndefined()
    expect(out[`tu-${PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX + 2}`]).toBeUndefined()
    expect(out[`tu-${PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX + 1}`]).toHaveLength(1)
    expect(coercePlanAnnotationsMap({ bad: 'nope', ok: [entry(1)] })).toEqual({
      ok: [{ blockIndex: 1, quote: 'q1', comment: 'c1' }],
    })
  })
})

describe('planReviewNotes', () => {
  it('extracts quote+comment notes without requiring a block index', () => {
    expect(planReviewNotes('nope')).toEqual([])
    expect(planReviewNotes([
      { quote: ' step ', comment: ' keep it small ' },
      { quote: '', comment: 'dropped' },
      { blockIndex: 1, quote: 'second', comment: 'done' },
    ])).toEqual([
      { quote: 'step', comment: 'keep it small' },
      { quote: 'second', comment: 'done' },
    ])
  })
})
