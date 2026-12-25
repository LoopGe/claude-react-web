// Memory plugin — runtime v2 service half.
//
// Owns the session auto-memory loop: writable store/index, the `# Memory`
// prompt section, turn-start recall (lexical prefilter + aux selection), and
// turn-end dream consolidation. Registered as the active memory provider via
// `ctx.memoryProvider`; the audit panel reads through the `sessionRpc` command.

import { stat } from 'node:fs/promises'
import type { PluginCtx } from '../../../packages/plugin-api/src/types.js'
import type { PluginCommandContext, SessionCommandContext } from '../../../shared/app-plugins/command-context.js'
import type { PluginCommandResult } from '../../../shared/app-plugins/command-result.js'
import type {
  PluginMemoryProviderExternalStore,
  PluginMemoryProviderHandler,
  PluginMemoryProviderRootsView,
} from '../../../shared/app-plugins/memory-provider.js'
import { migrateLegacyDreamState, runDreamTurn } from './dream.js'
import { RECALL_DEADLINE_MS, recallStateOf, runRecall } from './recall.js'
import { renderAutoMemorySection } from './section.js'
import {
  buildStoreSnapshot,
  computeOwnDir,
  listCandidates,
  memoryDirectoryOverride,
  memorySettingEnabled,
  readAuditFile,
  readIndex,
  resolveOwnRoot,
} from './store.js'

let ctx: PluginCtx
const claims = new Set<string>()
/** Last validated roots per session (updated by `resolve`); the audit RPC
 *  reuses them so it sees the same external read-only stores. */
const rootsCache = new Map<string, PluginMemoryProviderRootsView>()

function dataResult(context: PluginCommandContext, data: unknown, level: 'info' | 'error' = 'info'): PluginCommandResult {
  return {
    type: 'notification',
    invocationId: context.invocationId,
    level,
    content: { kind: 'text', text: JSON.stringify(data) },
  }
}

function errorResult(context: PluginCommandContext, err: unknown): PluginCommandResult {
  return dataResult(context, { error: err instanceof Error ? err.message : String(err) }, 'error')
}

function withDeadline(signal: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), RECALL_DEADLINE_MS)
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    },
  }
}

const ROOTS_CACHE_MAX = 128
function cacheRoots(sessionId: string, roots: PluginMemoryProviderRootsView): void {
  rootsCache.delete(sessionId)
  rootsCache.set(sessionId, roots)
  if (rootsCache.size > ROOTS_CACHE_MAX) {
    const oldest = rootsCache.keys().next().value
    if (oldest !== undefined) rootsCache.delete(oldest)
  }
}

