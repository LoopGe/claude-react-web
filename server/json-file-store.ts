// Shared base class for debounced, atomic JSON file persistence.
//
// Extracts the common pattern used by SessionStore (persistence.ts) and
// McpConfigStore (mcp-config.ts): an in-memory Map backed by a JSON file
// with debounced writes, atomic tmp+rename, and serialized flush scheduling.

import { promises as fs } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { createLogger, type Logger } from './log.js'
import { DEBOUNCE_MS } from './constants.js'
import { DEFAULT_DIR_NAME } from '../shared/transcript-format.js'
import { acquireFileWriteLease } from './file-lease.js'

// Re-exported for the store subclasses that reference it via this module.
export { DEBOUNCE_MS }
// The default state-directory name lives in shared/transcript-format.ts
// (neutral, host-free); re-exported so host consumers can keep importing it
// from here.
export { DEFAULT_DIR_NAME }

export interface JsonFileStoreOptions {
  /** Override the state directory (CLI --state-dir). */
  stateDir?: string
}

/** Changes a shared store observed in its on-disk file since the last local
 *  write. Created/updated entries are already adopted into the in-memory map;
 *  the caller decides what to broadcast. */
export interface StoreIndexSync<T> {
  created: T[]
  updated: Array<{ previous: T; next: T }>
  removed: string[]
}

/** Cross-process contention on a store's `<file>.lock`. The writer waits a
 *  short budget for the holder, then the base flush re-marks dirty and logs. */
export class StoreFileLockedError extends Error {
  constructor(message = 'store file is locked by another process') {
    super(message)
    this.name = 'StoreFileLockedError'
  }
}

/**
 * Abstract base for a Map-backed JSON file store with debounced atomic writes.
 *
 * Subclasses implement three template methods to control serialization format:
 *   - `getKey(item)` — extract the map key from an entry
 *   - `parseItems(raw)` — parse the raw file into entries
 *   - `serializeForWrite(items)` — convert the snapshot to the on-disk shape
 */
export abstract class JsonFileStore<T> {
  protected readonly dir: string
  protected readonly file: string
  protected readonly index = new Map<string, T>()
  private dirty = false
  private timer: NodeJS.Timeout | null = null
  /** Set by close(): flushes still write, but no new debounce timer is armed. */
  private closed = false
  /** Serialises concurrent flushes so we never start a write while a previous
   *  one is still renaming in. */
  private writing: Promise<void> = Promise.resolve()
  /** Label for log messages — set by subclass for clarity. */
  protected label: string
  /** Scope logger created from `this.label`. */
  private readonly storeLog: Logger

  /** Merge bookkeeping, used only when `sharedAcrossProcesses` is true. */
  private base = new Map<string, T>()
  private localUpserts = new Set<string>()
  private localRemoves = new Set<string>()
  private clearAllRequested = false
  private orderDirty = false
  private pendingBase: Map<string, T> | null = null
  private pendingUpserts = new Set<string>()
  private pendingRemoves = new Set<string>()
  private pendingOrderDirty = false
  /** Number of flush operations currently chained (including one waiting for
   *  an earlier write). A read-only sync uses this to avoid observing a file
   *  while a local write is about to replace it. */
  private activeWrites = 0
  /** Remote changes adopted by a local flush's merge, waiting for the host's
   *  poller to broadcast them. A local flush can adopt the other host's rows
   *  before the read-only poll sees them; this queue preserves that diff. */
  private adoptedRemote: StoreIndexSync<T> = { created: [], updated: [], removed: [] }

  constructor(opts: JsonFileStoreOptions, fileName: string, defaultDirName = DEFAULT_DIR_NAME, label?: string) {
    this.dir = resolvePath(opts.stateDir ?? join(homedir(), defaultDirName))
    this.file = join(this.dir, fileName)
    this.label = label ?? fileName
    this.storeLog = createLogger(this.label)
  }

  /** Whether this store's file is shared by multiple host processes. Opt-in
   *  subclasses get the cross-process lock and read-merge-write behavior. */
  protected get sharedAcrossProcesses(): boolean {
    return false
  }

  /** True while local changes are unflushed or a flush is in flight. */
  protected get writeBusy(): boolean {
    return this.dirty || this.activeWrites > 0
  }

  /** Whether a local flush should queue the remote rows it adopted for a host
   *  broadcaster. Only the session index has a live consumer today. */
  protected get tracksRemoteChanges(): boolean {
    return false
  }

  // ─── Template methods ────────────────────────────────────────────

  /** Extract the map key from an entry. */
  protected abstract getKey(item: T): string

