import { describe, it, expect, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { usePastedTexts } from './usePastedTexts'

describe('usePastedTexts', () => {
  it('stores content under ids that increase from 1', () => {
    const { result } = renderHook(() => usePastedTexts())
    let first = 0
    let second = 0
    act(() => {
      first = result.current.add('first body')
      second = result.current.add('second body')
    })
    expect(first).toBe(1)
    expect(second).toBe(2)
    expect(result.current.expand(`[Pasted text #${first}]`)).toBe('first body')
    expect(result.current.expand(`[Pasted text #${second}]`)).toBe('second body')
  })

  it('expands using content added earlier in the same act', () => {
    // Mirrors the real write path: a paste stores its body and immediately
    // needs it expanded for the draft, before React re-renders.
    const { result } = renderHook(() => usePastedTexts())
    let expanded = ''
    act(() => {
      const id = result.current.add('the pasted body')
      expanded = result.current.expand(`[Pasted text #${id} +3 lines]`)
    })
    expect(expanded).toBe('the pasted body')
  })

  it('leaves an unresolvable reference verbatim', () => {
    const { result } = renderHook(() => usePastedTexts())
    expect(result.current.expand('a [Pasted text #7] b')).toBe('a [Pasted text #7] b')
  })

  // Regression guard for the orphan sweep that used to live in Chat: any edit
  // that made the reference stop matching — history browse, undo/redo, a
  // keystroke inside the token — permanently destroyed the body. A body has to
  // outlive the text that pointed at it.
  it('keeps a body while its reference is absent from the text', () => {
    const { result } = renderHook(() => usePastedTexts())
    let id = 0
    act(() => {
      id = result.current.add('the pasted body')
    })

    expect(result.current.expand('unrelated text')).toBe('unrelated text')

    expect(result.current.expand(`[Pasted text #${id}]`)).toBe('the pasted body')
  })

  it('keeps a body when the reference is mangled rather than deleted', () => {
    const { result } = renderHook(() => usePastedTexts())
    let id = 0
    act(() => {
      id = result.current.add('the pasted body')
    })

    // A stray keystroke inside the token — no longer a reference at all.
    expect(result.current.expand('[ Pasted text #1]')).toBe('[ Pasted text #1]')

    expect(result.current.expand(`[Pasted text #${id}]`)).toBe('the pasted body')
  })
})

describe('usePastedTexts quote kind', () => {
  it('stores a quote body and expands its placeholder with the line guards', () => {
    const { result } = renderHook(() => usePastedTexts())
    let id = 0
    act(() => {
      id = result.current.add('> q', 'quote')
    })
    expect(id).toBe(1)
    expect(result.current.expand(`[Quote #${id}]`)).toBe('> q')
    expect(result.current.expand(`prose [Quote #${id}] more`)).toBe('prose \n> q\n\n more')
  })

  it('shares one id counter across both kinds', () => {
    const { result } = renderHook(() => usePastedTexts())
    let paste = 0
    let quote = 0
    let paste2 = 0
    act(() => {
      paste = result.current.add('pasted body')
      quote = result.current.add('> q', 'quote')
      paste2 = result.current.add('second paste')
    })
    expect([paste, quote, paste2]).toEqual([1, 2, 3])
    expect(result.current.expand(`[Pasted text #${paste}]`)).toBe('pasted body')
    expect(result.current.expand(`[Quote #${quote}]`)).toBe('> q')
    expect(result.current.expand(`[Pasted text #${paste2}]`)).toBe('second paste')
  })

  it('does not resolve a quote label against a paste entry (kind mismatch)', () => {
    const { result } = renderHook(() => usePastedTexts())
    let id = 0
    act(() => {
      id = result.current.add('pasted body')
    })
    expect(result.current.expand(`[Quote #${id}]`)).toBe(`[Quote #${id}]`)
  })

  it('does not resolve a paste label against a quote entry (kind mismatch)', () => {
    const { result } = renderHook(() => usePastedTexts())
    let id = 0
    act(() => {
      id = result.current.add('> q', 'quote')
    })
    expect(result.current.expand(`[Pasted text #${id}]`)).toBe(`[Pasted text #${id}]`)
  })

  it('reports the whole map with the kind tag whenever a quote is added', () => {
    const onBodiesChange = vi.fn()
    const { result } = renderHook(() => usePastedTexts({}, onBodiesChange))
    act(() => {
      result.current.add('> q', 'quote')
    })
    expect(onBodiesChange).toHaveBeenCalledWith({ 1: { id: 1, content: '> q', kind: 'quote' } })
  })
})

describe('usePastedTexts contentOf', () => {
  it('returns the stored body for either kind, undefined for unknown ids', () => {
    const { result } = renderHook(() => usePastedTexts())
    act(() => {
      result.current.add('pasted body')
      result.current.add('> q', 'quote')
    })
    expect(result.current.contentOf(1)).toBe('pasted body')
    expect(result.current.contentOf(2)).toBe('> q')
    expect(result.current.contentOf(9)).toBeUndefined()
  })

  it('with a kind filter, an entry of the other kind resolves to undefined', () => {
    const { result } = renderHook(() => usePastedTexts())
    act(() => {
      result.current.add('pasted body')
      result.current.add('> q', 'quote')
    })
    // A hand-typed [Quote #1] colliding with paste id 1 must not display or
    // copy the paste body — send ships such a label verbatim.
    expect(result.current.contentOf(1, 'quote')).toBeUndefined()
    expect(result.current.contentOf(2, 'quote')).toBe('> q')
    expect(result.current.contentOf(2, 'paste')).toBeUndefined()
    expect(result.current.contentOf(1, 'paste')).toBe('pasted body')
  })

  it('reads content added earlier in the same act (ref-backed, not a closure)', () => {
    const { result } = renderHook(() => usePastedTexts())
    let read: string | undefined
    act(() => {
      const id = result.current.add('> fresh', 'quote')
      read = result.current.contentOf(id)
    })
    expect(read).toBe('> fresh')
  })

  it('reads restored draft bodies', () => {
    const { result } = renderHook(() =>
      usePastedTexts({ 4: { id: 4, content: '> restored', kind: 'quote' } }),
    )
    expect(result.current.contentOf(4)).toBe('> restored')
  })

  it('keeps the api object and its callbacks stable across renders', () => {
    const { result, rerender } = renderHook(() => usePastedTexts())
    const first = result.current
    act(() => {
      result.current.add('body')
    })
    rerender()
    expect(result.current).toBe(first)
    expect(result.current.expand).toBe(first.expand)
    expect(result.current.contentOf).toBe(first.contentOf)
  })
})

describe('usePastedTexts draft restore', () => {
  it('expands references restored from a draft', () => {
    const { result } = renderHook(() =>
      usePastedTexts({ 4: { id: 4, content: 'restored body' } }),
    )
    expect(result.current.expand('[Pasted text #4 +1 lines]')).toBe('restored body')
  })

  it('treats a kind-less restored entry as paste (legacy drafts)', () => {
    // Bodies persisted before quotes joined the map carry no kind tag; they
    // must keep resolving for paste labels — and NOT for quote labels.
    const { result } = renderHook(() =>
      usePastedTexts({ 4: { id: 4, content: 'restored body' } }),
    )
    expect(result.current.expand('[Pasted text #4]')).toBe('restored body')
    expect(result.current.expand('[Quote #4]')).toBe('[Quote #4]')
  })

  it('expands quote references restored from a draft', () => {
    const { result } = renderHook(() =>
      usePastedTexts({ 2: { id: 2, content: '> restored run', kind: 'quote' } }),
    )
    expect(result.current.expand('[Quote #2]')).toBe('> restored run')
  })

  it('allocates new ids past the restored ones', () => {
    // Reusing a restored id would make an existing reference in the composer
    // resolve to whatever is pasted next.
    const onBodiesChange = vi.fn()
    const { result } = renderHook(() =>
      usePastedTexts({ 4: { id: 4, content: 'old body' } }, onBodiesChange),
    )
    let id = 0
    act(() => {
      id = result.current.add('new body')
    })
    expect(id).toBe(5)
    expect(result.current.expand('[Pasted text #4]')).toBe('old body')
    expect(result.current.expand(`[Pasted text #${id}]`)).toBe('new body')
  })

  it('reports the whole map whenever a body is added', () => {
    const onBodiesChange = vi.fn()
    const { result } = renderHook(() => usePastedTexts({}, onBodiesChange))
    act(() => {
      result.current.add('body')
    })
    expect(onBodiesChange).toHaveBeenCalledWith({ 1: { id: 1, content: 'body', kind: 'paste' } })
  })
})
