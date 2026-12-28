// Multi-session pool for provider-backed agent sessions.
//
// Each session holds:
//   - A provider session handle for queued user turns and streamed messages.
//   - Subscribers (Set<Subscriber>) so a slow client cannot block the pump.
//   - A small ring buffer of recent messages so freshly-connected subscribers
//     can see the state of the world without missing live events.
//
// Optional control methods are delegated through the provider handle and
// guarded by provider capabilities.
//
// Sessions are only removed when explicitly deleted by the user or when the
// stuck-session detector fires. A periodic tick checks for stuck sessions
// (mid-turn silence exceeding workingStuckMs).

import type { Options, SDKMessage, SDKUserMessage } from '../shared/sdk-shapes/index.js'
import type { AuxLlmTarget } from './anthropic-api.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import { sanitizeGeneratedTitle } from '../shared/auto-title.js'
import { isImageRefBlock, type ImageAttachmentRef, type ImageRefBlock } from '../shared/image-attachment.js'
import { resolveAttachmentContent, resolveImageBlocks } from './attachment-resolver.js'
import type { AgentUserMessage, AnyAgentUserMessage, ProviderContentBlock, ProviderInputContentBlock, SkillMentionBatch } from './agent-message.js'
import { UploadStore } from './upload-store.js'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { SessionStore } from './persistence.js'
import {
  checkpointSessionMeta,
  patchSessionMeta,
  touchSessionMeta,
  type SessionMeta,
  type SessionMetaPatch,
} from './session-meta.js'
import { isTransientTerminatedReason, projectSessionInfo, type SessionInfoProjectionContext, type SessionLiveOverlay } from './session-info-projection.js'
import {
  type PluginSessionSettingsMap,
} from '../shared/app-plugins/session-settings.js'
import type { PluginSessionSettingsContribution } from '../shared/app-plugins/contributions.js'
import type { StoreIndexSync } from './json-file-store.js'
import { PromptUuidStore, type PromptUuidEntry } from './prompt-uuid-store.js'
import { ClientOperationStore } from './client-operation-store.js'
import { SteeredStore } from './steered-store.js'
import { TurnAnchorStore } from './turn-anchor-store.js'
import { SessionOpLock } from './session-op-lock.js'
import { ResultFrameStore } from './result-frame-store.js'
import { SnapshotStore } from './snapshot/snapshot-store.js'
import { SnapshotService, type RewindPreview } from './snapshot/snapshot-service.js'
import { McpConfigStore } from './mcp-config.js'
import type { ManagedMcpRegistry } from './mcp/managed-registry.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import { RecapManager } from './recap.js'
import type { UsageAuxCaller, UsageAuxReading } from '../shared/usage.js'
import type { SessionActivity, SessionPhase, SessionRecap } from './session-types.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { SessionOutlineSnapshot } from '../shared/session-outline.js'
import type { WsMessageConsumed, WsMessageSteered, WsMessageQueued, WsMessagesWithdrawn, WsMessagesEvicted, RebuildBlocker } from './ws-protocol.js'
import type { TurnChangesPayload, TurnDiffOptions, TurnDiffPayload, WsTurnChanges } from '../shared/turn-changes.js'
import { removeWorktreeForSession, sweepOrphanWorktrees } from './session-worktree.js'
import { cancelGitBroadcast } from './git-broadcast.js'
import { metrics } from './metrics.js'
import { ringImagePayload } from './ring-metrics.js'
import { SessionCatalogService, mergedSessionHistory } from './session-catalog.js'
import { SessionCutService } from './session-cut.js'
import { SessionExecController } from './session-exec.js'
import { SessionForkDiscardService, type ForkOpts } from './session-fork-discard.js'
import { SessionLifecycleCoordinator, effectiveSkillPolicyFor } from './session-lifecycle.js'
export { resolveConfiguredModel } from './session-lifecycle.js'
import { SessionTerminalService, type TerminalChannelFrame } from './session-terminal.js'
import { SessionTaskWorkService } from './session-task-work.js'
import { SessionSpawnOptions } from './session-spawn-options.js'
import { SessionControlService } from './session-control.js'
import { SessionDeletionRegistry } from './session-deletion-registry.js'
import { SessionDeletionCoordinator } from './session-deletion-coordinator.js'
import type { TerminalSnapshot } from '../shared/terminal.js'
import { config as defaultConfig, effectiveDefaultProvider, effectiveProfileFor } from './config.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import { createAsyncSubscription } from './async-subscription.js'
import {
  pump as pumpSession,
  type PumpDeps,
} from './session-pump.js'
import type { StopHookTaskSummary } from './session-task-events.js'
import {
  type Subscriber,
  type SessionLiveFrame,
  type PermissionEvent,
  type PermissionRequestSnapshot,
  type QuestionAnswer,
  type SessionInfo,
  type Session,
  type SessionManagerOptions,
  type GlobalSessionEvent,
  type GlobalSubscriber,
  type ResumableSession,
  type ElicitationDecision,
  type ElicitationEvent,
  type ElicitationRequestUi,
  type UserDialogDecision,
  type DialogEvent,
  type UserDialogRequestUi,
  type SessionCliDiagnostics,
  type FirstPartyToolServerStatus,
  type DebugSessionSummary,
  type DebugSessionDetail,
  type TaskOutputStreamResult,
} from './session-types.js'
import { ContributionRegistry } from './session-contributions/registry.js'
import type { ClientDebugAnswer, ClientDebugOp } from '../shared/client-debug.js'
import type { WsClientDebugRequest } from '../shared/ws-protocol.js'
import { HttpError, controlHttpError, type ControlWrapOpts } from './errors.js'
import { resolveHostText } from '../shared/app-plugins/localized-text.js'
import { permissionRequestLabel } from '../shared/permission-request.js'
import type { ReasoningEffortId } from '../shared/model-capability.js'
import { profileProtocol, type ProviderProfile } from '../shared/profile.js'
import type { ModelInfo } from '../shared/model-info.js'
import type { ThinkingSetting } from '../shared/session-info.js'
import type { TaskResultPage, TaskResultUnavailable } from '../shared/tasks.js'
import { sessionInterruptsQuit } from './session-quit.js'
import { type RewindFilesResult } from '../shared/rewind.js'
import { coerceStructuredOutput, type StructuredRunRequest, type StructuredRunResult } from '../shared/structured.js'
import { coerceReadFileOutput, type FileReadResult } from '../shared/read-file.js'
import { APP_TOOLS_SERVER_NAME } from './sdk-tools/app-tools.js'
import { AUTOMATION_TOOLS_SERVER_NAME } from './sdk-tools/automation-tools.js'
import { PLUGIN_DEV_TOOLS_SERVER_NAME } from './sdk-tools/plugin-dev-tools.js'

/** Builtin slash commands that lazily enable a first-party MCP tool server
 *  for the invoking session. The server stays uninjected in every other
 *  session, so its tool schemas cost no context until the command is sent. */
const SLASH_COMMAND_TOOL_SERVERS: Readonly<Record<string, readonly string[]>> = {
  automation: [AUTOMATION_TOOLS_SERVER_NAME],
  'create-plugin': [PLUGIN_DEV_TOOLS_SERVER_NAME],
}
import { PermissionBroker } from './permission-broker.js'
import { SessionUsageCompactionCoordinator } from './session-usage-compaction.js'
import {
  isSteerableUserText,
  projectFileBlocksForSdk,
  projectImageBlocksForSdk,
  SessionTurnController,
  userTextOf,
  type ResolvedFile,
  type SendLifecycleState,
  type SentUserMessage,
} from './session-turn.js'
export { isSteerableUserText, projectFileBlocksForSdk, projectImageBlocksForSdk, userTextOf }
export type { ResolvedFile, SendLifecycleState, SentUserMessage }
import {
  backfillSubagentCompletions,
  mergeResultFrames,
  projectSeedImageRefs,
  SessionTranscriptCoordinator,
  sidecarImageContentByUuid,
} from './session-transcript.js'
import {
  normalizeApprovalRequest,
  type PluginApprovalResult,
} from '../shared/app-plugins/plugin-approval.js'
import { ClientDebugBroker } from './client-debug-broker.js'
import { ElicitationBroker } from './elicitation-broker.js'
import { DialogBroker } from './user-dialog-broker.js'
import { SessionHealthMonitor } from './session-health.js'
import { SessionMcpManager } from './session-manager-mcp.js'
import { SessionEventBroadcaster } from './session-broadcaster.js'
import { SessionTeamHostAdapter } from './session-team-host.js'
import {
  type TeamAgent,
  type TeamMemberConfigPatch,
  type TeamMemberSpawnInput,
  type TeamMemberUpdateInput,
  type TeamMessage,
  type TeamPermissionDecisionInput,
  type TeamPermissionRequest,
  type TeamShutdownRequest,
  type TeamSnapshot,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStatus,
  type TeamTaskUpdateInput,
  type TeamWorktreeDiscardResult,
  type TeamWorktreeMergeResult,
  type TeamWorktreeStatus,
} from '../shared/team.js'
import type { UserTurnOrigin } from '../shared/automation.js'
import { SessionSkillManager } from './session-manager-skills.js'
import { pushBounded } from './history-utils.js'
import type { SeqMessage, TranscriptWindow } from './transcript-store.js'
import type { PendingInputOp, PendingInputView } from './transcript-sidecar.js'
import type { PendingOperation } from './transcript-reconcile.js'
import { SessionSubscriptionHub } from './session-subscription-hub.js'
import type { DispatchOp } from './transcript-writer.js'
import { ForkSeedStore } from './fork-seed-store.js'
import { readStderrTail, cliLogInfo } from './cli-diagnostics.js'
import { createLogger } from './log.js'
import type { HistoryPage } from './history-reader.js'
import { createDefaultProviders } from './providers/default-providers.js'
import type { AgentProvider, ProviderCapabilities, ProviderCompactSeed, ProviderSessionHandle } from './providers/types.js'
import { MemoryLoopHost, type SessionMemoryLoop } from './memory-providers/host-memory-loop.js'
import { memoryProviderRegistry } from './memory-providers/registry.js'
import { memoryStoreRegistry } from './memory-stores/registry.js'
import { TranscriptImporterRegistry } from './transcript-importers/registry.js'
import { claudeConfigDir } from './claude-config-dir.js'
import type { ImportableTranscriptsResponse, TranscriptImportResponse, TranscriptRootId } from '../shared/transcript-importers.js'
import type { SessionStats } from '../shared/session-stats.js'
import type { MessageSearchHit } from '../shared/search-results.js'
import type { ProviderRegistry } from './providers/registry.js'
import {
  type HookRunRecord,
  type HookRuntimeEvent,
  type SessionHooksConfig,
} from '../shared/hooks.js'
import type { SessionSkillOverride, SkillRecord } from '../shared/skills.js'
import type { TaskOutputRead } from '../shared/task-output.js'
import { DELETE_LOCK_MAX_WAIT_MS, PERMANENT_DELETE_WAIT_MS } from './constants.js'

// Re-export types so existing importers continue to work.
export {
  type PermissionEvent,
  type QuestionSpec,
  type PermissionRequestSnapshot,
  type PermissionDecisionSummary,
  type QuestionAnswer,
  type SessionInfo,
  type SessionManagerOptions,
  type GlobalSessionEvent,
  type ResumableSession,
} from './session-types.js'
export { HttpError } from './errors.js'
export { backfillSubagentCompletions, mergeResultFrames, projectSeedImageRefs, sidecarImageContentByUuid }

/** Node's spawn reports ENOENT for a missing `cwd` as well as a missing
 *  executable — the old blanket "install the CLI" message sent users to
 *  reinstall a perfectly good binary when the project directory had been
 *  moved or deleted. Shared so the resume pre-check, the spawn-error
 *  classifier, and the PATCH /cwd route all speak with one voice. */
import { workingDirMissingMsg, cwdMissing } from './working-dir.js'
export { workingDirMissingMsg, cwdMissing }

const log = createLogger('session')

/** The SDK's camelCase model-info shape (translated to the snake_case wire
 *  `ModelInfo` at the boundary so the browser bundle doesn't import the SDK). */
type SdkModelInfo = {
  value: string
  displayName: string
  description: string
  supportsFastMode: boolean
  supportsEffort: boolean
  supportedEffortLevels: ReasoningEffortId[]
}


export class SessionManager {
  private sessions = new Map<string, Session>()
  /** Host memory-loop adapter instance (built in the constructor). */
  private readonly memoryLoopHost: MemoryLoopHost
  /** Per-spawn memory loop (host-held state + live roots). */
  private readonly memoryLoops = new WeakMap<Session, SessionMemoryLoop>()
  /** Active deletes, completed tombstones, replacements and title-write barrier. */
  private readonly deletion = new SessionDeletionRegistry()
  /** Delete/clear teardown orchestration over the deletion registry. */
  private deletionCoordinator: SessionDeletionCoordinator
  private historyCap: number
  private subagentHistoryCap: number
  private forwardSubagentText: boolean
  private autoResumeEnabled: boolean
  /** delete()'s bound on queueing for the op lock (see DELETE_LOCK_MAX_WAIT_MS). */
  private readonly deleteLockMaxWaitMs: number
  /** Permanent delete's bound on waiting for the transcript title write and
   *  the CLI process exit to settle (see PERMANENT_DELETE_WAIT_MS). */
  private readonly permanentDeleteWaitMs: number
  private healthMonitor: SessionHealthMonitor
  private store?: SessionStore
  private uploadStore: UploadStore
  /** Optional probe for accepted (in-flight) app-plugin invocations on a session
   *  (spec §8.1 quiesceEligible). The App Plugin host owns the invocation registry
   *  (AppPluginManager.inFlight); it wires this probe so a rebuild never quiesces
   *  over a running plugin command. Undefined when the app-plugin subsystem is
   *  absent/disabled — then no plugin invocation can block a rebuild. */
  private pluginInvocationProbe?: (sessionId: string) => boolean
  private promptUuidStore: PromptUuidStore
  /** Send idempotency (spec §8.3): clientOperationId → original dispatch ack. */
  private clientOperationStore: ClientOperationStore
  private steeredStore: SteeredStore
  private turnAnchorStore: TurnAnchorStore
  private resultFrameStore: ResultFrameStore
  /** Durable task-result sidecar, task-output spool, task reads/control and
   *  background watcher orchestration live in SessionTaskWorkService. */
  private taskWork: SessionTaskWorkService
  /** Fork pre-seed snapshot + spawn markers (spec §11): canonical fallback for
   *  a fork whose CLI never copied the target log, and source-lost fail-closed
   *  once spawn started but the log was never observed / is now lost. */
  private forkSeedStore: ForkSeedStore
  /** Sidecar store for shadow-repo file snapshots. Holds per-session
   *  metadata (gitDir / worktree / scope / byMessage / patches / last)
   *  used by SnapshotService and accessed directly here for fork/discard
   *  copy + delete cleanup. Mirrors the promptUuid/turnAnchor/resultFrame
   *  sidecar pattern: one store per manager, one file per session. */
  private snapshotStore: SnapshotStore
  /** Shadow-repo file-snapshot service. Captures worktree state at
   *  user-message-send time (anchor) and at turn completion (patch), and
   *  drives dry-run / real rewind from the recorded snapshots. Built
   *  once per manager and shared across all sessions — per-session
   *  state lives in the store sidecar. Constructed with the same
   *  SnapshotStore as `snapshotStore` so direct writes (copyForFork /
   *  remove) and service-driven writes (capture / recordAnchor /
   *  appendPatch) share one writer per session. */
  private snapshots: SnapshotService
  /** Embedded terminal service: owns PTY slots, persisted screens, channel
   *  subscribers and terminal metrics. Manager only projects lifecycle
   *  facts and exposes the public facade. */
  private terminalService: SessionTerminalService
  private mcpStore?: McpConfigStore
  private managedMcpRegistry?: ManagedMcpRegistry
  /** Session-contribution sources: read for opaque selection tokens and
   *  fanned out to live sessions when a plugin registers/disposes a source. */
  private readonly contributionRegistry: ContributionRegistry
  private contributionReloadTimer?: ReturnType<typeof setTimeout>
  private readonly pendingContributionSourceIds = new Set<string>()
  private agentStore?: AgentStoreReadSurface
  private providers: ProviderRegistry
  /** Explicit `opts.defaultProvider` override (tests / embedded hosts). When
   *  absent, the effective default is native (the only provider). */
  private readonly defaultProviderOverride?: string
  /** Effective default provider: the explicit override when given, else
   *  native. A getter, not a boot snapshot — every `meta.provider ?? …`
   *  fallback, runStructured and the adoption rank read this one member. */
  private get defaultProvider(): string {
    return this.defaultProviderOverride ?? effectiveDefaultProvider()
  }
  private globalSubscribers = new Map<string, GlobalSubscriber>()
  /** Host-owned transcript importer registry. Plugins register through
   *  `ctx.transcripts`; the host still owns refs, validation and publication. */
  private readonly transcriptImporters = new TranscriptImporterRegistry()

  /** Runtime-v2 registration seam. Internal to the host — not a wire API. */
  getTranscriptImporterRegistry(): TranscriptImporterRegistry {
    return this.transcriptImporters
  }

