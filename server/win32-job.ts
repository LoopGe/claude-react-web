// Win32 process-identity primitives for guarded process-tree kills.
//
// Win32-only by contract: every export here is called behind a
// `process.platform === 'win32'` guard upstream (exec, terminal, the native
// Bash tool / hooks / MCP records). The native addon (native/win32 →
// server/win32-native.ts) is optional and loaded lazily at module import; when
// it is missing, processIdentity degrades to null (captureBirthTime falls back
// to PowerShell) and createWin32Job returns null (callers fall back to the
// guarded taskkill path). No session knowledge lives here — just kernel
// handles, process identity, and the guarded taskkill fallback.

import { spawnSync } from 'node:child_process'
import { createLogger } from './log.js'
import { nativeWin32 } from './win32-native.js'

const log = createLogger('win32-job')

// ── Process creation-time identity ─────────────────────────────────────────

/** Creation-time identity of one process: decimal 100ns FILETIME ticks since
 *  1601-01-01 UTC, or null when unreadable (dead pid, access denied, addon
 *  absent). Used to fence PID reuse before any fallback force-kill. */
export function processIdentity(pid: number): string | null {
  if (!nativeWin32) return null
  try {
    return nativeWin32.processIdentity(pid)
  } catch {
    return null
  }
}

/** Spawn-time birth identity: the native identity when the addon is available,
 *  else one PowerShell creation-time query (spawn is low-frequency, so the
 *  ~200ms cost is acceptable). ToFileTime() yields the same UTC 100ns ticks as
 *  GetProcessTimes, so killTreeWin32 compares like with like across sources.
 *  null when both paths fail. */
export function captureBirthTime(pid: number): string | null {
  const identity = processIdentity(pid)
  if (identity !== null) return identity
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTime()`],
    { windowsHide: true, encoding: 'utf8' },
  )
  if (result.status !== 0) return null
  const out = result.stdout.trim()
  return out === '' ? null : out
}

// ── Kill-on-close Job Object containment ───────────────────────────────────

/** One kill-on-close Job Object. Membership is by job handle, NOT by the
 *  process ParentProcessId tree, so descendants stay reachable even after an
 *  intermediate shell/launcher exits (the gap that defeated taskkill /T on
 *  Git Bash → npx → cmd → node trees). Closing the handle kills every member
 *  still alive; the kernel does that on host crash too. */
export interface Win32Job {
  /** Put a freshly spawned process (and every descendant it later creates) in
   *  the job. False when the process handle cannot be opened/assigned (e.g. an
   *  outer job that refuses new members) — the caller falls back to the guarded
   *  taskkill path. */
  assign(pid: number): boolean
  /** Terminate every process currently in the job (kill-on-close stays armed). */
  terminate(): void
  /** Close the job handle. With kill-on-close armed, this also kills any
   *  remaining members. Idempotent. */
  close(): void
}

/** Create a kill-on-close job, or null when the native addon is unavailable
 *  (the caller then keeps the existing birth-time taskkill fallback). */
export function createWin32Job(): Win32Job | null {
  if (process.platform !== 'win32' || !nativeWin32) return null
  try {
    const job = new nativeWin32.Win32Job()
    return {
      assign: (pid) => job.assign(pid),
      terminate: () => job.terminate(),
      close: () => job.close(),
    }
  } catch (err) {
    log.warn(
      `createWin32Job: ${err instanceof Error ? err.message : String(err)} — using the taskkill fallback`,
    )
    return null
  }
}

// ── Guarded taskkill fallback ──────────────────────────────────────────────

/** Force-kill one process tree with taskkill /T /F, but ONLY after the
 *  spawn-captured creation time matches the live process — a recycled PID must
 *  never take an unrelated tree down. Returns true iff the kill was issued.
 *  Identity unavailable → refuse loudly rather than kill unverified. Fixed
 *  argv, never through a shell. */
export function killTreeWin32(pid: number, birthTime: string | null): boolean {
  if (birthTime === null) {
    log.error(`killTreeWin32(${pid}): no spawn-captured birth time — refusing an unguarded tree kill`)
    return false
  }
  const current = captureBirthTime(pid)
  if (current === null) {
    log.error(`killTreeWin32(${pid}): creation time unreadable — refusing the tree kill`)
    return false
  }
  if (current !== birthTime) {
    log.warn(`killTreeWin32(${pid}): creation time mismatch (pid reused) — refusing the tree kill`)
    return false
  }
  // The tree may have exited between the guard and the kill (same race class
  // as POSIX ESRCH), so a non-zero taskkill status is logged, not thrown.
  const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  if (result.status !== 0) {
    log.warn(`killTreeWin32(${pid}): taskkill exited with status ${result.status ?? 'null'}`)
  }
  return true
}
