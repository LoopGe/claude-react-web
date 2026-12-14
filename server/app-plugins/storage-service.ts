// Per-plugin partitioned key-value storage (global / workspace / cache).
//
// `global` and `workspace` are shared by both hosts:
//   <stateDir>/app-plugins/data/<id>/storage/<scope>.json
// `cache` is host-local:
//   <stateDir>/app-plugins/hosts/<host>/data/<id>/storage/cache.json
//
// Every scope is one JSON document (a map of key → value). Reads cache by
// file revision; writes are read-merge-write under the shared file lock, so
// two hosts editing different keys cannot lose each other's entries. Quotas
// are enforced against the merged document.

import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogger } from '../log.js'
import { writeAtomic } from '../json-file-store.js'
import { LIMITS, utf8ByteLength } from '../../shared/app-plugins/validation.js'
import { jsonFileRevision, withJsonFileLock } from './json-file-lock.js'

const log = createLogger('app-plugins:storage')

export type StorageScope = 'global' | 'workspace' | 'cache'

const SCOPE_QUOTA: Record<StorageScope, number> = {
  global: LIMITS.storageGlobalBytes,
  workspace: LIMITS.storageWorkspaceBytes,
  cache: LIMITS.storageCacheBytes,
}

interface ScopeStore {
  data: Record<string, unknown>
  revision: string | undefined
  loaded: boolean
}

export interface StorageServiceOptions {
  /** Host-local directory for the `cache` scope (normally
   *  `<stateDir>/app-plugins/hosts/<host>/data/<id>`). Omitting it keeps the
   *  legacy shared layout for tests/older callers. */
  cacheDir?: string
}

export class StorageService {
  private readonly scopes = new Map<StorageScope, ScopeStore>()

  constructor(
    private readonly pluginId: string,
    private readonly dataDir: string,
    private readonly options: StorageServiceOptions = {},
  ) {}

  private file(scope: StorageScope): string {
    if (scope === 'cache' && this.options.cacheDir) {
      return join(this.options.cacheDir, 'storage', 'cache.json')
    }
    return join(this.dataDir, 'storage', `${scope}.json`)
  }

  private async readScope(scope: StorageScope): Promise<Record<string, unknown>> {
    try {
      const raw = await fs.readFile(this.file(scope), 'utf8')
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code !== 'ENOENT') log.warn(`[${this.pluginId}] failed to read ${scope} storage: ${e.message}`)
      return {}
    }
  }

  private async ensureScope(scope: StorageScope): Promise<ScopeStore> {
    let s = this.scopes.get(scope)
    if (!s) {
      s = { data: {}, revision: undefined, loaded: false }
      this.scopes.set(scope, s)
    }
    const revision = await jsonFileRevision(this.file(scope))
    if (s.loaded && revision === s.revision) return s
    s.data = await this.readScope(scope)
    const after = await jsonFileRevision(this.file(scope))
    // A write between the revision probe and the read forces a re-read.
    s.revision = revision === after ? after : undefined
    s.loaded = true
    return s
  }

  async get(scope: StorageScope, key: string): Promise<{ value: unknown } | { found: false }> {
    const s = await this.ensureScope(scope)
    // hasOwnProperty, not `in`, so `__proto__`/`constructor`/`prototype`
    // (inherited from Object.prototype) don't read back as "found".
    if (!Object.prototype.hasOwnProperty.call(s.data, key)) return { found: false }
    return { value: s.data[key] }
  }

  async set(scope: StorageScope, key: string, value: unknown): Promise<{ ok: true } | { ok: false; error: string; quota?: boolean }> {
    const file = this.file(scope)
    try {
      return await withJsonFileLock(file, async () => {
        const current = await this.readScope(scope)
        const serialized = JSON.stringify(value)
        if (serialized === undefined) {
          return { ok: false, error: 'value is not JSON-serializable' }
        }
        if (utf8ByteLength(serialized) > LIMITS.configValueBytes) {
          return { ok: false, error: `value exceeds ${LIMITS.configValueBytes} bytes`, quota: true }
        }
        const next = { ...current, [key]: value }
        const docSize = utf8ByteLength(JSON.stringify(next))
        if (docSize > SCOPE_QUOTA[scope]) {
          return { ok: false, error: `${scope} storage quota exceeded (${docSize} > ${SCOPE_QUOTA[scope]})`, quota: true }
        }
        await writeAtomic(dirname(file), file, next)
        const s = this.scopes.get(scope) ?? { data: {}, revision: undefined, loaded: false }
        s.data = next
        s.revision = await jsonFileRevision(file)
        s.loaded = true
        this.scopes.set(scope, s)
        return { ok: true }
      })
    } catch (err) {
      // A held lock is a normal plugin-facing failure; the plugin can retry.
      return { ok: false, error: (err as Error).message }
    }
  }

  async delete(scope: StorageScope, key: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const file = this.file(scope)
    try {
      return await withJsonFileLock(file, async () => {
        const current = await this.readScope(scope)
        if (!Object.prototype.hasOwnProperty.call(current, key)) {
          const s = this.scopes.get(scope) ?? { data: current, revision: undefined, loaded: false }
          s.data = current
          s.revision = await jsonFileRevision(file)
          s.loaded = true
          this.scopes.set(scope, s)
          return { ok: true }
        }
        delete current[key]
        await writeAtomic(dirname(file), file, current)
        const s = this.scopes.get(scope) ?? { data: {}, revision: undefined, loaded: false }
        s.data = current
        s.revision = await jsonFileRevision(file)
        s.loaded = true
        this.scopes.set(scope, s)
        return { ok: true }
      })
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  }
}