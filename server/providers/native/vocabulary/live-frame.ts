// Neutral live-frame vocabulary for the native provider core (design R1/R6,
// Task 7 F1 relocation). These are the LIVE conversation + operational frames
// the core emits — distinct from the durable SessionEvent vocabulary
// (./session-event.ts): live-only frames are never persisted (R6). Imports ONLY
// sibling vocabulary modules (./message, ./types, ./stream, ./source) — zero SDK
// or host-domain imports (the purity pin in ./live-frame.test.ts covers this).
//
// F1: the assistant bundle and the operational frame shapes formerly lived in
// the host adapter (native-host-frame-adapter.ts). They relocate here because
// the core (T9/T10) must EMIT them and cannot import the host-side adapter. The
// adapter now imports these neutral types and owns only their SDK projection.
//
// F2: AssistantFrame carries `stopReason` as a FIRST-CLASS field so the core can
// populate it from the finish reason directly (the assembler discards the replay
// envelope on block misalignment, so the envelope is not a reliable stop-reason
// source). `replayState` rides along for API replay but is not the stop-reason
// authority.

import type { AssistantMessage, ToolResultMessage, UserMessage } from './message.js'
import type { TokenUsage } from './types.js'
import type { StreamChunk, RawStreamEvent } from './stream.js'
import type { ReplayEnvelope } from './source.js'
import type { HookRuntimeEvent } from '../../../../shared/hooks.js'
import type { AssistantTiming } from './session-event.js'

/** The neutral live assistant emission: the settled message plus its round
 *  usage and the first-class finish facts. The vocabulary's AssistantMessage
 *  carries content/model/provider facts; usage is the assembler's separate
 *  accessor (BlockAssembler.usage), so the live frame bundles both. `stopReason`
 *  is the API stop reason as a plain string (null = no stop reason received, an
 *  interrupted turn); `model` is the responding model id. Both are first-class
 *  (F2) — the adapter projects them verbatim, never reading the replay envelope
 *  for stop_reason. */
export interface AssistantFrame {
  type: 'assistant-frame'
  message: AssistantMessage
  usage: TokenUsage
  stopReason: string | null
  model: string
  /** Round wall-clock facts the session persists on the durable event (see
   *  `AssistantTiming`); absent when the producer has no timing to report. */
  timing?: AssistantTiming
  replayState?: ReplayEnvelope
}

/** Neutral envelope facts carried inline by the enveloped operational frames
 *  (init / api_retry / informational / memory_recall / result / prompt_suggestion
 *  / hook/run). Task frames are envelope-less — they carry no session_id/uuid/
 *  parent on the SDK frame either. */
interface OperationalEnvelope {
  sessionId: string
  uuid: string
  parentToolUseId: string | null
}

/** Which phase the turn loop is in: a model round is streaming, or the
 *  assembled round's tools are executing. The settlement path reads this fact
 *  to distinguish the SDK's aborted_streaming from aborted_tools (the SDK
 *  vocabulary itself stays the host adapter's business). */
export type TurnPhase = 'streaming' | 'tools'

/** Neutral outcome of a terminal result. The SDK's `terminal_reason` family is
 *  adapter-side vocabulary; this is the fact the core actually knows. A subset
 *  of the durable turn/end reasons — 'forked' is a session-log-only outcome that
 *  never reaches a live result frame. 'max-tokens' means the turn hit the
 *  per-request output cap (sticky across rounds) and is a warning, not an
 *  error: the preserved partial output still renders and the user can send a
 *  continuation. */
export type TurnResultReason = 'completed' | 'interrupted' | 'error' | 'max-tokens'

/** The neutral live-operational frame language (R6: live-only, never durable).
 *  Field names are neutral facts; the host adapter maps them to the exact SDK
 *  system/result subtypes native emits. `time` is the ms-epoch fact the host
 *  reads as `receivedAt` on task frames. `fastMode` is the boolean intent the
 *  adapter encodes as the SDK's 'on'/'off' string. CLOSED on purpose — consumers
 *  switch + assertNever over it. */