const handler: PluginMemoryProviderHandler = {
  async resolve(input) {
    const override = memoryDirectoryOverride(input.settings)
    const registeredStores = input.externalStores as PluginMemoryProviderExternalStore[]
    // Validate/create the root even when the feature is off (the native seed
    // validated overrides regardless of the switch). The write-isolation guard
    // covers every registered store, including ones whose dir does not exist.
    const ownDir = await resolveOwnRoot(
      ctx.paths.stateDir,
      input.cwd,
      override,
      registeredStores.map((store) => store.dir),
    )
    const readRoots = input.sessionLogsDir ? [input.sessionLogsDir] : []
    // The audit surface only lists existing read-only stores (parity with the
    // host's filtered provider roots view).
    const externalStores: PluginMemoryProviderExternalStore[] = []
    for (const store of registeredStores) {
      try {
        if ((await stat(store.dir)).isDirectory()) externalStores.push(store)
      } catch {
        // absent or unreadable store: omit from the audit listing
      }
    }
    // Cache even while disabled: the audit RPC (a separate panel surface)
    // still lists the own store and the read-only external stores, while the
    // host receives null (no prompt/recall/turn-end/root exemption).
    cacheRoots(input.sessionId, { ownDir, externalStores, readRoots })
    if (!memorySettingEnabled(input.settings)) return null
    return { ownDir, readRoots }
  },

  async section(input) {
    if (!memorySettingEnabled(input.settings)) return null
    const roots = input.roots
    const cached = input.state.indexSnapshot as { ownDir?: unknown; index?: unknown } | undefined
    if (
      cached &&
      cached.ownDir === roots.ownDir &&
      (typeof cached.index === 'string' || cached.index === null)
    ) {
      return renderAutoMemorySection({ ownDir: roots.ownDir, index: cached.index })
    }
    const index = await readIndex(roots.ownDir)
    input.state.indexSnapshot = { ownDir: roots.ownDir, index }
    return renderAutoMemorySection({ ownDir: roots.ownDir, index })
  },

  async recall(input) {
    if (!memorySettingEnabled(input.settings)) return null
    try {
      const index = await readIndex(input.roots.ownDir)
      input.state.indexSnapshot = { ownDir: input.roots.ownDir, index }
      const state = recallStateOf(input.state)
      const dirs = [input.roots.ownDir, ...input.roots.externalStores.map((store) => store.dir)]
      const deadline = withDeadline(input.signal)
      try {
        return await runRecall({
          dirs,
          queryText: input.queryText,
          readPaths: input.readPaths,
          state,
          listCandidates,
          aux: (req) => input.aux.request({ ...req, signal: deadline.signal }),
          signal: deadline.signal,
        })
      } finally {
        deadline.dispose()
      }
    } catch (err) {
      ctx.log.warn(`recall skipped: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  },

  turnEnd(input) {
    void (async () => {
      await runDreamTurn({
        stateDir: ctx.paths.stateDir,
        cwd: input.cwd,
        sessionId: input.sessionId,
        settings: input.settings,
        roots: input.roots,
        state: input.state,
        config: input.config ?? {},
        claims,
        storage: ctx.storage,
        launchSubagent: input.launchSubagent,
        log: ctx.log,
      })
    })().catch((err) => {
      ctx.log.warn(`dream turn failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  },
}

async function runAuditRpc(context: PluginCommandContext): Promise<PluginCommandResult> {
  if (context.source !== 'session') return errorResult(context, new Error('memory rpc requires a session context'))
  const sessionContext = context as SessionCommandContext & { op?: unknown; params?: unknown }
  const op = sessionContext.op
  const params = sessionContext.params && typeof sessionContext.params === 'object' && !Array.isArray(sessionContext.params)
    ? sessionContext.params as Record<string, unknown>
    : {}
  const settings = sessionContext.sessionSettings ?? {}
  try {
    const cached = rootsCache.get(sessionContext.sessionId)
    const externalStores = cached?.externalStores ?? []
    const ownDir = computeOwnDir(
      ctx.paths.stateDir,
      sessionContext.session.cwd,
      memoryDirectoryOverride(settings),
      externalStores.map((store) => store.dir),
    )
    const roots = { ownDir, externalStores }
    if (op === 'audit') {
      return dataResult(context, await buildStoreSnapshot(roots))
    }
    if (op === 'file') {
      const source = params.source
      const name = params.name
      if (typeof source !== 'string' || typeof name !== 'string' || source.trim() === '' || name === '') {
        return errorResult(context, new Error('source and name are required'))
      }
      return dataResult(context, await readAuditFile(roots, source, name))
    }
    return errorResult(context, new Error(`unknown op: ${String(op)}`))
  } catch (err) {
    return errorResult(context, err)
  }
}

export default {
  async activate(context: PluginCtx): Promise<void> {
    ctx = context
    const lease = ctx.memoryProvider.register('auto-memory', handler)
    ctx.effect(() => () => {
      lease.dispose()
      rootsCache.clear()
      claims.clear()
    }, 'memory-provider')
    ctx.commands.register('rpc', runAuditRpc)
    await migrateLegacyDreamState({ stateDir: ctx.paths.stateDir, storage: ctx.storage })
  },
}
