// Neutral core contract for the native provider (design R1, Task 7). This is
// the interface the neutral core (T10's NativeSession) implements and the host
// adapter's wrapNativeCore wraps. It lives core-side (native/) and imports ONLY
// neutral modules — the vocabulary, neutral shared/* refs, and the
// provider-neutral steering vocabulary — so the core can implement it without
// importing the host-side adapter or any SDK / host-contract type. The host
// adapter (native-host-frame-adapter.ts) owns the translation between this
// neutral surface and the SDK-shaped ProviderSessionHandle.
//
// R1 cut: the core owns the neutral turn engine + persistence + emission; the
// adapter owns host-input identity (receivedAt re-keyed onto the neutral uuid),
// the lease callbacks (which wrap the core's neutral persistence outcomes),
// copyConsumedAt / projectFileBlocksForProvider, and the handle translation.
// Host-contract types (AgentUserMessage / AgentMessage / ProviderSessionHandle)
// stay on the wrapper, never here.

import type { RequestMessage } from './vocabulary/message.js'
import type { NativeBackgroundAgentHandle, NativeBackgroundAgentRequest } from './ports.js'
import type { NativeCoreFrame } from './vocabulary/live-frame.js'
import type { NativeFileAttachment } from '../../../shared/attachment-types.js'
import type { ImageAttachmentRef } from '../../../shared/image-attachment.js'
import type { SessionToolProfile } from '../../../shared/tool-profile.js'
import type { SandboxStatus } from '../../../shared/sandbox.js'
import type { SupplementOutcome } from '../steering-format.js'
import type { HookEvent } from '../../../shared/hooks.js'
import type { HookDecision } from './hooks/types.js'
import type { HookDispatchContext } from './hooks/engine.js'
import type { TaskOutputDelta as NativeTaskOutputDelta } from '../../../shared/task-output.js'
import type { MemoryExternalStore, MemoryStoreSnapshot } from '../../../shared/memory-store.js'

/** The durable raw-user persistence outcome the core reports per prompt.
 *  `appended` converts an attachment deletion lease to a log reference;
 *  `failed` releases an abandoned prompt. A retryable pre-append failure emits
 *  no outcome (the lease is retained until append or withdrawal). */
export type NativePersistenceOutcome = 'appended' | 'failed'

/** The drain context (T10 fix Q1). `'withdrawal'` abandons the queued prompts
 *  (fire terminal 'failed' → release pairing + send lease); `'transfer'` moves
 *  them to a respawned session (release pairing silently, preserve the send
 *  lease across the re-enqueue). */
export type NativeDrainMode = 'withdrawal' | 'transfer'

/** Neutral attachment occurrence (full-log, for compact hydration). Structurally
 *  identical to the host's ProviderAttachmentOccurrence; defined here so the
 *  core contract carries no host-contract import. `blockPath` is [contentIndex]
 *  for direct user content, [outerContentIndex, innerContentIndex] for a nested
 *  tool-result file. */
export interface NativeAttachmentOccurrence {
  messageUuid: string
  blockPath: readonly number[]
  attachment: NativeFileAttachment
}

/** Neutral interrupt receipt: the neutral uuids of user turns the core dropped
 *  from its own queue because the interrupt carried `cancelQueued`. The adapter
 *  maps these back to host uuids for the manager's withdrawal accounting. */
export interface NativeInterruptReceipt {
  cancelledQueued?: string[]
}

/** Estimated pressure of the round about to stream, passed to the host with
 *  a `pressure` compaction request. */
export interface NativeTurnCompactionPressure {
  totalTokens: number
  maxTokens: number
  threshold: number
  model: string
}

/** Host-bound mid-turn compaction request: the native loop asks the host to
 *  compact the shared model history at a round boundary (pressure) or after a
 *  provider-confirmed context overflow. Resolves true only when the host
 *  actually replaced the history in place. */
export interface NativeTurnCompactionRequest {
  trigger: 'pressure' | 'context-overflow'
  signal: AbortSignal
  pressure?: NativeTurnCompactionPressure
}

