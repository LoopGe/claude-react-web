import { describe, it, expect } from 'vitest'
import {
  PASTED_TEXT_COLLAPSE_LINES,
  chipTrailingSpace,
  expandPastedTextRefs,
  formatPastedTextRef,
  getPastedTextRefNumLines,
  joinTokens,
  normalizePastedText,
  parseQuoteReferences,
  parseReferences,
  planPaste,
  shouldCollapsePaste,
  tokenize,
  type PastedTextMap,
} from './pastedText'
import { formatSessionMention } from '../../shared/session-mention'

/** Build the side map the composer holds while placeholders are in the text.
 *  Omitting the kind leaves the entry untagged — the legacy persisted shape,
 *  which must keep resolving as 'paste'. */
function mapOf(...entries: Array<[number, string, ('paste' | 'quote')?]>): PastedTextMap {
  return Object.fromEntries(
    entries.map(([id, content, kind]) => [
      id,
      kind === undefined ? { id, content } : { id, content, kind },
    ]),
  )
}

describe('getPastedTextRefNumLines', () => {
  it('counts newlines, not lines', () => {
    // Deliberate: "line1\nline2\nline3" is three lines but reports +2, matching
    // the count the original implementation shipped with.
    expect(getPastedTextRefNumLines('line1\nline2\nline3')).toBe(2)
  })

  it('returns 0 for a single line with no newline', () => {
    expect(getPastedTextRefNumLines('one line')).toBe(0)
  })

  it('returns 0 for the empty string', () => {
    expect(getPastedTextRefNumLines('')).toBe(0)
  })

  it('treats CRLF and bare CR as one newline each', () => {
    expect(getPastedTextRefNumLines('a\r\nb\rc')).toBe(2)
  })
})

describe('formatPastedTextRef', () => {
  it('omits the line count when there are no newlines', () => {
    expect(formatPastedTextRef(1, 0)).toBe('[Pasted text #1]')
  })

  it('renders the line count for multi-line pastes', () => {
    expect(formatPastedTextRef(1, 1178)).toBe('[Pasted text #1 +1178 lines]')
  })
})

describe('parseReferences', () => {
  it('finds a pasted-text ref with its id and offset', () => {
    expect(parseReferences('hello [Pasted text #3 +10 lines] world')).toEqual([
      { id: 3, match: '[Pasted text #3 +10 lines]', index: 6 },
    ])
  })

  it('finds a pasted-text ref that carries no line count', () => {
    const refs = parseReferences('[Pasted text #2]')
    expect(refs).toHaveLength(1)
    expect(refs[0]!.id).toBe(2)
  })

  it('returns every ref in document order', () => {
    const refs = parseReferences('[Pasted text #1 +2 lines] and [Pasted text #2]')
    expect(refs.map((r) => r.id)).toEqual([1, 2])
  })

  // Only `[Pasted text #N]` is ever emitted by this app. Matching the sibling
  // ref kinds Claude Code supports ([Image #N], [...Truncated text...]) would
  // let a user-typed `[Image #1]` collide with pasted text #1 and get spliced
  // with the wrong content.
  it('ignores inline image refs', () => {
    expect(parseReferences('look [Image #4] here')).toEqual([])
  })

  it('ignores truncated-text refs', () => {
    expect(parseReferences('a [...Truncated text #5 +50 lines...] b')).toEqual([])
  })

  it('ignores text that is not a reference', () => {
    expect(parseReferences('just a [note] about #3 lines')).toEqual([])
  })

  it('ignores id 0, which is never allocated', () => {
    expect(parseReferences('[Pasted text #0]')).toEqual([])
  })

  it('does not match quote placeholders (separate grammar)', () => {
    expect(parseReferences('[Quote #1]')).toEqual([])
  })
})

