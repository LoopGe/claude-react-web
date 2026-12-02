import { describe, expect, it } from 'vitest'
import { insideQuoteRun, maskQuoteRuns, messageQuoteRanges, quoteTextOf } from './quote-run'

describe('quoteTextOf', () => {
  it('strips one marker per line and keeps an inner nested marker', () => {
    expect(quoteTextOf('> a\n>> b\n  > c')).toBe('a\n> b\nc')
    expect(quoteTextOf('>a\n>\tb')).toBe('a\nb')
  })
})

describe('messageQuoteRanges', () => {
  it('starts a new run after a blank line', () => {
    expect(messageQuoteRanges('> a\n\n> b')).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 8 },
    ])
  })

  it('keeps a CRLF pair as two code units', () => {
    expect(messageQuoteRanges('> a\r\n> b')).toEqual([{ start: 0, end: 8 }])
  })
})

describe('insideQuoteRun', () => {
  const ranges = messageQuoteRanges('> a\n\nplain\n\n> b')

  it('is true for the marker and the body', () => {
    expect(insideQuoteRun(ranges, 0)).toBe(true)
    expect(insideQuoteRun(ranges, 2)).toBe(true)
    expect(insideQuoteRun(ranges, 13)).toBe(true)
  })

  it('is false at a run end, between runs and before the first run', () => {
    expect(insideQuoteRun(ranges, 3)).toBe(false)
    expect(insideQuoteRun(ranges, 7)).toBe(false)
    expect(insideQuoteRun(ranges, 15)).toBe(false)
  })

  it('is false for empty text', () => {
    expect(insideQuoteRun([], 0)).toBe(false)
  })
})

describe('maskQuoteRuns', () => {
  it('keeps the length and the line structure', () => {
    const text = '> run $pdf\n\nkeep $pdf'
    const masked = maskQuoteRuns(text)
    expect(masked).toHaveLength(text.length)
    expect(masked).toBe('          \n\nkeep $pdf')
    expect(masked.split('\n')).toHaveLength(text.split('\n').length)
  })

  it('hides a token in a quote and keeps the same one outside', () => {
    expect(maskQuoteRuns('> @a.ts#L1-2\n@b.ts#L1-2')).not.toContain('@a.ts')
    expect(maskQuoteRuns('> @a.ts#L1-2\n@b.ts#L1-2')).toContain('@b.ts#L1-2')
  })

  it('is byte-identical when there is no quote', () => {
    const text = 'plain @a.ts#L1-2'
    expect(maskQuoteRuns(text)).toBe(text)
  })

  it('is an empty string for empty input', () => {
    expect(maskQuoteRuns('')).toBe('')
  })
})