/** Neutral effective settings the NEXT main-thread turn will use. */
export interface NativeEffectiveSettings {
  model: string
  permissionMode?: string
  effortLevel?: string
  agent: string | null
}

/** Neutral pre-persona base values for rebuilding the same base configuration
 *  on a conversation reset. Every field is present (including explicit
 *  undefined) — the manager must not substitute effective values. */
export interface NativeResetBaseSettings {
  model: string
  permissionMode: string | undefined
  effortLevel: string | undefined
  skills: string[] | 'all' | undefined
  toolProfile: SessionToolProfile | undefined
}

/** The neutral core surface. `messages` is the live emission channel
 *  (NativeCoreFrame); input arrives as neutral RequestMessage via enqueue /
 *  enqueueControl; the persistence-outcome callbacks are assignable slots the
 *  adapter wires to translating functions. Control reads / switches are typed
 *  neutrally (string args, unknown / neutral returns) — the adapter delegates
 *  them straight through to the SDK-shaped handle. */
export interface NativeSessionCore {
  /** The session id stamped on every projected live frame envelope. */
  readonly sessionId: string
  /** Live neutral emission: assistant bundles, raw passthrough events, and the
   *  live-only operational frames. The adapter projects each to an SDK frame. */
  readonly messages: AsyncIterable<NativeCoreFrame>
  /** Enqueue a neutral user turn (starts a turn when the pump consumes it). */
  enqueue(msg: RequestMessage): void
  /** Enqueue a neutral control message (joins the conversation without starting
   *  a turn — the compact hand-off seed). */
  enqueueControl(msg: RequestMessage): void
  /** Queue host-supplied startup context for the NEXT turn (the task restart
   *  reminder). Never starts a turn. */
  queueStartupContext?(text: string): void
  /** Key injected skill bodies to ONE queued prompt (keyed by its durable
   *  id). The turn that consumes that prompt renders the bodies after the
   *  prompt and records each as `session/skill`, the `/name` seam. Unlike
   *  `queueStartupContext` a mention never drifts to a different turn: it is
   *  read only by the prompt it names. A prompt that never turns (steered away,
   *  withdrawn) leaves its entry unread; the core bounds the map.
   *
   *  `maxBytes` is the turn's TOTAL ceiling for those bodies, derived by the
   *  host from the model window. The core spends it by fair share and decides
   *  which bodies fit, because only the core can see `SKILL.md` sizes. */
  queueSkillMentions?(uuid: string, names: readonly string[], maxBytes: number): void
  /** Remove and return queued neutral user turns not yet consumed. The drain
   *  MODE decides the terminal outcome (T10 fix Q1):
   *  - `'withdrawal'` (default): the prompts are ABANDONED (interrupt cancelQueued
   *    / clearQueued). The core fires a terminal `'failed'` persistence outcome
   *    per entry, so the adapter releases the host↔neutral pairing AND the host
   *    lease callback releases the manager's attachment send lease.
   *  - `'transfer'`: the prompts are MOVED to a respawned session (the manager's
   *    respawnInPlace drain → re-enqueue). The core fires NO outcome — the adapter
   *    releases the pairing SILENTLY and the manager's send lease is PRESERVED
   *    across the transfer (the re-enqueue never re-acquires it). The manager
   *    owns the lease decision for this path (it also releases the lease itself
   *    on the withdrawal leg-1 drain and on failed-resume abandonment).
   *  The adapter maps each drained message back to its host AgentUserMessage. */
  drainQueued(mode?: NativeDrainMode): RequestMessage[]
  /** Drop queued neutral user turns (withdrawal); returns the count dropped. */
  clearQueued(): number
  /** Remove ONE queued neutral user turn by id (single-message cancel).
   *  Returns null when the id is not queued — including the parked durable
   *  head, whose append retry owns it. Fires the same terminal 'failed'
   *  persistence outcome as a 'withdrawal' drain, so the adapter releases the
   *  host pairing and the manager's send lease for exactly this message. */
  withdrawQueued(uuid: string): RequestMessage | null
  readonly queueDepth: number
  readonly closed: boolean
  readonly abortSignal: AbortSignal
  /** Resolves when the core's execution actually exits. Native runs in-process,
   *  so this resolves immediately; never rejects. */
  readonly processExited: Promise<unknown>
  /** True while a pre-append failure has parked the head prompt and paused the
   *  turn loop (the durable-retry pause). */
  readonly awaitingDurableRetry?: boolean

