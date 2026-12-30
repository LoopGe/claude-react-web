// Dream consolidation: per-cwd threshold check, single-flight lease, state
// persistence via plugin global storage and the background subagent launch.

import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  PluginMemoryProviderRootsView,
  PluginMemoryProviderSubagentHandle,
  PluginMemoryProviderSubagentRequest,
} from '../../../shared/app-plugins/memory-provider.js'
import { isAbsent, listSessionsTouchedSince, memorySettingEnabled, readIndex, type TouchedSession } from './store.js'
import { renderAutoMemorySection } from './section.js'
import { decodeZstdLogBuffer } from './zstd-log.js'

export const DEFAULT_DREAM_AFTER_MS = 86_400_000
export const DEFAULT_DREAM_SESSION_COUNT = 5
export const DREAM_AFTER_MS_KEY = 'memory.claude-react-web.dreamAfterMs'
export const DREAM_SESSION_COUNT_KEY = 'memory.claude-react-web.dreamSessionCount'

export function shouldDream(
  lastDreamAt: number | undefined,
  now: number,
  touchedCount: number,
  cfg: { afterMs: number; sessionCount: number },
): boolean {
  const windowMet = lastDreamAt === undefined || now - lastDreamAt >= cfg.afterMs
  return windowMet && touchedCount >= cfg.sessionCount
}

export function dreamConfigOf(config: Record<string, unknown>): { afterMs: number; sessionCount: number } {
  const rawAfter = config[DREAM_AFTER_MS_KEY]
  const rawCount = config[DREAM_SESSION_COUNT_KEY]
  const afterMs = typeof rawAfter === 'number' && Number.isFinite(rawAfter) && rawAfter >= 0
    ? Math.round(rawAfter)
    : DEFAULT_DREAM_AFTER_MS
  const sessionCount = typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount > 0
    ? rawCount
    : DEFAULT_DREAM_SESSION_COUNT
  return { afterMs, sessionCount }
}

export const DREAM_PROMPT = (input: { ownDir: string; logPaths: string[]; index: string | null }): string =>
  'You are the memory consolidation agent for this project. Review the recent session logs and the current memory files, '
  + 'then improve the memory store: merge duplicates, update stale facts, remove entries derivable from code or git history, '
  + `and keep MEMORY.md as a one-line-per-memory index. Write only inside ${input.ownDir}. Do not modify any other directory.\n\n`
  + 'Session logs (read with the Read tool):\n'
  + `${input.logPaths.join('\n')}\n\n`
  + `Memory directory: ${input.ownDir}\n`
  + 'Current index:\n'
  + `${input.index ?? '(empty index)'}`

let dreamLogRun = 0

/** The dream subagent reads logs with the Read tool, so compressed logs are
 *  decoded into temporary plaintext copies inside its writable ownDir (which
 *  is also a read root) and removed once the dream settles. */
