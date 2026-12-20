// Type definitions extracted from session-manager.ts for modularity.
// This file contains all public/internal interfaces and types.

import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { CanUseTool, EffortLevel, ElicitationResult, FastModeState, OnElicitation, OnUserDialog, PermissionMode, PermissionResult, PermissionUpdate, SDKMessage, SDKUserMessage, UserDialogResult } from '../shared/sdk-shapes/index.js'
import type { Pushable } from './pushable.js'
import type { ProviderProfile } from './config.js'
import type { MemoryRoots } from './memory-permission.js'
import type { SessionStore } from './persistence.js'
import type { McpConfigStore } from './mcp-config.js'
import type { ManagedMcpRegistry } from './mcp/managed-registry.js'
import type { ContributionRegistry } from './session-contributions/registry.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import type { ActiveWorktreeInfo, PluginLoadError, SessionInfoBase, SessionMemorySettings, ThinkingSetting, WorktreeInfo } from '../shared/session-info.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { ProviderSessionHandle } from './providers/types.js'
import type { FileCopy } from './snapshot/capture.js'
import type { HookRunRecord, HookRuntimeEvent, SessionHooksConfig } from '../shared/hooks.js'
import type { SessionSkillOverride } from '../shared/skills.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { PromptUuidEntry } from './prompt-uuid-store.js'
import type { ElicitationDecision, ElicitationRequestUi } from '../shared/elicitation.js'
import type { CliNotification, WsMessageConsumed, WsMessageSteered, WsMessageQueued, WsMessagesWithdrawn, WsMessagesEvicted, WsTranscriptRebased, WsRebuildWaiting, WsTurnChanges, WsTerminalSnapshot, WsTerminalOutput, WsTerminalState } from '../shared/ws-protocol.js'
import type { TerminalSnapshot } from '../shared/terminal.js'
import type { UserDialogDecision, UserDialogRequestUi } from '../shared/user-dialog.js'
import type { FirstPartyToolStatus } from '../shared/first-party.js'
import type { TaskOutputDelta, TaskOutputStreamUnavailableReason } from '../shared/task-output.js'
import type { SessionStats } from '../shared/session-stats.js'
import type { TeamSnapshot } from '../shared/team.js'
import type { PermissionApproval } from '../shared/permission-request.js'
import type { PluginApprovalResult } from '../shared/app-plugins/plugin-approval.js'
import type { TaskRecordUi } from '../shared/tasks.js'

/** CLI subprocess diagnostics for one session (SDK stderr tail + the
 *  optional per-session CLI debug log file). */
export interface SessionCliDiagnostics {
  cliDebug: { global: boolean; perSession?: boolean; effective: boolean }
  stderrTail: string[]
  debugLog: { exists: boolean; path?: string; size?: number }
}

/** Status of one registered first-party tool server for one session. */
export type FirstPartyToolServerStatus = FirstPartyToolStatus

/** Plain-JSON projection of one session for the dev-only `appdebug` tools.
 *  Carries no SDK message bodies — see DebugSessionDetail.historyTail. */
export interface DebugSessionSummary {
  id: string
  title?: string
  /** Derived, never stored: 'terminated' if `terminated`, else 'live' if
   *  `running`, else 'dormant'. `SessionInfo` has no phase field. */
  phase: 'live' | 'dormant' | 'terminated'
  terminatedReason?: string
  cwd?: string
  /** Owning provider name from the registry (`claude` = CLI subprocess,
   *  `native` = in-process loop). Absent on metas persisted before the field
   *  existed — the server treats those as `claude` (the default). Surfaced
   *  here so the dev `appdebug` lens can tell the two apart without reading
   *  the session meta on disk. */
  provider?: string
  model?: string
  permissionMode?: string
  running: boolean
  terminated: boolean
  slept?: boolean
  subscribers: number
  messageCount: number
  /** Sent-but-unfinished turns (mirrors the client's Working state). */
  pendingTurns: number
  /** Tool-use permission requests parked awaiting a decision. */
  pendingPermissions: number
  /** Derived: TOP-LEVEL user turns in the main ring that the SDK has received
   *  but not yet consumed — mirrors the client's `deriveDeliveryStatus`, so it
   *  agrees with what the UI renders as "queued". Counted by
   *  `countQueuedUserTurns` (server/history-utils.ts). */
  queuedInputs: number
  gitStartSha?: string
  firstPartyErrors?: Record<string, string>
}

export interface DebugSessionDetail extends DebugSessionSummary {
  /** Tail of the merged history, projected to routing metadata ONLY. The
   *  message body is deliberately dropped: the ring caps at 500 frames each
   *  potentially carrying a large payload. */
  historyTail: Array<{
    type: string
    subtype?: string
    uuid?: string
    parentToolUseId?: string
    receivedAt?: number
    consumedAt?: number
  }>
  withdrawnUuids: string[]
  /** Uuids of in-flight steered messages (debug projection of
   *  `Session.dispatch.steeredInFlight`). */
  steeredInFlight: string[]
  /** app-level uuid → SDK on-disk uuid pairs (the rewind-files mapping). */
  promptUuids: Array<{ u: string; v?: string }>
  tasks: Array<{
    taskId: string
    taskType?: string
    status: string
    isBackgrounded?: boolean
    lastToolName?: string
    startedAt?: number
    endedAt?: number
  }>
  cli: SessionCliDiagnostics | null
  /** Live-only: `toolServerStatus` calls require(). Null for a dormant or
   *  terminated session. */
  toolServers: FirstPartyToolServerStatus[] | null
  /** `contextUsage(id)` result, or null when the session is not live
   *  (contextUsage requires a live Query and throws otherwise). */
  contextUsage: unknown | null
  /** The pump-cached LiteContextUsage — what the WS `context-usage` frames and
   *  the ContextBar actually serve — or null before any snapshot exists.
   *  Read side by side with `contextUsage` (the CLI's live rich breakdown):
   *  this pair is the context-usage debugging lens, and a large mismatch
   *  between the two is the signature of a wrong cached snapshot (the
   *  aggregate-usage bug cached 995,023/1M while the CLI's own accounting
   *  said 155,641/1M). Live-only — mirrors the pump's in-memory cache, null
   *  for a dormant or terminated session. */
  cachedContextUsage: import('./session-pump.js').LiteContextUsage | null
  /** Derived, live-only: true when BOTH readings exist and their totalTokens
   *  disagree by more than CONTEXT_USAGE_MISMATCH_RATIO in either direction —
   *  the "one lens is lying" signal. False when either side is missing. */
  contextUsageMismatch: boolean
}

/** One frame on the primary per-session message queue: an SDK message, the
 *  ordered-rebase control envelope (spec §8.3), or the actionable
 *  rebuild-waiting status (spec §8.1). Both control frames ride the SAME FIFO
 *  so every connection receives them in order relative to live frames;
 *  frame-bridge distinguishes them by `kind` and forwards them unwrapped. */
export type SessionLiveFrame = SDKMessage | WsTranscriptRebased | WsRebuildWaiting

/** Subscriber — each connected client gets one of these. */
export interface Subscriber {
  id: string
  push: (msg: SessionLiveFrame) => void
  end: () => void
  closed: boolean
}

/** Permission-channel subscriber — separate from the SDK message channel so
 *  we don't have to widen the Subscriber type into a union. */
export type PermissionEvent =
  | { kind: 'request'; payload: PermissionRequestSnapshot }
  | { kind: 'resolved'; pid: string; decision: PermissionDecisionSummary }
export interface PermissionSubscriber {
  id: string
  push: (ev: PermissionEvent) => void
  end: () => void
}

/** Elicitation-channel subscriber — mirrors PermissionSubscriber but for
 *  MCP elicitation (auth) events, on its own subscriber set so the two
 *  fan-outs never mix. */
export type ElicitationEvent =
  | { kind: 'request'; payload: ElicitationRequestUi }
  | { kind: 'resolved'; eid: string; decision: ElicitationDecision }
export interface ElicitationSubscriber {
  id: string
  push: (ev: ElicitationEvent) => void
  end: () => void
}

/** User-dialog-channel subscriber — mirrors ElicitationSubscriber but for
 *  blocking CLI dialogs (e.g. the refusal-fallback prompt), on its own
 *  subscriber set. */
export type DialogEvent =
  | { kind: 'request'; payload: UserDialogRequestUi }
  | { kind: 'resolved'; did: string; decision: UserDialogDecision; retractedMessageUuids?: string[]; generation?: number }
export interface DialogSubscriber {
  id: string
  push: (ev: DialogEvent) => void
  end: () => void
}

// Re-export canonical MCP elicitation shapes from shared.
export type { ElicitationRequestUi, ElicitationDecision }
// Re-export canonical user-dialog shapes from shared.
export type { UserDialogRequestUi, UserDialogDecision }

