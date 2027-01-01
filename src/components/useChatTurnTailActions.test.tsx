import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { SdkMessage } from '../types'
import { useChatTurnTailActions } from './useChatTurnTailActions'

const assistant = {
  type: 'assistant',
  uuid: 'a1',
  message: { role: 'assistant', content: [{ type: 'text', text: 'hello world' }] },
} as unknown as SdkMessage
const earlier = {
  type: 'assistant',
  uuid: 'a0',
  message: { role: 'assistant', content: [{ type: 'text', text: 'earlier' }] },
} as unknown as SdkMessage
const failedResult = {
  type: 'result',
  uuid: 'r1',
  subtype: 'error_during_execution',
  is_error: true,
} as unknown as SdkMessage

describe('useChatTurnTailActions', () => {
  it('looks up copy text for a turn and forks the selected anchor', () => {
    const onForkFromAnchor = vi.fn()
    const { result } = renderHook(() => useChatTurnTailActions({
      sessionId: 's1',
      fullMessages: [assistant],
      discardAnchors: new Map(),
      onForkFromAnchor,
    }))

    expect(result.current.copyTextForTurn('a1')).toBe('hello world')
    expect(result.current.copyTextForTurn('missing')).toBeNull()
    result.current.handleForkTurn('a1')
    expect(onForkFromAnchor).toHaveBeenCalledWith('s1', 'a1')
  })

  it('degrades failed turns to the newest safe completed anchor before the result', () => {
    const { result } = renderHook(() => useChatTurnTailActions({
      sessionId: 's1',
      fullMessages: [earlier, assistant, failedResult],
      discardAnchors: new Map([['a0', 'preview'], ['a1', 'preview']]),
    }))

    expect(result.current.resolveTailForkAnchor(failedResult, 'a1')).toEqual({
      anchorUuid: 'a1',
      isTurnEnd: false,
    })
    expect(result.current.resolveTailForkAnchor({ ...failedResult, uuid: 'later' }, 'a1')).toEqual({
      anchorUuid: 'a1',
      isTurnEnd: false,
    })
  })
})
