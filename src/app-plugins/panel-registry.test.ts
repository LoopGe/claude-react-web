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

  it('registers a view entry, resolves it and clears it with its disposer/unregisterPlugin', () => {
    const definition = { create: () => ({ render: () => ({ type: 'page', props: {} }) }) }
    const dispose = pluginPanelRegistry.registerView('test.plugin', 'memory', definition)
    expect(pluginPanelRegistry.getView('test.plugin', 'memory')).toBe(definition)
    expect(pluginPanelRegistry.get('test.plugin', 'memory')).toBeNull()
    expect(pluginPanelRegistry.getSurface('test.plugin', 'memory')?.kind).toBe('view')
    dispose()
    expect(pluginPanelRegistry.getView('test.plugin', 'memory')).toBeNull()
    expect(pluginPanelRegistry.getSurface('test.plugin', 'memory')).toBeNull()

    pluginPanelRegistry.registerView('test.plugin', 'memory', definition)
    pluginPanelRegistry.unregisterPlugin('test.plugin')
    expect(pluginPanelRegistry.getSurface('test.plugin', 'memory')).toBeNull()
  })

  it('ignores cross-kind registrations for the same panel id and warns; same-kind re-registers replace', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const mount = vi.fn()
      const definition = { create: () => ({ render: () => ({ type: 'page', props: {} }) }) }
      const disposeMount = pluginPanelRegistry.register('test.plugin', 'p', mount)
      const disposeView = pluginPanelRegistry.registerView('test.plugin', 'p', definition)
      expect(pluginPanelRegistry.get('test.plugin', 'p')).toBe(mount)
      expect(pluginPanelRegistry.getView('test.plugin', 'p')).toBeNull()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already registered as a DOM mount; view registration ignored'))
      disposeView()
      expect(pluginPanelRegistry.getSurface('test.plugin', 'p')?.kind).toBe('mount')

      pluginPanelRegistry.unregisterPlugin('test.plugin')
      const disposeViewAgain = pluginPanelRegistry.registerView('test.plugin', 'p2', definition)
      const disposeMountIgnored = pluginPanelRegistry.register('test.plugin', 'p2', mount)
      expect(pluginPanelRegistry.getView('test.plugin', 'p2')).toBe(definition)
      expect(pluginPanelRegistry.get('test.plugin', 'p2')).toBeNull()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('already registered as a view; DOM mount registration ignored'))
      disposeMountIgnored()
      expect(pluginPanelRegistry.getView('test.plugin', 'p2')).toBe(definition)

      // Same-kind re-registration replaces; the previous view's disposer is a no-op.
      const nextDefinition = { create: () => ({ render: () => ({ type: 'page', props: {} }) }) }
      const disposeNext = pluginPanelRegistry.registerView('test.plugin', 'p2', nextDefinition)
      disposeViewAgain()
      expect(pluginPanelRegistry.getView('test.plugin', 'p2')).toBe(nextDefinition)
      disposeNext()
      disposeMount()
      expect(pluginPanelRegistry.getSurface('test.plugin', 'p2')).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  it('rejects invalid view definitions', () => {
    expect(() => pluginPanelRegistry.registerView('test.plugin', 'p', {} as never)).toThrow(/create/)
  })
})
