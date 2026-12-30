// NativeContextUsageService — context-usage probes, pricing, breakdown and raw index for NativeSession.
//
// Extracted from native-session.ts: owns the settled model-window cache and
// context-usage build cache, resolves model routes/attributes/output caps,
// prices the next request, builds the context breakdown and answers raw context
// previews. Reads session state through the explicit NativeContextUsageHost
// callbacks; never imports native-session.ts or host/session layers.

import type { ProviderProfile } from '../../../shared/profile.js'
import { profileProtocol } from '../../../shared/profile.js'
import { createLogger } from '../../log.js'
import { CONTEXT_RAW_MAX_IMAGE_BYTES, CONTEXT_RAW_MAX_TEXT_CHARS, CONTEXT_RAW_TRUNCATED_MARK } from '../../../shared/context-usage.js'
import type {
  CompactionCheckpointPart,
  ContextPartImage,
  ContextPartSection,
  ContextPartText,
  ContextRawInfo,
  ContextRef,
} from '../../../shared/context-usage.js'
import { AUTOCOMPACT_MAX_OUTPUT_FLOOR } from '../../../shared/auto-compact.js'
import { resolveOutputCap, type OutputCapResolution } from '../../../shared/model-output.js'
import { digestOfImageRef } from '../../../shared/image-attachment.js'
import { estimateMessage, estimateText, estimateToolSchema, ROLE_OVERHEAD } from './estimate.js'
import { offloadReplacementFor, offloadedIndexesByMessage } from './media-offload.js'
import type { NativeAgentProfile } from './agent-profile.js'
import type { NativeMcpConnections } from './mcp/connections.js'
import type { NativeSkillCatalog } from './skills.js'
import { LISTING_BUDGET_FRACTION } from './skills.js'
import type { NativeModelContextResolver, NativeModelRoute } from './model-context.js'
import type { NativeHostPorts } from './ports.js'
import type { NativeTurnCompactionPressure } from './core-contract.js'
import type { NativeSessionLog } from './session-log/log.js'
import { neutralEventsOf } from './session-log/neutral-read.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import { isRetainedThinkingBlock, type ContentBlock, type Usage } from './vocabulary/types.js'
import type { RequestMessage, ToolResultMessage } from './vocabulary/message.js'
import type { ToolDef } from './tools/types.js'
import { joinPromptParts } from './prompt/overlay.js'
import {
  buildContextUsage,
  mediaMetaOf,
  instructionPathOf,
  splitInstructionSections,
  type ContextFixedPart,
  type ContextToolDefInput,
  type ContextUsageBuild,
} from './context-usage.js'
import { isConnectorContextSource, isSkillCatalogSource } from './vocabulary/source.js'

const log = createLogger('native')

export interface NativeContextUsageHost {
  id(): string
  log(): NativeSessionLog
  model(): string
  modelGeneration(): number
  profile(): ProviderProfile
  credentials: () => { baseUrl: string; authToken: string }
  modelContext(): NativeModelContextResolver | undefined
  config(): NativeHostPorts['config']
  autoCompactWindow(): number | undefined
  history(): readonly RequestMessage[]
  historyRevision(): number
  tools(): readonly ToolDef[]
  mcpToolServers(): ReadonlyMap<string, { name: string; source: 'sdk' | 'dynamic' }>
  mcp(): NativeMcpConnections | undefined
  currentProfile(): NativeAgentProfile | null
  currentSkillView(): ReturnType<NativeSkillCatalog['view']>
  skillsSetListingBudget(value: number): void
  turnSystemParts(profile?: NativeAgentProfile | null): { text: string; parts: ContextFixedPart[] }
  instructionHistoryTokens(): number
  skillCatalogHistoryTokens(): number
  compactionCheckpointTokens(): number
  lastUsage(): Usage
  lastPromptSample(): { tokens: number; historyLength: number } | null
}

type ContextSectionPricing = {
  fixedTokens: number
  historyTokens: number
  systemTokens: number
  systemToolsTokens: number
  mcpToolsTokens: number
  mcpInstructionsTokens: number
  skillTokens: number
  memoryTokens: number
  checkpointTokens: number
  autoMemoryTokens: number
  mcpPrices: Map<string, number>
}

/** Cap one raw text payload at the inspector's limit, keeping a marker. */
function truncateRawText(value: string): { text: string; chars: number; truncated: boolean } {
  const chars = value.length
  if (chars <= CONTEXT_RAW_MAX_TEXT_CHARS) return { text: value, chars, truncated: false }
  return {
    text: value.slice(0, CONTEXT_RAW_MAX_TEXT_CHARS) + CONTEXT_RAW_TRUNCATED_MARK,
    chars,
    truncated: true,
  }
}

