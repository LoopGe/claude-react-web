// Host registry of plugin memory sources, and the merged native memory port.
//
// The native provider reads instruction files once per turn through ONE
// NativeMemoryPort. The host owns that port: its built-in reader (AGENTS.md)
// always runs, and every registered plugin source runs beside it under a time
// box. A slow, throwing or malformed source degrades to "no files" with a
// warning; it can never block a turn or inject a non-string into the prompt.
//
// The registry is process-wide (the toolServerRegistry precedent): the plugin
// pool registers into it, the provider ports read from it, and tests pass a
// fresh instance to either side.

import { isAbsolute, resolve } from 'node:path'
import { createLogger } from '../log.js'
import type {
  NativeInstructionReadOptions,
  NativeInstructionReadResult,
  NativeMemoryFile,
  NativeMemoryPort,
  NativeMemoryReadResult,
} from '../providers/native/ports.js'
import { composeInstructions } from '../instructions/compose.js'
import type { MemorySourceReadResult, PluginMemorySourceHandler } from '../../shared/memory-sources.js'

const log = createLogger('memory-sources')

/** Per-source time box. A turn waits for this at most once per source. */
export const MEMORY_SOURCE_TIMEOUT_MS = 3_000
/** Same cap as the built-in reader: an over-cap file is dropped, never cut. */
const MAX_FILE_CHARS = 1_048_576
const SCOPES = new Set(['user', 'project', 'local'])

export interface MemorySourceEntry {
  /** Qualified id, `<pluginId>.<local>`. */
  id: string
  pluginId: string
  handler: PluginMemorySourceHandler
  /** Checked before every read, so a revoked grant stops the next turn. */
  assertAllowed?: () => void
}

export class MemorySourceRegistry {
  private readonly entries = new Map<string, MemorySourceEntry>()

  /** Returns the unregister function. A duplicate id is rejected. */
  register(entry: MemorySourceEntry): () => void {
    if (this.entries.has(entry.id)) throw new Error(`memory source '${entry.id}' is already registered`)
    this.entries.set(entry.id, entry)
    return () => {
      if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    }
  }

  /** Registration order, which is also the merge order. */
  list(): MemorySourceEntry[] {
    return [...this.entries.values()]
  }
}

export const memorySourceRegistry = new MemorySourceRegistry()

/** Keep only well-formed files; anything else is dropped with one warning. */
function sanitize(id: string, raw: unknown): { files: NativeMemoryFile[]; isGitRepo: boolean } {
  const empty = { files: [], isGitRepo: false }
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as MemorySourceReadResult).files)) {
    log.warn(`memory source '${id}' returned no files array; ignored`)
    return empty
  }
  const result = raw as MemorySourceReadResult
  const files: NativeMemoryFile[] = []
  let dropped = 0
  for (const f of result.files) {
    const ok = f && typeof f === 'object'
      && typeof f.path === 'string' && isAbsolute(f.path)
      && typeof f.content === 'string' && f.content.length <= MAX_FILE_CHARS
      && SCOPES.has(f.scope)
    if (!ok) {
      dropped += 1
      continue
    }
    files.push({ path: resolve(f.path), scope: f.scope, content: f.content })
  }
  if (dropped > 0) log.warn(`memory source '${id}' returned ${dropped} malformed file(s); dropped`)
  return { files, isGitRepo: result.isGitRepo === true }
}

async function readSource(
  entry: MemorySourceEntry,
  cwd: string,
  dirs: readonly string[],
  timeoutMs: number,
): Promise<{ files: NativeMemoryFile[]; isGitRepo: boolean }> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    entry.assertAllowed?.()
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    const raw = await Promise.race([
      Promise.resolve().then(() => entry.handler.read(
        dirs.length > 0 ? { cwd, dirs } : { cwd },
        { signal: controller.signal },
      )),
      timedOut,
    ])
    return sanitize(entry.id, raw)
  } catch (err) {
    log.warn(`memory source '${entry.id}' failed: ${(err as Error).message}`)
    return { files: [], isGitRepo: false }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The native memory port: built-in reader first, then every registered
 *  source in registration order. Files dedupe by absolute path (first wins),
 *  then user-scope files move to the front so the port keeps its documented
 *  "user first" order. `isGitRepo` is the OR of every opinion. */
export function createHostMemoryPort(opts: {
  builtin: NativeMemoryPort
  registry?: MemorySourceRegistry
  timeoutMs?: number
}): NativeMemoryPort {
  const registry = opts.registry ?? memorySourceRegistry
  const timeoutMs = opts.timeoutMs ?? MEMORY_SOURCE_TIMEOUT_MS
  const readParts = async (cwd: string, dirs: readonly string[] = []) => {
    const [builtinRead, builtinExtra, ...sources] = await Promise.all([
      opts.builtin.read(cwd),
      dirs.length > 0 && opts.builtin.readDirs ? opts.builtin.readDirs(dirs) : Promise.resolve([]),
      ...registry.list().map((entry) => readSource(entry, cwd, dirs, timeoutMs)),
    ])
    const builtin = {
      files: [...builtinRead.files, ...builtinExtra],
      isGitRepo: builtinRead.isGitRepo,
    }
    return [builtin, ...sources]
  }
  const mergedFiles = (parts: Array<{ files: NativeMemoryFile[]; isGitRepo: boolean }>) => {
    const seen = new Set<string>()
    const merged: NativeMemoryFile[] = []
    let isGitRepo = false
    for (const part of parts) {
      if (part.isGitRepo) isGitRepo = true
      for (const file of part.files) {
        if (seen.has(file.path)) continue
        seen.add(file.path)
        merged.push(file)
      }
    }
    return { merged, isGitRepo }
  }
  return {
    async read(cwd: string): Promise<NativeMemoryReadResult> {
      const { merged, isGitRepo } = mergedFiles(await readParts(cwd))
      const files = [...merged.filter((f) => f.scope === 'user'), ...merged.filter((f) => f.scope !== 'user')]
      return { files, isGitRepo }
    },
    async readInstructions(cwd: string, options?: NativeInstructionReadOptions): Promise<NativeInstructionReadResult> {
      const dirs = options?.activeDirs ?? []
      const { merged, isGitRepo } = mergedFiles(await readParts(cwd, dirs))
      return composeInstructions({ cwd, files: merged, isGitRepo, options: { activeDirs: dirs } })
    },
  }
}
