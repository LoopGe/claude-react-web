import { describe, it, expect, vi } from 'vitest'
import { endAllSubscribers, type Session } from './session-types.js'
import { makeSessionRuntime } from './__test-utils__/session.js'

function fakeSession(): Session {
  return {
    meta: { id: 's1', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false },
    runtime: makeSessionRuntime(),
    services: { handle: {} as any },
  } as unknown as Session
}

describe('endAllSubscribers handles pluginSubscribers', () => {
  it('ends and clears the plugin subscriber set', () => {
    const s = fakeSession()
    const end = vi.fn()
    s.runtime.channels.pluginSubscribers.set('peer1', { id: 'peer1', push: () => {}, end, closed: false })
    endAllSubscribers(s)
    expect(end).toHaveBeenCalledTimes(1)
    expect(s.runtime.channels.pluginSubscribers.size).toBe(0)
  })
})