describe('parseQuoteReferences', () => {
  it('finds a quote ref with its id and offset', () => {
    expect(parseQuoteReferences('hello [Quote #3] world')).toEqual([
      { id: 3, match: '[Quote #3]', index: 6 },
    ])
  })

  it('returns every ref in document order', () => {
    const refs = parseQuoteReferences('[Quote #1] and [Quote #2]')
    expect(refs.map((r) => r.id)).toEqual([1, 2])
  })

  it('ignores id 0, which is never allocated', () => {
    expect(parseQuoteReferences('[Quote #0]')).toEqual([])
  })

  it('ignores non-canonical numerals (leading zeros) so the chip label round-trips', () => {
    // The DOM bridge re-derives the label from the id; a leading-zero label
    // would serialize back shorter and silently rewrite the draft. It stays
    // ordinary text instead (the grammar matches only formatQuoteRef output).
    expect(parseQuoteReferences('[Quote #01]')).toEqual([])
    expect(tokenize('[Quote #01]')).toEqual([{ kind: 'text', text: '[Quote #01]' }])
  })

  it('has no line-count form (unlike paste refs)', () => {
    expect(parseQuoteReferences('[Quote #1 +2 lines]')).toEqual([])
  })

  it('ignores text that is not a reference', () => {
    expect(parseQuoteReferences('just a [Quote] about #3')).toEqual([])
  })

  it('does not match paste placeholders (separate grammar)', () => {
    expect(parseQuoteReferences('[Pasted text #1]')).toEqual([])
  })
})

describe('legacy [Quote #N] labels are ordinary text', () => {
  it('tokenizes as a plain text run (quotes are cards, not placeholders)', () => {
    expect(tokenize('hi [Quote #2] there')).toEqual([{ kind: 'text', text: 'hi [Quote #2] there' }])
    expect(tokenize('> hello')).toEqual([{ kind: 'text', text: '> hello' }])
    expect(tokenize('a[Quote #1]b')).toEqual([{ kind: 'text', text: 'a[Quote #1]b' }])
  })
})

describe('expandPastedTextRefs', () => {
  it('replaces a pasted-text ref with its stored content', () => {
    const texts = mapOf([1, 'the real content'])
    expect(expandPastedTextRefs('before [Pasted text #1] after', texts)).toBe(
      'before the real content after',
    )
  })

  it('replaces every ref when several are present', () => {
    const texts = mapOf([1, 'AAA'], [2, 'BBB'])
    expect(
      expandPastedTextRefs('[Pasted text #1] mid [Pasted text #2 +5 lines]', texts),
    ).toBe('AAA mid BBB')
  })

  it('does not splice content into a same-numbered inline image ref', () => {
    // `[Image #1]` is not a ref this app emits, but a user can type one. It
    // must not be filled with pasted text #1's content just because the ids
    // happen to line up.
    const texts = mapOf([1, 'pasted body'])
    expect(expandPastedTextRefs('see [Image #1]', texts)).toBe('see [Image #1]')
  })

  it('leaves a ref alone when its content is missing', () => {
    expect(expandPastedTextRefs('x [Pasted text #9] y', {})).toBe('x [Pasted text #9] y')
  })

  it('does not expand a placeholder-looking string that came from pasted content', () => {
    // The injected content itself contains something that looks like a ref.
    // Splicing at offsets computed from the ORIGINAL input means it must
    // survive verbatim rather than being expanded a second time.
    const texts = mapOf(
      [1, 'see [Pasted text #2 +3 lines] inside'],
      [2, 'SHOULD NOT APPEAR'],
    )
    expect(expandPastedTextRefs('x [Pasted text #1] y', texts)).toBe(
      'x see [Pasted text #2 +3 lines] inside y',
    )
  })

  it('returns the input untouched when there are no refs', () => {
    expect(expandPastedTextRefs('plain text', mapOf([1, 'x']))).toBe('plain text')
  })

  it('resolves an explicit paste-kind entry', () => {
    const texts = mapOf([1, 'body', 'paste'])
    expect(expandPastedTextRefs('[Pasted text #1]', texts)).toBe('body')
  })
})

describe('expandPastedTextRefs kind matching', () => {
  it('does not resolve a quote label against a paste entry', () => {
    const texts = mapOf([1, 'paste body', 'paste'])
    expect(expandPastedTextRefs('[Quote #1]', texts)).toBe('[Quote #1]')
  })

  it('does not resolve a quote label against a kind-less (legacy paste) entry', () => {
    const texts = mapOf([1, 'legacy body'])
    expect(expandPastedTextRefs('[Quote #1]', texts)).toBe('[Quote #1]')
  })

  it('does not resolve a paste label against a quote entry', () => {
    const texts = mapOf([1, '> q', 'quote'])
    expect(expandPastedTextRefs('[Pasted text #1]', texts)).toBe('[Pasted text #1]')
  })
})

