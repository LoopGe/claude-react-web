// Optional loader for the native Windows ConPTY addon (native/pty).
//
// The TS terminal layer keeps the xterm screen/persistence/state machine and
// only swaps the PTY handle behind the existing PtyHandle interface. When the
// addon is absent (non-Windows, missing prebuild, unsupported host) the
// terminal falls back to node-pty.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from './log.js'

const log = createLogger('pty-native')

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
  if (process.platform !== 'win32') return []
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

function loadAddon(): NativePtyAddon | null {
  let firstError: unknown = null
  for (const file of candidatePaths()) {
    try {
      const require = createRequire(import.meta.url)
      const mod = require(file) as NativePtyAddon
      if (typeof mod?.spawnPty === 'function') return mod
      firstError = new Error(`unexpected native pty exports in ${file}`)
    } catch (err) {
      if (firstError === null) firstError = err
    }
  }
  if (firstError && (firstError as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
    log.debug(`native pty addon not loaded: ${(firstError as Error).message}`)
  }
  return null
}

export const nativePty: NativePtyAddon | null = loadAddon()
