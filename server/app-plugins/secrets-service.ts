// Per-plugin secrets storage.
//
// v1 is honest about the storage backend: when the system keychain is
// unavailable (the default in v1 — no cross-platform keychain binding yet),
// secrets are written to <stateDir>/app-plugins/secrets/<id>.json with 0600
// perms. Both hosts share the file; reads cache by file revision and writes
// are read-merge-write under the shared file lock so one host's key set does
// not erase the other's.
//
// Secrets are never returned in bulk — only via per-key get, and only to the
// plugin's own service (never to the client).

import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogger } from '../log.js'
import { writeAtomic } from '../json-file-store.js'
import { jsonFileRevision, withJsonFileLock } from './json-file-lock.js'

const log = createLogger('app-plugins:secrets')

export type SecretsBackend = 'keychain' | 'plaintext'

export class SecretsService {
  readonly backend: SecretsBackend
  private cache: Record<string, string> | null = null
  private revision: string | undefined
  private loading: Promise<void> | null = null

  constructor(
    private readonly pluginId: string,
    private readonly stateDir: string,
  ) {
    // v1: no keychain binding — always plaintext (0600). The field reports
    // the REAL mode, not an aspiration.
    this.backend = 'plaintext'
  }

  private file(): string {
    return join(this.stateDir, 'app-plugins', 'secrets', `${this.pluginId}.json`)
  }

  private async readFromDisk(): Promise<Record<string, string>> {
    try {
      const raw = await fs.readFile(this.file(), 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') out[key] = value
      }
      return out
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code !== 'ENOENT') log.warn(`[${this.pluginId}] failed to read secrets: ${e.message}`)
      return {}
    }
  }

  private async load(): Promise<Record<string, string>> {
    if (this.loading) return this.loading.then(() => this.cache!)
    const revision = await jsonFileRevision(this.file())
    if (this.cache && revision === this.revision) return this.cache
    this.loading = (async () => {
      this.cache = await this.readFromDisk()
      const after = await jsonFileRevision(this.file())
      // A write between the revision probe and the read forces a re-read.
      this.revision = revision === after ? after : undefined
    })().finally(() => {
      this.loading = null
    })
    await this.loading
    return this.cache!
  }

  async get(key: string): Promise<{ value: string } | { found: false }> {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return { found: false }
    const data = await this.load()
    if (!Object.prototype.hasOwnProperty.call(data, key)) return { found: false }
    return { value: data[key] }
  }

  async set(key: string, value: string): Promise<void> {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`illegal secret key: ${key}`)
    }
    await this.mutate((data) => {
      data[key] = value
      return true
    })
  }

  async delete(key: string): Promise<void> {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return
    await this.mutate((data) => {
      if (!Object.prototype.hasOwnProperty.call(data, key)) return false
      delete data[key]
      return true
    })
  }

  private async mutate(change: (data: Record<string, string>) => boolean): Promise<void> {
    const file = this.file()
    await withJsonFileLock(file, async () => {
      const data = await this.readFromDisk()
      const changed = change(data)
      this.cache = data
      if (changed) await writeAtomic(dirname(file), file, data)
      this.revision = await jsonFileRevision(file)
    })
  }
}