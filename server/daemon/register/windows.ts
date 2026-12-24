// Windows daemon autostart: HKCU Run value written through the native win32
// addon (no reg.exe) and launched by the hidden Rust `crw-daemon-launcher.exe`
// (no WScript/VBS or cmd /c wrapper). Legacy `wscript.exe "...run-hidden.vbs"`
// registrations remain recognizable for query/unregister migration.

import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CommandRunner, PlatformRegister } from './types.js'
import type { DaemonEntryPaths } from '../paths.js'
import { daemonLogPaths } from '../paths.js'
import { nativeWin32 } from '../../win32-native.js'

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const RUN_VALUE = 'claude-react-web'
export const DAEMON_LAUNCHER_FILENAME = 'crw-daemon-launcher.exe'

export interface WindowsRunRegistry {
  read(name: string): string | null
  write(name: string, value: string): void
  delete(name: string): boolean
}

export interface WindowsRegisterDeps {
  /** Injectable registry for tests; defaults to the native win32 addon. */
  registry?: WindowsRunRegistry
  /** Injectable launcher locator for tests; defaults to the prebuilt exe. */
  resolveLauncher?: () => string | undefined
  fileExists?: (path: string) => boolean
}

const nativeRunRegistry: WindowsRunRegistry = {
  read(name) {
    const read = nativeWin32?.readHkcuRunValue
    return typeof read === 'function' ? read.call(nativeWin32, name) : null
  },
  write(name, value) {
    const write = nativeWin32?.writeHkcuRunValue
    if (typeof write !== 'function') {
      throw new Error('native win32 addon unavailable: cannot write the HKCU Run value')
    }
    write.call(nativeWin32, name, value)
  },
  delete(name) {
    const del = nativeWin32?.deleteHkcuRunValue
    return typeof del === 'function' ? del.call(nativeWin32, name) : false
  },
}

function launcherCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url))
  const key = `${process.platform}-${process.arch}`
  // Source: server/daemon/register/windows.ts -> ../../../native/prebuilds
  // Bundled CLI: dist/cli.mjs -> ../native/prebuilds
  // Bundled desktop: dist/desktop/main.mjs -> ../../native/prebuilds
  const bases = [
    join(here, '..', '..', '..', 'native', 'prebuilds', key, DAEMON_LAUNCHER_FILENAME),
    join(here, '..', 'native', 'prebuilds', key, DAEMON_LAUNCHER_FILENAME),
    join(here, '..', '..', 'native', 'prebuilds', key, DAEMON_LAUNCHER_FILENAME),
  ]
  const out: string[] = []
  for (const base of bases) {
    out.push(base)
    if (base.includes('app.asar')) out.push(base.replace('app.asar', 'app.asar.unpacked'))
  }
  return out
}

/** Absolute path to the prebuilt hidden daemon launcher, or undefined. */
export function resolveDaemonLauncherPath(exists: (path: string) => boolean = existsSync): string | undefined {
  const override = process.env.CRW_DAEMON_LAUNCHER
  if (override) return exists(override) ? override : undefined
  for (const candidate of launcherCandidates()) {
    if (exists(candidate)) return candidate
  }
  return undefined
}

/** Quote one argument with CommandLineToArgvW-compatible rules (used both for
 *  the Run value command line and by the launcher's Rust argv parsing). */
export function quoteWindowsArg(value: string): string {
  if (value === '') return '""'
  if (!/[\s"]/.test(value)) return value
  let out = '"'
  let backslashes = 0
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1)
      out += '"'
      backslashes = 0
    } else {
      out += '\\'.repeat(backslashes)
      out += ch
      backslashes = 0
    }
  }
  out += '\\'.repeat(backslashes * 2)
  out += '"'
  return out
}

/** Build the HKCU Run command line: `crw-daemon-launcher.exe --node ...`. */
export function buildWindowsRunCommand(
  launcher: string,
  paths: DaemonEntryPaths,
  stateDir: string,
): string {
  const { daemonLog } = daemonLogPaths(stateDir)
  return [
    launcher,
    '--node',
    paths.nodePath,
    '--entry',
    paths.daemonEntry,
    '--state-dir',
    stateDir,
    '--log',
    daemonLog,
  ]
    .map(quoteWindowsArg)
    .join(' ')
}

/** Executable path from a Run command line: quoted first token or up to the
 *  first whitespace. Null for an empty/malformed value. */
export function parseWindowsCommandExecutable(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1)
    if (end <= 1) return null
    return trimmed.slice(1, end)
  }
  const whitespace = trimmed.search(/\s/)
  const token = whitespace === -1 ? trimmed : trimmed.slice(0, whitespace)
  return token === '' ? null : token
}

/** Legacy VBS launcher path embedded in an old Run value (`wscript.exe
 *  "C:\...\run-hidden.vbs"`); null for non-legacy values. */
export function parseLegacyVbsPath(value: string): string | null {
  const match = /wscript\.exe\s+"?([^"\r\n]+run-hidden\.vbs)"?/i.exec(value)
  return match?.[1] ?? null
}

export class WindowsRegister implements PlatformRegister {
  mechanism = 'schtasks' as const
  private readonly registry: WindowsRunRegistry
  private readonly resolveLauncher: () => string | undefined
  private readonly fileExists: (path: string) => boolean

  constructor(deps: WindowsRegisterDeps = {}) {
    this.registry = deps.registry ?? nativeRunRegistry
    this.resolveLauncher = deps.resolveLauncher ?? resolveDaemonLauncherPath
    this.fileExists = deps.fileExists ?? existsSync
  }

  async isSupported(_runner: CommandRunner): Promise<{ supported: boolean }> {
    return { supported: true }
  }

  async register(paths: DaemonEntryPaths, stateDir: string, _runner: CommandRunner): Promise<void> {
    const launcher = this.resolveLauncher()
    if (launcher === undefined) {
      throw new Error(
        `daemon launcher executable not found (${DAEMON_LAUNCHER_FILENAME}); run npm run build:native`,
      )
    }
    const previous = this.registry.read(RUN_VALUE)
    this.registry.write(RUN_VALUE, buildWindowsRunCommand(launcher, paths, stateDir))
    const legacy = previous === null ? null : parseLegacyVbsPath(previous)
    if (legacy !== null) await fs.rm(legacy, { force: true }).catch(() => {})
  }

  async unregister(_paths: DaemonEntryPaths, _runner: CommandRunner): Promise<void> {
    const previous = this.registry.read(RUN_VALUE)
    this.registry.delete(RUN_VALUE)
    const legacy = previous === null ? null : parseLegacyVbsPath(previous)
    if (legacy !== null) await fs.rm(legacy, { force: true }).catch(() => {})
  }

  async query(_paths: DaemonEntryPaths, _runner: CommandRunner) {
    const value = this.registry.read(RUN_VALUE)
    if (value === null) return { registered: false, targetMissing: false }
    const legacy = parseLegacyVbsPath(value)
    const target = legacy ?? parseWindowsCommandExecutable(value)
    return {
      registered: true,
      targetMissing: target === null || !this.fileExists(target),
    }
  }
}
