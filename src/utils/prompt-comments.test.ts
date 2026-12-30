import { describe, expect, it } from 'vitest'
import {
  buildPromptMetadata,
  composePromptModelText,
  migrateLegacyQuoteDraft,
  type PendingQuote,
} from './prompt-comments'
import { PROMPT_COMMENTS_MAX } from '../../shared/prompt-comments'
import type { PastedTextMap } from './pastedText'

function q(key: number, text: string, comment?: string): PendingQuote {
  return { key, text, ...(comment !== undefined ? { comment } : {}) }
}

describe('composePromptModelText', () => {
  it('returns the prose unchanged when there are no quotes', () => {
    expect(composePromptModelText('hello world', [])).toBe('hello world')
  })

  it('puts quote blocks first, each with its comment after a blank line', () => {
    const text = composePromptModelText('please fix this', [
      q(1, 'line one\nline two', 'why this?'),
      q(2, 'second quote'),
    ])
    expect(text).toBe(
      '> line one\n> line two\n\nwhy this?\n\n> second quote\n\nplease fix this',
    )
  })

  it('sends only the quote blocks for a quote-only draft', () => {
    expect(composePromptModelText('', [q(1, 'quoted', 'comment')])).toBe('> quoted\n\ncomment')
  })

  it('preserves the prose (and expanded paste) whitespace verbatim', () => {
    expect(composePromptModelText('  line with trailing newline\n', [])).toBe(
      '  line with trailing newline\n',
    )
    expect(composePromptModelText('body\n', [q(1, 'quoted')])).toBe('> quoted\n\nbody\n')
  })

  it('ignores empty quote text and trims comments', () => {
    expect(composePromptModelText('body', [q(1, '  '), q(2, 'q', '  why  ')])).toBe(
      '> q\n\nwhy\n\nbody',
    )
  })
})

describe('buildPromptMetadata', () => {
  it('returns undefined when there are no usable quotes', () => {
    expect(buildPromptMetadata('plain text', [])).toBeUndefined()
    expect(buildPromptMetadata('plain text', [q(1, '   ')])).toBeUndefined()
  })

  it('builds body + one QuoteComment per card in card order', () => {
    expect(buildPromptMetadata('see this', [q(1, 'first', 'why'), q(2, 'second')])).toEqual({
      body: 'see this',
      comments: [
        { type: 'quote', text: 'first', comment: 'why' },
        { type: 'quote', text: 'second' },
      ],
    })
  })

  it('keeps an explicit empty body for quote-only drafts', () => {
    expect(buildPromptMetadata('', [q(1, 'only', 'note')])).toEqual({
      body: '',
      comments: [{ type: 'quote', text: 'only', comment: 'note' }],
    })
  })
})

function map(entries: Record<number, { content: string; kind?: 'paste' | 'quote'; comment?: string }>): PastedTextMap {
  const out: PastedTextMap = {}
  for (const [id, entry] of Object.entries(entries)) {
    out[Number(id)] = { id: Number(id), ...entry }
  }
  return out
}

describe('migrateLegacyQuoteDraft', () => {
  it('turns legacy [Quote #N] labels + quote entries into pending quotes and cleans the text', () => {
    const texts = map({
      1: { content: '> first line\n> second line', kind: 'quote', comment: ' why ' },
      2: { content: 'pasted\nbody', kind: 'paste' },
      3: { content: '> second quote', kind: 'quote' },
    })
    const migrated = migrateLegacyQuoteDraft('hello [Quote #1] and [Pasted text #2] [Quote #3]!', texts)
    expect(migrated.quotes).toEqual([
      { text: 'first line\nsecond line', comment: 'why' },
      { text: 'second quote' },
    ])
    expect(migrated.text).toBe('hello and [Pasted text #2] !')
    expect(Object.keys(migrated.texts).map(Number)).toEqual([2])
    expect(migrated.texts[2]?.content).toBe('pasted\nbody')
  })

  it('leaves labels past the per-message cap verbatim instead of dropping them', () => {
    const total = PROMPT_COMMENTS_MAX + 1
    const entries: Record<number, { content: string; kind: 'quote' }> = {}
    let input = ''
    for (let i = 1; i <= total; i++) {
      entries[i] = { content: `> quote ${i}`, kind: 'quote' }
      input += `[Quote #${i}] `
    }
    const migrated = migrateLegacyQuoteDraft(input, map(entries))
    expect(migrated.quotes).toHaveLength(PROMPT_COMMENTS_MAX)
    expect(migrated.quotes[0]).toEqual({ text: 'quote 1' })
    // The overflow label stays as plain text rather than vanishing.
    expect(migrated.text.trim()).toBe(`[Quote #${total}]`)
  })

  it('keeps unresolvable labels and drops duplicate references into separate quote cards', () => {
    const texts = map({ 1: { content: '> q', kind: 'quote' } })
    const migrated = migrateLegacyQuoteDraft('[Quote #1] x [Quote #9] [Quote #1]', texts)
    expect(migrated.quotes).toHaveLength(2)
    expect(migrated.quotes[0]).toEqual({ text: 'q' })
    expect(migrated.text).toBe(' x [Quote #9] ')
  })

  it('leaves a kind-less (legacy paste) entry alone', () => {
    const texts = map({ 1: { content: 'paste body' } })
    const migrated = migrateLegacyQuoteDraft('see [Quote #1]', texts)
    expect(migrated.quotes).toEqual([])
    expect(migrated.text).toBe('see [Quote #1]')
    expect(migrated.texts[1]?.content).toBe('paste body')
  })
})
