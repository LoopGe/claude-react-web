// server/providers/native/session-log/paths.ts
//
// State-dir and file layout for native session logs:
//   <stateDir>/native-sessions/<id>/session.v1.jsonl.zstd   (compressed)
//   <stateDir>/native-sessions/<id>/session.v1.jsonl        (legacy plaintext)
//
// `header.v` is the actual format version. The v1 filename prefix is only a
// stable storage key, retained so migration never creates a second log of
// truth; the `.zstd` suffix identifies the physical encoding.

import { promises as fs, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_DIR_NAME, isSafeSessionId } from '../../../../shared/transcript-format.js'
import { NativeSessionStorageError } from './errors.js'

const NATIVE_SESSIONS_DIR = 'native-sessions'
const NATIVE_SESSION_LOCKS_DIR = 'native-session-locks'
export const NATIVE_SESSION_LOG_FILE = 'session.v1.jsonl'
export const NATIVE_SESSION_LOG_ZSTD_FILE = 'session.v1.jsonl.zstd'
const SESSION_LOG_FILE = NATIVE_SESSION_LOG_FILE
const SESSION_LOG_ZSTD_FILE = NATIVE_SESSION_LOG_ZSTD_FILE

export type NativeSessionLogEncoding = 'jsonl' | 'zstd'

export interface LocatedNativeSessionLog {
  path: string
  encoding: NativeSessionLogEncoding
}

export function resolveNativeStateDir(stateDir?: string): string {
  return stateDir ?? join(homedir(), DEFAULT_DIR_NAME)
}

/** The native session-log tree root — the dream consolidation's read-only
 *  source material. Shared by the log path helpers, the dream run's read root
 *  and the broker's memory-root read exemption so the three never drift. */
export function nativeSessionsDir(stateDir: string): string {
  return join(stateDir, NATIVE_SESSIONS_DIR)
}

export function nativeSessionDir(stateDir: string, id: string): string {
  if (!isSafeSessionId(id)) throw new Error(`Invalid session id: ${id}`)
  return join(nativeSessionsDir(stateDir), id)
}

/** Legacy plaintext log path (still readable, and writable for logs that
 *  were created before compression). */
export function nativeSessionLogPath(stateDir: string, id: string): string {
  return join(nativeSessionDir(stateDir, id), SESSION_LOG_FILE)
}

/** Canonical compressed log path for new sessions. */
export function nativeSessionLogZstdPath(stateDir: string, id: string): string {
  return join(nativeSessionDir(stateDir, id), SESSION_LOG_ZSTD_FILE)
}

export function nativeSessionLogPathFor(
  stateDir: string,
  id: string,
  encoding: NativeSessionLogEncoding,
): string {
  return encoding === 'zstd' ? nativeSessionLogZstdPath(stateDir, id) : nativeSessionLogPath(stateDir, id)
}

function bothFormatsError(id: string, legacyPath: string, zstdPath: string): NativeSessionStorageError {
  return new NativeSessionStorageError(
    'corrupt',
    `both plaintext and compressed session logs exist for ${id}: ${legacyPath} and ${zstdPath}`,
    id,
    zstdPath,
  )
}

function decideLocated(
  id: string,
  stateDir: string,
  legacy: boolean,
  zstd: boolean,
): LocatedNativeSessionLog | null {
  if (legacy && zstd) {
    throw bothFormatsError(id, nativeSessionLogPath(stateDir, id), nativeSessionLogZstdPath(stateDir, id))
  }
  if (zstd) return { path: nativeSessionLogZstdPath(stateDir, id), encoding: 'zstd' }
  if (legacy) return { path: nativeSessionLogPath(stateDir, id), encoding: 'jsonl' }
  return null
}

async function existsAsync(path: string): Promise<boolean> {
  try {
    await fs.lstat(path)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

/** Locate the physical log for a session. Missing → null; both encodings
 *  present → corrupt (never silently pick one). */
export async function locateNativeSessionLogPath(
  stateDir: string,
  id: string,
): Promise<LocatedNativeSessionLog | null> {
  const legacy = await existsAsync(nativeSessionLogPath(stateDir, id))
  const zstd = await existsAsync(nativeSessionLogZstdPath(stateDir, id))
  return decideLocated(id, stateDir, legacy, zstd)
}

export function locateNativeSessionLogPathSync(
  stateDir: string,
  id: string,
): LocatedNativeSessionLog | null {
  const exists = (path: string): boolean => {
    try {
      lstatSync(path)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw err
    }
  }
  return decideLocated(
    id,
    stateDir,
    exists(nativeSessionLogPath(stateDir, id)),
    exists(nativeSessionLogZstdPath(stateDir, id)),
  )
}

/** Migration temp path beside the legacy log path (kept for legacy v1/v2
 *  migrations; compressed migrations use the actual log path plus `.migrating`). */
export function nativeSessionMigrationTempPath(stateDir: string, id: string): string {
  return `${nativeSessionLogPath(stateDir, id)}.migrating`
}

/** Cross-process write-lease directory. Deliberately OUTSIDE
 *  `native-sessions/`: every entry there is a session directory, and a
 *  lock directory named like a session id would be probed as one. */
export function nativeSessionLocksDir(stateDir: string): string {
  return join(stateDir, NATIVE_SESSION_LOCKS_DIR)
}

/** One session's write-lease path. The id is validated before it becomes a
 *  path segment, exactly like the log path. */
export function nativeSessionLockPath(stateDir: string, id: string): string {
  if (!isSafeSessionId(id)) throw new Error(`Invalid session id: ${id}`)
  return join(nativeSessionLocksDir(stateDir), `${id}.lock`)
}
