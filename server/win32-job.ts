// Win32 process-identity primitives for guarded process-tree kills.
//
// Win32-only by contract: every export here is called behind a
// `process.platform === 'win32'` guard upstream (exec, terminal, the native
// Bash tool / hooks / MCP records). koffi is an optionalDependency and is
// loaded lazily via createRequire on first use, so importing this module on
// POSIX never touches the native addon. No session knowledge lives here —
// just kernel handles, process identity, and the guarded taskkill fallback.
//
// Struct layouts and API signatures ported from DSH win32-process/src/abi.ts
// (x64-verified).

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createLogger } from './log.js'
import { nativeWin32 } from './win32-native.js'

const log = createLogger('win32-job')

// ── Win32 constants (x64 layouts, verbatim from DSH abi.ts) ────────────────

/** OpenProcess right required by GetProcessTimes. */
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

// ── Lazy koffi bindings ────────────────────────────────────────────────────

/** Minimal structural shape of the koffi surface used below. Declared locally
 *  so typecheck never requires the optional native package to be installed —
 *  koffi's absence is a real deployment state (the capability fallback), and
 *  the runtime load still resolves the real module on Windows. */
type KoffiType = object
interface Koffi {
  pointer(name: string | KoffiType): KoffiType
  struct(name: string, fields: Record<string, string>): KoffiType
  load(dll: string): {
    func(convention: string, name: string, result: KoffiType | string, args: Array<KoffiType | string>): unknown
  }
}

/** Koffi hands back native pointers as BigInt addresses on 64-bit Windows. */
type Handle = bigint

function isNullHandle(value: Handle | null | undefined): value is null | undefined {
  return value === null || value === undefined || value === 0n
}

interface Win32Bindings {
  openProcess(desiredAccess: number, inheritHandle: number, pid: number): Handle | null
  getProcessTimes(process: Handle, creation: Buffer, exit: Buffer, kernel: Buffer, user: Buffer): number
  closeHandle(handle: Handle): number
  createJobObject(attributes: null, name: null): Handle
  setInformationJobObject(job: Handle, infoClass: number, info: Buffer, length: number): number
  assignProcessToJobObject(job: Handle, process: Handle): number
  terminateJobObject(job: Handle, exitCode: number): number
  getLastError(): number
}

// koffi's type registry is global per process: the named FILETIME struct is
// registered once and cached at module level, so a binding-table rebuild
// after a partial load failure never re-registers the name.
let cachedFileTime: KoffiType | undefined
let cachedBindings: Win32Bindings | undefined

function bindings(): Win32Bindings {
  if (cachedBindings !== undefined) return cachedBindings
  try {
    const koffi = createRequire(import.meta.url)('koffi') as Koffi
    const PVOID = koffi.pointer('void')
    cachedFileTime ??= koffi.struct('FILETIME', { dwLowDateTime: 'uint32', dwHighDateTime: 'uint32' })
    const PFILETIME = koffi.pointer(cachedFileTime)
    const kernel32 = koffi.load('kernel32.dll')
    const bind = (name: string, result: KoffiType | string, args: Array<KoffiType | string>): unknown =>
      kernel32.func('__stdcall', name, result, args)
    cachedBindings = {
      openProcess: bind('OpenProcess', PVOID, ['uint32', 'int', 'uint32']),
      getProcessTimes: bind('GetProcessTimes', 'int', [PVOID, PFILETIME, PFILETIME, PFILETIME, PFILETIME]),
      closeHandle: bind('CloseHandle', 'int', [PVOID]),
      createJobObject: bind('CreateJobObjectW', PVOID, ['void *', 'void *']),
      setInformationJobObject: bind('SetInformationJobObject', 'int', [PVOID, 'int', PVOID, 'uint32']),
      assignProcessToJobObject: bind('AssignProcessToJobObject', 'int', [PVOID, PVOID]),
      terminateJobObject: bind('TerminateJobObject', 'int', [PVOID, 'uint32']),
      getLastError: bind('GetLastError', 'uint32', []),
    } as unknown as Win32Bindings
  } catch (err) {
    // koffi is optional: absence or a broken native load is a real deployment
    // state. Surface it loudly; processIdentity degrades to the PowerShell
    // birth-time query and killTreeWin32 refuses an unverified kill.
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`win32 process bindings unavailable: ${msg}`)
  }
  return cachedBindings
}

// ── Process creation-time identity ─────────────────────────────────────────

/** Creation-time identity of one process: decimal 100ns FILETIME ticks since
 *  1601-01-01 UTC, or null when unreadable (dead pid, access denied, koffi
 *  absent). Used to fence PID reuse before any fallback force-kill. */