/** Pretty-print raw tool arguments; invalid JSON is returned verbatim. */
function prettyToolArguments(raw: string): string {
  if (raw.trim() === '') return ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

/** Raw-preview label for one compaction checkpoint part. */
function compactionPartMeta(part: CompactionCheckpointPart | undefined): string {
  return part === 'context' ? 'compaction-context' : part === 'recent' ? 'compaction-recent' : 'compaction-summary'
}

/** Preview metadata for one media block inside a message. */
function contextPartImageOf(block: ContentBlock): ContextPartImage | null {
  const meta = mediaMetaOf(block)
  if (!meta) return null
  if (block.type === 'image') {
    if ('attachment' in block) {
      const digest = digestOfImageRef(block.attachment.id)
      return {
        mime: meta.mime,
        bytes: meta.bytes,
        width: meta.width,
        height: meta.height,
        ...(digest ? { url: `/api/attachments/images/${digest}` } : {}),
      }
    }
    const omitted = meta.bytes > CONTEXT_RAW_MAX_IMAGE_BYTES
    const data = block.source?.data ?? ''
    return {
      mime: meta.mime,
      bytes: meta.bytes,
      ...(omitted ? { omitted: true } : { dataUrl: `data:${meta.mime};base64,${data}` }),
    }
  }
  if (block.type !== 'file') return null
  return {
    name: block.attachment.name,
    mime: meta.mime,
    bytes: meta.bytes,
    nonImage: true,
  }
}

/** Media blocks offloaded by the request funnel in the active epoch: every
 *  `session/media-offload` selection AFTER the last compact floor (selections
 *  before the floor are superseded along with the rest of the pre-compact
 *  conversation — the same scope replay and the budget ledger use). */
function offloadedAfterFloor(events: readonly NativeSessionEvent[]): Map<string, Set<number>> {
  let floor = 0
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]!.type === 'session/compact') {
      floor = index + 1
      break
    }
  }
  return offloadedIndexesByMessage(events.slice(floor))
}

/** Input/Output/Error sections for one tool call paired with its result. */
function toolPartSections(
  call: Extract<ContentBlock, { type: 'tool-call' }> | undefined,
  result: ToolResultMessage | undefined,
  resultError: { name: string; code: string; reason?: string } | undefined,
  offloaded?: ReadonlySet<number>,
): { sections: ContextPartSection[]; images: ContextPartImage[]; truncated: boolean; chars: number; text: string } {
  const images: ContextPartImage[] = []
  let output = ''
  let error = ''
  if (result) {
    const texts: string[] = []
    for (let index = 0; index < result.content.length; index++) {
      const block = result.content[index]!
      if (block.type === 'text') {
        texts.push(block.text)
        continue
      }
      // An offloaded result block reached the model as its deterministic text
      // placeholder, not as image bytes — render the same text here.
      if (offloaded?.has(index) === true) {
        const replacement = offloadReplacementFor(block)
        if (replacement && replacement.type === 'text') {
          texts.push(replacement.text)
          continue
        }
      }
      const preview = contextPartImageOf(block)
      if (preview) images.push(preview)
    }
    if (result.isError) error = texts.join('\n')
    else output = texts.join('\n')
    if (resultError && error === '') error = JSON.stringify(resultError, null, 2)
  }
  const input = call ? prettyToolArguments(call.arguments) : ''
  const raw: Array<{ kind: ContextPartSection['kind']; label: string; value: string }> = [
    { kind: 'input', label: 'Input', value: input },
    { kind: 'output', label: 'Output', value: output },
    ...(error !== '' ? [{ kind: 'error' as const, label: 'Error', value: error }] : []),
  ]
  let truncated = false
  const sections: ContextPartSection[] = raw.map((section) => {
    const capped = truncateRawText(section.value)
    truncated = truncated || capped.truncated
    return {
      kind: section.kind,
      label: section.label,
      text: capped.text,
      tokens: estimateText(section.value),
    }
  })
  const text = sections.map((section) => `── ${section.label.toUpperCase()} ──\n${section.text}`).join('\n\n')
  return { sections, images, truncated, chars: input.length + output.length + error.length, text }
}

export class NativeContextUsageService {
  private settledWindow: { model: string; contextWindow: number } | null = null

  constructor(private readonly host: NativeContextUsageHost) {}

  /** Build the structured breakdown + wire-order raw index for the current
   *  active epoch. Memoized on the observable inputs that can change it. */
  private contextUsageBuild(
    contextWindow: number,
    compactionTrigger: number,
    model: string,
  ): ContextUsageBuild {
    const events = neutralEventsOf(this.host.log())
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : -1
    const profileKey = this.host.currentProfile()?.name ?? ''
    const mcpCount = this.host.mcpToolServers().size
    const system = this.host.turnSystemParts()
    const toolSig = this.host.tools()
      .map((tool) => {
        const mcp = this.host.mcpToolServers().get(tool.name)
        return `${tool.name}:${tool.description.length}:${JSON.stringify(tool.schema).length}:${mcp?.name ?? ''}`
      })
      .join(',')
    const key = `${lastSeq}:${events.length}:${this.host.history().length}:${this.host.historyRevision()}:${model}:${contextWindow}:${compactionTrigger}:${profileKey}:${mcpCount}:${toolSig}:${system.text}`
    if (this.contextUsageCache?.key === key) return this.contextUsageCache.value
    const tools: ContextToolDefInput[] = this.host.tools().map((tool) => {
      const mcp = this.host.mcpToolServers().get(tool.name)
      return {
        name: tool.name,
        description: tool.description,
        schema: tool.schema,
        mcp: mcp !== undefined,
        ...(mcp ? { server: mcp.name } : {}),
      }
    })
    const value = buildContextUsage({
      events,
      systemParts: system.parts,
      tools,
      mcpToolNames: new Set(this.host.mcpToolServers().keys()),
      window: {
        limit: contextWindow,
        ...(compactionTrigger > 0
          ? {
              compactionTrigger,
              reserve: Math.max(0, contextWindow - compactionTrigger),
            }
          : {}),
        model,
      },
    })
    this.contextUsageCache = { key, value }
    return value
  }

