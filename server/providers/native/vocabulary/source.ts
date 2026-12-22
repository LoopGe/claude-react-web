// Neutral message provenance for the native provider core: where a message
// came from (MessageSource), what shape of context it carries (ContextForm),
// and the opaque adapter-owned replay blob (ReplayEnvelope). Imports ONLY the
// sibling brand helper — zero SDK or host-domain imports (the neutrality pin
// in ./neutrality.test.ts covers this directory). Mirrors DSH dsh-llm's
// provenance model, native-tailored.

import type { ToolCallId } from './brand.js'
import type { CompactionCheckpointPart } from '../../../../shared/context-usage.js'

/** Provider identity carried by every model-sourced message. `replayState`
 *  is opaque to core — the adapter stores its own replay data here (a
 *  ReplayEnvelope in practice) and core never inspects it. */
export interface AssistantProviderMetadata {
  provider: string
  model: string
  replayState?: unknown
}

export interface ModelMessageSource extends AssistantProviderMetadata {
  kind: 'model'
}

export interface ToolMessageSource {
  kind: 'tool'
  callId: ToolCallId
}

export interface SystemPromptMessageSource {
  kind: 'system-prompt'
}

/** Session-opening context snapshot reconstructed from a `session/context`
 *  event — model-visible provenance, not a human prompt. */
export interface ContextMessageSource {
  kind: 'context'
}

/** One instruction-file transition carried by an `agent-instructions`
 *  message. `scope` is the internal `<dirKey>\0<candidate>` reconciliation
 *  key; `path` is the model-facing display path. */
export interface AgentInstructionChange {
  action: 'set' | 'replace' | 'remove'
  scope: string
  path: string
  /** SHA-1 of the rendered content for set/replace; absent for remove. */
  digest?: string
  /** Absolute source path (hook dispatch / host diagnostics; not model text). */
  absolutePath?: string
  /** Source file scope for InstructionsLoaded's memory_type. */
  fileScope?: 'user' | 'project' | 'local'
  /** Contributing memory-source id (`builtin` / `<pluginId>.<local>`), used to
   *  hold this scope's directory group when its source fails as a whole. */
  source?: string
}

/** Internal reconciliation scope key: `<dirKey>\0<candidate>` (NUL cannot
 *  appear in a directory key or candidate file name). */
export function agentInstructionScopeKey(dirKey: string, candidate: string): string {
  return `${dirKey}\u0000${candidate}`
}

/** Split an instruction scope key back into its directory key and candidate. */
export function parseAgentInstructionScopeKey(scopeKey: string): { dirKey: string; candidate: string } {
  const separator = scopeKey.indexOf('\u0000')
  return separator === -1
    ? { dirKey: scopeKey, candidate: '' }
    : { dirKey: scopeKey.slice(0, separator), candidate: scopeKey.slice(separator + 1) }
}

/** Narrow an arbitrary message source to the workspace-instruction source. */
export function isAgentInstructionsSource(source: unknown): source is AgentInstructionsMessageSource {
  return source !== null
    && typeof source === 'object'
    && (source as { kind?: unknown }).kind === 'agent-instructions'
}

/** Durable workspace-instructions context: a sourced user message carrying
 *  the baseline chain or one reconciliation batch of changes. */
export interface AgentInstructionsMessageSource {
  kind: 'agent-instructions'
  form: 'instructions'
  /** Marks a complete baseline message (initial or replacement). */
  baseline?: true
  /** Discovery identity of the baseline (cwd + base + candidate set). */
  baselineIdentity?: string
  changes: readonly AgentInstructionChange[]
}

/** One published skill-catalog entry: normalized/capped description, '' for
 *  name-only entries. */
export interface SkillCatalogEntry {
  readonly name: string
  readonly description: string
}

/** Durable skill-catalog context: a sourced user message carrying the serialized
 *  model-facing skill listing (initial or replacement). */
export interface SkillCatalogSource {
  kind: 'skill-catalog'
  form: 'catalog'
  /** Marks a replacement catalog rather than this session's first publication. */
  update?: true
  /** Some discovery failed; entries contain only confirmed skills. */
  incomplete?: true
  entries: readonly SkillCatalogEntry[]
}

/** Narrow an arbitrary message source to the skill-catalog source. */
export function isSkillCatalogSource(source: unknown): source is SkillCatalogSource {
  return source !== null
    && typeof source === 'object'
    && (source as { kind?: unknown }).kind === 'skill-catalog'
}

/** Durable connector runtime context: a sourced user message carrying the
 *  host-generated connector guidance / CLI path sections (initial or
 *  replacement snapshot). Model-visible, hidden from the transcript. */
export interface ConnectorContextSource {
  kind: 'connector-context'
  form: 'snapshot'
  sections: readonly ContextSnapshotSection[]
}

export function isConnectorContextSource(source: unknown): source is ConnectorContextSource {
  return source !== null
    && typeof source === 'object'
    && (source as { kind?: unknown }).kind === 'connector-context'
}

/** A team message delivered as a user turn by the host (Agent Team). The
 *  sender name travels in `from`; the model-facing text keeps its sender
 *  prefix, so this source is purely transcript provenance. */
