// Native context-usage accounting: projects the active model-history epoch
// onto context buckets with per-step provider calibration and reconciliation.
//
// Mirrors the opencode context-usage pipeline (project active messages into
// wire items, attribute them to buckets, auto-calibrate each post-initial step
// against the provider's measured prompt delta, reconcile the epoch total) but
// runs over our neutral event stream and our CJK-aware token estimator. Pure:
// no I/O, no session state; the native session supplies the event list, the
// structured system parts and the effective tool list.

import {
  CONTEXT_RAW_MAX_STEPS,
  CONTEXT_RAW_TOP_ITEMS,
  type CompactionCheckpointPart,
  type ContextBucket,
  type ContextBucketId,
  type ContextCache,
  type ContextItem,
  type ContextMedia,
  type ContextRawPart,
  type ContextReconcile,
  type ContextRef,
  type ContextStep,
  type ContextUsageDetail,
  type ContextWindowInfo,
} from '../../../shared/context-usage.js'
import { activeEpochEntries } from './session-log/replay.js'
import { estimateBlocks, estimateText, estimateToolSchema, ROLE_OVERHEAD } from './estimate.js'
import { classifyToolCall, snippet } from './context-usage-classify.js'
import { isRetainedThinkingBlock } from './vocabulary/types.js'
import type { ContentBlock, TokenUsage } from './vocabulary/types.js'
import type { AssistantMessage, ToolResultMessage } from './vocabulary/message.js'
import type { MessageSource } from './vocabulary/source.js'
import {
  isAgentInstructionsSource,
  isCompactionCheckpointSource,
  isConnectorContextSource,
  isSkillCatalogSource,
  isTeamMessageSource,
  isTeamNoticeSource,
} from './vocabulary/source.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'

export interface ContextFixedPart {
  id: string
  label: string
  labelKey?: string
  source: string
  bucket: ContextBucketId
  text: string
}

export interface ContextToolDefInput {
  name: string
  description: string
  schema: unknown
  mcp: boolean
  server?: string
}

export interface ContextWindowFacts {
  limit: number
  compactionTrigger?: number
  reserve?: number
  model?: string
}

export interface BuildContextUsageInput {
  events: readonly NativeSessionEvent[]
  systemParts: readonly ContextFixedPart[]
  tools: readonly ContextToolDefInput[]
  mcpToolNames: ReadonlySet<string>
  window: ContextWindowFacts
  topItems?: number
  maxSteps?: number
}

export interface ContextUsageBuild {
  detail: ContextUsageDetail
  rawParts: ContextRawPart[]
}

export interface MediaMeta {
  bytes: number
  width?: number
  height?: number
  mime: string
}

interface PendingItem {
  bucket: ContextBucketId
  item: ContextItem
  media?: MediaMeta
}

interface BucketAccumulator {
  tokens: number
  count: number
  items: ContextItem[]
  inTok: number
  outTok: number
}