  private contextUsageCache: { key: string; value: ContextUsageBuild } | null = null

  /** Price the next request's fixed sections, plus its raw history. ONE
   *  pricing routine behind both the lite `totalTokens` and the breakdown
   *  rows, so the bar and the table can never disagree by construction. The
   *  history walk is only consumed when no usage sample exists (the caller
   *  skips this entirely otherwise), which keeps the per-turn probe O(fixed
   *  sections) exactly as before. Reads the EFFECTIVE tool list (`this.host.tools()`,
   *  already persona-filtered by rebuildTools) so a restrictive persona prices
   *  only the schemas the next request actually injects. */
  private priceContextSections(): ContextSectionPricing {
    // Instruction files, the skill catalog and the compaction checkpoint floor
    // ride history as sourced user messages, so their tokens are part of
    // historyTokens; each keeps its own breakdown row carved out of the
    // conversation residual.
    const memoryTokens = this.host.instructionHistoryTokens()
    const skillTokens = this.host.skillCatalogHistoryTokens()
    const checkpointTokens = this.host.compactionCheckpointTokens()
    // The system prompt sections come from the shared turnSystemParts
    // projection so the request, this price and the breakdown can never drift.
    const systemParts = this.host.turnSystemParts().parts
    const partText = (id: string) => systemParts.find((part) => part.id === id)?.text ?? ''
    const baselineText = joinPromptParts(
      ...systemParts.filter((part) => part.bucket === 'baseline').map((part) => part.text),
    )
    const systemTokens = baselineText ? estimateText(baselineText) + ROLE_OVERHEAD : 0
    // The per-turn MCP instructions section is part of the request prompt but
    // not of the spawn-time base, so it needs its own row (the CLI prices the
    // same section as `MCP server instructions`).
    const mcpInstructions = partText('mcp')
    const mcpInstructionsTokens = mcpInstructions ? estimateText(mcpInstructions) + ROLE_OVERHEAD : 0
    const autoMemorySection = partText('memory')
    const autoMemoryTokens = autoMemorySection ? estimateText(autoMemorySection) + ROLE_OVERHEAD : 0
    const builtinTools = this.host.tools().filter((t) => !this.host.mcpToolServers().has(t.name))
    const mcpTools = this.host.tools().filter((t) => this.host.mcpToolServers().has(t.name))
    const systemToolsTokens = builtinTools.reduce((s, t) => s + estimateToolSchema(t), 0)
    // Per-FQN prices computed ONCE, shared by the MCP row and the payload.
    const mcpPrices = new Map(mcpTools.map((t) => [t.name, estimateToolSchema(t)]))
    const mcpToolsTokens = [...mcpPrices.values()].reduce((s, n) => s + n, 0)
    return {
      fixedTokens:
        systemTokens +
        mcpInstructionsTokens +
        systemToolsTokens +
        mcpToolsTokens +
        autoMemoryTokens,
      historyTokens: this.host.history().reduce((s, m) => s + estimateMessage(m), 0),
      systemTokens,
      systemToolsTokens,
      mcpToolsTokens,
      mcpInstructionsTokens,
      skillTokens,
      memoryTokens,
      checkpointTokens,
      autoMemoryTokens,
      mcpPrices,
    }
  }

  /** The request's prompt-token total as the API measured it: input + cache
   *  reads + cache writes. Output is not part of the window the NEXT request
   *  sends, so this matches the pump's mid-turn formula. `lastUsage` is
   *  turn-end accounting — written only on a settled success (never on an
   *  interrupt or a failed turn) and reset by an in-place compact — so zero
   *  here means "no authoritative sample yet", never "the context is empty".
   *  Callers must price that case rather than report 0.
   *
   *  Also surfaced verbatim as the response's `measuredTotalTokens`: the
   *  auto-compact gate reads ONLY this lens, because a priced total includes
   *  sections compaction cannot remove (system prompt, tool schemas, memory),
   *  and a window pinned under them would otherwise re-trigger forever. */
  private measuredContextTokens(): number {
    const usage = this.host.lastUsage()
    return usage.input_tokens
      + (usage.cache_read_input_tokens ?? 0)
      + (usage.cache_creation_input_tokens ?? 0)
  }

  /** Wire shape consumed by the host's reconcile probe
   *  (liteContextUsageFromSdkUsage in session-pump.ts): { totalTokens,
   *  maxTokens, model, autoCompactThreshold }. Capacity is resolved for the
   *  captured route and retried when an actual effective-model change lands.
   *
   *  `totalTokens` is the API's own measurement whenever one exists, and this
   *  provider's price of the next request when none does: a brand-new (or just
   *  compacted) session already owes the system prompt, tool schemas, skills
   *  and memory files it is about to send, so answering 0 painted a bar that
   *  contradicted the breakdown table under it, and read as "no pressure" to
   *  the auto-compact gate. The estimate is confined to exactly the case that
   *  used to answer 0 — an authoritative sample always wins, and every round
   *  from the first response onward is authoritative. */
  /** Synchronous settled-context facts for the host adapter's result-frame
   *  enrichment. Null until a resolution has settled for the CURRENT model —
   *  the adapter reads this in the delivery path and must never await
   *  resolution there (a deferred resolve would block the turn-end frame).
   *  totalTokens reads lastUsage, which persistFrame updates per round, so it
   *  is fresh at result emission. */
  getContextUsageFactsSync(): { totalTokens: number; maxTokens: number; model: string } | null {
    const w = this.settledWindow
    if (!w || w.model !== this.host.model()) return null
    return { totalTokens: this.measuredContextTokens(), maxTokens: w.contextWindow, model: this.host.model() }
  }