// Re-export canonical QuestionSpec from shared.
export type { QuestionSpec } from '../shared/question-spec.js'

// Re-export canonical PermissionRequestSnapshot from shared.
// Server instantiates with the SDK's PermissionUpdate[] for suggestions.
import type { PermissionRequestBase } from '../shared/permission-request.js'
export type PermissionRequestSnapshot = PermissionRequestBase<PermissionUpdate[]>

/** Summary of how a pending request was resolved (broadcast to all tabs).
 *  Extends the canonical `PermissionDecision` from shared/ws-protocol.ts
 *  so server and client use a structurally identical type. */
import type { PermissionDecision } from '../shared/ws-protocol.js'
export type PermissionDecisionSummary = PermissionDecision

/** Answer submitted for a pending AskUserQuestion. Indices align with
 *  the `questions` array. Each entry is either a single option label
 *  (single-select) or an array of labels (multi-select), or null when
 *  the user skipped (we forward a "user skipped" note to the model). */
export type QuestionAnswer = string | string[] | null

/** Server-only lifecycle fields shared by every pending request. */
interface PendingLifecycle {
  signal: AbortSignal
  abortHandler: () => void
}

/** Internal server-side state per pending request. Carries the SDK
 *  resolver + signal alongside the JSON-serializable snapshot so the
 *  single `pending` map can hold every pending flavour. Plugin approvals
 *  resolve a structured `PluginApprovalResult` instead of an SDK permission
 *  result, so they carry `resolveApproval` and no `resolve`. */
export type PendingPermission =
  | (Extract<PermissionRequestSnapshot, { kind: 'permission' }> & PendingLifecycle & {
      resolve: (r: PermissionResult) => void
      /** Server-only: the pending's tool is escalation-capable, so
       *  `sandbox_permissions`/`justification` are engine control fields to strip
       *  on allow. Never serialized into the snapshot. */
      sandboxControlFields?: boolean
    })
  | (Extract<PermissionRequestSnapshot, { kind: 'plan-review' }> & PendingLifecycle & {
      resolve: (r: PermissionResult) => void
    })
  | (Extract<PermissionRequestSnapshot, { kind: 'question' }> & PendingLifecycle & {
      origin?: undefined
      approval?: undefined
      resolve: (r: PermissionResult) => void
    })
  | (Extract<PermissionRequestSnapshot, { kind: 'question' }> & PendingLifecycle & {
      origin: 'plugin'
      approval: PermissionApproval
      resolveApproval: (r: PluginApprovalResult) => void
    })

/** Internal server-side state per pending MCP elicitation. Carries the SDK
 *  resolver + signal alongside the JSON-serializable snapshot, mirroring
 *  PendingPermission. Resolving with an ElicitationResult IS the answer to
 *  the SDK's `await onElicitation(...)` — no id-based correlation needed. */
export type PendingElicitation = ElicitationRequestUi & {
  resolve: (r: ElicitationResult) => void
  signal: AbortSignal
  abortHandler: () => void
}

/** Internal server-side state per pending user dialog. Carries the SDK
 *  resolver + signal alongside the JSON-serializable snapshot, mirroring
 *  PendingElicitation. Resolving with a UserDialogResult IS the answer to
 *  the SDK's `await onUserDialog(...)` — no id-based correlation needed. */
export type PendingUserDialog = UserDialogRequestUi & {
  resolve: (r: UserDialogResult) => void
  signal: AbortSignal
  abortHandler: () => void
}

/** Metadata returned by list() / get(). Field shape lives in
 *  shared/session-info.ts so client and server cannot drift. */
export type SessionInfo = SessionInfoBase<SdkAgentPermissionMode>

/** A session discoverable on disk via the SDK's `listSessions()`, surfaced
 *  to the frontend's /resume picker. Spans BOTH sessions this app created
 *  (`known: true`) and sessions created by the `claude` CLI directly in the
 *  same project dirs (`known: false`) — the latter are the whole point of
 *  the picker (they're invisible in the sidebar). `running` / `terminated`
 *  are annotated from this app's live + persisted state so the picker can
 *  dim/disable rows that can't be resumed. */
export interface ResumableSession {
  provider?: string
  sessionId: string
  /** The session's REAL title only: customTitle (a CLI-side /rename; the SDK
   *  folds its own aiTitle into this field). Undefined when untitled — never
   *  derived from firstPrompt/summary. Derived names must not become the
   *  title: adoptDiskSession persists it and the resume spawn forwards it as
   *  Options.title, which the CLI then bakes into the transcript as
   *  custom-title entries. The /resume picker labels untitled rows from
   *  `firstPrompt` itself (display-only). */
  title?: string
  /** On-disk custom title (SDK customTitle, folding in the CLI's aiTitle).
   *  Carried separately from `title` so listResumable can let a CLI-side
   *  /rename win over this app's stored title. */
  customTitle?: string
  /** First meaningful user prompt — shown as a preview/secondary line. */
  firstPrompt?: string
  /** Last user prompt — tail-read from the transcript (`last-prompt` entry,
   *  falling back to the newest string-content user message). Display-only
   *  preview for the /resume picker; whitespace-condensed and capped at 120
   *  chars. Undefined when the transcript is missing or has no prompt. */
  lastPrompt?: string
  cwd?: string
  /** The CLI's permission mode (default/acceptEdits/bypassPermissions/plan),
   *  from the SDK's getSessionInfo `mode` field. Only set for CLI-created
   *  sessions adopted from disk; sessions this app created read it from
   *  sessions.json instead. */
  permissionMode?: string
  /** Creation time (epoch ms), from the transcript's first entry. */
  createdAt?: number
  /** Last-modified time (epoch ms) of the on-disk transcript. */
  lastModified: number
  gitBranch?: string
  /** True when this app already tracks the session (live or persisted). */
  known: boolean
  /** True when the session currently has a live Query in memory. */
  running: boolean
  /** True when this app has marked the session terminated (cannot resume). */
  terminated: boolean
  /** True when terminated but only with a transient reason (crash / query
   *  error) — the server would still allow a manual resume. Mirrors
   *  SessionInfo.canRetryResume so the /resume picker can offer retry on
   *  transiently-terminated sessions instead of greying them out. */
  canRetryResume?: boolean
}

/** Re-export the canonical shapes from shared so server-side modules
 *  that import them (recap manager, session manager) can pull them
 *  through `session-types.ts` like everything else. */
export type { SessionPhase, SessionRecap, SessionRecapStats } from '../shared/session-info.js'

/** Coarse per-session activity snapshot returned by `SessionManager.listActivity()`
 *  and surfaced to plugins via the `sessions.list` Host API. Single source of
 *  truth lives in the shared wire protocol so server and plugin contract can't
 *  drift. */
export type { SessionActivity } from '../shared/app-plugins/rpc-protocol.js'

/** One host-dispatched input tracked for the rebuild drain-preserve-replay
 *  (spec §8.1, Task 5). `payload` is the public wire form (ring/broadcast);
 *  `providerPayload` is the resolved form the provider enqueue uses (absent
 *  for plain-text sends, where payload === providerPayload). */
export interface DispatchLedgerEntry {
  kind: 'user' | 'supplement' | 'control'
  dispatchOrdinal: number
  payload: SDKUserMessage
  providerPayload?: unknown
}

/** Every per-session outbound subscriber collection. One object per live
 *  Session so subscriber wiring and teardown (`endAllSubscribers`) have a
 *  single owner instead of sixteen flat fields on Session. */
export interface SessionChannels {
  subscribers: Map<string, Subscriber>
  permissionSubscribers: Map<string, PermissionSubscriber>
  elicitationSubscribers: Map<string, ElicitationSubscriber>
  dialogSubscribers: Map<string, DialogSubscriber>
  /** Plugin outbound-event subscribers (App Plugin `sessions.subscribe`).
   *  Separate from `subscribers` so plugin consumers can't block or be
   *  evicted by browser-tab logic, and so we can end them at teardown
   *  without touching the WS live set. */
  pluginSubscribers: Map<string, Subscriber>
  /** Per-subscriber pushables for context_usage events — separate from
   *  message history so reconnects don't replay stale usage snapshots. */
  contextUsageSubscribers: Set<Pushable<unknown>>
  /** Per-subscriber pushables for whole-log session statistics (`session-stats`
   *  frames). Mirrors contextUsageSubscribers. */
  sessionStatsSubscribers: Set<Pushable<SessionStats>>
  /** Per-subscriber pushables for prompt_suggestion events — separate from
   *  message history (suggestions are ephemeral, not conversation content). */
  promptSuggestionSubscribers: Set<Pushable<unknown>>
  /** Per-subscriber pushables receiving FULL task-list snapshots (the
   *  Map's values as an array) on every task-state change. */
  taskSubscribers: Set<Pushable<TaskRecordUi[]>>
  /** Per-subscriber pushables for `git-snapshot` frames carrying full
   *  status + branches + stashes. */
  gitStatusSubscribers: Set<Pushable<unknown>>
  /** Per-subscriber pushables for `tasklist-snapshot` frames (full derived
   *  TaskCreate/TaskUpdate fold). */
  tasklistSubscribers: Set<Pushable<unknown>>
  /** Per-subscriber pushables for input-queue message-status signal frames
   *  (`message-consumed` / `messages-withdrawn` / etc.). */
  messageStatusSubscribers: Set<Pushable<WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges>>
  commandSubscribers: Set<Pushable<unknown>>
  hookRunSubscribers: Set<Pushable<HookRuntimeEvent>>
  /** Per-subscriber pushables for `session-recap-update` frames. */
  recapSubscribers: Set<Pushable<unknown>>
  /** Per-subscriber pushables for `session-cleared` signal frames. */
  sessionClearedSubscribers: Set<Pushable<unknown>>
}

