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
  NativeMemoryDirReadResult,
  NativeMemoryFile,
  NativeMemoryPort,
  NativeMemoryReadResult,
  NativeUnavailableInstruction,
} from '../providers/native/ports.js'
import { composeInstructions } from '../instructions/compose.js'
import type { UserInstructionRoot } from '../instructions/user-roots.js'
import type { MemorySourceReadResult, PluginMemorySourceHandler } from '../../shared/memory-sources.js'
import type { WorkspaceInstructionConfig } from '../../shared/workspace-instructions.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, orderedInstructionCandidates } from '../../shared/workspace-instructions.js'

const log = createLogger('memory-sources')

/** Per-source time box. A turn waits for this at most once per source. */
export const MEMORY_SOURCE_TIMEOUT_MS = 3_000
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

/** Keep only well-formed files/unavailable entries; anything else is dropped
 *  with one warning. A top-level result without a files array is marked
 *  invalid so the caller treats the whole source as failed (unavailable), not
 *  as an empty source that would erase its previous instructions. */
function sanitize(id: string, raw: unknown, maxSourceBytes: number): {
  valid: boolean
  files: NativeMemoryFile[]
  isGitRepo: boolean
  unavailable: NativeUnavailableInstruction[]
} {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as MemorySourceReadResult).files)) {
    log.warn(`memory source '${id}' returned no files array; ignored`)
    return { valid: false, files: [], isGitRepo: false, unavailable: [] }
  }
  const result = raw as MemorySourceReadResult
  const files: NativeMemoryFile[] = []
  const unavailable: NativeUnavailableInstruction[] = []
  let dropped = 0
  let overCap = 0
  for (const f of result.files) {
    const ok = f && typeof f === 'object'
      && typeof f.path === 'string' && isAbsolute(f.path)
      && typeof f.content === 'string'
      && SCOPES.has(f.scope)
    if (!ok) {
      dropped += 1
      continue
    }
    if (Buffer.byteLength(f.content, 'utf8') > maxSourceBytes) {
      // Over-cap content is unavailable, not absent: the controller keeps the
      // last visible state for the file's directory group instead of removing it.
      overCap += 1
      unavailable.push({ path: resolve(f.path), scope: f.scope })
      continue
    }
    files.push({ path: resolve(f.path), scope: f.scope, content: f.content })
  }
  if (dropped > 0) log.warn(`memory source '${id}' returned ${dropped} malformed file(s); dropped`)
  if (overCap > 0) log.warn(`memory source '${id}' returned ${overCap} over-cap file(s) (${maxSourceBytes}-byte limit); treated as unavailable`)
  let droppedUnavailable = 0
  const rawUnavailable: unknown = result.unavailable
  if (rawUnavailable !== undefined && !Array.isArray(rawUnavailable)) {
    log.warn(`memory source '${id}' returned malformed unavailable list; ignored`)
  }
  for (const u of Array.isArray(rawUnavailable) ? rawUnavailable : []) {
    const ok = u && typeof u === 'object'
      && typeof (u as NativeUnavailableInstruction).path === 'string'
      && isAbsolute((u as NativeUnavailableInstruction).path)
      && SCOPES.has((u as NativeUnavailableInstruction).scope)
    if (!ok) {
      droppedUnavailable += 1
      continue
    }
    const entry = u as NativeUnavailableInstruction
    unavailable.push({ path: resolve(entry.path), scope: entry.scope })
  }
  if (droppedUnavailable > 0) log.warn(`memory source '${id}' returned ${droppedUnavailable} malformed unavailable entry(ies); dropped`)
  return { valid: true, files, isGitRepo: result.isGitRepo === true, unavailable }
}

interface SourcePart {
  sourceId: string
  files: NativeMemoryFile[]
  isGitRepo: boolean
  unavailable: NativeUnavailableInstruction[]
  /** True when the whole source failed (throw/timeout/denied/malformed). */
  failed?: boolean
}

