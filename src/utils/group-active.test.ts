import { describe, expect, it } from 'vitest'
import { groupActivationTarget, rememberActiveSession } from './group-active'
import type { SessionGroup } from '../types'

const groups: SessionGroup[] = [
  { id: 'g1', name: 'One', sessionIds: ['a', 'b', 'c'] },
  { id: 'g2', name: 'Two', sessionIds: ['d'], activeSessionId: 'd' },
]

describe('rememberActiveSession', () => {
  it('records a member as the group active session', () => {
    const next = rememberActiveSession(groups, 'g1', 'b')
    expect(next).not.toBe(groups)
    expect(next[0].activeSessionId).toBe('b')
    expect(next[1]).toBe(groups[1])
  })

  it('returns the same array when already recorded', () => {
    expect(rememberActiveSession(groups, 'g2', 'd')).toBe(groups)
  })

  it('returns the same array for an unknown group or a non-member', () => {
    expect(rememberActiveSession(groups, 'nope', 'a')).toBe(groups)
    expect(rememberActiveSession(groups, 'g1', 'd')).toBe(groups)
  })
})

describe('groupActivationTarget', () => {
  it('prefers the remembered live member', () => {
    expect(groupActivationTarget({ sessionIds: ['a', 'b'], activeSessionId: 'b' }, ['a', 'b'])).toBe('b')
  })

  it('falls back to the first live member when the remembered one is gone', () => {
    expect(groupActivationTarget({ sessionIds: ['a', 'b', 'c'], activeSessionId: 'a' }, ['b', 'c'])).toBe('b')
  })

  it('ignores a remembered id that is no longer a member', () => {
    expect(groupActivationTarget({ sessionIds: ['a', 'b'], activeSessionId: 'z' }, ['a', 'b', 'z'])).toBe('a')
  })

  it('returns null when no member is live', () => {
    expect(groupActivationTarget({ sessionIds: ['a'] }, [])).toBeNull()
  })
})