export function processIdentity(pid: number): string | null {
  if (nativeWin32) {
    try {
      return nativeWin32.processIdentity(pid)
    } catch {
      return null
    }
  }
  let api: Win32Bindings
  try {
    api = bindings()
  } catch {
    return null
  }
  const handle = api.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (isNullHandle(handle)) return null
  try {
    // FILETIME out-params: two uint32 halves, low @0 / high @4. koffi accepts
    // Buffers in place of pointer arguments (probe-verified on koffi 3.1.1).
    const creation = Buffer.alloc(8)
    const exit = Buffer.alloc(8)
    const kernel = Buffer.alloc(8)
    const user = Buffer.alloc(8)
    if (api.getProcessTimes(handle, creation, exit, kernel, user) === 0) return null
    const ticks = (BigInt(creation.readUInt32LE(4)) << 32n) | BigInt(creation.readUInt32LE(0))
    return String(ticks)
  } finally {
    api.closeHandle(handle)
  }
}

/** Spawn-time birth identity: the FFI identity when koffi is available, else
 *  one PowerShell creation-time query (spawn is low-frequency, so the ~200ms
 *  cost is acceptable). ToFileTime() yields the same UTC 100ns ticks as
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

/** PROCESS_TERMINATE | PROCESS_SET_QUOTA — the access rights
 *  AssignProcessToJobObject requires on the target process handle. */
const PROCESS_ASSIGN_JOB_ACCESS = 0x0101
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
/** sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) on 64-bit Windows;
 *  LimitFlags is the uint32 at offset 16 (after the two LARGE_INTEGERs). */
const JOB_EXTENDED_LIMIT_INFO_BYTES = 144
const JOB_EXTENDED_LIMIT_FLAGS_OFFSET = 16

/** One kill-on-close Job Object. Membership is by job handle, NOT by the
 *  process ParentProcessId tree, so descendants stay reachable even after an
 *  intermediate shell/launcher exits (the gap that defeated taskkill /T on
 *  Git Bash → npx → cmd → node trees). Closing the handle kills every member
 *  still alive; the kernel does that on host crash too. */
export interface Win32Job {
  /** Put a freshly spawned process (and every descendant it later creates)
   *  into the job. False when the process handle cannot be opened/assigned
   *  (e.g. an outer job that refuses new members) — the caller falls back to
   *  the guarded taskkill path. */
  assign(pid: number): boolean
  /** Terminate every process currently in the job (kill-on-close stays armed). */
  terminate(): void
  /** Close the job handle. With kill-on-close armed, this also kills any
   *  remaining members. Idempotent. */
  close(): void
}

/** Create a kill-on-close job, or null when koffi / the job APIs are
 *  unavailable (the caller then keeps the existing birth-time taskkill
 *  fallback). */
export function createWin32Job(): Win32Job | null {
  if (process.platform !== 'win32') return null
  if (nativeWin32) {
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
  let api: Win32Bindings
  try {
    api = bindings()
  } catch {
    return null
  }
  const created = api.createJobObject(null, null)
  if (isNullHandle(created)) return null
  const limits = Buffer.alloc(JOB_EXTENDED_LIMIT_INFO_BYTES)
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_EXTENDED_LIMIT_FLAGS_OFFSET)
  if (api.setInformationJobObject(created, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, limits, limits.length) === 0) {
    log.warn(`createWin32Job: SetInformationJobObject failed (${api.getLastError()}) — using the taskkill fallback`)
    api.closeHandle(created)
    return null
  }
  let live: Handle | null = created
  return {
    assign(pid: number): boolean {
      if (live === null) return false
      const proc = api.openProcess(PROCESS_ASSIGN_JOB_ACCESS, 0, pid)
      if (isNullHandle(proc)) return false
      try {
        return api.assignProcessToJobObject(live, proc) !== 0
      } finally {
        api.closeHandle(proc)
      }
    },
    terminate(): void {
      if (live === null) return
      api.terminateJobObject(live, 1)
    },
    close(): void {
      if (live === null) return
      const handle = live
      live = null
      api.closeHandle(handle)
    },
  }
}

// ── Guarded taskkill fallback ──────────────────────────────────────────────

/** Force-kill one process tree with taskkill /T /F, but ONLY after the
 *  spawn-captured creation time matches the live process — a recycled PID
 *  must never take an unrelated tree down. Returns true iff the kill was
 *  issued. Identity unavailable → refuse loudly rather than kill unverified
 *  (the residual orphan in that rare double-failure is the accepted trade).
 *  Fixed argv, never through a shell. */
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