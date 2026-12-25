// Host memory-loop adapter: connects the native provider's per-session
// `ProviderMemoryLoopPort` seam to the single active App Plugin memory
// provider (`contributes.memoryProvider`).
//
// The host owns what is generic — resolving the active provider, combining its
// roots with the plugin `memoryStores` registry, time-boxing and fail-soft
// callbacks, the host-bound auxiliary model helper, background subagent
// launch + root validation, and the live root view the permission broker
// exempts. The provider plugin owns all memory policy and storage.

import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { callAnthropicMessages, type AuxLlmTarget } from '../anthropic-api.js'
import { createLogger } from '../log.js'
import type { UsageAuxReading } from '../../shared/usage.js'
import type { MemoryExternalStore } from '../../shared/memory-store.js'
import type {
  PluginMemoryProviderHandler,
  PluginMemoryProviderRootsView,
  PluginMemoryProviderSubagentHandle,
  PluginMemoryProviderSubagentRequest,
} from '../../shared/app-plugins/memory-provider.js'
import type { MemoryProviderEntry, MemoryProviderRegistry } from './registry.js'
import type { MemoryStoreRegistry } from '../memory-stores/registry.js'
import { nativeSessionsDir } from '../providers/native/session-log/paths.js'
import type {
  ProviderBackgroundAgentHandle,
  ProviderBackgroundAgentRequest,
  ProviderMemoryLoopPort,
} from '../providers/types.js'

const log = createLogger('memory-loop-host')

/** Time budget for the provider's root resolution (spawn / settings write). */
export const MEMORY_RESOLVE_TIMEOUT_MS = 5000
/** Time budget for one prompt-section / recall / aux callback. */
export const MEMORY_CALLBACK_TIMEOUT_MS = 2000

/** Tools a memory-provider consolidation subagent may request. Anything else
 *  (shells, web, MCP, Agent, skills) is refused; the native core further
 *  filters the list against the session's nested tool set. */
const ALLOWED_SUBAGENT_TOOLS = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'LS'])

function isAtOrBelow(dir: string, base: string): boolean {
  const d = process.platform === 'win32' ? dir.toLowerCase() : dir
  const b = process.platform === 'win32' ? base.toLowerCase() : base
  return d === b || d.startsWith(b.endsWith(sep) ? b : b + sep)
}

function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** realpath of the nearest existing ancestor, with the not-yet-existing tail
 *  re-appended lexically (the memory-permission precedent). Fails closed on a
 *  dangling symlink/junction. */
async function realpathNearestExisting(p: string): Promise<string> {
  const tail: string[] = []
  let current = p
  for (;;) {
    try {
      const real = await realpath(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch (err) {
      if (!isAbsent(err)) throw err
      let isLink = false
      try {
        isLink = (await lstat(current)).isSymbolicLink()
      } catch (lerr) {
        if (!isAbsent(lerr)) throw lerr
      }
      if (isLink) throw new Error(`memory path traverses a dangling symlink: ${current}`)
      const up = dirname(current)
      if (up === current) throw err
      tail.push(basename(current))
      current = up
    }
  }
}

async function pathContainedIn(candidate: string, base: string): Promise<boolean> {
  const c = resolve(candidate)
  const b = resolve(base)
  if (!isAtOrBelow(c, b)) return false
  try {
    const [rc, rb] = await Promise.all([realpathNearestExisting(c), realpathNearestExisting(b)])
    return isAtOrBelow(rc, rb)
  } catch {
    return false
  }
}

/** Run `fn` with a deadline — the derived signal aborts on the parent abort or
 *  the timeout, and the race rejects even if the provider ignores the signal. */
function runWithDeadline<T>(
  parent: AbortSignal | undefined,
  ms: number,
  fn: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onParent: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => {
      controller.abort()
      reject(new Error('memory provider deadline exceeded'))
    }
    if (parent?.aborted) fail()
    else if (parent) {
      onParent = fail
      parent.addEventListener('abort', onParent, { once: true })
    }
    timer = setTimeout(fail, ms)
  })
  return Promise.race([Promise.resolve().then(() => fn(controller.signal)), aborted]).finally(() => {
    clearTimeout(timer)
    if (parent && onParent) parent.removeEventListener('abort', onParent)
  })
}