/** Build a fresh, empty SessionChannels. Every Session constructor (spawn and
 *  test fixtures) goes through this so the set of collections cannot drift. */
export function createSessionChannels(): SessionChannels {
  return {
    subscribers: new Map(),
    permissionSubscribers: new Map(),
    elicitationSubscribers: new Map(),
    dialogSubscribers: new Map(),
    pluginSubscribers: new Map(),
    contextUsageSubscribers: new Set(),
    sessionStatsSubscribers: new Set(),
    promptSuggestionSubscribers: new Set(),
    taskSubscribers: new Set(),
    gitStatusSubscribers: new Set(),
    tasklistSubscribers: new Set(),
    messageStatusSubscribers: new Set(),
    commandSubscribers: new Set(),
    hookRunSubscribers: new Set(),
    recapSubscribers: new Set(),
    sessionClearedSubscribers: new Set(),
  }
}

/** Live background-task state for one Session. Grouped into one owned object
 *  (map + revision + hydration) instead of three flat fields, so the pump,
 *  watcher and broadcaster read/write one collaborating piece. */
export interface SessionTaskState {
  /** Live task map. Durable records are hydrated into it on spawn; live
   *  updates stay here; cleared on /clear. */
  tasks: Map<string, TaskRecordUi>
  /** Monotonic revision bumped on every task-state change. */
  revision?: number
  /** Set while the sidecar hydration spawned for this session is still
   *  folding records, so a concurrent result read can wait rather than fall
   *  back to a stale disk generation. */
  hydration?: Promise<void>
}

/** Build fresh, empty SessionTaskState (used by the spawn literal and test
 *  fixtures so the shape cannot drift). */
export function createSessionTaskState(): SessionTaskState {
  return { tasks: new Map(), revision: 0 }
}

/** Dispatch-side runtime state for one Session. Five collaborating
 *  collections grouped under one owner instead of five flat fields on
 *  Session. */
export interface SessionDispatchState {
  /** In-memory mirror of the promptUuids sidecar (server/prompt-uuid-store.ts):
   *  the server-minted uuid + content hash of each top-level prompt ever sent,
   *  newest-capped to historyCap. Loaded from the sidecar on resume, empty on a
   *  fresh spawn, appended on send(). Used by resume() to rewrite the disk-seed
   *  ring's prompt uuids (SDK V → server U) so the client's uuid-anchored
   *  replay overlap detection works after a server restart. Undefined on
   *  sessions spawned before this field existed (treated as empty → no bridge,
   *  signature fallback handles dedup). */
  promptUuids?: PromptUuidEntry[]
  /** In-flight steered messages (uuid → ring message object), populated by
   *  SessionManager.steerQueuedMessage and cleared on injected / requeued /
   *  withdrawn (spec §6.1). Kept as a Map rather than a ring scan so the
   *  turn-end fallback can recover the original message even after ring
   *  eviction (historyCap). */
  steeredInFlight: Map<string, SDKUserMessage>
  /** Per-session dispatch ledger (spec §8.1 drain-preserve-replay, Task 5):
   *  every input the host dispatched (user / supplement / control) keyed by its
   *  queueEntryId (uuid), carrying the global dispatchOrdinal + public payload
   *  + resolved provider payload. The rebuild quiesce's drainInputQueue joins
   *  the live queues (writer queued-not-published, host Pushable, undelivered
   *  supplements) against this ledger to preserve each entry's ordinal/kind/
   *  payload for the resume replay. Runtime-only: read at drain (before
   *  teardown); the durable drained-to-pending rows drive the post-resume
   *  replay, so a fresh Session starts empty. Optional so minimal test fixtures
   *  that never dispatch input can omit it; spawn always initializes it and the
   *  dispatch sites lazily create it (`??=`) for any fixture that does dispatch. */
  dispatchLedger?: Map<string, DispatchLedgerEntry>
  /** Snapshot anchor captures deferred because send() fired while the
   *  session was working (pendingTurns>0, queueDepth>0, etc). Each uuid
   *  is a user message that needs capture+recordAnchor when the turn
   *  finishes and the message is consumed. Cleared on consume. */
  pendingSnapshotAnchors?: string[]
  /** Server-minted uuids of user turns withdrawn by cancelQueued interrupts
   *  (most recent last, capped). Replayed to each NEW message-status
   *  subscriber as a synthetic `messages-withdrawn` frame so a tab that was
   *  disconnected during the stop still evicts its bubbles: no later frame
   *  or page ever re-sends the withdrawn messages, so this synthetic frame
   *  is the only signal a reconnecting tab gets. */
  withdrawnUuids: string[]
}

/** Build fresh, empty SessionDispatchState (spawn literal and test fixtures). */
export function createSessionDispatchState(): SessionDispatchState {
  return {
    steeredInFlight: new Map(),
    dispatchLedger: new Map(),
    withdrawnUuids: [],
  }
}

export interface Session {
  id: string
  provider: string
  createdAt: number
  lastActivityAt: number
  cwd?: string
  model?: string
  /** Start-as custom agent name (SDK Options.agent). Stored on the live
   *  session; persisted via SessionMeta so resume/restart/fork keep the
   *  persona (dropped with a warning if its def is later deleted/disabled). */
  agent?: string
  /** YAML preset this session was composed from. Persisted via SessionMeta so
   *  the UI label survives resume/restart/fork; resume uses the stored
   *  composition values and never re-resolves the preset. */
  preset?: string
  /** Preset YAML content hash captured at create time (provenance, not a
   *  re-resolution trigger). Persisted via SessionMeta. */
  presetRevision?: string
  /** Provider profile id this session is pinned to. Undefined = follow the
   *  active profile. Persisted via SessionMeta; resolved at spawn. */
  profileId?: string
  permissionMode?: SdkAgentPermissionMode
  title?: string
  /** Anthropic beta flags the session was spawned with (e.g.
   *  `context-1m-...`). Stored on the live session so restart / resume
   *  / fork can re-apply them and the context window stays consistent. */
  betas?: string[]
  /** User intent: whether fast mode is requested for this session. Set via
   *  setFastMode (forwarded to the SDK as applyFlagSettings({ fastMode })),
   *  persisted so it survives resume/restart, and re-applied on respawn. */
  fastMode?: boolean
  /** Per-session auto-memory settings (enable / directory / auto-dream).
   *  Set via setMemorySettings (forwarded to the SDK as applyFlagSettings
   *  memory keys), persisted so it survives resume/restart, and re-applied
   *  on respawn. Undefined when no memory key has been pinned. */
  memory?: SessionMemorySettings
  /** Resolved native auto-memory containment roots for the permission broker
   *  (own = CRW-managed writable store, claude = CLI-managed read-only compat
   *  dir). NATIVE-only: claude sessions keep their CLI-managed memory and leave
   *  this undefined, so the broker's root-scoped exemption is inert for them.
   *  Runtime-derived (never persisted) — recomputed at spawn and whenever the
   *  memory directory setting changes (see SessionManager.refreshMemoryRoots).
   *  Undefined when the roots cannot be resolved (no cwd, or an override that
   *  fails validation), which fails the exemption closed. */
  memoryRoots?: MemoryRoots

