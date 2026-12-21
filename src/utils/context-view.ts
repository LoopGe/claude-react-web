// Pure presentation model for the Context tab (and the shared breakdown
// surfaces). Consumes the structured `buckets` payload when present and falls
// back to the legacy `categories` rows for older/dormant snapshots.

import type { ContextUsage } from '../types/context-usage'
import type { TFunction } from '../i18n/useT'
import type { ChatKey } from '../../shared/i18n/dictionaries/en/chat'
import {
  SESSION_BUCKET_IDS,
  type ContextBucket,
  type ContextBucketId,
  type ContextItem,
  type ContextReconcile,
  type ContextStep,
} from '../../shared/context-usage'
import { contextUsageStats, contextWindowTokens } from './context-usage'

export type ContextViewGroup = 'session' | 'setup'

export interface ContextViewBucket {
  id: ContextBucketId
  group: ContextViewGroup
  tokens: number
  estimatedTokens: number
  share: number
  count: number
  items: ContextItem[]
  inTok?: number
  outTok?: number
}

export interface ContextViewCache {
  lastHit: number | null
  sessionHit: number | null
  low: boolean
  scope: 'compaction' | 'session'
  stepCount: number
  lastRead: number
  lastWrite: number
  misses: number
}

export interface ContextView {
  hasStructured: boolean
  buckets: ContextViewBucket[]
  sessionBuckets: ContextViewBucket[]
  setupBuckets: ContextViewBucket[]
  unattributed: { tokens: number; share: number } | null
  deferred: Array<{ name: string; tokens: number }>
  steps: ContextStep[]
  reconcile: ContextReconcile
  /** Denominator behind every bucket/unattributed share (mismatch uses the
   *  unscaled estimate total; otherwise measured when present). */
  shareDenom: number
  measured: number
  estimatedTotal: number
  usedTokens: number | null
  max: number | null
  usedPct: number | null
  level: 'ok' | 'warn' | 'danger'
  threshold: number | undefined
  thresholdPct: number | null
  bufferTokens: number
  freeTokens: number
  autoCompactOff: boolean
  media: { count: number; bytes: number; dims: Array<{ width: number; height: number; mime: string }> } | null
  cache: ContextViewCache | null
  compacted: boolean
  overLimit: boolean
}

const SESSION_SET: ReadonlySet<ContextBucketId> = new Set(SESSION_BUCKET_IDS)

export function contextBucketGroup(id: ContextBucketId): ContextViewGroup {
  return SESSION_SET.has(id) ? 'session' : 'setup'
}

function legacyBucketForName(name: string): ContextBucketId | null {
  const key = name.trim().toLowerCase()
  if (key.startsWith('mcp tools')) return 'mcp_tools'
  if (key.startsWith('mcp server instructions')) return 'mcp_instructions'
  if (key === 'system prompt') return 'baseline'
  if (key === 'system tools') return 'tool_catalog'
  if (key === 'skills') return 'skills'
  if (key === 'memory files') return 'memory_files'
  if (key === 'memory') return 'memory'
  if (key.startsWith('compaction checkpoint')) return 'compaction'
  if (key === 'messages') return 'chat'
  return null
}

function legacyBuckets(usage: ContextUsage | null): ContextBucket[] {
  const out: ContextBucket[] = []
  for (const [index, row] of (usage?.categories ?? []).entries()) {
    if (row.kind !== 'used' || !(row.tokens > 0)) continue
    // Unknown legacy categories land in the client-synthesized `unattributed`
    // bucket (Setup group, matching the old "config & rules" fallback) and
    // merge instead of colliding on one bucket id.
    const id = legacyBucketForName(row.name) ?? 'unattributed'
    const item: ContextItem = {
      id: `legacy:${index}:${row.name}`,
      label: row.name,
      tokens: row.tokens,
      chars: 0,
    }
    const existing = out.find((bucket) => bucket.id === id)
    if (existing) {
      existing.tokens += row.tokens
      existing.estimatedTokens += row.tokens
      existing.count += 1
      existing.items.push(item)
      continue
    }
    out.push({
      id,
      tokens: row.tokens,
      estimatedTokens: row.tokens,
      count: 1,
      items: [item],
    })
  }
  return out
}

