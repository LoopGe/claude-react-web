// Per-host catalog for App Plugin marketplaces.
//
// The shared source of truth is `desired.json` (marketplace URL/local path and
// subdir). This store materializes each desired marketplace for one host:
//   - the shared bare Git cache lives in app-plugins/market-cache/;
//   - this host's working checkout lives in
//     hosts/<host>/marketplace-checkouts/<id>/;
//   - the parsed catalog and lastSha live in hosts/<host>/marketplaces.json.
// Built-in (local, bundled) marketplaces are per host and never in desired.

import { existsSync, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { JsonFileStore, DEFAULT_DIR_NAME } from '../json-file-store.js'
import type { JsonFileStoreOptions } from '../json-file-store.js'
import { acquireFileWriteLease } from '../file-lease.js'
import { HttpError } from '../errors.js'
import { createLogger } from '../log.js'
import { assertHttpsUrl } from '../git-clone.js'
import { validateRelativePath } from '../../shared/app-plugins/path-security.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import { AppPluginDesiredStore } from './desired-store.js'
import {
  ensureMarketplaceCheckout,
  marketplaceCheckoutDir,
} from './marketplace-cache.js'
import { parseAppPluginMarketplaceAuto } from './marketplace-parser.js'
import { appPluginHostRoot, resolveAppPluginHostId, type AppPluginHostId } from './host-paths.js'
import { OperationQueue } from './operation-queue.js'
import type {
  AppPluginMarketplaceManifest,
  AppPluginMarketplaceRecord,
  AppPluginMarketplaceSource,
} from '../../shared/app-plugins/marketplace.js'
import type { DesiredMarketplace } from '../../shared/app-plugins/desired.js'

const log = createLogger('app-plugins:mp-store')
const LOCK_WAIT_MS = 30_000

interface AppPluginMarketplacesFileShape {
  version: 1
  marketplaces: Record<string, AppPluginMarketplaceRecord>
}

export interface AppPluginMarketplaceStoreOptions extends JsonFileStoreOptions {
  host?: 'web' | 'desktop'
  desiredStore?: AppPluginDesiredStore
}

export class AppPluginMarketplaceStore extends JsonFileStore<AppPluginMarketplaceRecord> {
  readonly host: AppPluginHostId
  readonly desiredStore: AppPluginDesiredStore
  private readonly operations = new OperationQueue()

  constructor(opts: AppPluginMarketplaceStoreOptions = {}) {
    const host = resolveAppPluginHostId(opts.host)
    super(opts, `app-plugins/hosts/${host}/marketplaces.json`, DEFAULT_DIR_NAME, 'app-plugins:mp-store')
    this.host = host
    this.desiredStore = opts.desiredStore ?? new AppPluginDesiredStore({ stateDir: opts.stateDir })
  }

  protected getKey(record: AppPluginMarketplaceRecord): string {
    return record.id
  }

  protected parseItems(raw: string): AppPluginMarketplaceRecord[] {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn(`${this.file} is not an object; ignoring`)
      return []
    }
    const obj = parsed as Partial<AppPluginMarketplacesFileShape>
    if (!obj.marketplaces || typeof obj.marketplaces !== 'object' || Array.isArray(obj.marketplaces)) return []
    const entries: AppPluginMarketplaceRecord[] = []
    for (const [id, value] of Object.entries(obj.marketplaces)) {
      const coerced = coerceRecord(value, id)
      if (coerced) entries.push(coerced)
    }
    return entries
  }

  protected serializeForWrite(items: AppPluginMarketplaceRecord[]): unknown {
    const marketplaces: Record<string, AppPluginMarketplaceRecord> = {}
    for (const r of items) marketplaces[r.id] = r
    return { version: 1, marketplaces } satisfies AppPluginMarketplacesFileShape
  }

  /** Load this host's catalog. Host web adopts the pre-split shared file on
   *  first read so existing marketplaces remain visible without a migration
   *  copy (the first flush writes the per-host file). */
  async load(): Promise<AppPluginMarketplaceRecord[]> {
    await this.desiredStore.load()
    let raw: string | undefined
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`failed to read ${this.file}: ${(err as Error).message}`)
      }
    }
    if (raw === undefined && this.host === 'web') {
      try {
        raw = await fs.readFile(legacyMarketplacesFile(this.dir), 'utf8')
        log.info('adopted the pre-split marketplace catalog for the web host')
      } catch {
        /* no legacy catalog */
      }
    }
    if (raw !== undefined) {
      try {
        this.initEntries(this.parseItems(raw))
      } catch (err) {
        log.warn(`could not parse ${this.file}: ${(err as Error).message}`)
      }
    }
    return this.list()
  }

  /** Deterministic checkout destination for a freshly-generated id. */
  cloneDirFor(id: string): string {
    return marketplaceCheckoutDir(this.dir, this.host, id)
  }

  /** Derive a URL-safe slug from a marketplace URL. */
  generateId(url: string): string {
    const stem = deriveSlug(url)
    const taken = (id: string): boolean => this.has(id) || this.desiredStore.getState().marketplaces[id] !== undefined
    if (!taken(stem)) return stem
    for (let i = 2; i < 1000; i++) {
      const candidate = `${stem}-${i}`
      if (!taken(candidate)) return candidate
    }
    return `${stem}-${Date.now()}`
  }

  /** Adopt the other host's desired marketplaces for this host and drop
   *  catalogs whose source was removed. Built-in local catalogs are per host
   *  and never appear in desired. */
  async syncDesired(): Promise<void> {
    return this.runHostOperation(async () => {
      await this.desiredStore.load()
      if (this.desiredStore.isCorrupt()) return
      const desired = this.desiredStore.getState().marketplaces
      for (const entry of Object.values(desired)) {
        const existing = this.get(entry.id)
        const sourceSame = existing !== undefined
          && JSON.stringify(existing.source) === JSON.stringify(entry.source)
        const materialized = existing !== undefined
          && (entry.source.type === 'local'
            ? existing.cloneDir === entry.source.path
            : existsSync(existing.cloneDir))
        if (sourceSame && materialized) continue
        try {
          await this.ensureDesired(entry)
        } catch (err) {
          log.warn(`[${entry.id}] marketplace materialization failed: ${(err as Error).message}`)
        }
      }
      for (const record of this.list()) {
        if (record.id === BUILTIN_MARKETPLACE_ID || desired[record.id]) continue
        await this.removeLocal(record.id)
      }
      await this.flush()
    })
  }

  /** Ensure this host's materialization for one desired marketplace. */
  async ensureForInstall(desired: DesiredMarketplace, commit?: string): Promise<AppPluginMarketplaceRecord> {
    return this.runHostOperation(async () => {
      const record = await this.ensureDesired(desired, commit)
      await this.flush()
      return record
    })
  }

  /** Clone/checkout + parse a new desired marketplace, called under the host
   *  lock. Updates the shared display name/subdir when auto-detection healed
   *  them. */
  private async ensureDesired(desired: DesiredMarketplace, commit?: string): Promise<AppPluginMarketplaceRecord> {
    const existing = this.get(desired.id)
    let cloneDir: string
    let lastSha = ''
    let checkoutUpdated = false
    if (desired.source.type === 'local') {
      cloneDir = desired.source.path
    } else {
      const checkout = await ensureMarketplaceCheckout({
        stateDir: this.dir,
        host: this.host,
        id: desired.id,
        source: desired.source,
        fetch: false,
        ...(commit === undefined ? {} : { commit }),
      })
      cloneDir = checkout.dir
      lastSha = checkout.sha
      checkoutUpdated = checkout.updated
    }
    let parsed: { subdir?: string; manifest: AppPluginMarketplaceManifest }
    try {
      parsed = await parseAppPluginMarketplaceAuto(cloneDir, desired.subdir)
    } catch (err) {
      throw new HttpError(400, `marketplace parse failed: ${(err as Error).message}`)
    }
    const now = Date.now()
    const record: AppPluginMarketplaceRecord = {
      id: desired.id,
      displayName: parsed.manifest.name ?? desired.displayName ?? desired.id,
      source: desired.source,
      ...(parsed.subdir === undefined ? {} : { subdir: parsed.subdir }),
      cloneDir,
      addedAt: existing?.addedAt ?? desired.addedAt ?? now,
      lastRefreshedAt: now,
      lastSha,
      manifest: parsed.manifest,
    }
    this.upsert(record)
    if (desired.displayName !== record.displayName || desired.subdir !== record.subdir) {
      await this.desiredStore.putMarketplace({
        ...desired,
        displayName: record.displayName,
        ...(record.subdir === undefined ? {} : { subdir: record.subdir }),
        updatedAt: now,
      })
    }
    if (checkoutUpdated) {
      log.info(`materialized marketplace ${record.id} (${record.manifest.plugins.length} plugin(s))`)
    }
    return record
  }

  /** Add a https marketplace: persist the shared source first, then this
   *  host's checkout/catalog. A failed clone/parse rolls the desired entry
   *  back so the other host does not inherit a broken source. */
  async addByUrl(opts: { url: string; ref?: string; subdir?: string }): Promise<{ record: AppPluginMarketplaceRecord }> {
    return this.runHostOperation(async () => {
      assertHttpsUrl(opts.url)
      let explicitSubdir: string | undefined
      if (opts.subdir && opts.subdir.trim()) {
        explicitSubdir = opts.subdir.trim()
        const subErr = validateRelativePath(explicitSubdir, { isWindows: process.platform === 'win32' })
        if (subErr) throw new HttpError(400, `invalid subdir: ${subErr}`)
      }
      await this.desiredStore.load()
      const id = this.generateId(opts.url)
      const now = Date.now()
      const desired: DesiredMarketplace = {
        id,
        displayName: deriveSlug(opts.url),
        source: { type: 'https', url: opts.url, ...(opts.ref ? { ref: opts.ref } : {}) },
        ...(explicitSubdir ? { subdir: explicitSubdir } : {}),
        addedAt: now,
        updatedAt: now,
      }
      await this.desiredStore.putMarketplace(desired)
      try {
        const record = await this.ensureDesired(desired)
        await this.flush()
        return { record }
      } catch (err) {
        await this.desiredStore.removeMarketplace(id).catch(() => undefined)
        throw err
      }
    })
  }

  /** Refresh this host's catalog: fetch the shared bare cache to its current
   *  tip, recreate the local checkout, and re-parse. */
  async refresh(id: string): Promise<{ record: AppPluginMarketplaceRecord; updated: boolean }> {
    return this.runHostOperation(async () => {
      await this.desiredStore.load()
      const record = this.get(id)
      if (!record) throw new HttpError(404, 'marketplace not found')
      const desired = this.desiredStore.getState().marketplaces[id]
      let parsed: { subdir?: string; manifest: AppPluginMarketplaceManifest }
      let cloneDir = record.cloneDir
      let lastSha = record.lastSha
      let updated = false
      if (record.source.type === 'local') {
        try {
          parsed = await parseAppPluginMarketplaceAuto(record.cloneDir, record.subdir)
        } catch (err) {
          throw new HttpError(400, `marketplace parse failed: ${(err as Error).message}`)
        }
      } else {
        let checkout
        try {
          checkout = await ensureMarketplaceCheckout({
            stateDir: this.dir,
            host: this.host,
            id,
            source: record.source,
            fetch: true,
          })
        } catch (err) {
          throw new HttpError(400, `refresh failed: ${(err as Error).message}`)
        }
        cloneDir = checkout.dir
        updated = checkout.sha !== record.lastSha
        lastSha = checkout.sha
        try {
          parsed = await parseAppPluginMarketplaceAuto(cloneDir, record.subdir)
        } catch (err) {
          throw new HttpError(400, `marketplace parse failed: ${(err as Error).message}`)
        }
      }
      const now = Date.now()
      const next: AppPluginMarketplaceRecord = {
        ...record,
        displayName: parsed.manifest.name ?? record.displayName,
        subdir: parsed.subdir,
        cloneDir,
        lastRefreshedAt: now,
        lastSha,
        manifest: parsed.manifest,
      }
      this.upsert(next)
      if (desired && (desired.displayName !== next.displayName || desired.subdir !== next.subdir)) {
        await this.desiredStore.putMarketplace({
          ...desired,
          displayName: next.displayName,
          ...(next.subdir === undefined ? {} : { subdir: next.subdir }),
          updatedAt: now,
        })
      }
      await this.flush()
      return { record: next, updated }
    })
  }

  /** Remove a marketplace from desired and from this host. A local bundled
   *  source dir is left on disk; an https per-host checkout is deleted. The
   *  shared bare cache is retained for a later cache GC. */
  async removeMarketplace(id: string): Promise<void> {
    return this.runHostOperation(async () => {
      await this.desiredStore.removeMarketplace(id)
      await this.removeLocal(id)
      await this.flush()
    })
  }

  /** Compatibility name used by the CLI/tests; now also drops the desired
   *  source so the other host follows. */
  async removeEntry(id: string): Promise<void> {
    return this.removeMarketplace(id)
  }

  private async removeLocal(id: string): Promise<void> {
    const record = this.get(id)
    if (!record) return
    this.remove(id)
    if (record.source.type === 'https' && record.cloneDir) {
      await fs.rm(record.cloneDir, { recursive: true, force: true, maxRetries: 3 }).catch((err) => {
        log.warn(`could not remove checkout ${record.cloneDir}: ${(err as Error).message}`)
      })
    }
  }

  /** True when this host has never written its catalog (the built-in seed
   *  boundary). The pre-split web catalog also counts as initialized. */
  isFirstRun(): boolean {
    if (existsSync(this.file)) return false
    if (this.host === 'web' && existsSync(legacyMarketplacesFile(this.dir))) return false
    return true
  }

  async seedBuiltinIfFirstRun(record: AppPluginMarketplaceRecord): Promise<boolean> {
    if (!this.isFirstRun()) return false
    if (this.has(record.id)) return false
    this.upsert(record)
    await this.flush()
    return true
  }

  override async flush(): Promise<void> {
    try {
      await fs.mkdir(dirname(this.file), { recursive: true })
    } catch {
      /* fall through; super.flush handles the write failure */
    }
    return super.flush()
  }

  /** Serialize this host's marketplace operations (in-process queue + file
   *  lease) so add/refresh/remove and plugin materialization cannot rewrite
   *  the same checkout concurrently. */
  private runHostOperation<T>(operation: () => Promise<T>): Promise<T> {
    return this.operations.run(async () => {
      const lockPath = join(appPluginHostRoot(this.dir, this.host), 'marketplace-ops.lock')
      await fs.mkdir(dirname(lockPath), { recursive: true })
      const deadline = Date.now() + LOCK_WAIT_MS
      let lease
      for (;;) {
        try {
          lease = acquireFileWriteLease(lockPath, () => new Error('marketplace operation is in progress'))
          break
        } catch (err) {
          if (Date.now() >= deadline) {
            throw new HttpError(409, `another marketplace operation is in progress (${(err as Error).message})`)
          }
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
      try {
        return await operation()
      } finally {
        lease.release()
      }
    })
  }
}

function legacyMarketplacesFile(stateDir: string): string {
  return join(stateDir, 'app-plugins', 'marketplaces.json')
}

/** Coerce a raw JSON record into a trusted marketplace record. */
function coerceRecord(raw: unknown, fallbackId: string): AppPluginMarketplaceRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && r.id ? r.id : fallbackId
  const source = r.source as Record<string, unknown> | undefined
  if (!source) return null
  let coercedSource: AppPluginMarketplaceSource
  if (source.type === 'https' && typeof source.url === 'string') {
    coercedSource = {
      type: 'https',
      url: source.url,
      ref: typeof source.ref === 'string' ? source.ref : undefined,
    }
  } else if (source.type === 'local' && typeof source.path === 'string' && source.path) {
    coercedSource = { type: 'local', path: source.path }
  } else {
    return null
  }
  if (typeof r.cloneDir !== 'string' || !r.cloneDir) return null
  let coercedSubdir: string | undefined
  if (r.subdir !== undefined) {
    if (typeof r.subdir !== 'string' || !r.subdir) return null
    const subErr = validateRelativePath(r.subdir, { isWindows: process.platform === 'win32' })
    if (subErr) return null
    coercedSubdir = r.subdir
  }
  const manifest = (r.manifest && typeof r.manifest === 'object' && !Array.isArray(r.manifest)
    ? r.manifest
    : { plugins: [] }) as AppPluginMarketplaceRecord['manifest']
  return {
    id,
    displayName: typeof r.displayName === 'string' && r.displayName ? r.displayName : id,
    source: coercedSource,
    subdir: coercedSubdir,
    cloneDir: r.cloneDir,
    addedAt: typeof r.addedAt === 'number' ? r.addedAt : 0,
    lastRefreshedAt: typeof r.lastRefreshedAt === 'number' ? r.lastRefreshedAt : 0,
    lastSha: typeof r.lastSha === 'string' ? r.lastSha : '',
    manifest,
  }
}

function deriveSlug(url: string): string {
  const raw = url.trim().replace(/^https:\/\//, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  const segs = raw.split('/').filter(Boolean)
  const last = segs[segs.length - 1] ?? ''
  const sanitised = last.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
  if (sanitised && sanitised.length > 0 && sanitised.length <= 64) return sanitised
  return 'marketplace'
}