  /** SDK-reported runtime fast-mode state ('off' | 'cooldown' | 'on'),
   *  parsed from system/init and result messages. Read-only — reflects what
   *  the backend is actually doing (e.g. 'cooldown' after a rate limit).
   *  The CLI reports this field on EVERY init/result regardless of model
   *  (always 'off' for non-eligible models — see fastModeSupported), so it
   *  does NOT indicate model support. Not persisted — the SDK re-reports it
   *  after respawn. */
  fastModeState?: FastModeState
  /** Whether the current route supports fast mode at all — resolved from its
   *  DECLARED capabilities (profile override → shipped catalog → fail-soft
   *  default, `shared/model-capability.ts`), the same fact the wire gate reads.
   *  Three-state like thinkingSupported:
   *  undefined = no model set yet → UI shows the chip; false = hide it.
   *  Recomputed at spawn and on every model switch, like effortLevels. */
  fastModeSupported?: boolean
  /** Runtime compaction state — true while compaction of the transcript is in
   *  flight, so the WorkingBubble can show "Recap…" instead of a stale phase.
   *  Set by the SDK's `system/status` (`status: 'compacting'`) and by the
   *  manager during a native in-turn compaction (both with an update
   *  broadcast); transient, not persisted. Cleared at turn end as a lifecycle
   *  bound (compaction is a mid-turn phenomenon). */
  compacting?: boolean
  /** True while the manager's native in-place auto-compact
   *  (maybeAutoCompact) is running for this session. Guards against a second
   *  trigger racing the first (two results settling back-to-back). Runtime-only
   *  — never persisted, reset to false in the trigger's finally. */
  autoCompacting: boolean
  /** A native `/compact` control turn requested in-place compaction through
   *  the host callback (requestCompact), with the command's trailing focus
   *  instructions (absent for a bare `/compact`). Set DURING the control turn,
   *  before its terminal result; consumed by the post-settle trigger (the same
   *  setImmediate point as the auto-compact trigger), which runs the manual
   *  in-place flow under the identical idle gating. Runtime-only — never
   *  persisted; a respawn starts fresh (undefined). */
  manualCompactRequest?: { instructions?: string }
  /** Abort handle + busy marker for the app-side /handoff summarize window.
   *  Set by compact({handoff:true}) for the duration of the aux summarisation
   *  ONLY: its presence maps phaseOf to 'working' and makes requireSendable
   *  409, so input cannot race the seeded clear, and POST /handoff/cancel
   *  aborts the summarisation through it (the clear/spawn tail is not
   *  cancellable). Cleared before doClear runs and in finally on every exit
   *  path. Runtime-only; never persisted. */
  handoffAbort?: AbortController
  /** Plugin load failures reported by the CLI on `system/init` (SDK 0.3.295
   *  `plugin_errors`). Latest-wins per init frame — the key is omitted when
   *  the load was clean, so an init frame without it CLEARS the list. Not
   *  persisted; a respawn starts from a fresh Session object (undefined) and
   *  the next init frame repopulates. See PluginLoadError in
   *  shared/session-info.ts for the shape. */
  pluginErrors?: PluginLoadError[]
  /** User intent: reasoning effort level ('low'|'medium'|'high'|'xhigh'|
   *  'max'). Controls how many tokens the model spends. Persisted, re-applied
   *  on respawn. Undefined means no explicit level (SDK default 'high'). */
  effortLevel?: EffortLevel
  /** Structured hooks config for this session. Persisted and re-applied on resume. */
  hooks?: SessionHooksConfig
  /** User intent: directories the session may access beyond its cwd (SDK
   *  `Options.additionalDirectories` / CLI `--add-dir`), normalized to
   *  absolute paths at spawn. Persisted via SessionMeta; read by the permission
   *  broker so acceptEdits / auto treat edits there as in-scope, and by the
   *  native provider to widen its file-tool containment roots. */
  additionalDirectories?: string[]
  /** Effort levels the CURRENT model supports, fetched from the SDK
   *  (supportedModels) at spawn / model-change. Three-state:
   *   - undefined: capability unknown (not fetched yet, model not matched,
   *     or proxy didn't report it) → UI falls back to offering all 5.
   *   - []        : model explicitly does NOT support effort → UI hides chip.
   *   - [levels]  : the supported subset → UI offers only these.
   *  Not persisted — re-fetched on every spawn (capability tracks the
   *  model + SDK version, not the conversation). */
  effortLevels?: EffortLevel[]
  /** User intent: extended-thinking config (SDK ThinkingConfig shape).
   *  Persisted, re-applied on respawn via Options.thinking. Undefined means
   *  no explicit choice (SDK/model default). */
  thinking?: ThinkingSetting
  /** User intent: API-side task budget in tokens (SDK Options.taskBudget).
   *  Persisted, re-applied on respawn via Options.taskBudget — pure
   *  spawn-time key (no Settings entry, no control method), so a running
   *  session is never contacted. */
  taskBudget?: { total: number }
  /** Whether the CURRENT route supports extended thinking at all — resolved
   *  from its declared capabilities (`shared/model-capability.ts`), NOT guessed
   *  from the id and NOT taken from the old SDK report. Three-state:
   *   - undefined: no model set yet → UI shows the chip (fail-open).
   *   - false    : the route does not offer thinking → UI hides the chip.
   *   - true     : supported.
   *  Not persisted — re-derived on every spawn / model switch. */
  thinkingSupported?: boolean
  /** Spawn intent: the auto-compact window chosen on the New session form
   *  (absolute tokens; undefined = auto). Folded into
   *  `Options.settings.autoCompactWindow` on every spawn. Both providers read
   *  it at spawn as a policy window clamped under the model window: claude
   *  hands it to the CLI, native derives its compaction threshold from
   *  `min(modelWindow, pin)`. Spawn-time only — claude's runtime
   *  `applyFlagSettings` channel is inert for this key
   *  (docs/research/2026-11-25-claude-cli-auto-compact.md §4.2.1), and native
   *  has no live-setter channel. */
  autoCompactWindow?: number
  handle: ProviderSessionHandle
  /** Every per-session outbound subscriber collection (messages, permissions,
   *  elicitations, dialogs, plugins, usage, stats, suggestions, tasks, git,
   *  tasklist, message-status, commands, hook-runs, recap, cleared). Owned as
   *  one object so teardown is one call and Session does not carry sixteen
   *  flat maps/sets. */
  channels: SessionChannels
  history: SDKMessage[]
  /** Subagent frames only (parent_tool_use_id != null) — a separate FIFO
   *  budget (config subagentHistoryCap) so subagent volume can never evict
   *  main-thread frames from `history`. Every read surface (replay, getHistory,
   *  fork seeds, compact input) goes through SessionManager.mergedHistory(),
   *  which merges both rings in receivedAt order. Not persisted to disk —
   *  the claude/CLI JSONL reader drops isSidechain lines, so after a server
   *  restart a claude session's subagent transcript is gone (same as before
   *  the split). The native provider's own session log keeps sidechain
   *  frames (persisted with parent_tool_use_id). */
  subagentHistory: SDKMessage[]
  pumpTask: Promise<void>
  running: boolean
  terminated: boolean
  terminatedReason?: string
  error?: string
  /** Pending turns (user messages sent but no matching `result` yet). A
   *  simple counter rather than a set because we don't need to identify
   *  which specific turn is outstanding — just whether ANY is. */
  pendingTurns: number
  /** Set true while SessionManager.clear() is in flight: from the moment we
   *  begin tearing down the live Query through the fresh respawn of a brand
   *  new Query. Read by the pump's cleanupPump branch (skip auto-resume; do
   *  NOT mark terminated; keep subscribers alive across the gap) and by
   *  autoResume itself (refuse to fire while a clear is driving its own
   *  respawn). Cleared in clear()'s finally block once the new pump is up.
   *  Runtime-only; never persisted. */
  clearing?: boolean
  /** Epoch ms when the first pending turn started. Cleared when all turns
   *  complete (pendingTurns drops to 0) or the session terminates. */
  workingSince?: number
  /** True while a dispatched turn has actually STARTED on the CLI side — set
   *  by onPromptEcho when the SDK echoes a sent prompt back (the echo is the
   *  proof the CLI took the message), and by the pump's unaccounted-turn
   *  stamp for CLI-driven turns (a `<task-notification>` prompt the CLI
   *  injects internally never streams to the pump, so no echo lands — the
   *  first main-thread assistant frame is the proof instead; see
   *  session-pump.ts), cleared on `result` (the turn is done; with
   *  moreQueued the next turn hasn't started yet) and on every teardown
   *  that zeroes pendingTurns. pendingTurns alone can't distinguish "queued,
   *  no turn running" from "turn in flight" — interrupt()'s cancelQueued
   *  clear (see session-manager) needs that discriminator to avoid clearing
   *  the working state while an aborted result is still owed. Runtime-only. */
  turnActive?: boolean
  /** Epoch ms of the last auto-interrupt the GC fired against this session.
   *  Used to throttle: we don't re-fire interrupt on every tick. Cleared
   *  when state actually progresses (lastActivityAt moves) or the turn
   *  completes. */
  autoInterruptedAt?: number
  /** Timestamp of the last `result` message, used for the unread badge. */
  lastTurnAt?: number
  /** One-line excerpt of the last completed turn's final reply, shown by the
   *  client's turn-complete toast / desktop notification. Written by the pump
   *  on the `result` frame BEFORE persist(), so the session-update that flips
   *  `working` to false already carries it. Cleared when a new turn is
   *  dispatched (`pushToSession`) or first observed by the pump for a
   *  CLI-driven turn — so a turn that ends without a result (interrupt heal,
   *  local `!` command, clean shutdown) cannot re-announce an unrelated
   *  reply — and when a result carries no user-visible text (empty
   *  background-task bookends, error results). Runtime-only: never persisted. */
  lastTurnSummary?: string
  /** uuid of the most recent `assistant` message (updated on every assistant
   *  msg). Used to promote `lastSafeResumeUuid` when a turn completes.
   *  Runtime-only. */
  lastAssistantUuid?: string
  /** uuid of the last assistant message belonging to a *successfully
   *  completed* turn (promoted from `lastAssistantUuid` when a `result`
   *  subtype==='success' lands). Nothing forks from here — the manual
   *  "Fork from last completed turn" button resolves its anchor from the
   *  turn-anchor sidecar instead. Kept because the pump still
   *  promotes it (cheap) and history-reader mirrors its success-only
   *  semantics. undefined when no turn has completed (the first-turn-crash
   *  floor). Runtime-only. */
  lastSafeResumeUuid?: string
  /** Snapshot of HEAD captured at session spawn. Anchors the
   *  session-scoped `session-files` / `session-diff` routes (no current UI
   *  consumer). Mirrored into SessionInfo and persisted via SessionMeta so
   *  it survives resume + server restart. */
  gitStartSha?: string
  /** Work-tree top level captured at spawn (git rev-parse --show-toplevel).
   *  The git-snapshot fan-out group key: sessions sharing a repoRoot share
   *  one pushed git snapshot. Undefined for non-repo cwds (fallback key:
   *  cwd) and for sessions spawned before this field existed (until their
   *  next respawn). Persisted via SessionMeta. */
  repoRoot?: string
  /** Worktree isolation metadata. Undefined = the session runs in the user's
   *  own checkout. Persisted; survives resume/restart. */
  worktree?: WorktreeInfo
  /** Agent-entered worktree (EnterWorktree until ExitWorktree), reported by
   *  the provider's onActiveWorktree callback. Persisted as last-known via
   *  SessionMeta; authoritative value is re-derived on resume. */
  activeWorktree?: ActiveWorktreeInfo
  /** When present, this session is a Side Chat forked from the
   *  indicated parent session. Set by createSideChat(), persisted via
   *  SessionMeta, and mirrored into SessionInfo. */
  parentId?: string
  /** uuid of the parent's last renderable message at Side-Chat fork time.
   *  The fork copies the parent's transcript verbatim into this session's
   *  on-disk file, then appends the side chat's own turns — so everything
   *  up to AND including this uuid is inherited parent context that the UI
   *  must never display (it's reference-only, per SIDE_DEVELOPER_INSTRUCTIONS).
   *  Used as the `afterUuid` boundary for history reads (getHistoryPage /
   *  resume seed / search) so paging and resume-seeding surface only the
   *  side chat's own messages. Undefined for non-Side-Chat sessions. */
  forkBoundaryUuid?: string
  /** Names of MCP servers the session was spawned with. Derived from
   *  the resolved mcpServers config at create / resume / fork. Persisted
   *  via SessionMeta and mirrored into SessionInfo so the client can
   *  compute "available" reliably without the flaky mcp-status request. */
  mcpServerNames?: string[]
  /** Runtime-only: the last user-configured dynamic MCP servers map passed
   *  to setMcpServers (pre-injection — never contains first-party servers).
   *  Initialized at spawn from the pre-injection mcpServers map. Used by the
   *  immediate first-party toggle to re-run injection without dropping the
   *  user's servers. NOT persisted (re-established by the client on resume). */
  dynamicMcpServers?: Record<string, unknown>
  /** Runtime-only: per-first-party-server build/registration errors from the
   *  last injection, surfaced via toolServerStatus. NOT persisted. */
  firstPartyErrors?: Record<string, string>
  /** Runtime-only injection token, mirrored into SessionInfo so clients can
   *  invalidate first-party status caches after every injection attempt. */
  firstPartyRevision?: string
  /** Compound keys of the plugin subset this session was spawned with.
   *  `undefined` = all enabled; `[]` = none. Persisted via SessionMeta. */
  enabledPlugins?: string[]
  /** Last pushed session-statistics snapshot, served to a fresh subscriber so
   *  a reconnect paints immediately instead of waiting for the next settle. */
  lastSessionStats?: SessionStats
  /** Monotonic refresh sequence: a slower recompute that resolves after a
   *  newer one is dropped instead of overwriting the newer snapshot. */
  sessionStatsRefreshSeq?: number
  /** Last context-usage snapshot pushed to subscribers. Cached so a freshly
   *  subscribed tab (reconnect / new panel / refresh+resume) gets the current
   *  value immediately via subscribeContextUsage's snapshot, instead of
   *  waiting for the next `result`. Cleared on /clear. Not persisted —
   *  re-derived from the next result after resume. */
  lastContextUsage?: import('./session-pump.js').LiteContextUsage
  /** Authoritative auto-compact numbers last reported by the CLI itself (from
   *  a getContextUsage control response). Preferred over the locally-derived
   *  replica when rendering the ContextBar threshold, and invalidated whenever
   *  the pinned window or the model changes. Undefined until some code path
   *  happens to call getContextUsage — see SdkAutoCompactFacts for why this is
   *  opportunistic rather than fetched per turn. Not persisted. */
  lastSdkAutoCompact?: import('./session-pump.js').SdkAutoCompactFacts
  /** True while the turn-end context-usage reconciliation probe (see
   *  PumpDeps.reconcileContextUsage) is in flight — the control request has no
   *  SDK-side timeout. Deliberately a SEPARATE flag from the seed's: the seed
   *  skips mid-turn while the reconcile probe fires exactly at turn end
   *  (including with queued turns still pending), so the two can coexist. */
  contextUsageProbeInFlight?: boolean
  /** True while the zero-turn context-usage SEED probe (see
   *  SessionManager.seedContextUsage) is in flight. Deliberately a
   *  THIRD flag, separate from the reconcile's: on an aggregate-reporting
   *  wire a seed still in flight when turn 1's result lands must not suppress
   *  that result's reconcile correction (the flag-busy early return never
   *  re-arms), so the two probes have to be able to coexist. */
  contextUsageSeedInFlight?: boolean
  /** Wall-clock stamp of the last zero-turn seed ATTEMPT (set whenever the
   *  seed probe actually starts). Backstop for the subscribe trigger: a
   *  backend whose answer is always refused would otherwise pay one control
   *  round-trip per reconnect / panel remount forever — the in-flight flag
   *  only dedups CONCURRENT attempts. Not persisted. */
  lastContextUsageSeedAt?: number
  /** True once a REAL turn `result` has confirmed this session's backend reports
   *  AGGREGATE usage (top-level usage is the turn's billing sum atop an
   *  empty/null `iterations` — see resultUsageUnverifiable) AND the handle can
   *  probe getContextUsage. Warm-up/zero-usage/error results are excluded (they
   *  also carry iterations=[] but do not establish the wire). On that wire the
   *  live `assistant` frame carries the message_start usage, which under-reports
   *  the prompt (a non-zero input_tokens with no cache buckets), so the pump's
   *  mid-turn assistant derivation is disabled and the turn-end reconcile probe
   *  — the CLI's own accounting — is the sole authority. Without this gate the
   *  bar oscillates: the partial assistant reading drags it down mid-turn, the
   *  probe corrects it at turn end (live-reproduced on the Mify proxy: 142k
   *  painted as 57k). Latched for the session's life (the wire shape is a
   *  backend property, not a per-turn fluctuation); not persisted — re-detected
   *  from the first real result after resume. Known gap: the FIRST turn after a
   *  spawn/resume still derives from the partial assistant frame before its
   *  result latches the wire, so the bar can dip once until that turn's probe
   *  lands; every later turn is stable. */
  aggregateUsageWire?: boolean
  /** Last predicted next-user-prompt from the SDK. Cached so a freshly
   *  subscribed tab gets the current suggestion immediately. Cleared on
   *  /clear. Not persisted. `lastPromptSuggestions` holds the whole batch
   *  (first entry === this string); the single field stays for the clear
   *  path and older readers. */
  lastPromptSuggestion?: string | null
  lastPromptSuggestions?: string[] | null
  /** Last authoritative CLI session state from `system/session_state_changed`
   *  frames ('idle' | 'running' | 'requires_action'). The pump forwards the
   *  raw frame to live subscribers only on CHANGE. Ephemeral, not persisted. */
  lastSessionState?: 'idle' | 'running' | 'requires_action'
  /** Cold-start instrumentation: wall-clock ms when the pump began waiting on
   *  the CLI's first message (boot start), when the `system/init` handshake
   *  completed, and when the first turn's `result` landed. Logged once each by
   *  the pump to quantify cold-start latency (create/resume/fork first turn)
   *  before deciding whether an SDK `startup()`/WarmQuery pre-warm pool is
   *  worth building. Not persisted. */
  bootStartedAt?: number
  initAtMs?: number
  firstTurnAtMs?: number
  /** Background-task live state (map + revision + hydration). The map folds
   *  task_started / task_updated / task_progress / task_notification frames,
   *  keyed by taskId. The SDK exposes no task-list query API, so this map IS
   *  the list. Seeded both by SDK frames (applyTaskEvent in session-pump) and
   *  by the subagent watcher (watcher-tracked agents on CLI versions that emit
   *  no task_* frames would otherwise never appear). Cleared on /clear. Live
   *  updates stay in this map; TaskResultStore hydrates durable records on
   *  spawn and serves dormant result pages without resuming the provider. */
  taskState: SessionTaskState
  /** Dispatch-side runtime state (prompt uuids, steered-in-flight, ledger,
   *  deferred snapshot anchors, withdrawn uuids). */
  dispatch: SessionDispatchState
  /** Recent hook lifecycle events, kept outside chat history so the UI can
   *  inspect hook activity without rendering it as conversation content. */
  hookRuns: HookRunRecord[]
  /** Stored canUseTool callback for auto-resume. Reused when the Query
   *  exits cleanly and needs to be re-spawned without recreating the
   *  permission handling logic. */
  canUseTool?: CanUseTool
  /** Stored onElicitation callback (MCP elicitation / OAuth auth prompts).
   *  Mirrors canUseTool: rebuilt by ElicitationBroker.buildOnElicitation at
   *  spawn, persisted on the Session (runtime-only), and re-applied by
   *  buildResumeOpts / respawnInPlace so idle-exit auto-resume and crash
   *  recovery keep elicitation handling alive. Without it the SDK
   *  auto-declines every elicitation on the resumed Query. */
  onElicitation?: OnElicitation
  /** Stored onUserDialog callback (blocking CLI dialogs, e.g. refusal
   *  fallback). Mirrors onElicitation: rebuilt by DialogBroker.buildOnUserDialog
   *  at spawn, persisted on the Session (runtime-only), and re-applied by
   *  buildResumeOpts / respawnInPlace so idle-exit auto-resume and crash
   *  recovery keep dialog handling alive. Without it the SDK never sees
   *  supportedDialogKinds on the resumed Query and the flow degrades to its
   *  no-dialog behavior. */
  onUserDialog?: OnUserDialog
  /** Abort handle for the current in-flight `!`/`!!` exec, if any. `!` is
   *  serial (the client's sendingRef blocks concurrent commands), so at most
   *  one exec runs per session at a time — no exec-id tracking needed.
   *  execInSession sets this before awaiting execCommand and clears it in a
   *  finally; the /exec/abort route fires it to SIGKILL the child. Not
   *  persisted (runtime-only); unload() aborts any in-flight exec to avoid
   *  leaking the child process. */
  execAbort?: AbortController
  /** AI-generated session recap state. Lives on the live session (not
   *  in `history`) so it isn't subject to the 500-msg ring-buffer cap
   *  and so the WS frame can carry it as a type payload rather than
   *  as a synthetic SDK message. Reset to undefined on `invalidate`
   *  (any user-initiated change to the conversation). Not persisted —
   *  unloading the session drops it; resume regenerates on demand. */
  recap?: import('../shared/session-info.js').SessionRecap
  /** Per-session skill policy override. RAM-only by design:
   *   - Initial spawn applies the GLOBAL config via Options.skills.
   *   - When this becomes anything other than `{kind:'inherit'}`, we
   *     forward applyFlagSettings({skillOverrides:<map>}) to switch the
   *     active skill set mid-Query.
   *   - When the session unloads / resumes, this resets to undefined
   *     and the global policy is re-applied. Pin-and-forget is not the
   *     intended UX — overrides are scoped to "the current run". */
  skillOverride?: SessionSkillOverride
  /** Per-session tool-surface profile (tools / allowedTools / disallowedTools
   *  / toolAliases / toolConfig). RAM-only like skillOverride — retitles a
   *  session's built-in tool surface at spawn (these are spawn-time Options,
   *  not runtime Settings). Applied on create / clear / fork; dropped on
   *  resume-from-disk so the (possibly out-of-date) profile never pins a
   *  session forever. */
  toolProfile?: SessionToolProfile
  /** The profile OBJECT this session's subprocess was actually spawned with —
   *  the very object handed to `createSession`, which the provider keeps for the
   *  life of the handle (`NativeSession.profile` is a readonly snapshot).
   *
   *  RAM-only, and NOT the same as `profileId` (the user's pin, undefined for a
   *  session that follows the active profile): an unpinned session spawned while
   *  profile A was active keeps running on A's endpoint and key even after the
   *  user activates B — nothing re-resolves a running session's model or
   *  credentials. Both readers mirror the PROCESS, not the pin:
   *  `auxTargetFor` takes its endpoint + token from `spawnProfile.id`, and
   *  capability projection resolves declarations against the object itself, so
   *  the client chip cannot advertise a capability the running wire gate strips
   *  (a config edit or a deferred pin replaces the config's profile OBJECTS).
   *  Re-stamped on respawn. Required: a session always has a spawn profile. */
  spawnProfile: ProviderProfile
  /** Per-session override for the pinned "current question" header.
   *  Undefined = inherit the global config default; a boolean pins it.
   *  Persisted via SessionMeta and mirrored into SessionInfo. Pure UI
   *  pref — no SDK applyFlagSettings call. */
  showPinnedUserMessage?: boolean
  /** Per-session override for idle auto-recap. Undefined = inherit the
   *  global config default; a boolean pins it. Persisted via SessionMeta
   *  and mirrored into SessionInfo. Pure UI pref — no SDK call. */
  autoRecap?: boolean
  /** Per-session transcript detail override. Undefined = inherit the global
   *  config default. Persisted via SessionMeta and mirrored into SessionInfo. */
  transcriptDetail?: TranscriptDetailMode
  /** User intent: per-session CLI debug logging. undefined = inherit the
   *  global config default. Persisted so resume/fork/restart keep the intent. */
  cliDebug?: boolean
  /** Per-session override for the first-party `git-tools` git MCP server.
   *  Undefined = inherit the global config default; a boolean pins it.
   *  Persisted via SessionMeta and mirrored into SessionInfo. Read at
   *  spawn / live setMcpServers; not itself an SDK call. */
  appToolsGit?: boolean
  /** Per-session overrides for first-party tool servers (keyed by server
   *  name, e.g. `git-tools`). `true`/`false` pin that server; `null` clears
   *  the override to inherit the global default. `appToolsGit` is the legacy
   *  single-entry form of `firstPartyTools['git-tools']`. */
  firstPartyTools?: Record<string, boolean | null>
  /** True when the user explicitly slept this session via the "Sleep"
   *  action. Distinguishes deliberate dormancy from passive restart/crash
   *  dormancy so the client can skip auto-resume paths for slept sessions.
   *  Set by sleep(), cleared by spawn() (resume / fresh). Persisted via
   *  SessionMeta and mirrored into SessionInfo. */
  slept?: boolean
  /** True when the user pinned this session to the top of its sidebar
   *  section. Persisted via SessionMeta and mirrored into SessionInfo. */
  pinned?: boolean
  /** Agent Team binding (mirrors SessionMeta): lead root has `teamRootId ===
   *  id` + `teamName: 'lead'` + `teamMode`; a teammate has `teamRootId` =
   *  lead id, a unique `teamName`, and `teamParentId` = lead id. */
  teamRootId?: string
  teamName?: string
  teamParentId?: string
  teamMode?: boolean
  /** The turn currently being recorded for the changed-files card: its
   *  start tree, the promise the first tool waits on, and the before-copies
   *  taken around file-tool calls. Replaced at each turn start and cleared
   *  once its summary is recorded. Runtime-only. */
  turnSnapshot?: SessionTurnSnapshot
}

