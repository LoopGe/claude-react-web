import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeNativePorts } from './providers/native-host-adapters.js'
import { NativeProvider } from './providers/native/native-provider.js'
import { ProviderRegistry } from './providers/registry.js'
import { SessionStore, type SessionMeta } from './persistence.js'
import { SessionManager } from './session-manager.js'
import type { GlobalSessionEvent } from './session-types.js'
import { rmRf, tempDir } from './__test-utils__/index.js'

let dir: string | undefined

afterEach(() => {
  if (dir) rmRf(dir)
  dir = undefined
})

function makeMeta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    provider: 'native',
    createdAt: 1,
    lastActivityAt: 2,
    messageCount: 0,
    terminated: false,
    ...overrides,
  }
}

describe('SessionManager cross-host index sync', () => {
  it('broadcasts another host\'s created, updated and removed sessions', async () => {
    dir = tempDir('session-index-sync')
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const providers = new ProviderRegistry()
    providers.register(new NativeProvider({ stateDir: dir, ports: makeNativePorts({ stateDir: dir }) }))
    const sm = new SessionManager({ store, providers, defaultProvider: 'native' })
    const sub = sm.subscribeGlobal()
    const frames: GlobalSessionEvent[] = []
    void (async () => {
      for await (const event of sub.iterable) frames.push(event)
    })()

    const remote = new SessionStore({ stateDir: dir })
    await remote.load()
    try {
      remote.upsert(makeMeta('remote', { title: 'first' }))
      await remote.flush()
      await sm.syncSessionIndexFromDisk()
      await vi.waitFor(() => {
        expect(frames.some((event) => event.kind === 'created' && event.session.id === 'remote')).toBe(true)
      })

      remote.patch('remote', { title: 'renamed', lastActivityAt: 10 })
      await remote.flush()
      await sm.syncSessionIndexFromDisk()
      await vi.waitFor(() => {
        expect(frames.some((event) => event.kind === 'update' && event.session.title === 'renamed')).toBe(true)
      })

      remote.remove('remote')
      await remote.flush()
      await sm.syncSessionIndexFromDisk()
      await vi.waitFor(() => {
        expect(frames.some((event) => event.kind === 'removed' && event.id === 'remote')).toBe(true)
      })
    } finally {
      sub.unsubscribe()
      await sm.shutdown()
    }
  })

  it('broadcasts rows a local flush merged before the poll tick', async () => {
    dir = tempDir('session-index-sync-flush')
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const providers = new ProviderRegistry()
    providers.register(new NativeProvider({ stateDir: dir, ports: makeNativePorts({ stateDir: dir }) }))
    const sm = new SessionManager({ store, providers, defaultProvider: 'native' })
    const sub = sm.subscribeGlobal()
    const frames: GlobalSessionEvent[] = []
    void (async () => {
      for await (const event of sub.iterable) frames.push(event)
    })()

    const remote = new SessionStore({ stateDir: dir })
    await remote.load()
    remote.upsert(makeMeta('remote-flush', { title: 'remote' }))
    await remote.flush()

    // The local flush's merge adopts the remote row and queues it; the read
    // poll would see nothing new afterwards, so this path must broadcast too.
    store.upsert(makeMeta('local-flush', { title: 'local' }))
    await store.flush()
    await sm.syncSessionIndexFromDisk()
    await vi.waitFor(() => {
      expect(frames.some((event) => event.kind === 'created' && event.session.id === 'remote-flush')).toBe(true)
    })

    sub.unsubscribe()
    await sm.shutdown()
  })
})