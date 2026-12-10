// Bind `ctx.contributions` to the process-wide session-contribution registry.
//
// A plugin declares one or more *families* in
// `contributes.contributionSources`; every source it registers at runtime must
// carry `<pluginId>:<family>:<key>` as its id. The host supplies the trust
// level (always third-party), the collision priority and the kind set from the
// manifest, so a plugin cannot widen what it contributes. Permission is
// asserted at registration AND before every `list()`, matching the memory
// source contract: revoking `agent.contributions` stops the next turn.

import { resolveHostText } from '../../../shared/app-plugins/localized-text.js'
import type { PluginContributionSourceContribution } from '../../../shared/app-plugins/contributions.js'
import type { PermissionChecker } from '../permission-manager.js'
import type { ContributionRegistry } from '../../session-contributions/registry.js'
import type {
  ContributionKind,
  ContributionSource,
  PluginContributionSource,
  SourceDescriptor,
  SourcePayload,
  SourceQuery,
} from '../../../shared/session-contributions/types.js'

const DEFAULT_TIMEOUT_MS = 5_000
const MIN_TIMEOUT_MS = 10
const MAX_TIMEOUT_MS = 10_000
const DEFAULT_PRIORITY = 1000

export interface ContributionsService {
  register(familyId: string, source: PluginContributionSource): { dispose(): void }
  getSessionSelection(sessionId: string): string[] | undefined
  setSessionSelection(sessionId: string, tokens: string[] | undefined): Promise<void>
  /** Selection tokens of the sources this plugin currently contributes. */
  getEnabledTokens(): string[]
  /** Signal that payloads changed without a registration change (a global
   *  enable toggle that reuses the same source object). */
  refresh(): void
  dispose(): void
}

