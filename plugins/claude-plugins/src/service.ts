// Claude compatibility — runtime v2 service half for `claude-plugins`.
//
// Owns the three Claude compatibility surfaces behind independent configuration
// switches: the git-repo marketplace store (the legacy
// `<stateDir>/marketplaces.json` and its clone caches) with one session
// contribution source per globally enabled plugin, its marketplace management
// surface and agent-facing `marketplace-tools`; the Claude CLI transcript
// importer; and the CLAUDE.md memory source plus the read-only Claude project
// auto-memory store.

import type { PluginCtx } from '../../../packages/plugin-api/src/types.js'
import type { PluginCommandContext } from '../../../shared/app-plugins/command-context.js'
import type { PluginCommandResult } from '../../../shared/app-plugins/command-result.js'
import { claudeCliTranscriptHandler } from './adoption.js'
import { registerClaudeMemory } from './memory.js'
import { MpStore } from './store.js'
import { createClaudeMarketplaceSource } from './source.js'
import {
  addMarketplaceByUrl,
  checkMarketplaceUpdates,
  listMarketplacePlugins,
  listMarketplaces,
  refreshMarketplace,
  removeMarketplace,
  setMarketplacePluginEnabled,
  toMpListItem,
} from './ops.js'
import { buildMarketplaceTools, MARKETPLACE_TOOLS_SERVER_NAME } from './tools.js'
import { withMarketplaceOpsLock } from './locks.js'
import { createLogger } from '../../../server/log.js'

const log = createLogger('claude-plugins')
const SYNC_INTERVAL_MS = 2_000

/** Configuration keys declared in the plugin manifest. */
const FEATURE_CONFIG_KEYS = {
  marketplace: 'claude-plugins.claude-react-web.marketplace',
  adoption: 'claude-plugins.claude-react-web.adoption',
  memory: 'claude-plugins.claude-react-web.memory',
} as const

interface FeatureFlags {
  marketplace: boolean
  adoption: boolean
  memory: boolean
}

type Lease = { dispose(): void }

let ctx: PluginCtx
let store: MpStore
let features: FeatureFlags = { marketplace: true, adoption: true, memory: true }
const sourceLeases = new Map<string, Lease>()
let toolLease: Lease | null = null
let transcriptLease: Lease | null = null
let memoryLease: Lease | null = null

type Params = Record<string, unknown>

function paramsOf(context: PluginCommandContext): Params {
  const value = (context as { params?: unknown }).params
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Params)
    : {}
}