export interface MemoryLoopHostDeps {
  registry: MemoryProviderRegistry
  stores: MemoryStoreRegistry
  stateDir: string
  /** Effective session settings for one plugin (schema defaults + explicit). */
  effectiveSettings: (sessionId: string, pluginId: string) => Record<string, unknown>
  /** Plugin configuration values (`contributes.configuration`). */
  pluginConfig: (pluginId: string) => Promise<Record<string, unknown>>
  /** Session auxiliary model target (profile recapModel fallback session model). */
  auxTargetFor: (sessionId: string) => AuxLlmTarget | undefined
  /** Records auxiliary usage in the session's memoryRecall bucket. */
  recordAuxUsage: (sessionId: string, usage: UsageAuxReading, model: string) => void
  /** Launch a background nested agent in the live session (validated by host). */
  launchAgent: (sessionId: string, req: ProviderBackgroundAgentRequest) => Promise<ProviderBackgroundAgentHandle>
}

export interface MemoryLoopAccessRoots {
  own: string
  read: string[]
}

export interface SessionMemoryLoop {
  port: ProviderMemoryLoopPort
  /** Live broker exemption roots (write = own, read = own + external + readRoots).
   *  Null when disabled, shadowed away, or the permission is revoked. */
  accessRoots(): MemoryLoopAccessRoots | null
  /** Re-resolve with candidate settings; throws when the provider rejects them.
   *  Called before a session-settings write persists (400 on throw). */
  validateSettings(settings: Record<string, unknown>): Promise<void>
}

export interface MemoryLoopSessionInput {
  sessionId: string
  cwd: () => string
  /** Effective settings source override (captured at spawn so the initial
   *  resolve sees the fresh session record before it enters the live map). */
  settingsFor?: (pluginId: string) => Record<string, unknown>
}

interface ResolvedState {
  /** The registry entry the roots were resolved for. Compared by identity so
   *  a reload/re-register with the same providerId invalidates stale roots. */
  entry: MemoryProviderEntry
  roots: PluginMemoryProviderRootsView | null
}

export class MemoryLoopHost {
  private readonly deps: MemoryLoopHostDeps

  constructor(deps: MemoryLoopHostDeps) {
    this.deps = deps
  }

  /** Plugin id of the currently active (permission-allowed) memory provider. */
  activePluginId(): string | undefined {
    const entry = this.deps.registry.active()
    if (!entry) return undefined
    try {
      entry.assertAllowed()
    } catch {
      return undefined
    }
    return entry.pluginId
  }

