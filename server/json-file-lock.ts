// Shared locked read-modify-write helpers for host-owned JSON files that are
// shared across processes (web + desktop hosts, sibling app processes).
//
// A cheap `<file>.lock` lease serializes cross-process writers, and an
// in-process queue keyed by lock path serializes overlapping callers inside
// this process. Callers own the error type thrown on contention so each store
// can keep its own stable contract (App plugins: HttpError 409; TeamStore:
// TeamStoreLockedError → TEAM_STORE_BUSY).

import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { acquireFileWriteLease, type FileWriteLease } from './file-lease.js'

const DEFAULT_LOCK_WAIT_MS = 5_000
/** Same-process queues keyed by lock path. */
const localQueues = new Map<string, Promise<void>>()

/** Default contention error when the caller does not supply its own. */
export class JsonFileLockedError extends Error {
  constructor(message = 'file is locked by another process') {
    super(message)
    this.name = 'JsonFileLockedError'
  }
}

/** A cheap revision for cache invalidation: mtime + size, or undefined when
 *  the file does not exist. Suitable for read fast paths only — write paths
 *  must always re-read the file inside the lock (same-size writes can land in
 *  the same mtime tick and look unchanged). */
export async function jsonFileRevision(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file)
    return `${info.mtimeMs}:${info.size}`
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    throw err
  }
}

export interface JsonFileLockOptions {
  /** How long to wait for a contended lock before throwing the lock error. */
  waitMs?: number
  /** Build the error thrown when the lock cannot be acquired. Defaults to
   *  JsonFileLockedError. Also passed to acquireFileWriteLease on each
   *  contention attempt; the last contention detail feeds the timeout error. */
  onLocked?: (detail: string) => Error
}

/** Run `operation` holding both the in-process and cross-process write lock
 *  for `file`. Only lock acquisition is retried; an operation error is
 *  propagated (and releases the lock). Never call another helper that locks
 *  the same file from inside `operation` — the lease is not re-entrant across
 *  the local queue. */
export async function withJsonFileLock<T>(
  file: string,
  operation: () => Promise<T>,
  options: JsonFileLockOptions = {},
): Promise<T> {
  const lockPath = `${file}.lock`
  const makeError = options.onLocked ?? ((detail: string) => new JsonFileLockedError(`file is locked by another process (${detail})`))
  await mkdir(dirname(lockPath), { recursive: true })
  const previous = localQueues.get(lockPath) ?? Promise.resolve()
  let releaseLocal!: () => void
  const gate = new Promise<void>((resolve) => { releaseLocal = resolve })
  const queued = previous.then(() => gate)
  localQueues.set(lockPath, queued)
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_LOCK_WAIT_MS)

  // Bound the same-process wait by the same budget as the lease loop.
  const localWaitMs = deadline - Date.now()
  let localTimedOut = false
  if (localWaitMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = await Promise.race([
      previous.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), localWaitMs)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
    localTimedOut = timedOut
  } else {
    localTimedOut = true
  }
  if (localTimedOut) {
    releaseLocal()
    void queued.then(() => {
      if (localQueues.get(lockPath) === queued) localQueues.delete(lockPath)
    })
    throw makeError('timed out waiting for the in-process lock')
  }

  let lease: FileWriteLease | null = null
  let lastDetail = 'lock is still held'
  for (;;) {
    let contended = false
    try {
      lease = acquireFileWriteLease(lockPath, (detail) => {
        contended = true
        lastDetail = detail
        return makeError(detail)
      })
      break
    } catch (err) {
      if (!contended) {
        // A filesystem/lease failure that is not contention: propagate it.
        releaseLocal()
        void queued.then(() => {
          if (localQueues.get(lockPath) === queued) localQueues.delete(lockPath)
        })
        throw err
      }
      if (Date.now() >= deadline) {
        releaseLocal()
        void queued.then(() => {
          if (localQueues.get(lockPath) === queued) localQueues.delete(lockPath)
        })
        throw makeError(lastDetail)
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  try {
    return await operation()
  } finally {
    lease.release()
    releaseLocal()
    void queued.then(() => {
      if (localQueues.get(lockPath) === queued) localQueues.delete(lockPath)
    })
  }
}
