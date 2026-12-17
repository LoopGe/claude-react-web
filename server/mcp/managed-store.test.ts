import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ManagedMcpStore, managedMcpCredentialKey } from './managed-store.js'

describe('ManagedMcpStore', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crw-managed-mcp-store-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('loads an empty list when the file is missing', async () => {
    const store = new ManagedMcpStore({ stateDir: dir })
    expect(await store.load()).toEqual([])
    expect(store.list()).toEqual([])
  })

  it('persists OAuth state keyed by credential key and reloads it', async () => {
    const store = new ManagedMcpStore({ stateDir: dir })
    await store.load()
    store.upsert({
      credentialKey: managedMcpCredentialKey('linear'),
      server: 'linear',
      oauth: { tokens: { access_token: 'tok', token_type: 'Bearer' }, lastAuthorizedAt: 7 },
      updatedAt: 1,
    })
    await store.flush()

    const raw = JSON.parse(readFileSync(join(dir, 'mcp-connectors.json'), 'utf8'))
    expect(raw['mcp-client/linear']).toMatchObject({
      credentialKey: 'mcp-client/linear',
      server: 'linear',
      oauth: { tokens: { access_token: 'tok', token_type: 'Bearer' }, lastAuthorizedAt: 7 },
    })

    const reloaded = new ManagedMcpStore({ stateDir: dir })
    const entries = await reloaded.load()
    expect(entries).toHaveLength(1)
    expect(entries[0].credentialKey).toBe('mcp-client/linear')
    expect(entries[0].oauth?.tokens?.access_token).toBe('tok')
  })

  it('ignores a corrupt file and drops records that are not usable', async () => {
    writeFileSync(join(dir, 'mcp-connectors.json'), '{not json', 'utf8')
    const store = new ManagedMcpStore({ stateDir: dir })
    expect(await store.load()).toEqual([])

    writeFileSync(join(dir, 'mcp-connectors.json'), JSON.stringify({
      good: { server: 'good', oauth: { tokens: { access_token: 't', token_type: 'Bearer' } }, updatedAt: 2 },
      badOauth: { server: 'bad', oauth: { tokens: 'nope' }, updatedAt: 3 },
      notAnObject: 'x',
      __proto__: { server: 'proto' },
    }), 'utf8')
    const second = new ManagedMcpStore({ stateDir: dir })
    const entries = await second.load()
    expect(entries.map((entry) => entry.credentialKey).sort()).toEqual(['badOauth', 'good'])
    const bad = entries.find((entry) => entry.credentialKey === 'badOauth')
    expect(bad?.oauth).toBeUndefined()
  })

  it('merges a record written by the other host on sync', async () => {
    const a = new ManagedMcpStore({ stateDir: dir })
    const b = new ManagedMcpStore({ stateDir: dir })
    await a.load()
    await b.load()

    a.upsert({
      credentialKey: 'mcp-client/notion',
      server: 'notion',
      oauth: { tokens: { access_token: 'shared', token_type: 'Bearer' } },
      updatedAt: 10,
    })
    await a.flush()
    const diff = await b.syncFromDisk()
    expect(diff.created.map((entry) => entry.credentialKey)).toEqual(['mcp-client/notion'])
    expect(b.get('mcp-client/notion')?.oauth?.tokens?.access_token).toBe('shared')
  })
})
