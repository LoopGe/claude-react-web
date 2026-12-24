// Optional loader for the Rust Win32 primitives addon (native/win32).
//
// Exposes process creation-time identity, kill-on-close Job Objects, the
// cross-process kernel lock (Windows named semaphore / POSIX flock), raw
// Windows `App Paths` registry reads and executable icon extraction. When the
// addon is absent (unsupported platform, missing prebuild, broken binary) the
// pidfile lock fallback still works, process-job/tree callers degrade to null
// or refusal, and the App Paths/icon/code-page/Run readers return no value or
// null — none of these paths spawn PowerShell, taskkill, reg or chcp.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from './log.js'

const log = createLogger('win32-native')

export interface NativeKernelLock {
  readonly status: string
  release(): void
}

export interface NativeWin32Job {
  assign(pid: number): boolean
  terminate(): void
  close(): void
}

export interface NativeAppPathValues {
  hkcu: string | null
  hklm: string | null
}

export interface NativeWin32Addon {
  Win32Job: new () => NativeWin32Job
  processIdentity(pid: number): string | null
  tryAcquireWin32Semaphore(name: string): NativeKernelLock
  tryAcquirePosixFlock(lockPath: string): NativeKernelLock
  /** Raw (unexpanded) `App Paths` default values for one exe name. Optional:
   *  an older prebuild without the registry export still loads for the
   *  process/job/lock primitives. */
  readAppPathValues?(exeName: string): NativeAppPathValues
  /** Associated executable icon as PNG bytes, or null when no icon/extraction
   *  fails. Optional for prebuilds predating the export (PowerShell fallback). */
  extractFileIconPng?(path: string): Buffer | null
  /** Active console output codepage, or null when no console is attached. */
  getConsoleOutputCodePage?(): number | null
  /** System OEM codepage from the `Nls\CodePage` registry key, or null. */
  getOemCodePage?(): number | null
  /** Raw HKCU Run value; null when absent/unreadable. */
  readHkcuRunValue?(name: string): string | null
  /** Write a REG_SZ HKCU Run value; throws on Win32 failure. */
  writeHkcuRunValue?(name: string, value: string): void
  /** Delete an HKCU Run value: true removed, false already absent. */
  deleteHkcuRunValue?(name: string): boolean
  /** Terminate a process tree (Toolhelp32 fallback); true if any process died. */
  terminateProcessTree?(pid: number): boolean
}

function candidatePaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url))
  const key = `${process.platform}-${process.arch}`
  // tsx dev: server/win32-native.ts → ../native/prebuilds
  // bundled CLI: dist/cli.mjs (or dist/daemon.mjs) → ../native/prebuilds
  // desktop main: dist/desktop/main.mjs → ../../native/prebuilds
  const bases = [
    join(here, '..', 'native', 'prebuilds', key, 'win32.node'),
    join(here, '..', '..', 'native', 'prebuilds', key, 'win32.node'),
  ]
  const out: string[] = []
  for (const base of bases) {
    out.push(base)
    if (base.includes('app.asar')) out.push(base.replace('app.asar', 'app.asar.unpacked'))
  }
  return out
}

function loadAddon(): NativeWin32Addon | null {
  let firstError: unknown = null
  for (const file of candidatePaths()) {
    try {
      const require = createRequire(import.meta.url)
      const mod = require(file) as NativeWin32Addon
      if (typeof mod?.processIdentity === 'function' && typeof mod?.Win32Job === 'function') return mod
      firstError = new Error(`unexpected native win32 exports in ${file}`)
    } catch (err) {
      if (firstError === null) firstError = err
    }
  }
  if (firstError && (firstError as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
    log.debug(`native win32 addon not loaded: ${(firstError as Error).message}`)
  }
  return null
}

export const nativeWin32: NativeWin32Addon | null = loadAddon()