  /** Parse the raw file contents into an array of entries.
   *  Called during `load()` after reading the file. */
  protected abstract parseItems(raw: string): T[]

  /** Convert the current snapshot to the on-disk shape (array or record). */
  protected abstract serializeForWrite(items: T[]): unknown

  // ─── Shared concrete methods ─────────────────────────────────────

  list(): T[] {
    return Array.from(this.index.values())
  }

  /** The resolved state directory this store reads/writes. Exposed so a
   *  sibling sidecar store (e.g. PromptUuidStore) can colocate its files
   *  without a separate stateDir plumbing path — and so tests that pass a
   *  temp-dir store automatically get a temp-dir sidecar (no home-dir leak). */
  getDir(): string {
    return this.dir
  }

  /** Number of entries in the store without allocating an array. */
  count(): number {
    return this.index.size
  }

  get(key: string): T | undefined {
    return this.index.get(key)
  }

  /** Check if a key exists without allocating the entry. */
  has(key: string): boolean {
    return this.index.has(key)
  }

  /** Insert or replace an entry. Triggers a debounced flush. */
  upsert(item: T): void {
    const key = this.getKey(item)
    this.index.set(key, { ...item } as T)
    if (this.sharedAcrossProcesses) {
      this.clearAllRequested = false
      this.localUpserts.add(key)
      this.localRemoves.delete(key)
    }
    this.schedule()
  }

  /** Merge `partial` into the CURRENT entry for `key` (field-scoped write,
   *  unlike `upsert`'s wholesale replace from a caller-held snapshot). An
   *  explicit `undefined` value clears that field. Returns the merged entry,
   *  or `undefined` — inserting nothing — when `key` is absent. Triggers a
   *  debounced flush. */
  patch(key: string, partial: Partial<T>): T | undefined {
    const prev = this.index.get(key)
    if (prev === undefined) return undefined
    const next = { ...prev } as Record<string, unknown>
    for (const [field, value] of Object.entries(partial)) {
      if (value === undefined) delete next[field]
      else next[field] = value
    }
    this.index.set(key, next as T)
    if (this.sharedAcrossProcesses) {
      this.clearAllRequested = false
      this.localUpserts.add(key)
      this.localRemoves.delete(key)
    }
    this.schedule()
    return next as T
  }

  remove(key: string): void {
    const existed = this.index.delete(key)
    if (existed && this.sharedAcrossProcesses) {
      this.localRemoves.add(key)
      this.localUpserts.delete(key)
    }
    if (existed) this.schedule()
  }

  /** Remove every entry and flush to disk. */
  async clearAll(): Promise<void> {
    if (this.sharedAcrossProcesses) {
      this.clearAllRequested = true
      this.localUpserts.clear()
    }
    this.index.clear()
    this.dirty = true
    await this.flush()
  }

  /** Reorder the index to match `orderedKeys`. Entries whose key appears in
   *  `orderedKeys` are placed first, in that order; any remaining entries
   *  (keys not mentioned) are appended in their current relative order so
   *  no data is lost on a partial/stale id list. Triggers a debounced
   *  flush only when the order actually changes.
   *
   *  This exists because the base Map can't reorder via `upsert` — setting
   *  an existing key updates in place without moving it, and a new key
   *  always appends. Callers that expose user-controlled ordering (e.g. a
   *  move up/down UI) use this to rebuild the sequence atomically. */
  reorder(orderedKeys: string[]): void {
    const seen = new Set<string>()
    const next: Array<[string, T]> = []
    for (const key of orderedKeys) {
      if (seen.has(key)) continue
      const item = this.index.get(key)
      if (item === undefined) continue
      seen.add(key)
      next.push([key, item])
    }
    // Append any entries the caller didn't mention, preserving their order.
    for (const [key, item] of this.index) {
      if (seen.has(key)) continue
      next.push([key, item])
    }
    // No-op if the resulting key order is identical to the current one.
    const currentKeys = Array.from(this.index.keys())
    let changed = next.length !== currentKeys.length
    if (!changed) {
      for (let i = 0; i < next.length; i++) {
        if (next[i][0] !== currentKeys[i]) { changed = true; break }
      }
    }
    if (!changed) return
    this.index.clear()
    for (const [key, item] of next) this.index.set(key, item)
    if (this.sharedAcrossProcesses) this.orderDirty = true
    this.schedule()
  }

  /** Populate the index from parsed entries. Called by subclass `load()`. */
  protected initEntries(entries: T[]): void {
    for (const entry of entries) {
      this.index.set(this.getKey(entry), entry)
    }
    if (this.sharedAcrossProcesses) {
      this.base = new Map(entries.map((entry) => [this.getKey(entry), entry]))
      this.localUpserts.clear()
      this.localRemoves.clear()
      this.clearAllRequested = false
      this.orderDirty = false
      this.adoptedRemote = { created: [], updated: [], removed: [] }
    }
  }

