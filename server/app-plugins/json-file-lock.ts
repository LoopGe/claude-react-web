// Locked read-modify-write for App Plugin user data (config, secrets,
// storage). Each target is one JSON file shared by both hosts; an in-process
// queue serializes service instances here (file leases are reference-counted
// within a process), and a `<file>.lock` lease serializes the two host
// processes.

import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { acquireFileWriteLease, type FileWriteLease } from '../file-lease.js'
import { HttpError } from '../errors.js'

const LOCK_WAIT_MS = 5_000
/** Same-process queues keyed by lock path. */
const localQueues = new Map<string, Promise<void>>()

/** A cheap revision for cache invalidation: mtime + size, or undefined when
 *  the file does not exist. */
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

/** Run `operation` holding both the in-process and cross-process write lock
 *  for `file`. Only lock acquisition is retried; an operation error is
 *  propagated (and releases the lock). */
export async function withJsonFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = `${file}.lock`
  await mkdir(dirname(lockPath), { recursive: true })
  const previous = localQueues.get(lockPath) ?? Promise.resolve()
  let releaseLocal!: () => void
  const gate = new Promise<void>((resolve) => { releaseLocal = resolve })
  localQueues.set(lockPath, previous.then(() => gate))
  await previous

  let lease: FileWriteLease | null = null
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      lease = acquireFileWriteLease(lockPath, () => new Error('plugin data is locked by another process'))
      break
    } catch (err) {
      if (Date.now() >= deadline) {
        releaseLocal()
        throw new HttpError(409, `plugin data is locked by another process (${(err as Error).message})`)
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  try {
    return await operation()
  } finally {
    lease.release()
    releaseLocal()
  }
}