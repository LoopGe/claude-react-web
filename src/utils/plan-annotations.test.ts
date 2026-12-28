// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  PLAN_BLOCK_ATTR,
  composePlanReviewFeedback,
  findQuoteRange,
  nextAnnotationSequence,
  normalizeAnnotationQuote,
  planBlockIndexOf,
  planBlockIndexOfRange,
  type PlanAnnotation,
} from './plan-annotations'

function annotation(overrides: Partial<PlanAnnotation> & { id: string }): PlanAnnotation {
  return { blockIndex: 0, quote: 'quoted passage', comment: '', ...overrides }
}

describe('composePlanReviewFeedback', () => {
  it('passes the overall text through unchanged when no annotation is commented', () => {
    expect(composePlanReviewFeedback([], '  add tests  ')).toBe('add tests')
    expect(composePlanReviewFeedback([annotation({ id: 'a', comment: '   ' })], 'add tests')).toBe('add tests')
    expect(composePlanReviewFeedback([], '')).toBe('')
  })

  it('composes numbered annotations with quotes, skipping uncommented drafts', () => {
    const out = composePlanReviewFeedback(
      [
        annotation({ id: 'a', quote: 'first\n  passage', comment: '  tighten it  ' }),
        annotation({ id: 'b', quote: 'draft', comment: '   ' }),
        annotation({ id: 'c', quote: 'second', comment: 'fix typo' }),
      ],
      '',
    )
    expect(out).toBe(
      'Plan annotations:\n\n1. On: "first passage"\ntighten it\n\n2. On: "second"\nfix typo',
    )
  })

  it('appends the overall feedback when both are present', () => {
    const out = composePlanReviewFeedback(
      [annotation({ id: 'a', comment: 'tighten it' })],
      '  restructure step 3  ',
    )
    expect(out).toBe(
      'Plan annotations:\n\n1. On: "quoted passage"\ntighten it\n\nOverall feedback:\nrestructure step 3',
    )
  })

  it('caps a long quoted passage in the composed message', () => {
    const out = composePlanReviewFeedback(
      [annotation({ id: 'a', quote: 'x'.repeat(900), comment: 'shorten' })],
      '',
    )
    expect(out).toContain(`1. On: "${'x'.repeat(599)}…"`)
  })
})

describe('annotation ids and quote normalization', () => {
  it('resumes the sequence past the highest restored id', () => {
    expect(nextAnnotationSequence([])).toBe(0)
    expect(nextAnnotationSequence([
      annotation({ id: 'plan-annotation-1' }),
      annotation({ id: 'plan-annotation-7' }),
      annotation({ id: 'other-id' }),
    ])).toBe(7)
  })

  it('collapses whitespace runs for quote matching', () => {
    expect(normalizeAnnotationQuote(`  first
  passage  `)).toBe('first passage')
  })
})

describe('plan block anchoring', () => {
  function mountPlan(): HTMLElement {
    const root = document.createElement('div')
    root.innerHTML = `<p ${PLAN_BLOCK_ATTR}="0">first block</p><p ${PLAN_BLOCK_ATTR}="1">second block</p>`
    document.body.append(root)
    return root
  }

  it('resolves the block ordinal from a node inside a block', () => {
    const root = mountPlan()
    const block = root.querySelector(`[${PLAN_BLOCK_ATTR}="1"]`) as HTMLElement
    expect(planBlockIndexOf(block.firstChild)).toBe(1)
    expect(planBlockIndexOf(document.body)).toBeNull()
    expect(planBlockIndexOf(null)).toBeNull()
    root.remove()
  })

  it('resolves a selection range to its starting block', () => {
    const root = mountPlan()
    const block = root.querySelector(`[${PLAN_BLOCK_ATTR}="1"]`) as HTMLElement
    const text = block.firstChild as Text
    const range = document.createRange()
    range.setStart(text, 2)
    range.setEnd(text, 6)
    expect(planBlockIndexOfRange(range, root)).toBe(1)
    root.remove()
  })
})

describe('findQuoteRange', () => {
  it('matches a quote across inline elements and collapsed whitespace', () => {
    const block = document.createElement('p')
    block.innerHTML = 'Hello <strong>bold</strong>   world'
    const range = findQuoteRange(block, 'Hello bold world')
    expect(range).not.toBeNull()
    expect(range!.toString().replace(/\s+/gu, ' ').trim()).toBe('Hello bold world')
  })

  it('returns null when the quote is absent or empty', () => {
    const block = document.createElement('p')
    block.textContent = 'counted words'
    expect(findQuoteRange(block, 'something else')).toBeNull()
    expect(findQuoteRange(block, '   ')).toBeNull()
  })
})
