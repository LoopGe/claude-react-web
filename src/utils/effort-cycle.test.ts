import { describe, expect, it } from 'vitest'
import { cycleEffortLevel, isEffortCycleShortcut } from './effort-cycle'

describe('cycleEffortLevel', () => {
  const levels = ['low', 'high'] as const

  it('walks Default → levels → Default and wraps backwards', () => {
    expect(cycleEffortLevel(undefined, levels, 1)).toBe('low')
    expect(cycleEffortLevel('low', levels, 1)).toBe('high')
    expect(cycleEffortLevel('high', levels, 1)).toBeUndefined()
    expect(cycleEffortLevel(undefined, levels, -1)).toBe('high')
    expect(cycleEffortLevel('low', levels, -1)).toBeUndefined()
    expect(cycleEffortLevel('high', levels, -1)).toBe('low')
  })

  it('starts from Default for a level the model no longer offers', () => {
    expect(cycleEffortLevel('gone', levels, 1)).toBe('low')
    expect(cycleEffortLevel('gone', levels, -1)).toBe('high')
  })

  it('stays on Default when the model declares no levels', () => {
    expect(cycleEffortLevel(undefined, [], 1)).toBeUndefined()
  })
})

describe('isEffortCycleShortcut', () => {
  const base = { key: 't', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }

  it('matches Ctrl+T and ⌘+T case-insensitively', () => {
    expect(isEffortCycleShortcut({ ...base, ctrlKey: true })).toBe(true)
    expect(isEffortCycleShortcut({ ...base, metaKey: true, key: 'T' })).toBe(true)
  })

  it('rejects extra modifiers, other keys, and IME composition', () => {
    expect(isEffortCycleShortcut({ ...base, ctrlKey: true, altKey: true })).toBe(false)
    expect(isEffortCycleShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe(false)
    expect(isEffortCycleShortcut({ ...base, key: 't' })).toBe(false)
    expect(isEffortCycleShortcut({ ...base, ctrlKey: true, key: 'y' })).toBe(false)
    expect(isEffortCycleShortcut({ ...base, ctrlKey: true, isComposing: true })).toBe(false)
    expect(isEffortCycleShortcut({ ...base, ctrlKey: true, keyCode: 229 })).toBe(false)
  })
})
