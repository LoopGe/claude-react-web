import { describe, expect, it, afterEach } from 'vitest'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AppPluginDesiredStore } from './desired-store.js'
import { tempDir } from '../__test-utils__/index.js'
import { emptyDesiredDoc, type DesiredPlugin } from '../../shared/app-plugins/desired.js'

function plugin(over: Partial<DesiredPlugin> = {}): DesiredPlugin {
  return {
    id: 'com.example.demo',
    source: { type: 'local', path: '/tmp/demo', mode: 'store' },
    version: { kind: 'pinned', version: '1.0.0', manifestHash: 'hash' },
    enabled: false,
    grantedPermissions: [],
    addedAt: 1,
    updatedAt: 1,
    ...over,
  }
}

describe('AppPluginDesiredStore', () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('merges field-scoped patches from two hosts', async () => {
    dir = tempDir('ap-desired-patch')
    const a = new AppPluginDesiredStore({ stateDir: dir })
    const b = new AppPluginDesiredStore({ stateDir: dir })
    await a.load()
    await b.load()

    const p = plugin()
    await a.applyBatch({
      patches: [{
        id: p.id,
        create: true,
        source: p.source,
        version: p.version,
        enabled: true,
        grantedPermissions: [{ permission: 'storage', params: {} }],
        addedAt: p.addedAt,
      }],
    })
    await b.reload()
    expect(b.get(p.id)?.enabled).toBe(true)

    // A disables; B grants a permission without echoing the stale enabled bit.
    await a.applyBatch({ patches: [{ id: p.id, enabled: false }] })
    await b.applyBatch({
      patches: [{ id: p.id, grantedPermissions: [{ permission: 'ai.request', params: {} }] }],
    })

    await a.reload()
    const merged = a.get(p.id)!
    expect(merged.enabled).toBe(false)
    expect(merged.grantedPermissions.map((g) => g.permission)).toEqual(['ai.request'])
    expect(merged.version).toEqual(p.version)
  })

  it('clears pending consent with a null patch field', async () => {
    dir = tempDir('ap-desired-consent')
    const store = new AppPluginDesiredStore({ stateDir: dir })
    await store.load()
    await store.applyBatch({
      patches: [{
        id: 'com.example.demo',
        create: true,
        source: { type: 'local', path: '/tmp/demo', mode: 'store' },
        version: { kind: 'pinned', version: '2.0.0' },
        enabled: true,
        grantedPermissions: [],
        pendingConsent: {
          version: '2.0.0',
          manifestHash: 'h2',
          declaredPermissions: [{ permission: 'ai.request', params: {} }],
        },
        addedAt: 1,
      }],
    })
    await store.applyBatch({ patches: [{ id: 'com.example.demo', pendingConsent: null }] })
    expect(store.get('com.example.demo')?.pendingConsent).toBeUndefined()
  })

  it('applies removals and the defaults set, and bumps the revision per write', async () => {
    dir = tempDir('ap-desired-ops')
    const store = new AppPluginDesiredStore({ stateDir: dir })
    await store.load()
    const r0 = store.getRevision()
    await store.applyBatch({
      patches: [{
        id: 'com.example.demo',
        create: true,
        source: { type: 'local', path: '/tmp/demo', mode: 'store' },
        version: { kind: 'linked' },
        enabled: false,
        grantedPermissions: [],
      }],
    })
    expect(store.getRevision()).toBe(r0 + 1)
    await store.setDefaultsHandled(['b', 'a'])
    expect(store.getState().defaultsHandled).toEqual(['a', 'b'])
    await store.applyBatch({ remove: ['com.example.demo'] })
    expect(store.get('com.example.demo')).toBeUndefined()

    const file = JSON.parse(await readFile(join(dir, 'app-plugins', 'desired.json'), 'utf8')) as {
      revision: number
      plugins: Record<string, unknown>
    }
    expect(file.plugins).toEqual({})
    expect(file.revision).toBe(store.getRevision())
  })



  it('a stale create patch preserves the existing enabled/consent intent', async () => {
    dir = tempDir('ap-desired-stale-create')
    const a = new AppPluginDesiredStore({ stateDir: dir })
    const b = new AppPluginDesiredStore({ stateDir: dir })
    await a.load()
    await b.load()
    await a.applyBatch({
      patches: [{
        id: 'com.example.demo',
        create: true,
        source: { type: 'local', path: '/tmp/demo', mode: 'store' },
        version: { kind: 'pinned', version: '1.0.0' },
        enabled: true,
        grantedPermissions: [{ permission: 'storage', params: {} }],
      }],
    })
    // B never saw A's create; its install treats it as a fresh create.
    await b.applyBatch({
      patches: [{
        id: 'com.example.demo',
        create: true,
        source: { type: 'local', path: '/tmp/demo', mode: 'store' },
        version: { kind: 'pinned', version: '1.1.0' },
        enabled: false,
        grantedPermissions: [],
      }],
    })
    await a.reload()
    const merged = a.get('com.example.demo')!
    expect(merged.version).toMatchObject({ kind: 'pinned', version: '1.1.0' })
    expect(merged.enabled).toBe(true)
    expect(merged.grantedPermissions.map((g) => g.permission)).toEqual(['storage'])
  })
  it('refuses mutations when desired.json is corrupt', async () => {
    dir = tempDir('ap-desired-corrupt')
    await mkdir(join(dir, 'app-plugins'), { recursive: true })
    await writeFile(join(dir, 'app-plugins', 'desired.json'), '{ not json', 'utf8')
    const store = new AppPluginDesiredStore({ stateDir: dir })
    await store.load()
    expect(store.isCorrupt()).toBe(true)
    await expect(store.setDefaultsHandled(['x'])).rejects.toThrow(/corrupt/)
    // The file is left untouched for the operator to fix.
    expect(await readFile(join(dir, 'app-plugins', 'desired.json'), 'utf8')).toBe('{ not json')
  })
  it('writeInitial only writes a missing file', async () => {
    dir = tempDir('ap-desired-init')
    const a = new AppPluginDesiredStore({ stateDir: dir })
    const b = new AppPluginDesiredStore({ stateDir: dir })
    expect(await a.writeInitial({ ...emptyDesiredDoc(), defaultsHandled: ['x'] })).toBe(true)
    expect(await b.writeInitial({ ...emptyDesiredDoc(), defaultsHandled: ['y'] })).toBe(false)
    await b.reload()
    expect(b.getState().defaultsHandled).toEqual(['x'])
  })
})