/** Per-turn snapshot state backing one changed-files card. */
export interface SessionTurnSnapshot {
  /** The user message that anchors the turn. */
  messageId: string
  /** The turn-start tree once captured; null when capture failed / no repo. */
  startTree: string | null
  /** Resolves after the turn-start capture attempt (never rejects). */
  anchorReady: Promise<void>
  /** Before-copies keyed by canonical absolute path (first mutation only). */
  captures: Map<string, FileCopy>
}

/** End every subscriber in a collection and clear it. Works on both
 *  `Set<Pushable<T>>` and `Map<K, V>` where values have an `end()` method. */
function endAndClear<T extends { end(): void }>(
  collection: { values(): Iterable<T>; clear(): void },
): void {
  for (const sub of collection.values()) {
    try { sub.end() } catch { /* subscriber dead — skip */ }
  }
  collection.clear()
}

/** End every live subscriber (messages, permissions, context-usage, — and
 *  clear the collections so no dangling references prevent GC.
 *  Shared across cleanupPump and unload. */
export function endAllSubscribers(s: Session): void {
  for (const collection of Object.values(s.channels)) {
    endAndClear(collection as { values(): Iterable<{ end(): void }>; clear(): void })
  }
}

export interface SessionManagerOptions {
  providers?: ProviderRegistry
  defaultProvider?: string
  historyCap?: number
  /** FIFO budget for the subagent ring — see ServerConfig.subagentHistoryCap.
   *  Boot-time only (lives in the cached PumpDeps and existing rings), so it
   *  is not in WRITABLE_CONFIG_KEYS. */
  subagentHistoryCap?: number
  /** Forward subagent text/thinking frames — see ServerConfig.forwardSubagentText.
   *  Spawn-time SDK Options key, so it only takes effect for sessions created
   *  after boot; not runtime-writable. */
  forwardSubagentText?: boolean
  /** State directory. Used as the parent for the per-session
   *  prompt-uuid sidecar store (<stateDir>/prompt-uuids/<id>.json).
   *  Required in production (cli passes it); omitted in tests that
   *  don't exercise resume-seed bridging. */
  stateDir?: string
  /** When set, session metadata is persisted here so dormant sessions
   *  survive restarts. See server/persistence.ts. */
  store?: SessionStore
  /** When set, global MCP server configs are available for merging
   *  into new sessions. See server/mcp-config.ts. */
  mcpConfigStore?: McpConfigStore
  /** Plugin-managed connector MCP servers: consulted by the native provider's
   *  OAuth resolver after the user store. Hosts/tests may omit it. */
  managedMcpRegistry?: ManagedMcpRegistry
  /** Session-contribution registry the manager fans live sessions out to and
   *  reads selection tokens from. Defaults to a private empty registry in
   *  tests; production passes the process-wide instance. */
  contributionRegistry?: ContributionRegistry
  /** When set, every new SDK Query is spawned with enabled custom agent
   *  definitions injected into Options.agents. See agent-definition-store. */
  agentStore?: AgentStoreReadSurface
  /** Maximum time (ms) a session can stay "working" before the GC
   *  auto-interrupts it. 0 = disabled. */
  workingStuckMs?: number
  /** When true, sessions automatically re-spawn their Query after a
   *  clean exit (idle timeout). Default true in production, false in tests. */
  autoResume?: boolean
  /** How long delete() waits for the session's op lock before running
   *  anyway. Default DELETE_LOCK_MAX_WAIT_MS; tests shorten it. */
  deleteLockMaxWaitMs?: number
  /** How long a permanent delete waits for the in-flight transcript title
   *  write / the CLI process exit to settle before aborting. Default
   *  PERMANENT_DELETE_WAIT_MS; tests shorten it. */
  permanentDeleteWaitMs?: number
}

