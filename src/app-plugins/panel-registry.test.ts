import { afterEach, describe, expect, it, vi } from 'vitest'
import { pluginPanelRegistry } from './panel-registry'

afterEach(() => {
  pluginPanelRegistry.unregisterPlugin('test.plugin')
  pluginPanelRegistry.unregisterPlugin('other.plugin')
})

describe('pluginPanelRegistry', () => {
  it('registers and resolves a panel mount', () => {
    const mount = vi.fn()
    const dispose = pluginPanelRegistry.register('test.plugin', 'git', mount)
    expect(pluginPanelRegistry.get('test.plugin', 'git')).toBe(mount)
    dispose()
    expect(pluginPanelRegistry.get('test.plugin', 'git')).toBeNull()
  })

  it('never lets a stale disposer remove a newer registration', () => {
    const first = vi.fn()
    const second = vi.fn()
    const disposeFirst = pluginPanelRegistry.register('test.plugin', 'git', first)
    pluginPanelRegistry.register('test.plugin', 'git', second)
    disposeFirst()
    expect(pluginPanelRegistry.get('test.plugin', 'git')).toBe(second)
  })

  it('scopes unregisterPlugin to its owner', () => {
    pluginPanelRegistry.register('test.plugin', 'git', () => {})
    pluginPanelRegistry.register('other.plugin', 'git', () => {})
    pluginPanelRegistry.unregisterPlugin('test.plugin')
    expect(pluginPanelRegistry.get('test.plugin', 'git')).toBeNull()
    expect(pluginPanelRegistry.get('other.plugin', 'git')).not.toBeNull()
  })

  it('notifies subscribers and supports unsubscribe', () => {
    const listener = vi.fn()
    const off = pluginPanelRegistry.subscribe(listener)
    pluginPanelRegistry.register('test.plugin', 'git', () => {})
    expect(listener).toHaveBeenCalled()
    off()
    pluginPanelRegistry.unregisterPlugin('test.plugin')
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
