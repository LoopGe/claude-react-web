// server/providers/native/loop.ts
//
// The neutral turn engine (design R1/R2/R4, Task 9). runTurn folds the
// protocol-neutral CanonicalEvent stream through the shared BlockAssembler into
// neutral ContentBlocks, emits neutral live frames (AssistantFrame + the R2
// RawStreamEvent passthrough + first-class tool results + the terminal result
// OperationalFrame), and keeps the model history NEUTRAL (RequestMessage[]).
// The per-round API request is built by the wire adapter
// (projectNativeHistoryToWire); the SDK projection of the emitted frames belongs
// to the host boundary (native-session's emission wiring), never here. The loop
// core imports the neutral vocabulary + the wire/canonical boundaries, not the
// SDK frame constructors.
import {
  createAssistantMessage,
  createToolResultMessage,
  freezeMessage,
  type RequestMessage,
  type ToolResultMessage,
} from './vocabulary/message.js'
import { finishReasonOf, parseToolInput, type ContentBlock, type TokenUsage, type ToolCallBlock } from './vocabulary/types.js'
import type { StreamChunk } from './vocabulary/stream.js'
import type { NativeCoreFrame, TurnPhase } from './vocabulary/live-frame.js'
import type { ToolResultTiming } from './vocabulary/session-event.js'
import { BlockAssembler } from './vocabulary/assembler.js'
import { brandString } from './vocabulary/brand.js'
import type { CanonicalEvent, CanonicalUsagePartial } from './canonical.js'
import type { WireStreamRequest } from './wire/protocol.js'
import type { FrameContext } from './vocabulary/frame-context.js'
import type { NativeTaskManager } from './task-manager.js'
import type { ToolDef, ToolOutcome } from './tools/types.js'
import { executeToolBatch, executionModeOf, type PreparedCall } from './tool-batch.js'
import type { NativeSandboxExecution } from './sandbox-types.js'
import { withoutSandboxEscalationFields, type PermissionEvidence, type SandboxBoundary, type SandboxEscalationGrant } from '../../../shared/sandbox-escalation.js'
import type { HookDecision, HookEvent } from './hooks/types.js'
import type { HookDispatchContext } from './hooks/engine.js'
import { isPlainObject } from '../../../shared/type-guards.js'
import { isImageRefBlock } from '../../../shared/image-attachment.js'
import { SliceBudget } from '../../cooperative-yield.js'

/** The loop's live emission union: the core frame language plus a first-class
 *  tool result. Tool results travel as a ToolResultMessage (the host adapter's
 *  NativeHostFrame projection already handles role-'tool'); NativeCoreFrame
 *  itself stays unchanged so the adapter's exhaustive switches remain green.
 *  T10/T17 may formally fold tool results into the core emission union. */
export type NativeLoopFrame = NativeCoreFrame | ToolResultMessage

/** A persisted tool result: the durable identity plus the neutral first-class
 *  tool message (full canonical content, files included). The session projects
 *  it to the legacy log event shape until the v3 format lands (T11). */
export interface PersistedToolResult {
  uuid: string
  message: ToolResultMessage
  /** PostToolUse classifier assertion accompanying this result (RS §3). The
   *  engine merges/ties it to the rewrite; the seam preserves it on the durable
   *  record so the hook fact is not silently dropped. Native has no result-side
   *  permission-classifier consumer yet (the host auto-classifier runs
   *  pre-execution on the action), so delivery to a classifier is a follow-up
   *  vocabulary/session seam — carrying it here keeps it bound to the call. */
  classifierContext?: string
  /** Execution wall-clock for the durable `tool/result` timing (absent for
   *  results that never executed: denials, aborts, capped calls). */
  timing?: ToolResultTiming
}

/** The working directory NOW: a getter-backed session cwd (EnterWorktree
 *  switches it between tool calls) or a fixed string for nested runs. */
function liveCwd(deps: LoopDeps): string {
  return typeof deps.cwd === 'function' ? deps.cwd() : deps.cwd
}

/** Result of the host permission gate for one tool call. `sandboxEscalation`
 *  is present only when the user approved a one-shot escalation for this exact
 *  call; it grants execution-only privileges to `ToolContext` and is never
 *  derived from tool input. */
export interface PermissionDecision {
  allowed: boolean
  input: Record<string, unknown>
  message?: string
  questionResult?: boolean
  interrupt?: boolean
  sandboxEscalation?: SandboxEscalationGrant
}