function ratioHit(read: number, input: number, write: number): number | null {
  const denom = read + input + write
  if (denom <= 0) return null
  return Math.round((read / denom) * 100)
}

/** Build the presentation model for one merged (lite + detailed) snapshot. */
export function buildContextView(usage: ContextUsage | null): ContextView {
  const stats = contextUsageStats(usage)
  const max = contextWindowTokens(usage)
  const structured = Array.isArray(usage?.buckets) && usage.buckets.length > 0
  const rawBuckets: ContextBucket[] = structured ? usage!.buckets! : legacyBuckets(usage)
  const measured = usage?.window?.measured ?? 0
  const estimatedTotal = usage?.estimatedTotal
    ?? rawBuckets.reduce((sum, bucket) => sum + bucket.estimatedTokens, 0)
  const reconcile: ContextReconcile = usage?.reconcile ?? { kind: 'no_request' }
  // Mismatch shows unscaled estimates, so shares must be relative to the
  // estimate total (otherwise the rows could sum past 100%).
  const denom = reconcile.kind === 'mismatch'
    ? Math.max(1, estimatedTotal)
    : measured > 0
      ? measured
      : Math.max(1, estimatedTotal || stats.usedTokens || 1)

  const buckets: ContextViewBucket[] = rawBuckets
    .filter((bucket) => bucket.tokens > 0 || bucket.estimatedTokens > 0)
    .map((bucket) => ({
      id: bucket.id,
      group: contextBucketGroup(bucket.id),
      tokens: bucket.tokens,
      estimatedTokens: bucket.estimatedTokens,
      share: bucket.tokens / denom,
      count: bucket.count,
      items: bucket.items,
      inTok: bucket.inTok,
      outTok: bucket.outTok,
    }))

  const unattributedTokens = usage?.unattributedTokens ?? 0
  const unattributed = unattributedTokens > 0
    ? { tokens: unattributedTokens, share: unattributedTokens / denom }
    : null

  const usedTokens = stats.usedTokens ?? (measured > 0 ? measured : estimatedTotal || null)
  const usedPct = stats.bounded
    ?? (max != null && max > 0 && usedTokens != null ? Math.min(100, Math.max(0, (usedTokens / max) * 100)) : null)

  const autoCompactOff = usage?.autoCompactEnabled === false
  const threshold = stats.threshold ?? usage?.window?.compactionTrigger
  const thresholdPct = stats.thresholdPct
    ?? (typeof threshold === 'number' && threshold > 0 && max != null && max > 0 ? (threshold / max) * 100 : null)
  const bufferTokens = typeof threshold === 'number' && threshold > 0 && max != null && max > 0
    ? Math.max(0, max - threshold)
    : 0
  const freeTokens = max != null && max > 0 && usedTokens != null
    ? Math.max(0, max - usedTokens - bufferTokens)
    : 0

  const cacheRaw = usage?.cache
  let cache: ContextViewCache | null = null
  if (cacheRaw) {
    const last = cacheRaw.last
    const session = cacheRaw.session
    const stepCount = usage?.steps?.length ?? 0
    const sessionHit = ratioHit(session.cacheRead, session.input, session.cacheWrite)
    cache = {
      lastHit: ratioHit(last.cacheRead, last.input, last.cacheWrite),
      sessionHit,
      low: stepCount >= 3 && sessionHit != null && sessionHit < 50,
      scope: usage?.compacted ? 'compaction' : 'session',
      stepCount,
      lastRead: last.cacheRead,
      lastWrite: last.cacheWrite,
      misses: cacheRaw.misses,
    }
  } else if (usage && usage.totalTokens != null && usage.totalTokens > 0 && usage.cacheReadTokens != null) {
    cache = {
      lastHit: ratioHit(usage.cacheReadTokens, usage.totalTokens - usage.cacheReadTokens - (usage.cacheCreationTokens ?? 0), usage.cacheCreationTokens ?? 0),
      sessionHit: null,
      low: false,
      scope: 'session',
      stepCount: 0,
      lastRead: usage.cacheReadTokens,
      lastWrite: usage.cacheCreationTokens ?? 0,
      misses: 0,
    }
  }

  const sessionBuckets = buckets.filter((bucket) => bucket.group === 'session')
  const setupBuckets = buckets.filter((bucket) => bucket.group === 'setup')
  const overLimit = (measured > 0 && usage?.window != null && measured > usage.window.limit)
    || (usedTokens != null && max != null && max > 0 && usedTokens > max)

  return {
    hasStructured: structured,
    buckets,
    sessionBuckets,
    setupBuckets,
    unattributed,
    deferred: (usage?.categories ?? [])
      .filter((row) => row.kind === 'deferred' && row.tokens > 0)
      .map((row) => ({ name: row.name, tokens: row.tokens })),
    steps: usage?.steps ?? [],
    reconcile,
    shareDenom: denom,
    measured,
    estimatedTotal,
    usedTokens,
    max,
    usedPct,
    level: stats.level,
    threshold,
    thresholdPct,
    bufferTokens,
    freeTokens,
    autoCompactOff,
    media: usage?.media ?? null,
    cache,
    compacted: usage?.compacted === true,
    overLimit,
  }
}