describe('expandPastedTextRefs opacity (paste content)', () => {
  it('never re-scans spliced paste content (a placeholder-looking string stays literal)', () => {
    const texts = mapOf([1, 'see [Pasted text #2] inside'], [2, 'SHOULD NOT APPEAR'])
    expect(expandPastedTextRefs('[Pasted text #1]', texts)).toBe('see [Pasted text #2] inside')
  })
})

describe('chipTrailingSpace', () => {
  it('appends one space at end-of-draft or before non-whitespace prose', () => {
    expect(chipTrailingSpace('')).toBe(' ')
    expect(chipTrailingSpace('prose')).toBe(' ')
  })

  it('appends nothing when the following text already starts with whitespace', () => {
    expect(chipTrailingSpace(' world')).toBe('')
    expect(chipTrailingSpace('\nmore')).toBe('')
    expect(chipTrailingSpace('\tmore')).toBe('')
  })
})

describe('normalizePastedText', () => {
  it('folds CRLF and bare CR down to LF', () => {
    expect(normalizePastedText('a\r\nb\rc')).toBe('a\nb\nc')
  })

  it('expands tabs to four spaces', () => {
    expect(normalizePastedText('a\tb')).toBe('a    b')
  })

  it('leaves already-normal text alone', () => {
    expect(normalizePastedText('a\nb')).toBe('a\nb')
  })

  it('reports the same line count before and after folding', () => {
    // The label is derived from the stored text, so folding must not change
    // the number the user sees.
    const raw = 'a\r\nb\r\nc'
    expect(getPastedTextRefNumLines(normalizePastedText(raw))).toBe(
      getPastedTextRefNumLines(raw),
    )
  })
})

describe('planPaste', () => {
  it('leaves a small paste uncollapsed and hands back the raw text', () => {
    expect(planPaste('one\ntwo')).toEqual({
      collapsed: false,
      normalized: 'one\ntwo',
      numLines: 1,
    })
  })

  it('marks a large paste as collapsing and counts its lines', () => {
    const big = 'x\n'.repeat(30)
    expect(planPaste(big)).toEqual({ collapsed: true, normalized: big, numLines: 30 })
  })

  it('normalizes for the caller even when it does not collapse', () => {
    // The caller stores/inserts `normalized`, so the `+N lines` label and the
    // stored body are always derived from the same string.
    expect(planPaste('a\r\nb')).toEqual({ collapsed: false, normalized: 'a\nb', numLines: 1 })
  })
})

describe('tokenize', () => {
  it('splits literal text from references', () => {
    expect(tokenize('hi [Pasted text #1 +2 lines] there')).toEqual([
      { kind: 'text', text: 'hi ' },
      { kind: 'ref', id: 1, label: '[Pasted text #1 +2 lines]' },
      { kind: 'text', text: ' there' },
    ])
  })

  it('yields one text token when there is no reference', () => {
    expect(tokenize('plain')).toEqual([{ kind: 'text', text: 'plain' }])
  })

  it('yields nothing for empty text', () => {
    expect(tokenize('')).toEqual([])
  })

  it('handles references at either end with no surrounding text', () => {
    expect(tokenize('[Pasted text #2]')).toEqual([
      { kind: 'ref', id: 2, label: '[Pasted text #2]' },
    ])
    expect(tokenize('[Pasted text #2]tail')).toEqual([
      { kind: 'ref', id: 2, label: '[Pasted text #2]' },
      { kind: 'text', text: 'tail' },
    ])
  })

  it('handles adjacent references with no text between them', () => {
    expect(tokenize('[Pasted text #1][Pasted text #2]')).toEqual([
      { kind: 'ref', id: 1, label: '[Pasted text #1]' },
      { kind: 'ref', id: 2, label: '[Pasted text #2]' },
    ])
  })

  it('treats an id-0 pseudo-reference as plain text, matching parseReferences', () => {
    expect(tokenize('[Pasted text #0]')).toEqual([
      { kind: 'text', text: '[Pasted text #0]' },
    ])
  })
})

