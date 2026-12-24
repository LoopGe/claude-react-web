// Win32 process-identity and tree-termination primitives for guarded kills.
//
// Win32-only by contract: every export here is called behind a
// `process.platform === 'win32'` guard upstream (exec, terminal, the native
// Bash tool / hooks / MCP records). The native addon (native/win32 ->
// server/win32-native.ts) supplies processIdentity, kill-on-close Job Objects
// and terminateProcessTree. There is no PowerShell/taskkill child process:
// when the addon is missing processIdentity returns null, createWin32Job
// returns null, and killTreeWin32 refuses an unverified kill. No session
// knowledge lives here — just kernel handles and process identity.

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

/** Spawn-time birth identity: the native creation time (same UTC 100ns ticks
 *  as GetProcessTimes). Null when the addon is unavailable or the pid is
 *  unreadable — never falls back to a child process. */
export function captureBirthTime(pid: number): string | null {
  return processIdentity(pid)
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
   *  outer job that refuses new members) — the caller falls back to the
   *  identity-guarded native tree termination. */
  assign(pid: number): boolean
  /** Terminate every process currently in the job (kill-on-close stays armed). */
  terminate(): void
  /** Close the job handle. With kill-on-close armed, this also kills any
   *  remaining members. Idempotent. */
  close(): void
}

/** Create a kill-on-close job, or null when the native addon is unavailable
 *  (the caller then uses the identity-guarded native tree termination). */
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
      `createWin32Job: ${err instanceof Error ? err.message : String(err)} — using native tree termination fallback`,
    )
    return null
  }
}

// ── Guarded native process-tree termination ────────────────────────────────

/** Force-kill one process tree through nativeWin32.terminateProcessTree, but
 *  ONLY after the spawn-captured creation time matches the live process — a
 *  recycled PID must never take an unrelated tree down. Returns true iff the
 *  native tree kill terminated at least one process. Identity unavailable or
 *  addon missing → refuse loudly rather than kill unverified; no taskkill
 *  child is ever spawned. */
export function killTreeWin32(pid: number, birthTime: string | null): boolean {
  if (birthTime === null) {
    log.error(`killTreeWin32(${pid}): no spawn-captured birth time — refusing an unguarded tree kill`)
    return false
  }
  const current = processIdentity(pid)
  if (current === null) {
    log.error(`killTreeWin32(${pid}): creation time unreadable — refusing the tree kill`)
    return false
  }
  if (current !== birthTime) {
    log.warn(`killTreeWin32(${pid}): creation time mismatch (pid reused) — refusing the tree kill`)
    return false
  }
  const terminate = nativeWin32?.terminateProcessTree
  if (typeof terminate !== 'function') {
    log.error(`killTreeWin32(${pid}): native win32 addon unavailable — refusing the tree kill`)
    return false
  }
  try {
    const killed = terminate.call(nativeWin32, pid)
    if (!killed) {
      log.warn(`killTreeWin32(${pid}): native process-tree termination reported no terminated process`)
    }
    return killed
  } catch (err) {
    log.warn(
      `killTreeWin32(${pid}): native process-tree termination failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return false
  }
}