export interface LoopDeps {
  /** One API round, in NEUTRAL terms: the wire adapter (native-session's
   *  streamFor → the configured WireProtocol) owns the projection. `thinking`/
   *  `outputFormat` are OPTIONAL per-request overrides the session resolves
   *  OVER its live defaults. The main turn loop passes neither (session
   *  behavior unchanged); the hook verdict rounds pass thinking-disabled
   *  (+ json_schema for prompt) through this same shape.
   *
   *  CONTRACT: a clean end of the iterable means the API message COMPLETED
   *  (message_delta observed). An attempt that fails — a dropped or truncated
   *  body, a stall the server closed, a mid-stream `error` event — must
   *  either be retried inside the implementation or THROW; it must never end
   *  silently, because the loop settles a zero-block round as the model's
   *  final answer (the 2026-12-07 empty-stream incident). The wire protocol
   *  adapter enforces this; the loop trusts it rather than re-deriving
   *  completion from block shapes. */
  stream(req: WireStreamRequest): AsyncIterable<CanonicalEvent>
  tools: ToolDef[]
  /** Maximum number of model API rounds for this prompt. A final-round
   *  tool_use receives a synthetic error result instead of being executed. */
  maxTurns?: number
  /** Maximum concurrency-safe tool calls of one assistant message that may
   *  overlap (DSH `maxParallelToolCalls`). Exclusive calls are barriers and
   *  never overlap. Default `DEFAULT_MAX_PARALLEL_TOOL_CALLS` (10). */
  maxParallelToolCalls?: number
  /** Live per-turn facts shared with the session's settlement path (see
   *  TurnStats). Absent for nested runners (structured runs / subagents),
   *  which emit no terminal result and never need an abort settlement. */
  turnStats?: TurnStats
  tasks: NativeTaskManager
  /** The session's working directory; every ToolContext is built from it —
   *  LIVE (a getter) so a mid-turn EnterWorktree/ExitWorktree changes where the
   *  very next tool call runs, exactly as the CLI chdirs. A plain string is
   *  the nested/one-shot runner shape. */
  cwd: string | (() => string)
  /** Containment roots beyond cwd for tool path validation (Read/Write/Edit
   *  and the search tools): the user's additional working directories plus
   *  (main-turn only) the validated auto-memory roots. A LIVE getter so a
   *  mid-turn memory-settings change aligns with the permission broker's live
   *  exemption roots (both read the same validated roots). Absent for
   *  runners that own their own ToolContext. Returns undefined when there is
   *  no root beyond cwd (the closed sandbox). */
  extraRoots?: () => { write: readonly string[]; read: readonly string[] } | undefined
  /** Team write-scope guard passed into every tool ToolContext (main and
   *  nested runs alike). Called by Write/Edit/NotebookEdit after resolving
   *  the final target path. Absent outside Team mode. */
  assertWriteAllowed?: (targetPath: string) => Promise<void>
  /** Per-call process-sandbox execution. The runner hands the SAME live cwd
   *  and roots the ToolContext receives, so a nested run gets its narrower
   *  roots. Absent = no sandbox (off / bypassPermissions). */
  sandbox?: (input: { cwd: string; extraRoots?: { write: readonly string[]; read: readonly string[] } }) => NativeSandboxExecution | undefined
  /** `questionResult` is the broker's internal marker for an AskUserQuestion
   *  denial that carries the user's ANSWER (answer / clarify / malformed).
   *  It is never set for aborts, session-close denials, missing handlers or
   *  ordinary permission denials. `evidence` carries the calling tool's
   *  permission facts — `readOnlyHint` (the resolved ToolDef's read-only
   *  metadata; for MCP tools the server's annotation), the live cwd, writable
   *  roots, and the tool's sandbox boundary — to the host permission gate. */
  requestPermission(toolName: string, input: Record<string, unknown>, toolUseId: string, signal: AbortSignal, evidence: PermissionEvidence): Promise<PermissionDecision>
  /** Hook decision point (T8). The per-call tool block dispatches PreToolUse
   *  BEFORE requestPermission (RS §5): allow/deny short-circuit the permission
   *  request, ask/defer/no-decision enter it. Absent = no hook engine wired.
   *  The session owns the engine + config re-collection; a nested Agent runner
   *  supplies a scoped wrapper that stamps its sidechain parent and agent
   *  identity. */
  dispatchHook?: (event: HookEvent, input: Record<string, unknown>, ctx: HookDispatchContext) => Promise<HookDecision>
  /** The running subagent's identity (`agent_id` / `agent_type` on every hook
   *  input). Absent on the main thread. */
  agent?: { id: string; type: string }
  /** A nested Agent turn must NOT dispatch the main-thread `Stop` hook: its
   *  completion is the parent's `SubagentStop`, dispatched by the Agent runner
   *  after runTurn returns. */
  suppressStopHook?: boolean
  emit(frame: NativeLoopFrame): void
  /** Append the canonical result exactly once. The same UUID is passed to the
   * live UI frame, so disk replay and live rendering share identity. */
  persistToolResult(result: PersistedToolResult): void
  system: string
  /** Emit the terminal result frame at the end of the turn (default true). A
   *  nested (sidechain) runner sets this to false: its frames belong to a
   *  parent tool, and the parent's own turn owns the single terminal result. */
  emitResult?: boolean
  /** The session's LIVE fast-mode intent, read when the result frame is
   *  emitted so the terminal frame reports the state the next turn would use.
   *  Absent = the provider has no fast mode (the field is then omitted). */
  fastModeState?: () => 'on' | 'off'
  /** Mid-run steering: drain supplements queued since the previous round.
   *  Called at the TOP of every iteration (before the API request); each
   *  entry's `text` is ALREADY the wrapped guidance, appended to history
   *  verbatim. The session's drain owns persistence and the delivery callback
   *  — the loop neither wraps nor reports. Absent for the nested Agent runner
   *  (a subagent never consumes main-thread steering). */
  drainSupplement?: () => Promise<Array<{ uuid: string; text: string }>>
  /** Mid-turn task-notification delivery: drain background-task / Monitor
   *  injections queued since the previous round. Called at the TOP of every
   *  iteration (before the API request), sibling to drainSupplement. Each
   *  entry's `text` is the durable `<task-notification>` XML body, appended to
   *  history verbatim. The session's drain owns persistence and the conversation
   *  frame emission — the loop neither wraps nor reports. Hook-rewake wakes are
   *  NEVER drained here (the session filters them out); they stay idle-only via
   *  the pump's wake branch. Absent for the nested Agent runner. */
  drainInjection?: () => Promise<Array<{ uuid: string; text: string }>>
  /** Workspace-instruction context for the next request, drained at the TOP of
   *  every round after steering/injections: durable and already persisted on
   *  the main thread, ephemeral in-memory for nested runs. The loop appends
   *  returned messages verbatim (full sourced UserMessage). Absent when no
   *  controller is wired. */
  drainInstructionContext?: () => Promise<RequestMessage[]>
  /** Skill-catalog context, drained right after instruction context at the
   *  top of every round: durable/pre-persisted on the main thread, ephemeral
   *  in-memory for nested runs. The loop appends returned messages verbatim
   *  after workspace instructions. */
  drainSkillCatalogContext?: () => Promise<RequestMessage[]>
  /** Connector runtime context (managed MCP guidance + CLI paths), drained
   *  after the skill catalog: durable/pre-persisted on the main thread. */
  drainConnectorContext?: () => Promise<RequestMessage[]>
  /** Called at the top of every round (after the context drains, before the
   *  request is built), except the immediate retry of a recovered overflow
   *  round (the recovery compaction just ran; re-running pressure there would
   *  double-compact before retrying). The host may compact the shared history
   *  in place; returning true tells the loop to re-enter the round top once
   *  (re-running the drains so compact-reload instruction/skill baselines are
   *  re-emitted) while skipping `beforeRound` on that re-entry. A throw unwinds
   *  the turn as an unrecoverable failure (unlike a stream error it is not
   *  passed to recoverRound). Absent for nested runners (subagents / structured
   *  runs), which keep the idle-only compaction path. */
  beforeRound?: (info: RoundHookInfo) => Promise<boolean | void>
  /** Context-overflow recovery seam: called when a round's stream throws
   *  before yielding any event and the turn signal is still live. Return true
   *  when the host compacted the history and the loop should retry the SAME
   *  round (fresh assembler/usage, failed attempt not counted); false rethrows
   *  the original error. Absent = no recovery. */
  recoverRound?: (error: unknown, info: RoundHookInfo) => Promise<boolean>
  /** Maximum consecutive recoverRound retries in one turn; a successfully
   *  completed round resets the counter. Default 0 (no retries) when absent. */
  maxOverflowRetries?: number
  /** Called after every append to the shared model history (initial prompt,
   *  drains, assistant commit, tool results, hook feedback). The session uses
   *  it to advance its compaction stability revision. */
  onHistoryMutation?: () => void
  /** A first-party Read/Write/Edit completed successfully: report its file
   *  path so nested instruction scopes are discovered on the next round. */
  onToolTouch?: (path: string) => void
  /** Called synchronously after the initial user message(s) join history.
   *  The session uses this to distinguish pre-run failures (where its catch
   *  must restore them) from failures after the loop took ownership. */
  onInitialMessagesOwned?: () => void
  /** Seed the turn's Stop-guard state (RS §4.4): an asyncRewake wake turn IS
   *  stop-hook feedback (the CLI notification's stopHookActive:true fact), so
   *  its FIRST Stop dispatch carries stop_hook_active:true — a well-behaved
   *  rewake Stop hook checks it and terminates instead of re-waking forever.
   *  Absent/false = an ordinary user turn (fresh guard). */
  initialStopHookActive?: boolean
  /** Teammate identity for the TeammateIdle seam. Present ONLY on an enabled
   *  teammate session's main turn (teammateName = the member's unique slug,
   *  teamName = the team root session id); lead, non-team, disabled-team and
   *  nested Agent/Task turns leave it absent/null, so TeammateIdle never
   *  dispatches for them. */
  teammateIdle?: { teammateName: string; teamName: string } | null
}

/** Per-round facts shared by the beforeRound / recoverRound hooks. `round` is
 *  the 1-based number of the round about to run (the failed attempt being
 *  retried keeps the same number). */
export interface RoundHookInfo {
  round: number
  signal: AbortSignal
}

export interface TurnResult {
  usage: TokenUsage
  numTurns: number
  finalText: string
  isError: boolean
  /** The neutral terminal outcome, computed ONCE and reused by the result
   *  frame and the session's durable turn/end settlement. A max-tokens
   *  truncation outranks 'completed' but never a real error. */
  reason: 'completed' | 'max-tokens' | 'error'
  /** The turn hit the per-request output cap on at least one round. Sticky
   *  (DSH parity): a later round that completes normally must not downgrade
   *  the outcome, and a truncation with no visible text still ends the turn
   *  as max-tokens, never as a silent empty success. */
  maxTokens: boolean
}