describe('joinTokens', () => {
  // The editor round-trips through the DOM, so this has to hold exactly —
  // anything lossy here silently corrupts the composer contents.
  it('round-trips every shape of text', () => {
    const samples = [
      '',
      'plain',
      '[Pasted text #1]',
      'hi [Pasted text #1 +2 lines] there',
      'a[Pasted text #1]b',
      '[Pasted text #1][Pasted text #2]',
      'multi\nline [Pasted text #3 +9 lines]\ntail',
      '[Pasted text #0]',
    ]
    for (const text of samples) {
      expect(joinTokens(tokenize(text))).toBe(text)
    }
  })
})

describe('tokenize mentions', () => {
  it('splits a leading mention from the text that follows it', () => {
    expect(tokenize('@src/a.ts hi')).toEqual([
      { kind: 'mention', text: '@src/a.ts', path: 'src/a.ts', dir: false },
      { kind: 'text', text: ' hi' },
    ])
  })

  it('parses a quoted path with spaces and a directory marker', () => {
    expect(tokenize('see @"my dir/" now')).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'mention', text: '@"my dir/"', path: 'my dir', dir: true },
      { kind: 'text', text: ' now' },
    ])
  })

  it('keeps the raw matched text (identity) while normalizing path/dir', () => {
    // A hand-typed backslash path serializes verbatim (joinTokens identity);
    // only `path` is normalized. Canonicalization of the TEXT happens at pick
    // time via formatFileMention, not here.
    expect(tokenize('@src\\a.ts')).toEqual([
      { kind: 'mention', text: '@src\\a.ts', path: 'src/a.ts', dir: false },
    ])
  })

  it('chips a ranged mention against the base path, keeping the range readable', () => {
    // The chip's `path` is what a click opens, so it must NOT include `#L…`;
    // the visible token keeps the range, which is also what the server slices.
    expect(tokenize('@src/a.ts#L10-L20 ok')).toEqual([
      { kind: 'mention', text: '@src/a.ts#L10-L20', path: 'src/a.ts', dir: false },
      { kind: 'text', text: ' ok' },
    ])
  })

  it('does not match an @ without a preceding whitespace boundary', () => {
    expect(tokenize('email@x')).toEqual([{ kind: 'text', text: 'email@x' }])
  })

  it('does not match a bare @ with nothing after it', () => {
    expect(tokenize('@')).toEqual([{ kind: 'text', text: '@' }])
    expect(tokenize('hi @')).toEqual([{ kind: 'text', text: 'hi @' }])
  })

  it('chipifies prose mentions too (DSH parity, no path-shape constraint)', () => {
    expect(tokenize('@bob')).toEqual([
      { kind: 'mention', text: '@bob', path: 'bob', dir: false },
    ])
  })

  it('keeps action tokens out of the chip grammar (typed-only, server-rewritten)', () => {
    // `@agent:` / `@plugin:` would otherwise chipify as paths that do not
    // exist; they stay plain text for the send route (spec §5 typed-only).
    expect(tokenize('@agent:reviewer hi')).toEqual([{ kind: 'text', text: '@agent:reviewer hi' }])
    expect(tokenize('@plugin:quota-monitor hi')).toEqual([{ kind: 'text', text: '@plugin:quota-monitor hi' }])
  })

  it('interleaves mentions and paste-refs in document order', () => {
    expect(tokenize('@bob [Pasted text #1] @src/a.ts')).toEqual([
      { kind: 'mention', text: '@bob', path: 'bob', dir: false },
      { kind: 'text', text: ' ' },
      { kind: 'ref', id: 1, label: '[Pasted text #1]' },
      { kind: 'text', text: ' ' },
      { kind: 'mention', text: '@src/a.ts', path: 'src/a.ts', dir: false },
    ])
  })

  it('lets the earlier-starting token win an overlap (no double-count)', () => {
    // `@a[Pasted` is one unquoted mention run; the ref starting inside it is
    // swallowed, and the remainder stays literal text. Identity still holds.
    const text = '@a[Pasted text #1]'
    expect(joinTokens(tokenize(text))).toBe(text)
  })
})