  /** Neutral persistence-outcome callbacks. The adapter assigns translating
   *  functions that look up the paired host message and fire the host lease
   *  callbacks (copyConsumedAt bridges the consumption stamp). */
  onUserMessageConsumed?: (msg: RequestMessage) => void
  onUserMessagePersistence?: (msg: RequestMessage, outcome: NativePersistenceOutcome) => void
  onSupplementDelivered?: (uuid: string, outcome: SupplementOutcome) => void

  /** Mid-run steering (neutral): admit a supplement while a turn is live; drain
   *  undelivered entries; close admission at turn end. */
  enqueueSupplement?(entry: { uuid: string; text: string }): boolean
  drainSupplements?(): Array<{ uuid: string }>
  noteTurnSettled?(): void
  /** In-process host ack: the session pump processed this turn's terminal
   *  frame; `drain` is the queued-prompt materialization it started. The core
   *  waits for it before an injection-only turn so queued user input wins the
   *  idle window (T23). Only armed when opts.hostSettlesTurn is set. */
  noteHostTurnSettled?(drain?: Promise<unknown>): void
  readonly steeringActive?: boolean

  /** Neutral-typed control reads / switches. */
  compactInPlace?(summary: string, opts: { uuid: string; timestamp: string; summaryUuid?: string; trigger?: 'auto' | 'manual'; recentText?: string }): Promise<void>
  /** The single hook decision point (the trigger seams delegate here). The host
   *  adapter wraps it into the handle's two-argument dispatchHook, constructing
   *  the dispatch context internally (session abort signal; hasContext:false for
   *  the non-REPL compact events, RS §12.2). */
  dispatchHook?(event: HookEvent, input: Record<string, unknown>, ctx: HookDispatchContext): Promise<HookDecision>
  seedCompactSummary?(summary: string, opts: { uuid: string; timestamp: string; attachments: readonly NativeFileAttachment[] }): Promise<void>
  getAttachmentOccurrences?(): readonly NativeAttachmentOccurrence[]
  getAttachmentCatalog?(): readonly NativeFileAttachment[]
  getSkillCompactionEntries?(): readonly { afterUserUuid: string; body: string }[]
  /** The authoritative NEUTRAL model history for compaction input: the uncapped
   *  replay (`historyFromEvents`), already floored at the last compact and with
   *  sidechain internals excluded (subagent RESULTS remain in the main history).
   *  The host adapter projects this to SDK shape and recovers the floor summary
   *  identity — the core exposes ONLY neutral RequestMessage[], never SDK. */
  getCompactionHistory?(): RequestMessage[]
  /** The LIVE in-memory model history for a mid-turn compaction started at a
   *  round boundary: already floored at the last compact, main-thread only,
   *  and includes live-only context messages the log replay omits. */
  getLiveCompactionHistory?(): RequestMessage[]
  /** Monotonic revision of the live model history; bumped on every mutation so
   *  the host can verify the summary input stayed stable before splicing. */
  getHistoryRevision?(): number
  /** The LAST compact boundary's neutral facts — the summary text the model
   *  continues from and the context snapshot captured at compaction time — or
   *  null when the log has no compact. The adapter matches these against the
   *  floor messages to mark the summary `isCompactSummary` and to drop the
   *  context snapshot from the summarizer input (it is not a human turn). */
  getCompactionBoundary?(): { text: string; context: string; recent?: string } | null
  getContextUsage?(opts?: { detail?: 'summary' | 'full' }): Promise<unknown>
  getContextUsageRaw?(opts?: { includePrompt?: boolean }): Promise<unknown>
  getContextUsagePart?(ref: unknown): Promise<unknown>
  /** Synchronous settled-context facts for the host adapter's result-frame
   *  enrichment (turn-tail spec). Null until a window resolution has settled
   *  for the CURRENT model — the adapter reads this in the delivery path and
   *  must never await resolution there. */
  getContextUsageFactsSync?(): { totalTokens: number; maxTokens: number; model: string } | null
  /** The realpath-validated auto-memory roots — null until the spawn/settings
   *  seed settles (a rejected override never settles). The host adapter exposes
   *  this so the permission broker's memory exemption engages only against roots
   *  the write-isolation guard actually validated, never a lexical alias the
   *  core refused (a cwd-internal junction into an external store included). */
  readonly autoMemoryRoots?: { ownDir: string; external: MemoryExternalStore[] } | null
  /** Read-only audit snapshot of the auto-memory store (session Settings →
   *  Memory). Null before the roots seed settles; never creates or writes. */
  getMemoryStore?(): Promise<MemoryStoreSnapshot | null>
  /** Launch a plugin-initiated background nested agent in this session. */
  launchBackgroundAgent?(req: NativeBackgroundAgentRequest): Promise<NativeBackgroundAgentHandle>
  /** Bounded read of ONE topic file by bare filename. Null = absent file /
   *  unknown store; a malformed name is a 400, a realpath escape is refused
   *  by the port's guard. */
  readMemoryFileAudit?(source: 'own' | string, filename: string): Promise<{ content: string; truncated: boolean; bytes: number } | null>
  getEffectiveSettings?(): NativeEffectiveSettings
  /** Effective sandbox status for SessionInfo; undefined = off / bypass. */
  getSandboxStatus?(): SandboxStatus | undefined
  getResetBaseSettings?(): NativeResetBaseSettings
  getUsage?(): Promise<unknown>
  /** Whole-log session statistics (see shared/session-stats.ts). */
  getSessionStats?(): Promise<unknown>
  /** `force` re-appends the durable session/title event when one already
   *  exists (the explicit regenerate path); the default keeps the first. */
  generateTitle?(description: string, images?: readonly ImageAttachmentRef[], opts?: { force?: boolean }): Promise<unknown>