export type OperationalFrame =
  | ({ type: 'init'; fastMode: boolean } & OperationalEnvelope)
  | ({ type: 'api/retry'; attempt: number; maxRetries: number; delayMs: number } & OperationalEnvelope)
  | ({ type: 'informational'; text: string } & OperationalEnvelope)
  // Turn-start auto-memory recall (spec §7): the memories the supervisor
  // surfaced into the turn. The adapter projects it to the SDK system/
  // memory_recall frame the pump admits to the ring + seq sidecar
  // (BROADCAST_SYSTEM_SUBTYPES). File-backed entries carry NO content — the
  // renderer lazy-loads by path (the SDK memory_recall contract); `content` is
  // optional for a non-file-backed entry. parentToolUseId always null — main
  // turn only. The uuid is SHARED with the memory-kind supplement entry so the
  // live card and the durable injection pair by identity.
  | ({
      type: 'memory/recall'
      mode: 'select'
      memories: Array<{ path: string; scope: 'personal'; content?: string }>
    } & OperationalEnvelope)
  | {
      type: 'task/started'
      taskId: string
      toolUseId: string
      taskType: 'local_bash' | 'local_agent' | 'local_monitor'
      description: string
      subagentType?: string
      isBackgrounded: boolean
      time: number
    }
  | {
      type: 'task/progress'
      taskId: string
      toolUseId: string
      description: string
      subagentType?: string
      usage: { totalTokens: number; toolUses: number; durationMs: number }
      lastToolName?: string
      time: number
    }
  | {
      type: 'task/notification'
      taskId: string
      toolUseId: string
      description: string
      status: 'completed' | 'failed' | 'stopped'
      result?: string
      reason?: 'worker_restart'
      /** Process exit code of a shell run; absent where no code exists
       *  (monitor, signal kill, timeout, spawn failure). */
      exitCode?: number
      time: number
    }
  | ({
      type: 'result'
      result: string
      usage: TokenUsage
      numTurns: number
      durationMs: number
      isError: boolean
      /** Why the turn ended. `interrupted` means the user aborted it; the
       *  adapter maps that (plus `abortPhase`) to the SDK's aborted_streaming /
       *  aborted_tools. Absent = unclassified — the adapter then emits no
       *  `terminal_reason`, which is also what an older producer implies. */
      reason?: TurnResultReason
      /** The loop phase at the instant the turn was interrupted — stamped by
       *  the session's interrupt(), NOT re-read at settlement (the failure
       *  often surfaces in a later round, after the phase flipped back to
       *  streaming). Only set with reason 'interrupted'. */
      abortPhase?: TurnPhase
      fastMode?: boolean
      /** The slash command that produced this result, when it is a local
       *  control action rather than a model turn (e.g. 'compact' for the
       *  /compact control turn). The adapter projects it to the SDK
       *  `local_command` field. Two independent roles: the frame's empty SHAPE
       *  (zero turns, empty text, completed) is what isEmptyResultFrame reads
       *  to suppress the turn footer, while localCommandOf reading this field
       *  is what keeps the pump settling the frame as a real turn end. Absent
       *  on ordinary model-turn results. */
      localCommand?: string
    } & OperationalEnvelope)
  // Live-only next-prompt prediction (R6: never persisted); parentToolUseId always null — main turn only.
  // `suggestions` carries the batch when the fork offered more than one;
  // `suggestion` is always the first, so one-line consumers keep working.
  | ({ type: 'prompt/suggestion'; suggestion: string; suggestions?: string[] } & OperationalEnvelope)
  // Live-only hook activity (R6: never persisted). The host adapter projects it
  // to the SDK system/hook_started|hook_progress|hook_response frames the pump's
  // hookLifecycleMessage already parses — zero pump/UI change.
  | ({ type: 'hook/run'; event: HookRuntimeEvent } & OperationalEnvelope)

/** A conversation frame carrying its sidechain emission context (neutral).
 *  The core stamps `parentToolUseId` at emission — null for the main thread,
 *  the spawning `tool_use` id for a nested (Agent/Task) runner — because the
 *  conversation frames themselves (assistant bundle / raw passthrough /
 *  first-class tool result / user injection) carry no envelope identity. The
 *  host adapter derives the SDK envelope from this context (T10; the nested
 *  runner's neutral parent axis, T15). Operational frames are NOT wrapped:
 *  they carry their envelope inline. */
export interface EnvelopedConversationFrame {
  type: 'enveloped-conversation'
  frame: AssistantFrame | RawStreamEvent | ToolResultMessage | UserMessage
  parentToolUseId: string | null
}

/** The core emission union: everything the neutral core pushes onto its live
 *  `messages` channel. StreamChunk is assembler-internal (the host adapter
 *  throws on it — the host reads raw Anthropic events and settled messages,
 *  never a neutral chunk); RawStreamEvent is the R2 verbatim passthrough;
 *  AssistantFrame is the settled assistant bundle; OperationalFrame is the
 *  live-only system/result surface; ToolResultMessage is a first-class live
 *  tool result (T10 folds it into the emission union — the loop emits it via
 *  the widened NativeLoopFrame); UserMessage is a core-originated user
 *  conversation turn — the <task-notification> background-completion
 *  injection, which the host classifies by content. The core emits
 *  conversation frames wrapped in EnvelopedConversationFrame so the sidechain
 *  parent travels neutrally; the bare conversation variants remain for the
 *  projection contract and main-thread convenience. The host adapter
 *  projects each member to the SDK AgentMessage the pump consumes. */
export type NativeCoreFrame =
  | StreamChunk
  | RawStreamEvent
  | AssistantFrame
  | OperationalFrame
  | ToolResultMessage
  | UserMessage
  | EnvelopedConversationFrame