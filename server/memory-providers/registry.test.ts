import { describe, expect, it, vi } from 'vitest'
import { MemoryProviderRegistry, type MemoryProviderEntry } from './registry.js'
import type { PluginMemoryProviderHandler } from '../../shared/app-plugins/memory-provider.js'

const handler: PluginMemoryProviderHandler = {
  resolve: async () => null,
  section: async () => null,
  recall: async () => null,
  turnEnd: () => {},
}

function entry(pluginId: string, priority: number, providerId = `${pluginId}.auto-memory`): MemoryProviderEntry {
  return { pluginId, providerId, priority, handler, assertAllowed: vi.fn() }
}

describe('MemoryProviderRegistry', () => {
  it('selects one active provider by lowest priority, tie-breaking by plugin id', () => {
    const registry = new MemoryProviderRegistry()
    registry.register(entry('com.example.b', 500))
    registry.register(entry('com.example.c', 100))
    registry.register(entry('com.example.a', 100))

    expect(registry.active()?.providerId).toBe('com.example.a.auto-memory')
    expect(registry.list().map((e) => e.providerId)).toEqual([
      'com.example.a.auto-memory',
      'com.example.c.auto-memory',
      'com.example.b.auto-memory',
    ])
  })

  it('reports shadow diagnostics only for non-active providers', () => {
    const registry = new MemoryProviderRegistry()
    registry.register(entry('com.example.memory', 100))
    registry.register(entry('com.example.other', 1000))

    expect(registry.diagnosticsForPlugin('com.example.memory')).toEqual([])
    const diagnostics = registry.diagnosticsForPlugin('com.example.other')
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toContain("memory provider 'com.example.other.auto-memory'")
    expect(diagnostics[0]).toContain("shadowed by 'com.example.memory.auto-memory'")
    expect(diagnostics[0]).toContain('priority 1000')
  })

  it('promotes the next provider when the active one unregisters', () => {
    const registry = new MemoryProviderRegistry()
    const unregisterFirst = registry.register(entry('com.example.first', 100))
    registry.register(entry('com.example.second', 500))

    expect(registry.active()?.providerId).toBe('com.example.first.auto-memory')
    unregisterFirst()
    expect(registry.active()?.providerId).toBe('com.example.second.auto-memory')
    expect(registry.diagnosticsForPlugin('com.example.second')).toEqual([])
  })

  it('rejects a duplicate provider id', () => {
    const registry = new MemoryProviderRegistry()
    registry.register(entry('com.example.a', 100))
    expect(() => registry.register(entry('com.example.a', 100))).toThrow(/already registered/)
  })

  it('ignores a stale unregister after the same provider id is re-registered', () => {
    const registry = new MemoryProviderRegistry()
    const unregisterOld = registry.register(entry('com.example.a', 100))
    // Simulate a different entry taking the same id after the first removed.
    unregisterOld()
    registry.register(entry('com.example.a', 100))
    unregisterOld()
    expect(registry.active()?.providerId).toBe('com.example.a.auto-memory')
  })
})