function dataResult(context: PluginCommandContext, data: unknown, level: 'info' | 'success' | 'error' = 'info'): PluginCommandResult {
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

function command(
  fn: (params: Params, context: PluginCommandContext) => Promise<unknown>,
) {
  return async (context: PluginCommandContext): Promise<PluginCommandResult> => {
    try {
      return dataResult(context, await fn(paramsOf(context), context))
    } catch (err) {
      return errorResult(context, err)
    }
  }
}

function requireString(params: Params, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} is required`)
  return value.trim()
}

function requireMarketplace(): void {
  if (!features.marketplace) throw new Error('Marketplace compatibility is turned off in plugin settings')
}

async function readFeatures(): Promise<FeatureFlags> {
  const config = await ctx.config.get()
  return {
    marketplace: config[FEATURE_CONFIG_KEYS.marketplace] !== false,
    adoption: config[FEATURE_CONFIG_KEYS.adoption] !== false,
    memory: config[FEATURE_CONFIG_KEYS.memory] !== false,
  }
}

/** Keep the contribution registry in lockstep with the store's globally
 *  enabled set: one source per enabled plugin, disposed when the entry goes
 *  away. Disabled marketplace compatibility clears every source. */
function syncSources(): void {
  if (!features.marketplace) {
    disposeSources()
    ctx.contributions.refresh()
    return
  }
  const enabled = new Map(store.getEnabledPluginEntries().map((entry) => [entry.key, entry]))
  for (const [key, lease] of Array.from(sourceLeases)) {
    if (enabled.has(key)) continue
    lease.dispose()
    sourceLeases.delete(key)
  }
  for (const entry of enabled.values()) {
    if (sourceLeases.has(entry.key)) continue
    sourceLeases.set(entry.key, ctx.contributions.register(
      'marketplace',
      createClaudeMarketplaceSource(store, entry, ctx.pluginId),
    ))
  }
  ctx.contributions.refresh()
}

function disposeSources(): void {
  for (const lease of sourceLeases.values()) lease.dispose()
  sourceLeases.clear()
}

function registerMarketplaceTools(): { dispose(): void } {
  return ctx.tools.register(MARKETPLACE_TOOLS_SERVER_NAME, {
    tools: buildMarketplaceTools({
      list: () => listMarketplaces(store),
      plugins: (id) => listMarketplacePlugins(store, id),
      add: async (url, ref) => {
        const { entry, warnings } = await addMarketplaceByUrl(store, { url, ...(ref !== undefined ? { ref } : {}) })
        syncSources()
        return { id: entry.id, displayName: entry.displayName, plugins: listMarketplacePlugins(store, entry.id), warnings }
      },
      checkUpdates: () => checkMarketplaceUpdates(store),
      setPluginEnabled: async (id, plugin, enabled) => {
        const item = await setMarketplacePluginEnabled(store, id, plugin, enabled)
        syncSources()
        return item
      },
      remove: async (id) => {
        await removeMarketplace(store, id)
        syncSources()
      },
    }, { z: ctx.tools.z, defineTool: ctx.tools.defineTool }),
  })
}

function syncLease(current: Lease | null, enabled: boolean, acquire: () => Lease): Lease | null {
  if (enabled) return current ?? acquire()
  current?.dispose()
  return null
}

function syncMarketplaceSurface(): void {
  toolLease = syncLease(toolLease, features.marketplace, registerMarketplaceTools)
  syncSources()
}

function syncTranscript(): void {
  transcriptLease = syncLease(transcriptLease, features.adoption,
    () => ctx.transcripts.register('claude-cli', claudeCliTranscriptHandler))
}

function syncMemory(): void {
  memoryLease = syncLease(memoryLease, features.memory, () => registerClaudeMemory(ctx))
}

function applyFeatures(next: FeatureFlags): void {
  const prev = features
  features = next
  if (prev.marketplace !== next.marketplace) syncMarketplaceSurface()
  if (prev.adoption !== next.adoption) syncTranscript()
  if (prev.memory !== next.memory) syncMemory()
}

async function loadStore(): Promise<void> {
  store = new MpStore({ stateDir: ctx.paths.stateDir })
  await store.load()
}

function disposeFeatureLeases(): void {
  for (const lease of [toolLease, transcriptLease, memoryLease]) lease?.dispose()
  toolLease = null
  transcriptLease = null
  memoryLease = null
  disposeSources()
}

/** Adopt entries and enable flags the other host wrote. Refreshed entries
 *  re-register their contribution source; enabled-only changes still need a
 *  source sync. */
async function syncFromDisk(): Promise<void> {
  const diff = await store.syncFromDisk()
  const enabledChanged = await store.syncEnabledFromDisk()
  const changed = new Set<string>([
    ...diff.created.map((entry) => entry.id),
    ...diff.updated.map((update) => update.next.id),
    ...diff.removed,
  ])
  if (changed.size > 0) {
    for (const [key, lease] of Array.from(sourceLeases)) {
      const at = key.lastIndexOf('@')
      if (at > 0 && changed.has(key.slice(at + 1))) {
        lease.dispose()
        sourceLeases.delete(key)
      }
    }
  }
  if (changed.size > 0 || enabledChanged) syncSources()
}

/** One timer tick: pick up config edits from the shared config file (the
 *  other host writes it without a local runtime reload), then sync the
 *  marketplace store while compatibility is enabled. */
async function syncTick(): Promise<void> {
  if (ctx.signal.aborted) return
  const next = await readFeatures()
  if (ctx.signal.aborted) return
  applyFeatures(next)
  if (features.marketplace) await syncFromDisk()
}

export default {
  async activate(context: PluginCtx): Promise<void> {
    ctx = context
    ctx.effect(() => () => disposeFeatureLeases(), 'feature-leases')
    features = await readFeatures()
    await loadStore()
    syncMarketplaceSurface()
    syncTranscript()
    syncMemory()

    ctx.commands.register('list', command(async () => (
      features.marketplace
        ? { marketplaces: listMarketplaces(store) }
        : { marketplaces: [], disabled: true }
    )))
    ctx.commands.register('plugins', command(async (params) => {
      requireMarketplace()
      return { plugins: listMarketplacePlugins(store, requireString(params, 'id')) }
    }))
    ctx.commands.register('check-updates', command(async () => {
      requireMarketplace()
      return { updates: await checkMarketplaceUpdates(store) }
    }))
    ctx.commands.register('add', command(async (params) => {
      requireMarketplace()
      const { entry, warnings } = await addMarketplaceByUrl(store, {
        url: requireString(params, 'url'),
        ...(typeof params.ref === 'string' && params.ref.trim() !== '' ? { ref: params.ref.trim() } : {}),
      })
      syncSources()
      return { entry: toMpListItem(entry, store), warnings }
    }))
    ctx.commands.register('refresh', command(async (params) => {
      requireMarketplace()
      const result = await refreshMarketplace(store, requireString(params, 'id'))
      syncSources()
      return { entry: toMpListItem(result.entry, store), updated: result.updated, warnings: result.warnings }
    }))
    ctx.commands.register('remove', command(async (params) => {
      requireMarketplace()
      if (params.confirm !== true) throw new Error('confirm: true required for destructive remove')
      await removeMarketplace(store, requireString(params, 'id'))
      syncSources()
      return { ok: true }
    }))
    ctx.commands.register('toggle', command(async (params) => {
      requireMarketplace()
      if (typeof params.enabled !== 'boolean') throw new Error('enabled boolean required')
      const item = await setMarketplacePluginEnabled(
        store,
        requireString(params, 'id'),
        requireString(params, 'plugin'),
        params.enabled,
      )
      syncSources()
      return { plugin: item }
    }))
    ctx.commands.register('reset', command(async () => {
      requireMarketplace()
      disposeSources()
      await withMarketplaceOpsLock(store.getDir(), () => store.clearAll())
      syncSources()
      return { ok: true }
    }))

    ctx.effect(() => {
      const timer = setInterval(() => {
        void syncTick().catch((err) => log.warn(`claude-plugins sync failed: ${(err as Error).message}`))
      }, SYNC_INTERVAL_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    }, 'sync-timer')
  },
}
