import { describe, it, expect } from 'vitest'
import { composeOutgoing } from './outgoing-text'
import { expandPastedTextRefs, type PastedTextMap } from './pastedText'

describe('composeOutgoing', () => {
  const expand = (text: string) => text.replace('[Pasted text #1]', 'THE BODY')

  it('returns the trimmed composer text as both text and full', () => {
    expect(composeOutgoing('  hello  ', expand)).toEqual({
      text: 'hello',
      full: 'hello',
    })
  })

  it('expands pasted-text references so no placeholder reaches the model', () => {
    const { text, full } = composeOutgoing('[Pasted text #1]', expand)
    expect(text).toBe('THE BODY')
    expect(full).toBe('THE BODY')
  })

  it('does not trim the pasted body itself', () => {
    // Trim happens before expansion, so the user's pasted text keeps its own
    // leading/trailing whitespace instead of being clipped at the edges.
    const texts = { 1: { id: 1, content: '  kept  ' } }
    const { text } = composeOutgoing('  [Pasted text #1]  ', (t) =>
      expandPastedTextRefs(t, texts),
    )
    expect(text).toBe('  kept  ')
  })

  it('passes /summarize through verbatim (legacy alias dropped)', () => {
    // The alias died with the app-side compact flow: /compact is the CLI's
    // native pass-through and /handoff is the app-side continuation flow —
    // neither claims /summarize. A stray /summarize reaching the model is
    // benign (the model just answers in-band); no rewrite keeps the composer
    // honest about what will actually be sent.
    const { text } = composeOutgoing('/summarize', expand)
    expect(text).toBe('/summarize')
  })

  it('passes /summarize with args through verbatim (no case-sensitive surprises)', () => {
    const { text } = composeOutgoing('/SUMMARIZE focus on the bug fix', expand)
    expect(text).toBe('/SUMMARIZE focus on the bug fix')
  })

  it('passes /summarize-x through verbatim', () => {
    const { text } = composeOutgoing('/summarize-x keep', expand)
    expect(text).toBe('/summarize-x keep')
  })

  it('passes /summarize through in the scheduled-send path too (same chokepoint)', () => {
    // The scheduled-send composition calls this same function — a deliberate
    // regression guard: whatever alias behavior exists must not live only in
    // Chat.send().
    const { full } = composeOutgoing(' /summarize  ', expand)
    expect(full).toBe('/summarize')
  })
})

describe('composeOutgoing quote placeholders', () => {
  const texts: PastedTextMap = {
    1: { id: 1, content: '  > kept  ', kind: 'quote' },
    2: { id: 2, content: '> q', kind: 'quote' },
  }
  const expand = (t: string) => expandPastedTextRefs(t, texts)

  it('expands a quote placeholder so no label reaches the model', () => {
    const { text, full } = composeOutgoing('[Quote #2]', expand)
    expect(text).toBe('> q')
    expect(full).toBe('> q')
  })

  it('does not trim the stored quote content', () => {
    // Trim happens before expansion; both placeholder kinds are inline opaque
    // labels, so the trim stops at the label's boundary and never reaches the
    // stored run's own leading/trailing whitespace.
    const { text } = composeOutgoing('  [Quote #1]  ', expand)
    expect(text).toBe('  > kept  ')
  })

  it('trims outer whitespace around a placeholder', () => {
    const { text } = composeOutgoing('\n\n[Quote #1]\n\n', expand)
    expect(text).toBe('  > kept  ')
  })

  it('enforces the Markdown line rules at splice time, not before', () => {
    // The placeholder is inline opaque text; the line-leading marker and the
    // blank-line isolation are added by the expansion itself.
    const { text } = composeOutgoing('prose [Quote #2] more', expand)
    expect(text).toBe('prose \n> q\n\n more')
  })

  it('leaves an unresolvable quote label verbatim', () => {
    const input = 'a [Quote #9] b'
    expect(composeOutgoing(input, expand)).toEqual({ text: input, full: input })
  })

  it('keeps a quoted file-handle string literal (no expansion path touches it)', () => {
    const input = '> [File "a.pdf" id=x size=3]\n\nafter'
    expect(composeOutgoing(input, expand)).toEqual({ text: input, full: input })
  })
})

describe('composeOutgoing opacity', () => {
  // Opacity lives in the SPLICE, not in quote-range detection: content spliced
  // in from the side map is never re-scanned, in either direction.
  const texts: PastedTextMap = {
    1: { id: 1, content: '> see [Pasted text #3]', kind: 'quote' },
    2: { id: 2, content: 'body with [Quote #4] literal' },
    3: { id: 3, content: 'SHOULD NOT APPEAR' },
    4: { id: 4, content: '> SHOULD NOT APPEAR', kind: 'quote' },
  }
  const expand = (t: string) => expandPastedTextRefs(t, texts)

  it('keeps a quoted paste-ref literal (never expanded)', () => {
    // The anti-goal: a `[Pasted text #N]`-shaped string INSIDE a stored quote
    // run is quoted prose, not a live reference — splicing paste content into
    // it would resurrect an attachment the user only quoted.
    const { text, full } = composeOutgoing('[Quote #1]', expand)
    expect(text).toBe('> see [Pasted text #3]')
    expect(full).toBe('> see [Pasted text #3]')
  })

  it('keeps a quote label inside a paste body literal (other direction)', () => {
    const { text, full } = composeOutgoing('[Pasted text #2]', expand)
    expect(text).toBe('body with [Quote #4] literal')
    expect(full).toBe('body with [Quote #4] literal')
  })

  it('expands live placeholders around the opaque content but not inside it', () => {
    const { text } = composeOutgoing('[Quote #1] and [Pasted text #2]', expand)
    expect(text).toBe('> see [Pasted text #3]\n\n and body with [Quote #4] literal')
  })

  it('treats a hand-typed placeholder in a hand-typed quote line as a live reference', () => {
    // Hand-typed `> …` lines are ordinary text now — they carry no opacity of
    // their own. A placeholder-shaped label the user typed (with a map entry)
    // resolves wherever it sits; only STORED content is opaque.
    const live = (t: string) => t.replaceAll('[Pasted text #1]', 'THE BODY')
    const { text } = composeOutgoing('[Pasted text #1]\n\n> [Pasted text #1]', live)
    expect(text).toBe('THE BODY\n\n> THE BODY')
  })
})
