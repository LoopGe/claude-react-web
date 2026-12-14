import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SecretsService } from './secrets-service.js'

describe('SecretsService cross-host merge', () => {
  let stateDir: string

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'secrets-store-'))
  })
  afterEach(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))

  it('sets, reads and deletes a secret; backend is plaintext', async () => {
    const service = new SecretsService('p', stateDir)
    expect(service.backend).toBe('plaintext')
    await service.set('apiKey', 'one')
    expect(await service.get('apiKey')).toEqual({ value: 'one' })
    await service.delete('apiKey')
    expect(await service.get('apiKey')).toEqual({ found: false })
  })

  it('merges keys written by another service instance and reloads a remote revision', async () => {
    const a = new SecretsService('p', stateDir)
    const b = new SecretsService('p', stateDir)
    await a.set('a', '1')
    await b.set('b', '2')
    expect(await a.get('b')).toEqual({ value: '2' })
    expect(await b.get('a')).toEqual({ value: '1' })
  })

  it('serializes concurrent writes without losing keys', async () => {
    const a = new SecretsService('p', stateDir)
    const b = new SecretsService('p', stateDir)
    await Promise.all([a.set('a', '1'), b.set('b', '2')])
    const data = await new SecretsService('p', stateDir).get('a')
    expect(data).toEqual({ value: '1' })
    expect(await new SecretsService('p', stateDir).get('b')).toEqual({ value: '2' })
  })

  it('rejects prototype-polluting keys', async () => {
    const service = new SecretsService('p', stateDir)
    await expect(service.set('__proto__', 'x')).rejects.toThrow(/illegal secret key/)
    expect(await service.get('__proto__')).toEqual({ found: false })
  })
})