  interrupt?(opts?: { cancelQueued?: boolean }): Promise<NativeInterruptReceipt | void>
  abort(): void
  destroy(reason?: string): Promise<void> | void

  backgroundTasks?(toolUseId?: string): Promise<boolean>
  stopTask?(taskId: string): Promise<void>
  /** Live stdout/stderr tail of one background shell / monitor run (the
   *  TasksPanel output pane's channel). One `reset` snapshot, coalesced
   *  increments, then `closed`; null = unknown run or no byte lane. */
  subscribeTaskOutput?(taskId: string): { iterable: AsyncIterable<NativeTaskOutputDelta>; unsubscribe: () => void } | null
  setModel?(model?: string): Promise<void>
  setPermissionMode?(mode: string): Promise<void>
  /** Re-point the session's launch directory between turns. Rejects while a
   *  turn is in flight or an EnterWorktree isolation is open. The next turn,
   *  tool call and hook payload read the new directory. */
  setWorkingDirectory?(cwd: string): Promise<void>
  /** Replace the additional working directories (absolute, normalized by the
   *  host) between turns. Rejects while a turn is in flight. */
  setAdditionalDirectories?(dirs: readonly string[]): Promise<void>
  applyFlagSettings?(settings: Record<string, unknown>): Promise<void>
  setMaxThinkingTokens?(tokens: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null): Promise<void>
  supportedModels?(): Promise<unknown>
  supportedCommands?(): Promise<unknown>
  supportedAgents?(): Promise<unknown>
  mcpServerStatus?(): Promise<unknown>
  readMcpResource?(serverName: string, uri: string): Promise<unknown>
  reconnectMcpServer?(name: string): Promise<void>
  toggleMcpServer?(name: string, enabled: boolean): Promise<void>
  setMcpServers?(servers: Record<string, unknown>): Promise<unknown>
  setMcpPermissionModeOverride?(serverName: string, mode: 'default' | 'auto' | null): Promise<{ warning?: string }>
  reloadPlugins?(): Promise<unknown>
  reloadSkills(): Promise<unknown>
  readFile?(path: string, options?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }): Promise<unknown>
  seedReadState?(path: string, mtime: number): Promise<void>
  listSubagents?(): Promise<string[]>
}