  createSessionLoop(input: MemoryLoopSessionInput): SessionMemoryLoop {
    const { sessionId, cwd } = input
    const deps = this.deps
    /** Host-held in-memory state per live session (not persisted, fresh on
     *  resume/clear/fork, preserved across in-place compact). */
    const state: Record<string, unknown> = {}
    let resolved: ResolvedState | null = null
    let refreshing: Promise<void> | null = null
    /** Monotonic token for resolve attempts: a stale in-flight resolve never
     *  overwrites roots from a newer settings validation / cwd re-seed. */
    let resolveToken = 0
    /** Last denied entry already warned about, so sync roots probes from the
     *  broker / context reads do not log once per tool call while revoked. */
    let warnedDeniedEntry: MemoryProviderEntry | null = null

    const activeEntry = (): MemoryProviderEntry | null => {
      const entry = deps.registry.active()
      if (!entry) {
        warnedDeniedEntry = null
        return null
      }
      try {
        entry.assertAllowed()
      } catch (err) {
        if (warnedDeniedEntry !== entry) {
          warnedDeniedEntry = entry
          log.warn(`[${sessionId}] memory provider ${entry.providerId} not allowed: ${err instanceof Error ? err.message : String(err)}`)
        }
        return null
      }
      warnedDeniedEntry = null
      return entry
    }

    /** True only while `entry` is still the registered active provider (a
     *  deactivate/reload disposes its lease and replaces the entry). */
    const isCurrentEntry = (entry: MemoryProviderEntry): boolean => activeEntry() === entry

    const settingsFor = (entry: MemoryProviderEntry): Record<string, unknown> =>
      input.settingsFor ? input.settingsFor(entry.pluginId) : deps.effectiveSettings(sessionId, entry.pluginId)

    const resolveRoots = async (
      entry: MemoryProviderEntry,
      settings: Record<string, unknown>,
    ): Promise<PluginMemoryProviderRootsView | null> => {
      const cwdNow = cwd()
      if (!cwdNow) return null
      const registeredStores = deps.stores.resolve(cwdNow) as MemoryExternalStore[]
      const sessionLogsDir = nativeSessionsDir(deps.stateDir)
      const handler: PluginMemoryProviderHandler = entry.handler
      const raw = await runWithDeadline(undefined, MEMORY_RESOLVE_TIMEOUT_MS, () =>
        handler.resolve({
          sessionId,
          cwd: cwdNow,
          settings,
          externalStores: registeredStores,
          sessionLogsDir,
        }),
      )
      if (raw == null) return null
      if (typeof raw !== 'object') throw new Error('memory provider resolve() must return roots or null')
      const ownDirRaw = (raw as { ownDir?: unknown }).ownDir
      if (typeof ownDirRaw !== 'string' || ownDirRaw.trim() === '' || !isAbsolute(ownDirRaw)) {
        throw new Error('memory provider resolve() must return an absolute ownDir')
      }
      const ownDir = resolve(ownDirRaw)
      for (const store of registeredStores) {
        if (await pathContainedIn(ownDir, store.dir)) {
          throw new Error('memory provider ownDir must not be inside a read-only memory store')
        }
      }
      // Only existing directories surface as external read-only stores (the
      // pre-plugin host port stat-filtered them the same way).
      const externalStores: MemoryExternalStore[] = []
      for (const store of registeredStores) {
        try {
          if ((await stat(store.dir)).isDirectory()) externalStores.push(store)
        } catch (err) {
          if (!isAbsent(err)) throw err
        }
      }
      const readRootsRaw = (raw as { readRoots?: unknown }).readRoots
      let readRoots: string[] = []
      if (readRootsRaw !== undefined) {
        if (
          !Array.isArray(readRootsRaw) ||
          readRootsRaw.some((r) => typeof r !== 'string' || r.trim() === '' || !isAbsolute(r))
        ) {
          throw new Error('memory provider resolve() readRoots must be absolute directory paths')
        }
        readRoots = (readRootsRaw as string[]).map((r) => resolve(r))
      }
      return { ownDir, externalStores, readRoots }
    }

    const resolveInto = async (entry: MemoryProviderEntry, settings: Record<string, unknown>): Promise<ResolvedState | null> => {
      const token = ++resolveToken
      try {
        const roots = await resolveRoots(entry, settings)
        if (token === resolveToken) resolved = { entry, roots }
      } catch (err) {
        log.warn(`[${sessionId}] memory provider resolve failed: ${err instanceof Error ? err.message : String(err)}`)
        if (token === resolveToken) resolved = { entry, roots: null }
      }
      return resolved
    }

    /** Kick a background re-resolve when the active provider changed under a
     *  live session; sync callers fail closed to null until it settles. */
    const kickRefresh = (entry: MemoryProviderEntry): void => {
      if (refreshing) return
      refreshing = resolveInto(entry, settingsFor(entry)).then(
        () => undefined,
        () => undefined,
      ).finally(() => {
        refreshing = null
      })
    }

    /** Current usable root view for sync consumers (core roots(), broker). */
    const usable = (): { entry: MemoryProviderEntry; roots: PluginMemoryProviderRootsView } | null => {
      const entry = activeEntry()
      if (!entry) return null
      if (!resolved || resolved.entry !== entry) {
        kickRefresh(entry)
        return null
      }
      if (!resolved.roots) return null
      return { entry, roots: resolved.roots }
    }

    /** Async callbacks wait for a re-resolve when the active provider changed. */
    const ensureUsable = async (): Promise<{ entry: MemoryProviderEntry; roots: PluginMemoryProviderRootsView } | null> => {
      const entry = activeEntry()
      if (!entry) return null
      if (!resolved || resolved.entry !== entry) {
        if (refreshing) await refreshing
        if (!resolved || resolved.entry !== entry) await resolveInto(entry, settingsFor(entry))
        const current = activeEntry()
        if (!current || current !== entry) return null
      }
      if (!resolved || resolved.entry !== entry || !resolved.roots) return null
      return { entry, roots: resolved.roots }
    }

    const auxFor = (entry: MemoryProviderEntry) => ({
      request: async (req: {
        purpose: string
        system: string
        userContent: string
        maxTokens?: number
        signal?: AbortSignal
      }): Promise<string> => {
        entry.assertAllowed()
        if (!isCurrentEntry(entry)) throw new Error('memory provider is no longer active')
        const target = deps.auxTargetFor(sessionId)
        if (!target || !target.model) throw new Error(`no auxiliary model for session ${sessionId}`)
        const deadline = AbortSignal.timeout(MEMORY_CALLBACK_TIMEOUT_MS)
        const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline
        return callAnthropicMessages({
          model: target.model,
          system: req.system,
          userContent: req.userContent,
          maxTokens: req.maxTokens ?? 1024,
          temperature: 0,
          caller: req.purpose || 'memory_recall_select',
          target,
          signal,
          onUsage: (usage, usedModel) => deps.recordAuxUsage(sessionId, usage, usedModel),
        })
      },
    })

    const validateSubagentRequest = async (
      roots: PluginMemoryProviderRootsView,
      req: PluginMemoryProviderSubagentRequest,
    ): Promise<ProviderBackgroundAgentRequest> => {
      if (!req || typeof req !== 'object') throw new Error('subagent request must be an object')
      if (typeof req.prompt !== 'string' || req.prompt.trim() === '') {
        throw new Error('subagent prompt is required')
      }
      if (typeof req.label !== 'string' || req.label.trim() === '') {
        throw new Error('subagent label is required')
      }
      if (req.systemSection !== undefined && typeof req.systemSection !== 'string') {
        throw new Error('subagent systemSection must be a string')
      }
      if (req.subagentType !== undefined && typeof req.subagentType !== 'string') {
        throw new Error('subagent subagentType must be a string')
      }
      if (req.silentCompletion !== undefined && typeof req.silentCompletion !== 'boolean') {
        throw new Error('subagent silentCompletion must be a boolean')
      }
      if (req.model !== undefined && req.model !== 'session' && req.model !== 'aux') {
        throw new Error("subagent model must be 'session' or 'aux'")
      }
      if (!Array.isArray(req.tools) || req.tools.length === 0) {
        throw new Error('subagent tools must be a non-empty allowlist')
      }
      const tools: string[] = []
      for (const tool of req.tools) {
        if (typeof tool !== 'string' || !ALLOWED_SUBAGENT_TOOLS.has(tool)) {
          throw new Error(`subagent tool '${String(tool)}' is not allowed`)
        }
        if (!tools.includes(tool)) tools.push(tool)
      }
      const readBases = [
        roots.ownDir,
        ...roots.externalStores.map((store) => store.dir),
        ...roots.readRoots,
      ]
      const rawWrite = req.extraRoots?.write
      const rawRead = req.extraRoots?.read
      if (rawWrite !== undefined && !Array.isArray(rawWrite)) throw new Error('subagent extraRoots.write must be an array')
      if (rawRead !== undefined && !Array.isArray(rawRead)) throw new Error('subagent extraRoots.read must be an array')
      const writeRoots: string[] = []
      for (const raw of rawWrite ?? [roots.ownDir]) {
        if (typeof raw !== 'string' || raw.trim() === '' || !isAbsolute(raw)) {
          throw new Error('subagent write roots must be absolute paths')
        }
        if (!(await pathContainedIn(raw, roots.ownDir))) {
          throw new Error('subagent write roots must stay inside the provider ownDir')
        }
        writeRoots.push(resolve(raw))
      }
      const readRoots: string[] = []
      for (const raw of rawRead ?? [roots.ownDir]) {
        if (typeof raw !== 'string' || raw.trim() === '' || !isAbsolute(raw)) {
          throw new Error('subagent read roots must be absolute paths')
        }
        let ok = false
        for (const base of readBases) {
          if (await pathContainedIn(raw, base)) {
            ok = true
            break
          }
        }
        if (!ok) throw new Error('subagent read roots must stay inside the provider roots')
        readRoots.push(resolve(raw))
      }
      return {
        prompt: req.prompt,
        ...(req.systemSection !== undefined ? { systemSection: req.systemSection } : {}),
        tools,
        extraRoots: { write: writeRoots, read: readRoots },
        model: req.model ?? 'session',
        label: req.label,
        ...(req.subagentType !== undefined ? { subagentType: req.subagentType } : {}),
        silentCompletion: req.silentCompletion ?? true,
        usageCaller: 'dream',
      }
    }

    const launchSubagent = async (
      entry: MemoryProviderEntry,
      roots: PluginMemoryProviderRootsView,
      req: PluginMemoryProviderSubagentRequest,
    ): Promise<PluginMemoryProviderSubagentHandle> => {
      entry.assertAllowed()
      if (!isCurrentEntry(entry)) throw new Error('memory provider is no longer active')
      const validated = await validateSubagentRequest(roots, req)
      if (!isCurrentEntry(entry)) throw new Error('memory provider is no longer active')
      const handle = await deps.launchAgent(sessionId, validated)
      return { runId: handle.runId, settled: handle.settled }
    }

    const port: ProviderMemoryLoopPort = {
      async ready(): Promise<void> {
        const entry = activeEntry()
        if (!entry) {
          resolved = null
          return
        }
        await resolveInto(entry, settingsFor(entry))
      },

      roots(): { ownDir: string; external: MemoryExternalStore[] } | null {
        const current = usable()
        if (!current) return null
        return { ownDir: current.roots.ownDir, external: current.roots.externalStores }
      },

      async section(signal: AbortSignal): Promise<string | null> {
        const current = await ensureUsable()
        if (!current) return null
        const { entry, roots } = current
        try {
          const out = await runWithDeadline(signal, MEMORY_CALLBACK_TIMEOUT_MS, (deadline) =>
            entry.handler.section({
              sessionId,
              cwd: cwd(),
              settings: settingsFor(entry),
              roots,
              state,
              signal: deadline,
            }),
          )
          if (!isCurrentEntry(entry)) return null
          return typeof out === 'string' ? out : null
        } catch (err) {
          log.warn(`[${sessionId}] memory section skipped: ${err instanceof Error ? err.message : String(err)}`)
          return null
        }
      },

      async recall(input): Promise<{ text: string; entries: Array<{ path: string }> } | null> {
        const current = await ensureUsable()
        if (!current) return null
        const { entry, roots } = current
        try {
          const out = await runWithDeadline(input.signal, MEMORY_CALLBACK_TIMEOUT_MS, (deadline) =>
            entry.handler.recall({
              sessionId,
              cwd: cwd(),
              settings: settingsFor(entry),
              roots,
              state,
              queryText: input.queryText,
              readPaths: input.readPaths,
              aux: auxFor(entry),
              signal: deadline,
            }),
          )
          if (!isCurrentEntry(entry)) return null
          if (!out || typeof out !== 'object') return null
          const text = (out as { text?: unknown }).text
          if (typeof text !== 'string' || text === '') return null
          const entriesRaw = (out as { entries?: unknown }).entries
          if (!Array.isArray(entriesRaw)) throw new Error('recall() entries must be an array')
          const entries: Array<{ path: string }> = []
          for (const item of entriesRaw) {
            const path = item && typeof item === 'object' ? (item as { path?: unknown }).path : undefined
            if (typeof path !== 'string' || path === '') {
              throw new Error('recall() entries must carry a string path')
            }
            entries.push({ path })
          }
          return { text, entries }
        } catch (err) {
          log.warn(`[${sessionId}] memory recall skipped: ${err instanceof Error ? err.message : String(err)}`)
          return null
        }
      },

      turnSettled(): void {
        void (async () => {
          const current = await ensureUsable()
          if (!current) return
          const { entry, roots } = current
          let config: Record<string, unknown> = {}
          try {
            config = await deps.pluginConfig(entry.pluginId)
          } catch {
            // config is advisory; provider falls back to its own defaults
          }
          try {
            entry.assertAllowed()
            if (!isCurrentEntry(entry)) return
            const ret = entry.handler.turnEnd({
              sessionId,
              cwd: cwd(),
              settings: settingsFor(entry),
              roots,
              state,
              config,
              launchSubagent: (req) => launchSubagent(entry, roots, req),
            })
            if (ret && typeof (ret as Promise<void>).then === 'function') {
              void Promise.resolve(ret).catch((err) => {
                log.warn(`[${sessionId}] memory turn-end failed: ${err instanceof Error ? err.message : String(err)}`)
              })
            }
          } catch (err) {
            log.warn(`[${sessionId}] memory turn-end skipped: ${err instanceof Error ? err.message : String(err)}`)
          }
        })().catch((err) => {
          log.warn(`[${sessionId}] memory turn-end skipped: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
    }

    return {
      port,
      accessRoots(): MemoryLoopAccessRoots | null {
        const current = usable()
        if (!current) return null
        const { ownDir, externalStores, readRoots } = current.roots
        const read = [ownDir, ...externalStores.map((store) => store.dir), ...readRoots]
        return { own: ownDir, read: [...new Set(read)] }
      },
      async validateSettings(settings: Record<string, unknown>): Promise<void> {
        const entry = activeEntry()
        if (!entry) throw new Error('no active memory provider')
        const token = ++resolveToken
        const roots = await resolveRoots(entry, settings)
        if (token === resolveToken) resolved = { entry, roots }
      },
    }
  }
}