export function createContributionService(opts: {
  pluginId: string
  declared: readonly PluginContributionSourceContribution[]
  registry: ContributionRegistry
  checker: Pick<PermissionChecker, 'assert'>
  sm: {
    get(sessionId: string): { enabledPlugins?: string[] }
    setContributionSelection(sessionId: string, tokens: string[] | undefined): Promise<unknown>
  }
  timeoutMs?: number
}): ContributionsService {
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  )
  const declared = new Map(opts.declared.map((entry) => [entry.id, entry]))
  const registered = new Map<string, { source: PluginContributionSource; unregister: () => void }>()

  const localIdOf = (id: string): string =>
    id.startsWith(`${opts.pluginId}.`) ? id.slice(opts.pluginId.length + 1) : id

  const resolveFamily = (familyId: string): { local: string; entry: PluginContributionSourceContribution } => {
    if (typeof familyId !== 'string' || !familyId) throw new Error('contribution family id is required')
    const local = localIdOf(familyId)
    const entry = declared.get(`${opts.pluginId}.${local}`)
    if (!entry) {
      throw new Error(
        `plugin '${opts.pluginId}' cannot register undeclared contribution family '${familyId}'; ` +
          'declare it in manifest.contributes.contributionSources',
      )
    }
    return { local, entry }
  }

  return {
    register(familyId, source) {
      const { local, entry } = resolveFamily(familyId)
      if (!source || typeof source !== 'object') throw new Error(`contribution source for '${local}' is required`)
      if (typeof source.id !== 'string' || !source.id) throw new Error('contribution source id is required')
      if (typeof source.list !== 'function') throw new Error(`contribution source '${source.id}' needs list()`)
      if (source.selectionKey !== undefined && typeof source.selectionKey !== 'string') {
        throw new Error(`contribution source '${source.id}' selectionKey must be a string`)
      }
      const prefix = `${opts.pluginId}:${local}:`
      if (!source.id.startsWith(prefix) || source.id.length === prefix.length) {
        throw new Error(
          `contribution source id '${source.id}' must be prefixed '${prefix}' so its owner stays attributable`,
        )
      }
      if (registered.has(source.id)) throw new Error(`contribution source '${source.id}' is already registered`)
      opts.checker.assert('agent.contributions')

      const kinds: readonly ContributionKind[] = entry.kinds
      const wrapped: ContributionSource = {
        id: source.id,
        trust: 'third-party',
        priority: entry.priority ?? DEFAULT_PRIORITY,
        kinds,
        ...(source.selectionKey !== undefined ? { selectionKey: source.selectionKey } : {}),
        async list(query: SourceQuery): Promise<SourcePayload> {
          opts.checker.assert('agent.contributions')
          const payload = await withTimeout(
            Promise.resolve().then(() => source.list(query)),
            timeoutMs,
            source.id,
          )
          return sanitisePayload(payload)
        },
        async describe(): Promise<SourceDescriptor> {
          const fallback: SourceDescriptor = {
            name: resolveHostText(entry.title),
            ...(source.selectionKey !== undefined ? { selectionKey: source.selectionKey } : {}),
          }
          if (typeof source.describe !== 'function') return fallback
          try {
            const described = await withTimeout(
              Promise.resolve().then(() => source.describe!()),
              timeoutMs,
              source.id,
            )
            if (!described || typeof described !== 'object') return fallback
            return {
              ...fallback,
              name: typeof described.name === 'string' && described.name.trim() !== ''
                ? described.name
                : fallback.name,
              ...(typeof described.description === 'string' && described.description !== ''
                ? { description: described.description }
                : {}),
              ...(Array.isArray(described.mcpServers)
                ? { mcpServers: described.mcpServers.filter((name): name is string => typeof name === 'string') }
                : {}),
              ...(Array.isArray(described.tags)
                ? { tags: described.tags.filter((tag): tag is string => typeof tag === 'string') }
                : {}),
            }
          } catch {
            // Catalog metadata is best-effort; the source still contributes.
            return fallback
          }
        },
      }
      const unregister = opts.registry.register(wrapped)
      registered.set(source.id, { source, unregister })
      let disposed = false
      return {
        dispose: () => {
          if (disposed) return
          disposed = true
          if (registered.delete(source.id)) unregister()
        },
      }
    },

    getSessionSelection(sessionId) {
      try {
        return opts.sm.get(sessionId).enabledPlugins
      } catch {
        return undefined
      }
    },

    async setSessionSelection(sessionId, tokens) {
      await opts.sm.setContributionSelection(sessionId, tokens)
    },

    getEnabledTokens() {
      const own = new Set<string>()
      for (const { source } of registered.values()) {
        if (source.selectionKey !== undefined) own.add(source.selectionKey)
      }
      return opts.registry.selectionTokens().filter((token) => own.has(token))
    },

    refresh() {
      opts.registry.notify([...registered.keys()])
    },

    dispose() {
      for (const { unregister } of Array.from(registered.values())) unregister()
      registered.clear()
    },
  }
}

/** Reject a hung source without letting it stall turn start. The underlying
 *  promise keeps running (there is no cancellation contract yet); its late
 *  result is dropped by the race. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`contribution source '${label}' timed out after ${ms}ms`))
    }, ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/** Structural gate for plugin-supplied payloads. Item-level coercion stays the
 *  loader's job (the Claude plugin produces the host's own records), but a
 *  malformed container must not reach composition and throw there. */
function sanitisePayload(payload: unknown): SourcePayload {
  if (!payload || typeof payload !== 'object') return { namespace: '' }
  const p = payload as Partial<SourcePayload>
  return {
    namespace: typeof p.namespace === 'string' ? p.namespace : '',
    ...(Array.isArray(p.skills) ? { skills: p.skills } : {}),
    ...(Array.isArray(p.commands) ? { commands: p.commands } : {}),
    ...(Array.isArray(p.agents) ? { agents: p.agents } : {}),
    ...(p.hooks && typeof p.hooks === 'object' && !Array.isArray(p.hooks) ? { hooks: p.hooks } : {}),
    ...(p.mcpServers && typeof p.mcpServers === 'object' && !Array.isArray(p.mcpServers)
      ? { mcpServers: p.mcpServers }
      : {}),
    ...(Array.isArray(p.errors) ? { errors: p.errors } : {}),
  }
}