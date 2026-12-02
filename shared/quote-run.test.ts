import { describe, expect, it } from 'vitest'
import {
  insideInertRegion,
  maskInertRegions,
  messageFenceRanges,
  messageInertRegions,
  messageQuoteRanges,
  quoteTextOf,
} from './quote-run'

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

  it('drops a run that lives inside a fenced code block', () => {
    const text = 'intro\n```\n> a\ngit diff\n```\n> real'
    // Only the trailing run outside the fence counts.
    expect(messageQuoteRanges(text)).toEqual([{ start: 27, end: 33 }])
  })

  it('keeps a run before an unclosed fence', () => {
    const text = '> a\n```\n> b'
    expect(messageQuoteRanges(text)).toEqual([{ start: 0, end: 3 }])
  })
})

describe('messageFenceRanges', () => {
  it('spans an opening through its closing fence line', () => {
    expect(messageFenceRanges('```\ncode\n```')).toEqual([{ start: 0, end: 12 }])
  })

  it('accepts four or more markers and tilde fences', () => {
    expect(messageFenceRanges('~~~js\nx\n~~~~')).toEqual([{ start: 0, end: 12 }])
    expect(messageFenceRanges('````\nx\n```\ny\n````')).toEqual([{ start: 0, end: 17 }])
  })

  it('runs an unclosed fence to the end', () => {
    expect(messageFenceRanges('a\n```\nb\nc')).toEqual([{ start: 2, end: 9 }])
  })

  it('ignores an indented fence and an inline backtick run', () => {
    expect(messageFenceRanges('    ```\nx')).toEqual([])
    expect(messageFenceRanges('text ```x``` more')).toEqual([])
  })

  it('does not open a backtick fence whose info string has a backtick', () => {
    // The first line is rejected as an opener, so the `> q` below it is still a
    // quote and no fence span exists.
    const text = '``` `a`\n> q'
    expect(messageFenceRanges(text)).toEqual([])
    expect(messageQuoteRanges(text)).toEqual([{ start: 8, end: 11 }])
  })
})

describe('messageInertRegions', () => {
  it('orders quotes and fences by start with their kind', () => {
    const text = '```\ncode\n```\n\n> q'
    expect(messageInertRegions(text)).toEqual([
      { start: 0, end: 12, kind: 'fence' },
      { start: 14, end: 17, kind: 'quote' },
    ])
  })

  it('is empty for plain text', () => {
    expect(messageInertRegions('plain @a.ts')).toEqual([])
  })
})

describe('insideInertRegion', () => {
  const regions = messageInertRegions('> a\n\nplain\n\n> b')

  it(`is true for the marker and the body`, () => {
    expect(insideInertRegion(regions, 0)).toBe(true)
    expect(insideInertRegion(regions, 2)).toBe(true)
    expect(insideInertRegion(regions, 13)).toBe(true)
  })

  it('is false at a run end, between runs and before the first run', () => {
    expect(insideInertRegion(regions, 3)).toBe(false)
    expect(insideInertRegion(regions, 7)).toBe(false)
    expect(insideInertRegion(regions, 15)).toBe(false)
  })

  it('is false for empty text', () => {
    expect(insideInertRegion([], 0)).toBe(false)
  })
})

describe('maskInertRegions', () => {
  it('keeps the length and the line structure', () => {
    const text = '> run $pdf\n\nkeep $pdf'
    const masked = maskInertRegions(text)
    expect(masked).toHaveLength(text.length)
    expect(masked).toBe('          \n\nkeep $pdf')
    expect(masked.split('\n')).toHaveLength(text.split('\n').length)
  })

  it('hides a token in a quote and keeps the same one outside', () => {
    expect(maskInertRegions('> @a.ts#L1-2\n@b.ts#L1-2')).not.toContain('@a.ts')
    expect(maskInertRegions('> @a.ts#L1-2\n@b.ts#L1-2')).toContain('@b.ts#L1-2')
  })

  it('hides a token inside a fenced code block', () => {
    const text = '```\n> @a.ts#L1-2\n$pdf\n```\n@b.ts#L1-2'
    const masked = maskInertRegions(text)
    expect(masked).not.toContain('@a.ts')
    expect(masked).not.toContain('$pdf')
    expect(masked).toContain('@b.ts#L1-2')
  })

  it('is byte-identical when nothing is inert', () => {
    const text = 'plain @a.ts#L1-2'
    expect(maskInertRegions(text)).toBe(text)
  })

  it('is an empty string for empty input', () => {
    expect(maskInertRegions('')).toBe('')
  })
})
