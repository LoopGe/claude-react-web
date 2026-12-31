import { describe, expect, it } from 'vitest'
import { thinkingHeading } from './thinking-heading'

describe('thinkingHeading', () => {
  it('picks the latest ATX heading', () => {
    const src = '# First\n\nsome text\n\n## Second **bold**\nmore'
    expect(thinkingHeading(src)).toBe('Second bold')
  })

  it('treats a standalone bold line as a heading', () => {
    expect(thinkingHeading('intro\n\n**Investigate the cache**\n\ndetail')).toBe('Investigate the cache')
  })

  it('ignores an unclosed bold line still streaming at the tail', () => {
    const src = '**Setup**\nbody\n\n**Still streaming'
    expect(thinkingHeading(src)).toBe('Setup')
  })

  it('falls back to a setext heading when no other heading exists', () => {
    expect(thinkingHeading('Plan\n===\nbody')).toBe('Plan')
  })

  it('prefers a later ATX heading over an earlier setext heading', () => {
    expect(thinkingHeading('Plan\n===\nbody\n\n### Detail')).toBe('Detail')
  })

  it('reads HTML headings', () => {
    expect(thinkingHeading('<h2>Analyzed</h2><p>x</p>')).toBe('Analyzed')
  })

  it('returns null when there is no heading', () => {
    expect(thinkingHeading('plain reasoning with no headings')).toBeNull()
    expect(thinkingHeading('')).toBeNull()
  })
})
