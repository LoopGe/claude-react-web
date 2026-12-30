import { describe, it, expect } from 'vitest'
import {
  PASTED_TEXT_COLLAPSE_LINES,
  chipTrailingSpace,
  expandPastedTextRefs,
  formatPastedTextRef,
  formatQuoteRef,
  getPastedTextRefNumLines,
  isLineTerminator,
  joinTokens,
  normalizePastedText,
  parseQuoteReferences,
  parseReferences,
  planPaste,
  shouldCollapsePaste,
  substituteQuoteRefs,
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

describe('formatQuoteRef', () => {
  it('renders the placeholder label for an id', () => {
    expect(formatQuoteRef(1)).toBe('[Quote #1]')
    expect(formatQuoteRef(42)).toBe('[Quote #42]')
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

describe('expandPastedTextRefs quote splices', () => {
  const quoteMap = mapOf([1, '> q', 'quote'])

  it('replaces a lone quote placeholder with its stored run', () => {
    expect(expandPastedTextRefs('[Quote #1]', quoteMap)).toBe('> q')
  })

  it('adds a leading break and a blank line for a mid-line placeholder', () => {
    // Neither neighbour is a line break: the run needs a line-leading marker
    // AND blank-line isolation from the following prose. The original spaces
    // around the placeholder are ordinary text and stay.
    expect(expandPastedTextRefs('before [Quote #1] after', quoteMap)).toBe(
      'before \n> q\n\n after',
    )
  })

  it('adds no leading break at the very start, but isolates following prose', () => {
    expect(expandPastedTextRefs('[Quote #1] after', quoteMap)).toBe('> q\n\n after')
  })

  it('adds a leading break at the end of prose, and nothing after', () => {
    expect(expandPastedTextRefs('before [Quote #1]', quoteMap)).toBe('before \n> q')
  })

  it('adds no leading break when the preceding text already ends in a break', () => {
    expect(expandPastedTextRefs('prose\n[Quote #1]', quoteMap)).toBe('prose\n> q')
  })

  it('adds one more break when the following text starts with a single break', () => {
    // Markdown's lazy continuation would absorb the next prose line into the
    // quote with only one break — the splice upgrades it to a blank line.
    expect(expandPastedTextRefs('[Quote #1]\nprose', quoteMap)).toBe('> q\n\nprose')
  })

  it('appends one break unconditionally when the suffix starts with a break', () => {
    // The guard keys on the FIRST suffix character only; an existing blank
    // line still gets its one extra break (the run keeps its trailing break).
    expect(expandPastedTextRefs('[Quote #1]\n\nprose', quoteMap)).toBe('> q\n\n\nprose')
  })

  it('treats a lone CR as a line boundary on both sides', () => {
    expect(expandPastedTextRefs('prose\r[Quote #1]\rmore', quoteMap)).toBe(
      'prose\r> q\n\rmore',
    )
  })

  it('treats U+2028/U+2029 as line boundaries', () => {
    const ls = String.fromCharCode(0x2028)
    const ps = String.fromCharCode(0x2029)
    expect(expandPastedTextRefs(`prose${ls}[Quote #1]${ps}more`, quoteMap)).toBe(
      `prose${ls}> q\n${ps}more`,
    )
  })

  it('expands several quote placeholders in one reverse pass', () => {
    const texts = mapOf([1, '> a', 'quote'], [2, '> b', 'quote'])
    expect(expandPastedTextRefs('[Quote #1] mid [Quote #2]', texts)).toBe(
      '> a\n\n mid \n> b',
    )
  })

  it('expands both placeholder kinds in one pass', () => {
    const texts = mapOf([1, 'AAA'], [2, '> q', 'quote'])
    expect(expandPastedTextRefs('[Pasted text #1] and [Quote #2]', texts)).toBe(
      'AAA and \n> q',
    )
  })

  it('reads the line guards from the ORIGINAL input neighbours, not the expanded text', () => {
    // The paste body ends in '\n', but the quote's ORIGINAL preceding char is
    // ']' — so the leading break is still added (guards never re-read spliced
    // content).
    const texts = mapOf([1, 'ends\n'], [2, '> q', 'quote'])
    expect(expandPastedTextRefs('[Pasted text #1][Quote #2]', texts)).toBe('ends\n\n> q')
  })

  it('leaves a quote placeholder verbatim when its content is missing', () => {
    expect(expandPastedTextRefs('x [Quote #9] y', {})).toBe('x [Quote #9] y')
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

describe('expandPastedTextRefs opacity (both directions)', () => {
  it('keeps a paste-ref literal inside spliced quote content', () => {
    // A quoted `[Pasted text #N]` is quoted prose, not a live reference —
    // expanding it would resurrect an attachment the user only quoted.
    const texts = mapOf(
      [1, '> see [Pasted text #2]', 'quote'],
      [2, 'SHOULD NOT APPEAR'],
    )
    expect(expandPastedTextRefs('[Quote #1]', texts)).toBe('> see [Pasted text #2]')
  })

  it('keeps a quote label literal inside spliced paste content', () => {
    const texts = mapOf(
      [1, 'see [Quote #2] inside'],
      [2, '> SHOULD NOT APPEAR', 'quote'],
    )
    expect(expandPastedTextRefs('[Pasted text #1]', texts)).toBe('see [Quote #2] inside')
  })

  it('never re-scans spliced content even when both kinds are live in the input', () => {
    const texts = mapOf(
      [1, '> literal [Pasted text #3]', 'quote'],
      [2, 'body'],
      [3, 'SHOULD NOT APPEAR'],
    )
    expect(expandPastedTextRefs('[Quote #1] and [Pasted text #2]', texts)).toBe(
      '> literal [Pasted text #3]\n\n and body',
    )
  })
})

describe('substituteQuoteRefs', () => {
  it('replaces a quote label with its content WITHOUT line guards (clipboard path)', () => {
    expect(substituteQuoteRefs('prose [Quote #1] more', () => '> q')).toBe(
      'prose > q more',
    )
  })

  it('replaces every quote label in one reverse pass', () => {
    const bodies: Record<number, string> = { 1: '> a', 2: '> b' }
    expect(substituteQuoteRefs('[Quote #1] and [Quote #2]', (id) => bodies[id])).toBe(
      '> a and > b',
    )
  })

  it('leaves an unresolvable label verbatim', () => {
    expect(substituteQuoteRefs('x [Quote #9] y', () => undefined)).toBe('x [Quote #9] y')
  })

  it('never re-scans substituted content (opacity)', () => {
    const bodies: Record<number, string> = { 1: '> see [Quote #2]', 2: 'NO' }
    expect(substituteQuoteRefs('[Quote #1]', (id) => bodies[id])).toBe(
      '> see [Quote #2]',
    )
  })

  it('does not touch paste placeholders', () => {
    expect(substituteQuoteRefs('[Pasted text #1]', () => 'X')).toBe('[Pasted text #1]')
  })

  it('returns plain text untouched', () => {
    expect(substituteQuoteRefs('plain', () => 'X')).toBe('plain')
  })

  it('returns the text unchanged with no resolver (host without a quote map)', () => {
    expect(substituteQuoteRefs('prose [Quote #1] more')).toBe('prose [Quote #1] more')
  })
})

describe('chipTrailingSpace (shared by quote and paste chip insertion)', () => {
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

describe('isLineTerminator', () => {
  it('accepts exactly the JS line-terminator set', () => {
    for (const ch of ['\n', '\r', String.fromCharCode(0x2028), String.fromCharCode(0x2029)]) {
      expect(isLineTerminator(ch)).toBe(true)
    }
  })

  it('rejects other whitespace and ordinary characters', () => {
    for (const ch of [' ', '\t', '\v', '\f', 'a', '>']) {
      expect(isLineTerminator(ch)).toBe(false)
    }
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

describe('tokenize quotes', () => {
  it('recognizes a quote placeholder as ONE quote token carrying id + label', () => {
    expect(tokenize('[Quote #1]')).toEqual([{ kind: 'quote', id: 1, label: '[Quote #1]' }])
  })

  it('splits literal text from a quote placeholder', () => {
    expect(tokenize('hi [Quote #2] there')).toEqual([
      { kind: 'text', text: 'hi ' },
      { kind: 'quote', id: 2, label: '[Quote #2]' },
      { kind: 'text', text: ' there' },
    ])
  })

  it('handles adjacent quote and paste placeholders with no text between', () => {
    expect(tokenize('[Quote #1][Pasted text #2]')).toEqual([
      { kind: 'quote', id: 1, label: '[Quote #1]' },
      { kind: 'ref', id: 2, label: '[Pasted text #2]' },
    ])
  })

  it('places no line constraints on the placeholder (inline opaque token)', () => {
    // Mid-line, abutting prose — the Markdown line rules live at expansion
    // time, so the value carries the label verbatim wherever it sits.
    expect(tokenize('a[Quote #1]b')).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'quote', id: 1, label: '[Quote #1]' },
      { kind: 'text', text: 'b' },
    ])
  })

  it('treats an id-0 pseudo-placeholder as plain text, matching parseQuoteReferences', () => {
    expect(tokenize('[Quote #0]')).toEqual([{ kind: 'text', text: '[Quote #0]' }])
  })

  it('interleaves mentions and quote placeholders in document order', () => {
    expect(tokenize('@bob [Quote #1] @src/a.ts')).toEqual([
      { kind: 'mention', text: '@bob', path: 'bob', dir: false },
      { kind: 'text', text: ' ' },
      { kind: 'quote', id: 1, label: '[Quote #1]' },
      { kind: 'text', text: ' ' },
      { kind: 'mention', text: '@src/a.ts', path: 'src/a.ts', dir: false },
    ])
  })

  // Hand-typed blockquote lines are ordinary text now — the composer no
  // longer chipifies them; only the placeholder grammar produces quote tokens.
  it('leaves a hand-typed line-leading run as ordinary text', () => {
    expect(tokenize('> hello')).toEqual([{ kind: 'text', text: '> hello' }])
    expect(tokenize('> a\n> b\n> c')).toEqual([{ kind: 'text', text: '> a\n> b\n> c' }])
    expect(tokenize('prose\n> quote')).toEqual([{ kind: 'text', text: 'prose\n> quote' }])
  })

  it('leaves nested markers, missing spaces and indentation as ordinary text', () => {
    expect(tokenize('> outer\n>> inner')).toEqual([
      { kind: 'text', text: '> outer\n>> inner' },
    ])
    expect(tokenize('>hello')).toEqual([{ kind: 'text', text: '>hello' }])
    expect(tokenize('  > hi')).toEqual([{ kind: 'text', text: '  > hi' }])
  })
})

describe('joinTokens quotes', () => {
  // The load-bearing invariant: placeholder tokens + faithful join reproduce
  // the source for every shape, so the DOM editor never corrupts the composer.
  it('round-trips every pinned quote shape exactly', () => {
    const samples = [
      '[Quote #1]', // lone placeholder
      'hi [Quote #1] there', // surrounded by prose
      'a[Quote #1]b', // mid-line, no separators
      '[Quote #1][Quote #2]', // adjacent placeholders
      '[Quote #1][Pasted text #2]', // mixed kinds
      'prose\n[Quote #1]\nmore', // breaks carried by the text tokens
      '[Quote #0]', // id-0 pseudo-placeholder stays text
      '> hello', // hand-typed run is ordinary text
      '> a\n> b\n> c',
      'prose\n> quote',
      '> a\r\n> b', // CRLF run
      'prose' + String.fromCharCode(0x2028) + '> q', // unicode line boundary
      '> [Pasted text #1]', // live ref inside a hand-typed run
      '@bob\n[Quote #1]\n\ntail', // mention + placeholder + prose interleave
    ]
    for (const text of samples) {
      expect(joinTokens(tokenize(text))).toBe(text)
    }
  })

  // Every kind concatenates VERBATIM — the quote's Markdown line rules are
  // enforced at expansion time (expandPastedTextRefs), never here, so a
  // placeholder abutting prose adds no separators the live DOM lacks.
  it('concatenates a composed quote placeholder verbatim (no leading break)', () => {
    expect(
      joinTokens([
        { kind: 'text', text: 'prose' },
        { kind: 'quote', id: 1, label: '[Quote #1]' },
      ]),
    ).toBe('prose[Quote #1]')
  })

  it('concatenates a composed quote placeholder verbatim (no trailing blank line)', () => {
    expect(
      joinTokens([
        { kind: 'quote', id: 1, label: '[Quote #1]' },
        { kind: 'text', text: 'prose' },
      ]),
    ).toBe('[Quote #1]prose')
  })

  it('adds no separators around a mid-line composed placeholder', () => {
    expect(
      joinTokens([
        { kind: 'text', text: 'prose' },
        { kind: 'quote', id: 1, label: '[Quote #1]' },
        { kind: 'text', text: 'more' },
      ]),
    ).toBe('prose[Quote #1]more')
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

  it('still chips host placeholders inside a fence (they are not references)', () => {
    expect(tokenize('```\n[Quote #1][Pasted text #2]\n```')).toEqual([
      { kind: 'text', text: '```\n' },
      { kind: 'quote', id: 1, label: '[Quote #1]' },
      { kind: 'ref', id: 2, label: '[Pasted text #2]' },
      { kind: 'text', text: '\n```' },
    ])
  })

  it('stays lossless through joinTokens', () => {
    const text = '> @src/a.ts\n\n```\n$pdf\n```\n'
    expect(joinTokens(tokenize(text))).toBe(text)
  })
})

describe('quote comments (side-map comment field)', () => {
  const withComment = (comment?: string): PastedTextMap => ({
    1: { id: 1, content: '> q', kind: 'quote', ...(comment !== undefined ? { comment } : {}) },
  })

  it('expands a quote comment after one blank line, outside the quote run', () => {
    expect(expandPastedTextRefs('[Quote #1]', withComment('why this?'))).toBe('> q\n\nwhy this?')
  })

  it('isolates the comment from following prose with the usual trail rule', () => {
    expect(expandPastedTextRefs('[Quote #1] after', withComment('why'))).toBe('> q\n\nwhy\n\n after')
    expect(expandPastedTextRefs('prose\n[Quote #1]', withComment('why'))).toBe('prose\n> q\n\nwhy')
  })

  it('ignores a whitespace-only comment and never expands refs inside it', () => {
    expect(expandPastedTextRefs('[Quote #1]', withComment('   '))).toBe('> q')
    const texts: PastedTextMap = {
      1: { id: 1, content: '> q', kind: 'quote', comment: 'see [Quote #2]' },
      2: { id: 2, content: '> SHOULD NOT APPEAR', kind: 'quote' },
    }
    expect(expandPastedTextRefs('[Quote #1]', texts)).toBe('> q\n\nsee [Quote #2]')
    expect(expandPastedTextRefs('[Quote #1] and [Quote #2]', {
      1: texts[1]!,
      2: { id: 2, content: '> second', kind: 'quote' },
    })).toBe('> q\n\nsee [Quote #2]\n\n and \n> second')
  })

  it('copies the comment with the quote in substituteQuoteRefs', () => {
    const map = withComment('why')
    expect(substituteQuoteRefs('x [Quote #1] y', (id) => map[id]?.content, (id) => map[id]?.comment)).toBe(
      'x > q\n\nwhy y',
    )
    expect(substituteQuoteRefs('x [Quote #1] y', (id) => map[id]?.content)).toBe('x > q y')
  })
})