/** Prompt tokens of one API round: uncached input plus both cache buckets. */
export function promptTokensOf(usage: TokenUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

function blockChars(block: ContentBlock): number {
  switch (block.type) {
    case 'text':
    case 'reasoning':
      return block.text.length
    case 'tool-call':
      return block.name.length + block.arguments.length
    default:
      return JSON.stringify(block).length
  }
}

function blockTokens(block: ContentBlock): number {
  return estimateBlocks([block])
}

export function mediaMetaOf(block: ContentBlock): MediaMeta | null {
  if (block.type === 'image') {
    if ('attachment' in block) {
      return {
        bytes: block.attachment.bytes,
        width: block.attachment.width,
        height: block.attachment.height,
        mime: block.attachment.mediaType,
      }
    }
    const b64Length = block.source?.data?.length ?? 0
    return { bytes: Math.round(b64Length * 0.75), mime: block.source?.media_type ?? 'image' }
  }
  if (block.type === 'file') {
    return { bytes: block.attachment.size, mime: 'application/octet-stream' }
  }
  return null
}

function compactionLabels(part: CompactionCheckpointPart | undefined): { label: string; labelKey: string } {
  if (part === 'context') return { label: 'Compaction context snapshot', labelKey: 'contextItem.compactionContext' }
  if (part === 'recent') return { label: 'Compaction recent context', labelKey: 'contextItem.compactionRecent' }
  return { label: 'Compaction summary', labelKey: 'contextItem.compactionSummary' }
}

export function instructionPathOf(section: string): string {
  const match = /^(?:Additional instructions from: |Updated instructions from: |Instructions removed: |Instructions from: )(.+)$/m.exec(section)
  return match?.[1]?.trim() ?? ''
}

export function splitInstructionSections(text: string): string[] {
  return text
    .split(/\n\n(?=(?:Additional instructions from: |Updated instructions from: |Instructions removed: |Instructions from: ))/)
    .filter((part) => part.length > 0)
}

function resolveChangeHint(source: MessageSource, path: string): string | undefined {
  if (!isAgentInstructionsSource(source)) return undefined
  const change = source.changes.find((entry) => entry.path === path)
  return change?.fileScope
}

function reconcile(measured: number, estimatedTotal: number): {
  kind: ContextReconcile
  scale: number
  unattributedTokens: number
} {
  if (measured <= 0) return { kind: { kind: 'no_request' }, scale: 1, unattributedTokens: 0 }
  if (estimatedTotal <= measured) {
    const residual = measured - estimatedTotal
    return {
      kind: { kind: 'under', residualPct: Math.round((residual / measured) * 100) },
      scale: 1,
      unattributedTokens: residual,
    }
  }
  const over = (estimatedTotal - measured) / measured
  const overPct = Math.max(1, Math.round(over * 100))
  if (over <= 0.05) {
    return { kind: { kind: 'tolerance', overPct }, scale: measured / estimatedTotal, unattributedTokens: 0 }
  }
  if (over <= 0.15) {
    return { kind: { kind: 'drift', overPct }, scale: measured / estimatedTotal, unattributedTokens: 0 }
  }
  return { kind: { kind: 'mismatch', overPct }, scale: 0, unattributedTokens: 0 }
}

function roundTokens(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
}

/** Build the structured breakdown + wire-order raw index for the active epoch. */
export function buildContextUsage(input: BuildContextUsageInput): ContextUsageBuild {
  const topItems = input.topItems ?? CONTEXT_RAW_TOP_ITEMS
  const maxSteps = input.maxSteps ?? CONTEXT_RAW_MAX_STEPS
  const events = input.events

  const settled = new Map<ContextBucketId, BucketAccumulator>()
  const pending: PendingItem[] = []
  const callItems = new Map<string, { pending: PendingItem; toolName: string; label: string }>()
  const rawParts: ContextRawPart[] = []
  const steps: ContextStep[] = []
  const media: ContextMedia = { count: 0, bytes: 0, dims: [] }

  let itemSeq = 0
  let rawOffset = 0
  let messageIndex = 0
  let prevPrompt: number | null = null
  let prevModel: string | null = null
  let misses = 0
  let compactionCount = 0
  for (const event of events) if (event.type === 'session/compact') compactionCount += 1

  const bucketOf = (id: ContextBucketId): BucketAccumulator => {
    let entry = settled.get(id)
    if (!entry) {
      entry = { tokens: 0, count: 0, items: [], inTok: 0, outTok: 0 }
      settled.set(id, entry)
    }
    return entry
  }

  const addRaw = (part: Omit<ContextRawPart, 'index' | 'offsetTokens'>): void => {
    rawParts.push({ index: rawParts.length, offsetTokens: rawOffset, ...part })
    rawOffset += Math.max(0, Math.round(part.tokens))
  }

  const pushPending = (entry: PendingItem): PendingItem => {
    pending.push(entry)
    return entry
  }

  /** Commit the pending items into buckets. When `delta` is non-null, scale
   *  them so their sum equals the provider's measured prompt delta (the last
   *  item absorbs rounding). */
  const commitPending = (delta: number | null): { primary?: ContextBucketId; label: string } => {
    const bucketSums = new Map<ContextBucketId, number>()
    let largest: { tokens: number; label: string } | null = null
    const estSum = pending.reduce((sum, entry) => sum + entry.item.tokens, 0)
    const ratio = delta !== null && estSum > 0 ? delta / estSum : 1
    let remaining = delta ?? 0
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]!
      let tokens: number
      if (delta === null) {
        tokens = entry.item.tokens
      } else if (i === pending.length - 1) {
        tokens = Math.max(0, remaining)
      } else {
        tokens = Math.min(roundTokens(entry.item.tokens * ratio), Math.max(0, remaining))
      }
      remaining -= tokens
      if (tokens <= 0) continue
      if (entry.media) {
        media.count += 1
        media.bytes += entry.media.bytes
        if (entry.media.width !== undefined && entry.media.height !== undefined && media.dims.length < 8) {
          media.dims.push({ width: entry.media.width, height: entry.media.height, mime: entry.media.mime })
        }
      }
      const bucket = bucketOf(entry.bucket)
      if (delta !== null && entry.item.tokens > 0) {
        const itemRatio = tokens / entry.item.tokens
        if (entry.item.inTok !== undefined) entry.item.inTok = roundTokens(entry.item.inTok * itemRatio)
        if (entry.item.outTok !== undefined) entry.item.outTok = roundTokens(entry.item.outTok * itemRatio)
      }
      // Keep the item's object identity: a tool call's pending item is shared
      // with callItems so a late tool result can still update the bucket.
      entry.item.tokens = tokens
      bucket.tokens += tokens
      bucket.count += 1
      bucket.inTok += entry.item.inTok ?? 0
      bucket.outTok += entry.item.outTok ?? 0
      bucket.items.push(entry.item)
      bucketSums.set(entry.bucket, (bucketSums.get(entry.bucket) ?? 0) + tokens)
      if (!largest || tokens > largest.tokens) largest = { tokens, label: entry.item.label }
    }
    let primary: ContextBucketId | undefined
    let best = -1
    for (const [id, tokens] of bucketSums) {
      if (tokens > best) {
        best = tokens
        primary = id
      }
    }
    pending.length = 0
    return { ...(primary ? { primary } : {}), label: largest?.label ?? '' }
  }

  const pushStep = (usage: TokenUsage, message: AssistantMessage, seq: number): void => {
    const prompt = promptTokensOf(usage)
    if (prompt <= 0) return
    const model = message.source.model
    const modelChanged = prevModel !== null && prevModel !== model
    const isFirst = prevPrompt === null || modelChanged
    const delta = isFirst ? prompt : prompt - prevPrompt!
    const cacheRead = usage.cacheReadTokens ?? 0
    const cacheWrite = usage.cacheWriteTokens ?? 0
    const input = usage.inputTokens
    if (!isFirst && delta < 0) {
      // The provider dropped prior-turn thinking on a new user turn: shrink
      // the accumulated reasoning bucket to keep the epoch sum honest.
      const reasoning = settled.get('reasoning')
      if (reasoning && reasoning.tokens > 0) {
        const keep = Math.max(0, reasoning.tokens + delta)
        const shrink = keep / reasoning.tokens
        reasoning.tokens = keep
        for (const item of reasoning.items) item.tokens = Math.round(item.tokens * shrink)
        reasoning.items = reasoning.items.filter((item) => item.tokens > 0)
        reasoning.count = reasoning.items.length
      }
    }
    let scaleDelta: number | null = null
    if (!isFirst && delta > 0) {
      const estSum = pending.reduce((sum, entry) => sum + entry.item.tokens, 0)
      if (estSum > 0) {
        const ratio = delta / estSum
        if (ratio >= 0.3 && ratio <= 3) scaleDelta = delta
      }
    }
    const committed = commitPending(scaleDelta)
    const reasoningTokens = message.content
      .filter(isRetainedThinkingBlock)
      .reduce((sum, block) => sum + (block.type === 'reasoning' ? blockTokens(block) : 0), 0)
    if (steps.length > 0 && !modelChanged && cacheRead / prompt < 0.5) misses += 1
    const step: ContextStep = {
      seq,
      messageId: message.id,
      model,
      prompt,
      input,
      output: usage.outputTokens,
      reasoning: reasoningTokens,
      cacheRead,
      cacheWrite,
      delta,
      ...(committed.primary ? { primary: committed.primary } : {}),
      label: committed.label || (isFirst ? 'initial request' : 'continuation'),
    }
    steps.push(step)
    prevPrompt = prompt
    prevModel = model
  }

  // ── Fixed setup: system prompt parts + tool schemas ──────────────────────
  let firstSystem = true
  for (let partIndex = 0; partIndex < input.systemParts.length; partIndex++) {
    const part = input.systemParts[partIndex]!
    if (part.text.length === 0) continue
    const tokens = estimateText(part.text) + (firstSystem ? ROLE_OVERHEAD : 0)
    firstSystem = false
    const ref: ContextRef = { kind: 'system', source: part.source, index: partIndex }
    const item: ContextItem = {
      id: `sys:${part.id}`,
      label: part.label,
      ...(part.labelKey ? { labelKey: part.labelKey } : {}),
      tokens,
      chars: part.text.length,
      ref,
    }
    pushPending({ bucket: part.bucket, item })
    addRaw({
      slot: 'system',
      wire: `system[${partIndex}]`,
      role: 'system',
      category: part.bucket,
      title: part.label,
      chars: part.text.length,
      tokens,
      meta: part.source,
      ref,
      text: part.text,
    })
  }
  for (const tool of input.tools) {
    const tokens = estimateToolSchema({ name: tool.name, description: tool.description, schema: tool.schema })
    const text = JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.schema })
    const ref: ContextRef = { kind: 'tools', name: tool.name }
    const item: ContextItem = {
      id: `tool:${tool.name}`,
      label: tool.name,
      ...(tool.server ? { hint: tool.server } : {}),
      tokens,
      chars: text.length,
      ref,
    }
    pushPending({ bucket: tool.mcp ? 'mcp_tools' : 'tool_catalog', item })
    addRaw({
      slot: 'tools',
      wire: `tools[${tool.name}]`,
      role: 'tools',
      category: tool.mcp ? 'mcp_tools' : 'tool_catalog',
      title: tool.name,
      chars: text.length,
      tokens,
      ...(tool.server ? { meta: tool.server } : {}),
      ref,
      text,
    })
  }

  // ── Epoch entries, in wire order ─────────────────────────────────────────
  const nextId = (prefix: string): string => `${prefix}:${++itemSeq}`

  const addUserMessage = (entry: {
    messageId: string
    source: MessageSource
    blocks: readonly ContentBlock[]
  }): void => {
    const { messageId, source, blocks } = entry
    messageIndex += 1
    const blockWire = (index: number) => (blocks.length > 1
      ? `messages[${messageIndex - 1}].content[${index}]`
      : `messages[${messageIndex - 1}]`)

    if (isAgentInstructionsSource(source)) {
      let firstItem = true
      let firstSection = true
      for (let bi = 0; bi < blocks.length; bi++) {
        const block = blocks[bi]!
        if (block.type !== 'text') continue
        const sections = splitInstructionSections(block.text)
        const blockToken = blockTokens(block) + (firstItem ? ROLE_OVERHEAD : 0)
        let itemIndex = 0
        for (const section of sections) {
          const path = instructionPathOf(section)
          const isIntro = path === ''
          const label = isIntro ? 'Workspace instructions' : path
          const hint = isIntro ? undefined : resolveChangeHint(source, path)
          pushPending({
            bucket: 'memory_files',
            item: {
              id: nextId('instruction'),
              label,
              ...(isIntro ? { labelKey: 'contextItem.workspaceInstructions' } : {}),
              ...(hint ? { hint } : {}),
              tokens: estimateText(section) + (firstSection ? ROLE_OVERHEAD : 0),
              chars: section.length,
              ref: { kind: 'instruction', source: 'agent-instructions', messageId, name: label, index: itemIndex },
            },
          })
          firstItem = false
          firstSection = false
          itemIndex += 1
        }
        addRaw({
          slot: 'messages',
          wire: blockWire(bi),
          role: 'user',
          category: 'memory_files',
          title: 'Workspace instructions',
          chars: block.text.length,
          tokens: blockToken,
          meta: 'agent-instructions',
          ref: { kind: 'instruction', source: 'agent-instructions', messageId, index: bi },
        })
      }
      return
    }

    if (isSkillCatalogSource(source)) {
      const block = blocks[0]
      if (block?.type === 'text') {
        const total = blockTokens(block) + ROLE_OVERHEAD
        const lines = block.text.split('\n')
        let entryTokens = 0
        const entries = Array.isArray(source.entries) ? source.entries : []
        for (const skill of entries) {
          const line = lines.find((candidate) => candidate.includes(skill.name)) ?? skill.name
          const tokens = Math.max(1, estimateText(line))
          entryTokens += tokens
          pushPending({
            bucket: 'skills',
            item: {
              id: nextId('skill'),
              label: skill.name,
              hint: 'catalog',
              tokens,
              chars: line.length,
              ref: { kind: 'part', messageId, blockIndex: 0, name: skill.name },
            },
          })
        }
        const remainder = Math.max(0, total - entryTokens)
        if (remainder > 0) {
          pushPending({
            bucket: 'skills',
            item: {
              id: nextId('skill'),
              label: 'Skill catalog',
              labelKey: 'contextItem.skillCatalog',
              tokens: remainder,
              chars: Math.max(0, block.text.length - entryTokens * 4),
              ref: { kind: 'part', messageId, blockIndex: 0 },
            },
          })
        }
        addRaw({
          slot: 'messages',
          wire: blockWire(0),
          role: 'user',
          category: 'skills',
          title: 'Skill catalog',
          chars: block.text.length,
          tokens: total,
          meta: 'skill-catalog',
          ref: { kind: 'part', messageId, blockIndex: 0 },
        })
      }
      return
    }

    if (isConnectorContextSource(source)) {
      const block = blocks[0]
      if (block?.type === 'text') {
        const total = blockTokens(block) + ROLE_OVERHEAD
        const sections = Array.isArray(source.sections) ? source.sections : []
        let sectionTokens = 0
        for (const section of sections) {
          const tokens = estimateText(section.text)
          sectionTokens += tokens
          pushPending({
            bucket: 'connector',
            item: {
              id: nextId('connector'),
              label: section.name,
              hint: 'connector',
              tokens,
              chars: section.text.length,
              ref: { kind: 'part', messageId, blockIndex: 0, name: section.name },
            },
          })
        }
        const remainder = Math.max(0, total - sectionTokens)
        if (remainder > 0) {
          pushPending({
            bucket: 'connector',
            item: {
              id: nextId('connector'),
              label: 'Connector runtime context',
              labelKey: 'contextItem.connectorContext',
              tokens: remainder,
              chars: 0,
              ref: { kind: 'part', messageId, blockIndex: 0 },
            },
          })
        }
        addRaw({
          slot: 'messages',
          wire: blockWire(0),
          role: 'user',
          category: 'connector',
          title: 'Connector runtime context',
          chars: block.text.length,
          tokens: total,
          meta: 'connector-context',
          ref: { kind: 'part', messageId, blockIndex: 0 },
        })
      }
      return
    }

    if (isCompactionCheckpointSource(source)) {
      for (let bi = 0; bi < blocks.length; bi++) {
        const block = blocks[bi]!
        if (block.type !== 'text') continue
        const { label, labelKey } = compactionLabels(source.part)
        const tokens = blockTokens(block) + (bi === 0 ? ROLE_OVERHEAD : 0)
        const ref: ContextRef = { kind: 'compaction', messageId, part: source.part }
        pushPending({
          bucket: 'compaction',
          item: {
            id: nextId('compaction'),
            label,
            labelKey,
            tokens,
            chars: block.text.length,
            ref,
          },
        })
        addRaw({
          slot: 'messages',
          wire: blockWire(bi),
          role: 'user',
          category: 'compaction',
          title: label,
          chars: block.text.length,
          tokens,
          meta: `compaction-${source.part}`,
          ref,
        })
      }
      return
    }

    const bucket: ContextBucketId = isTeamNoticeSource(source) ? 'notices' : 'chat'
    let firstItem = true
    for (let bi = 0; bi < blocks.length; bi++) {
      const block = blocks[bi]!
      const wire = blockWire(bi)
      const overhead = firstItem ? ROLE_OVERHEAD : 0
      firstItem = false
      if (block.type === 'text') {
        const label = snippet(block.text) || (bucket === 'notices' ? 'Notice' : 'User message')
        pushPending({
          bucket,
          item: {
            id: nextId('user'),
            label,
            tokens: blockTokens(block) + overhead,
            chars: block.text.length,
            ref: { kind: 'part', messageId, blockIndex: bi },
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'user',
          category: bucket,
          title: label,
          chars: block.text.length,
          tokens: blockTokens(block),
          ...(isTeamMessageSource(source) ? { meta: `team-message:${source.from}` } : {}),
          ref: { kind: 'part', messageId, blockIndex: bi },
        })
      } else if (block.type === 'image' || block.type === 'file') {
        const meta = mediaMetaOf(block)!
        const label = block.type === 'file' ? block.attachment.name : meta.mime
        pushPending({
          bucket: 'media',
          media: meta,
          item: {
            id: nextId('media'),
            label,
            tokens: blockTokens(block) + overhead,
            chars: blockChars(block),
            ref: { kind: 'part', messageId, blockIndex: bi },
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'user',
          category: 'media',
          title: label,
          chars: blockChars(block),
          tokens: blockTokens(block),
          meta: meta.mime,
          ref: { kind: 'part', messageId, blockIndex: bi },
        })
      } else {
        pushPending({
          bucket: 'notices',
          item: {
            id: nextId('notice'),
            label: block.type,
            tokens: blockTokens(block) + overhead,
            chars: blockChars(block),
            ref: { kind: 'part', messageId, blockIndex: bi },
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'user',
          category: 'notices',
          title: block.type,
          chars: blockChars(block),
          tokens: blockTokens(block),
          ref: { kind: 'part', messageId, blockIndex: bi },
        })
      }
    }
  }

  const addAssistantMessage = (entry: {
    message: AssistantMessage
    usage?: TokenUsage
    seq: number
  }): void => {
    const { message, usage, seq } = entry
    if (usage && promptTokensOf(usage) > 0) pushStep(usage, message, seq)
    messageIndex += 1
    const blocks = message.content.filter(isRetainedThinkingBlock)
    const blockWire = (index: number) => (blocks.length > 1
      ? `messages[${messageIndex - 1}].content[${index}]`
      : `messages[${messageIndex - 1}]`)
    let firstItem = true
    for (let bi = 0; bi < blocks.length; bi++) {
      const block = blocks[bi]!
      const wire = blockWire(bi)
      const overhead = firstItem ? ROLE_OVERHEAD : 0
      firstItem = false
      if (block.type === 'text') {
        const label = snippet(block.text) || 'Assistant reply'
        pushPending({
          bucket: 'chat',
          item: {
            id: nextId('reply'),
            label,
            tokens: blockTokens(block) + overhead,
            chars: block.text.length,
            ref: { kind: 'part', messageId: message.id, blockIndex: bi },
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'assistant',
          category: 'chat',
          title: label,
          chars: block.text.length,
          tokens: blockTokens(block),
          ref: { kind: 'part', messageId: message.id, blockIndex: bi },
        })
      } else if (block.type === 'reasoning') {
        const encrypted = block.redacted === true || block.text === ''
        const label = encrypted ? 'Encrypted thinking' : snippet(block.text) || 'Reasoning'
        pushPending({
          bucket: 'reasoning',
          item: {
            id: nextId('reasoning'),
            label,
            ...(encrypted ? { labelKey: 'contextItem.encryptedThinking' } : {}),
            tokens: blockTokens(block) + overhead,
            chars: block.text.length,
            ref: { kind: 'part', messageId: message.id, blockIndex: bi },
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'assistant',
          category: 'reasoning',
          title: label,
          chars: block.text.length,
          tokens: blockTokens(block),
          ...(encrypted ? { meta: 'thinking' } : {}),
          ref: { kind: 'part', messageId: message.id, blockIndex: bi },
        })
      } else if (block.type === 'tool-call') {
        const classified = classifyToolCall(block.name, block.arguments, input.mcpToolNames)
        const tokens = blockTokens(block) + overhead
        const ref: ContextRef = {
          kind: 'tool',
          messageId: message.id,
          blockIndex: bi,
          toolCallId: block.id,
          toolName: classified.toolName,
        }
        const pendingItem = pushPending({
          bucket: classified.bucket,
          item: {
            id: `tool:${block.id}`,
            label: classified.label,
            hint: classified.toolName,
            tokens,
            chars: blockChars(block),
            inTok: tokens,
            outTok: 0,
            ref,
          },
        })
        callItems.set(block.id, {
          pending: pendingItem,
          toolName: classified.toolName,
          label: classified.label,
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'assistant',
          category: classified.bucket,
          title: classified.label,
          chars: blockChars(block),
          tokens: blockTokens(block),
          meta: classified.toolName,
          ref,
        })
      } else {
        pushPending({
          bucket: 'notices',
          item: {
            id: nextId('notice'),
            label: block.type,
            tokens: blockTokens(block) + overhead,
            chars: blockChars(block),
            ref: { kind: 'part', messageId: message.id, blockIndex: bi },
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'assistant',
          category: 'notices',
          title: block.type,
          chars: blockChars(block),
          tokens: blockTokens(block),
          ref: { kind: 'part', messageId: message.id, blockIndex: bi },
        })
      }
    }
  }

  const addToolResult = (entry: { message: ToolResultMessage }): void => {
    const message = entry.message
    messageIndex += 1
    const blocks = message.content
    const blockWire = (index: number) => (blocks.length > 1
      ? `messages[${messageIndex - 1}].content[${index}]`
      : `messages[${messageIndex - 1}]`)
    const call = callItems.get(message.toolCallId)
    const toolName = call?.toolName ?? 'Tool result'
    let firstItem = true
    for (let bi = 0; bi < blocks.length; bi++) {
      const block = blocks[bi]!
      const wire = blockWire(bi)
      const overhead = firstItem ? ROLE_OVERHEAD : 0
      firstItem = false
      if (block.type === 'image' || block.type === 'file') {
        const meta = mediaMetaOf(block)!
        const label = block.type === 'file' ? block.attachment.name : meta.mime
        const ref: ContextRef = {
          kind: 'part',
          messageId: message.id,
          blockIndex: bi,
          toolCallId: message.toolCallId,
          toolName,
        }
        pushPending({
          bucket: 'media',
          media: meta,
          item: {
            id: nextId('media'),
            label,
            hint: toolName,
            tokens: blockTokens(block) + overhead,
            chars: blockChars(block),
            ref,
          },
        })
        addRaw({
          slot: 'messages',
          wire,
          role: 'tool',
          category: 'media',
          title: label,
          chars: blockChars(block),
          tokens: blockTokens(block),
          meta: meta.mime,
          ref,
        })
        continue
      }
      const tokens = blockTokens(block) + overhead
      const chars = blockChars(block)
      if (call) {
        const item = call.pending.item
        item.tokens += tokens
        item.chars += chars
        item.outTok = (item.outTok ?? 0) + tokens
        if (!pending.includes(call.pending)) {
          // A later step already committed the call; fold the late result into
          // the same item and bucket totals instead of a detached copy.
          const acc = settled.get(call.pending.bucket)
          if (acc && acc.items.includes(item)) {
            acc.tokens += tokens
            acc.outTok += tokens
          }
        }
      } else {
        pushPending({
          bucket: 'other_tools',
          item: {
            id: nextId('tool-result'),
            label: block.type === 'text' ? snippet(block.text) || 'Tool result' : 'Tool result',
            hint: toolName,
            tokens,
            chars,
            outTok: tokens,
            ref: { kind: 'part', messageId: message.id, blockIndex: bi, toolCallId: message.toolCallId, toolName },
          },
        })
      }
      addRaw({
        slot: 'messages',
        wire,
        role: 'tool',
        category: call ? call.pending.bucket : 'other_tools',
        title: call?.label ?? 'Tool result',
        chars,
        tokens: blockTokens(block),
        meta: toolName,
        ref: { kind: 'part', messageId: message.id, blockIndex: bi, toolCallId: message.toolCallId, toolName },
      })
    }
  }

  for (const entry of activeEpochEntries(events)) {
    switch (entry.kind) {
      case 'compaction': {
        const { label, labelKey } = compactionLabels(entry.part)
        const tokens = estimateText(entry.text) + ROLE_OVERHEAD
        const ref: ContextRef = { kind: 'compaction', seq: entry.seq, part: entry.part }
        pushPending({
          bucket: 'compaction',
          item: {
            id: nextId('compaction'),
            label,
            labelKey,
            tokens,
            chars: entry.text.length,
            ref,
          },
        })
        addRaw({
          slot: 'messages',
          wire: `messages[${messageIndex}]`,
          role: 'user',
          category: 'compaction',
          title: label,
          chars: entry.text.length,
          tokens,
          meta: `compaction-${entry.part}`,
          ref,
        })
        messageIndex += 1
        break
      }
      case 'context': {
        const label = 'Session context'
        const tokens = estimateText(entry.text) + ROLE_OVERHEAD
        const ref: ContextRef = { kind: 'context', seq: entry.seq }
        pushPending({
          bucket: 'notices',
          item: {
            id: nextId('context'),
            label,
            labelKey: 'contextItem.sessionContext',
            tokens,
            chars: entry.text.length,
            ref,
          },
        })
        addRaw({
          slot: 'messages',
          wire: `messages[${messageIndex}]`,
          role: 'user',
          category: 'notices',
          title: label,
          chars: entry.text.length,
          tokens,
          ref,
        })
        messageIndex += 1
        break
      }
      case 'skill': {
        const tokens = estimateText(entry.text) + ROLE_OVERHEAD
        const ref: ContextRef = { kind: 'skill', seq: entry.seq, name: entry.name }
        pushPending({
          bucket: 'skills',
          item: {
            id: nextId('skill-body'),
            label: entry.name,
            hint: 'invoked',
            tokens,
            chars: entry.text.length,
            ref,
          },
        })
        addRaw({
          slot: 'messages',
          wire: `messages[${messageIndex}]`,
          role: 'user',
          category: 'skills',
          title: entry.name,
          chars: entry.text.length,
          tokens,
          meta: 'skill-invocation',
          ref,
        })
        messageIndex += 1
        break
      }
      case 'supplement': {
        const label = snippet(entry.text) || 'Supplement'
        const tokens = estimateText(entry.text) + ROLE_OVERHEAD
        const ref: ContextRef = { kind: 'supplement', seq: entry.seq }
        pushPending({
          bucket: 'notices',
          item: {
            id: nextId('supplement'),
            label,
            labelKey: 'contextItem.supplement',
            tokens,
            chars: entry.text.length,
            ref,
          },
        })
        addRaw({
          slot: 'messages',
          wire: `messages[${messageIndex}]`,
          role: 'user',
          category: 'notices',
          title: label,
          chars: entry.text.length,
          tokens,
          meta: 'supplement',
          ref,
        })
        messageIndex += 1
        break
      }
      case 'user':
        addUserMessage({
          messageId: entry.message.id,
          source: entry.message.source,
          blocks: entry.message.content,
        })
        break
      case 'assistant':
        addAssistantMessage({ message: entry.message, usage: entry.usage, seq: entry.seq })
        break
      case 'tool':
        addToolResult({ message: entry.message })
        break
    }
  }

  // No measured step yet: commit the raw estimates for the upcoming request.
  if (steps.length === 0) commitPending(null)

  const bucketsRaw: Array<{
    id: ContextBucketId
    estimatedTokens: number
    count: number
    items: ContextItem[]
    inTok: number
    outTok: number
  }> = []
  let estimatedTotal = 0
  for (const [id, acc] of settled) {
    if (acc.tokens <= 0) continue
    estimatedTotal += acc.tokens
    bucketsRaw.push({
      id,
      estimatedTokens: acc.tokens,
      count: acc.count,
      items: acc.items.toSorted((a, b) => b.tokens - a.tokens).slice(0, topItems),
      inTok: acc.inTok,
      outTok: acc.outTok,
    })
  }
  bucketsRaw.sort((a, b) => b.estimatedTokens - a.estimatedTokens)

  const lastStep = steps.length > 0 ? steps[steps.length - 1]! : null
  const measured = lastStep?.prompt ?? 0
  const recon = reconcile(measured, estimatedTotal)
  const scale = recon.kind.kind === 'tolerance' || recon.kind.kind === 'drift' ? recon.scale : null
  const scaled = (value: number): number => (scale === null ? value : roundTokens(value * scale))
  const buckets: ContextBucket[] = bucketsRaw.map((bucket) => {
    const items = scale === null
      ? bucket.items
      : bucket.items.map((item) => ({
          ...item,
          tokens: scaled(item.tokens),
          ...(item.inTok !== undefined ? { inTok: scaled(item.inTok) } : {}),
          ...(item.outTok !== undefined ? { outTok: scaled(item.outTok) } : {}),
        }))
    const inTok = scaled(bucket.inTok)
    const outTok = scaled(bucket.outTok)
    return {
      id: bucket.id,
      tokens: scaled(bucket.estimatedTokens),
      estimatedTokens: bucket.estimatedTokens,
      count: bucket.count,
      items,
      ...(inTok > 0 ? { inTok } : {}),
      ...(outTok > 0 ? { outTok } : {}),
    }
  })
  // Absorb per-bucket rounding into the largest bucket so the scaled rows sum
  // exactly to the measured prompt.
  if (scale !== null && buckets.length > 0) {
    const sum = buckets.reduce((total, bucket) => total + bucket.tokens, 0)
    const diff = roundTokens(measured) - sum
    if (diff !== 0) {
      const first = buckets[0]!
      const next = Math.max(0, first.tokens + diff)
      const applied = next - first.tokens
      first.tokens = next
      let largest: ContextItem | null = null
      for (const item of first.items) {
        if (!largest || item.tokens > largest.tokens) largest = item
      }
      if (largest) largest.tokens = Math.max(0, largest.tokens + applied)
    }
  }

  const cache: ContextCache = {
    last: lastStep
      ? { input: lastStep.input, cacheRead: lastStep.cacheRead, cacheWrite: lastStep.cacheWrite }
      : { input: 0, cacheRead: 0, cacheWrite: 0 },
    session: {
      input: steps.reduce((sum, step) => sum + step.input, 0),
      cacheRead: steps.reduce((sum, step) => sum + step.cacheRead, 0),
      cacheWrite: steps.reduce((sum, step) => sum + step.cacheWrite, 0),
    },
    misses,
  }

  const window: ContextWindowInfo = {
    measured,
    limit: input.window.limit,
    ...(input.window.compactionTrigger !== undefined ? { compactionTrigger: input.window.compactionTrigger } : {}),
    ...(input.window.reserve !== undefined ? { reserve: input.window.reserve } : {}),
    lastOutput: lastStep?.output ?? 0,
    lastReasoning: lastStep?.reasoning ?? 0,
    ...(input.window.model ? { model: input.window.model } : {}),
  }

  return {
    detail: {
      window,
      compacted: compactionCount > 0,
      compactionCount,
      estimatedTotal,
      buckets,
      steps: steps.length > maxSteps ? steps.slice(-maxSteps) : steps,
      cache,
      media,
      reconcile: recon.kind,
      unattributedTokens: recon.unattributedTokens,
    },
    rawParts,
  }
}