async function prepareDreamLogs(
  ownDir: string,
  touched: readonly TouchedSession[],
  log?: { warn(message: string): void },
): Promise<{ logPaths: string[]; cleanup: () => Promise<void> }> {
  if (!touched.some((row) => row.encoding === 'zstd')) {
    return { logPaths: touched.map((row) => row.logPath), cleanup: async () => {} }
  }
  const dir = join(ownDir, '.dream-logs', `${Date.now()}-${++dreamLogRun}`)
  await mkdir(dir, { recursive: true })
  const cleanup = async (): Promise<void> => {
    try {
      await rm(dir, { recursive: true, force: true })
    } catch (err) {
      log?.warn(`dream temp log cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const logPaths: string[] = []
  try {
    for (const row of touched) {
      if (row.encoding !== 'zstd') {
        logPaths.push(row.logPath)
        continue
      }
      try {
        const bytes = await readFile(row.logPath)
        const { text } = decodeZstdLogBuffer(bytes)
        const safeId = row.id.replace(/[^A-Za-z0-9._-]/g, '_')
        const out = join(dir, `${safeId}.jsonl`)
        await writeFile(out, text, 'utf8')
        logPaths.push(out)
      } catch (err) {
        log?.warn(`dream skipped unreadable compressed log ${row.id}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } catch (err) {
    await cleanup()
    throw err
  }
  return { logPaths, cleanup }
}

export interface DreamStorage {
  get(scope: 'global', key: string): Promise<{ value: unknown } | { found: false }>
  set(scope: 'global', key: string, value: unknown): Promise<{ ok: boolean; error?: string }>
}

const dreamStateKey = (cwd: string): string => `dream:${cwd}`

async function readLegacyLastDreamAt(stateDir: string, cwd: string): Promise<number | undefined> {
  const file = join(stateDir, 'native-memory', 'dream-state.json')
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, { lastDreamAt?: unknown } | undefined>
    const value = parsed?.[cwd]?.lastDreamAt
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  } catch (err) {
    if (!isAbsent(err)) {
      // corrupt state reads as absent (same posture as the old host port)
    }
    return undefined
  }
}

export interface DreamTurnDeps {
  stateDir: string
  cwd: string
  sessionId: string
  settings: Record<string, unknown>
  roots: PluginMemoryProviderRootsView
  state: Record<string, unknown>
  config: Record<string, unknown>
  claims: Set<string>
  storage: DreamStorage
  launchSubagent(req: PluginMemoryProviderSubagentRequest): Promise<PluginMemoryProviderSubagentHandle>
  now?: () => number
  log?: { warn(message: string): void }
}

/** Turn-end consolidation check. Never rejects; every failure is logged and
 *  the lease released so the next window retries. */
export async function runDreamTurn(deps: DreamTurnDeps): Promise<void> {
  const now = deps.now ?? Date.now
  const { cwd, sessionId, settings, roots } = deps
  try {
    if (!memorySettingEnabled(settings)) return
    if (settings.autoDreamEnabled === false) return
    if (!roots?.ownDir) return
    const cfg = dreamConfigOf(deps.config)
    const key = dreamStateKey(cwd)
    let lastDreamAt: number | undefined
    const stored = await deps.storage.get('global', key)
    if ('value' in stored && stored.value !== undefined) {
      const v = (stored.value as { lastDreamAt?: unknown } | null)?.lastDreamAt
      if (typeof v === 'number' && Number.isFinite(v)) lastDreamAt = v
    }
    if (lastDreamAt === undefined) lastDreamAt = await readLegacyLastDreamAt(deps.stateDir, cwd)
    const t = now()
    if (lastDreamAt !== undefined && t - lastDreamAt < cfg.afterMs) return
    const touched = (await listSessionsTouchedSince(deps.stateDir, cwd, lastDreamAt ?? 0))
      .filter((row) => row.id !== sessionId)
    if (!shouldDream(lastDreamAt, t, touched.length, cfg)) return
    if (deps.claims.has(cwd)) return
    deps.claims.add(cwd)
    try {
      const index = await readIndex(roots.ownDir)
      const prepared = await prepareDreamLogs(roots.ownDir, touched, deps.log)
      try {
        if (prepared.logPaths.length > 0) {
          const handle = await deps.launchSubagent({
            prompt: DREAM_PROMPT({ ownDir: roots.ownDir, logPaths: prepared.logPaths, index }),
            systemSection: renderAutoMemorySection({ ownDir: roots.ownDir, index }),
            tools: ['Read', 'Write', 'Edit'],
            extraRoots: {
              write: [roots.ownDir],
              read: [roots.ownDir, ...roots.readRoots],
            },
            model: 'aux',
            label: 'Memory consolidation',
            subagentType: 'dream',
            silentCompletion: true,
          })
          await handle.settled
        }
      } finally {
        await prepared.cleanup()
      }
    } finally {
      try {
        const res = await deps.storage.set('global', key, { lastDreamAt: now() })
        if (!res.ok) deps.log?.warn(`dream state write failed: ${res.error ?? 'unknown'}`)
      } catch (err) {
        deps.log?.warn(`dream state write failed: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        deps.claims.delete(cwd)
      }
    }
  } catch (err) {
    deps.log?.warn(`[${sessionId}] dream skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** One-time best-effort migration of the legacy per-cwd dream-state file into
 *  plugin global storage (per-cwd keys; existing storage entries win). A
 *  storage marker makes the migration one-shot and the legacy file is removed
 *  after a successful pass so a deleted storage key is not re-seeded. */
const LEGACY_MIGRATED_KEY = 'meta:legacy-dream-state-migrated'

export async function migrateLegacyDreamState(deps: {
  stateDir: string
  storage: DreamStorage
}): Promise<void> {
  try {
    const marker = await deps.storage.get('global', LEGACY_MIGRATED_KEY)
    if ('value' in marker && marker.value === true) return
  } catch {
    return
  }
  const file = join(deps.stateDir, 'native-memory', 'dream-state.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  let failed = false
  for (const [cwd, value] of Object.entries(parsed as Record<string, unknown>)) {
    const lastDreamAt = (value as { lastDreamAt?: unknown } | null)?.lastDreamAt
    if (!cwd || typeof lastDreamAt !== 'number' || !Number.isFinite(lastDreamAt)) continue
    const key = dreamStateKey(cwd)
    try {
      const existing = await deps.storage.get('global', key)
      if ('value' in existing && existing.value !== undefined) continue
      const res = await deps.storage.set('global', key, { lastDreamAt })
      if (!res.ok) failed = true
    } catch {
      failed = true
    }
  }
  if (failed) return
  try {
    const marked = await deps.storage.set('global', LEGACY_MIGRATED_KEY, true)
    if (!marked.ok) return
  } catch {
    return
  }
  try {
    await unlink(file)
  } catch {
    // best-effort cleanup; the storage marker already prevents a re-run
  }
}
