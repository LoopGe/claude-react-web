import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryStoresService } from './memory-stores.js'
import { MemoryStoreRegistry } from '../../memory-stores/registry.js'

const pluginId = 'claude-plugins.claude-react-web'
const declared = [{ id: `${pluginId}.claude`, title: { en: 'Claude Code · read-only', zh: 'Claude Code · 只读' } }]
const storeDir = resolve(tmpdir(), 'crw-plugin-memory-store')
const cwd = resolve(tmpdir(), 'crw-plugin-memory-cwd')
const handler = { resolve: () => storeDir }

describe('createMemoryStoresService', () => {
  it('registers a declared store after the permission check', () => {
    const registry = new MemoryStoreRegistry()
    const checker = { assert: vi.fn() }
    const service = createMemoryStoresService({ pluginId, declared, registry, checker })

    const lease = service.register('claude', handler)

    expect(registry.resolve(cwd)).toEqual([
      { id: `${pluginId}.claude`, title: declared[0].title, dir: storeDir },
    ])
    expect(checker.assert).toHaveBeenCalledWith('memory.files.read')
    // The registry checks assertAllowed + resolve, and the service re-checks
    // inside resolve — registration plus one resolve is three assertions.
    expect(checker.assert).toHaveBeenCalledTimes(3)
    lease.dispose()
    expect(registry.resolve(cwd)).toEqual([])
  })

  it('rejects undeclared ids, duplicates and a missing resolve(cwd)', () => {
    const service = createMemoryStoresService({
      pluginId,
      declared,
      registry: new MemoryStoreRegistry(),
      checker: { assert: vi.fn() },
    })
    expect(() => service.register('other', handler)).toThrow(/undeclared memory store/)
    expect(() => service.register('claude', {} as never)).toThrow(/needs a handler with resolve/)
    service.register(`${pluginId}.claude`, handler)
    expect(() => service.register('claude', handler)).toThrow(/already registered/)
  })

  it('a denied permission blocks registration', () => {
    const registry = new MemoryStoreRegistry()
    const checker = { assert: vi.fn(() => { throw new Error('denied') }) }
    const service = createMemoryStoresService({ pluginId, declared, registry, checker })
    expect(() => service.register('claude', handler)).toThrow(/denied/)
    expect(registry.resolve(cwd)).toEqual([])
  })

  it('dispose releases every lease', () => {
    const registry = new MemoryStoreRegistry()
    const service = createMemoryStoresService({ pluginId, declared, registry, checker: { assert: vi.fn() } })
    service.register('claude', handler)
    service.dispose()
    expect(registry.resolve(cwd)).toEqual([])
  })
})