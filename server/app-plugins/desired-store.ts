// Shared desired-state store for App Plugins.
//
// Every mutation is a read-modify-write under `<desired.json>.lock`, so two
// hosts can change different plugins concurrently without overwriting each
// other. The file is a complete declarative map; removal is an explicit op,
// not an inferred absence, so no tombstones are needed.

import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic, DEFAULT_DIR_NAME } from '../json-file-store.js'
import { acquireFileWriteLease, type FileWriteLease } from '../file-lease.js'
import { createLogger } from '../log.js'
import { homedir } from 'node:os'
import {
  coerceDesiredDoc,
  desiredPluginSignature,
  emptyDesiredDoc,
  type AppPluginDesiredDoc,
  type DesiredMarketplace,
  type DesiredPlugin,
  type DesiredPluginPatch,
} from '../../shared/app-plugins/desired.js'

const log = createLogger('app-plugins:desired')
const FILE_NAME = 'desired.json'
const LOCK_WAIT_ATTEMPTS = 500

export class DesiredStoreBusyError extends Error {
  constructor() {
    super('app plugin desired state is locked by another process')
    this.name = 'DesiredStoreBusyError'
  }
}

export interface AppPluginDesiredStoreOptions {
  stateDir?: string
}

export class AppPluginDesiredStore {
  private readonly root: string
  private readonly file: string
  private readonly lockPath: string
  private doc: AppPluginDesiredDoc = emptyDesiredDoc()
  private corrupt = false
  private writing: Promise<void> = Promise.resolve()

  constructor(opts: AppPluginDesiredStoreOptions = {}) {
    const stateDir = opts.stateDir ?? join(homedir(), DEFAULT_DIR_NAME)
    this.root = join(stateDir, 'app-plugins')
    this.file = join(this.root, FILE_NAME)
    this.lockPath = `${this.file}.lock`
  }

  async load(): Promise<AppPluginDesiredDoc> {
    this.doc = await this.read()
    return this.doc
  }

  getState(): AppPluginDesiredDoc {
    return this.doc
  }

  get(id: string): DesiredPlugin | undefined {
    return this.doc.plugins[id]
  }

  getRevision(): number {
    return this.doc.revision
  }

  isCorrupt(): boolean {
    return this.corrupt
  }

  /** Re-read the shared file; returns whether the revision changed. */
  async reload(): Promise<boolean> {
    const before = this.doc.revision
    this.doc = await this.read()
    return this.doc.revision !== before
  }

  async setPlugin(entry: DesiredPlugin): Promise<boolean> {
    return this.mutate((doc) => {
      const current = doc.plugins[entry.id]
      if (current && desiredPluginSignature(current) === desiredPluginSignature(entry)) return false
      doc.plugins[entry.id] = entry
      return true
    })
  }

  async removePlugin(id: string): Promise<boolean> {
    return this.mutate((doc) => {
      if (!doc.plugins[id]) return false
      delete doc.plugins[id]
      return true
    })
  }

  /** Apply one merged-store flush. Patches are field-scoped and applied to
   *  the freshly read document under the lock. */
  async applyBatch(batch: {
    patches?: DesiredPluginPatch[]
    remove?: string[]
    defaultsHandled?: string[]
  }): Promise<boolean> {
    return this.mutate((doc) => {
      let changed = false
      for (const id of batch.remove ?? []) {
        if (doc.plugins[id]) {
          delete doc.plugins[id]
          changed = true
        }
      }
      for (const patch of batch.patches ?? []) {
        const current = doc.plugins[patch.id]
        if (!current) {
          if (!patch.create || !patch.source || !patch.version) continue
          doc.plugins[patch.id] = {
            id: patch.id,
            source: patch.source,
            version: patch.version,
            enabled: patch.enabled ?? false,
            grantedPermissions: patch.grantedPermissions ?? [],
            ...(patch.pendingConsent ? { pendingConsent: patch.pendingConsent } : {}),
            ...(patch.consentManifestHash ? { consentManifestHash: patch.consentManifestHash } : {}),
            addedAt: patch.addedAt ?? Date.now(),
            updatedAt: Date.now(),
          }
          changed = true
          continue
        }
        if (patch.create) {
          // A local cache may be older than the file. The other host has
          // already created this entry; treat the local "create" as an
          // install/update of source+version only and preserve its
          // enabled/consent intent.
          const next: DesiredPlugin = { ...current }
          if (patch.source !== undefined) next.source = patch.source
          if (patch.version !== undefined) next.version = patch.version
          if (JSON.stringify(next) === JSON.stringify(current)) continue
          next.updatedAt = Date.now()
          doc.plugins[patch.id] = next
          changed = true
          continue
        }
        const next: DesiredPlugin = { ...current }
        if (patch.source !== undefined) next.source = patch.source
        if (patch.version !== undefined) next.version = patch.version
        if (patch.enabled !== undefined) next.enabled = patch.enabled
        if (patch.grantedPermissions !== undefined) next.grantedPermissions = patch.grantedPermissions
        if (patch.pendingConsent !== undefined) {
          if (patch.pendingConsent) next.pendingConsent = patch.pendingConsent
          else delete next.pendingConsent
        }
        if (patch.consentManifestHash !== undefined) {
          if (patch.consentManifestHash) next.consentManifestHash = patch.consentManifestHash
          else delete next.consentManifestHash
        }
        if (patch.addedAt !== undefined) next.addedAt = patch.addedAt
        if (JSON.stringify(next) === JSON.stringify(current)) continue
        next.updatedAt = Date.now()
        doc.plugins[patch.id] = next
        changed = true
      }
      if (batch.defaultsHandled) {
        const next = [...new Set(batch.defaultsHandled)].sort()
        if (next.length !== doc.defaultsHandled.length
          || next.some((id, index) => id !== doc.defaultsHandled[index])) {
          doc.defaultsHandled = next
          changed = true
        }
      }
      return changed
    })
  }