/** Share-of-used percent label: whole percents from 2% up, one decimal below. */
export function formatContextShare(share: number | null): string {
  if (share == null || !Number.isFinite(share)) return '—'
  const pct = share * 100
  if (pct <= 0) return '0%'
  if (pct >= 2) return `${Math.round(pct)}%`
  return `${pct.toFixed(1)}%`
}

/** Localized bucket labels (icons live in side-panel/context/BucketGlyph). */
export const BUCKET_LABEL_KEYS: Record<ContextBucketId, ChatKey> = {
  compaction: 'contextPage.bucket.compaction',
  chat: 'contextPage.bucket.chat',
  reasoning: 'contextPage.bucket.reasoning',
  files: 'contextPage.bucket.files',
  shell: 'contextPage.bucket.shell',
  agents: 'contextPage.bucket.agents',
  other_tools: 'contextPage.bucket.other_tools',
  media: 'contextPage.bucket.media',
  notices: 'contextPage.bucket.notices',
  baseline: 'contextPage.bucket.baseline',
  tool_catalog: 'contextPage.bucket.tool_catalog',
  mcp_tools: 'contextPage.bucket.mcp_tools',
  mcp_instructions: 'contextPage.bucket.mcp_instructions',
  skills: 'contextPage.bucket.skills',
  memory_files: 'contextPage.bucket.memory_files',
  memory: 'contextPage.bucket.memory',
  connector: 'contextPage.bucket.connector',
  unattributed: 'contextPage.bucket.unattributed',
}

export function bucketLabel(t: TFunction<'chat'>, id: ContextBucketId): string {
  const key = BUCKET_LABEL_KEYS[id]
  return key ? t(key) : id
}

/** Localize a structured item label (labelKey wins over the English label). */
export function itemLabel(
  t: TFunction<'chat'>,
  item: Pick<ContextItem, 'label' | 'labelKey' | 'labelCount'>,
): string {
  if (item.labelKey) {
    const key = item.labelKey as ChatKey
    return item.labelCount != null ? t(key, { count: item.labelCount }) : t(key)
  }
  return item.label
}

export const BUCKET_TOOLS_IN_OUT: ReadonlySet<ContextBucketId> = new Set([
  'files',
  'shell',
  'agents',
  'other_tools',
])

