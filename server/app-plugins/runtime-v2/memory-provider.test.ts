import { describe, expect, it, vi } from 'vitest'
import { createMemoryProviderService } from './memory-provider.js'
import { MemoryProviderRegistry } from '../../memory-providers/registry.js'
import type { PluginMemoryProviderHandler } from '../../../shared/app-plugins/memory-provider.js'

const pluginId = 'memory.claude-react-web'
const handler: PluginMemoryProviderHandler = {
  resolve: async () => null,
  section: async () => null,
  recall: async () => null,
  turnEnd: () => {},
}
const declared = { id: `${pluginId}.auto-memory`, title: { en: 'Auto-memory' }, priority: 100 }

describe('createMemoryProviderService', () => {
  it('registers the declared provider after the permission check and carries its priority', () => {
    const registry = new MemoryProviderRegistry()
    const checker = { assert: vi.fn() }
    const service = createMemoryProviderService({ pluginId, declared, registry, checker })

    const lease = service.register('auto-memory', handler)

    const active = registry.active()
    expect(active?.providerId).toBe(declared.id)
    expect(active?.pluginId).toBe(pluginId)
    expect(active?.priority).toBe(100)
    expect(checker.assert).toHaveBeenCalledWith('memory.provider')
    active?.assertAllowed()
    expect(checker.assert).toHaveBeenCalledTimes(2)
    lease.dispose()
    expect(registry.active()).toBeUndefined()
  })

  it('defaults priority to 1000 when undeclared on the manifest entry', () => {
    const registry = new MemoryProviderRegistry()
    const service = createMemoryProviderService({
      pluginId,
      declared: { id: `${pluginId}.auto-memory`, title: 'Auto-memory' },
      registry,
      checker: { assert: vi.fn() },
    })
    service.register(`${pluginId}.auto-memory`, handler)
    expect(registry.active()?.priority).toBe(1000)
  })

  it('rejects undeclared ids, duplicates, missing handlers and missing declarations', () => {
    const registry = new MemoryProviderRegistry()
    const service = createMemoryProviderService({
      pluginId,
      declared,
      registry,
      checker: { assert: vi.fn() },
    })
    expect(() => service.register('other', handler)).toThrow(/undeclared memory provider/)
    expect(() => service.register('auto-memory', {} as never)).toThrow(/needs a handler with resolve\(\), section\(\), recall\(\) and turnEnd\(\)/)
    for (const missing of ['resolve', 'section', 'recall', 'turnEnd'] as const) {
      const partial = { ...handler, [missing]: undefined }
      expect(() => service.register('auto-memory', partial as never)).toThrow(/needs a handler/)
    }
    service.register('auto-memory', handler)
    expect(() => service.register('auto-memory', handler)).toThrow(/already registered/)

    const noDeclared = createMemoryProviderService({
      pluginId,
      declared: undefined,
      registry: new MemoryProviderRegistry(),
      checker: { assert: vi.fn() },
    })
    expect(() => noDeclared.register('auto-memory', handler)).toThrow(/undeclared memory provider/)
  })

  it('a denied permission blocks registration', () => {
    const registry = new MemoryProviderRegistry()
    const checker = { assert: vi.fn(() => { throw new Error('denied') }) }
    const service = createMemoryProviderService({ pluginId, declared, registry, checker })
    expect(() => service.register('auto-memory', handler)).toThrow(/denied/)
    expect(registry.active()).toBeUndefined()
  })

  it('dispose releases every lease', () => {
    const registry = new MemoryProviderRegistry()
    const service = createMemoryProviderService({ pluginId, declared, registry, checker: { assert: vi.fn() } })
    service.register('auto-memory', handler)
    service.dispose()
    expect(registry.active()).toBeUndefined()
  })
})