/** RS §5: the Stop forced-continuation cap (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP??8`).
 *  The count increments on EVERY Stop feedback continuation (exit-2 block OR
 *  additionalContext — both ride the CLI's blockingErrors list); the turn ends
 *  with a warning when the incremented count EXCEEDS the cap (CLI `Da`:
 *  `$e = Ts + 1; if (He > 0 && $e > He)`), so 8 continuations are honored and
 *  the 9th block ends the turn. Native pins the default — there is no env knob
 *  (server/config.ts reads no process.env). */
const STOP_BLOCK_CAP = 8

/** Live per-turn facts, shared by the loop that produces them and the session's
 *  settlement path (which runs when runTurn throws). The session stamps
 *  `startedAt` when it arms the turn and `abortPhase` when the user interrupts;
 *  the loop advances `rounds` / `phase` / `usage` as it runs. Because an abort
 *  or API failure unwinds the loop through an exception, the catch path cannot
 *  receive a TurnResult — it reads this same record, so the round count and
 *  duration the success frame and the interrupted/error settlement report
 *  cannot disagree. Usage deliberately CAN: the success frame stays on its
 *  existing last-round reading while an interrupted settlement reports the
 *  turn total (see `usage`). */
export interface TurnStats {
  /** Wall-clock turn start (ms epoch), stamped by the session at turn start —
   *  before the durable-append await, so the duration covers the whole turn. */
  readonly startedAt: number
  /** Completed model rounds (the same counter the loop reports as numTurns).
   *  An aborted round has no settled assistant message and does not count. */
  rounds: number
  /** Current loop phase. */
  phase: TurnPhase
  /** The phase observed at the instant the user interrupted (stamped by the
   *  session's interrupt()). Only meaningful for the interrupted settlement —
   *  the exception itself often surfaces in the NEXT round, after `phase`
   *  already flipped back to 'streaming'. */
  abortPhase?: TurnPhase
  /** Usage accumulated over COMPLETED rounds (dropped-attempt billing folded
   *  in at the restart seam). The interrupted settlement reports it as the
   *  partial turn's usage (never the previous turn's `lastUsage`); the success
   *  result frame carries the same turn total (turn-tail spec, 2026-11-30). */
  usage: TokenUsage
}

/** One gathered tool result in neutral form: the call it answers, its content
 *  blocks (text / file), and whether the invocation failed. */
interface NeutralToolResult {
  callId: string
  content: ContentBlock[]
  isError: boolean
  /** PostToolUse classifier assertion accompanying the result (RS §3); carried
   *  to the durable record, never fed to the model (it is not a delivery channel). */
  classifierContext?: string
  /** Execution wall-clock (stamped around the tool run; absent for calls that
   *  never executed). */
  timing?: ToolResultTiming
}

/** True when a stream delta carries model-produced content (text, reasoning,
 *  or tool-call arguments) — the "first token" signal for round timing.
 *  Signature deltas and block boundaries carry no content. */
function isContentDelta(delta: NonNullable<Extract<CanonicalEvent, { kind: 'block_delta' }>['delta']>): boolean {
  switch (delta.type) {
    case 'text': return delta.text.length > 0
    case 'thinking': return delta.thinking.length > 0
    case 'tool_input': return delta.json.length > 0
    case 'signature': return false
  }
}

/** One agent turn: stream → assemble → execute tools → repeat until the
 *  model stops calling tools, then emit the result frame. History is mutated
 *  in place (the session owns its lifetime across turns) and stays NEUTRAL. */
