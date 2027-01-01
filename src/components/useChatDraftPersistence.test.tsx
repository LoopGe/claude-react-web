import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DRAFT_KEY_PREFIX, DRAFT_WRITE_DEBOUNCE_MS } from '../constants/storageKeys'
import { readSession } from '../storage/access'
import { writeDraft } from './chat-drafts'
import { useChatDraftPersistence } from './useChatDraftPersistence'

const ids: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const id of ids.splice(0)) writeDraft(id, '')
  sessionStorage.clear()
})

function id(name: string): string {
  const value = `draft-hook-${name}-${Date.now()}-${Math.random()}`
  ids.push(value)
  return value
}

describe('useChatDraftPersistence', () => {
  it('restores the stored draft, debounces writes, and clears immediately', () => {
    const sessionId = id('debounce')
    writeDraft(sessionId, 'hello')
    const { result, unmount } = renderHook(() => useChatDraftPersistence(sessionId))
    expect(result.current.input).toBe('hello')

    vi.useFakeTimers()
    act(() => result.current.setInput('typed'))
    expect(result.current.input).toBe('typed')
    expect(readSession(DRAFT_KEY_PREFIX + sessionId)).toBe('hello')

    act(() => vi.advanceTimersByTime(DRAFT_WRITE_DEBOUNCE_MS))
    expect(readSession(DRAFT_KEY_PREFIX + sessionId)).toBe('typed')

    act(() => result.current.setInput(''))
    expect(result.current.input).toBe('')
    expect(readSession(DRAFT_KEY_PREFIX + sessionId)).toBeNull()
    unmount()
  })

  it('flushes a pending debounced value on unmount', () => {
    const sessionId = id('unmount')
    const { result, unmount } = renderHook(() => useChatDraftPersistence(sessionId))
    vi.useFakeTimers()
    act(() => result.current.setInput('pending'))
    expect(readSession(DRAFT_KEY_PREFIX + sessionId)).toBeNull()
    unmount()
    expect(readSession(DRAFT_KEY_PREFIX + sessionId)).toBe('pending')
  })
})
