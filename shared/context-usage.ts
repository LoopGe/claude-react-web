// Shared wire contract for the detailed context-usage breakdown (the side-panel
// Context tab and the ContextOrb / Settings Context surfaces consume the same
// shape). The server (native provider) producers and the client renderers both
// import this module, so bucket ids, refs and raw-part shapes cannot drift.

/** Canonical bucket ids. Grouping (Session vs Setup & rules) and localization
 *  are client concerns; the server only emits these stable ids. */
export type ContextBucketId =
  // Session: conversation-owned content of the current epoch.
  | 'compaction'
  | 'chat'
  | 'reasoning'
  | 'files'
  | 'shell'
  | 'agents'
  | 'other_tools'
  | 'media'
  | 'notices'
  // Setup & rules: fixed prompt scaffolding and injected configuration.
  | 'baseline'
  | 'tool_catalog'
  | 'mcp_tools'
  | 'mcp_instructions'
  | 'skills'
  | 'memory_files'
  | 'memory'
  | 'connector'
  // Client-synthesized reconciliation residual (not a server bucket).
  | 'unattributed'

export const SESSION_BUCKET_IDS = [
  'compaction',
  'chat',
  'reasoning',
  'files',
  'shell',
  'agents',
  'other_tools',
  'media',
  'notices',
] as const satisfies readonly ContextBucketId[]

export const SETUP_BUCKET_IDS = [
  'baseline',
  'tool_catalog',
  'mcp_tools',
  'mcp_instructions',
  'skills',
  'memory_files',
  'memory',
  'connector',
] as const satisfies readonly ContextBucketId[]

export const CONTEXT_BUCKET_IDS = [
  ...SESSION_BUCKET_IDS,
  ...SETUP_BUCKET_IDS,
] as const satisfies readonly ContextBucketId[]

export function isContextBucketId(value: unknown): value is ContextBucketId {
  return typeof value === 'string' && (CONTEXT_BUCKET_IDS as readonly string[]).includes(value)
}

/** Provenance pointer from an item back to the exact wire piece it priced.
 *  The raw/part endpoint resolves these against the live native session. */
export const CONTEXT_REF_KINDS = [
  'system',
  'tools',
  'instruction',
  'message',
  'part',
  'tool',
  'compaction',
  'context',
  'skill',
  'supplement',
] as const

export type ContextRefKind = (typeof CONTEXT_REF_KINDS)[number]

export function isContextRefKind(value: unknown): value is ContextRefKind {
  return typeof value === 'string' && (CONTEXT_REF_KINDS as readonly string[]).includes(value)
}

/** Compaction checkpoint floor parts persisted on `session/compact`: context
 *  snapshot, structured summary, and the retained verbatim recent tail. */
export type CompactionCheckpointPart = 'context' | 'summary' | 'recent'

export interface ContextRef {
  kind: ContextRefKind
  /** Producer/source identifier (system parts, instruction source, tools name). */
  source?: string
  name?: string
  index?: number
  messageId?: string
  blockIndex?: number
  toolCallId?: string
  toolName?: string
  /** Event seq for events without a message identity (compaction floor,
   *  session/context, session/skill, session/supplement). */
  seq?: number
  /** Compaction checkpoint part. */
  part?: CompactionCheckpointPart
}

export interface ContextItem {
  id: string
  /** Canonical (English) structural label, or raw user content. */
  label: string
  /** When set, the client localizes the label and ignores `label` text. */
  labelKey?: string
  labelCount?: number
  /** Short secondary hint (e.g. global/project for memory files). */
  hint?: string
  tokens: number
  chars: number
  ref?: ContextRef
  inTok?: number
  outTok?: number
}

export interface ContextBucket {
  id: ContextBucketId
  /** Display tokens after reconciliation scaling (what the UI shows). */
  tokens: number
  /** Unscaled committed estimate (used by the mismatch display). */
  estimatedTokens: number
  /** Total item count; may exceed `items.length` (top-N truncation). */
  count: number
  items: ContextItem[]
  inTok?: number
  outTok?: number
}

export interface ContextStep {
  seq: number
  messageId: string
  model: string
  /** Measured prompt tokens for this request: input + cacheRead + cacheWrite. */
  prompt: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  /** Prompt growth vs the previous step (reset at model switch). */
  delta: number
  primary?: ContextBucketId
  label: string
}

export interface ContextCacheTokens {
  input: number
  cacheRead: number
  cacheWrite: number
}

export interface ContextCache {
  last: ContextCacheTokens
  /** Sum over the current epoch's measured steps. */
  session: ContextCacheTokens
  misses: number
}

export interface ContextMedia {
  count: number
  bytes: number
  dims: Array<{ width: number; height: number; mime: string }>
}

export type ContextReconcileKind = 'no_request' | 'under' | 'tolerance' | 'drift' | 'mismatch'

export interface ContextReconcile {
  kind: ContextReconcileKind
  /** Estimate excess over measured, percent (tolerance/drift/mismatch). */
  overPct?: number
  /** Residual shortfall under measured, percent (under). */
  residualPct?: number
}

export interface ContextWindowInfo {
  measured: number
  limit: number
  compactionTrigger?: number
  reserve?: number
  lastOutput: number
  lastReasoning: number
  model?: string
}

/** Everything the Context tab's new views need, additive to the legacy
 *  `ContextUsage` wire shape. */
export interface ContextUsageDetail {
  window: ContextWindowInfo
  compacted: boolean
  compactionCount: number
  /** Sum of pre-scale committed bucket estimates. */
  estimatedTotal: number
  buckets: ContextBucket[]
  steps: ContextStep[]
  cache: ContextCache
  media: ContextMedia
  reconcile: ContextReconcile
  unattributedTokens: number
}

export type ContextRawSlot = 'system' | 'tools' | 'messages'
export type ContextRawRole = 'system' | 'tools' | 'user' | 'assistant' | 'tool'

export interface ContextRawPart {
  index: number
  slot: ContextRawSlot
  wire: string
  role: ContextRawRole
  category: ContextBucketId
  title: string
  chars: number
  tokens: number
  offsetTokens: number
  meta?: string
  ref?: ContextRef
  /** Present only when the raw index was requested with `includePrompt`. */
  text?: string
}

export interface ContextRawInfo {
  sessionId: string
  throughSeq: number
  source: 'live' | 'estimated'
  model?: string
  measuredPrompt: number
  parts: ContextRawPart[]
}

export interface ContextPartImage {
  name?: string
  mime: string
  bytes: number
  width?: number
  height?: number
  omitted?: boolean
  /** Same-origin URL for a stored attachment preview (image refs). */
  url?: string
  /** Inline data URL for legacy base64 blocks (capped). */
  dataUrl?: string
  nonImage?: boolean
}

export interface ContextPartSection {
  kind: 'input' | 'output' | 'error'
  label: string
  text: string
  tokens: number
}

export interface ContextPartText {
  ok: boolean
  error?: string
  meta?: string
  chars?: number
  truncated?: boolean
  text?: string
  sections?: ContextPartSection[]
  images?: ContextPartImage[]
}

/** Raw-output caps mirrored from the opencode inspector. */
export const CONTEXT_RAW_MAX_TEXT_CHARS = 120_000
/** Marker appended to capped raw text; the client localizes it before display. */
export const CONTEXT_RAW_TRUNCATED_MARK = '\n\n… (truncated)'
export const CONTEXT_RAW_MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const CONTEXT_RAW_TOP_ITEMS = 12
export const CONTEXT_RAW_MAX_STEPS = 200
