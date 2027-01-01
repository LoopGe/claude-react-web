import { describe, expect, it } from 'vitest'
import type { ThinkingSetting } from '../types'
import {
  isThinkingDisplaySwitchable,
  preserveThinkingDisplay,
  sameThinkingSetting,
  thinkingDisplayOf,
  withThinkingDisplay,
  withoutThinkingDisplay,
} from './chat-panel-settings'

describe('chat panel thinking setting helpers', () => {
  it('extracts and changes display only for non-disabled thinking', () => {
    expect(thinkingDisplayOf(undefined)).toBeUndefined()
    expect(thinkingDisplayOf({ type: 'disabled' })).toBeUndefined()
    expect(thinkingDisplayOf({ type: 'adaptive', display: 'summarized' })).toBe('summarized')

    expect(withThinkingDisplay({ type: 'disabled' }, 'summarized')).toEqual({ type: 'disabled' })
    expect(withThinkingDisplay({ type: 'adaptive' }, 'summarized')).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(withThinkingDisplay({ type: 'enabled', budgetTokens: 4096 }, 'omitted')).toEqual({
      type: 'enabled',
      budgetTokens: 4096,
      display: 'omitted',
    })
    expect(withoutThinkingDisplay({ type: 'adaptive', display: 'highlights' })).toEqual({ type: 'adaptive' })
    expect(withoutThinkingDisplay({ type: 'enabled', budgetTokens: 8192, display: 'omitted' })).toEqual({
      type: 'enabled',
      budgetTokens: 8192,
    })
  })

  it('preserves the current display across a budget/type change but never onto disabled', () => {
    expect(preserveThinkingDisplay({ type: 'enabled', budgetTokens: 8192 }, 'summarized')).toEqual({
      type: 'enabled',
      budgetTokens: 8192,
      display: 'summarized',
    })
    expect(preserveThinkingDisplay({ type: 'adaptive', display: 'omitted' }, 'summarized')).toEqual({
      type: 'adaptive',
      display: 'omitted',
    })
    expect(preserveThinkingDisplay({ type: 'disabled' }, 'summarized')).toEqual({ type: 'disabled' })
  })

  it('recognizes semantic no-op thinking commits', () => {
    const enabled: ThinkingSetting = { type: 'enabled', budgetTokens: 4096, display: 'summarized' }
    expect(sameThinkingSetting(undefined, enabled)).toBe(false)
    expect(sameThinkingSetting(enabled, { ...enabled })).toBe(true)
    expect(sameThinkingSetting(enabled, { ...enabled, display: 'omitted' })).toBe(false)
    expect(sameThinkingSetting(enabled, { type: 'enabled', budgetTokens: 8192, display: 'summarized' }))
      .toBe(false)
    expect(sameThinkingSetting({ type: 'adaptive' }, { type: 'adaptive' })).toBe(true)
    expect(sameThinkingSetting({ type: 'disabled' }, { type: 'disabled' })).toBe(true)
    expect(sameThinkingSetting(enabled, { type: 'disabled' })).toBe(false)
  })

  it('hides live display switching only for a budgetless enabled setting', () => {
    expect(isThinkingDisplaySwitchable(undefined)).toBe(true)
    expect(isThinkingDisplaySwitchable({ type: 'adaptive' })).toBe(true)
    expect(isThinkingDisplaySwitchable({ type: 'disabled' })).toBe(true)
    expect(isThinkingDisplaySwitchable({ type: 'enabled', budgetTokens: 4096 })).toBe(true)
    expect(isThinkingDisplaySwitchable({ type: 'enabled' })).toBe(false)
  })
})
