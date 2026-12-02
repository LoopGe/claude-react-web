// Outgoing-message preparation: the ONE chokepoint that turns a client draft
// into what the provider receives.
//
// Why this module exists (phase 5.4): the HTTP send route and the scheduled-send
// delegate are two entry points into `sm.send` / `sm.sendContent`, and only the
// HTTP one ran the mention pipeline. A scheduled message therefore reached the
// model with literal `@[Label](claude-session:…)` / `@url:…` / `@agent:…`
// tokens and no `[mention-context]` envelope. Rather than duplicate the three
// steps in the scheduler, both callers now share this module.
//
// Two phases, unchanged from the route (see mention-pipeline.ts):
//   1. REWRITE — action tokens become an instruction preamble.
//   2. RESOLVE — payload families build the shared envelope.
//
// The action catalogs are also shared here because they are the expensive part
// (a skills filesystem scan): the send path, the `@` menu endpoint and the
// scheduler must all see the same cached list.

import { config } from './config.js'
import { createLogger } from './log.js'
import { listSkills } from './skills.js'
import { withMentionContext } from './session-reference.js'
import { deriveMentionBudget, type ContextGroup } from './mention-context.js'
import type { SkillMentionBatch } from './agent-message.js'
import {
  composeMentionContext,
  mayContainActionMention,
  payloadFamilies,
  rewriteActionBlocks,
  rewriteActionText,
  type PayloadFamily,
} from './mention-pipeline.js'
import { pluginMentionFamilies, type PluginMentionHost } from './plugin-mentions.js'
import { buildPluginDescriptorGroup } from './plugin-descriptors.js'
import type { ActionCatalogs, ActionMention } from '../shared/mention-actions.js'
import { maskInertRegions } from '../shared/quote-run.js'
import type { ScheduledSendBody, ScheduledSendContentBlock } from '../shared/scheduled-send.js'
import type { SessionTranscriptSource } from './session-reference.js'
import type { AgentDefinitionStore } from './agent-definition-store.js'
import type { MpStore } from './mp-store.js'
import type { SessionManager } from './session-manager.js'

const log = createLogger('mentions')

/** Per-cwd cap for the action-catalog scan. A message can contain `$` for
 *  reasons that have nothing to do with skills (`$PATH`, `$1`), so the scan is
 *  cached instead of paid per send. Short enough that a just-installed skill
 *  becomes mentionable almost immediately. */
const SKILL_CATALOG_TTL_MS = 15_000
/** One line of plugin description for the `@` menu. Long enough to say what the
 *  plugin is, short enough that a picked row never wraps. */
const PLUGIN_SUMMARY_MAX_CHARS = 160
/** Fire-time budget for scheduled sends: one slow URL or plugin must not stall
 *  the scheduler's tick (it awaits sends sequentially). Aborting mid-flight
 *  degrades to "fewer references", never to a lost message. */
export const SCHEDULED_PREPARE_TIMEOUT_MS = 8_000

interface SkillCacheEntry {
  at: number
  names: string[]
}

/** Module-level (not per-router) so the HTTP route, the catalog endpoint and
 *  the scheduler share one scan per workspace. */
const skillCatalogCache = new Map<string, SkillCacheEntry>()

/** Test hook: the cache outlives a router, so suites must clear it. */
export function resetOutgoingMentionCaches(): void {
  skillCatalogCache.clear()
}

/** A session store that can both read transcripts (for session refs) and
 *  report the cached context snapshot (for the envelope budget) plus a
 *  workspace (for the skill scan). `SessionManager` satisfies it. */
export type OutgoingSessionSource = SessionTranscriptSource
  & Pick<SessionManager, 'get' | 'getCachedContextUsage'>

export interface OutgoingMentionOptions {
  sm: OutgoingSessionSource
  agentDefinitionStore?: AgentDefinitionStore | undefined
  mpStore?: MpStore | undefined
  /** Plugin-contributed sources (phase 5.3); absent on hosts without plugins. */
  mentionHost?: PluginMentionHost | undefined
}