  /** Manifest root ids resolve only here; plugins never receive paths. */
  getTranscriptRootPaths(): Partial<Record<TranscriptRootId, string>> {
    return { 'claude.projects': join(claudeConfigDir(), 'projects') }
  }
  /** Replacement sessions whose provider seed is not durable yet. They stay
   * out of the store, visible lists and every global frame until published. */
  private readonly deferredPublications = new Map<string, {
    joinGroupOf?: string
    evictingSource?: boolean
    replacesSource?: boolean
  }>()
  /** Per-connection subscribers for dev-only `client-debug-request` frames.
   *  Deliberately SEPARATE from `globalSubscribers`: internal consumers
   *  (ScheduledSendManager) also hold global subscriptions for the process
   *  lifetime, so counting that set can never reach 0 and the broker's
   *  no-tab fail-fast would be dead code. Only live WS connections appear
   *  here, so its size IS the tab count. */
  private clientDebugSubscribers = new Map<string, { push: (frame: WsClientDebugRequest) => void; end: () => void }>()
  private permBroker: PermissionBroker
  /** MCP elicitation (OAuth auth / server-initiated form) arbitration.
   *  Mirrors permBroker: owns the onElicitation callback construction,
   *  pending registry, decide/cancelAll, and per-session broadcast. */
  private elicitBroker: ElicitationBroker
  /** User-dialog (blocking CLI prompt, e.g. refusal fallback) arbitration.
   *  Mirrors elicitBroker: owns the onUserDialog callback construction,
   *  pending registry, decide/cancelAll, and per-session broadcast. */
  private dialogBroker: DialogBroker
  /** Dev-only client-debug request broker (appdebug dom_* tools): parks
   *  MCP tool calls and awaits the first browser tab's answer through the
   *  answer route. Broadcasts ride the global channel; dev-mode gating is
   *  upstream (see dev-mode.ts / sdk-tools/app-debug.ts). */
  private clientDebugBroker: ClientDebugBroker
  /** Owns recap lifecycle for every session. Public so the recap route
   *  can call requestGenerate() without going through a wrapper method —
   *  the route is the only HTTP surface for recap, and proxying through
   *  SessionManager would just re-export the same throw semantics. */
  recapManager: RecapManager
  /** Owns dynamic MCP server management (add/remove on a live session,
   *  first-party in-process server injection, global+session config
   *  merge). See session-manager-mcp.ts for the full responsibility list. */
  private mcp: SessionMcpManager
  /** Owns per-session subscription + signal-broadcast plumbing (context
   *  usage, tasks, git status, message status, recap, commands, hook runs,
   *  session-cleared). See session-broadcaster.ts for the full list. */
  private broadcaster: SessionEventBroadcaster
  /** Host-side Agent Team bridge: owns TeamService and implements TeamHost
   *  over this manager's session lifecycle callbacks. Team bindings live on
   *  SessionMeta; team membership is derived from those bindings. */
  private readonly teamHost: SessionTeamHostAdapter
  /** Spawn/resume Options builders and MCP-selection application. */
  private spawnOptions: SessionSpawnOptions
  /** Per-session settings, capability projection and plugin/session settings. */
  private control: SessionControlService
  /** Owns skill-policy + tool-profile management (reload, per-session
   *  override pin/clear, dynamic flag-layer re-application, global-policy
   *  fan-out). See session-manager-skills.ts for the full list. */
  private skills: SessionSkillManager
  /** Cached result of buildAnthropicEnv(). Invalidated when config.authToken
   *  or config.baseUrl change (detected lazily on each call). */
  /** Cached PumpDeps — all fields reference stable `this` members,
   *  so the object is built once and reused. */
  private cachedPumpDeps?: PumpDeps
  /** Manager-owned browser-subscriber capability registry (spec §8.1/§8.3).
   *  Only BROWSER subscribes register here (frame-bridge passes opts); the
   *  transport fan-out still lives on Session.subscribers. The ordered-rebuild
   *  gate reads allSubscribersCapable before any public projection mutation. */
  private readonly subscriptionHub = new SessionSubscriptionHub()
  /** Per-session transcript state, reconcile/writer caches and rebuild admission. */
  private readonly transcript: SessionTranscriptCoordinator
  /** Per-session usage/context probes, auxiliary usage and compaction state. */
  private readonly usageCompaction: SessionUsageCompactionCoordinator
  /** Per-session live-turn/input state and turn-event orchestration. */
  private readonly turn: SessionTurnController
  /** Owns `!`/`!!` shell execution and per-session exec AbortControllers. */
  private readonly exec: SessionExecController
  /** Owns transcript cut-at-anchor seeds, anchors and discard listing. */
  private readonly cut: SessionCutService
  /** Owns fork/discard orchestration over transcripts, sidecars and providers. */
  private readonly forkDiscard: SessionForkDiscardService
  /** Owns read-side catalog, history/search, import and debug queries. */
  private readonly catalog: SessionCatalogService
  /** Owns create/resume/respawn/clear/unload/pump-exit/shutdown lifecycle. */
  private readonly lifecycle: SessionLifecycleCoordinator
  constructor(opts: SessionManagerOptions & { uploadStore?: UploadStore } = {}) {
    this.historyCap = opts.historyCap ?? defaultConfig.historyCap
    this.subagentHistoryCap = opts.subagentHistoryCap ?? defaultConfig.subagentHistoryCap
    this.forwardSubagentText = opts.forwardSubagentText ?? defaultConfig.forwardSubagentText
    this.usageCompaction = new SessionUsageCompactionCoordinator({
      historyCap: this.historyCap,
      getTranscript: () => this.transcript,
      getUploadStore: () => this.uploadStore,
      getStateDir: () => this.store?.getDir(),
      auxTargetFor: (id, field) => this.auxTargetFor(id, field),
      host: {
        getSession: (id) => this.sessions.get(id),
        isCurrentSession: (s) => this.sessions.get(s.meta.id) === s,
        requireSession: (id) => this.require(id),
        requireLive: (id) => this.requireLive(id),
        phaseOf: (s) => this.phaseOf(s),
        clear: (id, opts) => this.clear(id, opts),
        capsOf: (providerName) => this.capsOf(providerName),
        requireHandleMethod: (session, method, action, capability, opts) =>
          this.requireHandleMethod(session, method, action, capability, opts),
        timeSdkControl: (id, label, fn) => this.timeSdkControl(id, label, fn),
        mergedHistory: (s) => mergedSessionHistory(s),
        assertSendCurrent: (s, lifecycle) => this.turn.assertSendCurrent(s, lifecycle as SendLifecycleState & { controller: AbortController }),
        broadcastSessionUpdate: (s) => {
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        },
        touchMeta: (s) => this.touchMeta(s),
      },
    })
    // The classifier needs the same per-session target the other aux calls
    // use (the session's profile credentials + its model), so hand the broker
    // a resolver rather than the raw session model. The plan-gate scoping
    // resolver reads the same capability flag the mode-forward path uses:
    // providers that steer plan mode CLI-side (claude) never hit the host
    // gate; host-enforced providers (native) do.
    this.permBroker = new PermissionBroker(
      (id) => this.auxTargetFor(id, 'classifier'),
      (id, usage, model) => this.usageCompaction.recordAuxUsage(id, 'autoClassifier', usage, model),
    )
    this.elicitBroker = new ElicitationBroker()
    // Retraction eviction for user dialogs (Task 5): a resolved
    // refusal_fallback dialog retracts the refused leg
    // (retractedMessageUuids). The broker funnels EVERY resolution path
    // (user decision, interrupt abort, unload cancelAll) through
    // broadcastDialogResolved, so the hook there covers them all — the CLI
    // contract is evict on ANY resolution, never on receipt.
    this.dialogBroker = new DialogBroker((s, _did, _decision, retracted) => {
      if (retracted && retracted.length > 0) this.transcript.evictTranscriptAndBroadcast(s.meta.id, retracted)
    }, (id) => this.transcriptHead(id)?.generation)
    this.clientDebugBroker = new ClientDebugBroker((frame) => {
      // Only real WS connections subscribe to this channel (see the field
      // doc), so its size IS the browser-tab count. Zero live tabs → report
      // 0 so the broker fails fast instead of burning its timeout.
      const n = this.clientDebugSubscribers.size
      if (n === 0) return 0
      for (const sub of this.clientDebugSubscribers.values()) sub.push(frame)
      return n
    })
    this.autoResumeEnabled = opts.autoResume ?? false
    this.deleteLockMaxWaitMs = opts.deleteLockMaxWaitMs ?? DELETE_LOCK_MAX_WAIT_MS
    this.permanentDeleteWaitMs = opts.permanentDeleteWaitMs ?? PERMANENT_DELETE_WAIT_MS
    this.store = opts.store ?? new SessionStore()
    this.uploadStore = opts.uploadStore ?? new UploadStore({ stateDir: this.store.getDir() })
    this.memoryLoopHost = new MemoryLoopHost({
      registry: opts.memoryProviders ?? memoryProviderRegistry,
      stores: opts.memoryStores ?? memoryStoreRegistry,
      stateDir: this.store.getDir(),
      effectiveSettings: (sessionId, pluginId) => this.control.getEffectivePluginSessionSettings(sessionId, pluginId),
      pluginConfig: async (pluginId) => this.control.readPluginConfig(pluginId),
      auxTargetFor: (sessionId) => this.auxTargetFor(sessionId, 'recap'),
      recordAuxUsage: (sessionId, usage, model) => this.usageCompaction.recordAuxUsage(sessionId, 'memoryRecall', usage, model),
      launchAgent: (sessionId, req) => {
        const live = this.sessions.get(sessionId)
        const handle = live?.services.handle
        if (!handle?.launchBackgroundAgent) throw new Error('session cannot launch background agents')
        return handle.launchBackgroundAgent(req)
      },
    })
    this.promptUuidStore = new PromptUuidStore(this.store.getDir(), this.historyCap)
    this.clientOperationStore = new ClientOperationStore(this.store.getDir())
    // Mid-run steering 的回放 sidecar（spec §8.1）——steered 消息不在 CLI
    // JSONL 里（additionalContext 落盘为不可渲染的 attachment），这是它
    // 唯一的磁盘回放来源。
    this.steeredStore = new SteeredStore(this.store.getDir(), this.historyCap)
    this.turnAnchorStore = new TurnAnchorStore(this.store.getDir(), this.historyCap)
    this.resultFrameStore = new ResultFrameStore(this.store.getDir(), this.historyCap)
    this.taskWork = new SessionTaskWorkService({
      stateDir: this.store.getDir(),
      historyCap: this.historyCap,
      host: {
        getSession: (id) => this.sessions.get(id),
        requireKnownSession: (id) => this.requireKnownSession(id),
        requireLive: (id) => this.requireLive(id),
        requireHandleMethod: (s, method, action, capability, opts) =>
          this.requireHandleMethod(s, method, action, capability, opts),
        capsOf: (provider) => this.capsOf(provider),
        touchMeta: (s) => this.touchMeta(s),
        persist: (s) => this.persist(s),
        broadcastGlobal: (ev) => this.broadcastGlobal(ev),
        info: (s) => this.info(s),
        schedulePendingRebuilds: (id) => this.schedulePendingRebuilds(id),
      },
    })
    this.terminalService = new SessionTerminalService({
      stateDir: this.store.getDir(),
      host: {
        resolveSession: (id) => {
          const live = this.sessions.get(id)
          const meta = live ? live.meta : this.store?.get(id)
          return meta ? { exists: true, cwd: meta.cwd } : { exists: false }
        },
        notifyLifecycleChanged: (id) => this.broadcastTerminalLifecycle(id),
      },
    })
    this.forkSeedStore = new ForkSeedStore(this.store.getDir())
    // Shadow-repo file snapshots: build the store and service against the
    // same stateDir so direct copyForFork/remove and service-driven capture
    // /rewind share one underlying writer per session. fileSnapshots /
    // maxUntrackedBytes come from the boot-time config snapshot captured
    // below as `defaultConfig`; reloads of config.json after construction
    // do not propagate (same as historyCap / subagentHistoryCap).
    this.snapshotStore = new SnapshotStore(this.store.getDir())
    this.snapshots = new SnapshotService({
      stateDir: this.store.getDir(),
      store: this.snapshotStore,
      fileSnapshots: defaultConfig.fileSnapshots,
      maxUntrackedBytes: defaultConfig.fileSnapshotsMaxUntrackedBytes,
    })
    this.mcpStore = opts.mcpConfigStore ?? new McpConfigStore()
    this.managedMcpRegistry = opts.managedMcpRegistry
    this.contributionRegistry = opts.contributionRegistry ?? new ContributionRegistry()
    this.agentStore = opts.agentStore
    this.providers = opts.providers ?? createDefaultProviders({
      contributionRegistry: this.contributionRegistry,
      agentStore: this.agentStore,
      mcpStore: this.mcpStore,
      managedMcpRegistry: this.managedMcpRegistry,
      stateDir: this.store.getDir(),
      uploadStore: this.uploadStore,
      taskOutputStore: this.taskWork.taskOutputStore,
      auxUsage: this.usageCompaction.auxUsageTracker,
    })
    this.defaultProviderOverride = opts.defaultProvider
    // Stuck-session monitor — periodic GC tick with auto-interrupt.
    // `unload` is a class method so it's always available via `this`.
    // The deps arrow captures `this` so the callback stays bound.
    this.healthMonitor = new SessionHealthMonitor({
      sessions: this.sessions,
      workingStuckMs: opts.workingStuckMs ?? defaultConfig.workingStuckMs,
      pendingPermissionCount: (s) => this.permBroker.pendingCount(s),
      unload: (id, opts) => this.unload(id, opts),
      sweepOrphanWorktrees: () => this.sweepOrphansTick(),
      onGcTick: () => { void this.recordRetentionMetrics(); this.terminalService.recordActiveGauge() },
    })

    // RecapManager — owns the lifecycle (pending — ready/error) for the
    // session.recap field. Hooks back into this manager via the deps
    // interface so the module never imports SessionManager directly.
    this.recapManager = new RecapManager({
      getPhase: (id) => {
        const s = this.sessions.get(id)
        if (!s) return 'unknown'
        return this.phaseOf(s)
      },
      getHistory: (id) => this.getHistory(id),
      getTarget: (id) => this.auxTargetFor(id, 'recap'),
      setRecap: (id, recap) => {
        const s = this.sessions.get(id)
        if (!s) return
        s.runtime.transcript.recap = recap
      },
      broadcastRecap: (id, recap) => this.broadcastSessionRecap(id, recap),
      recordUsage: (id, usage, model) => this.usageCompaction.recordAuxUsage(id, 'recap', usage, model),
    })

    this.mcp = new SessionMcpManager({
      requireLive: (id) => this.requireLive(id),
      require: (id) => this.require(id),
      // Forward ALL params — including the trailing opts bag. A
      // fewer-parameter arrow would typecheck but silently drop the
      // MCP manager's `{ classify: true }` (pinned by a wiring
      // regression test in session-manager.test.ts).
      requireHandleMethod: (s, method, action, capability, opts) =>
        this.requireHandleMethod(s, method, action, capability, opts),
      writeStore: (s) => this.writeStore(s),
      broadcastGlobal: (ev) => this.broadcastGlobal(ev),
      info: (s) => this.info(s),
      persist: (s) => this.persist(s),
      listSessions: () => [...this.sessions.values()],
      timeSdkControl: (id, label, fn) => this.timeSdkControl(id, label, fn),
      mcpStore: this.mcpStore,
    })
    this.spawnOptions = new SessionSpawnOptions({
      mergeMcpServersAsync: (names) => this.mcp.mergeMcpServersAsync(names, undefined),
      getGlobalMcpConfig: () => this.mcpStore?.toSdkConfig(),
      refreshGlobalMcpOAuthTokens: (names) => this.mcpStore?.refreshOAuthTokens(names) ?? Promise.resolve(),
    })
    this.control = new SessionControlService({
      opLock: this.opLock,
      agentStore: this.agentStore,
      contributionRegistry: this.contributionRegistry,
      spawnOptions: this.spawnOptions,
      validateMemoryProviderSettings: async (session, pluginId, settings) => {
        const loop = this.memoryLoops.get(session)
        if (loop && this.memoryLoopHost.activePluginId() === pluginId) {
          await loop.validateSettings(settings)
        }
      },
      host: {
        getSession: (id) => this.sessions.get(id),
        requireLive: (id) => this.requireLive(id),
        getStoredMeta: (id) => this.store?.get(id),
        patchStoredMeta: (id, patch) => this.store?.patch(id, patch),
        requireHandleMethod: (s, method, action, capability, opts) =>
          this.requireHandleMethod(s, method, action, capability, opts),
        patchMeta: (s, patch) => this.patchMeta(s, patch),
        touchMeta: (s) => this.touchMeta(s),
        updateMeta: (s, patch, opts) => this.updateMeta(s, patch, opts),
        persist: (s) => this.persist(s),
        info: (s) => this.info(s),
        infoFromMeta: (meta) => this.infoFromMeta(meta),
        broadcastGlobal: (ev) => this.broadcastGlobal(ev),
        assertRebuildAdmission: (id) => this.assertRebuildAdmission(id),
        supportedCommands: (id) => this.supportedCommands(id),
        broadcastCommandsChanged: (id, commands) => this.broadcastCommandsChanged(id, commands),
        allSessions: () => this.sessions.values(),
        isDeleteTombstoned: (id) => this.deletion.isTombstoned(id),
        respawnInPlace: (s, resumeOpts, reason) => this.respawnInPlace(s, resumeOpts, reason),
        unload: (id, opts) => this.unload(id, opts),
        removeSnapshotStore: (id) => { void this.snapshotStore.remove(id) },
        captureGitHead: (s) => this.lifecycle.captureGitHead(s),
      },
    })

    // Sessions map is passed by reference — the broadcaster reads/mutates
    // subscriber sets directly on Session objects, so it needs no other
    // wiring back to SessionManager (see session-broadcaster.ts header).
    this.broadcaster = new SessionEventBroadcaster(
      this.sessions,
      (id) => this.transcriptHead(id)?.generation,
      (id) => this.queuedStatusFrames(id),
      (id) => this.catalog.tasklistSource(id),
    )

    this.skills = new SessionSkillManager({
      requireLive: (id) => this.requireLive(id),
      requireHandleMethod: (s, method, action, capability, opts) =>
        this.requireHandleMethod(s, method, action, capability, opts),
      timeSdkControl: (id, label, fn) => this.timeSdkControl(id, label, fn),
      broadcastCommandsChanged: (id, commands) => this.broadcastCommandsChanged(id, commands),
      persist: (s) => this.persist(s),
      info: (s) => this.info(s),
      sessions: this.sessions,
      effectiveSkillPolicyFor: (override) => effectiveSkillPolicyFor(override),
      listContributionSkills: (s) => this.contributionSkillsFor(s.meta),
    })

    this.transcript = new SessionTranscriptCoordinator({
      historyCap: this.historyCap,
      getStateDir: () => this.store?.getDir(),
      providers: this.providers,
      defaultProvider: this.defaultProvider,
      promptUuidStore: this.promptUuidStore,
      resultFrameStore: this.resultFrameStore,
      forkSeedStore: this.forkSeedStore,
      host: {
        getSession: (id) => this.sessions.get(id),
        getMeta: (id) => this.sessions.get(id)?.meta ?? this.store?.get(id),
        hasSession: (id) => this.sessions.has(id),
        isDeleteTombstoned: (id) => this.deletion.isTombstoned(id),
        allSubscribersCapable: (id) => this.subscriptionHub.allSubscribersCapable(id),
        pushMessageStatus: (id, frame) => this.turn.pushMessageStatus(id, frame),
        quiesceEligible: (s) => this.quiesceEligible(s),
        rebuildBlockersOf: (s) => this.rebuildBlockersOf(s),
        requireKnownSession: (id) => this.requireKnownSession(id),
        afterUserMessagePublished: (s) => this.turn.afterUserMessagePublished(s),
        syncPendingInputReferences: (id, view) => this.registerPendingInputReferences(id, view),
        schedulePendingRebuilds: (id) => this.schedulePendingRebuilds(id),
        runQuiesceAndRebuild: (id, opts) => this.quiesceAndRebuild(id, opts),
      },
    })

    this.cut = new SessionCutService({
      transcript: this.transcript,
      turnAnchorStore: this.turnAnchorStore,
      resultFrameStore: this.resultFrameStore,
      providers: this.providers,
      defaultProvider: () => this.defaultProvider,
      getLiveSession: (id) => this.sessions.get(id),
      getStoredMeta: (id) => this.store?.get(id),
    })

    this.teamHost = new SessionTeamHostAdapter({
      stateDir: this.store.getDir(),
      deps: {
        getStore: () => this.store,
        getLiveSession: (id) => this.sessions.get(id),
        hasLiveSession: (id) => this.sessions.has(id),
        liveSessions: () => this.sessions.values(),
        getSessionInfo: (id) => this.get(id),
        phaseOf: (session) => this.phaseOf(session),
        sessionHeldElsewhere: (id, providerName) => this.sessionHeldElsewhere(id, providerName),
        pendingPermissionCount: (session) => this.permBroker.pendingCount(session),
        patchMeta: (session, patch) => this.patchMeta(session, patch),
        persist: (session) => this.persist(session),
        info: (session) => this.info(session),
        infoFromMeta: (meta) => this.infoFromMeta(meta),
        broadcastGlobal: (ev) => this.broadcastGlobal(ev),
        broadcastGitStatusChanged: (id) => this.broadcastGitStatusChanged(id),
        runOpLock: (key, fn) => this.opLock.run(key, fn),
        agentStore: this.agentStore,
        spawnOptions: this.spawnOptions,
        spawnSession: (input) =>
          this.spawn(
            input.id,
            input.opts,
            undefined,
            input.historySeed,
            input.skillOverride,
            input.prefs,
            undefined,
            undefined,
            input.promptUuids,
            undefined,
            input.toolProfile,
          ),
        assertTranscriptMutable: (id) => this.assertTranscriptMutable(id),
        assertRebuildAdmissionDurable: (id) => this.assertRebuildAdmissionDurable(id),
        ensureAnchorsLoaded: (id) => this.cut.ensureAnchorsLoaded(id),
        composeCutSeed: (id, anchor, opts) => this.cut.composeCutSeed(id, anchor, opts),
        preseedForkTranscript: (id, sourceId, opts) => this.transcript.preseedForkTranscript(id, sourceId, opts),
        markForkSpawnStarted: (id) => this.forkSeedStore.markSpawnStarted(id),
        removeForkSeed: (id) => this.forkSeedStore.remove(id),
        removePromptUuids: (id) => this.promptUuidStore.remove(id),
        effectiveStartAsAgent: (meta, what, id) => this.effectiveStartAsAgent(meta, what, id),
        setFastMode: (id, enabled) => this.setFastMode(id, enabled),
        interrupt: (id, opts) => this.interrupt(id, opts),
        sleep: (id) => this.sleep(id),
        resume: (id) => this.resume(id),
        setPermissionMode: (id, mode) => this.setPermissionMode(id, mode),
        setAdditionalDirectories: (id, value) => this.setAdditionalDirectories(id, value),
        setAgent: (id, name) => this.setAgent(id, name),
        setModel: (id, model, effort) => this.setModel(id, model, effort),
        setEffortLevel: (id, level) => this.setEffortLevel(id, level),
        send: (id, text, clientOperationId, skillMentions, origin) =>
          this.send(id, text, clientOperationId, skillMentions, origin),
        steerQueuedMessage: (id, uuid) => this.steerQueuedMessage(id, uuid),
        unload: (id, opts) => this.unload(id, opts),
        removeSnapshotStore: (id) => { void this.snapshotStore.remove(id) },
        hasDeferredPublication: (id) => this.deferredPublications.has(id),
        discardUnpublishedSession: (id) => this.lifecycle.discardUnpublishedSession(id),
        deleteReplacementLocked: (id) =>
          this.opLock.run(id, () =>
            this.deletionCoordinator.deleteLocked(id, { deleteTranscript: true, cleanupWorktree: false })),
        deleteSession: (sessionId) => this.delete(sessionId),
      },
    })

    this.turn = new SessionTurnController({
      historyCap: this.historyCap,
      opLock: this.opLock,
      uploadStore: this.uploadStore,
      getStateDir: () => this.store?.getDir(),
      transcript: this.transcript,
      usageCompaction: this.usageCompaction,
      promptUuidStore: this.promptUuidStore,
      clientOperationStore: this.clientOperationStore,
      steeredStore: this.steeredStore,
      snapshots: this.snapshots,
      host: {
        getSession: (id) => this.sessions.get(id),
        isCurrentSession: (s) => this.sessions.get(s.meta.id) === s,
        hasSession: (id) => this.sessions.has(id),
        requireLive: (id) => this.requireLive(id),
        requireSendable: (id) => this.requireSendable(id),
        phaseOf: (s) => this.phaseOf(s),
        capsOf: (providerName) => this.capsOf(providerName),
        requireHandleMethod: (s, method, action, capability, opts) =>
          this.requireHandleMethod(s, method, action, capability, opts),
        pendingPermissionCount: (s) => this.permBroker.pendingCount(s),
        touchMeta: (s) => this.touchMeta(s),
        persist: (s) => this.persist(s),
        invalidateRecap: (id) => this.recapManager.invalidate(id),
        resetAutoResume: (s) => { this.lifecycle.resetAutoResume(s) },
        schedulePendingRebuilds: (id) => this.schedulePendingRebuilds(id),
        consumeTeamStopSuppression: (id) => this.teamHost.consumeTeamStopSuppression(id),
        isTeamStopSuppressed: (id) => this.teamHost.isTeamStopSuppressed(id),
        onTeamTurnSettled: (id, summary, stopSuppressed) =>
          this.teamHost.handleTurnSettled(id, summary, stopSuppressed),
        onTeamNonSettleIdle: (id, stopSuppressed) =>
          this.teamHost.handleNonSettleIdle(id, stopSuppressed),
        onTeamIdle: (id) => this.teamHost.notifyTeamSessionIdle(id),
        onSlashInvocation: (s, commandName) => this.enableSlashCommandTools(s, commandName),
      },
    })

    this.exec = new SessionExecController({
      turn: this.turn,
      host: {
        getSession: (id) => this.sessions.get(id),
        requireRunnable: (id) => this.requireRunnable(id),
        assertTranscriptMutable: (id) => this.assertTranscriptMutable(id),
        assertRebuildAdmission: (id) => this.assertRebuildAdmission(id),
        broadcastSessionUpdate: (session) => {
          this.broadcastGlobal({ kind: 'update', session: this.info(session) })
        },
      },
    })

    this.forkDiscard = new SessionForkDiscardService({
      cut: this.cut,
      transcript: this.transcript,
      spawnOptions: this.spawnOptions,
      taskWork: this.taskWork,
      snapshotStore: this.snapshotStore,
      turnAnchorStore: this.turnAnchorStore,
      resultFrameStore: this.resultFrameStore,
      promptUuidStore: this.promptUuidStore,
      clientOperationStore: this.clientOperationStore,
      steeredStore: this.steeredStore,
      forkSeedStore: this.forkSeedStore,
      providers: this.providers,
      host: {
        runOpLock: (key, fn) => this.opLock.run(key, fn),
        getLiveSession: (id) => this.sessions.get(id),
        getStoredMeta: (id) => this.store?.get(id),
        getDefaultProvider: () => this.defaultProvider,
        assertTranscriptMutable: (id) => this.assertTranscriptMutable(id),
        assertRebuildAdmissionDurable: (id) => this.assertRebuildAdmissionDurable(id),
        adoptToNativeIfPossible: (meta) => this.adoptToNativeIfPossible(meta),
        hasSdkTranscript: (meta) => this.hasSdkTranscript(meta),
        markTranscriptMissing: (meta, caller) => this.markTranscriptMissing(meta, caller),
        effectiveStartAsAgent: (meta, what, id) => this.effectiveStartAsAgent(meta, what, id),
        spawnFork: (input) =>
          this.spawn(
            input.id,
            input.opts,
            undefined,
            input.historySeed,
            input.skillOverride,
            input.prefs,
            input.joinGroupOf,
            undefined,
            input.promptUuids,
            input.replacesSource,
            input.toolProfile,
          ),
        applyDynamicSkillOverrides: (session) => this.applyDynamicSkillOverrides(session),
        setFastMode: (id, enabled) => this.setFastMode(id, enabled),
        unload: (id, opts) => this.unload(id, opts),
        deleteProviderTranscript: (providerName, id, opts) =>
          this.deletionCoordinator.deleteProviderTranscript(providerName, id, opts),
        removeDiscardedWorktree: async (id, worktree, cwd) => {
          if (this.store) await removeWorktreeForSession(this.store.getDir(), id, worktree, log, cwd)
        },
      },
    })

    this.catalog = new SessionCatalogService({
      providers: this.providers,
      transcriptImporters: this.transcriptImporters,
      steeredStore: this.steeredStore,
      store: () => this.store,
      mcpStore: () => this.mcpStore,
      defaultProvider: () => this.defaultProvider,
      readProviderHistoryPage: (providerName, id, opts) =>
        this.readProviderHistoryPage(providerName, id, opts),
      liveSessions: () => this.sessions.values(),
      getLiveSession: (id) => this.sessions.get(id),
      hasLiveSession: (id) => this.sessions.has(id),
      hasDeferredPublication: (id) => this.deferredPublications.has(id),
      info: (session) => this.info(session),
      infoFromMeta: (meta) => this.infoFromMeta(meta),
      broadcastGlobal: (ev) => this.broadcastGlobal(ev),
      pendingPermissionCount: (session) => this.permBroker.pendingCount(session),
      runOpLock: (key, fn) => this.opLock.run(key, fn),
      getCachedContextUsage: (id) => this.getCachedContextUsage(id),
      contextUsageOrNull: (id) => this.usageCompaction.contextUsageOrNull(id),
      getDiagnostics: (id) => this.getDiagnostics(id),
      toolServerStatus: (id) => this.toolServerStatus(id),
      getGlobalMcpServerNames: () => Object.keys(this.mcpStore?.toSdkConfig() ?? {}),
    })

    this.lifecycle = new SessionLifecycleCoordinator({
      sessions: this.sessions,
      opLock: this.opLock,
      store: () => this.store,
      agentStore: () => this.agentStore,
      mcpStore: () => this.mcpStore,
      deferredPublications: this.deferredPublications,
      autoResumeEnabled: this.autoResumeEnabled,
      catalog: this.catalog,
      clientDebugBroker: this.clientDebugBroker,
      clientOperationStore: this.clientOperationStore,
      control: this.control,
      deletion: this.deletion,
      dialogBroker: this.dialogBroker,
      elicitBroker: this.elicitBroker,
      exec: this.exec,
      forwardSubagentText: this.forwardSubagentText,
      globalSubscribers: this.globalSubscribers,
      healthMonitor: this.healthMonitor,
      historyCap: this.historyCap,
      subagentHistoryCap: this.subagentHistoryCap,
      mcp: this.mcp,
      memoryLoopHost: this.memoryLoopHost,
      memoryLoops: this.memoryLoops,
      permBroker: this.permBroker,
      promptUuidStore: this.promptUuidStore,
      providers: this.providers,
      recapManager: this.recapManager,
      resultFrameStore: this.resultFrameStore,
      snapshots: this.snapshots,
      snapshotStore: this.snapshotStore,
      spawnOptions: this.spawnOptions,
      steeredStore: this.steeredStore,
      taskWork: this.taskWork,
      teamHost: this.teamHost,
      terminalService: this.terminalService,
      transcript: this.transcript,
      transcriptImporters: this.transcriptImporters,
      turn: this.turn,
      turnAnchorStore: this.turnAnchorStore,
      usageCompaction: this.usageCompaction,
      host: {
        readProviderHistoryPage: (providerName, id, opts) =>
          this.readProviderHistoryPage(providerName, id, opts),
        spawn: (...args) => this.spawn(...args),
        respawnFresh: (id, meta) => this.respawnFresh(id, meta),
        respawnInPlace: (session, opts, reason) => this.respawnInPlace(session, opts, reason),
        adoptDiskSession: (id) => this.adoptDiskSession(id),
        adoptToNativeIfPossible: (meta) => this.adoptToNativeIfPossible(meta),
        destroyProviderHandle: (handle, reason) => this.destroyProviderHandle(handle, reason),
        defaultProvider: () => this.defaultProvider,
        info: (s) => this.info(s),
        infoFromMeta: (meta) => this.infoFromMeta(meta),
        patchMeta: (s, patch) => this.patchMeta(s, patch),
        persist: (s) => this.persist(s),
        updateMeta: (s, patch, opts) => this.updateMeta(s, patch, opts),
        writeStore: (s) => this.writeStore(s),
        broadcastGlobal: (ev) => this.broadcastGlobal(ev),
        broadcastSystemNotice: (s, text) => this.broadcastSystemNotice(s, text),
        capsOf: (provider) => this.capsOf(provider),
        clearTranscriptMissingTermination: (meta) => this.clearTranscriptMissingTermination(meta),
        applyDynamicSkillOverrides: (s) => this.applyDynamicSkillOverrides(s),
        effectiveStartAsAgent: (meta, what, id) => this.effectiveStartAsAgent(meta, what, id),
        hasSdkTranscript: (meta) => this.hasSdkTranscript(meta),
        loadSidecarImageContent: (id) => this.loadSidecarImageContent(id),
        markTranscriptMissing: (meta, caller) => this.markTranscriptMissing(meta, caller),
        reconcileTasksFromStopHook: (id, tasks) => this.reconcileTasksFromStopHook(id, tasks),
        recordHookRun: (id, event) => this.recordHookRun(id, event),
        recoverPendingInputs: (id) => this.recoverPendingInputs(id),
        replayDrained: (id) => this.replayDrained(id),
        requireHandleMethod: (s, method, action, capability, opts) =>
          this.requireHandleMethod(s, method, action, capability, opts),
        requireLive: (id) => this.requireLive(id),
        requireRunnable: (id) => this.requireRunnable(id),
        phaseOf: (s) => this.phaseOf(s),
        schedulePendingRebuilds: (id) => this.schedulePendingRebuilds(id),
        setFastMode: (id, enabled) => this.setFastMode(id, enabled),
        notifyGlobalPermissionRequest: (s, snapshot) => this.notifyGlobalPermissionRequest(s, snapshot),
        notifyPermissionPendingChanged: (s) => this.notifyPermissionPendingChanged(s),
        notifySessionPendingChanged: (s) => this.notifySessionPendingChanged(s),
        pump: (session) => this.pump(session),
        deleteSourceForPermanentClear: (id, replacementId) =>
          this.deletionCoordinator.deleteSourceForPermanentClear(id, replacementId),
        cancelGitBroadcast: (id) => cancelGitBroadcast(this, id),
      },
    })

    this.deletionCoordinator = new SessionDeletionCoordinator({
      registry: this.deletion,
      opLock: this.opLock,
      providers: this.providers,
      getDefaultProvider: () => this.defaultProvider,
      deleteLockMaxWaitMs: this.deleteLockMaxWaitMs,
      permanentDeleteWaitMs: this.permanentDeleteWaitMs,
      transcript: this.transcript,
      taskWork: this.taskWork,
      terminalService: this.terminalService,
      snapshots: this.snapshots,
      snapshotStore: this.snapshotStore,
      forkSeedStore: this.forkSeedStore,
      promptUuidStore: this.promptUuidStore,
      clientOperationStore: this.clientOperationStore,
      steeredStore: this.steeredStore,
      turnAnchorStore: this.turnAnchorStore,
      resultFrameStore: this.resultFrameStore,
      recapManager: this.recapManager,
      usageCompaction: this.usageCompaction,
      host: {
        getSession: (id) => this.sessions.get(id),
        hasSession: (id) => this.sessions.has(id),
        getStoredMeta: (id) => this.store?.get(id),
        hasStoredMeta: (id) => this.store?.has(id) ?? false,
        listStoredMetas: () => this.store?.list() ?? [],
        removeStoredMeta: (id) => { this.store?.remove(id) },
        upsertStoredMeta: (meta) => { this.store?.upsert(meta) },
        getStateDir: () => this.store?.getDir(),
        adoptDiskSession: (id) => this.adoptDiskSession(id),
        cancelPendingSend: (id, reason) => this.turn.cancelPendingSend(id, reason),
        unload: (id, opts) => this.unload(id, opts),
        requireRunnable: (id) => this.requireRunnable(id),
        patchMeta: (s, patch) => this.patchMeta(s, patch),
        info: (s) => this.info(s),
        infoFromMeta: (meta) => this.infoFromMeta(meta),
        broadcastGlobal: (ev) => this.broadcastGlobal(ev),
        teamSessionState: (id) => this.teamHost.sessionState(id),
        listTeamMembers: (rootId) => this.teamHost.listMembers(rootId),
        teamRunExclusive: (rootId, fn) => this.teamHost.service.runExclusive(rootId, fn),
        teamRunTeardown: (rootId, fn) => this.teamHost.service.runTeardown(rootId, fn),
        removeTeam: (rootId) => this.teamHost.service.removeTeam(rootId),
        notifyTeamMemberRemoved: (rootId, name, memberId) =>
          this.teamHost.service.handleMemberRemoved(rootId, name, memberId),
      },
    })

    log.info(
      `[session-manager] initialized`,
    )
  }

  /** Route provider history reads through the catalog (test seam preserved). */
  private readProviderHistoryPage(
    providerName: string,
    id: string,
    opts: { before?: number; beforeUuid?: string; limit: number },
  ): Promise<HistoryPage> {
    return this.catalog.readProviderHistoryPage(providerName, id, opts)
  }

  /** Direct lifecycle hook preserved on the manager for tests. */
  autoResume(session: Session): Promise<boolean> {
    return this.lifecycle.autoResume(session)
  }

  /** Effective per-session CLI debug intent (session override ?? global). */
  resolveCliDebug(s: Session): boolean {
    return this.lifecycle.resolveCliDebug(s)
  }

  // Turn facade (delegates to SessionTurnController)

  async send(
    id: string,
    text: string,
    clientOperationId?: string,
    skillMentions?: SkillMentionBatch,
    origin?: UserTurnOrigin,
  ): Promise<SentUserMessage> {
    return this.turn.send(id, text, clientOperationId, skillMentions, origin)
  }

  async sendContent(
    id: string,
    content: (ProviderInputContentBlock | ImageRefBlock)[],
    clientOperationId?: string,
    skillMentions?: SkillMentionBatch,
  ): Promise<SentUserMessage> {
    return this.turn.sendContent(id, content, clientOperationId, skillMentions)
  }