describe('joinTokens mentions', () => {
  it('round-trips mixed mention + paste-ref text exactly', () => {
    const samples = [
      '@src/a.ts hi',
      '@bob [Pasted text #1] @src/a.ts',
      'see @"my dir/" now',
      '@src\\a.ts',
      'email@x',
      '@a[Pasted text #1]',
      '[Pasted text #1] @dir/ tail',
      '@"a b" @"c d"',
    ]
    for (const text of samples) {
      expect(joinTokens(tokenize(text))).toBe(text)
    }
  })
})

describe('shouldCollapsePaste', () => {
  it('collapses a paste that reaches the line threshold', () => {
    // The threshold is expressed in newlines — the same number the
    // `+N lines` label shows — so 15 newlines is 15 in the label.
    expect(shouldCollapsePaste('x\n'.repeat(PASTED_TEXT_COLLAPSE_LINES))).toBe(true)
  })

  it('leaves a paste one line under the threshold inline', () => {
    expect(shouldCollapsePaste('x\n'.repeat(PASTED_TEXT_COLLAPSE_LINES - 1))).toBe(false)
  })

  it('leaves a few short lines inline', () => {
    expect(shouldCollapsePaste('one\ntwo\nthree')).toBe(false)
  })

  it('collapses a single enormous line on character count alone', () => {
    // One line never trips the newline threshold, but a multi-hundred-KB
    // string in a controlled textarea is the case the cap exists for.
    expect(shouldCollapsePaste('x'.repeat(50_000))).toBe(true)
  })

  it('leaves a long-but-ordinary single line inline', () => {
    expect(shouldCollapsePaste('x'.repeat(1_000))).toBe(false)
  })
})

describe('tokenize session references', () => {
  const token = (id: string, label: string) => formatSessionMention({ id, label })

  it('splits a structured token into its own kind, not a file mention', () => {
    expect(tokenize(`see ${token('s1', 'Auth refactor')} now`)).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'session', text: token('s1', 'Auth refactor'), id: 's1', label: 'Auth refactor' },
      { kind: 'text', text: ' now' },
    ])
  })

  it('is lossless through joinTokens', () => {
    const text = `a ${token('s1', 'One')} b @src/x.ts ${token('s2', '[two] 100%')}`
    expect(joinTokens(tokenize(text))).toBe(text)
  })

  it('keeps a following file mention as a file mention', () => {
    const text = `${token('s1', 'One')} @src/a.ts`
    expect(tokenize(text).map((t) => t.kind)).toEqual(['session', 'text', 'mention'])
  })

  it('leaves an undecodable structured token as literal text', () => {
    expect(tokenize('x @[Bad](claude-session:%%%) y')).toEqual([
      { kind: 'text', text: 'x @[Bad](claude-session:%%%) y' },
    ])
  })
})

describe('tokenize inert material (phase 7.5)', () => {
  const sessionToken = (id: string, label: string) => formatSessionMention({ id, label })

  it('keeps a mention on a hand-typed quote line as literal text', () => {
    // The send path masks this line (spec §13.6), so the composer must not chip
    // a reference the model will never receive.
    expect(tokenize('> compare @src/a.ts to the old one')).toEqual([
      { kind: 'text', text: '> compare @src/a.ts to the old one' },
    ])
  })

  it('keeps a mention inside a fenced code block literal, and one after it a chip', () => {
    expect(tokenize('```\n> see @src/a.ts\n```\n@src/b.ts')).toEqual([
      { kind: 'text', text: '```\n> see @src/a.ts\n```\n' },
      { kind: 'mention', text: '@src/b.ts', path: 'src/b.ts', dir: false },
    ])
  })

  it('keeps a structured session reference inside a quote literal', () => {
    const token = sessionToken('s1', 'Auth refactor')
    expect(tokenize(`> see ${token}`)).toEqual([{ kind: 'text', text: `> see ${token}` }])
  })

  it('still chips host paste placeholders inside a fence (they are not references)', () => {
    expect(tokenize('```\n[Pasted text #2]\n```')).toEqual([
      { kind: 'text', text: '```\n' },
      { kind: 'ref', id: 2, label: '[Pasted text #2]' },
      { kind: 'text', text: '\n```' },
    ])
  })

  it('stays lossless through joinTokens', () => {
    const text = '> @src/a.ts\n\n```\n$pdf\n```\n'
    expect(joinTokens(tokenize(text))).toBe(text)
  })
})

