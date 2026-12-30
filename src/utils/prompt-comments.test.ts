import { describe, expect, it } from 'vitest'
import { buildPromptMetadata, collectQuoteComments, composePromptBody } from './prompt-comments'
import type { PastedTextMap } from './pastedText'

function map(entries: Record<number, { content: string; kind?: 'paste' | 'quote'; comment?: string }>): PastedTextMap {
  const out: PastedTextMap = {}
  for (const [id, entry] of Object.entries(entries)) {
    out[Number(id)] = { id: Number(id), ...entry }
  }
  return out
}

describe('collectQuoteComments', () => {
  it('emits one QuoteComment per quote reference in document order', () => {
    const texts = map({
      1: { content: '> first line\n> second line', kind: 'quote', comment: ' why ' },
      2: { content: '> no comment', kind: 'quote' },
    })
    expect(collectQuoteComments('a [Quote #2] b [Quote #1]', texts)).toEqual([
      { type: 'quote', text: 'no comment' },
      { type: 'quote', text: 'first line\nsecond line', comment: 'why' },
    ])
  })

  it('ignores unresolvable labels and non-quote entries', () => {
    const texts = map({ 1: { content: 'paste body' } })
    expect(collectQuoteComments('[Quote #1] [Quote #2]', texts)).toEqual([])
  })

  it('keeps duplicate references as separate entries', () => {
    const texts = map({ 1: { content: '> q', kind: 'quote' } })
    expect(collectQuoteComments('[Quote #1] x [Quote #1]', texts)).toHaveLength(2)
  })
})

describe('composePromptBody', () => {
  it('removes quote labels and their separating whitespace', () => {
    const texts = map({ 1: { content: '> q', kind: 'quote' } })
    expect(composePromptBody('hello [Quote #1] world', texts)).toBe('hello world')
    expect(composePromptBody('hello\n[Quote #1]\nworld', texts)).toBe('hello\nworld')
    expect(composePromptBody('[Quote #1]\nworld', texts)).toBe('world')
    expect(composePromptBody('world [Quote #1]', texts)).toBe('world')
  })

  it('returns the trimmed prose and expands pasted text', () => {
    const texts = map({
      1: { content: '> q', kind: 'quote' },
      2: { content: 'pasted\nbody', kind: 'paste' },
    })
    expect(composePromptBody('  look at [Quote #1] and [Pasted text #2]  ', texts)).toBe(
      'look at and pasted\nbody',
    )
  })

  it('leaves unresolvable quote labels verbatim and returns an empty body for quote-only drafts', () => {
    const texts = map({ 1: { content: '> q', kind: 'quote' } })
    expect(composePromptBody('[Quote #9] stays', texts)).toBe('[Quote #9] stays')
    expect(composePromptBody('[Quote #1]', texts)).toBe('')
  })

  it('collapses extra blank lines left behind', () => {
    const texts = map({ 1: { content: '> q', kind: 'quote' } })
    expect(composePromptBody('a\n\n[Quote #1]\n\nb', texts)).toBe('a\n\nb')
  })
})

describe('buildPromptMetadata', () => {
  it('returns undefined when the draft has no resolvable quotes', () => {
    expect(buildPromptMetadata('plain text', {})).toBeUndefined()
  })

  it('builds body + comments, keeping an explicit empty body for quote-only drafts', () => {
    const texts = map({
      1: { content: '> q', kind: 'quote', comment: 'why' },
      2: { content: '> q2', kind: 'quote' },
    })
    expect(buildPromptMetadata('see [Quote #1] then [Quote #2]', texts)).toEqual({
      body: 'see then',
      comments: [
        { type: 'quote', text: 'q', comment: 'why' },
        { type: 'quote', text: 'q2' },
      ],
    })
    expect(buildPromptMetadata('[Quote #1]', texts)).toEqual({
      body: '',
      comments: [{ type: 'quote', text: 'q', comment: 'why' }],
    })
  })
})
