import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { StorageService } from './storage-service.js'
import { LIMITS } from '../../shared/app-plugins/validation.js'

describe('StorageService cross-host scopes', () => {
  let dataDir: string
  let cacheDirA: string
  let cacheDirB: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'storage-shared-'))
    cacheDirA = mkdtempSync(join(tmpdir(), 'storage-cache-a-'))
    cacheDirB = mkdtempSync(join(tmpdir(), 'storage-cache-b-'))
  })
  afterEach(() => {
    for (const dir of [dataDir, cacheDirA, cacheDirB]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('merges global/workspace keys across two services sharing dataDir', async () => {
    const a = new StorageService('p', dataDir, { cacheDir: cacheDirA })
    const b = new StorageService('p', dataDir, { cacheDir: cacheDirB })
    expect(await a.set('global', 'a', 1)).toEqual({ ok: true })
    expect(await b.set('global', 'b', 2)).toEqual({ ok: true })
    expect(await a.set('workspace', 'w', 'x')).toEqual({ ok: true })
    expect(await a.get('global', 'b')).toEqual({ value: 2 })
    expect(await b.get('global', 'a')).toEqual({ value: 1 })
    expect(await b.get('workspace', 'w')).toEqual({ value: 'x' })
  })

  it('serializes concurrent writes from two services without losing keys', async () => {
    const a = new StorageService('p', dataDir, { cacheDir: cacheDirA })
    const b = new StorageService('p', dataDir, { cacheDir: cacheDirB })
    await Promise.all([
      a.set('global', 'a', 1),
      b.set('global', 'b', 2),
    ])
    expect(await new StorageService('p', dataDir).get('global', 'a')).toEqual({ value: 1 })
    expect(await new StorageService('p', dataDir).get('global', 'b')).toEqual({ value: 2 })
  })

  it('keeps cache scope host-local while global stays shared', async () => {
    const a = new StorageService('p', dataDir, { cacheDir: cacheDirA })
    const b = new StorageService('p', dataDir, { cacheDir: cacheDirB })
    expect(await a.set('cache', 'k', 'web')).toEqual({ ok: true })
    expect(await b.set('cache', 'k', 'desktop')).toEqual({ ok: true })
    expect(await a.get('cache', 'k')).toEqual({ value: 'web' })
    expect(await b.get('cache', 'k')).toEqual({ value: 'desktop' })
    expect(existsSync(join(cacheDirA, 'storage', 'cache.json'))).toBe(true)
    expect(existsSync(join(cacheDirB, 'storage', 'cache.json'))).toBe(true)
    expect(existsSync(join(dataDir, 'storage', 'cache.json'))).toBe(false)
  })

  it('enforces the per-value byte limit', async () => {
    const service = new StorageService('p', dataDir, { cacheDir: cacheDirA })
    const result = await service.set('global', 'big', 'x'.repeat(LIMITS.configValueBytes + 1))
    expect(result).toMatchObject({ ok: false, quota: true })
  })

  it('deletes a key and reloads a remote revision', async () => {
    const a = new StorageService('p', dataDir, { cacheDir: cacheDirA })
    const b = new StorageService('p', dataDir, { cacheDir: cacheDirB })
    await a.set('global', 'k', 'v')
    expect(await b.get('global', 'k')).toEqual({ value: 'v' })
    await b.delete('global', 'k')
    expect(await a.get('global', 'k')).toEqual({ found: false })
  })
})