  /** The route facts the model-context resolver keys on. One constructor so
   *  every caller (discovery, request cap, usage probe) names the exact route. */
  private routeForModel(model: string): NativeModelRoute {
    return {
      profile: this.host.profile(),
      providerId: this.host.profile().id,
      baseUrl: this.host.profile().baseUrl,
      model,
      // The model-context resolver only discovers over the Anthropic Messages
      // API; an OpenAI-chat route skips discovery and falls back to declared
      // overrides / defaults.
      api: profileProtocol(this.host.profile()) === 'openai-chat' ? 'openai-chat' : 'anthropic-messages',
      credentials: this.host.credentials,
    }
  }

  /** The per-request output cap for a model. Synchronous by contract: the
   *  request path reads cached facts (peek) and the catalog/declared tiers;
   *  discovery refreshes off this path and lands on a later round. Resolving
   *  per MODEL (not just the session's current model) keeps a nested runner
   *  pinned to another route from inheriting the wrong cap. */
  currentOutputCap(model = this.host.model()): OutputCapResolution {
    const facts = this.host.modelContext()?.peekFacts(this.routeForModel(model))
    const settled = this.settledWindow
    const contextWindow = settled !== null && settled.model === model ? settled.contextWindow : undefined
    const resolution = resolveOutputCap({
      model,
      profile: this.host.profile(),
      globalMaxOutputTokens: this.host.config().maxOutputTokens,
      ...(facts !== undefined ? { facts } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    })
    log.debug(`[${this.host.id()}] output cap model=${model} cap=${resolution.cap} source=${resolution.source} window=${contextWindow ?? 'unknown'}`)
    return resolution
  }

  /** Native auto-compact trigger for an effective window (`min(model window,
   *  autoCompactWindow pin)`): `min(floor(window × ratio), window − outputReserve
   *  − headroom)`. The output reserve is HEADROOM POLICY, not the configured
   *  cap itself: max_tokens is an upper bound the model rarely reaches, and
   *  reserving the full cap would move a 200k window's trigger to 72k. The 20k
   *  floor is the CLI's own discipline; a deliberately small cap reserves only
   *  that cap. Headroom adds one-round growth margin (DSH parity). When the
   *  reserved window is non-positive, proactive compaction is disabled (0). */
  private autoCompactThresholdFor(effectiveWindow: number, outputCap: number): number {
    const outputReserve = Math.min(outputCap, AUTOCOMPACT_MAX_OUTPUT_FLOOR)
    const reservedWindow = effectiveWindow - outputReserve - this.host.config().nativeAutoCompactHeadroomTokens
    if (reservedWindow <= 0) return 0
    return Math.min(Math.floor(effectiveWindow * this.host.config().nativeAutoCompactRatio), reservedWindow)
  }

  /** Effective auto-compact window: the spawn pin clamped under the model
   *  window (the raw window when no positive pin is set). Shared by
   *  getContextUsage and the pre-round pressure estimate. */
  private effectiveAutoCompactWindow(contextWindow: number): number {
    const pin = this.host.autoCompactWindow()
    return pin !== undefined && pin > 0 ? Math.min(contextWindow, pin) : contextWindow
  }

  /** Estimate the NEXT request's prompt pressure against `model`'s threshold.
   *  With a sample: the last API-measured prompt plus the CJK-aware estimate of
   *  every message appended since that sample. Without one: the priced
   *  fixed+history total, only when the fixed sections alone leave room below
   *  the threshold (a price that includes sections compaction cannot remove
   *  must not re-trigger forever). Returns null when disabled, when the
   *  threshold is non-positive, or when pressure is below the threshold. */
  async roundPressure(model: string, history: readonly RequestMessage[]): Promise<NativeTurnCompactionPressure | null> {
    if (!this.host.config().nativeAutoCompact) return null
    const modelContext = this.host.modelContext()
    const contextWindow = modelContext
      ? (await modelContext.resolve(this.routeForModel(model))).contextWindow
      : this.host.config().nativeDefaultContextWindow
    const effectiveWindow = this.effectiveAutoCompactWindow(contextWindow)
    const threshold = this.autoCompactThresholdFor(effectiveWindow, this.currentOutputCap(model).cap)
    if (threshold <= 0) return null
    const sample = this.host.lastPromptSample()
    let totalTokens: number
    if (sample !== null && sample.historyLength <= history.length) {
      let growth = 0
      for (let i = sample.historyLength; i < history.length; i++) {
        const message = history[i]
        if (message !== undefined) growth += estimateMessage(message)
      }
      totalTokens = sample.tokens + growth
    } else {
      const priced = this.priceContextSections()
      if (priced.fixedTokens >= threshold) return null
      totalTokens = priced.fixedTokens + priced.historyTokens
    }
    if (totalTokens < threshold) return null
    return { totalTokens, maxTokens: contextWindow, threshold, model }
  }

  async getContextUsage(opts?: { detail?: 'summary' | 'full' }): Promise<unknown> {
    for (;;) {
      const generation = this.host.modelGeneration()
      const model = this.host.model()
      const modelContext = this.host.modelContext()
      const contextWindow = modelContext
        ? (await modelContext.resolve(this.routeForModel(model))).contextWindow
        : this.host.config().nativeDefaultContextWindow
      if (generation !== this.host.modelGeneration()) continue
      this.settledWindow = { model, contextWindow }
      // Refresh the skill-listing cap from the resolved window. The manager
      // fires this probe after every turn, so a model down-switch shrinks the
      // cap for the next turn; the default budget holds until the first
      // resolve. Set BEFORE the pricing below so the breakdown prices the
      // same budgeted section the next request will send.
      this.host.skillsSetListingBudget(Math.floor(contextWindow * LISTING_BUDGET_FRACTION))
      // The spawn pin is a policy ceiling clamped under the model window; the
      // ratio policy, output reserve and headroom apply to that effective
      // window. The bar denominator (maxTokens) stays the resolved model window.
      const effectiveWindow = this.effectiveAutoCompactWindow(contextWindow)
      const outputCap = this.currentOutputCap()
      const measured = this.measuredContextTokens()
      // A { detail: 'summary' } probe reads only the lite fields + auto-compact
      // facts, so it skips the breakdown — but the no-sample total still needs
      // the pricing the rows would use, and that IS the fresh-session /
      // post-compact case the seed probe exists for. With a sample in hand the
      // summary path stays exactly as cheap as before.
      const priced = opts?.detail === 'summary' && measured > 0 ? null : this.priceContextSections()
      // An estimate that cannot fit its window is clamped TO the window: the
      // snapshot builder refuses an over-window reading, so a model window
      // smaller than the sections the next request owes (system prompt + tool
      // schemas + memory can exceed a 32k window on their own) would otherwise
      // starve the seed and re-empty the bar for the whole first turn — the
      // exact failure the seed exists to prevent. `maxTokens` stays the real
      // window, so the bar reads "full before you start", which is truthful.
      const totalTokens = measured > 0
        ? measured
        : Math.min(priced!.fixedTokens + priced!.historyTokens, contextWindow)
      // The authoritative lens for the compaction gate: `totalTokens` may be
      // priced, and a price must never buy a summary round-trip.
      const measuredTotalTokens = measured
      const autoCompactThreshold = this.autoCompactThresholdFor(effectiveWindow, outputCap.cap)
      const includeBreakdown = opts?.detail !== 'summary' && priced !== null
      const structured = includeBreakdown
        ? this.contextUsageBuild(contextWindow, autoCompactThreshold, model).detail
        : null
      return {
        totalTokens,
        measuredTotalTokens,
        maxTokens: contextWindow,
        model,
        autoCompactThreshold,
        outputMaxTokens: outputCap.cap,
        outputCapSource: outputCap.source,
        // The manager's reconcile/seed probes pass { detail: 'summary' } and
        // read only the lite fields + auto-compact facts; skip the breakdown
        // so a probe never pays for a composition nobody reads.
        ...(includeBreakdown ? this.contextComposition(totalTokens, contextWindow, autoCompactThreshold, priced!) : {}),
        ...(structured ?? {}),
      }
    }
  }

  /** Wire-order raw context index for the current active epoch. Message parts
   *  carry metadata only; `includePrompt` adds the system/tool texts (prompt
   *  bodies are otherwise fetched per item through getContextUsagePart). */
  async getContextUsageRaw(opts?: { includePrompt?: boolean }): Promise<unknown> {
    for (;;) {
      const generation = this.host.modelGeneration()
      const model = this.host.model()
      const modelContext = this.host.modelContext()
      const contextWindow = modelContext
        ? (await modelContext.resolve(this.routeForModel(model))).contextWindow
        : this.host.config().nativeDefaultContextWindow
      if (generation !== this.host.modelGeneration()) continue
      this.settledWindow = { model, contextWindow }
      const effectiveWindow = this.effectiveAutoCompactWindow(contextWindow)
      const outputCap = this.currentOutputCap()
      const threshold = this.autoCompactThresholdFor(effectiveWindow, outputCap.cap)
      const build = this.contextUsageBuild(contextWindow, threshold, model)
      const events = neutralEventsOf(this.host.log())
      const throughSeq = events.length > 0 ? events[events.length - 1]!.seq : 0
      const includePrompt = opts?.includePrompt === true
      const parts = includePrompt
        ? build.rawParts.map((part) => (part.text !== undefined
            ? { ...part, text: truncateRawText(part.text).text }
            : part))
        : build.rawParts.map(({ text: _text, ...rest }) => rest)
      const info: ContextRawInfo = {
        sessionId: this.host.id(),
        throughSeq,
        source: build.detail.steps.length > 0 ? 'live' : 'estimated',
        ...(build.detail.window.model ? { model: build.detail.window.model } : {}),
        measuredPrompt: build.detail.window.measured,
        parts,
      }
      return info
    }
  }

  /** Resolve one ContextRef to its raw text: a prompt section, a tool schema,
   *  a message block, a paired tool Input/Output/Error view, a compaction
   *  checkpoint or one of the epoch's synthetic entries. Live-only, read-only,
   *  bounded (120k chars / 4MB inline images). */
  async getContextUsagePart(rawRef: unknown): Promise<unknown> {
    const ref = rawRef as ContextRef | null
    const notFound = (error = 'Preview unavailable for this item.'): ContextPartText => ({ ok: false, error })
    if (!ref || typeof ref !== 'object' || typeof ref.kind !== 'string') return notFound('Invalid context reference.')
    const events = neutralEventsOf(this.host.log())
    const offloaded = offloadedAfterFloor(events)
    const textResult = (value: string, meta?: string, extra: Partial<ContextPartText> = {}): ContextPartText => {
      const capped = truncateRawText(value)
      return {
        ok: true,
        ...(meta ? { meta } : {}),
        text: capped.text,
        chars: capped.chars,
        truncated: capped.truncated,
        ...extra,
      }
    }
    const findMessageEvent = (messageId: string): NativeSessionEvent | undefined =>
      events.find((event) => {
        if (event.type === 'assistant/message') return event.data.message.id === messageId
        if (event.type === 'user/message') return event.data.id === messageId
        if (event.type === 'tool/result') return event.data.message.id === messageId
        return false
      })
    const findToolCall = (toolCallId: string): {
      block: Extract<ContentBlock, { type: 'tool-call' }>
      messageId: string
    } | null => {
      for (const event of events) {
        if (event.type !== 'assistant/message') continue
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call' && block.id === toolCallId) {
            return { block, messageId: event.data.message.id }
          }
        }
      }
      return null
    }
    const findToolResult = (toolCallId: string) =>
      events.find(
        (event): event is Extract<NativeSessionEvent, { type: 'tool/result' }> =>
          event.type === 'tool/result' && event.data.message.toolCallId === toolCallId,
      )
    const renderBlock = (
      block: ContentBlock | undefined,
      coords?: { messageId: string; blockIndex: number },
    ): ContextPartText => {
      if (!block) return notFound()
      if (block.type === 'text') return textResult(block.text, 'text')
      if (block.type === 'reasoning') {
        const encrypted = block.redacted === true || block.text === ''
        return {
          ok: true,
          meta: encrypted ? 'encrypted-thinking' : 'thinking',
          text: encrypted ? '' : block.text,
          chars: block.text.length,
        }
      }
      if (block.type === 'tool-call') {
        const result = findToolResult(block.id)
        const offloadedResult = result ? offloaded.get(result.data.message.id) : undefined
        const built = toolPartSections(block, result?.data.message, result?.data.error, offloadedResult)
        return {
          ok: true,
          meta: block.name,
          sections: built.sections,
          images: built.images,
          text: built.text,
          chars: built.chars,
          truncated: built.truncated,
        }
      }
      if (block.type === 'image' || block.type === 'file') {
        // Request-funnel offload: the model received the deterministic text
        // placeholder, so the preview must not expose the original media bytes.
        if (coords && offloaded.get(coords.messageId)?.has(coords.blockIndex) === true) {
          const replacement = offloadReplacementFor(block)
          if (replacement && replacement.type === 'text') return textResult(replacement.text, 'text')
        }
        const preview = contextPartImageOf(block)
        return preview ? { ok: true, meta: preview.mime, text: '', chars: 0, images: [preview] } : notFound()
      }
      return textResult(JSON.stringify(block, null, 2), block.type)
    }

