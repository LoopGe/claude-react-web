// Explicit, offline conversion of a legacy plaintext native session log to
// the compressed frame format. The conversion is a pure physical rewrite: the
// decoded plaintext is byte-identical to the source log, and the legacy file
// is removed only after the compressed successor has been written, fsynced,
// verified and renamed into place. A failure keeps the source untouched.

import { open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises'
import { createLogger } from '../../../log.js'
import { isSafeSessionId } from '../../../../shared/transcript-format.js'
import { NativeSessionStorageError } from './errors.js'
import { acquireNativeSessionExclusiveLease } from './lease.js'
import { loadNativeSessionLogSync, syncNativeSessionDirectory } from './log.js'
import {
  locateNativeSessionLogPathSync,
  nativeSessionLogZstdPath,
  nativeSessionsDir,
} from './paths.js'
import { decodeZstdFramesSync, encodeZstdTextFramesSync } from './zstd.js'

const log = createLogger('native-session-compress')

export type CompressStatus = 'compressed' | 'skipped' | 'failed'

export interface CompressSessionLogResult {
  id: string
  status: CompressStatus
  beforeBytes?: number
  afterBytes?: number
  reason?: string
}

/** Compress one legacy plaintext session log. Already-compressed logs are
 *  skipped; an active writer (lease held), a torn/corrupt log, or an ambiguous
 *  both-formats state is refused without touching the source. */
export async function compressNativeSessionLog(
  stateDir: string,
  id: string,
): Promise<CompressSessionLogResult> {
  let lease
  try {
    lease = acquireNativeSessionExclusiveLease(stateDir, id)
  } catch (err) {
    if (err instanceof NativeSessionStorageError && err.kind === 'locked') {
      return { id, status: 'failed', reason: 'session log is in use' }
    }
    return { id, status: 'failed', reason: err instanceof Error ? err.message : String(err) }
  }
  try {
    let located
    try {
      located = locateNativeSessionLogPathSync(stateDir, id)
    } catch (err) {
      return { id, status: 'failed', reason: err instanceof Error ? err.message : String(err) }
    }
    if (!located) return { id, status: 'skipped', reason: 'no session log' }
    if (located.encoding === 'zstd') return { id, status: 'skipped', reason: 'already compressed' }

    const legacyPath = located.path
    let beforeBytes: number
    try {
      const snapshot = loadNativeSessionLogSync(stateDir, id)
      if (!snapshot) return { id, status: 'skipped', reason: 'no session log' }
      if (snapshot.totalBytes !== snapshot.completeBytes) {
        return { id, status: 'failed', reason: 'log has a torn tail; resume the session before compressing' }
      }
      const original = await readFile(legacyPath)
      beforeBytes = original.length
      const text = original.toString('utf8')
      if (!text.endsWith('\n')) {
        return { id, status: 'failed', reason: 'log does not end on a line boundary' }
      }
      const encoded = encodeZstdTextFramesSync(text, { headerFirst: true })
      // Prove the physical transform is lossless before publishing it.
      if (decodeZstdFramesSync(encoded).text !== text) {
        return { id, status: 'failed', reason: 'compressed verification mismatch' }
      }
      const zstdPath = nativeSessionLogZstdPath(stateDir, id)
      const tempPath = `${zstdPath}.compressing`
      let renamed = false
      let legacyRemoved = false
      try {
        await rm(tempPath, { force: true }).catch(() => undefined)
        const handle = await open(tempPath, 'w')
        try {
          await handle.writeFile(encoded)
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(tempPath, zstdPath)
        renamed = true
        await syncNativeSessionDirectory(stateDir, id)
        await unlink(legacyPath)
        legacyRemoved = true
        try {
          await syncNativeSessionDirectory(stateDir, id)
        } catch (err) {
          // The compressed successor is already durable and the legacy source
          // is gone; a directory-fsync failure must not roll back to a state
          // where neither log exists.
          log.warn(`[${id}] directory fsync after legacy log removal failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      } catch (err) {
        await rm(tempPath, { force: true }).catch(() => undefined)
        if (renamed && !legacyRemoved) {
          // Restore the single-file legacy state rather than leave both
          // encodings present (which readers reject as ambiguous).
          await rm(zstdPath, { force: true }).catch(() => undefined)
        }
        throw err
      }
      return { id, status: 'compressed', beforeBytes, afterBytes: encoded.length }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log.warn(`[${id}] session log compression failed: ${reason}`)
      return { id, status: 'failed', reason }
    }
  } finally {
    lease.release()
  }
}

/** Session ids under native-sessions that have a session log directory entry
 *  (both formats considered; `compressNativeSessionLog` skips the rest). */
export async function listSessionLogIds(stateDir: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(nativeSessionsDir(stateDir), { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  return entries
    .filter((entry) => entry.isDirectory() && isSafeSessionId(entry.name))
    .map((entry) => entry.name)
    .sort()
}
