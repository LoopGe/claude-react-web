// Optional loader for the Rust file-search addon (native/search).
//
// Loaded through createRequire from `native/prebuilds/<platform>-<arch>/
// search.node`. The document stays optional on purpose: a missing prebuild,
// an unsupported platform/libc, or a broken addon simply returns null and the
// TypeScript implementations stay in charge (see grep.ts / glob.ts /
// file-search.ts). No subprocess is ever spawned here.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger } from './log.js'

const log = createLogger('native-search')

export interface NativeCancelToken {
  cancel(): void
}

export interface NativeGrepOptions {
  root: string
  pattern: string
  include: string | null
  rootIsFile: boolean
  maxFiles: number
  maxFileBytes: number
  maxMatches: number
  skipDirs: string[]
}

export interface NativeGrepMatch {
  file: string
  line: number
  text: string
}

export interface NativeGrepResult {
  filesScanned: number
  totalMatches: number
  matches: NativeGrepMatch[]
  aborted: boolean
}

export interface NativeGlobOptions {
  root: string
  pattern: string
  rootIsFile: boolean
  maxCollected: number
  skipDirs: string[]
}

export interface NativeGlobResult {
  matched: string[]
  aborted: boolean
}

export interface NativeWalkFilesOptions {
  root: string
  excludedDirs: string[]
  maxEntries: number
}

export interface NativeRankEntry {
  path: string
  dir: boolean
}

export interface NativeSearchAddon {
  CancelToken: new () => NativeCancelToken
  grep(opts: NativeGrepOptions, token: NativeCancelToken): Promise<NativeGrepResult>
  glob(opts: NativeGlobOptions, token: NativeCancelToken): Promise<NativeGlobResult>
  walkFiles(opts: NativeWalkFilesOptions): string[]
  rankPaths(paths: string[], query: string, limit: number): NativeRankEntry[]
}

function candidatePaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url))
  const key = `${process.platform}-${process.arch}`
  // tsx dev: server/native-search.ts → ../native/prebuilds
  // bundled CLI: dist/cli.mjs (or dist/daemon.mjs) → ../native/prebuilds
  // desktop main: dist/desktop/main.mjs → ../../native/prebuilds
  const bases = [
    join(here, '..', 'native', 'prebuilds', key, 'search.node'),
    join(here, '..', '..', 'native', 'prebuilds', key, 'search.node'),
  ]
  const out: string[] = []
  for (const base of bases) {
    out.push(base)
    // Electron packaged builds can hand back an app.asar path; the native
    // addon lives in the asarUnpack sibling tree.
    if (base.includes('app.asar')) out.push(base.replace('app.asar', 'app.asar.unpacked'))
  }
  return out
}

function loadAddon(): NativeSearchAddon | null {
  let firstError: unknown = null
  for (const file of candidatePaths()) {
    try {
      const require = createRequire(import.meta.url)
      const mod = require(file) as NativeSearchAddon
      if (typeof mod?.grep === 'function' && typeof mod?.glob === 'function') return mod
      firstError = new Error(`unexpected native search exports in ${file}`)
    } catch (err) {
      if (firstError === null) firstError = err
    }
  }
  if (firstError && (firstError as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
    log.debug(`native search addon not loaded: ${(firstError as Error).message}`)
  }
  return null
}

export const nativeSearch: NativeSearchAddon | null = loadAddon()

export function isAbortError(err: unknown): boolean {
  if (err instanceof Error) {
    if (err.name === 'AbortError') return true
    if (/\babort/i.test(err.message)) return true
  }
  return false
}

function abortReason(signal: AbortSignal | undefined): unknown {
  if (signal && 'reason' in signal && signal.reason !== undefined) return signal.reason
  return new DOMException('The operation was aborted', 'AbortError')
}

/**
 * Run one cancellable native search. A pre-aborted signal rejects before any
 * native work; an abort mid-walk cancels the token and rejects with the
 * signal's reason (an AbortError, matching `signal.throwIfAborted()`).
 */
export async function withCancelToken<T extends { aborted?: boolean }>(
  native: NativeSearchAddon,
  signal: AbortSignal | undefined,
  run: (token: NativeCancelToken) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const token = new native.CancelToken()
  const onAbort = (): void => {
    token.cancel()
  }
  if (signal) signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await run(token)
    if (result?.aborted) {
      if (signal?.aborted) throw abortReason(signal)
      throw new DOMException('The operation was aborted', 'AbortError')
    }
    return result
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}
