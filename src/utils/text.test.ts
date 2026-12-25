import { describe, it, expect } from 'vitest'
import { truncate } from './text'

describe('truncate', () => {
  it('leaves short strings unchanged and truncates long ones', () => {
    expect(truncate('abc', 5)).toBe('abc')
    expect(truncate('abcdef', 3)).toBe('abc…')
  })
})