  async putMarketplace(entry: DesiredMarketplace): Promise<boolean> {
    return this.mutate((doc) => {
      const current = doc.marketplaces[entry.id]
      if (current && JSON.stringify(current) === JSON.stringify(entry)) return false
      doc.marketplaces[entry.id] = entry
      return true
    })
  }

  async removeMarketplace(id: string): Promise<boolean> {
    return this.mutate((doc) => {
      if (!doc.marketplaces[id]) return false
      delete doc.marketplaces[id]
      return true
    })
  }

  async setDefaultsHandled(ids: string[]): Promise<boolean> {
    return this.mutate((doc) => {
      const next = [...new Set(ids)].sort()
      if (next.length === doc.defaultsHandled.length
        && next.every((id, index) => id === doc.defaultsHandled[index])) {
        return false
      }
      doc.defaultsHandled = next
      return true
    })
  }

  /** Migration only: write the first document if no file exists yet. */
  async writeInitial(doc: AppPluginDesiredDoc): Promise<boolean> {
    return this.withLock(async () => {
      try {
        await readFile(this.file, 'utf8')
        return false
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      const next = coerceDesiredDoc({ ...doc, revision: Math.max(1, doc.revision) })
      await writeAtomic(this.root, this.file, next)
      this.doc = next
        return true
    })
  }

  private async read(): Promise<AppPluginDesiredDoc> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`failed to read ${this.file}: ${(err as Error).message}`)
      }
      this.corrupt = false
      return emptyDesiredDoc()
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      const doc = coerceDesiredDoc(parsed)
      const rawPlugins = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { plugins?: unknown }).plugins
        : undefined
      if (rawPlugins && typeof rawPlugins === 'object' && !Array.isArray(rawPlugins)
        && Object.keys(rawPlugins).length !== Object.keys(doc.plugins).length) {
        throw new Error('one or more desired plugin entries are invalid')
      }
      this.corrupt = false
      return doc
    } catch (err) {
      // A semantic parse failure must not be read as "no plugins": that
      // would make a host drop every pointer it owns. Refuse mutations and
      // let the operator fix or remove the file.
      this.corrupt = true
      log.warn(`${this.file} is corrupt; desired-state mutations are disabled: ${(err as Error).message}`)
      return emptyDesiredDoc()
    }
  }

  private async mutate(mutator: (doc: AppPluginDesiredDoc) => boolean): Promise<boolean> {
    if (this.corrupt) throw new Error('app plugin desired state is corrupt; fix or remove desired.json')
    let changed = false
    const run = this.writing.then(async () => {
      changed = await this.withLock(async () => {
        const current = await this.read()
        const next = structuredClone(current)
        if (!mutator(next)) {
          this.doc = current
          return false
        }
        next.revision = Math.max(current.revision, this.doc.revision) + 1
        next.updatedAt = Date.now()
        await writeAtomic(this.root, this.file, next)
        this.doc = next
            return true
      })
    })
    this.writing = run.catch(() => undefined)
    await run
    return changed
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true })
    let lease: FileWriteLease | null = null
    for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
      try {
        lease = acquireFileWriteLease(this.lockPath, () => new DesiredStoreBusyError())
        break
      } catch (err) {
        if (!(err instanceof DesiredStoreBusyError)) throw err
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    if (!lease) throw new DesiredStoreBusyError()
    try {
      return await fn()
    } finally {
      lease.release()
    }
  }
}