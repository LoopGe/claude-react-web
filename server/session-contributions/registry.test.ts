import { describe, expect, it, vi } from 'vitest'
import { ContributionRegistry } from './registry.js'
import type { ContributionSource, SourcePayload } from '../../shared/session-contributions/types.js'

const QUERY = { sessionId: 's1', cwd: '/tmp', providerId: 'native' }

function source(id: string, payload: SourcePayload = { namespace: id }): ContributionSource {
  return { id, trust: 'third-party', priority: 100, kinds: ['command'], list: async () => payload }
}

describe('ContributionRegistry', () => {
  it('rejects duplicate ids, empty ids and empty kind declarations', () => {
    const registry = new ContributionRegistry()
    expect(() => registry.register(source(''))).toThrow(/non-empty/)
    expect(() => registry.register({ ...source('a'), kinds: [] })).toThrow(/kinds must be non-empty/)
    registry.register(source('a'))
    expect(() => registry.register(source('a'))).toThrow(/already registered/)
  })

  it('is active by default and lets a session override the global default', () => {
    const registry = new ContributionRegistry()
    registry.register(source('a'))
    registry.setActive(null, 'a', false)
    expect(registry.isActive('s1', 'a')).toBe(false)
    registry.setActive('s1', 'a', true)
    expect(registry.isActive('s1', 'a')).toBe(true)
    expect(registry.isActive('s2', 'a')).toBe(false)
    registry.clearSession('s1')
    expect(registry.isActive('s1', 'a')).toBe(false)
  })

  it('preserves registration order and filters activation in snapshots', async () => {
    const registry = new ContributionRegistry()
    registry.register(source('first', {
      namespace: 'first',
      commands: [{ name: 'c', description: '', argumentHint: '', body: '1' }],
    }))
    registry.register(source('second', {
      namespace: 'second',
      commands: [{ name: 'c', description: '', argumentHint: '', body: '2' }],
    }))
    registry.setActive('s1', 'second', false)
    const snapshot = await registry.snapshot(QUERY)
    expect(snapshot.commands.map((c) => c.sourceId)).toEqual(['first'])
    expect(registry.activeIds('s1')).toEqual(['first'])
  })

  it('registers, disposes and notifies without the caller fanning out by hand', () => {
    const registry = new ContributionRegistry()
    const listener = vi.fn()
    const off = registry.onChange(listener)
    const dispose = registry.register(source('a'))
    expect(listener).toHaveBeenCalledWith(['a'])
    registry.setActive(null, 'a', false)
    expect(listener).toHaveBeenCalledWith(['a'])
    dispose()
    expect(listener).toHaveBeenCalledTimes(3)
    expect(registry.has('a')).toBe(false)
    registry.notify(['x'])
    expect(listener).toHaveBeenCalledWith(['x'])
    off()
    registry.notify(['y'])
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('does not let a throwing listener break the caller', () => {
    const registry = new ContributionRegistry()
    registry.onChange(() => { throw new Error('boom') })
    expect(() => registry.notify(['a'])).not.toThrow()
  })
})