  async steerQueuedMessage(id: string, uuid: string): Promise<boolean> {
    return this.turn.steerQueuedMessage(id, uuid)
  }

  async interrupt(id: string, opts?: { cancelQueued?: boolean; skipTeamIdleFlush?: boolean }): Promise<number> {
    return this.turn.interrupt(id, opts)
  }

  async withdrawQueuedMessage(id: string, uuid: string): Promise<number> {
    return this.turn.withdrawQueuedMessage(id, uuid)
  }

  // Usage / compaction facade (delegates to SessionUsageCompactionCoordinator)

  async contextUsage(id: string) {
    return this.usageCompaction.contextUsage(id)
  }

  async contextUsageRaw(id: string, opts?: { includePrompt?: boolean }) {
    return this.usageCompaction.contextUsageRaw(id, opts)
  }

  async contextUsagePart(id: string, ref: unknown) {
    return this.usageCompaction.contextUsagePart(id, ref)
  }

  async usage(id: string) {
    return this.usageCompaction.usage(id)
  }

  async sessionStats(id: string): Promise<SessionStats | null> {
    return this.usageCompaction.sessionStats(id)
  }

  refreshSessionStats(id: string): void {
    this.usageCompaction.refreshSessionStats(id)
  }

  recordAuxUsage(id: string, caller: UsageAuxCaller, usage: UsageAuxReading, model: string): void {
    this.usageCompaction.recordAuxUsage(id, caller, usage, model)
  }

  ensureContextUsageSeed(id: string): void {
    this.usageCompaction.ensureContextUsageSeed(id)
  }

  getCachedContextUsage(id: string): import('./session-pump.js').LiteContextUsage | null {
    return this.usageCompaction.getCachedContextUsage(id)
  }

  async compact(id: string, opts?: { handoff?: boolean }): Promise<SessionInfo> {
    return this.usageCompaction.compact(id, opts)
  }

  cancelHandoff(id: string): boolean {
    return this.usageCompaction.cancelHandoff(id)
  }

  private loadSidecarImageContent(id: string): Promise<Map<string, unknown[]>> {
    return this.transcript.loadSidecarImageContent(id)
  }

  private assertTranscriptMutable(id: string): void {
    this.transcript.assertTranscriptMutable(id)
  }

  private assertRebuildAdmission(id: string): void {
    this.transcript.assertRebuildAdmission(id)
  }

  private async assertRebuildAdmissionDurable(id: string): Promise<void> {
    await this.transcript.assertRebuildAdmissionDurable(id)
  }

  // ── Transcript facade (delegates to SessionTranscriptCoordinator) ──

  async retryTranscriptReconcile(id: string): Promise<{ generation: number; headSeq: number; degraded: boolean }> {
    return this.transcript.retryTranscriptReconcile(id)
  }

  transcriptRequiresOrderedRebase(id: string): boolean {
    return this.transcript.transcriptRequiresOrderedRebase(id)
  }

  async whenTranscriptReconciled(id: string): Promise<void> {
    await this.transcript.whenTranscriptReconciled(id)
  }

  isRebuildPending(id: string): boolean {
    return this.transcript.isRebuildPending(id)
  }

  async beginTranscriptRebuild(id: string, op: PendingOperation): Promise<void> {
    await this.transcript.beginTranscriptRebuild(id, op)
  }

  async abortTranscriptRebuild(id: string, outcome: 'cancelled' | 'failed'): Promise<void> {
    await this.transcript.abortTranscriptRebuild(id, outcome)
  }

  schedulePendingRebuilds(id: string): void {
    this.transcript.schedulePendingRebuilds(id)
  }

  async deferRebuild(id: string): Promise<{ deferred: boolean; pendingOperationCount: number }> {
    return this.transcript.deferRebuild(id)
  }

  private queuedStatusFrames(id: string): WsMessageQueued[] {
    return this.transcript.queuedStatusFrames(id)
  }

  async getTranscriptWindow(id: string, before?: number, limit = 200): Promise<TranscriptWindow & { totalCount: number; degraded: boolean; rebuildBlocked?: 'client-upgrade-required' }> {
    return this.transcript.getTranscriptWindow(id, before, limit)
  }

  async getTranscriptWindowAround(
    id: string,
    seq: number,
    beforeCount: number,
    afterCount: number,
  ): Promise<(TranscriptWindow & { totalCount: number; hasNewer: boolean }) | null> {
    return this.transcript.getTranscriptWindowAround(id, seq, beforeCount, afterCount)
  }

  async getTranscriptWindowAfter(
    id: string,
    afterSeq: number,
    limit: number,
  ): Promise<{ generation: number; headSeq: number; totalCount: number; messages: SeqMessage[] }> {
    return this.transcript.getTranscriptWindowAfter(id, afterSeq, limit)
  }

  async getSessionOutline(id: string): Promise<SessionOutlineSnapshot> {
    return this.transcript.getSessionOutline(id)
  }

  async isTranscriptDegraded(id: string): Promise<boolean> {
    return this.transcript.isTranscriptDegraded(id)
  }

  async transcriptTombstoneEpoch(id: string): Promise<number> {
    return this.transcript.transcriptTombstoneEpoch(id)
  }

  async transcriptSeqOfUuid(id: string, uuid: string): Promise<number | undefined> {
    return this.transcript.transcriptSeqOfUuid(id, uuid)
  }

  transcriptHead(id: string): { generation: number; headSeq: number } | null {
    return this.transcript.transcriptHead(id)
  }

  transcriptEpochs(id: string): { tombstoneEpoch: number; rebaseEpoch: number; clearEpoch: number; lastFullResetGeneration?: number } {
    return this.transcript.transcriptEpochs(id)
  }

  async evictTranscript(id: string, uuids: string[]): Promise<number[]> {
    return this.transcript.evictTranscript(id, uuids)
  }

  transcriptSeqOf(_sessionId: string, message: object): number | undefined {
    return this.transcript.transcriptSeqOf(_sessionId, message)
  }

  transcriptFrameMetaOf(_sessionId: string, message: object): { seq: number; generation: number } | undefined {
    return this.transcript.transcriptFrameMetaOf(_sessionId, message)
  }

  /** Push a synthetic system/error notice to a session's live subscribers.
   *  Ephemeral — NOT entered into the history ring (so it doesn't survive
   *  replay/refresh); used for transient lifecycle notices (e.g. a failed
   *  auto-resume's undelivered input). Centralized so the frame shape can't
   *  drift across call sites. */
  private broadcastSystemNotice(session: Session, text: string): void {
    const msg: SDKMessage = {
      type: 'system',
      subtype: 'error',
      error: text,
      uuid: randomUUID(),
      session_id: session.meta.id,
      receivedAt: Date.now(),
    } as unknown as SDKMessage
    for (const sub of session.runtime.channels.subscribers.values()) {
      try { sub.push(msg) } catch { /* subscriber dead — skip */ }
    }
  }

  /** Write the current in-memory state of a session into the persistence
   *  store and broadcast an update to global subscribers. No-op when no
   *  store is configured. Debounced on the store side so calling this on
   *  every tiny state change is fine. */
  private persist(s: Session): void {
    // Guard against concurrent unload(): if the session was removed from
    // the map between the initial running check and here, persisting would
    // overwrite the terminal state written by unload(). Same guard pattern
    // used in pushToSession() and cleanupPump.
    if (!this.sessions.has(s.meta.id)) return
    this.writeStore(s)
    this.broadcastGlobal({ kind: 'update', session: this.info(s) })
  }

  /** Mutate s.meta without persisting or broadcasting. Used when several
   *  fields change together or a setter has not finished its SDK step yet. */
  private patchMeta(s: Session, patch: SessionMetaPatch): void {
    patchSessionMeta(s.meta, patch)
  }

  /** Stamp lastActivityAt without persisting (callers keep persist timing). */
  private touchMeta(s: Session): void {
    touchSessionMeta(s.meta)
  }

  /** Single persisted-metadata write gateway: patch s.meta, stamp activity by
   *  default, persist + broadcast, and return the fresh SessionInfo. */
  private updateMeta(
    s: Session,
    patch: SessionMetaPatch,
    opts: { touchActivity?: boolean } = {},
  ): SessionInfo {
    patchSessionMeta(s.meta, patch)
    if (opts.touchActivity !== false) touchSessionMeta(s.meta)
    this.persist(s)
    return this.info(s)
  }

  /** Flush any pending debounced session-meta writes to disk. Used by the
   *  reset route to ensure deletions are persisted before responding —
   *  without this, a crash within the debounce window silently loses the
   *  reset (sessions reappear on restart). */
  async flushStore(): Promise<void> {
    await this.store?.flush()
  }

  /** Write a session's metadata to the persistence store without
   *  broadcasting on the global channel. Use from spawn() so the
   *  subsequent `created` event is the only thing the frontend sees for
   *  a brand-new session — if we also sent an `update` the client can't
   *  tell which arrives first, which races with the optimistic POST
   *  response and produces duplicate cards. */
  private writeStore(s: Session): void {
    if (!this.store || this.deferredPublications.has(s.meta.id)) return
    // Both rings count — parity with the old single mixed ring. The
    // field-by-field projection lives in session-meta.ts (`toSessionMeta`),
    // which is compile-time checked to cover every `SessionMeta` key.
    const messageCount = s.runtime.transcript.history.length + s.runtime.transcript.subagentHistory.length
    this.store.upsert(checkpointSessionMeta(s.meta, messageCount))
  }

  private broadcastGlobal(ev: GlobalSessionEvent): void {
    const sessionId = 'session' in ev
      ? ev.session.id
      : 'sessionId' in ev
        ? ev.sessionId
        : 'id' in ev
          ? ev.id
          : undefined
    if (sessionId && this.deferredPublications.has(sessionId)) return
    for (const sub of this.globalSubscribers.values()) sub.push(ev)
  }

  /** Subscribe to global session list changes. The returned iterable emits
   *  {kind:update,session} on every persist() call and {kind:removed,id} on
   *  delete(). Intended for a single fan-out endpoint that replaces
   *  periodic GET /sessions polling. */
  subscribeGlobal(): {
    iterable: AsyncIterable<GlobalSessionEvent>
    snapshot: SessionInfo[]
    unsubscribe: () => void
  } {
    const subId = randomUUID()
    const sub = createAsyncSubscription<GlobalSessionEvent>(() => {
      this.globalSubscribers.delete(subId)
    })
    const globalSub: GlobalSubscriber = { id: subId, push: sub.push, end: sub.end }
    this.globalSubscribers.set(subId, globalSub)

    return {
      iterable: sub.iterable,
      snapshot: this.list(),
      unsubscribe: () => {
        sub.end()
        this.globalSubscribers.delete(subId)
      },
    }
  }

  /** Subscribe the connection to dev-only `client-debug-request` frames.
   *  Global (not per-session); no snapshot — requests are one-shot and
   *  broadcast live only. See the clientDebugSubscribers field doc for why
   *  this is not the global session-list channel. */
  subscribeClientDebug(): {
    iterable: AsyncIterable<WsClientDebugRequest>
    unsubscribe: () => void
  } {
    const subId = randomUUID()
    const sub = createAsyncSubscription<WsClientDebugRequest>(() => {
      this.clientDebugSubscribers.delete(subId)
    })
    this.clientDebugSubscribers.set(subId, sub)
    return {
      iterable: sub.iterable,
      unsubscribe: () => {
        sub.end()
        this.clientDebugSubscribers.delete(subId)
      },
    }
  }

  /** The start-as custom agent name to carry onto a re-spawn (resume/fork),
   *  or undefined. A session is only re-spun in the same persona while its
   *  def still exists AND is enabled in the current store; otherwise the
   *  agent is dropped (with a warning) so the session re-spawns as a normal
   *  session rather than resurrecting a persona the user deleted/disabled. */
  private effectiveStartAsAgent(meta: { agent?: string } | undefined, what: string, id: string): string | undefined {
    if (!meta?.agent) return undefined
    if (this.agentStore?.get(meta.agent)?.enabled === true) return meta.agent
    log.warn(`[${id}] start-as agent "${meta.agent}" no longer enabled/defined ${what}; ${what}ing as a normal session`)
    return undefined
  }

  /** Create a brand-new session and start pumping.
   *
   *  For resume, use `resume()` instead — this path always allocates a
   *  fresh UUID and won't wire up SDK `resume`. */
  create(opts: Options & { provider?: string }, customEnv?: Record<string, string>, joinGroupOf?: string, evictingSource?: boolean): Promise<SessionInfo> {
    return this.lifecycle.create(opts, customEnv, joinGroupOf, evictingSource)
  }

  /** Resume a previously-persisted session. The SDK loads conversation
   *  history from its own on-disk log (~/.claude/projects/...) using the
   *  session id. Returns the info for the freshly-spawned Query.
   *
   *  Behaviour:
   *  - If the session is already live in memory, returns its current info
   *    (idempotent — reconnecting from two tabs doesn't spawn twice).
   *  - If the session is in the persistence index and not terminated,
   *    spawns a new Query with `options.resume = id` and reuses the id.
   *  - Refuses to resume terminated sessions; the SDK can't continue past
   *    a `result` message anyway.
   */
  resume(id: string, opts?: { permissionMode?: SdkAgentPermissionMode; allowAdopt?: boolean }): Promise<SessionInfo> {
    return this.lifecycle.resume(id, opts)
  }

  /** Respawn a FRESH conversation on an existing session id, discarding any
   *  prior turn-less state. Used by resume() when the session has no SDK
   *  transcript AND never completed a turn — e.g. one that only ran local
   *  `!` commands (whose output never entered the SDK input, so no turn /
   *  result / transcript was ever written). Mirrors clear()'s respawn, but
   *  operates on a DORMANT session (no live Query to tear down first).
   *
   *  Reuses the id, cwd, model, permissionMode, betas, effort, and hooks so
   *  the user keeps the same sidebar entry / grouping; starts a brand-new
   *  SDK conversation under that id (no `resume:`). The prior `!` output is
   *  gone regardless — it lived only in the in-memory ring, already lost at
   *  dormancy. */
  respawnFresh(id: string, meta: SessionMeta): Promise<SessionInfo> {
    return this.lifecycle.respawnFresh(id, meta)
  }

  /** Adopt a session that exists on disk but isn't in our store — i.e. one
   *  the `claude` CLI created directly. Reads the transcript metadata via
   *  the OWNING provider's `getSessionInfo(id)` (no `dir`, so the SDK scans
   *  every project dir, matching its own resume-by-id fallback) and
   *  synthesises a SessionMeta that the normal resume path can consume.
   *
   *  The owner is whichever provider actually has the transcript on disk,
   *  NOT the host default: a native-default host must still adopt the
   *  CLI-created sessions the /resume picker surfaces (native's getSessionInfo
   *  only sees native logs). Every provider that reads disk transcripts is probed,
   *  default first so an id both providers claim resolves deterministically.
   *
   *  `lastTurnAt` is set to the transcript's `lastModified` (a non-null
   *  value): the file's very existence proves at least one `result` landed,
   *  so the downstream `!meta.lastTurnAt` "no_data" guard must pass. Returns
   *  null when no transcript exists, so the caller falls through to 404. */
  adoptDiskSession(id: string): Promise<SessionMeta | undefined> {
    return this.lifecycle.adoptDiskSession(id)
  }

  /** Lazy adopt-on-resume entry point. The format work belongs to an active
   *  `adoptOnResume` transcript-importer plugin; the host only applies the
   *  native-credential gate, publishes through the atomic writer, and flips
   *  the meta. With the plugin disabled/absent, no candidate is found and the
   *  session stays on its CLI transcript (bytes untouched). */
  adoptToNativeIfPossible(meta: SessionMeta): Promise<SessionMeta> {
    return this.lifecycle.adoptToNativeIfPossible(meta)
  }

  /** Adoption/publish is positive ground truth that a resumable transcript now
   *  exists. Clear the stale transcript_missing tombstone so the session leaves
   *  the dimmed "ended" state instead of remaining dead after a successful heal. */
  private clearTranscriptMissingTermination(meta: SessionMeta): SessionMeta {
    if (!meta.terminated || meta.terminatedReason !== 'transcript_missing') return meta
    return { ...meta, terminated: false, terminatedReason: undefined }
  }

  /** Probe the SDK's on-disk transcript for a session.
   *
   *  `lastTurnAt` only proves *we once observed a `result` for this id in
   *  this process*. It does NOT prove the SDK's `~/.claude/projects/<dir>/
   *  <id>.jsonl` is still on disk — the user could have deleted the file,
   *  switched machines via a synced sessions.json, etc. Both `fork()` and
   *  `resume()` will hand the SDK a `resume: id` and watch the CLI
   *  subprocess error out with "No conversation found with session ID:
   *  <uuid>" the moment the file is missing.
   *
   *  `getSessionInfo({ dir })` reads exactly the file the CLI would, so
   *  this is the authoritative probe — no need to recreate the SDK's
   *  cwd-encoding ourselves. When `dir` is omitted the SDK scans every
   *  project directory, which matches the CLI's own resume-by-id
   *  fallback. Returns false on any error (file missing, permission
   *  denied, etc.) so callers can refuse the operation uniformly. */
  private async hasSdkTranscript(meta: { id: string; cwd?: string; provider?: string }): Promise<boolean> {
    const providerName = meta.provider ?? this.defaultProvider
    const provider = this.providers.get(providerName)
    if (!provider.hasTranscript) return true
    try {
      const hasTranscript = await provider.hasTranscript(meta as SessionMeta)
      if (!hasTranscript) {
        // Distinguish "file genuinely missing" (info===undefined) from
        // "SDK threw" (caught below). The former is the common case
        // (user/tool deleted the jsonl); the latter is interesting
        // because it means the SDK itself misbehaved and we want a
        // breadcrumb to chase it. Including cwd helps because the SDK
        // encodes the cwd into the on-disk path, so a wrong cwd is the
        // first thing to check next time.
        log.warn(
          `[session ${meta.id}] hasSdkTranscript: getSessionInfo returned undefined ` +
          `(cwd=${meta.cwd ?? '<none>'}) - jsonl is missing on disk`,
        )
      }
      return hasTranscript
    } catch (err) {
      log.warn(
        `[session ${meta.id}] hasSdkTranscript(${providerName}) threw ` +
        `(cwd=${meta.cwd ?? '<none>'}):`,
        err,
      )
      return false
    }
  }

