// Cross-process serialization for Claude marketplace operations.
//
// `<stateDir>/marketplaces.json` and its clone caches are shared by the web
// and desktop hosts. The store itself has a `<file>.lock` for the JSON
// document; this gate is for the filesystem side (git clone/pull, clone-dir
// removal), where two hosts mutating the same checkout would otherwise race.
// The in-process queue serializes callers of one host; the file lease
// serializes the two host processes.

import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { acquireFileWriteLease, type FileWriteLease } from '../../../server/file-lease.js'

const WAIT_MS = 120_000
const RETRY_MS = 25

/** Same-process queues keyed by lock path (one per state dir). */
const localQueues = new Map<string, Promise<void>>()

export function marketplaceOpsLockPath(stateDir: string): string {
  return join(stateDir, 'marketplace-locks', 'ops.lock')
}

export async function withMarketplaceOpsLock<T>(
  stateDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockPath = marketplaceOpsLockPath(stateDir)
  await mkdir(dirname(lockPath), { recursive: true })

  const previous = localQueues.get(lockPath) ?? Promise.resolve()
  let releaseLocal!: () => void
  const gate = new Promise<void>((resolve) => { releaseLocal = resolve })
  localQueues.set(lockPath, previous.then(() => gate))
  await previous

  let lease: FileWriteLease | null = null
  const deadline = Date.now() + WAIT_MS
  try {
    for (;;) {
      try {
        lease = acquireFileWriteLease(
          lockPath,
          (detail) => new Error(`marketplace operations are locked (${detail})`),
        )
        break
      } catch (err) {
        if (Date.now() >= deadline) throw err
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
      }
    }
    return await operation()
  } finally {
    lease?.release()
    releaseLocal()
  }
}