export interface TeamMessageSource {
  kind: 'team-message'
  from: string
}

/** A team notice (turn completion / approval wait notice) delivered as a user
 *  turn by the host. */
export interface TeamNoticeSource {
  kind: 'team-notice'
  from: string
}

export function isTeamMessageSource(source: unknown): source is TeamMessageSource {
  return source !== null && typeof source === 'object' && (source as { kind?: unknown }).kind === 'team-message'
}

/** Automation-delivered prompt run: provenance for a user turn sent by the
 *  automation runner. */
export interface AutomationMessageSource {
  kind: 'automation'
  automationId: string
  name: string
  run: number
}

export function isAutomationMessageSource(source: unknown): source is AutomationMessageSource {
  return (
    source !== null &&
    typeof source === 'object' &&
    (source as { kind?: unknown }).kind === 'automation' &&
    typeof (source as { automationId?: unknown }).automationId === 'string' &&
    typeof (source as { name?: unknown }).name === 'string' &&
    typeof (source as { run?: unknown }).run === 'number'
  )
}

export function isTeamNoticeSource(source: unknown): source is TeamNoticeSource {
  return source !== null && typeof source === 'object' && (source as { kind?: unknown }).kind === 'team-notice'
}

/** Compaction checkpoint floor: the synthetic messages that replace the
 *  pre-compact conversation. In-place compact tags both the captured context
 *  snapshot ('context') and the summary ('summary'); manual compact seeds tag
 *  the summary alone. This provenance exists on reconstructed model-history
 *  messages for context accounting — the durable seed event keeps its normal
 *  user source + isCompactSummary flag, and the wire adapter ignores source. */
export interface CompactionCheckpointSource {
  kind: 'compaction-checkpoint'
  part: CompactionCheckpointPart
}

/** Narrow an arbitrary message source to the compaction checkpoint floor. */
export function isCompactionCheckpointSource(source: unknown): source is CompactionCheckpointSource {
  return source !== null
    && typeof source === 'object'
    && (source as { kind?: unknown }).kind === 'compaction-checkpoint'
}

/** Merge-extensible (declaration merging): native producers declare their
 *  OWN source kinds here (subagent continuation, compact summary, skill
 *  injection, supplement) — there is deliberately no catch-all kind, so an
 *  unregistered producer cannot masquerade as a core source. */
export interface MessageSourceMap {
  user: { kind: 'user' }
  model: ModelMessageSource
  tool: ToolMessageSource
  'system-prompt': SystemPromptMessageSource
  context: ContextMessageSource
  'agent-instructions': AgentInstructionsMessageSource
  'skill-catalog': SkillCatalogSource
  'connector-context': ConnectorContextSource
  'team-message': TeamMessageSource
  'team-notice': TeamNoticeSource
  'automation': AutomationMessageSource
  'compaction-checkpoint': CompactionCheckpointSource
}

/** Derived from the mergeable map, so it widens as producers merge kinds in. */
export type MessageSource = MessageSourceMap[keyof MessageSourceMap]

/** The closed context-form axis: what kind of context a message injects.
 *  Closed on purpose — consumers switch + assertNever over it. */
export type ContextForm = 'instructions' | 'catalog' | 'snapshot' | 'notice' | 'relay' | 'recall'

export interface ContextSnapshotSection {
  readonly name: string
  readonly text: string
}

/** Discriminated context-form payload, mixed into a source by intersection.
 *  A form cannot be chosen without its required fields: `snapshot` carries
 *  `sections`, `notice` carries `summary`; the formless member (`form?:
 *  never`) is an ordinary message with no context form. */
export type ContextFormed =
  | { readonly form?: never }
  | { readonly form: 'instructions' }
  | { readonly form: 'catalog' }
  | { readonly form: 'snapshot'; readonly sections: readonly ContextSnapshotSection[] }
  | { readonly form: 'notice'; readonly summary: string }
  | { readonly form: 'relay' }
  | { readonly form: 'recall' }

/** Cap for notice-form summaries; longer text is ellipsized, never silently
 *  truncated without a marker. */
export const CONTEXT_SUMMARY_MAX_CHARS = 120

/** Bound a notice summary to CONTEXT_SUMMARY_MAX_CHARS: at or under the cap
 *  unchanged, beyond it the first CONTEXT_SUMMARY_MAX_CHARS chars + '…'. */
export function boundContextSummary(s: string): string {
  return s.length <= CONTEXT_SUMMARY_MAX_CHARS ? s : s.slice(0, CONTEXT_SUMMARY_MAX_CHARS) + '…'
}

/** Opaque replay blob, adapter-owned: core stores and forwards it verbatim
 *  (on ModelMessageSource.replayState) and never reads inside. `blocks`
 *  entries align 1:1 with emitted blocks; a length mismatch discards the
 *  envelope (assembler settlement). Only the adapter instance that owns both
 *  the historical and the target provider may consume it. */
export interface ReplayEnvelope {
  response: unknown
  blocks?: readonly unknown[]
}