export async function runTurn(
  deps: LoopDeps,
  frameCtx: FrameContext,
  history: RequestMessage[],
  turnInput: RequestMessage | readonly RequestMessage[],
  model: string,
  signal: AbortSignal,
): Promise<TurnResult> {
  if (deps.maxTurns !== undefined && (!Number.isInteger(deps.maxTurns) || deps.maxTurns <= 0)) {
    throw new Error('maxTurns must be a positive integer')
  }
  if (deps.maxParallelToolCalls !== undefined
    && (!Number.isInteger(deps.maxParallelToolCalls) || deps.maxParallelToolCalls <= 0)) {
    throw new Error('maxParallelToolCalls must be a positive integer')
  }
  const ctx = frameCtx
  const toolByName = new Map(deps.tools.map((t) => [t.name, t]))
  const appendHistory = (...messages: RequestMessage[]): void => {
    history.push(...messages)
    deps.onHistoryMutation?.()
  }
  const turnStartedAt = deps.turnStats?.startedAt ?? Date.now()
  let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  // Turn-accumulated usage for the RESULT frame (claude/DSH parity — the
  // usage pill reads turn totals). Mirrors the turnStats accumulation below,
  // including dropped-attempt billing, but lives locally because turnStats
  // is optional. `usage` itself stays the last-round accounting lens.
  let turnUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  let numTurns = 0
  let finalText = ''
  // P1 never marks the whole turn as an error: tool failures surface as
  // error tool_results and the model gets to recover in the next round.
  // Exhausting maxTurns is the exception: the model gets no recovery round.
  let isError = false
  // Sticky output-cap fact (DSH parity): once ANY round settles with
  // stop_reason max_tokens, the turn ends as max-tokens. The Stop seam can
  // force another round after a truncated one, and that later round's
  // 'end_turn' must not erase the truncation.
  let maxTokensHit = false
  // A permission denial carrying interrupt:true (RS §5 / §13.1) aborts the
  // turn: the remaining calls in the batch are skipped (synthetic 'aborted'
  // results below) and no recovery round runs.
  let interruptTurn = false
  // Stop-seam state (RS §5), per turn: whether a Stop hook already forced a
  // continuation this turn (the next Stop input's stop_hook_active) and the
  // running count of forced continuations (the block cap). A new user prompt
  // starts a fresh runTurn, so both reset — matching the CLI's per-query guards.
  // A wake turn seeds the guard true (RS §4.4 stopHookActive notification fact).
  let stopHookActive = deps.initialStopHookActive === true
  let stopBlockCount = 0
  let idleBlockCount = 0
  const initialMessages = Array.isArray(turnInput) ? turnInput : [turnInput]
  appendHistory(...initialMessages)
  deps.onInitialMessagesOwned?.()
  // Consecutive context-overflow recoveries in this turn; reset by any
  // successfully completed round so distinct overflow episodes each get a try.
  let overflowRetries = 0
  // Set by a successful overflow recovery or a pressure compaction that
  // replaced the history: the immediate re-entry skips beforeRound so it
  // cannot double-compact before the drains/request run.
  let skipBeforeRound = false
  for (;;) {
    // A new round is about to stream and the previous round's tools are done,
    // so stamp the phase BEFORE the supplement drain: the drain awaits the
    // log flush, and an interrupt in that window is a stop before the next
    // round — not "stopped in tools". (A later settlement reads `abortPhase`,
    // which the session stamps at interrupt time.)
    if (deps.turnStats) deps.turnStats.phase = 'streaming'
    // Mid-run steering: anything queued since the previous round joins the
    // conversation as a user message BEFORE this round's request is built.
    // `entry.text` is already the wrapped guidance — never re-wrap it.
    if (deps.drainSupplement) {
      const entries = await deps.drainSupplement()
      for (const entry of entries) {
        appendHistory({ role: 'user', content: [{ type: 'text', text: entry.text }] })
      }
    }
    // Mid-turn task-notification / Monitor delivery: anything queued since the
    // previous round joins the conversation as a user message BEFORE this
    // round's request is built (the same pre-request boundary as steering, so a
    // long turn sees a Monitor event at its next round rather than waiting for
    // the turn to settle). `entry.text` is the durable XML body — never re-wrap
    // it. The session's drain filters out hook-rewake wakes (idle-only).
    if (deps.drainInjection) {
      const injections = await deps.drainInjection()
      for (const entry of injections) {
        appendHistory({ role: 'user', content: [{ type: 'text', text: entry.text }] })
      }
    }
    // Workspace instructions (baseline / touched-scope deltas): durable sourced
    // user messages persisted by the session and appended before this round's
    // request. The initial user prompt already sits ahead of them in history.
    if (deps.drainInstructionContext) {
      const instructionMessages = await deps.drainInstructionContext()
      for (const message of instructionMessages) appendHistory(message)
    }
    // Skill catalog (initial / replacement / retirement): durable and
    // pre-persisted on the main thread, ephemeral in-memory in nested runs;
    // appended after workspace instructions.
    if (deps.drainSkillCatalogContext) {
      const skillCatalogMessages = await deps.drainSkillCatalogContext()
      for (const message of skillCatalogMessages) appendHistory(message)
    }
    // Connector runtime context (managed MCP guidance + CLI absolute paths):
    // durable sourced user message, emitted only when its snapshot changes.
    if (deps.drainConnectorContext) {
      const connectorMessages = await deps.drainConnectorContext()
      for (const message of connectorMessages) appendHistory(message)
    }
    // Host round hook (in-turn pressure compaction): runs after the drains so
    // the host measures the context this request is about to send. When it
    // reports a landed compaction, re-enter the top of the round once so the
    // drains re-emit the compact-reload baselines (workspace instructions /
    // skill catalog) that the splice removed; beforeRound is skipped there.
    if (skipBeforeRound) {
      skipBeforeRound = false
    } else {
      const compacted = await deps.beforeRound?.({ round: numTurns + 1, signal })
      if (compacted === true) {
        skipBeforeRound = true
        continue
      }
    }
    let assembler = new BlockAssembler()
    let bridge = new CanonicalBridge()
    let stopReason: string | null = null
    // Per-API-round usage: each assistant frame reports only the usage of the
    // round that produced it. Carrying fields over from the previous round
    // would double-count cache buckets when an adapter omits them.
    let roundUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 }
    // Per-round wall-clock facts for session statistics: request issue time
    // and first non-empty content delta arrival. A mid-stream restart re-issues
    // the request, so both reset with the other round accumulators.
    let requestStartedAt = Date.now()
    let firstTokenAt: number | null = null
    let yieldedAny = false
    // for-await hides the transport wait inside the iterator, so a wall-clock
    // slice here would count network idle time and yield once per token even
    // on a calm paced stream. Bound slices by item count only; each item is
    // lightweight incremental processing.
    const streamBudget = new SliceBudget({ maxMs: Number.POSITIVE_INFINITY })
    try {
      for await (const ev of deps.stream({
        model, system: deps.system, tools: deps.tools, messages: history, signal,
      })) {
        await streamBudget.beforeWork()
        yieldedAny = true
        // Mid-stream round replay: the wire layer dropped the response after
        // yielding some events and re-issued the request, signalling rewind.
        // Discard the aborted round's accumulators so the replayed content commits
        // exactly once — `history` was never touched for this round (pushed only
        // after the round completes), so the replayed request is byte-identical and
        // no tool of the dropped round has run. Do NOT forward the marker to the
        // client; the replayed message_start resets the growing draft.
        if (ev.kind === 'restart') {
          // Discard the aborted round's CONTENT, but NOT its billing fact: the
          // upstream charged for the dropped attempt, so fold its usage into the
          // turn total before the rewind. The committed assistant-frame keeps only
          // the replayed round's usage (set fresh below); the turn-level
          // accumulator is the cost-bearing one.
          if (deps.turnStats) deps.turnStats.usage = addUsage(deps.turnStats.usage, roundUsage)
          turnUsage = addUsage(turnUsage, roundUsage)
          assembler = new BlockAssembler()
          bridge = new CanonicalBridge()
          stopReason = null
          roundUsage = { inputTokens: 0, outputTokens: 0 }
          requestStartedAt = Date.now()
          firstTokenAt = null
          continue
        }
        if (firstTokenAt === null && ev.kind === 'block_delta' && isContentDelta(ev.delta)) {
          firstTokenAt = Date.now()
        }
        if ((ev.kind === 'message_start' || ev.kind === 'message_end') && ev.usage) {
          roundUsage = mergeUsage(roundUsage, ev.usage)
          assembler.push({ type: 'usage', usage: roundUsage })
        }
        if (ev.kind === 'message_end') {
          stopReason = ev.stopReason
          assembler.push({ type: 'finish', reason: finishReasonOf(stopReason) })
        }
        for (const chunk of bridge.translate(ev)) assembler.push(chunk)
        // R2 UI passthrough: prefer the protocol-native event so the client's
        // existing stream_event phase parser keeps working byte-identically;
        // canonical shapes are a valid fallback for adapters without a raw
        // payload. The core never inspects the event.
        deps.emit({ type: 'raw-stream-event', event: ev.raw ?? ev })
      }
    } catch (err) {
      if (signal.aborted) throw err
      // Only a zero-yield failure is retryable here: an attempt that already
      // emitted content or raw events would need a restart marker to rewind.
      if (yieldedAny || deps.recoverRound === undefined) throw err
      if (overflowRetries >= (deps.maxOverflowRetries ?? 0)) throw err
      let retry = false
      try {
        retry = await deps.recoverRound(err, { round: numTurns + 1, signal })
      } catch {
        // A failed recovery must preserve the original request error.
        retry = false
      }
      // An abort that landed while recovery was awaiting still wins: never
      // re-enter the round hooks or issue another request.
      if (signal.aborted || !retry) throw err
      overflowRetries++
      skipBeforeRound = true
      continue
    }
    // A completed round starts a fresh overflow-recovery sequence.
    overflowRetries = 0
    numTurns++
    usage = roundUsage
    turnUsage = addUsage(turnUsage, roundUsage)
    if (deps.turnStats) {
      deps.turnStats.rounds = numTurns
      deps.turnStats.usage = addUsage(deps.turnStats.usage, roundUsage)
    }
    const blocks = assembler.blocks()
    // The settled assistant message keeps EVERY block (the UI frame renders
    // them all); the wire adapter owns the thinking retention filter
    // when this message is projected into a later request.
    const message = createAssistantMessage({ content: blocks, source: { provider: 'anthropic', model } })
    const replayState = assembler.replayState
    deps.emit({
      type: 'assistant-frame',
      message,
      usage: roundUsage,
      // F2: stopReason is sourced DIRECTLY from the canonical message_end,
      // never from the replay envelope (the assembler discards it on block
      // misalignment).
      stopReason,
      model,
      timing: { requestStartedAt, firstTokenAt },
      ...(replayState !== undefined ? { replayState } : {}),
    })
    appendHistory(message)
    // DSH parity: the output cap is a turn outcome, checked BEFORE the
    // no-tool-calls → completed branch. The assembler already dropped any
    // truncated tool-call blocks (max-tokens settlement), so a truncated
    // round has nothing to execute and falls into that same branch.
    if (stopReason === 'max_tokens') maxTokensHit = true
    const toolCalls = blocks.filter((b): b is ToolCallBlock => b.type === 'tool-call')
    const capped = deps.maxTurns !== undefined && numTurns === deps.maxTurns
    if (toolCalls.length === 0) {
      finalText = textOf(blocks)
      if (capped && stopReason !== 'end_turn') isError = true
      // Stop seam (RS §5): dispatch BEFORE settling the turn. An exit-2 /
      // decision block feeds the block reason to the model and forces another
      // API round; additionalContext is the non-error feedback continuation
      // channel (same capped path). An aborted turn is an interrupt, not a
      // model stop — no Stop dispatch (the CLI cancels its stop hooks on abort).
      let stopAllowsIdle = true
      if (deps.dispatchHook && !deps.suppressStopHook && !signal.aborted) {
        const stopDecision = await deps.dispatchHook('Stop', {
          session_id: ctx.sessionId,
          cwd: liveCwd(deps),
          hook_event_name: 'Stop',
          stop_hook_active: stopHookActive,
          last_assistant_message: finalText,
        }, { signal, hasContext: true })
        // continue:false overrides exit-2 on Stop (RS §2.3): end the turn even
        // when the merged action is block. The engine merge is sticky-false —
        // any hook's continue:false wins and a later continue:true cannot
        // resurrect continuation (the CLI's preventContinuation short-circuit) —
        // and the seam consumes that merged fact. A Stop hook that forbids
        // continuation also suppresses the TeammateIdle idle seam for this stop.
        if (stopDecision.continue === false) {
          stopAllowsIdle = false
        } else {
          const feedback: string[] = []
          if (stopDecision.action === 'block') {
            const reason = stopDecision.block?.reason ?? ''
            // exit-2 with empty stderr is a real hook shape; the continuation
            // still happens, with a factual marker so the user message is never
            // empty (the CLI wraps the stderr in an event-prefixed message).
            feedback.push(reason.trim() !== '' ? reason : 'Stop hook blocked the turn from ending.')
          }
          for (const context of stopDecision.additionalContext) {
            if (context.trim() !== '') feedback.push(context)
          }
          // maxTurns wins over a Stop forced continuation (the CLI checks
          // max_turns before the cap): a capped turn ends regardless.
          if (feedback.length > 0 && !capped) {
            stopBlockCount++
            stopHookActive = true
            if (stopBlockCount > STOP_BLOCK_CAP) {
              deps.emit({
                type: 'informational',
                text: `A hook blocked the turn from ending ${stopBlockCount} consecutive times — overriding and ending turn. `
                  + "For Stop hooks, check stop_hook_active in the input and return success while it's true.",
                sessionId: ctx.sessionId,
                uuid: ctx.uuid(),
                parentToolUseId: ctx.parentToolUseId ?? null,
              })
              break
            }
            appendHistory({ role: 'user', content: [{ type: 'text', text: feedback.join('\n') }] })
            continue
          }
        }
      }
      // TeammateIdle seam: a teammate about to go idle dispatches TeammateIdle
      // only after the Stop hooks allowed the turn to end (CLI parity: it runs
      // after Stop hooks pass). Exit-2 / block feedback or additionalContext
      // continues the turn exactly like Stop feedback and shares the same
      // forced-continuation cap, so a hook cannot loop the teammate forever.
      // No dispatch for a nested run (no teammateIdle identity + suppressStopHook),
      // an aborted turn, or a maxTurns-capped round.
      if (stopAllowsIdle && deps.teammateIdle && deps.dispatchHook && !deps.suppressStopHook && !signal.aborted && !capped) {
        const idleDecision = await deps.dispatchHook('TeammateIdle', {
          session_id: ctx.sessionId,
          cwd: liveCwd(deps),
          hook_event_name: 'TeammateIdle',
          teammate_name: deps.teammateIdle.teammateName,
          team_name: deps.teammateIdle.teamName,
        }, { signal, hasContext: true })
        // continue:false overrides exit-2 here too (RS §2.3 parity): the
        // teammate goes idle without a feedback continuation.
        if (idleDecision.continue !== false) {
          const feedback: string[] = []
          if (idleDecision.action === 'block') {
            const reason = idleDecision.block?.reason ?? ''
            feedback.push(reason.trim() !== '' ? reason : 'TeammateIdle hook blocked the teammate from going idle.')
          }
          for (const context of idleDecision.additionalContext) {
            if (context.trim() !== '') feedback.push(context)
          }
          if (feedback.length > 0) {
            stopBlockCount++
            idleBlockCount++
            stopHookActive = true
            if (stopBlockCount > STOP_BLOCK_CAP) {
              deps.emit({
                type: 'informational',
                text: `A TeammateIdle hook blocked the teammate from going idle ${idleBlockCount} consecutive times — overriding and ending turn. `
                  + 'For TeammateIdle hooks, return success when the teammate is allowed to go idle.',
                sessionId: ctx.sessionId,
                uuid: ctx.uuid(),
                parentToolUseId: ctx.parentToolUseId ?? null,
              })
              break
            }
            appendHistory({ role: 'user', content: [{ type: 'text', text: feedback.join('\n') }] })
            continue
          }
        }
      }
      break
    }
    // ── Tool batch: DSH-style scheduler (tool-batch.ts) ───────────────────
    // Ordered prepare (PreToolUse hook, permission) and ordered result commit
    // stay sequential; concurrency-safe tool bodies overlap in a bounded pool
    // while exclusive calls (writes, shell, interactive, team mutations) run
    // alone as ordering barriers. Results commit in model order even when
    // parallel bodies settle out of order, so persistence, live frames, and the
    // next request's tool_result blocks stay aligned with the tool_use order.
    const callContexts: string[][] = toolCalls.map(() => [])
    // Commit one settled result: durable log event, live tool_result frame, and
    // model history, all sharing the same minted UUID. Called strictly in model
    // order by executeToolBatch's contiguous-prefix commit, so disk replay and
    // live rendering keep the same identity and order even when parallel bodies
    // settle out of order.
    const commitToolResult = (result: NeutralToolResult): void => {
      const uuid = ctx.uuid()
      const callId = brandString<'ToolCallId'>(result.callId)
      const historyMessage = createToolResultMessage({ callId, content: result.content, isError: result.isError })
      deps.persistToolResult({
        uuid,
        message: historyMessage,
        ...(result.classifierContext !== undefined ? { classifierContext: result.classifierContext } : {}),
        ...(result.timing !== undefined ? { timing: result.timing } : {}),
      })
      const liveContent: ContentBlock[] = []
      for (const block of result.content) {
        if (block.type === 'text') {
          if (block.text !== '') liveContent.push({ type: 'text', text: block.text })
        } else if (isImageRefBlock(block)) {
          liveContent.push(block)
        }
      }
      if (!liveContent.some((block) => block.type === 'text')) {
        const summary = result.content.find((block): block is { type: 'text'; text: string } => block.type === 'text')?.text ?? ''
        const image = liveContent.find((block) => isImageRefBlock(block))
        const fallback = summary !== ''
          ? summary
          : image !== undefined
            ? `Image: ${image.attachment.mediaType} ${image.attachment.width}x${image.attachment.height}`
            : ''
        liveContent.unshift({ type: 'text', text: fallback })
      }
      // The live UI frame is keyed by the SAME uuid as the persisted result, so
      // disk replay and live rendering share identity.
      const liveFrame = freezeMessage({
        role: 'tool',
        id: brandString<'MessageId'>(uuid),
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: liveContent,
        isError: result.isError,
      })
      deps.emit(liveFrame)
      appendHistory(historyMessage)
    }
    // Ordered pre-execute for one call: tool lookup, PreToolUse hook, and the
    // permission gate (DSH `prepare`). May await — the batch fills its pool one
    // prepared call at a time, so prompts and pre-hooks stay model-ordered.
    // Returns either a settled result (unknown tool, hook deny, permission
    // denial, or a permission interrupt) or the body to dispatch.
    const prepareToolCall = async (index: number): Promise<PreparedCall<NeutralToolResult>> => {
      const call = toolCalls[index]!
      const contexts = callContexts[index]!
      const tool = toolByName.get(call.name)
      const input = parseToolInput(call.arguments)
      if (!tool) {
        return { kind: 'result', result: { callId: call.id, content: [{ type: 'text', text: `unknown tool: ${call.name}` }], isError: true } }
      }
      // The tool's sandbox boundary: shared by the PreToolUse hook-allow
      // control-field handling and the permission evidence below.
      const boundary: SandboxBoundary = tool.sandboxed ? 'process' : tool.sandboxEscalation === 'operation' ? 'write-fence' : 'none'
      // PreToolUse hook seam (RS §5): dispatch BEFORE the permission request.
      // allow/deny short-circuit canUseTool; ask/defer/no-decision enter the
      // normal permission flow. A denied/blocked tool is never run.
      // Alias parity (T2 carry-forward): the engine matches the literal
      // tool_name; Agent/Task/Explore alias normalization belongs to the
      // matcher seam and is deferred — a matcher naming only one alias does
      // not yet fire on its siblings.
      let effectiveInput = input
      let hookAllow = false
      let hookDenyMessage: string | undefined
      if (deps.dispatchHook) {
        const hookDecision = await deps.dispatchHook('PreToolUse', {
          session_id: ctx.sessionId,
          cwd: liveCwd(deps),
          hook_event_name: 'PreToolUse',
          tool_name: call.name,
          tool_input: input,
          tool_use_id: call.id,
          ...(deps.agent ? { agent_id: deps.agent.id, agent_type: deps.agent.type } : {}),
        }, { signal, hasContext: true })
        for (const context of hookDecision.additionalContext) {
          if (context.trim() !== '') contexts.push(context)
        }
        if (hookDecision.action === 'block') {
          hookDenyMessage = hookDecision.block?.reason ?? 'blocked by hook'
        } else if (hookDecision.action === 'deny') {
          hookDenyMessage = hookDecision.permission?.message ?? 'denied by hook'
        } else if (hookDecision.action === 'allow') {
          const updated = hookDecision.permission?.updatedInput
          if (updated !== undefined) {
            const refusal = updatedInputRefusal(tool, updated)
            if (refusal !== null) hookDenyMessage = refusal
            else effectiveInput = updated
          }
          if (hookDenyMessage === undefined) hookAllow = true
        }
        // ask / defer / continue → the normal permission flow below.
      }
      if (hookDenyMessage !== undefined) {
        return { kind: 'result', result: { callId: call.id, content: [{ type: 'text', text: hookDenyMessage }], isError: true } }
      }
      let resolvedInput: Record<string, unknown>
      let sandboxEscalation: SandboxEscalationGrant | undefined
      if (hookAllow) {
        // Hook allow never grants escalation; control fields must not reach
        // an escalation-capable tool. Other tools' same-named inputs are
        // ordinary input and pass through.
        resolvedInput = boundary !== 'none' ? withoutSandboxEscalationFields(effectiveInput) : effectiveInput
      } else {
        const evidence: PermissionEvidence = {
          ...(tool.readOnlyHint === true ? { readOnlyHint: true } : {}),
          cwd: liveCwd(deps),
          writableRoots: deps.extraRoots?.()?.write,
          boundary,
        }
        const decision = await deps.requestPermission(call.name, effectiveInput, call.id, signal, evidence)
        if (!decision.allowed) {
          // The broker resolves an ANSWERED AskUserQuestion as a marked denial:
          // the message IS the tool's output, not a permission error. Only that
          // explicit marker qualifies — aborts, session-close denials and
          // ordinary permission denials stay errors for every tool.
          const result: NeutralToolResult = {
            callId: call.id,
            content: [{ type: 'text', text: decision.message ?? 'permission denied' }],
            isError: !(call.name === 'AskUserQuestion' && decision.questionResult === true),
          }
          // interrupt:true aborts the turn (RS §5): stop replenishing the
          // batch, no recovery round. The remaining calls get synthetic
          // 'aborted' results after the started bodies settle.
          if (decision.interrupt) {
            interruptTurn = true
            return { kind: 'result', result, stop: true }
          }
          return { kind: 'result', result }
        }
        resolvedInput = decision.input
        sandboxEscalation = decision.sandboxEscalation
      }
      const resolvedEscalation = sandboxEscalation
      return {
        kind: 'dispatch',
        run: async () => {
          let text: string
          let resultContent: NeutralToolResult['content'] | undefined
          let runFailed = false
          // The throw-vs-return fact that routes the post-tool hook (RS §12.1).
          // Distinct from `runFailed`, which is ALSO true for a soft isError normal
          // return — only a genuine throw sets this.
          let toolThrew = false
          // Execution wall-clock starts here — after hook and permission resolution,
          // so waiting on the user's approval is not counted as tool time.
          const startedAt = Date.now()
          try {
            // Pre-execution input validation. A backgroundable tool's describe()
            // reads the input BEFORE run() validates, so malformed input must be
            // rejected here — before runForeground registers/detaches a record —
            // to surface as a clean error tool result, not a backgrounded record
            // that injects undefined completion fields. A throw lands in the catch
            // below (error tool result + PostToolUseFailure), registering nothing.
            tool.validate?.(resolvedInput as never)
            const execute = (taskSignal: AbortSignal) => {
              const cwd = liveCwd(deps)
              const extraRoots = deps.extraRoots?.()
              return tool.run(resolvedInput as never, {
                cwd,
                signal: taskSignal,
                toolUseId: call.id,
                historyKey: ctx.parentToolUseId ?? 'main',
                extraRoots,
                // The sandbox resolves against the same cwd/roots this call's file
                // tools receive; a nested run therefore gets its narrower roots.
                // An approved process-tool escalation runs this one call unconfined.
                sandbox: tool.sandboxed && !resolvedEscalation ? deps.sandbox?.({ cwd, extraRoots }) : undefined,
                // Execution-only grant for this call: process tools skip confine(),
                // file tools widen their path fence. Never read from input.
                ...(resolvedEscalation ? { sandboxEscalation: resolvedEscalation } : {}),
                // Live tail tap: the task manager keeps the bounded ring. Shell /
                // monitor are the only tools that call it, and both are
                // backgroundable, so `runForeground` has already registered the
                // record by the time the first byte arrives.
                onOutput: (channel, chunk) => deps.tasks.pushOutput(call.id, channel, chunk),
                // Foreground-deadline promotion: a backgroundable shell tool whose
                // wait budget expires asks the manager to detach instead of killing
                // the command. The manager owns the record; a tool with no record
                // (direct run) gets false and keeps its own deadline kill.
                promoteToBackground: (timeoutMs) => deps.tasks.promote(call.id, timeoutMs),
                ...(deps.assertWriteAllowed ? { assertWriteAllowed: deps.assertWriteAllowed } : {}),
              })
            }
            const backgroundable = tool.backgroundable
            let outcome: ToolOutcome
            if (backgroundable) {
              const running = deps.tasks.runForeground({
                toolUseId: call.id,
                taskType: backgroundable.taskType,
                description: backgroundable.describe(resolvedInput),
                subagentType: backgroundable.subagentType?.(resolvedInput),
                launchAcknowledgement: backgroundable.launchAcknowledgement?.(resolvedInput as never, call.id),
              }, execute, signal, ctx.parentToolUseId ?? undefined)
              // Model-initiated backgrounding: runForeground registers the record
              // synchronously, so detaching here — BEFORE awaiting the loop
              // promise — resolves it with the launch acknowledgement while the run
              // continues on the task's own controller.
              if (backgroundable.shouldBackground?.(resolvedInput)) deps.tasks.background(call.id)
              outcome = await running
            } else {
              outcome = await execute(signal)
            }
            text = outcome.text
            // Tools already emit neutral vocabulary content (text blocks + file
            // occurrences keeping their full resolved attachment), so it travels
            // into the tool-result message unchanged.
            resultContent = outcome.content
            runFailed = outcome.isError ?? false
          } catch (err) {
            text = err instanceof Error ? err.message : String(err)
            runFailed = true
            toolThrew = true
          }
          const completedAt = Date.now()
          // A successful first-party filesystem call can reveal nested instruction
          // files (AGENTS.md in a descendant directory). Record the touch now; the
          // next round's instruction drain reconciles it (step-end commit, DSH).
          if (!toolThrew && !runFailed && (call.name === 'Read' || call.name === 'Write' || call.name === 'Edit')) {
            const touched = resolvedInput.file_path
            if (typeof touched === 'string' && touched.trim() !== '') deps.onToolTouch?.(touched.trim())
          }
          // PostToolUse / PostToolUseFailure seam (RS §12.1). Routing is by
          // THROW-vs-RETURN only: a normal return — even one whose result carries a
          // soft isError — dispatches PostToolUse; a thrown error dispatches
          // PostToolUseFailure. The result's is_error flag is never consulted. The
          // MCP adapter normalizes MCP isError:true into a throw (CLI `ys` parity),
          // so MCP errors reach Failure through this same throw fact. Dispatched
          // after the try/catch so a hook-engine failure can never be misread as a
          // tool throw (one unified decision point, not two scattered dispatches).
          let postClassifierContext: string | undefined
          if (deps.dispatchHook) {
            const event = toolThrew ? 'PostToolUseFailure' : 'PostToolUse'
            const postDecision = await deps.dispatchHook(event, {
              session_id: ctx.sessionId,
              cwd: liveCwd(deps),
              hook_event_name: event,
              tool_name: call.name,
              tool_input: resolvedInput,
              tool_use_id: call.id,
              ...(toolThrew ? { error: text } : { tool_response: text }),
              ...(deps.agent ? { agent_id: deps.agent.id, agent_type: deps.agent.type } : {}),
            }, { signal, hasContext: true })
            for (const context of postDecision.additionalContext) {
              if (context.trim() !== '') contexts.push(context)
            }
            // exit-2 / decision block: the tool already ran (or already failed), so
            // its result stands; the block stderr is fed to the model as next-round
            // feedback (RS §3 "stderr immediately to the model"), not a replacement.
            if (postDecision.action === 'block' && postDecision.block && postDecision.block.reason.trim() !== '') {
              contexts.push(postDecision.block.reason)
            }
            // PostToolUse rewrite (RS §3 / §4.9): the engine merged the rewrites
            // last-write-wins across hooks. updatedToolOutput replaces the output of
            // ANY tool; updatedMCPToolOutput is the MCP-only fallback. CLI precedence:
            // updatedToolOutput wins when present, else updatedMCPToolOutput for an
            // MCP tool (the mcp__ name prefix, the CLI's `fh` marker), else nothing —
            // a non-MCP tool ignores updatedMCPToolOutput. A thrown failure's result
            // is never rewritten (a soft isError normal return IS).
            if (!toolThrew) {
              const isMcpTool = call.name.startsWith('mcp__')
              const rewrite = postDecision.updatedToolOutput !== undefined
                ? postDecision.updatedToolOutput
                : isMcpTool ? postDecision.updatedMCPToolOutput : undefined
              if (rewrite !== undefined) {
                resultContent = [{ type: 'text', text: rewrite }]
              }
            }
            // The classifier assertion accompanies the result (RS §3); preserve it
            // on the durable record. It is never model-facing — not a delivery
            // channel (SDK PostToolUseHookSpecificOutput.classifierContext).
            postClassifierContext = postDecision.classifierContext
          }
          return {
            callId: call.id,
            content: resultContent ?? [{ type: 'text', text }],
            isError: runFailed,
            timing: { startedAt, completedAt },
            ...(postClassifierContext !== undefined ? { classifierContext: postClassifierContext } : {}),
          }
        },
      }
    }
    if (capped) {
      isError = true
      finalText = textOf(blocks)
      for (const call of toolCalls) {
        commitToolResult({
          callId: call.id,
          content: [{ type: 'text', text: `max turns reached (${deps.maxTurns}); tool not executed` }],
          isError: true,
        })
      }
    } else if (toolCalls.length > 0) {
      if (deps.turnStats) deps.turnStats.phase = 'tools'
      await executeToolBatch<NeutralToolResult>({
        count: toolCalls.length,
        signal,
        ...(deps.maxParallelToolCalls !== undefined ? { maxParallelToolCalls: deps.maxParallelToolCalls } : {}),
        modeOf: (index) => {
          const call = toolCalls[index]!
          return executionModeOf(toolByName.get(call.name), parseToolInput(call.arguments))
        },
        prepare: (index) => prepareToolCall(index),
        commit: (_index, result) => commitToolResult(result),
        skip: (index) => ({
          callId: toolCalls[index]!.id,
          content: [{ type: 'text', text: 'aborted' }],
          isError: true,
        }),
      })
    }
    // The round's collected hook feedback (PreToolUse / PostToolUse /
    // PostToolUseFailure additionalContext + post-tool exit-2 block reasons)
    // joins the conversation after the tool results (the same pre-request
    // boundary as steering supplements), so the next model round sees it. One
    // user message carries the round's collected context, flattened in model
    // order (each call's pre-context before its post-context).
    const hookContext = callContexts.flat()
    if (hookContext.length > 0) {
      appendHistory({ role: 'user', content: [{ type: 'text', text: hookContext.join('\n') }] })
    }
    // A permission interrupt ends the turn after the denial results are durable
    // (no recovery round); the terminal result reports the abnormal end.
    if (interruptTurn) {
      isError = true
      break
    }
    if (capped) break
  }
  // One outcome fact shared by the live frame and the session's durable log.
  // maxTurns exhaustion is 'error' today; the SDK's 'max_turns' value is a
  // later refinement, not a behavior this loop wants to overclaim.
  const reason: TurnResult['reason'] = isError ? 'error' : maxTokensHit ? 'max-tokens' : 'completed'
  if (deps.emitResult !== false) {
    deps.emit({
      type: 'result',
      result: finalText,
      usage: turnUsage,
      numTurns,
      durationMs: Date.now() - turnStartedAt,
      isError,
      // Neutral outcome (the adapter maps it to the SDK terminal_reason).
      reason,
      sessionId: ctx.sessionId,
      uuid: ctx.uuid(),
      parentToolUseId: ctx.parentToolUseId ?? null,
      ...(deps.fastModeState ? { fastMode: deps.fastModeState() === 'on' } : {}),
    })
  }
  return { usage, numTurns, finalText, isError, reason, maxTokens: maxTokensHit }
}