  private schedule(): void {
    this.dirty = true
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, DEBOUNCE_MS)
    this.timer.unref?.()
  }

  /** Cross-process stores take a `<file>.lock` gate. The critical section is a
   *  short read-merge-write; contention waits briefly, then the base flush
   *  re-marks dirty and retries on the debounce. */
  protected async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.sharedAcrossProcesses) return fn()
    const lockPath = `${this.file}.lock`
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let lease
      try {
        lease = acquireFileWriteLease(
          lockPath,
          () => new StoreFileLockedError(`${this.label} is locked by another process`),
        )
      } catch (err) {
        if (!(err instanceof StoreFileLockedError)) throw err
        await new Promise((resolve) => setTimeout(resolve, 10))
        continue
      }
      try {
        return await fn()
      } finally {
        lease.release()
      }
    }
    throw new StoreFileLockedError(`${this.label} lock is still held`)
  }

  /** The conflict rule for an entry both copies have and neither touched
   *  locally. Defaults to the on-disk copy (it is the newest write); stores
   *  with their own ordering signal (SessionStore's activity) override it. */
  protected mergeEntry(_local: T, remote: T): T {
    return remote
  }

  /** Hook for subclasses with derived indexes after a merge replaces the map. */
  protected onEntriesMerged(): void {
    // No-op by default.
  }

  protected async readRemoteEntries(): Promise<Array<[string, T]>> {
    let raw: string
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    try {
      return this.parseItems(raw).map((item) => [this.getKey(item), item])
    } catch (err) {
      // The file is not a valid store document. Writing the local state is
      // still the least destructive recovery; log the reason.
      this.storeLog.warn(
        `could not parse ${this.file} during merge; treating it as empty: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return []
    }
  }

  /** Merge the current on-disk snapshot into this store before writing.
   *  Remote-only entries are adopted; local upserts/removes win; an entry in
   *  `base` that the remote file no longer has is a remote deletion. */
  protected async prepareSnapshot(): Promise<void> {
    if (!this.sharedAcrossProcesses) return
    const remote = await this.readRemoteEntries()
    const merged = new Map<string, T>()
    if (!this.clearAllRequested) {
      for (const [key, item] of remote) merged.set(key, item)
    }
    for (const [key, local] of this.index) {
      if (this.localRemoves.has(key)) {
        merged.delete(key)
        continue
      }
      if (this.localUpserts.has(key)) {
        merged.set(key, local)
        continue
      }
      const remoteEntry = merged.get(key)
      if (remoteEntry === undefined) {
        // A previously known entry that the other host deleted; do not
        // resurrect it. A never-known local entry (no base) stays.
        if (!this.base.has(key)) merged.set(key, local)
        continue
      }
      merged.set(key, this.mergeEntry(local, remoteEntry))
    }
    // Remote entries absent from the local index are still subject to a local
    // removal (the loop above only visits ids present locally).
    for (const key of this.localRemoves) merged.delete(key)

    const before = new Map(this.index)
    let ordered: Array<[string, T]>
    if (this.orderDirty) {
      // A local reorder wins for the ids it still has; remote-only entries
      // append in their on-disk order.
      ordered = []
      const seen = new Set<string>()
      for (const [key] of this.index) {
        const entry = merged.get(key)
        if (entry === undefined) continue
        ordered.push([key, entry])
        seen.add(key)
      }
      for (const [key, entry] of merged) {
        if (!seen.has(key)) ordered.push([key, entry])
      }
    } else {
      ordered = [...merged]
    }

    this.pendingBase = new Map(ordered)
    this.pendingUpserts = new Set(this.localUpserts)
    this.pendingRemoves = new Set(this.localRemoves)
    this.pendingOrderDirty = this.orderDirty
    this.index.clear()
    for (const [key, entry] of ordered) this.index.set(key, entry)
    // A local flush may have adopted remote rows before the poll tick. Queue
    // that diff for the host broadcaster; local operations are excluded (the
    // manager already broadcast them).
    if (this.tracksRemoteChanges) {
      for (const [key, next] of this.index) {
        if (this.localUpserts.has(key)) continue
        const previous = before.get(key)
        if (previous === undefined) {
          this.adoptedRemote.created.push(next)
        } else if (JSON.stringify(previous) !== JSON.stringify(next)) {
          this.adoptedRemote.updated.push({ previous, next })
        }
      }
      for (const key of before.keys()) {
        if (this.index.has(key) || this.localRemoves.has(key)) continue
        this.adoptedRemote.removed.push(key)
      }
    }
    this.onEntriesMerged()
  }

  protected afterWrite(items: T[]): void {
    if (!this.sharedAcrossProcesses) return
    const written = new Map(items.map((item) => [this.getKey(item), item]))
    if (this.pendingBase !== null) this.base = this.pendingBase
    for (const key of this.pendingUpserts) {
      // A mutation during the write replaced the object; keep its local flag
      // so the next merge cannot drop it.
      if (this.index.get(key) === written.get(key)) this.localUpserts.delete(key)
    }
    // Pending removes are committed by this write; a re-add during the write
    // is owned by localUpserts instead.
    for (const key of this.pendingRemoves) this.localRemoves.delete(key)
    if (this.pendingOrderDirty) {
      const writtenKeys = items.map((item) => this.getKey(item)).join(' ')
      const currentKeys = [...this.index.keys()].join(' ')
      if (writtenKeys === currentKeys) this.orderDirty = false
    }
    if (this.clearAllRequested && items.length === 0 && this.index.size === 0) {
      this.clearAllRequested = false
    }
    this.pendingBase = null
    this.pendingUpserts.clear()
    this.pendingRemoves.clear()
    this.pendingOrderDirty = false
  }

  /** Read-only adoption of remote changes for a shared store. Never writes
   *  or marks the store dirty; local pending upserts/removes win, and an
   *  entry the remote file dropped is treated as a remote deletion only when
   *  it was in the last local base. Returns the raw diff for the caller
   *  (SessionManager broadcasts session-index changes). */
  async syncFromDisk(): Promise<StoreIndexSync<T>> {
    const empty: StoreIndexSync<T> = { created: [], updated: [], removed: [] }
    if (!this.sharedAcrossProcesses || this.writeBusy) return empty
    const remoteEntries = await this.readRemoteEntries()
    // A local flush may have started during the read; do not mix its
    // pre-write file with a post-write index.
    if (this.writeBusy) return empty

    const remote = new Map(remoteEntries)
    const remoteKeys = new Set(remote.keys())
    const created: T[] = []
    const updated: Array<{ previous: T; next: T }> = []
    const removed: string[] = []
    const nextBase = new Map(this.base)

    for (const [key, remoteItem] of remote) {
      if (this.localUpserts.has(key) || this.localRemoves.has(key)) continue
      nextBase.set(key, remoteItem)
      const local = this.index.get(key)
      if (local === undefined) {
        this.index.set(key, remoteItem)
        created.push(remoteItem)
        continue
      }
      const chosen = this.mergeEntry(local, remoteItem)
      if (chosen === remoteItem) {
        const changed = JSON.stringify(local) !== JSON.stringify(remoteItem)
        this.index.set(key, remoteItem)
        if (changed) updated.push({ previous: local, next: remoteItem })
      }
    }

    for (const [key] of [...this.index]) {
      if (remoteKeys.has(key) || this.localUpserts.has(key) || this.localRemoves.has(key)) continue
      if (!this.base.has(key)) continue
      this.index.delete(key)
      nextBase.delete(key)
      removed.push(key)
    }

    this.base = nextBase
    if (created.length > 0 || updated.length > 0 || removed.length > 0) this.onEntriesMerged()
    return { created, updated, removed }
  }

  /** Take the remote diff a local flush adopted; the host broadcaster drains
   *  this on its poll tick. */
  drainAdoptedRemote(): StoreIndexSync<T> {
    const out = this.adoptedRemote
    this.adoptedRemote = { created: [], updated: [], removed: [] }
    return out
  }

  /** Write immediately; safe to call from shutdown paths. */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty) return
    this.activeWrites += 1
    this.writing = this.writing.then(async () => {
      await this.withWriteLock(async () => {
        // The merge and the snapshot share one critical section so another
        // process cannot replace the file between them.
        await this.prepareSnapshot()
        const items = Array.from(this.index.values())
        const snapshot = this.serializeForWrite(items)
        // Any upsert before this point is included in `items`; an upsert
        // during the write sets dirty again and is scheduled by the tail.
        this.dirty = false
        await writeAtomic(this.dir, this.file, snapshot)
        this.afterWrite(items)
      })
    }).catch((err) => {
      // Re-mark dirty so the next schedule retries. Log but don't throw —
      // persistence failures should never crash the server.
      this.dirty = true
      this.storeLog.warn(`write failed: ${err instanceof Error ? err.message : String(err)}`)
    }).finally(() => {
      this.activeWrites -= 1
    })
    await this.writing
    // If a concurrent upsert() set dirty=true while we were writing, we
    // must schedule another flush — otherwise those changes are stranded
    // (no timer, no pending flush). The next flush() will snapshot the
    // updated index and write again.
    if (this.dirty && !this.timer && !this.closed) {
      this.timer = setTimeout(() => {
        this.timer = null
        void this.flush()
      }, DEBOUNCE_MS)
      this.timer.unref?.()
    }
  }

  /** Final flush for shutdown: drain changes that land while a write is in
   *  flight, then stop the debounce from re-arming. Mutations after close are
   *  not persisted — the process is exiting. */
  async close(): Promise<void> {
    this.closed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    // A concurrent upsert can set dirty while the atomic write is in flight;
    // re-flush rather than scheduling, so nothing recreates the state dir
    // after a caller deletes it. Bounded so a runaway writer cannot hang
    // process shutdown.
    for (let i = 0; i < 5; i++) {
      await this.flush()
      await this.writing
      if (!this.dirty) return
    }
  }
}

// ---------------------------------------------------------------------------
// Atomic write
// ---------------------------------------------------------------------------

export async function writeAtomic(dir: string, file: string, data: unknown): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  // Random suffix on the tmp name so two concurrent writes (even across
  // different stores that share this helper) can't collide on the same
  // `${file}.${pid}.tmp` path — on Windows a second writeFile to an
  // already-locked tmp returns EPERM. Using crypto.randomBytes (not
  // Math.random, which is unavailable in this context) keeps the name
  // unique per write.
  const suffix = randomBytes(6).toString('hex')
  const tmp = `${file}.${process.pid}.${suffix}.tmp`
  // Pretty-print so the file is human-inspectable.
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  // chmod after writeFile because the `mode` option is only respected on
  // POSIX systems — on Windows NTFS the option is silently ignored.
  try { await fs.chmod(tmp, 0o600) } catch { /* Windows: no POSIX perms */ }
  // rename can fail on Windows when the destination is briefly locked
  // (antivirus scanning, a concurrent reader releasing the handle). These
  // are transient — retry a few times with a short backoff. EPERM /
  // EACCES / EBUSY / ENOTEMPTY are the observed codes. On POSIX rename
  // is atomic and these don't occur, so the retry is a no-op there.
  await renameWithRetry(tmp, file)
}

/** Atomic UTF-8 text write: same tmp-name + chmod + rename contract as
 *  writeAtomic, for callers whose payload is already serialized text
 *  (YAML presets). */
export async function writeTextAtomic(dir: string, file: string, text: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  const suffix = randomBytes(6).toString('hex')
  const tmp = `${file}.${process.pid}.${suffix}.tmp`
  await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
  try { await fs.chmod(tmp, 0o600) } catch { /* Windows: no POSIX perms */ }
  await renameWithRetry(tmp, file)
}

/** Durable atomic write (spec §8.3 reset journal): like writeAtomic, but
 *  fsyncs the tmp file BEFORE rename and syncs the directory AFTER, so the
 *  rename is power-loss durable (a plain writeAtomic leaves the rename in the
 *  page cache — process-crash safe, but a power loss can drop a prepare/commit
 *  marker). Directory sync is POSIX-only; Windows NTFS syncs metadata on the
 *  file fsync, so the dir sync is best-effort there. */
export async function writeAtomicDurable(dir: string, file: string, data: unknown): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  const suffix = randomBytes(6).toString('hex')
  const tmp = `${file}.${process.pid}.${suffix}.tmp`
  const fh = await fs.open(tmp, 'w', 0o600)
  try {
    await fh.writeFile(JSON.stringify(data, null, 2), 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  try { await fs.chmod(tmp, 0o600) } catch { /* Windows: no POSIX perms */ }
  await renameWithRetry(tmp, file)
  try {
    const dh = await fs.open(dir, 'r')
    try { await dh.sync() } finally { await dh.close() }
  } catch { /* Windows: directory fsync unsupported — file fsync covers metadata */ }
}

/** Rename with a bounded retry for the Windows "destination locked"
 *  transient. Throws the last error if all retries fail. */
async function renameWithRetry(src: string, dest: string, attempts = 5): Promise<void> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      await fs.rename(src, dest)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
        throw err // non-transient — don't retry
      }
      // Backoff: 10ms, 20ms, 40ms, 80ms (last attempt no wait). Kept short
      // — the lock window is typically milliseconds (AV scan release).
      await new Promise((r) => setTimeout(r, 10 * (2 ** i)))
    }
  }
  throw lastErr
}