/** Global session-list update event. Broadcast whenever a session's
 *  info changes (working toggled, turn completed, error set, etc.) so
 *  the frontend sidebar can replace 5-second polling with a push feed. */
export type GlobalSessionEvent =
  | { kind: 'update'; session: SessionInfo }
  | { kind: 'created'; session: SessionInfo; joinGroupOf?: string; evictingSource?: boolean; replacesSource?: boolean }
  | { kind: 'removed'; id: string }
  /** A tool-permission request arrived for a session. Mirrored onto the
   *  global channel so that App-level code can fire a desktop notification
   *  even when the
   *  session's Chat panel isn't mounted. `sessionId` lets the frontend
   *  route-to-session on click. */
  | { kind: 'permission_request'; sessionId: string; request: PermissionRequestSnapshot }
  /** A CLI notification frame (SDK `system/notification`) arrived. Mirrored
   *  onto the global channel so App-level code can fire a browser/OS
   *  notification even when the session's Chat panel isn't mounted —
   *  same rationale as `permission_request`. */
  | { kind: 'cli_notification'; sessionId: string; notification: CliNotification }

export interface GlobalSubscriber {
  id: string
  push: (ev: GlobalSessionEvent) => void
  end: () => void
}

/** Answer to a live task-output subscription. `unavailable` carries the
 *  machine cause so the frame bridge can echo it and the pane can explain the
 *  refusal + pick a fallback, instead of every miss reading "unavailable for
 *  this session". */
