import { describe, expect, it, vi } from 'vitest'
import { createMemoryService } from './memory.js'
import { MemorySourceRegistry } from '../../memory-sources/registry.js'

const pluginId = 'claude-plugins.claude-react-web'
const declared = [{ id: `${pluginId}.claude-md`, title: 'CLAUDE.md' }]
const handler = { read: () => ({ files: [] }) }

describe('createMemoryService', () => {
  it('registers a declared source after the permission check', () => {
    const registry = new MemorySourceRegistry()
    const checker = { assert: vi.fn() }
    const service = createMemoryService({ pluginId, declared, registry, checker })

    const lease = service.register('claude-md', handler)

    expect(registry.list().map((e) => e.id)).toEqual([`${pluginId}.claude-md`])
    expect(checker.assert).toHaveBeenCalledWith('memory.files.read')
    registry.list()[0].assertAllowed?.()
    expect(checker.assert).toHaveBeenCalledTimes(2)
    lease.dispose()
    expect(registry.list()).toEqual([])
  })

  it('rejects undeclared ids, duplicates and missing read()', () => {
    const service = createMemoryService({ pluginId, declared, registry: new MemorySourceRegistry(), checker: { assert: vi.fn() } })
    expect(() => service.register('other', handler)).toThrow(/undeclared memory source/)
    expect(() => service.register('claude-md', {} as never)).toThrow(/needs a handler/)
    service.register(`${pluginId}.claude-md`, handler)
    expect(() => service.register('claude-md', handler)).toThrow(/already registered/)
  })

  it('a denied permission blocks registration', () => {
    const registry = new MemorySourceRegistry()
    const checker = { assert: vi.fn(() => { throw new Error('denied') }) }
    const service = createMemoryService({ pluginId, declared, registry, checker })
    expect(() => service.register('claude-md', handler)).toThrow(/denied/)
    expect(registry.list()).toEqual([])
  })

  it('dispose releases every lease', () => {
    const registry = new MemorySourceRegistry()
    const service = createMemoryService({ pluginId, declared, registry, checker: { assert: vi.fn() } })
    service.register('claude-md', handler)
    service.dispose()
    expect(registry.list()).toEqual([])
  })
})
