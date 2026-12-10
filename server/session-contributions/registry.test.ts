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

  it('coalesces notifications inside one batch into a single flush', () => {
    const registry = new ContributionRegistry()
    const listener = vi.fn()
    registry.onChange(listener)
    registry.batch(() => {
      registry.register(source('a'))
      registry.register(source('b'))
      registry.notify(['c'])
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(new Set(listener.mock.calls[0]![0])).toEqual(new Set(['a', 'b', 'c']))
  })

  it('nests batches and still flushes once', () => {
    const registry = new ContributionRegistry()
    const listener = vi.fn()
    registry.onChange(listener)
    registry.batch(() => {
      registry.register(source('a'))
      registry.batch(() => {
        registry.register(source('b'))
      })
      expect(listener).not.toHaveBeenCalled()
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(new Set(listener.mock.calls[0]![0])).toEqual(new Set(['a', 'b']))
  })

  it('lists catalog descriptors with manifest fallbacks and source overrides', async () => {
    const registry = new ContributionRegistry()
    registry.register(source('plain'))
    registry.register({
      ...source('described'),
      selectionKey: 'vendor:described',
      describe: async () => ({ name: 'Described', description: 'd', mcpServers: ['srv'], tags: ['agents'] }),
    })
    const descriptors = await registry.descriptors()
    expect(descriptors.map((d) => d.sourceId)).toEqual(['plain', 'described'])
    expect(descriptors[0]).toMatchObject({ name: 'plain', trust: 'third-party', priority: 100 })
    expect(descriptors[1]).toMatchObject({
      name: 'Described',
      description: 'd',
      mcpServers: ['srv'],
      tags: ['agents'],
      selectionKey: 'vendor:described',
    })
  })

  it('lists a session view through the same activation filter', async () => {
    const registry = new ContributionRegistry()
    registry.register(source('a'))
    registry.register(source('b'))
    registry.setActive('s1', 'b', false)
    expect((await registry.descriptors('s1')).map((d) => d.sourceId)).toEqual(['a'])
    expect((await registry.descriptors()).map((d) => d.sourceId)).toEqual(['a', 'b'])
  })

  it('excludes globally disabled sources from the selection-token universe', () => {
    const registry = new ContributionRegistry()
    registry.register({ ...source('a'), selectionKey: 'tok:a' })
    registry.register({ ...source('b'), selectionKey: 'tok:b' })
    expect(registry.selectionTokens()).toEqual(['tok:a', 'tok:b'])
    registry.setActive(null, 'b', false)
    expect(registry.selectionTokens()).toEqual(['tok:a'])
  })
})
