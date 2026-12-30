import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { usePastedTexts } from './usePastedTexts'

describe('usePastedTexts — quote comments', () => {
  it('stores a comment with add(), expands it, and clears it with setComment()', () => {
    const onChange = vi.fn()
    const { result } = renderHook(() => usePastedTexts({}, onChange))
    let id = 0
    act(() => {
      id = result.current.add('> q', 'quote', ' why ')
    })
    expect(result.current.commentOf(id)).toBe('why')
    expect(result.current.expand(`[Quote #${id}]`)).toBe('> q\n\nwhy')
    expect(result.current.snapshot()[id]?.comment).toBe('why')

    const before = result.current.revision
    act(() => {
      result.current.setComment(id, '  ')
    })
    expect(result.current.commentOf(id)).toBeUndefined()
    expect(result.current.snapshot()[id]?.comment).toBeUndefined()
    expect(result.current.expand(`[Quote #${id}]`)).toBe('> q')
    expect(result.current.revision).toBe(before + 1)
    expect(onChange).toHaveBeenCalled()
  })

  it('ignores a comment on paste entries and keeps a plain quote comment-less', () => {
    const { result } = renderHook(() => usePastedTexts())
    let pasteId = 0
    let quoteId = 0
    act(() => {
      pasteId = result.current.add('pasted', 'paste', 'ignored')
      quoteId = result.current.add('> q', 'quote')
    })
    expect(result.current.snapshot()[pasteId]?.comment).toBeUndefined()
    expect(result.current.commentOf(quoteId)).toBeUndefined()
    act(() => {
      result.current.setComment(pasteId, 'nope')
    })
    expect(result.current.snapshot()[pasteId]?.comment).toBeUndefined()
  })
})
