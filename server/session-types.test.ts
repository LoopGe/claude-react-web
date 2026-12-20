import { describe, it, expect, vi } from 'vitest'
import { createSessionChannels, endAllSubscribers, type Session } from './session-types.js'

function fakeSession(): Session {
  return {
    id: 's1', provider: 'test', createdAt: 0, lastActivityAt: 0,
    handle: {} as any, pumpTask: Promise.resolve(), running: true, terminated: false,
    channels: createSessionChannels(),
    pending: new Map(), elicitationPending: new Map(), dialogPending: new Map(),
    history: [], subagentHistory: [],
  } as unknown as Session
}

describe('endAllSubscribers handles pluginSubscribers', () => {
  it('ends and clears the plugin subscriber set', () => {
    const s = fakeSession()
    const end = vi.fn()
    s.channels.pluginSubscribers.set('peer1', { id: 'peer1', push: () => {}, end, closed: false })
    endAllSubscribers(s)
    expect(end).toHaveBeenCalledTimes(1)
    expect(s.channels.pluginSubscribers.size).toBe(0)
  })
})
