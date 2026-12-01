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
  // Outcome deliberately unchecked: the tree exiting between guard and kill
  // is the same race class as POSIX ESRCH. The kill was issued.
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  return true
}