/** Concatenate the text blocks of an assembled round (the turn's final text). */
function textOf(blocks: readonly ContentBlock[]): string {
  return blocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('')
}

/** RS §5 Man/EWe: a PreToolUse hook's `updatedInput` must satisfy the tool's
 *  input schema and must not carry internal reserved keys. Returns the deny
 *  message (the tool is NOT run) or null when the rewrite is acceptable.
 *  Internal `_`-prefixed keys are rejected outright — only Claude Code sets
 *  such keys, and native tool inputs never legitimately carry them, so any is
 *  hook-injected. This is a conservative superset of the CLI's `__artifact`-
 *  specific reserved-key gate; RS §5 / Review Focus 5 pin the general `_` prefix. */
export function updatedInputRefusal(
  tool: ToolDef,
  updatedInput: Record<string, unknown>,
  event: 'PreToolUse' | 'PermissionRequest' = 'PreToolUse',
): string | null {
  const hookLabel = `${event} hook for ${tool.name}`
  const issues = schemaIssues(tool.schema, updatedInput, '')
  if (issues.length > 0) {
    return `${hookLabel} returned updatedInput that failed schema validation: ${issues.join('; ')}\n`
      + 'The tool input from the model was valid; the hook\'s rewrite of it was not.'
  }
  const reserved = Object.keys(updatedInput).find((key) => key.toLowerCase().startsWith('_'))
  if (reserved !== undefined) {
    return `${hookLabel} returned updatedInput with a key starting with "_" (in any letter case). `
      + 'Only Claude Code sets such keys. Remove the key from updatedInput. The tool was not run.'
  }
  return null
}