export type TaskOutputStreamResult =
  | { kind: 'subscribed'; iterable: AsyncIterable<TaskOutputDelta>; unsubscribe: () => void }
  | { kind: 'unavailable'; reason: TaskOutputStreamUnavailableReason }

/** Subscription surface used by ws.ts / the frame bridge.
 *  Narrower than the full SessionManager — depends only on the fan-out
 *  methods plus the two operations needed to *begin streaming* a session:
 *  `get` (does the session exist, and is it live?) and `resume` (bring a
 *  known-but-dormant session back so a WS subscribe that raced the
 *  session's `/resume` can actually be served), the broadcast triggers,
 *  and the terminal channel's control ops. No other mutation or lifecycle
 *  operations. */
export interface SessionBroadcaster {
  subscribeGlobal(): {
    iterable: AsyncIterable<GlobalSessionEvent>
    snapshot: SessionInfo[]
    unsubscribe: () => void
  }
  /** Per-connection subscription for dev-only `client-debug-request` frames
   *  (see shared/client-debug.ts). Deliberately separate from the global
   *  session-list channel so the subscriber count is the live TAB count —
   *  internal consumers (ScheduledSendManager) hold global subscriptions
   *  forever, which would break the broker's no-tab fail-fast. */
  subscribeClientDebug(): {
    iterable: AsyncIterable<import('./ws-protocol.js').WsClientDebugRequest>
    unsubscribe: () => void
  }
  /** Return the session's current info. Throws HttpError(404) for a
   *  session that is neither live nor in the persisted store — i.e.
   *  deleted or never tracked. Returns `running: false` for a
   *  known-but-dormant (persisted, not loaded) session. */
  get(id: string): SessionInfo
  /** Ensure a known session is loaded and return its info. Idempotent
   *  and coalesced by the manager: concurrent resume() calls for the
   *  same id share one spawn promise, and a live session resolves
   *  immediately (no-op). Used by the WS subscribe path to serve a
   *  subscribe that landed before the session's `/resume` completed.
   *  Throws 404 (unknown) / 410 (ended and unresumable). */
  resume(id: string, opts?: { permissionMode?: PermissionMode }): Promise<SessionInfo>
  /** Snapshot of the live session's message history (main + sidechain,
   *  ordered), or null when the session is dormant. Read-only — the
   *  duplicate-subscribe path uses it to distinguish an already-live
   *  channel from one the manager no longer serves, without wiring new
   *  subscribers. */
  getHistory(id: string): SDKMessage[] | null
  /** Current seq-space cursor for a session, or null when no store exists
   *  (never ingested, never read). Cheap snapshot; backs the WS `attached`
   *  handshake frame (transcript seq refactor, Task 5). Optional so test
   *  broadcaster fixtures without a seq store stay valid — the frame bridge
   *  treats absence as "no attached frame". */
  transcriptHead?(sessionId: string): { generation: number; headSeq: number } | null
  /** Client-facing seq-space epochs (spec §8.3) for the attached handshake:
   *  durable tombstoneEpoch + history-derived rebaseEpoch/clearEpoch +
   *  lastFullResetGeneration. Optional for fixtures without a seq store. */
  transcriptEpochs?(sessionId: string): { tombstoneEpoch: number; rebaseEpoch: number; clearEpoch: number; lastFullResetGeneration?: number }
  /** Transcript seq of one live message object (the manager's WeakMap
   *  accessor), or undefined when the message is not part of the durable
   *  transcript. Backs the seq field on live `message` frames. Optional for
   *  the same fixture reason as transcriptHead. */
  transcriptSeqOf?(sessionId: string, message: object): number | undefined
  subscribe(sessionId: string, opts?: { orderedRebase?: boolean }): {
    iterable: AsyncIterable<SessionLiveFrame>
    unsubscribe: () => void
  }
  /** Seq + assignment-time generation of one live message object (spec §8.3).
   *  The generation is captured when the seq is ALLOCATED, not at
   *  serialization time: after an ordered rebuild, an old message object
   *  still in a subscriber queue must serialize with its OLD generation so
   *  the client drops it instead of misreading its seq in the new space.
   *  Optional for fixtures without a seq store. */
  transcriptFrameMetaOf?(sessionId: string, message: object): { seq: number; generation: number } | undefined
  /** Whether the session's committed generation history contains an
   *  ordered-rebuild (spec §8.3): subscribes that do not declare
   *  orderedRebaseV1 must be refused. Optional so test broadcaster fixtures
   *  without a seq store stay valid — absence means "no requirement". */
  transcriptRequiresOrderedRebase?(sessionId: string): boolean
  /** Resolves when any in-flight transcript reconcile for the session has
   *  settled (no-op when none). The subscribe path awaits this BEFORE the
   *  capability requirement check so a subscribe racing an in-place rebuild's
   *  durable append is held until the rebuild commits — closing the window
   *  where an incapable tab could attach after the gate check but before
   *  publication (spec §8.1 step 3). Optional for fixtures. */
  whenTranscriptReconciled?(sessionId: string): Promise<void>
  subscribePermissions(sessionId: string): {
    iterable: AsyncIterable<PermissionEvent>
    snapshot: PermissionRequestSnapshot[]
    unsubscribe: () => void
  }
  subscribeElicitation(sessionId: string): {
    iterable: AsyncIterable<ElicitationEvent>
    snapshot: ElicitationRequestUi[]
    unsubscribe: () => void
  }
  subscribeDialog(sessionId: string): {
    iterable: AsyncIterable<DialogEvent>
    snapshot: UserDialogRequestUi[]
    unsubscribe: () => void
  }
  /** Snapshot-only reads of the pending-request state (no subscription, no
   *  driver). Used by the already-live re-serve path, which must put the
   *  pending permissions / elicitations / dialogs on the re-served TAIL frame
   *  without wiring a second channel. */
  listPending(sessionId: string): PermissionRequestSnapshot[]
  listPendingElicitation(sessionId: string): ElicitationRequestUi[]
  listPendingDialogs(sessionId: string): UserDialogRequestUi[]
  /** Ask for a zero-turn context-usage seed on a session whose cached
   *  snapshot is still empty (fresh spawn, or a server restart that wiped
   *  the in-memory snapshot). Fired by the WS subscribe path the moment the
   *  bar becomes visible but has no data to serve. Optional so test
   *  fixtures can omit it; all guards (unknown id, cache-empty, in-flight,
   *  staleness) live manager-side. */
  ensureContextUsageSeed?(sessionId: string): void
  subscribeContextUsage(sessionId: string): { iterable: AsyncIterable<unknown>; snapshot?: import('./session-pump.js').LiteContextUsage | undefined; unsubscribe: () => void } | null
  /** Per-session subscription for whole-log session statistics. A fresh
   *  subscriber is seeded with the last pushed snapshot when one exists.
   *  Returns null when the session is not live (callers use the REST read). */
  subscribeSessionStats(sessionId: string): { iterable: AsyncIterable<SessionStats>; snapshot?: SessionStats | undefined; unsubscribe: () => void } | null
  subscribePromptSuggestion(sessionId: string): { iterable: AsyncIterable<unknown>; snapshot?: string | null; snapshotSuggestions?: string[] | null; unsubscribe: () => void } | null
  subscribeTasks(sessionId: string): { iterable: AsyncIterable<unknown>; snapshot: import('../shared/tasks.js').TaskRecordUi[]; revision?: number; currentRevision?: () => number; unsubscribe: () => void } | null
  subscribeGitStatus(sessionId: string): { iterable: AsyncIterable<import('./ws-protocol.js').WsGitSnapshot>; unsubscribe: () => void } | null
  /** Per-session subscription for `tasklist-snapshot` frames (full derived
   *  TaskCreate/TaskUpdate fold). A fresh subscriber is seeded with the
   *  last pushed frame. Returns null when the session is unknown.
   *  Mirrors subscribeGitStatus. */
  subscribeTaskList(sessionId: string): { iterable: AsyncIterable<import('./ws-protocol.js').WsTasklistSnapshot>; unsubscribe: () => void } | null
  /** Derive + push the tasklist snapshot (pump trigger + future call sites). */
  broadcastTaskListChanged(sessionId: string): void
  /** Per-session subscription for `message-consumed` / `messages-withdrawn`
   *  / `messages-evicted` signal frames (typed union — the channel carries
   *  full frames, not bare payloads). Returns null when the session is
   *  unknown (callers short-circuit). Mirrors subscribeGitStatus. */
  subscribeMessageStatus(sessionId: string): {
    iterable: AsyncIterable<WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges>
    unsubscribe: () => void
  } | null
  subscribeCommandChanges(sessionId: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null
  subscribeHookRuns(sessionId: string): {
    iterable: AsyncIterable<HookRuntimeEvent>
    snapshot: HookRunRecord[]
    unsubscribe: () => void
  } | null
  /** Per-session recap subscription. Returns the current recap snapshot
   *  alongside the live iterable so a freshly-subscribed tab sees the
   *  current state without waiting for the next transition. Null when
   *  the session is unknown (callers short-circuit). */
  subscribeSessionRecap(sessionId: string): {
    iterable: AsyncIterable<unknown>
    snapshot: import('../shared/session-info.js').SessionRecap | undefined
    unsubscribe: () => void
  } | null
  /** Compute/adopt the group's git snapshot and push a `git-snapshot`
   *  frame to every session sharing the trigger's group key (repoRoot,
   *  falling back to cwd). Mutator-shaped but fire-and-forget: the async
   *  compute detaches, failures warn without throwing. `opts.snapshot`
   *  supplies fields the caller already computed (write routes) so the
   *  broadcast only fills the gaps. */
  broadcastGitStatusChanged(sessionId: string, opts?: { snapshot?: Partial<import('./session-broadcaster.js').GitSnapshotPayload> }): void
  /** The group key (repoRoot ?? cwd ?? id) for one session, or null when
   *  unknown. Consumed by git-broadcast's per-group debounce. */
  gitGroupKeyOf(sessionId: string): string | null
  /** Another live session sharing this session's group key, or null when
   *  alone. Consumed by cancelGitBroadcast so an unload doesn't kill a
   *  pending broadcast peers still need. */
  gitGroupLivePeer(sessionId: string): string | null
  /** Per-session subscription for `session-cleared` signal frames.
   *  Returns null when the session is unknown (callers short-circuit).
   *  Mirrors subscribeGitStatus. */
  subscribeSessionCleared(sessionId: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null
  /** Push a `session-cleared` signal to every subscriber of the session.
   *  Signal-only (bare sessionId). Called by the pump when a `/clear`-
   *  triggered context reset is confirmed. No-op when the session is
   *  unknown or has no subscribers. */
  broadcastSessionCleared(sessionId: string): void
  /** Terminal channel (embedded terminal). Manager-owned and dormant-capable:
   *  every op works on live OR persisted sessions and never wakes the SDK
   *  subprocess. Control ops throw HttpError (400 unsupported / bad input,
   *  409 stale generation, 404 unknown session); the frame bridge surfaces
   *  those as prose error frames while the channel stays live.
   *  subscribeTerminal returns null for unknown sessions and seeds the
   *  current snapshot alongside the live iterable, whose items are complete
   *  wire frames (output / state, kind + sessionId stamped by the manager). */
  terminalCreate(sessionId: string, cols: number, rows: number): TerminalSnapshot
  terminalInput(sessionId: string, terminalId: string, data: string): void
  terminalResize(sessionId: string, terminalId: string, cols: number, rows: number): void
  terminalClose(sessionId: string): void
  terminalSnapshot(sessionId: string): TerminalSnapshot
  subscribeTerminal(sessionId: string): {
    iterable: AsyncIterable<WsTerminalSnapshot | WsTerminalOutput | WsTerminalState>
    snapshot: TerminalSnapshot | null
    unsubscribe: () => void
  } | null
  /** Live stdout/stderr tail of one background shell / monitor run (native
   *  only). `session-dormant` for a known-but-dormant session (a viewer must
   *  never resume an SDK subprocess), `unsupported` for a provider without a
   *  byte lane, and `task-not-live` when the provider's in-memory run record
   *  is gone (a restart, or a run that never had one). Unknown session ids
   *  throw 404. Synchronous by design: the frame bridge subscribes inside the
   *  WS frame's own turn. */
  subscribeTaskOutput(sessionId: string, taskId: string): TaskOutputStreamResult
  /** Team snapshot channel (`team-subscribe` / `team-snapshot`). `rootId`
   *  resolves to the team root (a member id is accepted and normalized by
   *  the manager). */
  subscribeTeam(rootId: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }>
}

// Re-export HttpError from its canonical location so existing importers
// (session-manager.ts re-exports, etc.) continue to work during migration.
export { HttpError } from './errors.js'
