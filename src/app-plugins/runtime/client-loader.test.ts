import { describe, expect, it, vi } from 'vitest'
import { ClientPluginRuntimeLoader } from './client-loader'
import { pluginPanelRegistry } from '../panel-registry'
import type { PluginClientHostApi } from '../plugin-api'

function bundleFetch(code = 'export default { activate() {} }'): typeof fetch {
  return (async () => new Response(code, { status: 200, headers: { 'Content-Type': 'text/javascript' } })) as typeof fetch
}

describe('ClientPluginRuntimeLoader', () => {
  it('fetches the bundle, imports it and calls activate(hostApi)', async () => {
    const activate = vi.fn()
    const importBundle = vi.fn(async () => ({ default: { activate } }))
    const hostApi = { pluginId: 'com.example.ui', version: '1.0.0', executeCommand: vi.fn(), log: vi.fn() }
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle,
      hostApi: () => hostApi as never,
    })
    await loader.activate({ id: 'com.example.ui', version: '1.0.0' })
    expect(importBundle).toHaveBeenCalledTimes(1)
    expect(activate).toHaveBeenCalledWith(hostApi)
    expect(loader.isActive('com.example.ui')).toBe(true)
  })

  it('dedupes concurrent activations of the same plugin', async () => {
    const activate = vi.fn(async () => {})
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({ default: { activate } }),
    })
    await Promise.all([
      loader.activate({ id: 'p', version: '1' }),
      loader.activate({ id: 'p', version: '1' }),
      loader.activate({ id: 'p', version: '1' }),
    ])
    expect(activate).toHaveBeenCalledTimes(1)
  })

  it('leaves no entry behind when the bundle 404s, and a later attempt works', async () => {
    let calls = 0
    const fetcher = (async () => {
      calls += 1
      return calls === 1 ? new Response('nope', { status: 404 }) : new Response('x', { status: 200 })
    }) as typeof fetch
    const loader = new ClientPluginRuntimeLoader({ fetcher, importBundle: async () => ({ default: { activate() {} } }) })
    await expect(loader.activate({ id: 'p', version: '1' })).rejects.toThrow('HTTP 404')
    expect(loader.isActive('p')).toBe(false)
    await loader.activate({ id: 'p', version: '1' })
    expect(loader.isActive('p')).toBe(true)
  })

  it('rejects a module without activate()', async () => {
    const loader = new ClientPluginRuntimeLoader({ fetcher: bundleFetch(), importBundle: async () => ({ default: {} }) })
    await expect(loader.activate({ id: 'p', version: '1' })).rejects.toThrow('no activate() export')
    expect(loader.isActive('p')).toBe(false)
  })

  it('calls deactivate() once and forgets the runtime', async () => {
    const deactivate = vi.fn()
    const effectCleanup = vi.fn()
    const returned = vi.fn()
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            host.effect(() => effectCleanup)
            return returned
          },
          deactivate,
        },
      }),
    })
    await loader.activate({ id: 'p', version: '1' })
    pluginPanelRegistry.register('p', 'git', () => {})
    await loader.deactivate('p')
    await loader.deactivate('p')
    expect(deactivate).toHaveBeenCalledTimes(1)
    expect(effectCleanup).toHaveBeenCalledTimes(1)
    expect(returned).toHaveBeenCalledTimes(1)
    expect(loader.isActive('p')).toBe(false)
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
  })

  it('runs signal abort, the returned teardown, module deactivate and effects in order', async () => {
    const events: string[] = []
    const panelLiveAtCleanup: boolean[] = []
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            host.registerPanel('git', () => {})
            host.signal.addEventListener('abort', () => events.push('abort'))
            host.effect(() => () => {
              panelLiveAtCleanup.push(pluginPanelRegistry.get('p', 'git') !== null)
              events.push('effect')
            })
            return () => {
              events.push('returned')
            }
          },
          deactivate() { events.push('module') },
        },
      }),
    })
    await loader.activate({ id: 'p', version: '1' })
    await loader.deactivate('p')
    expect(events).toEqual(['abort', 'returned', 'module', 'effect'])
    // Panels unregister last, so plugin cleanup can still touch its own DOM.
    expect(panelLiveAtCleanup).toEqual([true])
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
  })

  it('rolls back effects when activate throws', async () => {
    const events: string[] = []
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            host.effect(() => () => {
              events.push('rollback')
            })
            throw new Error('boom')
          },
        },
      }),
    })
    await expect(loader.activate({ id: 'p', version: '1' })).rejects.toThrow('boom')
    expect(events).toEqual(['rollback'])
    expect(loader.isActive('p')).toBe(false)
  })

  it('ignores a non-function activate return', async () => {
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({ default: { activate: () => 42 } }),
    })
    await loader.activate({ id: 'p', version: '1' })
    await expect(loader.deactivate('p')).resolves.toBeUndefined()
  })

  it('bounds a hanging teardown hook and still deactivates', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      teardownTimeoutMs: 10,
      importBundle: async () => ({ default: { activate: () => () => new Promise<void>(() => {}) } }),
    })
    await loader.activate({ id: 'p', version: '1' })
    await expect(loader.deactivate('p')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out after 10 ms'))
    warn.mockRestore()
  })

  it('tears down a runtime whose activate() finished after a deactivate landed', async () => {
    let release: (() => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    const deactivate = vi.fn()
    const effectCleanup = vi.fn()
    const returned = vi.fn()
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            host.effect(() => effectCleanup)
            markStarted?.()
            return new Promise<() => void>((resolve) => {
              release = () => {
                // Lands after the deactivate's own panel unregister ran; only
                // the race lane's final unregister can clear it.
                host.registerPanel('git', () => {})
                resolve(returned)
              }
            })
          },
          deactivate,
        },
      }),
    })
    const pending = loader.activate({ id: 'p', version: '1' })
    await started
    await loader.deactivate('p')
    release?.()
    await pending
    expect(deactivate).toHaveBeenCalledTimes(1)
    expect(effectCleanup).toHaveBeenCalledTimes(1)
    expect(returned).toHaveBeenCalledTimes(1)
    expect(loader.isActive('p')).toBe(false)
    // The race lane ends with the panel unregister too, despite the entry
    // having been deleted by the deactivate that landed mid-activation.
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
  })

  it('does not let a stale activation overwrite a newer panel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let releaseStale: (() => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let activation = 0
    const staleMount = () => {}
    const freshMount = () => {}
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      teardownTimeoutMs: 10,
      importBundle: async () => ({
        default: {
          async activate(host: PluginClientHostApi) {
            activation += 1
            if (activation === 1) {
              markStarted?.()
              await new Promise<void>((resolve) => {
                releaseStale = resolve
              })
              // The deactivate closed this activation's scope, so this must be
              // refused instead of replacing the re-enabled panel.
              host.registerPanel('git', staleMount)
              return
            }
            host.registerPanel('git', freshMount)
          },
        },
      }),
    })
    const stale = loader.activate({ id: 'p', version: '1' })
    await started
    await loader.deactivate('p')
    await loader.activate({ id: 'p', version: '1' })
    releaseStale?.()
    await stale
    expect(pluginPanelRegistry.get('p', 'git')).toBe(freshMount)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("panel 'git' registered after teardown"))
    await loader.deactivate('p')
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
    warn.mockRestore()
  })

  it('aborts and disposes the scope of an activation that never resolves', async () => {
    let captured: PluginClientHostApi | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    const cleanup = vi.fn()
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      teardownTimeoutMs: 10,
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            captured = host
            host.effect(() => cleanup)
            markStarted?.()
            return new Promise<void>(() => {})
          },
        },
      }),
    })
    void loader.activate({ id: 'p', version: '1' })
    await started
    await loader.deactivate('p')
    expect(captured!.signal.aborted).toBe(true)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(loader.isActive('p')).toBe(false)
  })

  it('keeps the panels of a re-enable that lands while the old teardown is still running', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mounts: Array<() => void> = []
    let activation = 0
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      teardownTimeoutMs: 10,
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            activation += 1
            const mount = () => {}
            mounts.push(mount)
            host.registerPanel('git', mount)
            if (activation === 1) return () => new Promise<void>(() => {})
          },
        },
      }),
    })
    await loader.activate({ id: 'p', version: '1' })
    const oldTeardown = loader.deactivate('p')
    await loader.activate({ id: 'p', version: '1' })
    await oldTeardown
    expect(pluginPanelRegistry.get('p', 'git')).toBe(mounts[1])
    await loader.deactivate('p')
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
    warn.mockRestore()
  })

  it('keeps a newer activation when a stale activation fails during rollback', async () => {
    let failFirst: (() => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let activation = 0
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({
        default: {
          activate: (host: PluginClientHostApi) => {
            activation += 1
            if (activation === 1) {
              markStarted?.()
              return new Promise<void>((_, reject) => {
                failFirst = () => reject(new Error('boom'))
              })
            }
            host.registerPanel('git', () => {})
          },
        },
      }),
    })
    const stale = loader.activate({ id: 'p', version: '1' })
    await started
    await loader.deactivate('p')
    await loader.activate({ id: 'p', version: '1' })
    failFirst?.()
    await expect(stale).rejects.toThrow('boom')
    // The failed attempt must not delete the newer activation or its panels.
    expect(loader.isActive('p')).toBe(true)
    expect(pluginPanelRegistry.get('p', 'git')).not.toBeNull()
    await loader.deactivate('p')
  })

  it('unregisters panels when a failed activation has no owner', async () => {
    let fail: ((error: Error) => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({
        default: {
          activate(host: PluginClientHostApi) {
            markStarted?.()
            return new Promise<void>((_, reject) => {
              fail = (error) => {
                // Registered after the deactivate's own unregister ran; the
                // failing attempt is the only lane that can ever clear it.
                host.registerPanel('git', () => {})
                reject(error)
              }
            })
          },
        },
      }),
    })
    const pending = loader.activate({ id: 'p', version: '1' })
    await started
    await loader.deactivate('p')
    fail?.(new Error('boom'))
    await expect(pending).rejects.toThrow('boom')
    expect(loader.isActive('p')).toBe(false)
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
  })

  it('refuses a panel registration after deactivation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let captured: PluginClientHostApi | undefined
    const loader = new ClientPluginRuntimeLoader({
      fetcher: bundleFetch(),
      importBundle: async () => ({ default: { activate(host: PluginClientHostApi) { captured = host } } }),
    })
    await loader.activate({ id: 'p', version: '1' })
    await loader.deactivate('p')
    const off = captured!.registerPanel('git', () => {})
    expect(pluginPanelRegistry.get('p', 'git')).toBeNull()
    expect(() => off()).not.toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("panel 'git'"))
    warn.mockRestore()
  })
})