/** Validate a value against the JSON-Schema subset the native tool schemas use
 *  (type / enum / required / properties / items / additionalProperties:false /
 *  minLength / minimum / maximum). Returns human-readable issue strings; empty
 *  means valid. Unknown keywords are ignored, per JSON Schema semantics. This
 *  mirrors the CLI's `inputSchema.safeParse` gate on a hook's updatedInput. */
function schemaIssues(schema: Record<string, unknown>, value: unknown, path: string): string[] {
  const issues: string[] = []
  const at = path === '' ? 'input' : path
  if (schema.type !== undefined && !matchesJsonType(schema.type, value)) {
    issues.push(`${at} must be of type ${Array.isArray(schema.type) ? schema.type.join(' or ') : String(schema.type)}`)
    return issues
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => option === value)) {
    issues.push(`${at} must be one of ${JSON.stringify(schema.enum)}`)
  }
  if (typeof value === 'string' && typeof schema.minLength === 'number' && value.length < schema.minLength) {
    issues.push(`${at} must have at least ${schema.minLength} characters`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) issues.push(`${at} must be >= ${schema.minimum}`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) issues.push(`${at} must be <= ${schema.maximum}`)
  }
  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {}
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !(key in value)) issues.push(`${childPath(path, key)} is required`)
      }
    }
    for (const [key, child] of Object.entries(value)) {
      const childSchema = properties[key]
      if (isPlainObject(childSchema)) issues.push(...schemaIssues(childSchema, child, childPath(path, key)))
      else if (schema.additionalProperties === false) issues.push(`${childPath(path, key)} is not an allowed property`)
    }
  }
  if (Array.isArray(value) && isPlainObject(schema.items)) {
    const items = schema.items
    value.forEach((item, index) => issues.push(...schemaIssues(items, item, `${at}[${index}]`)))
  }
  return issues
}

