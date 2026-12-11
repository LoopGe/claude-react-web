// server/providers/native/session-log/lease.ts
//
// Native-session binding of the generic file lease. The gate/lock mechanics
// live in server/file-lease.ts; this module owns the session lock path and the
// NativeSessionStorageError('locked') contract the provider maps to HTTP 409.

import {
  __resetFileLeasesForTest,
  __setFileLeaseTestHooks,
  acquireFileExclusiveLease,
  acquireFileWriteLease,
  fileLockBackend,
  type FileKernelAcquireResult,
  type FileLeaseTestHooks,
  type FileLockBackend,
  type FileWriteLease,
} from '../../../file-lease.js'
import { NativeSessionStorageError } from './errors.js'
import { nativeSessionLockPath, nativeSessionLogPath } from './paths.js'

export type NativeSessionWriteLease = FileWriteLease
export type NativeSessionLockBackend = FileLockBackend
export type NativeSessionLeaseTestHooks = FileLeaseTestHooks
export type NativeSessionKernelAcquireResult = FileKernelAcquireResult

function lockedError(
  stateDir: string,
  id: string,
  lockPath: string,
  detail: string,
): NativeSessionStorageError {
  return new NativeSessionStorageError(
    'locked',
    `session log is in use by another running instance (${detail}; lock: ${lockPath})`,
    id,
    nativeSessionLogPath(stateDir, id),
  )
}

export function acquireNativeSessionWriteLease(
  stateDir: string,
  id: string,
): NativeSessionWriteLease {
  const lockPath = nativeSessionLockPath(stateDir, id)
  return acquireFileWriteLease(lockPath, (detail) => lockedError(stateDir, id, lockPath, detail))
}

/** Delete/import need exclusive ownership: no other writer in this process
 *  and no other process. */
export function acquireNativeSessionExclusiveLease(
  stateDir: string,
  id: string,
): NativeSessionWriteLease {
  const lockPath = nativeSessionLockPath(stateDir, id)
  return acquireFileExclusiveLease(lockPath, (detail) => lockedError(stateDir, id, lockPath, detail))
}

export const nativeSessionLockBackend = fileLockBackend
export const __setNativeSessionLeaseTestHooks = __setFileLeaseTestHooks
export const __resetNativeSessionLeasesForTest = __resetFileLeasesForTest