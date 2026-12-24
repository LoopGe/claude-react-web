// Optional loader for the native PTY addon (native/pty).
//
// The TS terminal layer keeps the xterm screen/persistence/state machine and
// only swaps the PTY handle behind the existing PtyHandle interface. The addon
// provides Windows ConPTY and POSIX pseudo-terminals; when it is absent
// (unsupported host, missing prebuild, loader failure) the terminal capability
// reports unsupported and terminal ops fail closed with 400.

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from './log.js'

const log = createLogger('pty-native')

export const PTY_HELPER_FILENAME = 'crw-pty-spawn-helper'

export interface NativePtySession {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

export interface NativePtySpawnOptions {
  cwd: string
  env: string[]
  cols: number
  rows: number
  name: string
  helperPath?: string
}

export interface NativePtyAddon {
  spawnPty(
    file: string,
    args: string[],
    options: NativePtySpawnOptions,
    onData: (error: unknown, data: string) => void,
    onExit: (error: unknown, exitCode: number) => void,
  ): NativePtySession
}

function candidatePaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url))
  const key = `${process.platform}-${process.arch}`
  // tsx dev: server/pty-native.ts → ../native/prebuilds
  // bundled CLI / desktop: dist/cli.mjs, dist/desktop/main.mjs
  const bases = [
    join(here, '..', 'native', 'prebuilds', key, 'pty.node'),
    join(here, '..', '..', 'native', 'prebuilds', key, 'pty.node'),
  ]
  const out: string[] = []
  for (const base of bases) {
    out.push(base)
    if (base.includes('app.asar')) out.push(base.replace('app.asar', 'app.asar.unpacked'))
  }
  return out
}

function loadAddon(): { addon: NativePtyAddon; helperPath: string | null } | null {
  let firstError: unknown = null
  for (const file of candidatePaths()) {
    try {
      const require = createRequire(import.meta.url)
      const mod = require(file) as NativePtyAddon
      if (typeof mod?.spawnPty !== 'function') {
        firstError = new Error(`unexpected native pty exports in ${file}`)
        continue
      }
      const helperPath = process.platform === 'darwin'
        ? join(dirname(file), PTY_HELPER_FILENAME)
        : null
      if (helperPath !== null && !existsSync(helperPath)) {
        firstError = new Error(`native pty helper is missing next to ${file}: ${helperPath}`)
        continue
      }
      return { addon: mod, helperPath }
    } catch (err) {
      if (firstError === null) firstError = err
    }
  }
  if (firstError && (firstError as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
    log.debug(`native pty addon not loaded: ${(firstError as Error).message}`)
  }
  return null
}

const loaded = loadAddon()

export const nativePty: NativePtyAddon | null = loaded?.addon ?? null
/** macOS only: controlling-tty/chdir/exec helper next to pty.node. */
export const nativePtyHelperPath: string | null = loaded?.helperPath ?? null