function childPath(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`
}

/** JSON-Schema `type` check (a single type or an array of alternatives). */
function matchesJsonType(type: unknown, value: unknown): boolean {
  if (Array.isArray(type)) return type.some((t) => matchesJsonType(t, value))
  switch (type) {
    case 'object': return isPlainObject(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    default: return true // an unknown type keyword imposes no constraint
  }
}

/** Merge a protocol usage partial into the round's running neutral totals.
 *  Cache fields are carried through so the /usage panel can show them; absent
 *  fields leave the prior reading untouched. */
function mergeUsage(base: TokenUsage, partial: CanonicalUsagePartial | undefined): TokenUsage {
  if (!partial) return base
  return {
    ...base,
    ...(typeof partial.input_tokens === 'number' ? { inputTokens: partial.input_tokens } : {}),
    ...(typeof partial.output_tokens === 'number' ? { outputTokens: partial.output_tokens } : {}),
    ...(typeof partial.cache_read_input_tokens === 'number' ? { cacheReadTokens: partial.cache_read_input_tokens } : {}),
    ...(typeof partial.cache_creation_input_tokens === 'number' ? { cacheWriteTokens: partial.cache_creation_input_tokens } : {}),
  }
}

/** Field-wise sum of two neutral usage readings (cache fields only appear when
 *  at least one side carries them) — the turn-total accumulator for TurnStats. */
function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cacheRead = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0)
  const cacheWrite = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0)
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cacheRead !== 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== 0 ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

type BridgePartial =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature: string }
  | { type: 'redacted'; data: string }
  | { type: 'tool-call'; id: string; name: string; json: string }

/** Stateful CanonicalEvent → StreamChunk bridge. The canonical wire IR carries
 *  deltas + block markers but no authoritative block payload at block_end, and
 *  the neutral StreamChunk has no signature delta — so the bridge accumulates
 *  each block and emits an authoritative `block-end` chunk (the assembler's
 *  first-close-wins settlement consumes it). Reasoning signatures and redacted
 *  data ride that authoritative block; tool-call id/name ride tool-call-delta.
 *  Usage/finish events return [] (the loop pushes those chunks itself). */
class CanonicalBridge {
  private partials = new Map<number, BridgePartial>()

  translate(ev: CanonicalEvent): StreamChunk[] {
    switch (ev.kind) {
      case 'block_start': {
        const index = ev.index
        switch (ev.block.type) {
          case 'text':
            this.partials.set(index, { type: 'text', text: '' })
            return [{ type: 'block-start', index, blockType: 'text' }]
          case 'thinking':
            this.partials.set(index, { type: 'reasoning', text: '', signature: '' })
            return [{ type: 'block-start', index, blockType: 'reasoning' }]
          case 'redacted_thinking': {
            this.partials.set(index, { type: 'redacted', data: ev.block.data })
            return [
              { type: 'block-start', index, blockType: 'reasoning' },
              { type: 'block-end', index, block: { type: 'reasoning', text: '', redacted: true, data: ev.block.data } },
            ]
          }
          case 'tool_use': {
            this.partials.set(index, { type: 'tool-call', id: ev.block.id, name: ev.block.name, json: '' })
            return [
              { type: 'block-start', index, blockType: 'tool-call' },
              { type: 'tool-call-delta', index, id: brandString<'ToolCallId'>(ev.block.id), name: ev.block.name, argumentsDelta: '' },
            ]
          }
        }
        return []
      }
      case 'block_delta': {
        const partial = this.partials.get(ev.index)
        if (!partial) return []
        const delta = ev.delta
        // A delta must match its block kind — a mismatched delta is a no-op,
        // never a crash or cross-block contamination.
        if (delta.type === 'text' && partial.type === 'text') {
          partial.text += delta.text
          return [{ type: 'text-delta', index: ev.index, text: delta.text }]
        }
        if (delta.type === 'thinking' && partial.type === 'reasoning') {
          partial.text += delta.thinking
          return [{ type: 'reasoning-delta', index: ev.index, text: delta.thinking }]
        }
        if (delta.type === 'signature' && partial.type === 'reasoning') {
          // No signature StreamChunk exists; it rides the authoritative block-end.
          partial.signature += delta.signature
          return []
        }
        if (delta.type === 'tool_input' && partial.type === 'tool-call') {
          partial.json += delta.json
          return [{ type: 'tool-call-delta', index: ev.index, id: brandString<'ToolCallId'>(partial.id), name: partial.name, argumentsDelta: delta.json }]
        }
        return []
      }
      case 'block_end': {
        const partial = this.partials.get(ev.index)
        if (!partial) return []
        return [{ type: 'block-end', index: ev.index, block: this.build(partial) }]
      }
      default:
        return []
    }
  }

  private build(partial: BridgePartial): ContentBlock {
    switch (partial.type) {
      case 'text': return { type: 'text', text: partial.text }
      case 'reasoning': return {
        type: 'reasoning',
        text: partial.text,
        ...(partial.signature !== '' ? { signature: partial.signature } : {}),
      }
      case 'redacted': return { type: 'reasoning', text: '', redacted: true, data: partial.data }
      case 'tool-call': return {
        type: 'tool-call',
        id: brandString<'ToolCallId'>(partial.id),
        name: partial.name,
        arguments: partial.json,
      }
    }
  }
}
