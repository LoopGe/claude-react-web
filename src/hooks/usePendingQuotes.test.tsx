import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { usePendingQuotes } from './usePendingQuotes'
import { PROMPT_COMMENTS_MAX } from '../../shared/prompt-comments'

describe('usePendingQuotes', () => {
  it('adds cards with comments, edits comments, removes and clears', () => {
    const onChange = vi.fn()
    const { result } = renderHook(() => usePendingQuotes([], onChange))
    let key = 0
    act(() => {
      key = result.current.add('  quoted  ', ' why ') ?? 0
    })
    expect(result.current.quotes).toEqual([{ key, text: 'quoted', comment: 'why' }])
    act(() => {
      result.current.setComment(key, '   ')
    })
    expect(result.current.quotes).toEqual([{ key, text: 'quoted' }])
    act(() => {
      result.current.setComment(key, 'changed')
    })
    expect(result.current.quotes[0]?.comment).toBe('changed')
    act(() => {
      result.current.remove(key)
    })
    expect(result.current.quotes).toEqual([])
    act(() => {
      result.current.add('another')
    })
    act(() => {
      result.current.clear()
    })
    expect(result.current.quotes).toEqual([])
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  it('ignores empty text and enforces the per-message cap', () => {
    const { result } = renderHook(() => usePendingQuotes())
    expect(result.current.add('   ')).toBeNull()
    for (let i = 0; i < PROMPT_COMMENTS_MAX; i++) {
      act(() => {
        result.current.add(`q${i}`)
      })
    }
    expect(result.current.quotes).toHaveLength(PROMPT_COMMENTS_MAX)
    let overflow: number | null = 0
    act(() => {
      overflow = result.current.add('one more')
    })
    expect(overflow).toBeNull()
  })

  it('consumes only the given keys, leaving cards added meanwhile', () => {
    const { result } = renderHook(() => usePendingQuotes())
    let a = 0
    let b = 0
    act(() => {
      a = result.current.add('first') ?? 0
      b = result.current.add('second') ?? 0
    })
    act(() => {
      result.current.consume([a])
      result.current.add('during-flight')
    })
    expect(result.current.quotes.map((q) => q.text)).toEqual(['second', 'during-flight'])
    act(() => {
      result.current.consume([b, 999])
    })
    expect(result.current.quotes.map((q) => q.text)).toEqual(['during-flight'])
    act(() => {
      result.current.consume([])
    })
    expect(result.current.quotes.map((q) => q.text)).toEqual(['during-flight'])
  })

  it('continues keys past restored cards', () => {
    const { result } = renderHook(() => usePendingQuotes([{ key: 4, text: 'restored' }]))
    let key: number | null = 0
    act(() => {
      key = result.current.add('new')
    })
    expect(key).toBe(5)
  })
})