/** Prepend the composed context to the FIRST text block, leaving every other
 *  block (images, files) untouched and in order. A content array with no text
 *  block gets one, so the context is never silently dropped. */
export function withContextInContent(
  content: ScheduledSendContentBlock[],
  context: string,
): ScheduledSendContentBlock[] {
  const first = content.findIndex((b) => b.type === 'text')
  if (first < 0) return [{ type: 'text', text: context }, ...content]
  return content.map((b, i) =>
    i === first && b.type === 'text'
      ? { type: 'text' as const, text: withMentionContext(context, b.text) }
      : b,
  )
}

function scanTextOf(content: ScheduledSendContentBlock[]): string {
  return content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

export interface OutgoingMentions {
  /** Live action catalogs (agents/plugins in memory, skills cached per cwd).
   *  Used by the send path and by the `@`-menu endpoint, so both answer with
   *  the same names. `options.descriptions` is menu-only (phase 7.8): it adds
   *  the per-plugin one-liners the picker shows, which a send never renders. */
  catalogsFor(
    targetId: string,
    needsSkills: boolean,
    options?: { descriptions?: boolean },
  ): Promise<ActionCatalogs>
  /** Built-in payload families plus one per plugin source the text mentions.
   *  Prefix pre-check first: a message without `@jira:` must not pay for that
   *  family's scan, let alone a subprocess call. */
  familiesFor(text: string): PayloadFamily[]
  /** Rewrite actions and compose the envelope. Returns the body unchanged when
   *  the mention pipeline is disabled, so the kill switch stays byte-identical. */
  prepare(sessionId: string, body: ScheduledSendBody, signal: AbortSignal): Promise<PreparedSend>
}

/** A prepared body plus the provider hint the envelope cannot express
 *  (phase 7.4/7.6). `$skill` stays a directive line in `Requested actions` —
 *  the bubble-safe record of what the user asked — while the provider, which
 *  owns the skill catalog and its policy, resolves and injects the bodies for
 *  the prompt that named them. Absent when the message names no skill, when the
 *  kill switch is off, or when the tokens were quoted.
 *
 *  Why a batch with a byte ceiling rather than N names: the host is the layer
 *  that can see the model window, so it prices the turn the same way it prices
 *  the envelope; the provider is the layer that can see `SKILL.md` sizes, so it
 *  decides which of the named bodies fit. Neither has to re-implement the
 *  other's knowledge. */
export type PreparedSend = ScheduledSendBody & { readonly skillMentions?: SkillMentionBatch }

/** Every skill the actions applied, in document order (`$a $b` injects both).
 *  The scanner already dedupes by kind+name and caps the list, so this needs no
 *  filtering of its own. */
function skillMentionsOf(applied: readonly ActionMention[], maxBytes: number): SkillMentionBatch | undefined {
  const names = applied.filter((action) => action.kind === 'skill').map((action) => action.name)
  return names.length === 0 ? undefined : { names, maxBytes }
}

export function createOutgoingMentions(opts: OutgoingMentionOptions): OutgoingMentions {
  const { sm, agentDefinitionStore, mpStore, mentionHost } = opts

  /** The workspace a mention resolves against: the session cwd, or undefined
   *  for a session that is gone (file refs then degrade to `unavailable`). */
  function cwdOf(sessionId: string): string | undefined {
    try {
      return sm.get(sessionId).cwd
    } catch {
      return undefined
    }
  }

  /** Known roots a ranged file ref may read, primary first: the cwd (relative
   *  paths resolve there), then the session's add-dirs (the permission broker
   *  already treats them as in-scope, and the native file tools honour them),
   *  then a worktree session's main checkout — the same repository, so an
   *  unchanged file there is a real reference rather than a leak. Deduped; a
   *  session that is gone has no roots. */
  function rootsOf(sessionId: string): string[] | undefined {
    try {
      const info = sm.get(sessionId)
      if (info.cwd === undefined) return undefined
      const extras = [
        ...(info.additionalDirectories ?? []),
        ...(info.worktree === undefined ? [] : [info.worktree.mainRepoPath]),
      ]
      return [...new Set([info.cwd, ...extras])]
    } catch {
      return undefined
    }
  }

  /** Model window for the envelope budget, read from the cached context
   *  snapshot's `maxTokens` — the CLI's effective window for this session, which
   *  already reflects the chat's model and any spawn pin. Synchronous on
   *  purpose: `sm.contextUsage` is a blocking SDK control request that the 8s
   *  scheduled-send abort cannot cancel, so it must never sit on the send path.
   *  Null means "no snapshot yet": the caller falls back to the conservative
   *  default window rather than guessing the large one. */
  function windowOf(sessionId: string): number | null {
    try {
      const usage = sm.getCachedContextUsage(sessionId)
      if (usage === null) return null
      const window = usage.maxTokens
      return Number.isFinite(window) && window > 0 ? Math.trunc(window) : null
    } catch {
      return null
    }
  }

  /** The single budget decision for this send. */
  function budgetFor(sessionId: string): number {
    return deriveMentionBudget(windowOf(sessionId))
  }

  /** What the TARGET session can actually run, for the action catalogs (phase
   *  6.4). Payload families are deliberately NOT filtered: their content is
   *  read by the host, not by the session. An unknown id filters nothing. */
  type SessionCapability = {
    plugins: boolean
    pluginSkills: boolean
    enabledPlugins?: string[]
  }
  function capabilityOf(sessionId: string): SessionCapability {
    try {
      const info = sm.get(sessionId)
      return {
        plugins: info.pluginsSupported !== false,
        pluginSkills: info.pluginSkillsSupported !== false,
        ...(info.enabledPlugins === undefined ? {} : { enabledPlugins: info.enabledPlugins }),
      }
    } catch {
      return { plugins: true, pluginSkills: true }
    }
  }

  async function skillNamesFor(targetId: string, capability: SessionCapability): Promise<string[]> {
    const cwd = cwdOf(targetId)
    const { pluginSkills, enabledPlugins } = capability
    // The catalog is now per-session: two chats in one workspace with different
    // plugin subsets must not share a cache entry.
    let subset: string
    if (!pluginSkills) subset = '\u0000noplugin'
    else if (enabledPlugins === undefined) subset = '*'
    else subset = enabledPlugins.slice().sort().join(',')
    const key = `${cwd ?? '\u0000none'}|${subset}`
    const now = Date.now()
    const hit = skillCatalogCache.get(key)
    if (hit !== undefined && now - hit.at < SKILL_CATALOG_TTL_MS) return hit.names
    try {
      // Plugin skills are included (their records are `plugin:skill`, so a
      // name collision with a writable skill is impossible). The session's
      // `enabledPlugins` subset narrows the plugin part of the catalog, so the
      // picker cannot offer a skill this chat never loaded; a provider without
      // plugin-skill discovery gets the bare four-root catalog instead.
      const pluginOpts = mpStore === undefined || !pluginSkills
        ? undefined
        : { mpStore, enabledPlugins }
      const listed = await listSkills(cwd, pluginOpts)
      const names = listed.skills.filter((record) => record.valid).map((record) => record.name)
      skillCatalogCache.set(key, { at: now, names })
      return names
    } catch (err) {
      log.warn(`skill catalog unavailable for action mentions: ${String(err)}`)
      return []
    }
  }

  /** One-line descriptions for the `@` menu, keyed by the same manifest names
   *  the catalog offers (phase 7.8). Menu-only: the send path never reads it.
   *  Best-effort — a stub store without `enabledPluginEntries`, a failing read or
   *  an empty description all degrade to "no description", and the picker falls
   *  back to its kind label. Clamped to one line so a manifest cannot break the
   *  row layout. */
  function pluginDescriptionsFor(
    names: readonly string[],
    subset: readonly string[] | undefined,
  ): Record<string, string> {
    if (mpStore === undefined || names.length === 0) return {}
    // Stub stores in tests and older hosts expose only the dir-returning read.
    if (typeof mpStore.enabledPluginEntries !== 'function') return {}
    const wanted = new Set(names)
    const out: Record<string, string> = {}
    try {
      for (const entry of mpStore.enabledPluginEntries()) {
        if (!wanted.has(entry.name) || out[entry.name] !== undefined) continue
        if (subset !== undefined && !subset.includes(entry.key)) continue
        const text = (entry.description ?? '').replace(/\s+/gu, ' ').trim()
        if (text === '') continue
        out[entry.name] = text.length <= PLUGIN_SUMMARY_MAX_CHARS
          ? text
          : `${text.slice(0, PLUGIN_SUMMARY_MAX_CHARS - 1)}…`
      }
    } catch (err) {
      log.warn(`plugin descriptions unavailable: ${String(err)}`)
    }
    return out
  }

  async function catalogsFor(
    targetId: string,
    needsSkills: boolean,
    options: { descriptions?: boolean } = {},
  ): Promise<ActionCatalogs> {
    const capability = capabilityOf(targetId)
    const agents = agentDefinitionStore === undefined
      ? []
      : Object.keys(agentDefinitionStore.getEnabledDefinitions())
    // A provider that reports no plugin agent-extensions gets no `@plugin:`
    // group at all (both providers report true today); a session with a subset
    // only sees its own plugins.
    const plugins = mpStore === undefined || !capability.plugins
      ? []
      : [...new Set(mpStore.getEnabledPluginEntries(capability.enabledPlugins).map((entry) => entry.name))]
    // Menu-only (phase 7.8): the send path must not pay for — or log about — a
    // read it never renders.
    const pluginDescriptions = options.descriptions === true && plugins.length > 0
      ? pluginDescriptionsFor(plugins, capability.enabledPlugins)
      : {}
    const skills = needsSkills ? await skillNamesFor(targetId, capability) : []
    return {
      agents,
      plugins,
      skills,
      ...(Object.keys(pluginDescriptions).length === 0 ? {} : { pluginDescriptions }),
    }
  }

  function familiesFor(text: string): PayloadFamily[] {
    const base = payloadFamilies({ rootsOf: rootsOf })
    if (mentionHost === undefined) return base
    const sources = mentionHost.sources().filter((source) => text.includes(`@${source.prefix}`))
    if (sources.length === 0) return base
    return [...base, ...pluginMentionFamilies(sources, mentionHost)]
  }

  /** Phase 7.7: what the named marketplace plugins ship, for the envelope's
   *  `Referenced plugins` section. Gated by the same per-session capability the
   *  action catalog used, so a session that never loaded plugins cannot be
   *  handed their descriptions; a host without a marketplace store (or with a
   *  store that cannot answer) contributes nothing and the directive still
   *  ships. */
  async function descriptorGroupFor(sessionId: string, names: readonly string[]): Promise<ContextGroup | null> {
    if (mpStore === undefined) return null
    const capability = capabilityOf(sessionId)
    if (!capability.plugins) return null
    return buildPluginDescriptorGroup(names, {
      source: mpStore,
      ...(capability.enabledPlugins === undefined ? {} : { enabledPlugins: capability.enabledPlugins }),
    })
  }

  async function prepare(
    sessionId: string,
    body: ScheduledSendBody,
    signal: AbortSignal,
  ): Promise<PreparedSend> {
    if (!config.mentionsPayloadEnabled) return body

    if ('content' in body) {
      let content = body.content
      let applied: ActionMention[] = []
      let scanText = scanTextOf(content)
      // Pre-checks run on an inert-masked copy: a passage the user quoted, or a
      // fenced code block they pasted, cannot become a token, so neither may
      // trigger a skills scan or a plugin family.
      let precheck = maskInertRegions(scanText)
      // Actions first: they change the text a payload scan sees.
      if (mayContainActionMention(precheck)) {
        const catalogs = await catalogsFor(sessionId, precheck.includes('$'))
        const rewritten = rewriteActionBlocks(content, catalogs)
        content = rewritten.blocks
        applied = rewritten.applied
        scanText = scanTextOf(content)
        precheck = maskInertRegions(scanText)
      }
      const maxBytes = budgetFor(sessionId)
      const skillMentions = skillMentionsOf(applied, maxBytes)
      const context = await composeMentionContext({
        families: familiesFor(precheck),
        text: scanText,
        context: { source: sm, targetId: sessionId, signal },
        actions: applied,
        describePlugins: (names) => descriptorGroupFor(sessionId, names),
        maxBytes,
      })
      if (context === null) return { content, ...(skillMentions === undefined ? {} : { skillMentions }) }
      return { content: withContextInContent(content, context), ...(skillMentions === undefined ? {} : { skillMentions }) }
    }

    let text = body.text
    let applied: ActionMention[] = []
    let precheck = maskInertRegions(text)
    if (mayContainActionMention(precheck)) {
      const catalogs = await catalogsFor(sessionId, precheck.includes('$'))
      const rewritten = rewriteActionText(text, catalogs)
      text = rewritten.text
      applied = rewritten.applied
      precheck = maskInertRegions(text)
    }
    const maxBytes = budgetFor(sessionId)
    const skillMentions = skillMentionsOf(applied, maxBytes)
    const context = await composeMentionContext({
      families: familiesFor(precheck),
      text,
      context: { source: sm, targetId: sessionId, signal },
      actions: applied,
      describePlugins: (names) => descriptorGroupFor(sessionId, names),
      maxBytes,
    })
    return { text: withMentionContext(context, text), ...(skillMentions === undefined ? {} : { skillMentions }) }
  }

  return { catalogsFor, familiesFor, prepare }
}

/** The transport half of a scheduled fire. Split out so the scheduler's
 *  delegate is testable without an HTTP router. `prepare` failures must never
 *  lose a message: the raw body is sent instead (a missing context block is
 *  recoverable, a terminal `failed` schedule is not). */
export function createScheduledSendPlan(opts: {
  sm: Pick<SessionManager, 'send' | 'sendContent'>
  prepare: OutgoingMentions['prepare']
  timeoutMs?: number
}): (sessionId: string, body: ScheduledSendBody) => Promise<{ uuid?: string }> {
  const timeoutMs = opts.timeoutMs ?? SCHEDULED_PREPARE_TIMEOUT_MS
  return async (sessionId, body) => {
    let toSend: PreparedSend = body
    try {
      toSend = await opts.prepare(sessionId, body, AbortSignal.timeout(timeoutMs))
    } catch (err) {
      // Logged, not surfaced: the schedule's terminal state is decided by the
      // actual send, exactly as before this phase.
      log.warn(`scheduled mention preparation failed for ${sessionId}, sending raw body: ${String(err)}`)
    }
    // The provider hint rides only when there IS one, so an ordinary fire calls
    // the manager exactly as it did before this phase.
    const hint = toSend.skillMentions
    const sent = 'content' in toSend
      ? hint === undefined
        ? await opts.sm.sendContent(sessionId, toSend.content)
        : await opts.sm.sendContent(sessionId, toSend.content, undefined, hint)
      : hint === undefined
        ? await opts.sm.send(sessionId, toSend.text)
        : await opts.sm.send(sessionId, toSend.text, undefined, hint)
    return { uuid: sent.uuid }
  }
}