async function readSource(
  entry: MemorySourceEntry,
  cwd: string,
  dirs: readonly string[],
  timeoutMs: number,
  config: WorkspaceInstructionConfig,
): Promise<SourcePart> {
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
    const params = {
      cwd,
      candidates: orderedInstructionCandidates(config),
      maxSourceBytes: config.maxSourceBytes,
      ...(dirs.length > 0 ? { dirs } : {}),
    }
    const raw = await Promise.race([
      Promise.resolve().then(() => entry.handler.read(params, { signal: controller.signal })),
      timedOut,
    ])
    const sanitized = sanitize(entry.id, raw, config.maxSourceBytes)
    if (!sanitized.valid) {
      return { sourceId: entry.id, files: [], isGitRepo: false, unavailable: [], failed: true }
    }
    return {
      sourceId: entry.id,
      files: sanitized.files.map((file) => ({ ...file, source: entry.id })),
      isGitRepo: sanitized.isGitRepo,
      unavailable: sanitized.unavailable,
    }
  } catch (err) {
    log.warn(`memory source '${entry.id}' failed: ${(err as Error).message}`)
    return { sourceId: entry.id, files: [], isGitRepo: false, unavailable: [], failed: true }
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
  /** Live config getter; defaults to the built-in defaults (shape/limits). */
  config?: () => WorkspaceInstructionConfig
  /** Fixed user-global instruction roots; absent = none (hermetic fixtures). */
  userRoots?: readonly UserInstructionRoot[]
}): NativeMemoryPort {
  const registry = opts.registry ?? memorySourceRegistry
  const timeoutMs = opts.timeoutMs ?? MEMORY_SOURCE_TIMEOUT_MS
  const getConfig = opts.config ?? (() => DEFAULT_WORKSPACE_INSTRUCTION_CONFIG)
  const userRoots = opts.userRoots ?? []
  const readParts = async (
    cwd: string,
    dirs: readonly string[] = [],
    config: WorkspaceInstructionConfig,
  ): Promise<SourcePart[]> => {
    const [builtinRead, builtinExtra, ...sources] = await Promise.all([
      opts.builtin.read(cwd),
      dirs.length > 0 && opts.builtin.readDirs
        ? opts.builtin.readDirs(dirs)
        : Promise.resolve<NativeMemoryDirReadResult>({ files: [] }),
      ...registry.list().map((entry) => readSource(entry, cwd, dirs, timeoutMs, config)),
    ])
    const builtin: SourcePart = {
      sourceId: 'builtin',
      files: [...builtinRead.files, ...builtinExtra.files].map((file) => ({ ...file, source: 'builtin' })),
      isGitRepo: builtinRead.isGitRepo,
      unavailable: [
        ...(builtinRead.unavailable ?? []),
        ...(builtinExtra.unavailable ?? []),
      ],
    }
    return [builtin, ...sources]
  }
  const mergedFiles = (parts: SourcePart[]) => {
    const seen = new Set<string>()
    const merged: NativeMemoryFile[] = []
    const unavailable: NativeUnavailableInstruction[] = []
    const seenUnavailable = new Set<string>()
    const failedSources: string[] = []
    let isGitRepo = false
    for (const part of parts) {
      if (part.isGitRepo) isGitRepo = true
      if (part.failed) failedSources.push(part.sourceId)
      for (const file of part.files) {
        if (seen.has(file.path)) continue
        seen.add(file.path)
        merged.push(file)
      }
      for (const item of part.unavailable) {
        const key = `${item.scope}\u0000${item.path}`
        if (seenUnavailable.has(key)) continue
        seenUnavailable.add(key)
        unavailable.push(item)
      }
    }
    return { merged, isGitRepo, unavailable, failedSources }
  }
  return {
    async read(cwd: string): Promise<NativeMemoryReadResult> {
      const config = getConfig()
      const { merged, isGitRepo, unavailable } = mergedFiles(await readParts(cwd, [], config))
      const files = [...merged.filter((f) => f.scope === 'user'), ...merged.filter((f) => f.scope !== 'user')]
      return { files, isGitRepo, ...(unavailable.length > 0 ? { unavailable } : {}) }
    },
    async readInstructions(cwd: string, options?: NativeInstructionReadOptions): Promise<NativeInstructionReadResult> {
      const dirs = options?.activeDirs ?? []
      const config = getConfig()
      const { merged, isGitRepo, unavailable, failedSources } = mergedFiles(await readParts(cwd, dirs, config))
      const composed = await composeInstructions({
        cwd,
        files: merged,
        isGitRepo,
        unavailable,
        options: { activeDirs: dirs },
        config,
        userRoots,
      })
      return {
        ...composed,
        ...(failedSources.length > 0 ? { unavailableSources: failedSources } : {}),
      }
    },
  }
}