  /** Mark a persisted session as terminated due to a missing SDK
   *  transcript and broadcast the update. Used by `fork()` and
   *  `resume()` when the on-disk jsonl has gone away under our feet.
   *  `caller` is "fork" or "resume" so post-mortem log greps can tell
   *  which path tripped. */
  private markTranscriptMissing(meta: SessionMeta, caller: 'fork' | 'resume'): void {
    if (this.deletion.isTombstoned(meta.id)) return
    log.warn(
      `[session ${meta.id}] marking terminated:transcript_missing via ${caller} ` +
      `(cwd=${meta.cwd ?? '<none>'}, lastTurnAt=${meta.lastTurnAt ?? 'none'}, ` +
      `messageCount=${meta.messageCount})`,
    )
    const mark: Pick<SessionMeta, 'terminated' | 'terminatedReason'> = {
      terminated: true,
      terminatedReason: 'transcript_missing',
    }
    // Field-scoped patch of the CURRENT entry, so a meta snapshot the caller
    // took before its transcript probe can't revert a concurrent write. A
    // session with no store entry (caller-built fallback meta) is inserted
    // whole, as before.
    let next = this.store?.patch(meta.id, mark)
    if (!next) {
      next = { ...meta, ...mark }
      this.store?.upsert(next)
    }
    this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(next) })
  }

  /** Fork a session: spawn a new session whose transcript is initialised
   *  from the source session's on-disk log, but which gets a fresh UUID
   *  so future turns diverge. Implemented via SDK's `options.resume` +
   *  `forkSession: true`. Uses the source's cwd/model/permissionMode by
   *  default; the title is suffixed " (fork)" so sidebars can tell the
   *  two apart at a glance.
   *
   *  Source can be live OR dormant — we pull metadata from memory first,
   *  persistence second. Terminated sessions can still be forked (their
   *  transcript lives in ~/.claude/projects/ regardless).
   *
   *  Refuses to fork a source whose SDK hasn't completed a turn yet: the
   *  SDK only writes ~/.claude/projects/<cwd>/<id>.jsonl after the first
   *  `result` message, so forking earlier fails with `No conversation
   *  found with session ID: <uuid>` from the CLI. `lastTurnAt` is our
   *  ground-truth signal (set only by the pump on a real `result`). */
  async fork(id: string, opts?: ForkOpts): Promise<SessionInfo> {
    return this.forkDiscard.fork(id, opts)
  }

  /** Discard every message AFTER a given assistant message, keeping that
   *  turn and everything before it. Implemented as a fork from the anchor
   *  (`resumeSessionAt` is inclusive — the anchor message is kept) followed
   *  by a clear-style X→Y swap: the source X is removed from the sidebar
   *  (unloaded, `removed` broadcast) and Y replaces it in the panel. The
   *  source transcript is left on disk by default (recoverable via
   *  `/resume`); pass `deleteOriginal: true` to also unlink X's jsonl.
   *
   *  `composeCutSeed` below is shared with the turn-tail "Fork from here"
   *  button: both cut the client-visible pre-seed at a `resumeSessionAt`
   *  anchor so the fork's transcript matches the provider's model prefix.
   *
   *  `fromAssistantUuid` MUST be the uuid of a successfully-completed turn's
   *  LAST main-thread assistant message (a "turn anchor"). Any other uuid
   *  (a user prompt, a mid-turn assistant frame, a failed turn) would cut
   *  mid-turn and orphan tool_use↔tool_result pairs — refused with 400.
   *  Anchors are persisted by the pump on every `result.subtype==='success'`
   *  (see turn-anchor-store); we look the supplied uuid up there.
   *
   *  Y inherits X's turn-anchor sidecar truncated to the cut point, so a
   *  later discard on Y can still cut at any earlier turn (the feature
   *  composes — repeated discards walk back through history). */
  async discard(
    id: string,
    fromAssistantUuid: string,
    opts?: { deleteOriginal?: boolean },
  ): Promise<SessionInfo> {
    return this.forkDiscard.discard(id, fromAssistantUuid, opts)
  }

  /** List the legal "discard from here" cut points for a session — each
   *  successfully-completed turn's last assistant message, with a short
   *  preview of that reply. Drives the client's right-click menu: an
   *  assistant message is a legal cut point iff its uuid is in this list.
   *
   *  Preview is the first ~80 chars of the assistant reply's first text
   *  block; falls back to a tool-use label or the uuid prefix when there's
   *  no text (e.g. a pure tool_use reply). */
  async listDiscardAnchors(id: string): Promise<{
    anchors: Array<{ uuid: string; completedAt: number; preview: string }>
  }> {
    return this.cut.listDiscardAnchors(id)
  }


  /** Shared spawn path for create(), resume(), and fork(). */
  spawn(id: string, opts: Options & { provider?: string }, customEnv?: Record<string, string>, historySeed?: SDKMessage[], skillOverride?: SessionSkillOverride, prefs?: { showPinnedUserMessage?: boolean; autoRecap?: boolean; transcriptDetail?: TranscriptDetailMode; appToolsGit?: boolean; firstPartyTools?: Record<string, boolean | null>; pinned?: boolean }, joinGroupOf?: string, evictingSource?: boolean, promptUuids?: PromptUuidEntry[], replacesSource?: boolean, toolProfile?: SessionToolProfile, preserveBaseSkillPolicy = false, deferPublication = false): SessionInfo {
    return this.lifecycle.spawn(id, opts, customEnv, historySeed, skillOverride, prefs, joinGroupOf, evictingSource, promptUuids, replacesSource, toolProfile, preserveBaseSkillPolicy, deferPublication)
  }

  /** Background in-flight foreground tasks (Bash commands + subagents) —
   *  the CLI's Ctrl+B semantics. Resolves false when the SDK reports there
   *  was nothing to background. */
  async backgroundTasks(id: string, toolUseId?: string): Promise<boolean> {
    return this.taskWork.backgroundTasks(id, toolUseId)
  }

  /** Live stdout/stderr tail of one background shell / monitor run. A refused
   *  subscribe carries its cause (dormant session, provider without a byte
   *  lane, or a run record the provider no longer holds — a restart); unknown
   *  session ids throw 404. */
  subscribeTaskOutput(id: string, taskId: string): TaskOutputStreamResult {
    return this.taskWork.subscribeTaskOutput(id, taskId)
  }

  /** Stop a running background task by id. The SDK emits a
   *  task_notification (status 'stopped') that folds the task state. */
  async stopTask(id: string, taskId: string): Promise<void> {
    return this.taskWork.stopTask(id, taskId)
  }

  /** `!` bash mode — run a shell command directly in the session's cwd.
   *
   *  Two sharing modes (Option D):
   *  - `share: false` (`!cmd`) — LOCAL ONLY. The result is broadcast to the
   *    client (so the user sees it in the transcript) but is NOT pushed into
   *    the SDK input queue. Zero model round-trips, zero spurious turns.
   *    The model never sees this command's output. This is the default and
   *    matches `!` mode's design intent: run a command without consuming the
   *    model.
   *  - `share: true` (`!!cmd`) — SHARE WITH MODEL. The result is injected
   *    via dispatchUserMessage so the model sees it on the next turn. This
   *    triggers a real model turn (the model will respond to the command
   *    output), which is the user's explicit intent with `!!`.
   *
   *  Why not inject-then-interrupt (Option C): on slow API backends the
   *  interrupt resolves before the in-flight API request is actually
   *  cancelled, so the spurious turn leaks ~TTFW later. Local-only avoids
   *  the race entirely.
   *
   *  The command runs UNSANDBOXED in the user's shell (pipes/redirects/globs
   *  work). The route-level `confirm` gate is the guardrail, not this method. */
  async execInSession(
    id: string,
    command: string,
    opts: { onProgress?: (line: string) => void; share?: boolean } = {},
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    interrupted: boolean
    truncated: boolean
    message: SDKUserMessage
  }> {
    return this.exec.execInSession(id, command, opts)
  }

  /** Force-stop the current in-flight `!`/`!!` command (SIGKILL the child),
   *  like Ctrl+C in a terminal. No-op when no command is running on the
   *  session — mirroring interrupt()'s tolerance for "nothing to stop".
   *  Aborting fires execCommand's onAbort → finish({interrupted:true}); the
   *  still-running execInSession then completes normally and injects the
   *  interrupted result as a <bash-exit interrupted="true"> message, so the
   *  client needs no special handling. */
  abortExec(id: string): void {
    this.exec.abortExec(id)
  }

  // --- embedded terminal facade ---------------------------------------------
  //
  // Every public op works on live AND dormant sessions: the service resolves
  // from the live map or the persisted meta (never requireLive/requireRunnable
  // — a dormant session's terminal must not spawn a Query). The slot owns the
  // shell, the headless screen and its persistence; the service owns the
  // channel fan-out, and the manager projects the lifecycle fact.

  /** Broadcast a session-update carrying the current terminalRunning fact.
   *  Terminal transitions (spawn / exit / close / dispose) are lifecycle
   *  events — one broadcast each, never per output chunk. Works for dormant
   *  sessions too (terminal ops never require a live Query): the projection
   *  comes from the live map or the persisted meta, same as list(). */
  private broadcastTerminalLifecycle(id: string): void {
    const live = this.sessions.get(id)
    if (live) {
      this.broadcastGlobal({ kind: 'update', session: this.info(live) })
      return
    }
    const meta = this.store?.get(id)
    if (meta) this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(meta) })
  }

  /** Spawn the session's shell (idle/exited) or attach to the live one
   *  (running — idempotent, no second spawn). Works on dormant sessions. */
  terminalCreate(id: string, cols: number, rows: number): TerminalSnapshot {
    return this.terminalService.terminalCreate(id, cols, rows)
  }

  /** Raw keystroke/paste data for the live generation (stale/dead → 409). */
  terminalInput(id: string, terminalId: string, data: string): void {
    this.terminalService.terminalInput(id, terminalId, data)
  }

  /** Resize the live shell and its headless screen (stale/dead → 409). */
  terminalResize(id: string, terminalId: string, cols: number, rows: number): void {
    this.terminalService.terminalResize(id, terminalId, cols, rows)
  }

  /** Explicit close: kill the tree, remove the persisted screen, idle. */
  terminalClose(id: string): void {
    this.terminalService.terminalClose(id)
  }

  /** The current attach/resync seed (serialized screen + generation + seq). */
  terminalSnapshot(id: string): TerminalSnapshot {
    return this.terminalService.terminalSnapshot(id)
  }

  /** Per-session terminal-channel subscription. Mirrors
   *  subscribePromptSuggestion's shape: null when the session is unknown,
   *  the current snapshot alongside the live iterable. Materializes the slot
   *  so a dormant session's persisted screen seeds the snapshot (restart
   *  restore) before any create. Each subscriber gets its own pushable. */
  subscribeTerminal(id: string): {
    iterable: AsyncIterable<TerminalChannelFrame>
    snapshot: TerminalSnapshot | null
    unsubscribe: () => void
  } | null {
    return this.terminalService.subscribeTerminal(id)
  }

  clear(id: string, opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] }): Promise<SessionInfo> {
    return this.lifecycle.clear(id, opts)
  }

  /** Put a live, idle session into dormant state to release its resources
   *  (SDK subprocess, pump task, WS subscriber queues, pending-permission
   *  map, git-broadcast timer, background-subagent watchers) WITHOUT deleting
   *  it. The on-disk metadata + transcript are kept, so `resume(id)` brings
   *  the session back. This is the user-facing "sleep" entry point — the
   *  reversible counterpart to `delete()` (which terminates + removes the
   *  store entry).
   *
   *  Reuses the private `unload()` dormant path verbatim; the only added
   *  logic is the idle guard. `phaseOf` returns `'working'` for `clearing`,
   *  `handoffAbort` (an in-flight /handoff summarize), `pendingTurns > 0`,
   *  `queueDepth > 0`, `pending.size > 0`, a live background-subagent
   *  watcher, and a running embedded terminal, so a single `!== 'idle'` check
   *  rejects every mid-turn race (in-flight turn, queued input, unanswered
   *  permission prompt, still-running async subagent, handoff summarize, live
   *  shell) — sleeping any of those would drop an in-flight assistant
   *  response, strand a permission awaiter, abandon a background subagent's
   *  completion watcher, or silently kill the user's shell (an ssh session
   *  is never silently killed by sleep — close the terminal first).
   *  Terminated sessions fail `requireLive` (410); already-dormant sessions
   *  aren't in the live map, so `requireLive` → `require` throws 404. */
  async sleep(id: string): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (this.phaseOf(s) !== 'idle') {
        // The parent turn may have already finished while a background
        // subagent — or the embedded terminal — is still running; blame the
        // real blocker, not the turn.
        const terminalRunning = this.terminalService.isRunning(id)
        const hasBackgroundSubagent = this.taskWork.backgroundSubagentCount(s) > 0
        throw new HttpError(
          409,
          terminalRunning
            ? `session ${id} has a running terminal — close it before sleeping`
            : hasBackgroundSubagent
              ? `session ${id} has a background subagent still running — wait for it to finish before sleeping`
              : `session ${id} is working — wait for the turn to finish before sleeping`,
        )
      }
      log.info(`[session ${id}] sleep: unloading to dormant (releasing SDK subprocess + subscribers)`)
      // Mark the session as deliberately-slept BEFORE unload persists it, so
      // the flag survives a server restart and the client can distinguish
      // this from a passive restart/crash dormant state (and skip auto-resume
      // paths). Cleared on the next spawn() (resume / fresh).
      this.patchMeta(s, { slept: true })
      await this.unload(id) // no opts => dormant, not terminated; keep store + transcript
      // Read the info off the (now-detached) session object directly rather
      // than this.get(id): `s` is the ground truth we just unloaded, and this
      // avoids a store lookup (and works even when no store is configured).
      return this.info(s)
    })
  }

  /** Switch the MAIN-THREAD agent (persona) on a live session. `name` must
   *  name an enabled AgentDefinitionStore entry; `null` clears the agent so
   *  the main thread runs plain.
   *
   *  Forwarded as `applyFlagSettings({ agent })` — the flag-settings layer,
   *  which probe-verified (CLI 2.1.270) applies the definition's system
   *  prompt, model AND tool restrictions to the main thread mid-session, and
   *  wins over the spawn-time `Options.agent`. The switch takes effect on the
   *  next turn; the in-flight one (if any) finishes under the old persona.
   *
   *  Four things worth knowing:
   *
   *  1. Unlike fastMode / effortLevel, this needs no post-spawn replay call.
   *     `agent` is a real `Options` field, so persisting it is what carries
   *     the persona forward — but each re-spawn builder still has to pass it
   *     through `effectiveStartAsAgent` itself (doResume, respawnFresh, fork,
   *     clear, respawnInPlace all do). Note respawnInPlace gets it via
   *     `createSession`'s top-level `agent` argument, NOT via
   *     `buildResumeOpts`, which carries no `agent` field.
   *  2. `null` means NO agent, not "revert to the create-time agent" —
   *     probe-verified: clearing the flag drops to the session's base model
   *     and full tool set rather than resurrecting `Options.agent`. Persisting
   *     `undefined` keeps re-spawns consistent with that.
   *  3. The store check here is not the only gate. `Options.agents` is
   *     injected once per spawn (injectAgentDefinitions) with no dynamic
   *     equivalent of setMcpServers, so a definition CREATED after this
   *     session spawned passes the store check but the live CLI can't resolve
   *     it — probe-verified, the CLI rejects with `Agent "x" not found`.
   *     Because applyFlagSettingAndPersist awaits the SDK before mutating,
   *     that surfaces as an error and `s.agent` is left alone; we never
   *     persist a persona the CLI didn't take. Such a definition becomes
   *     usable after the session re-spawns. Same caveat for an EDITED
   *     definition: the switch applies the spawn-time copy.
   *  4. For Claude, `s.model` is deliberately left alone even though the
   *     persona pins the model CLI-side: it is the base model a respawn starts
   *     from and clearing returns to. Native instead exposes the provider's
   *     next-turn effective model here through syncEffectiveSettings, while
   *     its durable session/agent snapshots retain the base independently.
   *     The ContextBar still reports the actual per-turn model.
   *
   *  No capability gate: `applyFlagSettings` on the handle is the only
   *  prerequisite. Deliberately NOT
   *  gated on `supportsAgents`, whose meaning is "can enumerate agents", not
   *  "can switch the main-thread one". */
  async setAgent(id: string, name: string | null): Promise<SessionInfo> {
    return this.control.setAgent(id, name)
  }

  /** Switch the session's model. `effort` is the optional reasoning level to
   *  land WITH the switch (the picker's model+effort commit): it is validated
   *  against the TARGET model's resolved levels BEFORE the provider is
   *  touched, so a bad level leaves the session unchanged; `null` clears any
   *  explicit level (the target model's default then applies); `undefined`
   *  keeps the existing clear-on-switch rule (a route change drops the old
   *  model's explicit effort). */
  async setModel(id: string, model?: string, effort?: ReasoningEffortId | null): Promise<SessionInfo> {
    return this.control.setModel(id, model, effort)
  }



  /** Sessions whose spawn-time model settings DIFFER from the ones `next`
   *  produces — the honest "not applied yet" set.
   *
   *  Four deliberate choices:
   *  - compared per session on the model it actually sends, so a profile-wide
   *    declaration for a model no session uses is not "pending";
   *  - capabilities are compared RESOLVED (`sameCapabilities`), so declaring
   *    the catalog's own values (or saving an unrelated field) reports nothing;
   *  - context windows are compared as the per-route OVERRIDE. The effective
   *    window can also come from endpoint discovery, which is synchronous-only
   *    in the resolver; an added/changed override is still a real config
   *    difference the respawn must pick up, and both-absent means no change;
   *  - `s.spawnProfile` is the authority rather than a fresh config lookup: a
   *    deferred pin has already moved `profileId` while the process still runs
   *    the spawn-time profile object, which is exactly what the chips, the
   *    wire gate and the context bar resolve.
   *
   *  Pure read: no projection, no persist, no broadcast, no lock. */
  pendingSessionsOnProfile(profileId: string, next: ProviderProfile): string[] {
    return this.control.pendingSessionsOnProfile(profileId, next)
  }

  /** Apply saved model settings by respawning the sessions that are behind.
   *
   *  Busy sessions get their OWN bucket instead of being counted as restarted:
   *  `restart()` returns early while a turn is in flight, and nothing queues a
   *  later attempt — reporting them as applied would be a lie the UI cannot
   *  repair. They stay pending until the user asks again. */
  async restartSessions(ids: readonly string[]): Promise<{
    restarted: string[]
    busy: string[]
    skipped: string[]
  }> {
    return this.control.restartSessions(ids)
  }

  /** Pin a session to a provider profile. The pin and the profile's default
   *  model are SPAWN-BOUNDARY state: both land on session state and persist
   *  immediately, and (when apply==='now' and the session is idle) restart()
   *  respawns the Query under the new profile's env + model so the new
   *  credentials take effect immediately. `deferred` only persists — both
   *  apply on the next respawn. The nested restart re-enters the op lock.
   *
   *  Deliberately NO live setModel control request: the running CLI still
   *  holds the OLD profile's credentials, so a live switch would be validated
   *  against the old endpoint — a quota-exhausted (429) or cross-provider
   *  ("Model not found") refusal aborted the whole call BEFORE the restart
   *  that swaps credentials could run, blocking the very escape path this
   *  feature exists for (field-observed). respawnInPlace feeds
   *  `profile: effectiveProfileFor(s.profileId)` + `model: s.model` to
   *  createSession, so the respawn applies both without the old process. */
  async setProfile(id: string, profileId: string, apply: 'now' | 'deferred' = 'now'): Promise<SessionInfo> {
    return this.control.setProfile(id, profileId, apply)
  }

  /** Restart a live session's Query in-place, preserving the transcript
   *  (same id, `resume: id`). No-op (deferred) while a turn is in flight or a
   *  clear is already driving its own respawn. */
  async restart(id: string): Promise<SessionInfo> {
    return this.control.restart(id)
  }

  /** Relocate a session's workspace (e.g. the project directory was moved).
   *  Dormant and between-process states only: a live Query's subprocess keeps
   *  its original cwd, so a genuinely running session must be slept first —
   *  otherwise metadata and the process silently disagree. A terminated
   *  zombie lingering in the live map is unloaded first so the dormant path
   *  owns the un-kill / re-arm-resume semantics. Clears stale spawn_failed / transcript_missing
   *  state (updating the cwd is how a user recovers from a gone workspace)
   *  and the git anchors (repoRoot / gitStartSha belong to the OLD tree; the
   *  next spawn recaptures them against the new cwd). Worktree isolation is
   *  cleared too (and the snapshot sidecar dropped) — an explicit cwd
   *  re-point invalidates everything anchored to the OLD tree; the
   *  `crw/<id>` branch itself is left behind. */
  async setCwd(id: string, cwd: string): Promise<SessionInfo> {
    return this.control.setCwd(id, cwd)
  }

  /** Replace a session's additional working directories (SDK
   *  `additionalDirectories` / CLI `--add-dir`): the extra roots the file tools
   *  and the permission broker treat as part of the workspace next to the main
   *  cwd. `value` is normalized like the spawn-time intent (absolute, deduped,
   *  `~` expanded, relative to the session cwd); an empty list clears them.
   *
   *  Dormant sessions: the meta is patched and the next resume picks it up. A
   *  live session whose provider can re-point its roots (native) switches in
   *  place between turns; a turn in flight, or a provider without the
   *  capability, answers 409. Under the op lock like setCwd. */
  async setAdditionalDirectories(id: string, value: unknown): Promise<SessionInfo> {
    return this.control.setAdditionalDirectories(id, value)
  }

  /** Rename a session. Accepts both live and dormant sessions (title is
   *  pure UI metadata — no SDK call needed). Empty string / whitespace
   *  clears the title so the UI falls back to the id prefix. Under the op
   *  lock: a rename during a resume waits for it, then applies to the
   *  freshly-spawned live session. */
  async rename(id: string, title: string): Promise<SessionInfo> {
    return this.opLock.run(id, () => {
      const trimmed = title.trim() || undefined
      const live = this.sessions.get(id)
      if (live) {
        this.patchMeta(live, { title: trimmed })
        this.touchMeta(live)
        this.persist(live)
        // Best-effort: mirror the manual title into the provider's on-disk
        // transcript so it survives an external `claude --resume` (which prefers
        // the transcript title over this app's metadata). Fire-and-forget — the
        // metadata rename is authoritative and must not block on a failed write.
        this.deletion.trackTitleWrite(id, () => this.persistTitleToTranscript(live.meta.provider, id, trimmed))
        return this.info(live)
      }
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const meta = this.store.get(id)
      if (!meta) throw new HttpError(404, `session ${id} not found`)
      // Field-scoped patch (not a wholesale upsert of the snapshot above).
      const nextMeta = this.store.patch(id, { title: trimmed, lastActivityAt: Date.now() })!
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      this.deletion.trackTitleWrite(id, () => this.persistTitleToTranscript(meta.provider, id, trimmed))
      return info
    })
  }

  /** Pin or unpin a session in the sidebar. Accepts both live and dormant
   *  sessions (pure UI metadata — no SDK call needed). Deliberately does NOT
   *  touch lastActivityAt: toggling a pin must not reorder the session by
   *  activity. Under the op lock so a pin during a resume applies to the
   *  freshly-spawned live session. */
  async setPinned(id: string, pinned: boolean): Promise<SessionInfo> {
    const value = pinned ? true : undefined
    return this.opLock.run(id, () => {
      const live = this.sessions.get(id)
      if (live) {
        return this.updateMeta(live, { pinned: value }, { touchActivity: false })
      }
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.store.patch(id, { pinned: value })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  /** Best-effort durability: append a custom-title entry to the provider's
   *  on-disk transcript (Provider.renameSession / SDK renameSession) so a
   *  manual retitle survives a resume done outside this app. A blank title
   *  (title cleared) is intentionally NOT written — dropping the custom-title
   *  entry would clobber a transcript title the user may still want. Any
   *  failure is swallowed: the app-level metadata title remains the source of
   *  truth and the rename itself already succeeded. */
  private async persistTitleToTranscript(
    providerName: string | undefined,
    id: string,
    title: string | undefined,
  ): Promise<void> {
    if (!providerName || !title) return
    try {
      const provider = this.providers.get(providerName)
      // Same id-scoped probe as hasTranscript: omit `dir` so a title write
      // after a project move still finds the jsonl under the OLD encoding.
      await provider?.renameSession?.(id, title)
    } catch (err) {
      log.warn(`[session ${id}] renameSession (transcript title) failed; app title kept:`, err)
    }
  }

  async setPermissionMode(id: string, mode: SdkAgentPermissionMode): Promise<SessionInfo> {
    return this.control.setPermissionMode(id, mode)
  }


  getHooks(id: string): { hooks: SessionHooksConfig; runs: HookRunRecord[] } {
    return this.control.getHooks(id)
  }

  async applyHooks(id: string, hooks: SessionHooksConfig): Promise<{ session: SessionInfo; hooks: SessionHooksConfig }> {
    return this.control.applyHooks(id, hooks)
  }

  async getDiagnostics(id: string): Promise<SessionCliDiagnostics> {
    const s = this.require(id)
    const logsDir = this.store ? join(this.store.getDir(), 'logs') : undefined
    const global = defaultConfig.cliDebug ?? false
    const perSession = s.meta.cliDebug
    const [stderrTail, debugLog] = await Promise.all([
      readStderrTail(logsDir, id),
      cliLogInfo(logsDir, id),
    ])
    return {
      cliDebug: { global, perSession, effective: perSession ?? global },
      stderrTail,
      debugLog,
    }
  }

  async setCliDebug(id: string, body: { cliDebug?: boolean | null }): Promise<{
    cliDebug: { global: boolean; perSession?: boolean; effective: boolean }
    note: string
  }> {
    return this.opLock.run(id, () => {
      const s = this.require(id)
      const v = body?.cliDebug
      if (v === undefined) throw new HttpError(400, 'cliDebug (boolean or null) is required')
      this.patchMeta(s, { cliDebug: v === null ? undefined : v })
      this.writeStore(s)
      const global = defaultConfig.cliDebug ?? false
      return {
        cliDebug: { global, perSession: s.meta.cliDebug, effective: s.meta.cliDebug ?? global },
        note: 'applies on the next session start',
      }
    })
  }

  /** Dev-only (`appdebug` client-debug): broadcast one DOM debug op to the
   *  connected browser tabs and await the first tab's answer. Throws when
   *  no tab is connected or the answer is an error / times out — the MCP
   *  tool's `guard` turns that into an `isError` text result. */
  clientDebugRequest(op: ClientDebugOp, params: Record<string, unknown>): Promise<unknown> {
    return this.clientDebugBroker.request(op, params)
  }

  /** Dev-only (`appdebug` client-debug): the answer route's entry — resolve
   *  a pending request by id. False for an unknown / already-answered id
   *  (the first-answer-wins race's losing tab). */
  resolveClientDebug(id: string, answer: ClientDebugAnswer): boolean {
    return this.clientDebugBroker.resolve(id, answer)
  }

  /** Dev-only (`appdebug`): plain-JSON overview of every session — live ones
   *  from their in-memory state, the rest (hibernated, from the store) with
   *  zeroed counters. */
  debugSessions(): DebugSessionSummary[] {
    return this.catalog.debugSessions()
  }

  /** Dev-only (`appdebug`): deep-dive one session. Reads internals that no
   *  other public surface exposes (withdrawnUuids, promptUuids, the task
   *  table) but projects the history ring to routing metadata only.
   *
   *  Resolves live OR dormant: `this.get(id)` is the public live-or-meta
   *  resolver (it throws 404 for an unknown id), while `this.require(id)`
   *  only ever resolves LIVE sessions and would 404 a store-backed one. The
   *  in-memory collections are empty for a dormant session and the four
   *  live-only sections are null — see the detail type. */
  async debugSession(id: string, historyLimit = 30): Promise<DebugSessionDetail> {
    return this.catalog.debugSession(id, historyLimit)
  }


  /** Toggle fast mode for a session. Forwards the intent to the SDK via
   *  applyFlagSettings({ fastMode }) and records it locally so it survives
   *  resume/restart (re-applied on respawn). The SDK reports the actual
   *  runtime state (off/cooldown/on) back through messages, which the pump
   *  parses into s.fastModeState — so we do NOT optimistically set the
   *  runtime state here. */
  async setFastMode(id: string, enabled: boolean): Promise<SessionInfo> {
    return this.control.setFastMode(id, enabled)
  }

  /** Host wiring: the manifest-declared session-settings schema lookup by
   *  plugin id (supplied by AppPluginManager in bootstrap). */
  setPluginSessionSettingsLookup(
    lookup: (pluginId: string) => readonly PluginSessionSettingsContribution[] | null | undefined,
  ): void {
    this.control.setPluginSessionSettingsLookup(lookup)
  }

  /** Host wiring: plugin configuration reader for the memory-provider turn-end
   *  input (`contributes.configuration` effective values). Supplied by
   *  AppPluginManager in bootstrap. */
  setMemoryProviderConfigLookup(
    lookup: (pluginId: string) => Promise<Record<string, unknown>>,
  ): void {
    this.control.setMemoryProviderConfigLookup(lookup)
  }

  /** Effective per-session settings for one plugin (schema defaults overlaid
   *  with the session's explicit values). Host memory-loop adapter input. */
  getEffectivePluginSessionSettings(id: string, pluginId: string): Record<string, unknown> {
    return this.control.getEffectivePluginSessionSettings(id, pluginId)
  }

  /** Raw explicit per-session plugin settings for live or dormant sessions. */
  getPluginSettings(id: string): PluginSessionSettingsMap | undefined {
    return this.control.getPluginSettings(id)
  }

  /** Apply a partial patch to one plugin's per-session settings. Only the keys
   *  present in the patch are touched; `null` clears a key back to the schema
   *  default. Validated against the plugin's declared `sessionSettings`
   *  sections. */
  async setPluginSessionSettings(id: string, pluginId: string, patch: unknown): Promise<SessionInfo> {
    return this.control.setPluginSessionSettings(id, pluginId, patch)
  }

  /** Set per-session UI prefs (pinned-header + auto-recap overrides). Unlike
   *  setFastMode / setEffortLevel these are PURE UI prefs — no
   *  applyFlagSettings round-trip to the SDK. A value of `undefined` clears
   *  the override so the session re-inherits the global default; a boolean
   *  pins it. Persisted so it survives resume / fork / reload. */
  async setPrefs(
    id: string,
    partial: {
      showPinnedUserMessage?: boolean | undefined
      autoRecap?: boolean | undefined
      transcriptDetail?: TranscriptDetailMode | undefined
    },
  ): Promise<SessionInfo> {
    return this.control.setPrefs(id, partial)
  }

  /** Per-session override for the first-party `git-tools` git MCP server
   *  (legacy route — forwards to the generalized setFirstPartyTool, which is
   *  immediate on live sessions). `enabled: null` clears the override so the
   *  session re-inherits the global default. */
  async setAppTools(id: string, enabled: boolean | null): Promise<SessionInfo> {
    return this.setFirstPartyTool(id, APP_TOOLS_SERVER_NAME, enabled)
  }

  /** Set the reasoning effort level for the current model, or null to clear
   *  the explicit choice back to the model default. Validated against the
   *  model's resolved reasoning levels; forwards to the provider through
   *  applyFlagSettings({ effortLevel }) and records it locally so it survives
   *  resume/restart. */
  async setEffortLevel(id: string, level: ReasoningEffortId | null): Promise<SessionInfo> {
    return this.control.setEffortLevel(id, level)
  }

  /** Change extended thinking on a LIVE session. Unlike effort (a Settings
   *  key applied via applyFlagSettings), thinking has NO Settings key — the
   *  SDK's only runtime path is the deprecated-but-functional
   *  Query.setMaxThinkingTokens. The ThinkingSetting → token mapping:
   *    - adaptive  → null (clears any explicit budget; model decides)
   *    - disabled  → 0
   *    - enabled N → N
   *    - enabled (no budget) → not expressible via setMaxThinkingTokens;
   *      rejected with a 400 so the client only offers the Auto/Off/budget
   *      triple. The SDK-side effect survives respawn via Options.thinking
   *      (session.thinking is re-applied at spawn), so the deprecated path is
   *      only needed for the LIVE switch.
   *  `display` (the SDK's thinkingDisplay param) is forwarded alongside the
   *  tokens: 'summarized' | 'omitted' | 'highlights' replaces the display
   *  mode, null clears back to the API default, and an ABSENT display maps
   *  to undefined — the SDK's "keep the session-start mode" — so a
   *  type/budget change (or an off→on re-enable, where the disabled variant
   *  has already dropped the display) never silently resets the spawn-time
   *  display choice. Clearing is therefore EXPLICIT: `opts.clearDisplay`
   *  (sent by the client's "reasoning: default" item). `disabled` carries no
   *  display either way (SDK ThinkingDisabled omits the field). 'highlights'
   *  is SDK 0.3.295+ — the CLI errors when the API rejects it (non-
   *  first-party providers, experimental betas off, Claude 3), which
   *  surfaces to the caller as a rejected promise / 4xx.
   *
   *  Known partial-apply edge (documented SDK semantics, not guarded): when a
   *  request combines a budget with display 'highlights' and the API rejects
   *  the display, the SDK still applies maxThinkingTokens ("maxThinkingTokens
   *  still applies when the request has it") — so the awaited rejection here
   *  leaves the CLI at the NEW budget while this method throws before
   *  persisting, and the client's rollback shows the OLD setting. The
   *  divergence self-heals on the user's next thinking change or respawn
   *  (spawn re-applies from meta); reconciling it automatically would require
   *  distinguishing display rejections from other errors by message text. */
  async setThinking(id: string, setting: ThinkingSetting, opts?: { clearDisplay?: boolean }): Promise<SessionInfo> {
    return this.control.setThinking(id, setting, opts)
  }

  /** Set or clear the per-session task budget (Options.taskBudget). Pure
   *  spawn-time intent — the SDK has no Settings key and no control method
   *  for it, so unlike setEffortLevel/setThinking there is deliberately NO
   *  SDK round-trip here: the value lands on the session/meta + store and
   *  reaches the subprocess on the next spawn (resume / fork / respawn).
   *  Dormant sessions are first-class targets (their next spawn is exactly
   *  the one the edit is for — same two-tier semantics as rename(): live
   *  session write, else a field-scoped store patch). */
  async setTaskBudget(id: string, value: { total: number } | undefined): Promise<SessionInfo> {
    return this.control.setTaskBudget(id, value)
  }

  /** Toggle one opaque contribution token for a session.
   *  1. LIVE — applyFlagSettings({ enabledPlugins: { key: enabled } }) flips
   *     the source in the running provider.
   *  2. MATERIALIZED (opts.materialize) — record the post-toggle spawn set onto
   *     the session's enabledPlugins subset so the client gets a durable
   *     per-session truth source. `undefined` = the global enabled list,
   *     an explicit array = the pinned subset. A content no-op never pins.
   *  The registry only contains globally enabled sources, so a per-session
   *  enable cannot resurrect one the user disabled globally. */
  async togglePlugin(id: string, pluginName: string, enabled: boolean, opts?: { materialize?: boolean }): Promise<SessionInfo> {
    return this.control.togglePlugin(id, pluginName, enabled, opts)
  }

  /** A contribution source was registered/disposed (or its payload changed).
   *  Coalesce bursts — a plugin activation registers one source per enabled
   *  bundle — and reload every live session once. Dormant sessions read the
   *  fresh registry on their next spawn. */
  onContributionSourcesChanged(sourceIds: readonly string[]): void {
    for (const id of sourceIds) this.pendingContributionSourceIds.add(id)
    if (this.contributionReloadTimer !== undefined) return
    this.contributionReloadTimer = setTimeout(() => {
      this.contributionReloadTimer = undefined
      const pending = [...this.pendingContributionSourceIds]
      this.pendingContributionSourceIds.clear()
      if (pending.length > 0) void this.reloadContributionSources()
    }, 250)
    this.contributionReloadTimer.unref?.()
  }

  private async reloadContributionSources(): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (!s.services.handle) continue
      try {
        const result = await this.reloadPlugins(s.meta.id)
        const commands = (result as { skills?: unknown } | undefined)?.skills
        if (Array.isArray(commands)) this.broadcastCommandsChanged(s.meta.id, commands)
      } catch (err) {
        log.warn(`[session ${s.meta.id}] contribution source reload failed:`, err)
      }
    }
  }

  /** The shared session-contribution registry (outgoing mentions read the
   *  catalog from the same instance plugins register into). */
  getContributionRegistry(): ContributionRegistry {
    return this.contributionRegistry
  }

  /** Skills contributed by the session's sources. Best-effort: a broken source
   *  yields no contributed skills rather than failing the skill-policy path. */
  async listContributionSkills(id: string): Promise<SkillRecord[]> {
    this.get(id) // 404 for unknown sessions
    const meta = this.sessions.get(id)?.meta ?? this.store?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    return this.contributionSkillsFor(meta)
  }

  private async contributionSkillsFor(meta: SessionMeta): Promise<SkillRecord[]> {
    try {
      const snapshot = await this.contributionRegistry.snapshot({
        sessionId: meta.id,
        cwd: meta.cwd ?? '',
        providerId: meta.provider ?? this.defaultProvider,
        ...(meta.enabledPlugins !== undefined ? { selection: meta.enabledPlugins } : {}),
      })
      return snapshot.skills
    } catch (err) {
      log.warn(`[session ${meta.id}] contribution skill snapshot failed:`, err)
      return []
    }
  }

  /** Replace a session's opaque contribution-source selection. `undefined`
   *  means "follow the global enabled set"; an explicit list narrows it. The
   *  live provider flag is driven by a diff against the current effective set,
   *  so the native session's own `enabledPlugins` field stays in lockstep.
   *  Dormant sessions persist the field directly. */
  async setContributionSelection(id: string, tokens: string[] | undefined): Promise<SessionInfo> {
    return this.control.setContributionSelection(id, tokens)
  }

  /** Run a delegated SDK control request and log how long it took.
   *
   *  These methods (supportedModels/Commands/Agents, mcpServerStatus,
   *  getContextUsage) all forward to the CLI subprocess over the in-band
   *  control channel. supportedModels/Commands/Agents await the one-time
   *  init handshake; the others await a fresh control_response. On proxy
   *  backends the init handshake can stall, and a busy/wedged subprocess
   *  can delay control_response — either way the call (and the HTTP
   *  request behind it) hangs with no SDK-side timeout. We don't time it
   *  out here (callers/UI handle that), but we DO measure every call so a
   *  slow init window or wedged subprocess is visible in the logs and can
   *  be correlated with a recent spawn / auto-resume. */
  private async timeSdkControl<T>(id: string, label: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    try {
      const result = await fn()
      const ms = Date.now() - startedAt
      // Only the slow ones are interesting — a healthy control round-trip
      // is single-digit ms. Warn above 1s so the noise floor stays low.
      if (ms >= 1000) {
        log.warn(`[session ${id}] SDK ${label} resolved in ${ms}ms (slow — check init handshake / subprocess)`)
      } else {
        log.debug(`[session ${id}] SDK ${label} resolved in ${ms}ms`)
      }
      return result
    } catch (err) {
      log.error(`[session ${id}] SDK ${label} rejected after ${Date.now() - startedAt}ms:`, err)
      // Same semantic wrap as requireHandleMethod: a plain SDK failure becomes
      // a 502 naming the action; HttpErrors pass through untouched (so the
      // wrap in requireHandleMethod is never doubled).
      throw controlHttpError(label, err)
    } finally {
      // Record ALL outcomes — the wedged-subprocess / init-stall failures
      // this wrapper exists to make visible must land in the histogram too.
      metrics.observe('sdk_control_ms', Date.now() - startedAt, { op: label })
    }
  }

  async supportedModels(id: string): Promise<ModelInfo[]> {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(s, 'supportedModels', 'supported models')
    const raw = (await this.timeSdkControl(id, 'supportedModels', fn)) as SdkModelInfo[]
    return raw
      .filter((m) => typeof m.value === 'string' && m.value.trim().length > 0)
      .map((m) => ({
        id: m.value,
        display_name: m.displayName,
        description: m.description,
        supports_fast_mode: m.supportsFastMode,
        supports_effort: m.supportsEffort,
        supported_effort_levels: m.supportedEffortLevels,
      }))
  }

  async supportedCommands(id: string) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'supportedCommands',
      'supported commands',
      'supportsCommands',
    )
    return this.timeSdkControl(id, 'supportedCommands', fn)
  }

  async supportedAgents(id: string) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'supportedAgents',
      'supported agents',
      'supportsAgents',
    )
    return this.timeSdkControl(id, 'supportedAgents', fn)
  }

  // --- MCP server management — delegated to SessionMcpManager. Thin
  // proxies so routes and other callers see no change (session-manager-mcp.ts
  // owns the implementations). ---

  async mcpServerStatus(id: string) {
    return this.mcp.mcpServerStatus(id)
  }

  async readMcpAppResource(id: string, serverName: string, uri: string): Promise<unknown> {
    return this.mcp.readMcpAppResource(id, serverName, uri)
  }

  async reconnectMcpServer(id: string, serverName: string): Promise<void> {
    return this.mcp.reconnectMcpServer(id, serverName)
  }

  /** Best-effort reconnect of one managed connector MCP server on every live
   *  session (after an authorization or retry flips it to connected). Sessions
   *  that do not mount it simply fail the reconnect and are skipped. */
  async reconnectManagedMcpServer(serverName: string): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (!s.runtime.turn.running || !s.services.handle) continue
      try {
        await this.mcp.reconnectMcpServer(s.meta.id, serverName)
      } catch (err) {
        log.debug(`[session ${s.meta.id}] managed MCP reconnect skipped for ${serverName}: ${(err as Error).message}`)
      }
    }
  }

  async toggleMcpServer(id: string, serverName: string, enabled: boolean): Promise<void> {
    return this.mcp.toggleMcpServer(id, serverName, enabled)
  }

  /** Add/remove MCP servers on a live session via the SDK's setMcpServers API. */
  async setMcpServers(id: string, servers: Record<string, unknown>) {
    // Locked: persists the session's mcpServerNames, which clear / fork /
    // resume read to rebuild the next spawn's MCP set.
    return this.opLock.run(id, () => this.mcp.setMcpServers(id, servers))
  }

  /** Attach one globally configured MCP server to the calling session. See
   *  SessionMcpManager.attachGlobalMcpServer. */
  async attachGlobalMcpServer(id: string, name: string) {
    return this.opLock.run(id, () => this.mcp.attachGlobalMcpServer(id, name))
  }

  /** Detach one globally configured MCP server from the calling session. See
   *  SessionMcpManager.detachGlobalMcpServer. */
  async detachGlobalMcpServer(id: string, name: string) {
    return this.opLock.run(id, () => this.mcp.detachGlobalMcpServer(id, name))
  }

  /** Pin (or clear, mode:null) a per-MCP-server permission-mode override on a
   *  live session. See SessionMcpManager.setMcpPermissionModeOverride. */
  async setMcpPermissionModeOverride(
    id: string,
    serverName: string,
    mode: 'default' | 'auto' | null,
  ): Promise<{ warning?: string }> {
    return this.mcp.setMcpPermissionModeOverride(id, serverName, mode)
  }

  /** Status of each registered first-party server for a session. See
   *  SessionMcpManager.toolServerStatus. */
  toolServerStatus(id: string, opts?: { includeTools?: boolean }): FirstPartyToolServerStatus[] {
    return this.mcp.toolServerStatus(id, opts)
  }

  /** Refresh every live session's in-process tool servers after a provider
   *  plugin activation/deactivation. */
  async refreshToolServers(reason: string): Promise<void> {
    return this.mcp.refreshToolServers(reason)
  }

  /** Set a per-session first-party tool server override. See
   *  SessionMcpManager.setFirstPartyTool. */
  async setFirstPartyTool(id: string, name: string, enabled: boolean | null): Promise<SessionInfo> {
    return this.opLock.run(id, () => this.mcp.setFirstPartyTool(id, name, enabled))
  }

  /** Lazily enable the tool server(s) bound to a builtin slash command for
   *  the invoking session. Runs inside the send op lock, so it calls the MCP
   *  manager directly and leaves the session's MCP membership pin untouched
   *  (`stampNames: false`). Failures never block the user's send. */
  private async enableSlashCommandTools(s: Session, commandName: string): Promise<void> {
    const servers = SLASH_COMMAND_TOOL_SERVERS[commandName]
    if (!servers) return
    for (const server of servers) {
      if (this.mcp.firstPartyEnabled(s, server)) continue
      try {
        await this.mcp.setFirstPartyTool(s.meta.id, server, true, { stampNames: false })
      } catch (err) {
        log.warn(
          `[session ${s.meta.id}] could not enable tool server '${server}' for /${commandName}: ${(err as Error).message}`,
        )
      }
    }
  }

  /** Merge global MCP configs with session-specific overrides. See
   *  SessionMcpManager.mergeMcpServers. */
  mergeMcpServers(
    enabledGlobal?: string[],
    sessionMcp?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    return this.mcp.mergeMcpServers(enabledGlobal, sessionMcp)
  }

  /** Async merge path for HTTP routes: refresh remote OAuth tokens first. */
  async mergeMcpServersAsync(
    enabledGlobal?: string[],
    sessionMcp?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    return this.mcp.mergeMcpServersAsync(enabledGlobal, sessionMcp)
  }

  // --- Skill policy + tool-profile management — delegated to
  // SessionSkillManager. Thin proxies so routes and other callers see no
  // change (session-manager-skills.ts owns the implementations). ---

  async reloadSkills(id: string) {
    return this.skills.reloadSkills(id)
  }

  async reloadSkillsForCwd(cwd?: string): Promise<{ reloaded: string[]; failed: { id: string; error: string }[] }> {
    return this.skills.reloadSkillsForCwd(cwd)
  }

  /** Pin a session's skill policy override. See
   *  SessionSkillManager.setSkillOverride. */
  async setSkillOverride(id: string, override: SessionSkillOverride | undefined): Promise<SessionInfo> {
    // Locked: clear() / fork() carry skillOverride onto the next session.
    return this.opLock.run(id, () => this.skills.setSkillOverride(id, override))
  }

  /** Read the session's current RAM tool-surface profile. See
   *  SessionSkillManager.getToolProfile. */
  getToolProfile(id: string): SessionToolProfile | undefined {
    return this.skills.getToolProfile(id)
  }

  /** Pin (or clear, with undefined) the session's tool-surface profile. See
   *  SessionSkillManager.setToolProfile. */
  async setToolProfile(id: string, profile: SessionToolProfile | undefined): Promise<SessionInfo> {
    return this.skills.setToolProfile(id, profile)
  }

  /** Send the session's currently-effective skill policy to the SDK. See
   *  SessionSkillManager.applyDynamicSkillOverrides. Called directly by
   *  fork() (re-applying a parent's skillOverride onto the new live fork). */
  async applyDynamicSkillOverrides(s: Session): Promise<void> {
    return this.skills.applyDynamicSkillOverrides(s)
  }

  /** Re-broadcast the global skill policy to every live session that's
   *  currently inheriting it. See
   *  SessionSkillManager.reapplyGlobalSkillsToInheritingSessions. */
  async reapplyGlobalSkillsToInheritingSessions(): Promise<{
    applied: string[]
    failed: { id: string; error: string }[]
  }> {
    return this.skills.reapplyGlobalSkillsToInheritingSessions()
  }

  async reloadPlugins(id: string) {
    const s = this.requireLive(id)
    return this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'reloadPlugins',
      'plugin reload',
      'supportsPlugins',
    )()
  }

  /** One-shot structured-output run (SDK Options.outputFormat). App-level —
   *  no session involved: delegates to the default provider, which spawns a
   *  fresh, non-persisted headless query. 501 when the provider doesn't
   *  implement it. The raw result is narrowed to the clean wire shape before
   *  returning so the client never renders an unset-grained provider/SDK
   *  response. */
  async runStructured(req: StructuredRunRequest, opts?: { signal?: AbortSignal }): Promise<StructuredRunResult> {
    const provider = this.providers.get(this.defaultProvider)
    if (!provider.runStructured) {
      throw new HttpError(501, `provider ${provider.name} does not support structured output`)
    }
    const raw = await provider.runStructured(req, opts?.signal)
    return coerceStructuredOutput(raw)
  }

  /** Auto-generate a session title from a short description plus durable image
   *  refs, via the provider's `generateTitle` control (the
   *  provider persists a validated title in its own session state, so an
   *  auto-titled session recovers with it). The images let the naming model
   *  see what the user attached instead of titling a request that merely
   *  REFERENCES an image. NO-OP when the session already has a title — the
   *  user named it, or an earlier auto-title landed — so a user-chosen title
   *  is never overwritten. `force` is the user's explicit regenerate action:
   *  it bypasses both guards, replaces the current title, and rejects with 422
   *  when the model yields no valid title (the header keeps the old name).
   *  Mirrors usage() as a capability-gated provider passthrough, but
   *  additionally writes the title
   *  into SessionMeta + broadcasts a session-update so every tab's sidebar
   *  refreshes. */
  async autoGenerateTitle(
    id: string,
    description: string,
    images: readonly ImageAttachmentRef[] = [],
    opts?: { force?: boolean },
  ): Promise<SessionInfo> {
    const s = this.requireLive(id)
    // Guard FIRST: a named session must never trigger an LLM title call
    // unless the user explicitly asked to regenerate.
    // The default path stays strictly overwrite-free.
    if (s.meta.title && !opts?.force) return this.info(s)
    const fn = this.requireHandleMethod<(
      desc: string,
      refs?: readonly ImageAttachmentRef[],
      fnOpts?: { force?: boolean },
    ) => Promise<unknown>>(
      s,
      'generateTitle',
      'auto-title',
      'supportsSessionTitle',
    )
    const raw = await this.timeSdkControl(id, 'generateSessionTitle', () => fn(description, images, opts))
    // Re-check AFTER the await: the LLM call takes seconds, and a user
    // rename (or a second tab's title call) that landed in that window
    // must not be clobbered — the no-overwrite guard only held at entry.
    // A force call is the user's own regenerate, so it proceeds.
    if (s.meta.title && !opts?.force) return this.info(s)
    // The provider's title control resolves to the title STRING itself, not a
    // `{ title }` wrapper object. Parsing `raw.title` against a plain string
    // always yielded '' — so auto-title silently produced no title for every
    // session. The whole resolved value IS the title.
    // Shape-checked, not just trimmed: a strong-instruction-following model
    // can answer the description instead of titling it (a native title call
    // returned an AskUserQuestion JSON payload as its "title"). A rejected
    // response leaves the session untitled like an empty one — the title slot
    // stays open for a later valid call.
    const generated = sanitizeGeneratedTitle(raw)
    if (!generated) {
      log.warn(`[session ${id}] auto-title returned an empty or not-title-shaped response; leaving the title unchanged`)
      if (opts?.force) throw new HttpError(422, 'title generation produced no valid title')
      return this.info(s)
    }
    // persist() broadcasts the session-update itself — no extra frame here
    // (same as rename()).
    return this.updateMeta(s, { title: generated })
  }

  /** Restore the session's tracked files to their state at user message
   *  `messageId` via the shadow-repo snapshot sidecar. `messageId` is the
   *  app-level (server-minted) user-message uuid the client knows; it is
   *  the same key `captureAnchor` recorded for that message, so no SDK-uuid
   *  mapping is needed. `dryRun: true` previews the diff without touching
   *  files.
   *
   *  Idle/dormant/terminated only: rewinding mid-turn would race the
   *  running tool edits, so a working session gets a 409 on REAL rewind
   *  (dryRun is allowed — it doesn't touch files). A REAL rewind also
   *  fires a git-snapshot push so open GitPanels refetch the now-changed
   *  worktree.
   *
   *  Does NOT require a live Query — the snapshot sidecar is the authority,
   *  so dormant and terminated sessions can still rewind. This is the
   *  deliberate shift from the prior SDK `Query.rewindFiles` path (which
   *  required a live handle and mapped app uuid → SDK on-disk uuid). */
  async rewindFiles(id: string, messageId: string, opts?: { dryRun?: boolean }): Promise<RewindFilesResult> {
    // Live or dormant — do NOT requireLive. The snapshot sidecar is the
    // authority, so a dormant/terminated session can still rewind files.
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, `session ${id} not found`)
    }
    if (this.snapshots.isDisabled()) {
      throw new HttpError(400, 'file snapshots are disabled')
    }
    const phase = live ? this.phaseOf(live) : (meta?.terminated ? 'terminated' : 'dormant')
    if (phase === 'working' && !opts?.dryRun) {
      throw new HttpError(
        409,
        `session ${id} is working; wait for the turn to finish before rewinding`,
      )
    }
    // The snapshot service is the authority — no SDK uuid mapping, no live
    // Query required.  Returns RewindPreview; we narrow to the wire shape.
    const preview: RewindPreview = opts?.dryRun
      ? await this.snapshots.dryRun(id, messageId)
      : await this.snapshots.rewind(id, messageId)
    // A real rewind rewrote the worktree — nudge git consumers to refetch.
    if (preview.canRewind && !opts?.dryRun) this.broadcastGitStatusChanged(id)
    return narrowRewindPreview(preview)
  }

  /** File-snapshot capability for a session: whether the shadow-repo
   *  snapshot sidecar is available and the list of rewindable anchors.
   *  Does NOT require a live Query — reads the sidecar directly.
   *  Throws HttpError 404 for unknown sessions. */
  async fileSnapshotCapability(id: string): Promise<{
    available: boolean
    reason?: string
    anchors: Array<{ messageId: string }>
  }> {
    // 404 for unknown sessions — same pattern as rewindFiles.
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, `session ${id} not found`)
    }
    if (this.snapshots.isDisabled()) {
      return { available: false, reason: 'disabled', anchors: [] }
    }
    const snapMeta = await this.snapshotStore.load(id)
    if (!snapMeta) {
      // No snapshot meta yet — probe whether the session cwd is inside a
      // git worktree so we can report the correct reason.
      const cwd = live?.meta.cwd ?? (meta as { cwd?: string } | undefined)?.cwd
      if (cwd) {
        try {
          const { isInsideWorkTree } = await import('./git.js')
          if (!(await isInsideWorkTree(cwd))) {
            return { available: false, reason: 'not-git', anchors: [] }
          }
        } catch { /* probe failed — treat as unknown */ }
      }
      return { available: false, reason: 'no-snapshot', anchors: [] }
    }
    if (!snapMeta.gitDir) {
      return { available: false, reason: 'not-git', anchors: [] }
    }
    const anchors = await this.snapshots.listAnchors(id)
    return { available: true, anchors }
  }

  /** Read a bounded page of one run's durable output spool (Phase 2). Same
   *  lifecycle guards as {@link readTaskResult}: unknown session/task 404, a
   *  named run that does not match 409, dormant sessions answer from disk and
   *  are never resumed. `available: false` means the run never spooled
   *  anything (or was evicted) — a foreground command, a silent run. */
  async readTaskOutput(
    id: string,
    taskId: string,
    opts: { runId?: string; before?: number; bytes?: number } = {},
  ): Promise<TaskOutputRead> {
    return this.taskWork.readTaskOutput(id, taskId, opts)
  }

  /** Read a bounded task-result page. Live task state is authoritative;
   *  only a non-live session may read its durable sidecar, and this method
   *  deliberately never resumes a provider process. */
  async readTaskResult(
    id: string,
    taskId: string,
    opts: { runId?: string; resultVersion?: number; offset: number; limit: number },
  ): Promise<TaskResultPage | TaskResultUnavailable> {
    return this.taskWork.readTaskResult(id, taskId, opts)
  }

  /** One completed turn's changed-file summary from the snapshot sidecar.
   *  Does NOT require a live Query — dormant and terminated sessions can
   *  serve their recorded turns. Throws HttpError 404 for unknown sessions. */
  async turnChanges(id: string, resultUuid: string): Promise<TurnChangesPayload> {
    this.requireKnownSession(id)
    if (this.snapshots.isDisabled()) return { available: false }
    const summary = await this.snapshots.turnChanges(id, resultUuid)
    return summary ? { available: true, summary } : { available: false }
  }

  /** One listed file's turn-start / turn-end comparison. Same lifecycle
   *  guards as {@link turnChanges}; the index addresses the summary's
   *  `files` array. */
  async turnDiff(
    id: string,
    resultUuid: string,
    index: number,
    opts?: TurnDiffOptions,
  ): Promise<TurnDiffPayload> {
    this.requireKnownSession(id)
    if (this.snapshots.isDisabled()) return { available: false }
    return this.snapshots.turnDiff(id, resultUuid, index, opts)
  }

  /** 404 unless the id names a live session or a known persisted one. */
  private requireKnownSession(id: string): void {
    if (!this.sessions.has(id) && !this.store?.get(id)) {
      throw new HttpError(404, `session ${id} not found`)
    }
  }

  /** Structured diff from a recorded snapshot anchor to the current
   *  capture. Requires the snapshot sidecar to be available (same
   *  guards as rewindFiles). Does NOT require a live Query.
   *  Throws HttpError 400 when the anchor is missing or snapshots
   *  are unavailable; 404 for unknown sessions. */
  async snapshotDiff(id: string, fromMessageId: string): Promise<{
    diffs: Array<{
      file: string
      status: 'added' | 'deleted' | 'modified'
      additions: number
      deletions: number
      patch?: string
    }>
  }> {
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, `session ${id} not found`)
    }
    if (this.snapshots.isDisabled()) {
      throw new HttpError(400, 'file snapshots are disabled')
    }
    const snapMeta = await this.snapshotStore.load(id)
    if (!snapMeta?.gitDir) {
      throw new HttpError(400, 'no snapshot data for this session')
    }
    const anchor = snapMeta.byMessage[fromMessageId]
    if (!anchor) {
      throw new HttpError(400, `no snapshot anchor for message ${fromMessageId}`)
    }
    const diffs = await this.snapshots.diffFromAnchor(id, fromMessageId)
    return { diffs }
  }

  /** Read a file's content (SDK Query.readFile) via a live session — gated by
   *  that session's Read-permission rules inside the SDK. Read-only and
   *  non-destructive, so unlike rewindFiles it has no phase guard: `requireLive`
   *  already rejects terminated; a working turn reads fine (a control request
   *  the SDK multiplexes with the running query). The raw SDK result (null =
   *  denied/missing) is narrowed to the clean wire shape. */
  async readFile(id: string, path: string, opts?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }): Promise<FileReadResult> {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<(p: string, o?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }) => Promise<unknown>>(
      s,
      'readFile',
      'read file',
      'supportsReadFile',
    )
    const raw = await this.timeSdkControl(id, 'readFile', () => fn(path, opts))
    const result = coerceReadFileOutput(raw)
    // Seed the CLI's readFileState cache so a subsequent Edit doesn't fail
    // "file not read yet" once the model's own Read has been trimmed from
    // context (compact/snip). Stat for the file's mtime (floored to ms) and
    // hand it to the SDK — it skips the seed if the file changed on disk
    // since that mtime, which keeps the must-re-read-after-external-edit
    // guarantee. Best-effort and provider-optional: any stat/seed failure
    // just skips seeding, never failing the read itself.
    // Seed only a COMPLETE text read (a truncated prefix would mark a path as
    // fully "read" when the model only ever saw the first N bytes, letting a
    // later Edit proceed from incomplete knowledge; a binary result has no
    // contents at all).
    if (result.available && !result.truncated && !result.binary && typeof s.services.handle.seedReadState === 'function') {
      try {
        const st = await stat(isAbsolute(path) ? path : resolve(s.meta.cwd!, path))
        await s.services.handle.seedReadState(path, Math.floor(st.mtimeMs))
      } catch (err) {
        log.debug(`[session ${id}] seedReadState skipped for ${path}:`, err)
      }
    }
    return result
  }

  /** Resolve the provider that owns a session's standalone subagent data.
   *  Live state wins; after unload/restart the persisted provider and cwd are
   *  authoritative. This is also the source-selection seam for transcript
   *  subscriptions, so capability and missing-reader failures cannot be
   *  bypassed by that path. */
  resolveSubagentTranscriptProvider(id: string): AgentProvider {
    return this.catalog.resolveSubagentTranscriptProvider(id)
  }

  /** List subagent ids from the provider-owned transcript store. Read-only,
   *  works even mid-turn and without a live Query. */
  async listSubagents(id: string): Promise<string[]> {
    return this.catalog.listSubagents(id)
  }

  /** Read one standalone subagent transcript through the owning provider. */
  async readSubagentTranscript(id: string, agentId: string): Promise<unknown[]> {
    return this.catalog.readSubagentTranscript(id, agentId)
  }

  /** Approval/question operations need the live broker on THIS host. A session
   *  held by another host gets an explicit ownership refusal instead of a
   *  misleading 404 (cross-host forwarding is deferred). */
  private requireLiveApprovalSession(id: string): Session {
    const live = this.sessions.get(id)
    if (live) return live
    if (this.sessionHeldElsewhere(id)) {
      const message = `session ${id} is live in another host instance (web or desktop); approvals are handled on the host that owns it`
      throw new HttpError(409, message, {
        error: {
          code: 'session/hosted-elsewhere',
          message,
          hint: 'Open the Team page in the Claude React Web instance that owns this session.',
        },
      })
    }
    throw new HttpError(404, `session ${id} not found`)
  }

  /** List pending tool-permission requests for a session. */
  listPending(id: string): PermissionRequestSnapshot[] {
    return this.permBroker.listPending(this.requireLiveApprovalSession(id))
  }

  /**
   * Resolve a pending tool-permission request.
   *
   * For "allow": `persistForSession=true` promotes the SDK-provided
   * suggestions to the current session scope, so the same tool+args won't
   * prompt again within this Query.
   *
   * For "deny": `interrupt` defaults to false (the model re-plans).
   * `interrupt: true` aborts the turn. Plan reviews do not use this method —
   * they settle through `resolvePlanReview`.
   */
  async decide(
    sid: string,
    pid: string,
    decision:
      | { behavior: 'allow'; persistForSession?: boolean }
      | { behavior: 'deny'; message?: string; interrupt?: boolean },
  ): Promise<void> {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.decide(s, pid, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Resolve a pending plan review with one of the three outcomes. A plan
   *  review carries no session state: approve allows the SubmitPlan call,
   *  revise returns feedback for the same turn, and dismiss interrupts it. */
  async resolvePlanReview(
    sid: string,
    pid: string,
    decision: { action: 'approve' | 'revise' | 'dismiss'; feedback?: string },
  ): Promise<void> {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.resolvePlanReview(s, pid, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /**
   * Resolve a pending AskUserQuestion with user-selected answers.
   *
   * The SDK's built-in AskUserQuestion handler is bypassed via canUseTool
   * deny+message: the `message` ends up in the tool_result block the model
   * sees, so it reads the user's answer as if the tool had produced it.
   *
   * `answers[i]` aligns with the `questions[i]` of the pending request.
   * Each entry is a chosen label (single-select), array of labels
   * (multi-select), or null (skipped).
   */
  answerQuestion(sid: string, pid: string, answers: QuestionAnswer[]): void {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.answerQuestion(s, pid, answers)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Resolve a pending AskUserQuestion with free-form clarification. */
  clarifyQuestion(sid: string, pid: string, feedback: string): void {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.clarifyQuestion(s, pid, feedback)
    this.touchMeta(s)
    this.persist(s)
  }

  /**
   * Park a plugin-raised approval (plugin API 2.5) on the session's
   * pending-question channel. The browser renders it through QuestionDialog
   * and answers via the existing answer-question route. Returns `unavailable`
   * when the session is not live; never throws for an absent answerer.
   */
  async requestPluginApproval(
    sid: string,
    request: unknown,
    options: { signal?: AbortSignal; pluginId: string; toolCallId?: string },
  ): Promise<PluginApprovalResult> {
    const normalized = normalizeApprovalRequest(request)
    if (!normalized) throw new HttpError(400, 'invalid plugin approval request')
    const s = this.sessions.get(sid)
    if (!s || s.meta.terminated) return { outcome: 'unavailable', reason: 'Session is not active.' }
    const signal = options.signal ?? new AbortController().signal
    if (signal.aborted) return { outcome: 'cancelled' }
    const approval = { ...normalized, remember: normalized.remember === true }
    return this.permBroker.requestApproval(
      s,
      approval,
      { signal, toolName: `plugin:${options.pluginId}`, toolUseID: options.toolCallId },
      (session, snapshot) => this.notifyGlobalPermissionRequest(session, snapshot),
      (session) => this.notifyPermissionPendingChanged(session),
    )
  }

  /** Global permission-request mirror — for desktop notifications on dormant
   *  sessions. Shared by tool permissions, questions, and plugin approvals. */
  private notifyGlobalPermissionRequest(s: Session, snapshot: PermissionRequestSnapshot): void {
    this.broadcastGlobal({ kind: 'permission_request', sessionId: s.meta.id, request: snapshot })
    // A teammate's first pending request of a wait burst notifies the lead once
    // (pending is already populated when this fires; later concurrent requests
    // see size > 1 and stay quiet). The user answers on the Team page — the
    // lead model only receives a notice.
    if (s.meta.teamRootId && s.meta.teamRootId !== s.meta.id && this.permBroker.pendingCount(s) === 1) {
      void this.teamHost.service.onMemberWaitingApproval(s.meta.id, permissionRequestLabel(snapshot, resolveHostText))
        .catch((err) => log.warn(`[session ${s.meta.id}] team approval notice failed:`, err))
    }
  }

  /** Pending count changed (enqueue / timeout / abort). Rebroadcast the
   *  SessionInfo so the sidebar's pendingPermissionCount badge updates. Skip
   *  if the session was unloaded mid-flight — info(s) would still work but the
   *  broadcast would race the `removed`. */
  private notifySessionPendingChanged(s: Session): void {
    if (!this.sessions.has(s.meta.id)) return
    this.broadcastGlobal({ kind: 'update', session: this.info(s) })
  }

  private notifyPermissionPendingChanged(s: Session): void {
    this.notifySessionPendingChanged(s)
  }

  /** Subscription for permission-channel events. */
  subscribePermissions(id: string): {
    iterable: AsyncIterable<PermissionEvent>
    snapshot: PermissionRequestSnapshot[]
    unsubscribe: () => void
  } {
    return this.permBroker.subscribePermissions(this.require(id))
  }

  /** List pending MCP elicitation (auth) requests for a session. */
  listPendingElicitation(id: string): ElicitationRequestUi[] {
    return this.elicitBroker.listPendingElicitation(this.require(id))
  }

  /** Resolve a pending MCP elicitation with the user's decision. */
  decideElicitation(id: string, eid: string, decision: ElicitationDecision): void {
    const s = this.require(id)
    this.elicitBroker.decideElicitation(s, eid, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Subscription for elicitation-channel events. */
  subscribeElicitation(id: string): {
    iterable: AsyncIterable<ElicitationEvent>
    snapshot: ElicitationRequestUi[]
    unsubscribe: () => void
  } {
    return this.elicitBroker.subscribeElicitation(this.require(id))
  }

  /** List pending user dialogs (e.g. refusal fallback) for a session. */
  listPendingDialogs(id: string): UserDialogRequestUi[] {
    return this.dialogBroker.listPendingDialogs(this.require(id))
  }

  /** Resolve a pending user dialog with the user's decision. */
  decideDialog(id: string, did: string, decision: UserDialogDecision): void {
    const s = this.require(id)
    this.dialogBroker.decideDialog(s, did, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Subscription for dialog-channel events. */
  subscribeDialog(id: string): {
    iterable: AsyncIterable<DialogEvent>
    snapshot: UserDialogRequestUi[]
    unsubscribe: () => void
  } {
    return this.dialogBroker.subscribeDialog(this.require(id))
  }

  // --- Per-session subscription + signal broadcast — delegated to
  // SessionEventBroadcaster. Thin proxies (same names) so `this` still
  // satisfies the `SessionBroadcaster` structural interface used by
  // ws.ts / git-broadcast.ts / PumpDeps.broadcaster, and so
  // `vi.spyOn(sm, 'broadcastGitStatusChanged')` in tests keeps working. ---

  subscribeContextUsage(id: string): { iterable: AsyncIterable<unknown>; snapshot?: import('./session-pump.js').LiteContextUsage | undefined; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeContextUsage(id)
  }

  subscribeSessionStats(id: string): { iterable: AsyncIterable<SessionStats>; snapshot?: SessionStats | undefined; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeSessionStats(id)
  }

  subscribePromptSuggestion(id: string): { iterable: AsyncIterable<unknown>; snapshot?: string | null; snapshotSuggestions?: string[] | null; unsubscribe: () => void } | null {
    return this.broadcaster.subscribePromptSuggestion(id)
  }

  subscribeTasks(id: string): { iterable: AsyncIterable<unknown>; snapshot: import('../shared/tasks.js').TaskRecordUi[]; revision?: number; currentRevision?: () => number; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeTasks(id)
  }

  subscribeGitStatus(id: string): { iterable: AsyncIterable<import('./ws-protocol.js').WsGitSnapshot>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeGitStatus(id)
  }

  subscribeTaskList(id: string): { iterable: AsyncIterable<import('./ws-protocol.js').WsTasklistSnapshot>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeTaskList(id)
  }

  broadcastTaskListChanged(id: string): void {
    this.broadcaster.broadcastTaskListChanged(id)
  }

  /** Full derived Task* checklist snapshot for one session (read side for
   *  the tasklist HTTP route). Transcript-derived — no live Query required.
   *  404 for unknown sessions (get throws); derive itself never throws
   *  (empty payload on failure). */
  async tasklistSnapshot(id: string): Promise<import('../shared/task-list.js').TasklistSnapshotPayload> {
    return this.catalog.tasklistSnapshot(id)
  }

  /** Read-only cross-host ownership probe via the provider's session writer
   *  lease. */
  private sessionHeldElsewhere(id: string, providerName?: string): boolean {
    const name = providerName ?? this.sessions.get(id)?.meta.provider ?? this.store?.get(id)?.provider ?? this.defaultProvider
    try {
      return this.providers.get(name).isSessionHeldElsewhere?.(id) === true
    } catch {
      return false
    }
  }

  async getTeamSnapshot(id: string): Promise<TeamSnapshot> {
    return this.teamHost.getTeamSnapshot(id)
  }

  async subscribeTeam(id: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }> {
    return this.teamHost.subscribeTeam(id)
  }

  /** Enable/disable Team mode on a lead or ordinary session. Disabling keeps
   *  members, tasks and messages; it only flips the switch (and the lead's
   *  `team.enabled` projection) so tools/policy disappear on the next turn. */
  async setTeamMode(id: string, enabled: boolean): Promise<SessionInfo> {
    return this.teamHost.setTeamMode(id, enabled)
  }

  async spawnTeamMember(callerId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }> {
    return this.teamHost.spawnTeamMember(callerId, input)
  }

  async teamListAgents(callerId: string): Promise<TeamAgent[]> {
    return this.teamHost.teamListAgents(callerId)
  }

  async teamSendMessage(callerId: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.teamHost.teamSendMessage(callerId, input)
  }

  async teamUpdateMember(callerId: string, input: TeamMemberUpdateInput): Promise<TeamAgent> {
    return this.teamHost.teamUpdateMember(callerId, input)
  }

  async teamRemoveMember(callerId: string, member: string): Promise<{ sessionId: string; name: string }> {
    return this.teamHost.teamRemoveMember(callerId, member)
  }

  async teamCreateTask(callerId: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    return this.teamHost.teamCreateTask(callerId, input)
  }

  async teamListTasks(callerId: string, filter?: { status?: TeamTaskStatus; owner?: string }): Promise<TeamTask[]> {
    return this.teamHost.teamListTasks(callerId, filter)
  }

  async teamGetTask(callerId: string, taskId: string): Promise<TeamTask> {
    return this.teamHost.teamGetTask(callerId, taskId)
  }

  async teamUpdateTask(callerId: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.teamHost.teamUpdateTask(callerId, input)
  }

  async createTeamTaskAsUser(id: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    return this.teamHost.createTeamTaskAsUser(id, input)
  }

  async updateTeamTaskAsUser(id: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.teamHost.updateTeamTaskAsUser(id, input)
  }

  async sendTeamMessageAsUser(id: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.teamHost.sendTeamMessageAsUser(id, input)
  }

  /** Team settings user write (acts as the team lead): partial patch over
   *  writeScopesMode / autoClaim / staleReminders. Returns the fresh
   *  snapshot. */
  async setTeamSettingsAsUser(id: string, patch: unknown): Promise<TeamSnapshot> {
    return this.teamHost.setTeamSettingsAsUser(id, patch)
  }

  /** Rename a teammate as the user (acting as the team lead). `:id` resolves
   *  to the team root; returns the renamed member session + fresh snapshot. */
  async renameTeamMemberAsUser(id: string, memberId: string, name: string): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    return this.teamHost.renameTeamMemberAsUser(id, memberId, name)
  }

  /** Request a graceful shutdown of a teammate as the user (acting as the team
   *  lead). `:id` resolves to the team root; `memberId` must be a current
   *  member. Returns the persisted shutdown request + fresh snapshot. */
  async requestTeamShutdownAsUser(id: string, memberId: string, input: { reason?: string }): Promise<{ request: TeamShutdownRequest; team: TeamSnapshot }> {
    return this.teamHost.requestTeamShutdownAsUser(id, memberId, input)
  }

  /** Disband the team as the user (acting as the team lead): removes every
   *  teammate session and the team store, clears the lead's team binding and
   *  keeps the lead session. `:id` resolves to the team root. */
  async disbandTeamAsUser(id: string): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    return this.teamHost.disbandTeamAsUser(id)
  }

  /** Change one teammate's permission mode as the user (Team page member
   *  menu): `:id` resolves to the team root. Returns the member session
   *  projection + fresh snapshot. */
  async setTeamMemberPermissionModeAsUser(id: string, memberId: string, mode: unknown): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    return this.teamHost.setTeamMemberPermissionModeAsUser(id, memberId, mode)
  }

  /** Edit one teammate's post-spawn configuration (model/effort/agent) as the
   *  user (Team page config panel): `:id` resolves to the team root. Returns
   *  the member session projection + fresh snapshot. */
  async setTeamMemberConfigAsUser(id: string, memberId: string, patch: TeamMemberConfigPatch): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    return this.teamHost.setTeamMemberConfigAsUser(id, memberId, patch)
  }

  /** Approve a pending permission-collaboration request as the user (Team
   *  page Approvals card). User-only: no model tool can decide. */
  async approveTeamPermissionRequestAsUser(id: string, requestId: string): Promise<{ request: TeamPermissionRequest; team: TeamSnapshot }> {
    return this.teamHost.approveTeamPermissionRequestAsUser(id, requestId)
  }

  /** Reject a pending permission-collaboration request as the user (optional
   *  bounded reason). */
  async rejectTeamPermissionRequestAsUser(id: string, requestId: string, input: TeamPermissionDecisionInput = {}): Promise<{ request: TeamPermissionRequest; team: TeamSnapshot }> {
    return this.teamHost.rejectTeamPermissionRequestAsUser(id, requestId, input)
  }

  /** Worktree delivery status for the Team page (any member id resolves to the
   *  team root). A plain session or a disabled team answers the empty shape so
   *  the card renders nothing. */
  async teamWorktreeStatusAsUser(id: string): Promise<TeamWorktreeStatus> {
    return this.teamHost.teamWorktreeStatusAsUser(id)
  }

  /** Merge a teammate's worktree branch into the lead workspace as the user
   *  (acting as the team lead). `:id` resolves to the team root; `memberId`
   *  must be a member of that team. */
  async mergeTeamWorktreeAsUser(id: string, memberId: string, input: { commitUncommitted?: boolean; message?: string }): Promise<TeamWorktreeMergeResult> {
    return this.teamHost.mergeTeamWorktreeAsUser(id, memberId, input)
  }

  /** Discard/cleanup a teammate's worktree + branch as the user (acting as the
   *  team lead). `:id` resolves to the team root; `memberId` must be a member
   *  of that team. Requires confirm: true (validated by TeamService). */
  async discardTeamWorktreeAsUser(id: string, memberId: string, input: { confirm: boolean }): Promise<TeamWorktreeDiscardResult> {
    return this.teamHost.discardTeamWorktreeAsUser(id, memberId, input)
  }

  subscribeMessageStatus(id: string): {
    iterable: AsyncIterable<WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges>
    unsubscribe: () => void
  } | null {
    return this.broadcaster.subscribeMessageStatus(id)
  }

  subscribeSessionRecap(id: string): {
    iterable: AsyncIterable<unknown>
    snapshot: SessionRecap | undefined
    unsubscribe: () => void
  } | null {
    return this.broadcaster.subscribeSessionRecap(id)
  }

  subscribeCommandChanges(id: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeCommandChanges(id)
  }

  subscribeHookRuns(id: string): {
    iterable: AsyncIterable<HookRuntimeEvent>
    snapshot: HookRunRecord[]
    unsubscribe: () => void
  } | null {
    return this.broadcaster.subscribeHookRuns(id)
  }

  recordHookRun(id: string, event: HookRuntimeEvent): void {
    this.broadcaster.recordHookRun(id, event)
  }

  /** Reconcile a session's folded task map against the authoritative in-flight
   *  list the CLI hands to the Stop hook at turn end. No-op for a session that
   *  was unloaded between the hook firing and this callback. See
   *  reconcileTasksFromStopHook in session-task-events.ts for the sweep rules. */
  async reconcileTasksFromStopHook(id: string, tasks: StopHookTaskSummary[]): Promise<void> {
    return this.taskWork.reconcileFromStopHook(id, tasks)
  }

  broadcastCommandsChanged(id: string, commands: unknown[]): void {
    this.broadcaster.broadcastCommandsChanged(id, commands)
  }

  subscribeSessionCleared(id: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeSessionCleared(id)
  }

  /** Broadcast a `session-cleared` signal to every subscriber of the given
   *  session. See SessionEventBroadcaster.broadcastSessionCleared.
   *  `clearedGeneration` is the server's authoritative post-reset generation
   *  (spec §8.3) so the client arms its stale-page floor from it. */
  broadcastSessionCleared(id: string, clearedGeneration?: number): void {
    this.broadcaster.broadcastSessionCleared(id, clearedGeneration)
  }

  /** Broadcast a `git-snapshot` frame to every session sharing the
   *  trigger's group key. See SessionEventBroadcaster.broadcastGitStatusChanged. */
  broadcastGitStatusChanged(id: string, opts?: { snapshot?: Partial<import('./session-broadcaster.js').GitSnapshotPayload> }): void {
    this.broadcaster.broadcastGitStatusChanged(id, opts)
  }

  gitGroupKeyOf(sessionId: string): string | null {
    return this.broadcaster.gitGroupKeyOf(sessionId)
  }

  gitGroupLivePeer(sessionId: string): string | null {
    return this.broadcaster.gitGroupLivePeer(sessionId)
  }

  /** Broadcast a recap-update payload to per-session subscribers AND
   *  fan out a global session-update so the sidebar (which mirrors
   *  SessionInfo.recap onto its session cards) stays in sync without
   *  needing a separate frame. Called by the RecapManager via the
   *  broadcastRecap dep. `recap` is undefined to mean "cleared" — both
   *  the per-session frame and the SessionInfo projection encode that
   *  as undefined. */
  private broadcastSessionRecap(id: string, recap: SessionRecap | undefined): void {
    const s = this.sessions.get(id)
    if (!s) return
    // Per-session recap channel — drives live UI on the active panel.
    if (s.runtime.channels.recapSubscribers.size > 0) {
      const frame = { kind: 'session-recap-update' as const, sessionId: id, recap }
      for (const sub of s.runtime.channels.recapSubscribers) {
        try { sub.push(frame) } catch { /* subscriber dead — skip */ }
      }
    }
    // Global session-update — sidebar / other tabs see the new recap
    // through the same SessionInfo projection used everywhere else.
    this.broadcastGlobal({ kind: 'update', session: this.info(s) })
  }

  /**
   * Subscribe to live events. Returns the AsyncIterable the caller streams
   * to clients. Transcript history is NOT attached — the seq-window
   * protocol pages it over REST (GET /sessions/:id/messages).
   */
  subscribe(id: string, opts?: { orderedRebase?: boolean }): { iterable: AsyncIterable<SessionLiveFrame>; unsubscribe: () => void } {
    const s = this.require(id)
    const subId = randomUUID()
    const sub = createAsyncSubscription<SessionLiveFrame>(() => {
      s.runtime.channels.subscribers.delete(subId)
      this.subscriptionHub.detach(id, subId)
      // Capability change (spec §8.1, Task 4): a departing subscriber can clear
      // the last incapable blocker (or remove the capable consumer). Re-evaluate.
      this.schedulePendingRebuilds(id)
    })
    const sdkSub: Subscriber = {
      id: subId,
      push: sub.push,
      end: sub.end,
      get closed() { return sub.closed },
    }
    s.runtime.channels.subscribers.set(subId, sdkSub)
    // A browser subscribe (opts present — frame-bridge always passes it)
    // registers its ordered-rebase capability in the manager-owned hub.
    // Internal consumers (subscribeLiveSubagentFrames, plugin sources) pass
    // no opts and must NOT count as incapable subscribers blocking rebuilds.
    // The hub entry delegates `closed` to the live subscription, so a queue
    // ended by teardown/overflow stops counting even before detach runs.
    if (opts) {
      this.subscriptionHub.attach(id, {
        id: subId,
        push: (frame) => sdkSub.push(frame as SessionLiveFrame),
        get closed() { return sub.closed },
        orderedRebase: opts.orderedRebase === true,
      })
      // Capability change (spec §8.1, Task 4): a capable browser attaching is the
      // consumer the auto-rebuild waits for (e.g. the first reconnect after a
      // process recovery). Re-evaluate a pending rebuild now that one is present.
      this.schedulePendingRebuilds(id)
    }

    return {
      iterable: sub.iterable,
      unsubscribe: () => {
        sub.end()
        s.runtime.channels.subscribers.delete(subId)
        this.subscriptionHub.detach(id, subId)
        // Capability change (spec §8.1, Task 4): end() does NOT run the iterator
        // cleanup callback, so the detach re-evaluation must also fire here.
        this.schedulePendingRebuilds(id)
      },
    }
  }

  /**
   * Attach a plugin outbound subscriber to a live session's fan-out (the
   * `pluginSubscribers` map — separate from browser `subscribers`). `onFrame`
   * receives the same `shouldBroadcastMessage`-filtered SDK frames browser
   * subscribers see, plus the ordered-rebase reset envelope. Returns null when
   * the session is not live (unknown or dormant). The release is idempotent;
   * session teardown (`endAllSubscribers`) ends this subscriber and calls
   * `onEnd` (not an explicit `unsubscribe()`), so the plugin can drop its
   * handle and re-subscribe when the session is live again.
   */
  subscribePluginFrames(
    id: string,
    onFrame: (frame: SessionLiveFrame) => void,
    onEnd?: () => void,
  ): { unsubscribe(): void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const subId = randomUUID()
    const sub: Subscriber = {
      id: subId,
      closed: false,
      push: (frame) => {
        if (sub.closed) return
        onFrame(frame)
      },
      end: () => {
        if (sub.closed) return
        sub.closed = true
        s.runtime.channels.pluginSubscribers.delete(subId)
        onEnd?.()
      },
    }
    s.runtime.channels.pluginSubscribers.set(subId, sub)
    return {
      unsubscribe: () => {
        if (sub.closed) return
        sub.closed = true
        s.runtime.channels.pluginSubscribers.delete(subId)
      },
    }
  }

  /** Attach a callback to the existing per-session live fan-out for a
   *  provider-owned subagent transcript source. Dormant sessions deliberately
   *  return null: their source serves a disk reset and must not resume them.
   *  Unknown ids remain a real 404 rather than being mislabeled as dormant.
   *  `onTermination` receives unexpected EOF (including queue overflow) and
   *  callback failures; normal cleanup suppresses any late notification. */
  subscribeLiveSubagentFrames(
    id: string,
    emit: (frame: SDKMessage) => void,
    onTermination: (error: Error) => void,
  ): (() => void) | null {
    if (!this.sessions.has(id)) {
      this.requireKnownSession(id)
      return null
    }
    const sub = this.subscribe(id)
    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      sub.unsubscribe()
    }
    const terminate = (error: Error) => {
      if (stopped) return
      stop()
      onTermination(error)
    }
    void (async () => {
      try {
        for await (const frame of sub.iterable) {
          // The primary queue also carries control frames (spec §8.1/§8.3) —
          // the ordered-rebase envelope and the rebuild-waiting status. Neither
          // is an SDK frame nor a subagent frame.
          const kind = (frame as { kind?: string }).kind
          if (kind === 'transcript-rebased' || kind === 'rebuild-waiting') continue
          emit(frame as SDKMessage)
        }
        terminate(new Error(`live subagent frame subscription for session ${id} ended unexpectedly`))
      } catch (err) {
        terminate(err instanceof Error ? err : new Error(String(err)))
      }
    })()
    return stop
  }

  /** One orphan-worktree sweep, invoked by the health monitor's 60s GC
   *  tick (fire-and-forget — the sweep is best-effort and never throws).
   *  A dir under <stateDir>/worktrees is orphaned when no session claims
   *  it: the claimed set is snapshotted ONCE per tick — every persisted
   *  meta's and live session's worktree.path AND cwd — so /clear-inherited
   *  dirs (successor Y claims the predecessor-named path) and legacy
   *  path-less metas (whose cwd IS the worktree dir) are spared, with no
   *  per-directory store scans. */
  private sweepOrphansTick(): void {
    const store = this.store
    if (!store) return
    const claimedDirs = new Set<string>()
    for (const m of store.list()) {
      if (m.worktree?.path) claimedDirs.add(m.worktree.path)
      if (m.cwd) claimedDirs.add(m.cwd)
    }
    for (const s of this.sessions.values()) {
      if (s.meta.worktree?.path) claimedDirs.add(s.meta.worktree.path)
      if (s.meta.cwd) claimedDirs.add(s.meta.cwd)
    }
    void sweepOrphanWorktrees(store.getDir(), { claimedDirs, log }).then((n) => {
      if (n > 0) log.info(`[worktree-gc] swept ${n} orphaned worktree dir(s)`)
    })
  }

  /** Record retained image payload: the bounded ring and the unbounded seq
   *  store, as separate gauges so neither double-counts the other. The health
   *  monitor's 60s tick calls this, so the measurement adds no timer. */
  private async recordRetentionMetrics(): Promise<void> {
    try {
      const sessions = [...this.sessions.values()]
      const ring = ringImagePayload(sessions.map((s) => s.runtime.transcript))
      let transcriptImages = 0
      let transcriptBytes = 0
      for (const session of sessions) {
        const payload = this.transcript.imagePayloadOf(session.meta.id)
        if (payload !== undefined) {
          transcriptImages += payload.images
          transcriptBytes += payload.bytes
        }
      }
      metrics.gauge('session_ring_images', ring.images)
      metrics.gauge('session_ring_image_base64_bytes', ring.bytes)
      metrics.gauge('session_transcript_images', transcriptImages)
      metrics.gauge('session_transcript_image_base64_bytes', transcriptBytes)
    } catch (err) {
      log.warn(`retention metrics failed: ${(err as Error).message ?? err}`)
    }
  }

  /** Shared quiesce → rebuild → resume executor (spec §8.1, Task 5). Two quiesce
   *  modes over one reconcile/resume tail:
   *   - `preserveQueued:true` (auto-rebuild): drain-preserve-replay. The live
   *     queues (queued-not-published user prompts, unconsumed host-queue turns,
   *     undelivered supplements, compact hand-off control seeds) are drained to
   *     durable `drained-to-pending` rows BEFORE the turn is aborted, the waiting
   *     turn is interrupted WITHOUT withdrawing queued input, and after the
   *     rebuild + resume the preserved entries replay in dispatchOrdinal order
   *     (supplement → normal queued user turn, control → sendControlMessage
   *     before its dependent turn, user → original order). No user input is lost.
   *   - `preserveQueued:false` (explicit Retry): the visible-Stop withdrawal
   *     quiesce (interrupt cancelQueued), unchanged from the pre-Task-5 retry.
   *
   *  Capability refusal restores the old projection + provider/admission and
   *  retains the pending payload (abortRebuild 'cancelled'); a failed rebuild
   *  keeps the session fenced read-only (abortRebuild 'failed', no resume). */
  async quiesceAndRebuild(id: string, opts: { preserveQueued: boolean }): Promise<{ generation: number; headSeq: number; degraded: boolean }> {
    const wasLive = this.sessions.has(id)
    // The rebuild is executing now — clear any waiting status before quiesce so
    // the banner disappears while the session tears down (spec §8.1, Task 6).
    this.transcript.clearRebuildWaiting(id)
    if (wasLive) {
      // Capability pre-check BEFORE any mutation (spec §8.3): an incapable tab
      // keeps its live channel on the old generation; the user reloads it and
      // retries. Checked before quiesce so a refusal never tears the session down.
      if (!this.subscriptionHub.allSubscribersCapable(id)) {
        throw new HttpError(409, 'client-upgrade-required')
      }
      if (opts.preserveQueued) {
        // Drain-preserve FIRST (spec §8.1 step 3): pull the live queues into
        // durable drained-to-pending rows while the supplements are still in
        // their queue and the host queue holds its unconsumed entries. Doing
        // this before the interrupt means the plain interrupt's steer-requeue
        // finds an empty supplement queue (nothing to requeue) and the drained
        // entries cannot slip into a post-interrupt turn. The durable
        // drained-to-pending rows (not the returned live array) drive the replay,
        // so they survive a failed rebuild + later Retry / crash restart (#1).
        await this.drainInputQueue(this.sessions.get(id)!)
        // Abort the waiting turn WITHOUT withdrawing queued input (spec §8.1
        // step 2). A failed interrupt control op must not strand the rebuild —
        // the destroy below quiesces regardless.
        try {
          await this.interrupt(id, { skipTeamIdleFlush: true })
        } catch (err) {
          log.warn(`[session ${id}] rebuild quiesce interrupt failed: ${(err as Error).message ?? err}`)
        }
      } else {
        try {
          await this.interrupt(id, { cancelQueued: true, skipTeamIdleFlush: true })
        } catch (err) {
          log.warn(`[session ${id}] retry quiesce interrupt failed: ${(err as Error).message ?? err}`)
        }
      }
      // Destroy the provider, await the pump, mark terminated (spec §8.1 step 4).
      // unload settles the broker (denyAll/cancelAll) so no SDK awaiter hangs and
      // no deny-then-replan can start new work against the torn-down provider.
      // Subscriber queues end here; tabs re-anchor via the attached handshake
      // after resume.
      await this.unload(id, { terminated: true, reason: 'transcript_rebuild_required', awaitDestroy: true })
    }
    // Drop holder/reconcile/writer state and the cached reset journal (a
    // poisoned ready promise re-reads on retry; the journal FILE stays for the fence).
    this.transcript.resetForRebuild(id)
    // Force the ordered rebuild for any durable pending op (spec §8.1, Task 5):
    // the executor is the path that resolves a held-back anomaly into a committed
    // generation — a passive append-only reconcile would mis-place it at the tail.
    const t = await this.transcript.ensureTranscriptReconciled(id, { forcePendingRebuild: true })
    if (t.rebuildBlocked) {
      // Capability refusal (spec §8.1 abortRebuild 'cancelled'): restore the old
      // projection's admission + provider, retain the pending payload, and
      // replay any preserved inputs onto the restored session so a drain is
      // never stranded by a refusal. The pre-check above already refuses an
      // incapable tab BEFORE teardown; this covers a tab that attached mid-quiesce.
      await this.transcript.abortTranscriptRebuild(id, 'cancelled')
      // resume() replays the durable drained bucket (review #1), so a drain is
      // never stranded by a refusal.
      if (wasLive) await this.resume(id)
      throw new HttpError(409, t.rebuildBlocked)
    }
    if (t.degraded) {
      // Failed rebuild (spec §10 abortRebuild 'failed'): keep the provider stopped
      // and the mutation fence closed; the session stays transient-terminated and
      // read-only until an explicit Retry clears degraded. No resume.
      await this.transcript.abortTranscriptRebuild(id, 'failed')
    } else {
      // Standard resume after a successful rebuild (spec §10): the session we
      // quiesced, or one a prior failed attempt left transient-terminated.
      // Dormant sessions stay dormant — opening them is the user's call.
      const meta = this.store?.get(id)
      const terminatedTransient = meta?.terminated === true && isTransientTerminatedReason(meta.terminatedReason)
      // resume() replays the durable drained bucket in dispatchOrdinal order onto
      // the fresh handle (spec §8.1 step 6, review #1) — for the auto-executor AND
      // a Retry recovering a prior failed attempt's preserved rows.
      if (wasLive || terminatedTransient) await this.resume(id)
    }
    const head = this.transcriptHead(id)
    return {
      generation: head?.generation ?? t.store.generation,
      headSeq: head?.headSeq ?? t.store.headSeq,
      degraded: t.degraded,
    }
  }

  /** Drain the live input queues into durable `drained-to-pending` rows (spec
   *  §8.1 step 3, Task 5). Collects the three homes a pending input can occupy —
   *  the writer's queued-not-published queue, the host Pushable (unconsumed user
   *  turns + compact control seeds), and undelivered steering supplements — joins
   *  each against the session dispatch ledger for its global dispatchOrdinal /
   *  kind / public payload, and persists them as ONE input batch. NOT a
   *  withdrawal: classifyPendingInputs routes drained-to-pending to the read-only
   *  drainedToPending bucket (no auto re-dispatch); only replayDrained consumes
   *  them. Returns the preserved ops in dispatchOrdinal order. */
  private async drainInputQueue(s: Session): Promise<DispatchOp[]> {
    const writer = this.transcript.writerFor(s.meta.id)
    const ledger = s.runtime.dispatch.dispatchLedger ?? new Map()
    const ops: DispatchOp[] = []
    // Destructively pull the three live homes, capturing each piece so a failed
    // durable commit can RESTORE them (review #3) — emptying the queues before the
    // fsync and losing the commit would otherwise drop the inputs with no durable
    // row and no live home.
    // 1. queued-not-published root prompts (never reached the host queue). The
    //    writer's DispatchOp already carries ordinal/kind/payload/providerPayload.
    const queuedOps = writer.drainQueued()
    for (const op of queuedOps) ops.push(op)
    // 2. host Pushable: unconsumed user turns + control seeds. The ledger holds
    //    the PUBLIC payload (the host queue holds the resolved form); replay
    //    re-resolves attachments from the public form (spec §10).
    const hostMsgs = s.services.handle.drainQueuedInput?.() ?? []
    for (const m of hostMsgs) {
      const uuid = (m as { uuid?: unknown }).uuid
      if (typeof uuid !== 'string') {
        // Surface loudly (review #11): a uuid-less host-queue entry cannot be
        // preserved/replayed by uuid; restore it rather than silently discard.
        log.warn(`[session ${s.meta.id}] rebuild drain: host-queue entry without a uuid restored, not preserved`)
        s.services.handle.enqueueUserMessage(m)
        continue
      }
      const entry = ledger.get(uuid)
      const kind = entry?.kind ?? ((m as { shouldQuery?: boolean }).shouldQuery === false ? 'control' : 'user')
      ops.push({
        operationId: uuid,
        dispatchOrdinal: entry?.dispatchOrdinal ?? writer.nextDispatchOrdinal(),
        kind,
        payload: (entry?.payload ?? m) as DispatchOp['payload'],
        ...(entry?.providerPayload !== undefined ? { providerPayload: entry.providerPayload } : {}),
      })
    }
    // 3. undelivered supplements → replayed as normal queued user turns.
    const supplements = (s.services.handle as ProviderSessionHandle & { drainSupplements?: () => Array<{ uuid: string }> }).drainSupplements?.() ?? []
    const suppRestores: Array<{ uuid: string; userMsg: SDKUserMessage }> = []
    for (const { uuid } of supplements) {
      const userMsg = s.runtime.dispatch.steeredInFlight.get(uuid)
      s.runtime.dispatch.steeredInFlight.delete(uuid)
      if (!userMsg) {
        log.warn(`[session ${s.meta.id}] rebuild drain: supplement ${uuid} had no in-flight payload (already delivered/withdrawn)`)
        continue
      }
      suppRestores.push({ uuid, userMsg })
      const entry = ledger.get(uuid)
      ops.push({
        operationId: uuid,
        dispatchOrdinal: entry?.dispatchOrdinal ?? writer.nextDispatchOrdinal(),
        kind: 'supplement',
        payload: (entry?.payload ?? userMsg) as DispatchOp['payload'],
      })
    }
    ops.sort((a, b) => a.dispatchOrdinal - b.dispatchOrdinal)
    try {
      await writer.drainToPending(ops)
    } catch (err) {
      // Durable preservation failed — restore every live home so no input is lost
      // (review #3, mirrors interrupt's restoreQueued). The turn is still active
      // (drain runs before the interrupt), so re-enqueue queues rather than
      // direct-hand-off consumes. Rethrow so the executor aborts the quiesce.
      writer.restoreQueued(queuedOps)
      for (const m of hostMsgs) {
        if (typeof (m as { uuid?: unknown }).uuid === 'string') s.services.handle.enqueueUserMessage(m)
      }
      for (const { uuid, userMsg } of suppRestores) {
        s.runtime.dispatch.steeredInFlight.set(uuid, userMsg)
        const enq = (s.services.handle as ProviderSessionHandle & { enqueueSupplement?: (e: { uuid: string; text: string }) => boolean }).enqueueSupplement
        enq?.call(s.services.handle, { uuid, text: userTextOf(userMsg) })
      }
      log.error(`[session ${s.meta.id}] rebuild drain commit failed; restored ${ops.length} input(s) to live queues: ${(err as Error).message ?? err}`)
      throw err
    }
    if (ops.length > 0) {
      log.info(`[session ${s.meta.id}] rebuild quiesce drained ${ops.length} input(s) to pending (preserve-replay)`)
    }
    return ops
  }

  /** Resume replay of drained-to-pending inputs (spec §8.1 step 6, Task 5).
   *  Iterates the preserved entries in dispatchOrdinal order: a control seed
   *  re-dispatches via sendControlMessage (before its dependent turn), a
   *  supplement becomes a normal queued user turn, and a user turn keeps its
   *  original order. An entry whose prompt was never published (queued-not-
   *  published origin) is materialized first (seq + ring + broadcast) so its
   *  prompt precedes its assistant reply; an already-published entry dispatches
   *  without re-materializing. Each dispatched entry advances past
   *  drained-to-pending (enqueue-attempted) so a crash mid-replay surfaces it for
   *  manual recovery rather than stranding it. */
  private async replayDrained(id: string): Promise<void> {
    const view = this.transcript.pendingRecoveryOf(id)
    const drained = view?.drainedToPending ?? []
    if (drained.length === 0) return
    const s = this.sessions.get(id)
    if (!s || !s.runtime.turn.running) return
    const writer = this.transcript.writerFor(id)
    // RF5 (final review #3): seed the dispatch-ordinal floor past every replayed
    // entry (drained is non-empty here) so a later new send allocates ABOVE them
    // — a SECOND drain while a replayed entry is still unconsumed must keep the
    // original user-turn order, not sort the new send before the older replay.
    writer.seedDispatchOrdinal(Math.max(...drained.map((o) => o.dispatchOrdinal)))
    const dispatched = new Set<string>()
    // Entries are sorted by dispatchOrdinal (classifyPendingInputs). Advance each
    // entry's durable state to enqueue-attempted BEFORE its own provider call
    // (spec §8.1, review #2): a crash mid-loop then leaves already-dispatched
    // entries as dispatch-unknown (manual recovery), never drained-to-pending —
    // so the durable-bucket replay (#1) cannot double-dispatch them.
    const advance = async (op: PendingInputOp): Promise<boolean> => {
      try {
        await writer.markDrainedDispatched([{ operationId: op.operationId, dispatchOrdinal: op.dispatchOrdinal, kind: op.kind ?? 'user', payload: op.payload }])
        return true
      } catch (err) {
        log.warn(`[session ${id}] drained-replay state commit failed for ${op.operationId} (tail stays pending): ${(err as Error).message ?? err}`)
        return false
      }
    }
    // Re-register the dispatch ledger for every replayed entry (final review
    // #3): a subsequent drainInputQueue joins the live queues against this
    // ledger, so an unconsumed replayed entry keeps its ORIGINAL ordinal/kind/
    // PUBLIC payload (never the resolved forSdk form — the drain re-resolves
    // attachments at replay, exactly as the send sites store the public form).
    // Registered BEFORE the provider call so a synchronous consume (native
    // direct hand-off) drops it again — the ledger holds only the unconsumed
    // set (onInputConsumed owns the drop, unchanged).
    const registerLedger = (op: PendingInputOp): void => {
      ;(s.runtime.dispatch.dispatchLedger ??= new Map()).set(op.operationId, {
        kind: op.kind ?? 'user',
        dispatchOrdinal: op.dispatchOrdinal,
        payload: op.payload as SDKUserMessage,
      })
    }
    for (const op of drained) {
      const kind = op.kind ?? 'user'
      if (kind === 'control') {
        if (!(await advance(op))) break
        registerLedger(op)
        const control = s.services.handle.sendControlMessage
        if (typeof control === 'function') control.call(s.services.handle, op.payload as AgentUserMessage)
        else s.services.handle.enqueueUserMessage(op.payload as AgentUserMessage)
      } else {
        // Re-resolve attachment file blocks from the public payload (spec §10).
        // On failure STRAND the unresolved tail (review #4, mirrors
        // recoverPendingInputs): dispatching the public form would durably corrupt
        // the provider log with path-less file handles. The tail keeps its durable
        // drained-to-pending state + deletion guard for a later resume.
        let providerPayload: unknown
        try {
          providerPayload = await this.recoveredProviderPayload(id, op.payload)
        } catch (err) {
          log.warn(
            `[session ${id}] drained-input attachment re-resolution failed for ${op.operationId} ` +
            `(${drained.length - dispatched.size} input(s) stay pending): ${(err as Error).message ?? err}`,
          )
          break
        }
        const forSdk = (providerPayload ?? op.payload) as AgentUserMessage
        const published = this.transcript.cachedTranscriptSeqOfUuid(id, op.operationId) !== undefined
        if (!published) {
          // Materialize: allocate seq + fsync + broadcast BEFORE the provider
          // enqueue, then ring + lifecycle bookkeeping (durable-before-publish).
          await writer.appendDurable(op.payload)
          pushBounded(s.runtime.transcript.history, op.payload as SDKUserMessage, this.historyCap)
          this.turn.afterUserMessagePublished(s)
        }
        // Backfill the promptUuids ledger for EVERY replayed user/supplement turn
        // (review #5) so a later Stop cancelQueued can withdraw it and the heal
        // probe sees it. Guard against duplicating an existing unconsumed entry
        // (the same-process auto path already recorded it at send time); the
        // crash-restart path lacks it (recordPromptUuid persists only at echo).
        if (!(s.runtime.dispatch.promptUuids ?? []).some((e) => e.u === op.operationId && e.c == null)) {
          this.turn.recordPromptUuid(s, op.payload as AnyAgentUserMessage)
        }
        if (!(await advance(op))) break
        registerLedger(op)
        s.services.handle.enqueueUserMessage(forSdk)
      }
      dispatched.add(op.operationId)
    }
    // Consume only the dispatched prefix from the recovery view; the stranded tail
    // keeps its durable state + deletion guard. A re-reconcile resolves dispatched
    // entries via their materialized row / consumed lifecycle.
    if (view) {
      this.transcript.replacePendingRecovery(id, { ...view, drainedToPending: view.drainedToPending.filter((o) => !dispatched.has(o.operationId)) })
    }
    if (dispatched.size > 0) log.info(`[session ${id}] replayed ${dispatched.size} drained input(s) after rebuild`)
    if (dispatched.size < drained.length) {
      log.warn(`[session ${id}] ${drained.length - dispatched.size} drained input(s) stranded for a later resume (resolution/commit failure)`)
    }
  }

  /** Register the file attachments referenced by a session's durable pending
   *  dispatch states with the upload reference index (spec §10), so a deletion
   *  cannot remove a file a crash recovery is about to re-dispatch. The live
   *  send lease covers the in-flight window; this covers the post-crash window
   *  where the in-memory lease is gone and the prompt is not yet in the log. */
  private registerPendingInputReferences(id: string, view: PendingInputView): void {
    const ids = new Set<string>()
    // drainedToPending included (review #4): during the drain→rebuild→resume
    // window the in-memory send lease is gone, so a preserved file attachment
    // needs the durable pending-input reference to block a concurrent upload
    // deletion until the replay re-dispatches it.
    for (const op of [...view.queued, ...view.notAttempted, ...view.dispatchUnknown, ...view.drainedToPending]) {
      const content = (op.payload as { message?: { content?: unknown } })?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        const b = block as { type?: unknown; attachment?: { id?: unknown } }
        if (b.type === 'file' && typeof b.attachment?.id === 'string') ids.add(b.attachment.id)
      }
    }
    this.uploadStore?.attachmentReferences.setPendingInputReferences(id, ids)
  }

  /** Rebuild the resolved provider payload for a crash-recovered prompt. The
   *  durable input row stores only the public wire payload (file blocks stripped
   *  of path/modelForm, image blocks kept as refs by publicAttachmentContent),
   *  so recovery re-runs the send-path resolvers before dispatch (spec §10).
   *  Returns undefined when the payload carries no file blocks or image refs —
   *  text/legacy-base64 sends dispatch the public form unchanged, exactly as
   *  sendContent does. */
  private async recoveredProviderPayload(id: string, payload: unknown): Promise<unknown> {
    const msg = payload as { message?: { content?: unknown } }
    const content = msg?.message?.content
    if (!Array.isArray(content)) return undefined
    const hasFiles = content.some((b) => (b as { type?: unknown }).type === 'file')
    const hasImageRefs = content.some((b) => isImageRefBlock(b))
    if (!hasFiles && !hasImageRefs) return undefined
    const fileResolved: ProviderContentBlock[] = hasFiles
      ? await resolveAttachmentContent(content as ProviderInputContentBlock[], {
          sessionId: id,
          signal: new AbortController().signal,
          uploadStore: this.uploadStore,
          stateDir: this.store!.getDir(),
        })
      : content as ProviderContentBlock[]
    const resolved = hasImageRefs
      ? await resolveImageBlocks(fileResolved, {
          signal: new AbortController().signal,
          stateDir: this.store!.getDir(),
        })
      : fileResolved
    // The live path projects images in dispatchUserMessage; recovery enqueues
    // providerPayload verbatim (writer dispatchUser), so project here too.
    // File blocks pass through — each provider owns its file projection.
    const projected = projectImageBlocksForSdk(resolved)
    return { ...(payload as object), message: { ...(msg.message as object), content: projected } }
  }

  /** Re-materialize + re-dispatch crash-recovered prompts (spec §7.2, T7b Task 6).
   *  Called on resume after the projection reconciles and a live handle exists.
   *  `queued`/`notAttempted` ops materialize at the prior turn terminal (seq +
   *  ring + broadcast) and dispatch exactly once — the materialized live row is
   *  the durable evidence that resolves them on any later restart. `dispatchUnknown`
   *  ops (enqueue-attempted, no evidence the provider took them) are surfaced for
   *  manual recovery and NEVER auto re-dispatched (§7.2). */
  private async recoverPendingInputs(id: string): Promise<void> {
    const view = this.transcript.pendingRecoveryOf(id)
    if (!view) return
    const s = this.sessions.get(id)
    if (!s || !s.runtime.turn.running) return
    const recovered = [...view.queued, ...view.notAttempted]
      .sort((a, b) => a.dispatchOrdinal - b.dispatchOrdinal)
    if (recovered.length > 0) {
      const writer = this.transcript.writerFor(id)
      // Re-resolve attachment file blocks per op (spec §10): the durable input
      // row stores only the PUBLIC payload (publicAttachmentContent strips
      // path/modelForm), so the provider payload must be rebuilt through the
      // same resolver sendContent uses — dispatching the public form would
      // durably corrupt the log with path-less file handles. Enqueue per op so
      // a resolution failure strands only the unresolved tail (its durable
      // state + deletion guard stay intact for a later resume), never the
      // already-resolved prefix.
      const handed = new Set<string>()
      for (const op of recovered) {
        let providerPayload: unknown
        try {
          providerPayload = await this.recoveredProviderPayload(id, op.payload)
        } catch (err) {
          log.warn(
            `[session ${id}] pending-input attachment re-resolution failed for ${op.operationId} ` +
            `(${recovered.length - handed.size} prompt(s) stay pending): ${(err as Error).message ?? err}`,
          )
          break
        }
        writer.enqueueRecovered([{
          operationId: op.operationId,
          dispatchOrdinal: op.dispatchOrdinal,
          kind: 'user' as const,
          payload: op.payload,
          ...(providerPayload !== undefined ? { providerPayload } : {}),
        }])
        handed.add(op.operationId)
      }
      if (handed.size > 0) {
        try {
          await writer.materializeQueued()
          log.info(`[session ${id}] recovered ${handed.size} pending prompt(s) after restart`)
        } catch (err) {
          log.warn(`[session ${id}] pending-input recovery failed: ${(err as Error).message ?? err}`)
        }
      }
      // Consume only the ops handed to the writer: the materialized live rows
      // (or the writer's in-memory queue on a failed materialize) own them now,
      // so a re-reconcile cannot re-dispatch them. An unresolved tail keeps its
      // durable state + deletion guard for a later resume.
      this.transcript.replacePendingRecovery(id, {
        ...view,
        queued: view.queued.filter((op) => !handed.has(op.operationId)),
        notAttempted: view.notAttempted.filter((op) => !handed.has(op.operationId)),
      })
    }
    if (view.dispatchUnknown.length > 0) {
      log.warn(
        `[session ${id}] ${view.dispatchUnknown.length} dispatch-unknown prompt(s) await manual recovery ` +
        `(enqueue-attempted with no provider evidence; not auto re-dispatched)`,
      )
    }
  }

  /** The quiesce blockers currently keeping a pending rebuild from firing
   *  (spec §8.1, Task 6) — the reportable mirror of `quiesceEligible`. Each
   *  predicate maps to one RebuildBlocker; executing turn/tool/send/exec work
   *  and the clearing/handoff mutation windows all report as `turn`. */
  private rebuildBlockersOf(s: Session): RebuildBlocker[] {
    const blockers: RebuildBlocker[] = []
    if (
      s.runtime.turn.clearing || s.runtime.compaction.handoffAbort
      || s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true
      || this.turn.hasInFlightSend(s)
      || this.exec.isRunning(s)
    ) blockers.push('turn')
    if (this.taskWork.backgroundWorkCount(s) > 0) blockers.push('background-task')
    if (this.pluginInvocationProbe?.(s.meta.id) === true) blockers.push('plugin-invocation')
    if (!this.subscriptionHub.allSubscribersCapable(s.meta.id)) blockers.push('client-upgrade')
    return blockers
  }

  /** Remove a session's provider-side transcript. Providers that own their
   *  storage (the native log directory) expose `deleteTranscript`; a provider
   *  without it falls back to the legacy CLI JSONL helpers (kept so deleting
   *  a legacy session still cleans its `~/.claude/projects` file), and the
   *  caller keeps invalidating the JSONL page cache. `single` selects
   *  deleteTranscriptFile vs deleteTranscriptFiles on the fallback. */
  /** Delete a session for good: close its Query AND erase its persistence
   *  entry. The SDK transcript stays on disk unless deleteTranscript is true. */
  async delete(id: string, opts?: { deleteTranscript?: boolean }): Promise<void> {
    return this.deletionCoordinator.delete(id, opts)
  }

  /** Destroy a provider handle. Native's destroy() resolves once the core is
   *  closed — there is no subprocess to wait for. */
  destroyProviderHandle(handle: ProviderSessionHandle, reason?: string): Promise<void> {
    return this.lifecycle.destroyProviderHandle(handle, reason)
  }

  /** Close the Query and drop the in-memory session, but keep metadata on
   *  disk so the user can resume it later. Used for explicit deletion and
   *  during graceful shutdown.
   *
   *  `terminated`: when true, the session is marked terminated in the
   *  persistence store (prevents future resume) — used on explicit delete
   *  and when the Query itself has ended. Default false.
   *
   *  `removeFromStore`: when true, drop the session's persisted meta AND
   *  broadcast `removed` (instead of a dormant `update` + writeStore). The
   *  on-disk transcript is NOT touched, so the session stays resumable via
   *  `adoptDiskSession` — only the sidebar/sessions.json entry is dropped.
   *  Used by `clear()` so a cleared session doesn't linger as a dormant
   *  sidebar entry. Default false. */
  unload(id: string, opts: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean } = {}): Promise<void> {
    return this.lifecycle.unload(id, opts)
  }

  /** List sessions: everything currently live + everything in the store
   *  that isn't live (as "hibernated" entries). */
  list(): SessionInfo[] {
    return this.catalog.list()
  }

  /** Adopt session-index changes written by another host sharing the state
   *  root and broadcast them to connected clients. Called by the host's
   *  poller; it never writes the index itself. */
  async syncSessionIndexFromDisk(): Promise<void> {
    if (!this.store) return
    // A local flush may have merged the other host's rows before this tick;
    // drain that adoption diff first, then read the file for anything since.
    this.broadcastSessionIndexDiff(this.store.drainAdoptedRemote())
    this.broadcastSessionIndexDiff(await this.store.syncFromDisk())
  }

  private broadcastSessionIndexDiff(diff: StoreIndexSync<SessionMeta>): void {
    for (const meta of diff.created) {
      if (this.sessions.has(meta.id) || this.deferredPublications.has(meta.id)) continue
      if (this.deletion.isTombstoned(meta.id)) continue
      this.broadcastGlobal({ kind: 'created', session: this.infoFromMeta(meta) })
    }
    for (const { previous, next } of diff.updated) {
      if (this.sessions.has(next.id) || this.deferredPublications.has(next.id)) continue
      if (this.deletion.isTombstoned(next.id)) continue
      // The store's raw comparison catches metadata churn; broadcast only
      // when the projected SessionInfo actually changes.
      if (JSON.stringify(this.infoFromMeta(previous)) === JSON.stringify(this.infoFromMeta(next))) continue
      this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(next) })
    }
    for (const id of diff.removed) {
      if (this.sessions.has(id) || this.deferredPublications.has(id)) continue
      this.broadcastGlobal({ kind: 'removed', id })
    }
  }

  /** Coarse per-session activity snapshot for host-side watchers (App Plugin
   *  background code that must NOT see the transcript). One entry per live
   *  session carrying the lifecycle + usage signals a polling plugin needs to
   *  pick an idle candidate — `pendingTurns`/`pendingPermissions` to skip
   *  working sessions, `historyLength` to skip thin ones, `lastActivityAt`
   *  for the idle clock. */
  listActivity(): SessionActivity[] {
    return this.catalog.listActivity()
  }

  /** List sessions resumable from disk via the SDK's `listSessions()`.
   *
   *  Unlike `list()` (which only knows about sessions THIS app created /
   *  persisted), this scans `~/.claude/projects/` for every transcript —
   *  including sessions the `claude` CLI created directly in the same
   *  project dirs, which never appear in our sidebar. That's the whole
   *  point of the /resume picker.
   *
   *  Each result is annotated against our live + persisted state:
   *    - `known`      — already in our store or in memory
   *    - `running`    — has a live Query right now
   *    - `terminated` — we've marked it un-resumable (e.g. transcript gone)
   *
   *  `dir` scopes to a project directory (and its worktrees); omit for all
   *  projects. Sorted newest-first by `lastModified`. SDK errors degrade to
   *  an empty list (mirrors hasSdkTranscript's fail-soft style). */
  async listResumable(opts?: { dir?: string }): Promise<ResumableSession[]> {
    return this.catalog.listResumable(opts)
  }

  /** List external transcripts the active host importers can see. T0 has one
   *  first-party adapter (Claude CLI); rows carry an opaque ref and never a
   *  filesystem path. Per-importer failures are returned as diagnostics. */
  async listImportableTranscripts(opts?: { dir?: string }): Promise<ImportableTranscriptsResponse> {
    return this.catalog.listImportableTranscripts(opts)
  }

  /** Import one scanned external transcript as a native v3 session.
   *
   *  The importer only proposes events; this method owns identity, collision
   *  checks, validation/publication and meta commit. The per-id op lock keeps
   *  two concurrent imports from racing the same target. A source changed
   *  after scan is refused by the registry's fresh stat. */
  async importTranscript(input: { importerId: string; ref: string }): Promise<TranscriptImportResponse> {
    return this.catalog.importTranscript(input)
  }
  /** Total tool-permission requests currently pending across ALL live
   *  sessions. Derived at read time (metrics snapshot) instead of a
   *  manually-maintained gauge — a per-session `pending.size` written to a
   *  global gauge would be last-writer-wins, and every future
   *  pending-clearing path (denyAll, abort, decide) would have to remember
   *  to update it. */
  totalPendingPermissions(): number {
    let total = 0
    for (const s of this.sessions.values()) total += this.permBroker.pendingCount(s)
    return total
  }

  /** Cheap count of all sessions (live + persisted) without allocating
   *  a full SessionInfo list. Use for health probes etc. */
  sessionCount(): number {
    if (!this.store) return this.sessions.size
    // Start with the store count, then add live sessions that are NOT
    // yet persisted (e.g. just created). This avoids allocating an array
    // from store.list() and is equivalent to the original
    // live + (store - overlap) formula.
    let count = this.store.count()
    for (const id of this.sessions.keys()) {
      if (!this.store.has(id)) count++
    }
    return count
  }

  /** Whether this process holds a live handle for the session. */
  isSessionLive(id: string): boolean {
    return this.sessions.has(id)
  }

  /** Read-only cross-host ownership probe: true only when the session exists
   *  and another host/process holds its native writer lease. */
  isSessionHeldElsewhere(id: string): boolean {
    if (this.sessions.has(id)) return false
    if (this.store && !this.store.get(id)) return false
    return this.sessionHeldElsewhere(id)
  }

  /** Whether a previously sent prompt uuid is still unconsumed on the live
   *  session (used by automation coalescing). */
  isPromptPending(id: string, uuid: string): boolean {
    const s = this.sessions.get(id)
    if (!s) return false
    return (s.runtime.dispatch.promptUuids ?? []).some((e) => e.u === uuid && e.c == null)
  }

  get(id: string): SessionInfo {
    return this.catalog.get(id)
  }

  /** Everything an auxiliary LLM call needs for a session: the resolved model
   *  plus the credentials of the SESSION's own profile — the subscription its
   *  CLI subprocess already runs on. A session pinned to a non-active profile
   *  must not send its recap to another profile's endpoint (one profile's
   *  model id on another profile's URL is a 401/404 for every gateway).
   *
   *  Model resolution: the profile's `recapModel` override, else the session's
   *  own model; `autoClassifierModel` is global, not per-profile, and is
   *  therefore applied only to sessions on the active profile. Works for live
   *  and dormant sessions alike. */
  auxTargetFor(
    id: string,
    field: 'recap' | 'commitMessage' | 'classifier' | 'pluginAi',
  ): AuxLlmTarget | undefined {
    const live = this.sessions.get(id)
    const session = live ? live.meta : this.store?.get(id)
    if (!session) return undefined
    // A LIVE session must mirror what its subprocess is really running with:
    // the profile captured at spawn — activating another profile does not
    // re-resolve a running session's model or credentials, only a restart
    // does. A dormant session has no subprocess, so its persisted pin decides,
    // else the active profile it would be resumed with.
    const profile = effectiveProfileFor(live ? live.runtime.capabilities.spawnProfile.id : session.profileId)
    const fallback = session.model
    // autoClassifierModel is a GLOBAL setting (no profile carries it), so it is
    // only meaningful for a session running on the profile it was written for.
    // Applying it to a session on another provider would hand that provider a
    // model id it does not serve — the exact misroute this resolution exists to
    // prevent.
    // `pluginAi` (an app plugin's `ai.request` scoped to a session) and
    // `commitMessage` (the Git panel's generator) have no config field of their
    // own, so they take the session's own model.
    const override = field === 'recap'
      ? profile.recapModel
      : field === 'classifier' && profile.id === defaultConfig.activeProfileId
        ? defaultConfig.autoClassifierModel
        : ''
    return {
      model: override || fallback,
      protocol: profileProtocol(profile),
      baseUrl: profile.baseUrl,
      authToken: profile.authToken,
    }
  }

  /** Snapshot of the in-memory message history for a live session.
   *  Returns null for dormant (not-in-memory) sessions. */
  getHistory(id: string): SDKMessage[] | null {
    return this.catalog.getHistory(id)
  }

  /** Offset-paginated read of a session's FULL transcript from disk, used by
   *  the frontend to lazy-load messages evicted from the in-memory ring.
   *  Works for dormant sessions too — reads the JSONL directly and does not
   *  require the session to be live. The session must exist in the store
   *  (404 otherwise); a session that never wrote a transcript returns an
   *  empty page. */
  async getHistoryPage(id: string, opts: { before?: number; beforeUuid?: string; limit: number }): Promise<HistoryPage> {
    return this.catalog.getHistoryPage(id, opts)
  }

  async searchMessages(query: string, opts: { limit?: number; sessionId?: string; cwd?: string } = {}): Promise<MessageSearchHit[]> {
    return this.catalog.searchMessages(query, opts)
  }

  /**
   * Whether quitting now would interrupt user-visible work. Checks LIVE
   * sessions only (a dormant session has no pump, so it cannot be running),
   * and treats non-terminal non-ambient task records as work because a
   * background shell/subagent can outlive its parent turn.
   *
   * The desktop host calls this before showing its quit confirmation. It is
   * deliberately not built on `debugSessions()` — that is the dev-only
   * `appdebug` surface, not a lifecycle contract.
   */
  inspectQuit(): { activeTasks: boolean } {
    for (const s of this.sessions.values()) {
      if (s.meta.terminated) continue
      if (sessionInterruptsQuit({
        pendingTurns: s.runtime.turn.pendingTurns,
        turnActive: s.runtime.turn.turnActive === true,
        pendingPermissions: this.permBroker.pendingCount(s),
        queueDepth: s.services.handle.queueDepth,
        clearing: s.runtime.turn.clearing === true,
        handoffActive: s.runtime.compaction.handoffAbort !== undefined,
        // Same "background work" rule as quiesce eligibility: running/stopped
        // shells, workflows, and backgrounded subagents; foreground work is
        // already covered by pendingTurns/turnActive, and ambient/skipTranscript
        // records are CLI housekeeping.
        backgroundTasks: this.taskWork.backgroundWorkCount(s),
      })) return { activeTasks: true }
    }
    return { activeTasks: false }
  }

  shutdown(): Promise<void> {
    return this.lifecycle.shutdown()
  }

  // --- internals ---

  private require(id: string): Session {
    const s = this.sessions.get(id)
    if (!s) throw new HttpError(404, `session ${id} not found`)
    return s
  }

  /** Like require(), but additionally ensures the session is alive and
   *  the Query is still running — the precondition for send/sendContent. */
  private requireRunnable(id: string): Session {
    const s = this.require(id)
    if (s.meta.terminated) {
      log.warn(`[session ${id}] send rejected — session is terminated`)
      throw new HttpError(410, `session ${id} is terminated`)
    }
    if (!s.runtime.turn.running) {
      log.warn(`[session ${id}] send rejected — session is not running`)
      throw new HttpError(409, `session ${id} is not running; resume it first`)
    }
    return s
  }

  /** Reject user-input turns during a provider transition when the current
   *  handle cannot safely accept them. The closed-handle check is the
   *  invariant: never acknowledge or broadcast a user turn after its provider
   *  input has closed — a push to an ended Pushable is silently dropped, so
   *  the UI would paint a bubble the SDK never sees.
   *
   *  The clean-exit / auto-resume gap is deliberately NOT a
   *  rejection reason: autoResume keeps the old handle's input queue OPEN
   *  while it builds resume options, and respawnInPlace drains that queue
   *  (drainQueuedInput) and re-enqueues onto the fresh handle — so a turn
   *  sent during the resume window is carried to the new Query as its next
   *  input, not lost. Rejecting every in-gap send would degrade the normal
   *  resume experience for the sake of a transient state the carryover
   *  already handles. Applied to send()/sendContent() only — NOT clear() (the
   *  reset escape hatch must stay usable during recovery) or execInSession
   *  (local !bash, doesn't touch the SDK handle). */
  private requireSendable(id: string): Session {
    const s = this.requireRunnable(id)
    if (s.runtime.compaction.handoffAbort) {
      throw new HttpError(409, `session ${id} is handing off; retry when the new session is ready`)
    }
    if (s.services.handle.closed) {
      log.warn(`[session ${id}] send rejected — provider input is closed`)
      throw new HttpError(409, `session ${id} is not ready for input; retry shortly`)
    }
    return s
  }

  /** Like require(), but additionally insists the Query is still live.
   *  Use for any method that forwards a control request to the SDK — the
   *  subprocess's stdin is closed once `running` flips to false, so a
   *  subsequent `supportedModels` / `getContextUsage` / etc. would otherwise
   *  throw `ProcessTransport is not ready for writing` from deep in the
   *  SDK and end up as an unhandled error in the Hono router. */
  private requireLive(id: string): Session {
    const s = this.require(id)
    if (!s.runtime.turn.running) {
      throw new HttpError(410, `session ${id} is not running`)
    }
    return s
  }

  private requireProviderCapability(
    providerName: string,
    capability: keyof ProviderCapabilities,
    action: string,
  ): void {
    const provider = this.providers.get(providerName)
    if (!provider.capabilities[capability]) {
      throw new HttpError(501, `provider ${providerName} does not support ${action}`)
    }
  }

  /** Capabilities of a provider, the single idiom for provider-specific manager
   *  behavior (reads a flag instead of hardcoding a provider name). Callers
   *  include disk/body-derived names (create's body.provider, resume's
   *  meta.provider), not only live sessions: ProviderRegistry.get throws
   *  HttpError(400) for an unknown name, so an unregistered provider surfaces
   *  as a 400 rather than a silent capability-less fallback. */
  private capsOf(provider: string): ProviderCapabilities {
    return this.providers.get(provider).capabilities
  }

  private requireHandleMethod<T extends (...args: never[]) => unknown>(
    s: Session,
    method: keyof ProviderSessionHandle,
    action: string,
    capability?: keyof ProviderCapabilities,
    opts?: ControlWrapOpts,
  ): T {
    if (capability) this.requireProviderCapability(s.meta.provider, capability, action)
    const fn = s.services.handle[method]
    if (typeof fn !== 'function') {
      throw new HttpError(501, `provider ${s.meta.provider} does not support ${action}`)
    }
    const bound = fn.bind(s.services.handle) as (...args: never[]) => unknown
    // Wrap so every SDK control failure surfaces as a semantic 502 naming the
    // action, instead of a bare 500 with an opaque SDK error string (e.g. an
    // MCP reconnect surfacing "Connection closed"). Facts only — the action
    // label plus the upstream error text; HttpErrors (phase guards, 501s)
    // pass through untouched and are never re-wrapped.
    const wrapped = async (...args: never[]) => {
      try {
        return await bound(...args)
      } catch (err) {
        // The instanceof pre-check is load-bearing beyond dedup with
        // controlHttpError's own pass-through: it keeps phase-guard HttpErrors
        // (interrupt-while-idle, capability 501s, …) out of the warn log —
        // those are expected client-visible responses, not anomalies.
        if (err instanceof HttpError) throw err
        log.warn(`[session ${s.meta.id}] ${action} failed:`, err)
        throw controlHttpError(action, err, opts)
      }
    }
    return wrapped as T
  }

  private sessionInfoContext(): SessionInfoProjectionContext {
    return {
      defaultProvider: this.defaultProvider,
      capsOf: (provider) => this.capsOf(provider),
      terminalSupported: this.terminalService.isSupported(),
      terminalRunning: (id) => this.terminalService.isRunning(id),
      teamModeEnabled: (rootId) => this.teamHost.isTeamEnabled(rootId),
    }
  }

  /** Assemble the live-only SessionInfo fields from the live Session/handle.
   *  Everything else comes from the shared projectSessionInfo base. */
  private liveInfoOverlay(s: Session): SessionLiveOverlay {
    const isWorking = s.runtime.turn.running && s.runtime.turn.pendingTurns > 0
    return {
      subscribers: s.runtime.channels.subscribers.size,
      messageCount: s.runtime.transcript.history.length + s.runtime.transcript.subagentHistory.length,
      betas: s.meta.betas,
      fastModeState: s.runtime.capabilities.fastModeState,
      fastModeSupported: s.runtime.capabilities.fastModeSupported,
      sandbox: s.services.handle.getSandboxStatus?.(),
      compacting: s.runtime.compaction.compacting,
      effortOptions: s.runtime.capabilities.effortOptions,
      effortDefault: s.runtime.capabilities.effortDefault,
      thinkingSupported: s.runtime.capabilities.thinkingSupported,
      steeringSupported:
        (s.services.handle as ProviderSessionHandle).steeringActive ??
        this.capsOf(s.meta.provider).supportsSteering,
      running: s.runtime.turn.running,
      working: isWorking,
      workingSince: isWorking ? s.runtime.turn.workingSince : undefined,
      // Background (async) subagents still in flight. The parent turn may
      // have completed (working=false) while these keep running; the sidebar
      // uses the count to show a 'waiting' state instead of plain 'live'.
      //
      // Counted from the folded task map, NOT from the background-watcher
      // registry: the CLI's SubagentStop hook fires BOTH at a subagent's
      // final stop and at a pause where it still has live background work of
      // its own (probe-verified — the hook's background_tasks list is the
      // parent session's in-flight set and lags the stop edge, so it cannot
      // discriminate). Settling the watcher on a pause deleted its registry
      // entry early and let this count hit 0 while subagents were still
      // pending — the sidebar's waiting → live flicker. The task map instead
      // tracks liveness from the CLI's own authoritative in-flight list
      // (reconcileTasksFromStopHook) and stays correct across pauses.
      backgroundSubagentCount: this.taskWork.backgroundSubagentCount(s),
      pendingPermissionCount: this.permBroker.pendingCount(s),
      phase: this.phaseOf(s),
      // Runtime-only: the turn-complete toast reads this from the
      // session-update that flips `working` to false. Deliberately live-only
      // (never persisted). Cleared when a turn is dispatched or first
      // observed, so a turn ending without a result cannot re-announce an
      // unrelated reply.
      lastTurnSummary: s.runtime.turn.lastTurnSummary,
      recap: s.runtime.transcript.recap,
      skillOverride: s.runtime.ramOverrides.skillOverride,
      transcriptDegraded: this.transcript.isDegradedSync(s.meta.id),
      firstPartyRevision: s.runtime.capabilities.firstPartyRevision,
    }
  }

  private info(s: Session): SessionInfo {
    return projectSessionInfo(s.meta, this.liveInfoOverlay(s), this.sessionInfoContext())
  }

  /** Coarse-grained lifecycle phase. Single source of truth for
   *  client-side gates that today re-derive the same state from the
   *  primitives (working / running / terminated / queueDepth /
   *  pending permissions). The recap auto-fire timer is the first
   *  caller, but anything else that wants "is the session quiet right
   *  now?" should read `phase` rather than re-implementing the rule. */
  phaseOf(s: Session): SessionPhase {
    if (s.meta.terminated) return 'terminated'
    if (!s.runtime.turn.running) return 'dormant'
    // Any in-flight assistant turn, queued user input, unanswered
    // tool-permission prompt, or running background subagent counts as
    // "working" — none of those are safe moments to summarise the
    // conversation (the transcript is still being appended to).
    if (s.runtime.turn.clearing) return 'working'
    if (s.runtime.compaction.handoffAbort) return 'working'
    if (s.runtime.turn.pendingTurns > 0) return 'working'
    if (s.services.handle.queueDepth > 0) return 'working'
    if (this.permBroker.pendingCount(s) > 0) return 'working'
    if (this.taskWork.backgroundSubagentCount(s) > 0) return 'working'
    // A running embedded terminal joins the idle guard exactly like a
    // background subagent: sleep must not silently kill the user's shell.
    if (this.terminalService.isRunning(s.meta.id)) return 'working'
    return 'idle'
  }

  /** Register the app-plugin invocation probe used by quiesceEligible (spec
   *  §8.1). The App Plugin host (AppPluginManager) calls this with a predicate
   *  over its in-flight invocation registry so an accepted plugin command counts
   *  as work that must complete before a rebuild quiesces the session. */
  setPluginInvocationProbe(probe: (sessionId: string) => boolean): void {
    this.pluginInvocationProbe = probe
  }

  /** Whether a live session is quiesced enough to run an ordered rebuild (spec
   *  §8.1). True when there is no executing tool/turn work, no active/waiting
   *  background task, no accepted plugin invocation, and no in-flight send.
   *
   *  Deliberately NOT `phaseOf(s) === 'idle'`: phaseOf maps a broker-blocked
   *  session (pending permission / elicitation / dialog) to 'working', but such
   *  a session IS eligible — the rebuild's first step settles the broker
   *  (denyAll/cancelAll), so a pending prompt must not block the rebuild.
   *
   *  `queuedInputs > 0` rejects ONLY while a turn/tool is actually executing:
   *  a live queued input always carries pendingTurns > 0 (the pump keeps the
   *  working state continuous across back-to-back turns via moreQueued), so the
   *  executing-turn check covers it; broker-blocked and dormant queued input is
   *  a legal drain state (the executor drains/preserves it). */
  quiesceEligible(s: Session): boolean {
    // Mid-unload window (final review #1): running flips false BEFORE the
    // session leaves the map — a torn-down provider is not a quiesce target.
    if (!s.runtime.turn.running) return false
    // Active mutation windows are not quiesced (mirror phaseOf's working maps).
    if (s.runtime.turn.clearing || s.runtime.compaction.handoffAbort) return false
    // Executing turn/tool work. turnActive is the CLI-side proof a turn started;
    // pendingTurns covers a dispatched turn awaiting its result (and the
    // moreQueued bridge between back-to-back turns).
    if (s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true) return false
    // Active/waiting background work — subagents AND shells AND workflows
    // (CLI-authoritative folded task map; see backgroundWorkCount).
    if (this.taskWork.backgroundWorkCount(s) > 0) return false
    // Accepted plugin invocation — registered work that must complete first.
    if (this.pluginInvocationProbe?.(s.meta.id) === true) return false
    // In-flight send (the send lifecycle controller is set until dispatch settles).
    if (this.turn.hasInFlightSend(s)) return false
    // In-flight `!`/`!!` exec (Task 5): a running shell command is executing work
    // that injects a transcript frame on completion — quiescing over it would
    // race its injection against teardown. Wait for it to settle (its completion
    // dispatches a turn whose terminal re-evaluates the scheduler).
    if (this.exec.isRunning(s)) return false
    // Broker-blocked (pending permission/elicitation/dialog) is ELIGIBLE — the
    // rebuild settles it first. Deliberately not checked here.
    return true
  }

  /** Project a persisted meta into the SessionInfo shape. Dormant sessions
   *  have running=false and no live subscribers; messageCount is the last
   *  known value from before the Query was unloaded. */
  private infoFromMeta(meta: SessionMeta): SessionInfo {
    return projectSessionInfo(meta, undefined, this.sessionInfoContext())
  }

  /** Build (or return cached) PumpDeps shared by pump() and autoResume().
   *  All fields reference stable `this` members, so the object is built
   *  once and reused for the lifetime of the SessionManager. */
  private buildPumpDeps(): PumpDeps {
    if (!this.cachedPumpDeps) {
      this.cachedPumpDeps = {
        historyCap: this.historyCap,
        subagentHistoryCap: this.subagentHistoryCap,
        pendingPermissionCount: (s) => this.permBroker.pendingCount(s),
        onTurnSettling: (s, settlesTurn) => this.turn.handleTurnSettling(s, settlesTurn),
        persist: (s) => this.persist(s),
        // The pump's only lifecycle signal; every decision behind it lives
        // on this side of the seam (handlePumpExit), under the op lock.
        onPumpExit: (s, h) => this.lifecycle.handlePumpExit(s, h),
        // The pump's mutating-tool detector calls broadcaster.broadcastGitStatusChanged
        // through the debounce helper. `this` satisfies the SessionBroadcaster
        // interface (subscribeContextUsage, subscribeGitStatus, etc.).
        broadcaster: this,
        // Pump calls this when the SDK-reported fast_mode_state changes.
        // Broadcasts a session-update WITHOUT writing to disk — the runtime
        // fast-mode state is transient and re-reported after respawn, so it
        // doesn't belong in persisted meta.
        broadcastInfo: (s) => {
          if (!this.sessions.has(s.meta.id)) return
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        },
        broadcastCommandsChanged: (id, commands) => this.broadcastCommandsChanged(id, commands),
        recordHookRun: (id, event) => this.recordHookRun(id, event),
        onBackgroundSubagentLaunched: (sessionId, toolUseId, agentId) =>
          this.taskWork.startWatcher(sessionId, toolUseId, agentId),
        // Task* tool_result / genuine user echo → re-derive the tasklist
        // snapshot and push it to the session's tasklist channel.
        onTaskListChanged: (id) => this.broadcaster.broadcastTaskListChanged(id),
        // Whole-log session stats: recompute + push after a step, tool
        // result, or turn settles (the pump gates on the frame types).
        refreshSessionStats: (id) => this.refreshSessionStats(id),
        onTaskNotification: (sessionId, toolUseId) =>
          this.taskWork.cancelWatcher(sessionId, toolUseId),
        // Background-task terminal (spec §8.1, Task 4): a settled background task
        // can clear the last quiesce blocker — re-evaluate the pending rebuild.
        onBackgroundTaskSettled: (sessionId) => this.schedulePendingRebuilds(sessionId),
        // Mirror CLI notification frames onto the global WS channel so
        // App-level code can fire a browser/OS notification even when the
        // session's Chat panel isn't mounted (same rationale as the
        // permission_request mirror).
        onCliNotification: (sessionId, notification) => {
          if (!this.sessions.has(sessionId)) return
          this.broadcastGlobal({ kind: 'cli_notification', sessionId, notification })
        },
        onPromptEcho: (s, echoUuid) => {
          if (this.sessions.has(s.meta.id)) this.turn.onPromptEcho(s, echoUuid)
        },
        recordTurnAnchor: (sessionId, assistantUuid, completedAt) => {
          // Fire-and-forget on the turn path; a missed anchor only means
          // that turn can't serve as a discard cut point (recoverable by
          // re-promoting on a later replay of the transcript).
          void this.turnAnchorStore.append(sessionId, { assistantUuid, completedAt })
        },
        recordResultFrame: (sessionId, resultUuid, assistantUuid, result) => {
          // Fire-and-forget; a missed frame only means that turn's result
          // summary (cost/duration) won't show on resume.
          void this.resultFrameStore.append(sessionId, { resultUuid, assistantUuid, result })
        },
        recordTasksSnapshot: (sessionId) => this.taskWork.recordSnapshot(sessionId),
        recordTurnSnapshot: (sessionId, resultUuid, assistantUuid) => {
          // Fire-and-forget on the turn path; a missed record only costs
          // this turn's changed-files card. The service's internal lock
          // serializes against any concurrent rewind for the same session.
          const session = this.sessions.get(sessionId)
          const cwd = session?.meta.cwd
          if (!session || !cwd) return
          // Capture the state object now: a queued next turn replaces
          // session.turnSnapshot before this async work finishes.
          const state = session.runtime.transcript.turnSnapshot
          void (async () => {
            try {
              const summary = await this.snapshots.recordTurn({
                sessionId,
                cwd,
                resultUuid,
                assistantUuid,
                startTree: state?.startTree ?? null,
                captures: state?.captures ?? new Map(),
              })
              if (session.runtime.transcript.turnSnapshot === state) session.runtime.transcript.turnSnapshot = undefined
              if (summary) {
                this.turn.pushMessageStatus(sessionId, { kind: 'turn-changes', sessionId, summary })
              }
            } catch (err) {
              log.warn(`[session ${sessionId}] turn snapshot failed: ${(err as Error).message ?? err}`)
            }
          })()
        },
        // The pump asks for a context-usage reconciliation after every
        // non-empty result — the manager owns the getContextUsage control
        // call (see reconcileContextUsage for the aggregate-payload bug
        // this corrects).
        reconcileContextUsage: (s) => this.usageCompaction.reconcileContextUsage(s),
        // Zero-turn Context bar seed — see seedContextUsage. Fired here on
        // the init handshake as a free retry when the spawn-time probe
        // timed out (the cache/in-flight guards make it a no-op otherwise).
        seedContextUsage: (s) => this.usageCompaction.seedContextUsage(s),
        // Transcript seq assignment (Task 3) + live anomaly detection (auto-
        // rebuild Task 3): seq-assign every durable message at ingestion,
        // BEFORE the ring append + broadcast. A 'rebuild-required' verdict
        // suppresses both for the triggering result/completion frame.
        onDurableMessage: (s, msg) => this.transcript.ingestDurableMessage(s, msg),
        // Retraction eviction (Task 5): the CLI retracted already-streamed
        // messages (model_refusal_fallback). Tombstone them in the seq
        // store and broadcast messages-evicted. Fire-and-forget: the pump
        // loop must not block on the reconcile/append, and eviction is
        // durable via the sidecar even if no tab is attached to see the
        // frame.
        onTranscriptEvict: (id, uuids) => this.transcript.evictTranscriptAndBroadcast(id, uuids),
      }
    }
    return this.cachedPumpDeps
  }

  private async pump(session: Session): Promise<void> {
    return pumpSession(session, this.buildPumpDeps())
  }

  /** Per-session operation lock (keyed by session id). Lifecycle operations
   *  and meta-persisting setters are serialized per session so they can't
   *  interleave across their awaits — e.g. a clear() and a fork() of the same
   *  session, a setProfile() racing a restart(), or a rename() landing inside
   *  resume()'s probe window (spawn's writeStore is a wholesale replace from a
   *  snapshot, so an interleaved field update would be reverted). Re-entrant
   *  per async context with released tokens — see session-op-lock.ts — so the
   *  nested public→public chains below just work.
   *
   *  Classification of every public method that reaches persist() /
   *  writeStore() / store.upsert() / store.patch():
   *
   *  LOCKED (body runs under opLock.run(id)):
   *    resume            — via resumeInFlight coalescing (concurrent calls get
   *                        the SAME promise; only the first takes the lock)
   *    fork              — key = SOURCE id. Takes the NEW id's lock briefly
   *                        (setFastMode re-apply); nothing holding a new id
   *                        ever waits on its source, so no ordering cycle.
   *    discard           — nests fork (re-entrant)
   *    clear             — a concurrent clear while one is in flight still
   *                        returns the current info at once (s.clearing fast
   *                        path, checked before queueing)
   *    restart, sleep, setCwd, rename, setPinned
   *    delete            — queueing bounded by deleteLockMaxWaitMs, then runs
   *                        anyway (escape hatch vs a setter wedged on an SDK
   *                        control request that never answers)
   *    setProfile        — nests restart (re-entrant)
   *    send, sendContent — attachment resolution + dispatch hold the same lock
   *                        from admission through the lifecycle recheck.
   *    setModel, setPermissionMode, setThinking, setPrefs,
   *    setCliDebug, setFirstPartyTool (setAppTools nests it), setMcpServers,
   *    attachGlobalMcpServer, detachGlobalMcpServer, setSkillOverride,
   *    setPluginSessionSettings
   *    applyFlagSettingAndPersist — the sole persist path of setAgent,
   *                        applyHooks, setFastMode,
   *                        setEffortLevel,
   *                        togglePlugin; locked there.
   *
   *  NOT LOCKED:
   *    compact           — its summary is a long outbound model call; holding
   *                        the lock across it would stall Shift+Tab / rename
   *                        for seconds and serialize a mode change made during
   *                        compact BEHIND it (today it is carried to Y). Its
   *                        only mutation is the final clear(), which locks.
   *    autoGenerateTitle — same shape: outbound title call, then a synchronous
   *                        mutation of the live object.
   *    interrupt         — unlocked so Stop can abort the digest stream and
   *                        release a queued send instead of waiting for the lock.
   *    backgroundTasks, stopTask — turn traffic;
   *    decide, answerQuestion, clarifyQuestion, decideElicitation,
   *    decideDialog      — resolve SDK awaiters; must not queue. (decide's
   *                        plan-approval mode switch goes through the locked
   *                        setPermissionMode AFTER the permission resolved.)
   *    reads / queries / subscriptions (list, get, subscribe*, contextUsage, …)
   *    create — fresh random id, nothing to contend with.
   *    unload            — internal primitive used under locks (clear, discard,
   *                        sleep, delete, resume) and by the health monitor /
   *                        shutdown; delete is its locked public entry.
   *    pump-driven       — handlePumpExit takes the lock for its DECISION half
   *                        (auto-resume vs terminate); autoResume and
   *                        respawnInPlace then run inside that locked context.
   *                        Its lock-free fast paths (unloaded / superseded
   *                        handle / pre-stamped terminated) never queue.
   *                        reconcileTasksFromStopHook stays event-driven and
   *                        unlocked, guarded by `clearing` / `terminated` /
   *                        identity checks.
   *
   *  DEADLOCK RULE: a locked op must never await work that runs in a
   *  DIFFERENT async context and itself takes the same session's lock (the
   *  token is per context, so that work would queue behind its own waiter).
   *  The one cross-context await is unload({ terminated: true }) awaiting the
   *  pump (delete, discard with deleteOriginal); unload stamps `terminated`
   *  BEFORE destroying the handle, and handlePumpExit closes a pre-stamped
   *  session lock-free, so the pump's lock acquisition never queues behind a
   *  context that is awaiting that very pump. The await is additionally
   *  capped at 1 s by raceWithFallback. */
  private readonly opLock = new SessionOpLock()

  /** Re-spawn a session's Query in-place on the SAME id (resume). Used by
   *  autoResume. Destroys the old handle, creates a fresh one, resets the
   *  runtime state, and starts a new pump.
   *
   *  Clears `error` / `terminatedReason` so the resumed session is
   *  indistinguishable from a healthy one: a stale error would otherwise make
   *  the NEXT clean idle-exit trip `!session.error && autoResume` = false and
   *  terminate the resumed session, and info() would show a stale error badge.
   *
   *  Throws if createSession fails — callers wrap per their semantics
   *  (autoResume lets it propagate to handlePumpExit). */
  respawnInPlace(session: Session, resumeOpts: Options, destroyReason: string): Promise<void> {
    return this.lifecycle.respawnInPlace(session, resumeOpts, destroyReason)
  }

}

/** Narrow a SnapshotService `RewindPreview` (the in-house shadow-repo
 *  rewind result, which carries a structured `diffs` array) into the
 *  wire `RewindFilesResult` shape the client already consumes. We drop
 *  `diffs` — diffs are reserved for a future Review UI; not sent on
 *  this wire type. `skippedLinks` is always absent (the shadow-repo
 *  path has no symlink/hard-link safety refusal), and the rest passes
 *  through verbatim. */
function narrowRewindPreview(p: RewindPreview): RewindFilesResult {
  const out: RewindFilesResult = { canRewind: p.canRewind === true }
  if (typeof p.error === 'string' && p.error) out.error = p.error
  if (Array.isArray(p.filesChanged) && p.filesChanged.length > 0) {
    out.filesChanged = p.filesChanged.filter((f): f is string => typeof f === 'string' && !!f)
    if (out.filesChanged.length === 0) delete out.filesChanged
  }
  if (typeof p.insertions === 'number' && Number.isFinite(p.insertions)) out.insertions = p.insertions
  if (typeof p.deletions === 'number' && Number.isFinite(p.deletions)) out.deletions = p.deletions
  return out
}