    switch (ref.kind) {
      case 'system': {
        const parts = this.host.turnSystemParts().parts
        const part = (ref.source ? parts.find((entry) => entry.source === ref.source) : undefined)
          ?? (typeof ref.index === 'number' ? parts[ref.index] : undefined)
        return part ? textResult(part.text, part.source) : notFound()
      }
      case 'tools': {
        const defs = ref.name ? this.host.tools().filter((tool) => tool.name === ref.name) : this.host.tools()
        if (defs.length === 0) return notFound('Tool definitions are only available while the session is live.')
        const text = defs
          .map((tool) => JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.schema }, null, 2))
          .join('\n\n')
        return textResult(text, ref.name ?? 'tools')
      }
      case 'compaction': {
        if (ref.messageId) {
          const event = findMessageEvent(ref.messageId)
          if (event && event.type === 'user/message') {
            const text = event.data.content
              .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
              .map((block) => block.text)
              .join('\n')
            return textResult(text, compactionPartMeta(ref.part))
          }
        }
        if (typeof ref.seq === 'number') {
          const event = events.find(
            (entry): entry is Extract<NativeSessionEvent, { type: 'session/compact' }> =>
              entry.seq === ref.seq && entry.type === 'session/compact',
          )
          if (event) {
            return textResult(
              ref.part === 'context'
                ? event.data.context
                : ref.part === 'recent'
                  ? (event.data.recent ?? '')
                  : event.data.text,
              compactionPartMeta(ref.part),
            )
          }
        }
        return notFound()
      }
      case 'context': {
        const event = events.find(
          (entry): entry is Extract<NativeSessionEvent, { type: 'session/context' }> =>
            entry.seq === ref.seq && entry.type === 'session/context',
        )
        return event ? textResult(event.data.text, 'session-context') : notFound()
      }
      case 'skill': {
        const event = events.find(
          (entry): entry is Extract<NativeSessionEvent, { type: 'session/skill' }> =>
            entry.seq === ref.seq && entry.type === 'session/skill',
        )
        return event ? textResult(event.data.body, 'skill-invocation') : notFound()
      }
      case 'supplement': {
        const event = events.find(
          (entry): entry is Extract<NativeSessionEvent, { type: 'session/supplement' }> =>
            entry.seq === ref.seq && entry.type === 'session/supplement',
        )
        return event ? textResult(event.data.text, 'supplement') : notFound()
      }
      case 'instruction': {
        if (!ref.messageId) return notFound()
        const event = findMessageEvent(ref.messageId)
        if (!event || event.type !== 'user/message') return notFound()
        const text = event.data.content
          .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
          .map((block) => block.text)
          .join('\n\n')
        if (!ref.name) return textResult(text, 'agent-instructions')
        const sections = splitInstructionSections(text)
        if (ref.name === 'Workspace instructions') {
          const intro = sections.find((section) => instructionPathOf(section) === '')
          return textResult(intro ?? text, 'agent-instructions')
        }
        const exact = sections.find((section) => instructionPathOf(section) === ref.name)
        if (exact) return textResult(exact, 'agent-instructions')
        const fuzzy = sections.filter((section) => {
          const path = instructionPathOf(section)
          return path !== '' && path.includes(ref.name!)
        })
        return textResult(fuzzy.length === 1 ? fuzzy[0]! : text, 'agent-instructions')
      }
      case 'message': {
        if (!ref.messageId) return notFound()
        const event = findMessageEvent(ref.messageId)
        if (!event) return notFound()
        if (event.type === 'user/message') {
          const text = event.data.content
            .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
            .map((block) => block.text)
            .join('\n\n')
          return textResult(text, event.data.source.kind)
        }
        if (event.type === 'assistant/message') {
          const text = event.data.message.content
            .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
            .map((block) => block.text)
            .join('\n\n')
          return textResult(text, 'assistant-message')
        }
        if (event.type !== 'tool/result') return notFound()
        const text = event.data.message.content
          .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
          .map((block) => block.text)
          .join('\n\n')
        return textResult(text, 'tool-result')
      }
      case 'tool': {
        const callInfo = ref.toolCallId
          ? findToolCall(ref.toolCallId)
          : ref.messageId && typeof ref.blockIndex === 'number'
            ? (() => {
                const event = findMessageEvent(ref.messageId!)
                if (!event || event.type !== 'assistant/message') return null
                const block = event.data.message.content.filter(isRetainedThinkingBlock)[ref.blockIndex!]
                return block && block.type === 'tool-call' ? { block, messageId: event.data.message.id } : null
              })()
            : null
        const toolCallId = ref.toolCallId ?? callInfo?.block.id
        if (!toolCallId) return notFound()
        const result = findToolResult(toolCallId)
        if (!callInfo && !result) return notFound()
        const built = toolPartSections(
          callInfo?.block,
          result?.data.message,
          result?.data.error,
          result ? offloaded.get(result.data.message.id) : undefined,
        )
        return {
          ok: true,
          meta: ref.toolName ?? callInfo?.block.name ?? 'Tool',
          sections: built.sections,
          images: built.images,
          text: built.text,
          chars: built.chars,
          truncated: built.truncated,
        }
      }
      case 'part': {
        if (!ref.messageId) return notFound()
        const event = findMessageEvent(ref.messageId)
        if (!event) return notFound()
        if (event.type === 'user/message') {
          const source = event.data.source
          if (isSkillCatalogSource(source) && ref.name) {
            const block = event.data.content[0]
            if (block && block.type === 'text') {
              const line = block.text.split('\n').find((candidate) => candidate.includes(ref.name!))
              if (line) return textResult(line, 'skill-catalog')
            }
          }
          if (isConnectorContextSource(source) && ref.name) {
            const section = source.sections.find((entry) => entry.name === ref.name)
            if (section) return textResult(section.text, 'connector-context')
          }
          const blockIndex = typeof ref.blockIndex === 'number'
            ? ref.blockIndex
            : (() => {
                const found = event.data.content.findIndex((entry) => entry.type === 'text')
                return found >= 0 ? found : 0
              })()
          return renderBlock(event.data.content[blockIndex], { messageId: event.data.id, blockIndex })
        }
        if (event.type === 'assistant/message') {
          // ContextRef.blockIndex indexes the retained model-history view (the
          // same filter the breakdown and replay use), not raw event content.
          const blocks = event.data.message.content.filter(isRetainedThinkingBlock)
          if (ref.toolCallId && (typeof ref.blockIndex !== 'number' || blocks[ref.blockIndex]?.type !== 'tool-call')) {
            const callInfo = findToolCall(ref.toolCallId)
            if (callInfo) return renderBlock(callInfo.block)
          }
          const block = typeof ref.blockIndex === 'number'
            ? blocks[ref.blockIndex]
            : blocks[0]
          return renderBlock(block)
        }
        if (event.type !== 'tool/result') return notFound()
        const blockIndex = typeof ref.blockIndex === 'number' ? ref.blockIndex : 0
        return renderBlock(event.data.message.content[blockIndex], {
          messageId: event.data.message.id,
          blockIndex,
        })
      }
      default:
        return notFound()
    }
  }

  /** Breakdown of the next request's context, priced by `priceContextSections`
   *  (the SAME routine that produced `totalTokens` above, so the rows can
   *  never disagree with the bar). The used rows sum to `totalTokens` by
   *  construction: Messages is the residual, which is the API-measured
   *  conversation when a usage sample exists and the raw-history estimate
   *  when it does not — the two are identical because the total was built from
   *  those same two parts. Non-atomic by design (DSH precedent): totalTokens
   *  describes the last request, the estimates the next one; nothing makes
   *  decisions from this table. */
  private contextComposition(
    totalTokens: number,
    maxTokens: number,
    autoCompactThreshold: number,
    priced: ContextSectionPricing,
  ): {
    categories: Array<{ name: string; tokens: number; kind: 'used' | 'buffer' | 'free' }>
    skills?: { includedSkills: number; totalSkills: number; tokenCount: number; skillFrontmatter: Array<{ name: string; source: string; tokens: number }> }
    mcpTools?: Array<{ name: string; serverName: string; tokens: number; isLoaded: true }>
  } {
    const skillView = this.host.currentSkillView()
    const {
      systemTokens,
      systemToolsTokens,
      mcpToolsTokens,
      mcpInstructionsTokens,
      skillTokens,
      memoryTokens,
      checkpointTokens,
      autoMemoryTokens,
      mcpPrices,
      fixedTokens: estimated,
    } = priced
    // Clamped, not assumed: an authoritative sample smaller than the current
    // fixed pricing (a model switch, or a section that grew since) leaves the
    // conversation at 0 rather than negative. When the fixed sections alone
    // exceed the window (a tiny window, whose lite total the caller clamped to
    // fit), the rows over-state and Messages + Free sit at 0 — a genuinely
    // over-capacity request has no honest smaller split.
    const rawMessagesTokens = Math.max(0, totalTokens - estimated)
    // Instruction, skill-catalog and compaction-checkpoint messages live in
    // history, so the 'Memory Files', 'Skills' and 'Compaction checkpoint' rows
    // are carved out of the conversation residual (clamped when a sample is
    // smaller than the estimate); the rows still sum to totalTokens.
    const memoryUsed = Math.min(memoryTokens, rawMessagesTokens)
    const skillUsed = Math.min(skillTokens, rawMessagesTokens - memoryUsed)
    const checkpointUsed = Math.min(checkpointTokens, rawMessagesTokens - memoryUsed - skillUsed)
    const messagesTokens = rawMessagesTokens - memoryUsed - skillUsed - checkpointUsed
    const bufferTokens = autoCompactThreshold > 0 ? maxTokens - autoCompactThreshold : 0
    const freeTokens = Math.max(0, maxTokens - totalTokens - bufferTokens)

    const categories: Array<{ name: string; tokens: number; kind: 'used' | 'buffer' | 'free' }> = [
      { name: 'System prompt', tokens: systemTokens, kind: 'used' },
      { name: 'System tools', tokens: systemToolsTokens, kind: 'used' },
      ...(mcpToolsTokens > 0 ? [{ name: 'MCP tools', tokens: mcpToolsTokens, kind: 'used' as const }] : []),
      ...(mcpInstructionsTokens > 0
        ? [{ name: 'MCP server instructions', tokens: mcpInstructionsTokens, kind: 'used' as const }]
        : []),
      ...(skillUsed > 0 ? [{ name: 'Skills', tokens: skillUsed, kind: 'used' as const }] : []),
      ...(memoryUsed > 0 ? [{ name: 'Memory Files', tokens: memoryUsed, kind: 'used' as const }] : []),
      ...(autoMemoryTokens > 0 ? [{ name: 'Memory', tokens: autoMemoryTokens, kind: 'used' as const }] : []),
      ...(checkpointUsed > 0
        ? [{ name: 'Compaction checkpoint', tokens: checkpointUsed, kind: 'used' as const }]
        : []),
      { name: 'Messages', tokens: messagesTokens, kind: 'used' },
      ...(bufferTokens > 0 ? [{ name: 'Autocompact buffer', tokens: bufferTokens, kind: 'buffer' as const }] : []),
      { name: 'Free space', tokens: freeTokens, kind: 'free' },
    ]

    const listing = skillView.listing()
    const skills = listing.total > 0 && skillUsed > 0
      ? {
          includedSkills: listing.listed.length,
          totalSkills: listing.total,
          tokenCount: skillUsed,
          skillFrontmatter: listing.listed.map((s) => ({ name: s.name, source: s.source, tokens: estimateText(s.line) })),
        }
      : undefined

    const mcpPayload = (this.host.mcp()?.tools() ?? [])
      .filter((info) => mcpPrices.has(info.fqn))
      .map((info) => ({ name: info.name, serverName: info.server, tokens: mcpPrices.get(info.fqn)!, isLoaded: true as const }))

    return {
      categories,
      ...(skills ? { skills } : {}),
      ...(mcpPayload.length > 0 ? { mcpTools: mcpPayload } : {}),
    }
  }
}
