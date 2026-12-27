// SessionLifecycleCoordinator — session create/resume/respawn/clear/unload/pump-exit/shutdown orchestration.
//
// Owns the lifecycle state machines over the Session pool: spawn wiring,
// resume coalescing/adoption, same-id respawn, clear replacement, unload
// teardown, deferred publication gating, pump-exit/auto-resume and shutdown.
// Domain services and stores are explicit deps; manager-resident helpers enter
// through host callbacks. It never imports SessionManager or the pump loop.

import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import { ONE_M_CONTEXT_BETA } from '../shared/context-steps.js'
import { migrateLegacyGitToolsKey } from '../shared/first-party.js'
import type { HookRuntimeEvent } from '../shared/hooks.js'
import { isValidEffortId, resolveModelCapabilities } from '../shared/model-capability.js'
import { DEFAULT_NEW_SESSION_PERMISSION_MODE } from '../shared/permission-modes.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import { sameActiveWorktreeInfo } from '../shared/session-info.js'
import type { ActiveWorktreeInfo, WorktreeInfo } from '../shared/session-info.js'
import { policyToInitialSkillsOption, resolveEffectiveSkillPolicy, type EffectiveSkillPolicy, type SessionSkillOverride } from '../shared/skills.js'
import { applyToolProfile, extractToolProfile } from '../shared/tool-profile.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import type { AgentUserMessage } from './agent-message.js'
import { completeAutomationTurn } from './automation-turn-events.js'
import { ClientDebugBroker } from './client-debug-broker.js'
import { ClientOperationStore } from './client-operation-store.js'
import { config as defaultConfig, effectiveProfileFor } from './config.js'
import { ElicitationBroker } from './elicitation-broker.js'
import { HttpError } from './errors.js'
import type { ControlWrapOpts } from './errors.js'
import { FILE_REFERENCE_GUIDANCE, withFileReferenceGuidance } from './file-reference-guidance.js'
import { isInsideWorkTree, tryCaptureGitHead, tryCaptureRepoRoot } from './git.js'
import { getParentToolUseId, stampReceivedAt } from './history-utils.js'
import { createLogger } from './log.js'
import { McpConfigStore } from './mcp-config.js'
import { MemoryLoopHost } from './memory-providers/host-memory-loop.js'
import type { SessionMemoryLoop } from './memory-providers/host-memory-loop.js'
import { metrics } from './metrics.js'
import { PermissionBroker } from './permission-broker.js'
import type { BrokerCanUseTool } from './permission-broker.js'
import { SessionStore } from './persistence.js'
import { findProfile, profileDefaultModel } from './profiles.js'
import { PromptUuidStore, rewriteSeedPromptUuids } from './prompt-uuid-store.js'
import type { PromptUuidEntry } from './prompt-uuid-store.js'
import { canAdoptToNative } from './providers/native-availability.js'
import { hasNativeSessionLog, loadNativeSessionLog } from './providers/native/session-log/log.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { AgentProvider, CreateSessionOptions, ProviderCapabilities, ProviderCompactSeed, ProviderSessionHandle } from './providers/types.js'
import { RecapManager } from './recap.js'
import { ResultFrameStore } from './result-frame-store.js'
import { APP_TOOLS_SERVER_NAME } from './sdk-tools/app-tools.js'
import { SessionCatalogService } from './session-catalog.js'
import { SessionControlService } from './session-control.js'
import { SessionDeletionRegistry } from './session-deletion-registry.js'
import { SessionExecController } from './session-exec.js'
import { SessionHealthMonitor } from './session-health.js'
import { isTransientTerminatedReason } from './session-info-projection.js'
import { SessionMcpManager } from './session-manager-mcp.js'
import { sessionMetaForSpawn, sessionMetaFromOptions } from './session-meta.js'
import type { SessionMeta, SessionMetaPatch } from './session-meta.js'
import { SessionOpLock } from './session-op-lock.js'
import { applyStoredSessionInteractions, bindSessionHandle, createPendingSessionServices, wireSpawnSessionInteractions } from './session-services.js'
import { SessionSpawnOptions } from './session-spawn-options.js'
import type { StopHookTaskSummary } from './session-task-events.js'
import { SessionTaskWorkService } from './session-task-work.js'
import { SessionTeamHostAdapter } from './session-team-host.js'
import { SessionTerminalService } from './session-terminal.js'
import { SessionTranscriptCoordinator, backfillSubagentCompletions, mergeResultFrames, projectSeedImageRefs } from './session-transcript.js'
import { SessionTurnController } from './session-turn.js'
import { createSessionRuntime, endAllSubscribers } from './session-types.js'
import type { GlobalSessionEvent, GlobalSubscriber, PermissionRequestSnapshot, ResumableSession, Session, SessionInfo, SessionPhase } from './session-types.js'
import { SessionUsageCompactionCoordinator } from './session-usage-compaction.js'
import { ensureWorktreeForResume, provisionWorktree, removeWorktreeForSession } from './session-worktree.js'
import { SnapshotService } from './snapshot/snapshot-service.js'
import { SnapshotStore } from './snapshot/snapshot-store.js'
import { toolTargetPaths } from './snapshot/tool-targets.js'
import { SteeredStore } from './steered-store.js'
import { publishTranscriptLog } from './transcript-importers/publish.js'
import { TranscriptImporterRegistry } from './transcript-importers/registry.js'
import { TurnAnchorStore } from './turn-anchor-store.js'
import { DialogBroker } from './user-dialog-broker.js'
import { raceWithFallback } from './with-timeout.js'
import { cwdMissing, workingDirMissingMsg } from './working-dir.js'


/** First assistant frame's model id from a disk seed, when present. */
function firstAssistantModel(seed: SDKMessage[] | undefined): string | undefined {
  if (!seed) return undefined
  for (const msg of seed) {
    if ((msg as { type?: string }).type === 'assistant') {
      const model = (msg as { message?: { model?: string } }).message?.model
      if (typeof model === 'string' && model) return model
    }
  }
  return undefined
}

/** Resolve a model id to one the gateway actually accepts. */
export function resolveConfiguredModel(
  model: string | undefined,
  modelList: readonly string[] = defaultConfig.modelList,
): string | undefined {
  if (!model) return undefined
  if (model.includes('/')) return model
  const list = modelList
  if (list.includes(model)) return model
  const matches = list.filter((m) => m.slice(m.lastIndexOf('/') + 1) === model)
  return matches.length === 1 ? matches[0] : model
}

/** Resolve the effective skill policy for a session by combining the session
 *  override with current global config. */
export function effectiveSkillPolicyFor(
  override: SessionSkillOverride | undefined,
): EffectiveSkillPolicy {
  return resolveEffectiveSkillPolicy(
    override,
    defaultConfig.skillLoadMode,
    defaultConfig.enabledSkills,
  )
}

/** Apply a session's effective skill policy to its initial spawn Options. */
function applySkillPolicyToOptions<T extends Options>(
  opts: T,
  override: SessionSkillOverride | undefined,
  preserveBasePolicy = false,
): T {
  if (preserveBasePolicy || opts.skills !== undefined) return opts
  const projected = policyToInitialSkillsOption(effectiveSkillPolicyFor(override))
  if (projected !== undefined) opts.skills = projected
  return opts
}

const log = createLogger('session')

/** Produce a short human-readable summary of a queued user turn for the
 *  ephemeral "undelivered" notices the auto-resume throw-path surfaces when a
 *  window send can't be carried over. Text content is truncated; image blocks
 *  collapse to a "[image]" marker so the notice stays one line. */
function describeUserMessage(msg: AgentUserMessage): string {
  const content = (msg.message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') {
    const t = content.trim()
    return t.length > 120 ? `${t.slice(0, 120)}…` : t
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const raw of content) {
      const b = raw as { type?: unknown; text?: unknown } | null
      if (!b || typeof b !== 'object') continue
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      else if (b.type === 'image') parts.push('[image]')
      else parts.push(`[${String(b.type ?? 'block')}]`)
    }
    const joined = parts.join(' ').trim()
    return joined.length > 120 ? `${joined.slice(0, 120)}…` : joined
  }
  return '(empty message)'
}

export interface SessionLifecycleDeps {
  sessions: Map<string, Session>
  opLock: SessionOpLock
  store: () => SessionStore | undefined
  agentStore: () => AgentStoreReadSurface | undefined
  mcpStore: () => McpConfigStore | undefined
  deferredPublications: Map<string, { joinGroupOf?: string; evictingSource?: boolean; replacesSource?: boolean }>
  autoResumeEnabled: boolean
  catalog: SessionCatalogService
  clientDebugBroker: ClientDebugBroker
  clientOperationStore: ClientOperationStore
  control: SessionControlService
  deletion: SessionDeletionRegistry
  dialogBroker: DialogBroker
  elicitBroker: ElicitationBroker
  exec: SessionExecController
  forwardSubagentText: boolean
  globalSubscribers: Map<string, GlobalSubscriber>
  healthMonitor: SessionHealthMonitor
  historyCap: number
  subagentHistoryCap: number
  mcp: SessionMcpManager
  memoryLoopHost: MemoryLoopHost
  memoryLoops: WeakMap<Session, SessionMemoryLoop>
  permBroker: PermissionBroker
  promptUuidStore: PromptUuidStore
  providers: ProviderRegistry
  recapManager: RecapManager
  resultFrameStore: ResultFrameStore
  snapshots: SnapshotService
  snapshotStore: SnapshotStore
  spawnOptions: SessionSpawnOptions
  steeredStore: SteeredStore
  taskWork: SessionTaskWorkService
  teamHost: SessionTeamHostAdapter
  terminalService: SessionTerminalService
  transcript: SessionTranscriptCoordinator
  transcriptImporters: TranscriptImporterRegistry
  turn: SessionTurnController
  turnAnchorStore: TurnAnchorStore
  usageCompaction: SessionUsageCompactionCoordinator
  host: {
    spawn: (
      id: string,
      opts: Options & { provider?: string },
      customEnv?: Record<string, string>,
      historySeed?: SDKMessage[],
      skillOverride?: SessionSkillOverride,
      prefs?: {
        showPinnedUserMessage?: boolean
        autoRecap?: boolean
        transcriptDetail?: TranscriptDetailMode
        appToolsGit?: boolean
        firstPartyTools?: Record<string, boolean | null>
        pinned?: boolean
      },
      joinGroupOf?: string,
      evictingSource?: boolean,
      promptUuids?: PromptUuidEntry[],
      replacesSource?: boolean,
      toolProfile?: SessionToolProfile,
      preserveBaseSkillPolicy?: boolean,
      deferPublication?: boolean,
    ) => SessionInfo
    respawnFresh: (id: string, meta: SessionMeta) => Promise<SessionInfo>
    respawnInPlace: (session: Session, resumeOpts: Options, destroyReason: string) => Promise<void>
    adoptDiskSession: (id: string) => Promise<SessionMeta | undefined>
    adoptToNativeIfPossible: (meta: SessionMeta) => Promise<SessionMeta>
    destroyProviderHandle: (handle: ProviderSessionHandle, reason?: string) => Promise<void>
    readProviderHistoryPage: (
      providerName: string,
      id: string,
      opts: { before?: number; beforeUuid?: string; limit: number },
    ) => Promise<import('./history-reader.js').HistoryPage>
    defaultProvider: () => string
    info: (s: Session) => SessionInfo
    infoFromMeta: (meta: SessionMeta) => SessionInfo
    patchMeta: (s: Session, patch: SessionMetaPatch) => void
    persist: (s: Session) => void
    updateMeta: (s: Session, patch: SessionMetaPatch, opts?: { touchActivity?: boolean }) => SessionInfo
    writeStore: (s: Session) => void
    broadcastGlobal: (ev: GlobalSessionEvent) => void
    broadcastSystemNotice: (s: Session, text: string) => void
    capsOf: (provider: string) => ProviderCapabilities
    clearTranscriptMissingTermination: (meta: SessionMeta) => SessionMeta
    applyDynamicSkillOverrides: (s: Session) => Promise<void>
    effectiveStartAsAgent: (
      meta: { agent?: string } | undefined,
      what: string,
      id: string,
    ) => string | undefined
    hasSdkTranscript: (meta: { id: string; cwd?: string; provider?: string }) => Promise<boolean>
    loadSidecarImageContent: (id: string) => Promise<Map<string, unknown[]>>
    markTranscriptMissing: (meta: SessionMeta, caller: 'fork' | 'resume') => void
    reconcileTasksFromStopHook: (id: string, tasks: StopHookTaskSummary[]) => Promise<void>
    recordHookRun: (id: string, event: HookRuntimeEvent) => void
    recoverPendingInputs: (id: string) => Promise<void>
    replayDrained: (id: string) => Promise<void>
    requireHandleMethod: <T extends (...args: never[]) => unknown>(
      s: Session,
      method: keyof ProviderSessionHandle,
      action: string,
      capability?: keyof ProviderCapabilities,
      opts?: ControlWrapOpts,
    ) => T
    requireLive: (id: string) => Session
    requireRunnable: (id: string) => Session
    phaseOf: (s: Session) => SessionPhase
    schedulePendingRebuilds: (id: string) => void
    setFastMode: (id: string, enabled: boolean) => Promise<unknown>
    notifyGlobalPermissionRequest: (s: Session, snapshot: PermissionRequestSnapshot) => void
    notifyPermissionPendingChanged: (s: Session) => void
    notifySessionPendingChanged: (s: Session) => void
    pump: (session: Session) => Promise<void>
    deleteSourceForPermanentClear: (id: string, replacementId: string) => Promise<void>
    cancelGitBroadcast: (id: string) => void
  }
}

const MAX_AUTO_RESUME = 20

export class SessionLifecycleCoordinator {
  private autoResumeCounts = new WeakMap<Session, number>()
  private readonly resumeInFlight = new Map<string, { p: Promise<SessionInfo>; allowAdopt: boolean }>()

  constructor(private readonly deps: SessionLifecycleDeps) {}


  /** Reset the consecutive auto-resume counter for a freshly-started turn. */
  resetAutoResume(session: Session): void {
    this.autoResumeCounts.delete(session)
  }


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
  async respawnInPlace(session: Session, resumeOpts: Options, destroyReason: string): Promise<void> {
    if (this.deps.deletion.isTombstoned(session.meta.id)) {
      throw new HttpError(410, `session ${session.meta.id} was deleted and cannot be restarted`)
    }
    this.deps.usageCompaction.cancelPrecomputed(session)
    // Recover any user turns queued but NOT yet consumed by the crashed CLI.
    // Without this, a message sent mid-turn that the SDK hadn't read yet is
    // silently lost on re-resume: the UI already painted the bubble (pushToSession
    // broadcast it), but the SDK never wrote it to disk, so --resume loads a
    // transcript without it and the model never sees it. Drain the old queue
    // before destroying the handle, then re-enqueue to the fresh handle so the
    // SDK processes it as the next turn. (The SDK's echo of the re-enqueued
    // turn is dropped by the pump's echo filter — no duplicate bubble.)
    const pendingInput = session.services.handle.drainQueuedInput?.() ?? []
    await this.deps.host.destroyProviderHandle(session.services.handle, destroyReason)
    if (this.deps.deletion.isTombstoned(session.meta.id) || this.deps.sessions.get(session.meta.id) !== session) {
      throw new HttpError(410, `session ${session.meta.id} was deleted and cannot be restarted`)
    }
    const provider = this.deps.providers.get(session.meta.provider)
    // Inject the first-party in-process MCP servers (same as spawn()): they
    // exist only when passed per-spawn, so an in-place respawn must re-inject
    // or they silently vanish from the recovered session. Record the
    // pre-injection user map so a first-party toggle can re-run injection.
    session.runtime.misc.dynamicMcpServers = resumeOpts.mcpServers as Record<string, unknown> | undefined
    session.runtime.capabilities.firstPartyErrors = undefined
    resumeOpts.mcpServers = this.deps.mcp.injectAll(resumeOpts.mcpServers as Record<string, unknown> | undefined, session) as Options['mcpServers'] | undefined
    // respawnInPlace bypasses spawn()'s tool-profile projection and
    // app-level-key strip, and feeds providerExtras.sdkOptions straight into
    // the SDK. Mirror both here: the RAM-only tool profile must re-apply
    // (spawn-time-only Options — nothing can re-apply them post-spawn), and
    // the app-level MCP selection stamp (set by applySessionMcpServers for
    // snapshotMeta on the spawn() paths) must be removed — the SDK has no
    // Options.enabledMcpServers key, and the injected map already rides as
    // Options.mcpServers.
    const sdkOptions = this.deps.spawnOptions.sanitizeSdkOptions(applyToolProfile(
      applySkillPolicyToOptions(resumeOpts, session.runtime.ramOverrides.skillOverride),
      session.runtime.ramOverrides.toolProfile,
    ) as Options & { enabledMcpServers?: unknown })
    // The profile this respawn actually spawns under — stamped onto
    // spawnProfile below so auxTargetFor mirrors the NEW subprocess.
    const spawnProfile = effectiveProfileFor(session.meta.profileId)
    try {
      const createOptions: CreateSessionOptions = {
        id: session.meta.id,
        provider: session.meta.provider,
        profile: spawnProfile,
        cwd: session.meta.cwd,
        model: session.meta.model,
        // Carry the start-as agent forward only while its def still exists and
        // is enabled (same drop-guard as create/resume/fork); otherwise the
        // respawn drops it (logged) to a normal session. Options.agents is
        // freshly re-injected at each respawn, so passing a stale/deleted name
        // would otherwise set Options.agent to an absent entry.
        agent: this.deps.host.effectiveStartAsAgent({ agent: session.meta.agent }, 'respawn', session.meta.id),
        permissionMode: session.meta.permissionMode,
        title: session.meta.title,
        betas: session.meta.betas,
        effortLevel: session.meta.effortLevel,
        thinking: session.meta.thinking,
        taskBudget: session.meta.taskBudget,
        fastMode: session.meta.fastMode,
        memoryLoop: this.deps.memoryLoops.get(session)?.port,
        cliDebug: this.resolveCliDebug(session),
        enabledPlugins: session.meta.enabledPlugins,
        includeHookEvents: true,
        inProcessHookForward: (_sid, event) => this.deps.host.recordHookRun(session.meta.id, event),
        inProcessTaskSnapshot: (_sid, tasks) => {
          void this.deps.host.reconcileTasksFromStopHook(session.meta.id, tasks).catch((err) => {
            log.warn(`[session ${session.meta.id}] Stop-hook task reconcile failed:`, err)
          })
        },
        inProcessSubagentStop: (_sid, info) => this.deps.taskWork.settleFromHook(session.meta.id, info),
        forwardSubagentText: this.deps.forwardSubagentText,
        resume: session.meta.id,
        onUserMessageConsumed: (msg) => this.deps.turn.onInputConsumed(session.meta.id, msg),
        onUserMessagePersistence: (msg) => {
          if (typeof msg.uuid === 'string') this.deps.turn.releaseAttachmentLeasesForUuid(session.meta.id, msg.uuid)
        },
        onSupplementDelivered: (uuid, outcome) => this.deps.turn.onSupplementDelivered(session.meta.id, uuid, outcome),
        // Same /compact request binding as the spawn funnel: an in-place respawn
        // must re-bind it or a recovered native session loses the control action.
        requestCompact: async (instructions) => {
          this.deps.usageCompaction.requestManualCompact(session.meta.id, instructions)
        },
        // Same mid-turn compaction binding as the spawn funnel: an in-place
        // respawn must re-bind it or a recovered native session loses in-turn
        // pressure compaction and overflow recovery.
        compactDuringTurn: (req) => this.deps.usageCompaction.compactDuringTurn(session.meta.id, req),
        onActiveWorktree: (worktree) => this.applyActiveWorktree(session.meta.id, worktree),
        systemPromptAppend: FILE_REFERENCE_GUIDANCE,
        teamPort: this.deps.teamHost.toolPort,
        providerExtras: { sdkOptions },
      }
      applyStoredSessionInteractions(session, createOptions)
      bindSessionHandle(session, provider.createSession(createOptions))
    } catch (err) {
      // The old queue is already drained. If no replacement can accept it,
      // terminate its lease ownership instead of stranding it in this local.
      this.deps.turn.releaseAttachmentLeasesForMessages(session.meta.id, pendingInput)
      throw err
    }
    // Re-enqueue recovered turns onto the fresh handle, oldest first.
    for (const msg of pendingInput) session.services.handle.enqueueUserMessage(msg)
    // The respawn IS a spawn: re-stamp the profile the subprocess actually
    // runs with (the createSession `profile` argument above). auxTargetFor
    // mirrors THIS field, so without the re-stamp a setProfile('now') restart
    // would keep routing recap / commit-message to the OLD profile's endpoint.
    session.runtime.capabilities.spawnProfile = spawnProfile
    // The spawn profile changed, so the capability chips must be re-resolved
    // against it: the wire gate now reads the NEW profile's declarations, and
    // leaving the old projection would be the same chip/wire split in reverse.
    this.deps.control.applyCapabilityProjection(session)
    session.runtime.turn.running = true
    this.deps.host.patchMeta(session, { error: undefined, terminatedReason: undefined })
    session.runtime.turn.autoInterruptedAt = undefined
    // The respawn re-resolves the profile/backend, so the usage-wire shape may
    // differ from the crashed handle's. Drop the latch so the first real result
    // on the new handle re-classifies it (the field doc's "re-detected after
    // resume" holds for this in-place path too, not just fresh spawn()).
    session.runtime.usage.aggregateUsageWire = undefined
    // Mirror spawn()'s revive: a relocation during the recovery window
    // tombstoned the snapshot sidecar (snapshotStore.remove), and an
    // in-place respawn is this session's "next spawn" — un-tombstone so the
    // next turn's capture can re-establish snapshots against the new tree.
    this.deps.snapshotStore.revive(session.meta.id)
    this.deps.snapshots.revive(session.meta.id)
    this.deps.host.broadcastGlobal({ kind: 'update', session: this.deps.host.info(session) })
    session.runtime.turn.pumpTask = this.deps.host.pump(session)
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
    // Coalesce: resume() awaits hasSdkTranscript / history / MCP refresh before
    // spawning, so two racing calls (parallel /resume POSTs) both pass the live
    // guard above and both reach spawn() — the second sessions.set() orphans the
    // first Query, leaving a duplicate claude.exe (observed). Return the in-flight
    // promise so a concurrent second call awaits the SAME spawn. (Deliberately
    // not `async`: an async wrapper would hand each caller a distinct promise.)
    const inflight = this.resumeInFlight.get(id)
    // Coalesce only when the in-flight attempt covers this caller's adoption
    // intent: an explicit (allowAdopt) caller must NOT join a concurrent
    // no-adopt automatic attempt on the same unknown id — it would inherit
    // that attempt's 404 even though the transcript exists and explicit
    // adoption should succeed. It gets its own op-locked attempt instead
    // (serialized behind the first, which changes no state on refusal).
    if (inflight && (inflight.allowAdopt || !opts?.allowAdopt)) return inflight.p
    const allowAdopt = opts?.allowAdopt === true
    // The op lock is held across the WHOLE doResume (probe → spawn →
    // writeStore), so setCwd / rename / clear / sleep etc. queue behind it
    // instead of interleaving: writeStore is a wholesale replace from a
    // snapshot captured here, so a field update in the await window would be
    // silently reverted (TOCTOU).
    const p = this.deps.opLock.run(id, () => this.doResume(id, opts)).finally(() => {
      // Only clear if we're still tracked — a later resume may have replaced
      // us while we were settling (don't remove the replacement).
      if (this.resumeInFlight.get(id)?.p === p) this.resumeInFlight.delete(id)
    })
    this.resumeInFlight.set(id, { p, allowAdopt })
    return p
  }

  private async doResume(id: string, opts?: { permissionMode?: SdkAgentPermissionMode; allowAdopt?: boolean }): Promise<SessionInfo> {
    if (opts?.allowAdopt) {
      // Explicit re-adoption clears an ordinary delete's tombstone. Active or
      // completed permanent deletion remains blocked.
      this.deps.deletion.allowExplicitAdoption(id)
    }
    const live = this.deps.sessions.get(id)
    if (live) {
      // The pump's cleanup tail sets `terminated=true` but does NOT unload,
      // so a crashed session lingers here as a dead zombie. For a transient
      // reason (process crash / query error) the caller is asking to retry —
      // unload the zombie so we fall through to the store/disk path below and
      // actually re-spawn, instead of returning the dead session as-is (which
      // would advertise canRetryResume but do nothing). Hard-terminal zombies
      // are returned as-is: there's nothing to retry and the client shows the
      // ended banner off the terminated info.
      if (live.meta.terminated && isTransientTerminatedReason(live.meta.terminatedReason)) {
        log.info(
          `[session ${id}] resume requested on live transiently-terminated zombie ` +
          `(reason=${live.meta.terminatedReason}); unloading before re-spawn`,
        )
        await this.unload(id)
      } else {
        return this.deps.host.info(live)
      }
    }
    if (!this.deps.store()) {
      throw new HttpError(404, `session ${id} not found (no persistence configured)`)
    }
    // Fall back to adopting an unknown session ONLY on explicit user intent
    // (POST /resume — e.g. the /resume picker surfacing sessions the `claude`
    // CLI created directly). Automatic paths (WS subscribe auto-resume) must
    // not adopt: after a delete (e.g. /resume-replace) the store entry is gone
    // but the transcript survives on disk, and adopting here would resurrect
    // the deleted session in the sidebar (observed: DELETE 200, then a late
    // subscribe re-adopted and re-spawned it). This check runs under opLock,
    // so a delete racing this resume is serialized before the lookup.
    let meta = this.deps.store()!.get(id)
    if (!meta) {
      if (!opts?.allowAdopt) throw new HttpError(404, `session ${id} not found`)
      // Probe the SDK's on-disk metadata and, if it exists, register a
      // SessionMeta so the normal resume path below can run. After this
      // first resume the session is "known" like any other.
      meta = await this.deps.host.adoptDiskSession(id)
    }
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    // Refresh the synchronous writeScopes-mode cache before this team session's
    // first turn so policy/tool rendering is accurate without a Team page open.
    if (meta.teamRootId) await this.deps.teamHost.service.primeTeam(meta.teamRootId)
    // Terminal gate FIRST: a hard-ended session is 410 regardless of the
    // workspace. Checking cwd before this sent users to "restore the
    // directory, then resume" for sessions that could never resume anyway.
    if (meta.terminated) {
      if (isTransientTerminatedReason(meta.terminatedReason)) {
        // Auto-recovery failed (process crash / query error / spawn failure),
        // but the SDK transcript may still be intact on disk. Don't hard-410
        // — fall through to the hasSdkTranscript probe below, which
        // authoritatively decides whether resume is actually possible. If the
        // transcript turns out to be gone, the probe's markTranscriptMissing
        // branch (with a transcript_missing 410) handles it. A successful
        // spawn() then clears the stale terminated/error/terminatedReason via
        // writeStore, so the session recovers cleanly.
        log.info(
          `[session ${id}] resume requested on transiently-terminated session ` +
          `(reason=${meta.terminatedReason}); probing transcript before allowing`,
        )
      } else if (meta.terminatedReason === 'transcript_missing') {
        // A legacy Claude CLI session is coerced to provider:native on load.
        // If its first adopt-on-resume attempt was refused (e.g. a newer CLI
        // line type), hasSdkTranscript looked for the native successor, found
        // none, and marked the session dead. The source JSONL may still be
        // perfectly adoptable after an importer fix, so try adoption once more
        // before enforcing the hard terminal gate.
        log.info(`[session ${id}] transcript_missing; retrying adopt-on-resume before refusal`)
        meta = await this.deps.host.adoptToNativeIfPossible(meta)
        if (meta.terminated) {
          throw new HttpError(410, `session ${id} has ended and cannot be resumed`)
        }
      } else {
        throw new HttpError(410, `session ${id} has ended and cannot be resumed`)
      }
    }
    // Worktree recreate chain (spec: 路径在 → 分支在 → baseSha → 回退主仓).
    // Runs BEFORE the cwdMissing probe: a GC'd worktree dir must reconstruct,
    // not 400. Mutates the local meta copy and persists the fallback so the
    // next resume doesn't re-walk the chain. A throw is split by ground truth:
    // when the main repo is still a valid git repo the failure is TRANSIENT
    // (lock contention, FS hiccup) — rethrow so resume fails loudly and the
    // user can retry rather than silently losing isolation. Only a main repo
    // that is genuinely no longer a git repo justifies the de-isolating
    // fallback (a session can still run fine in a non-repo directory).
    if (meta.worktree && meta.cwd && !existsSync(meta.cwd)) {
      let ensured: { cwd: string; worktree?: WorktreeInfo }
      try {
        ensured = await ensureWorktreeForResume(this.deps.store()!.getDir(), id, meta.worktree, meta.cwd)
      } catch (err) {
        if (await isInsideWorkTree(meta.worktree.mainRepoPath)) {
          log.warn(
            `[session ${id}] worktree recreate failed transiently ` +
            `(main repo ${meta.worktree.mainRepoPath} is still a git repo); ` +
            `failing resume so the user can retry: ${err instanceof Error ? err.message : String(err)}`,
          )
          throw err
        }
        log.warn(
          `[session ${id}] worktree recreate failed ` +
          `(main repo ${meta.worktree.mainRepoPath} is no longer a git repo), ` +
          `de-isolating: falling back to main repo path: ${err instanceof Error ? err.message : String(err)}`,
        )
        ensured = { cwd: meta.worktree.mainRepoPath, worktree: undefined }
      }
      // Heal stale/legacy recorded paths on recreate: the session now lives
      // at ensured.cwd, so THAT is the dir later cleanup / dirty-check /
      // sweep lookups must resolve to. A no-op (same reference) when the
      // meta already records it — no store write on healthy resumes.
      const worktree = ensured.worktree
        ? (ensured.worktree.path === ensured.cwd
            ? ensured.worktree
            : { ...ensured.worktree, path: ensured.cwd })
        : undefined
      if (this.deps.deletion.isTombstoned(id)) {
        if (ensured.worktree) {
          await removeWorktreeForSession(this.deps.store()!.getDir(), id, ensured.worktree, log, ensured.cwd)
        }
        throw new HttpError(410, `session ${id} was deleted and cannot be resumed`)
      }
      if (ensured.cwd !== meta.cwd || worktree !== meta.worktree) {
        meta = { ...meta, cwd: ensured.cwd, worktree }
        this.deps.store()?.upsert(meta)
      }
    }
    // Pre-spawn probe: a missing workspace is the real fault behind a whole
    // class of spawn ENOENTs. Catch it here so the user gets an actionable
    // 400 instead of a doomed Query and a misleading "binary not found".
    if (cwdMissing(meta.cwd)) {
      throw new HttpError(400, workingDirMissingMsg(meta.cwd!))
    }
    // Phase 3b adopt-on-resume: AFTER the refusal gates (tombstone/cwd), a
    // dormant claude session converts to native when native is usable (the
    // live auth fact). A refusal keeps the claude path; the CLI transcript is
    // never modified. Runs before the transcript probe so the probe reads the
    // flipped provider's store.
    meta = await this.deps.host.adoptToNativeIfPossible(meta)
    // Ground-truth resume gate: probe the SDK's on-disk transcript FIRST.
    // `lastTurnAt` is only a fallible in-memory proxy (the pump sets it
    // solely on a real `result`, observed in THIS process) — it can be
    // stale or lost while a perfectly good transcript still lives on disk
    // (e.g. the pre-fix spawn()-drops-lastTurnAt bug left real conversations
    // with lastTurnAt===undefined). The disk probe is authoritative, so key
    // the decision off it rather than the proxy.
    const hasTranscript = await this.deps.host.hasSdkTranscript(meta)
    if (!hasTranscript) {
      if (meta.lastTurnAt) {
        // We once observed a `result` (lastTurnAt set) but the jsonl is now
        // gone — deleted out of band, synced from another machine, etc. The
        // CLI would error with "No conversation found with session ID:
        // <uuid>" the moment we hand it `resume: id`. Mark terminated so the
        // sidebar dims it and the user can clean up.
        this.deps.host.markTranscriptMissing(meta, 'resume')
        throw new HttpError(
          410,
          `session ${id}'s SDK transcript file is missing on disk — it cannot be resumed. The session has been marked terminated; delete it from the sidebar.`,
        )
      }
      // No transcript AND no completed turn: the session never produced a
      // model reply. The common case is a session that only ran local `!`
      // commands (local-only output never enters the SDK input queue, so no
      // turn / result / transcript is ever written), or one created and
      // never used. The SDK genuinely has nothing to resume, but the
      // session config (cwd / model / permissionMode / grouping) is still
      // valid and the user wants to keep using it — dead-ending it as
      // terminated:'no_data' is a pointless dead end. The `!` output was
      // already lost the moment the session went dormant (it lived only in
      // the in-memory history ring; the SDK transcript never existed and our
      // store keeps metadata only). Respawn a FRESH conversation on the same
      // id (no `resume:`), mirroring clear()'s respawn, so the user gets a
      // working continuation instead of a permanently-dimmed sidebar item.
      return this.deps.host.respawnFresh(id, meta)
    }
    // Transcript exists → safe to resume even if our lastTurnAt proxy is
    // stale. Fall through to build resumeOpts with `resume: id`.
    const provider = meta.provider ?? this.deps.host.defaultProvider()
    // Durable turn-boundary repair BEFORE any history read: a dead process may
    // have left a turn open in its log. The provider closes it (marked
    // turn/end) so the seed page and seq reconcile below project the
    // interrupted turn's terminal result on this very first resume. Idempotent;
    // failures fall through to the ordinary read/spawn paths.
    try {
      await this.deps.providers.get(provider)?.prepareResume?.(id)
    } catch (err) {
      log.warn(`[session ${id}] prepareResume failed:`, err)
    }
    // Read the history seed FIRST so we can extract the model from the
    // transcript's first assistant frame when meta.model is missing (a
    // CLI-created session adopted from disk has no model in its meta — the
    // SDK's getSessionInfo doesn't return it). The on-disk assistant frame
    // carries the CLI's SHORT model id, which is NOT a valid API model id —
    // resolveConfiguredModel below maps it back to the configured full id.
    let historySeed: SDKMessage[] | undefined
    try {
      // The seed page is later split by frame origin into the main and
      // subagent rings, so a native read must span BOTH budgets: a native log
      // interleaves sidechain lines with main-thread ones, and a
      // subagent-heavy session would otherwise spend the whole historyCap on
      // sidechain lines and seed almost no main-thread messages (the
      // original prompt included). Claude pages carry no sidechain lines, so
      // they keep the plain historyCap page: widening it is not free — a
      // CLI-created session with no `meta.model` resolves its resume model
      // from the FIRST assistant frame (`firstAssistantModel`), and a page
      // that reaches back before a mid-session model switch would resume on
      // the older model. Their tool_result user lines have a content-derived
      // parent and land in seedSub either way — that classification, and the
      // per-ring bounds below (`slice(-historyCap)` /
      // `slice(-subagentHistoryCap)`), do not depend on the page width.
      // NB: `sliceWindow` clamps `limit` to 1000, so the full-budget guarantee
      // degrades once historyCap + subagentHistoryCap exceeds 1000.
      const pageLimit = this.deps.host.capsOf(provider).interleavedSubagentHistory
        ? this.deps.historyCap + this.deps.subagentHistoryCap
        : this.deps.historyCap
      const page = await this.deps.host.readProviderHistoryPage(provider, id, {
        limit: pageLimit,
      })
      // Key diagnostic: an empty seed means the ring spawns empty, so the
      // first subscribe replays 0 msgs — a blank transcript on the client
      // (with no localStorage cache). Distinguishes "seed failed" from
      // "replay lost in transit" when diagnosing blank-after-resume.
      if (page.messages.length > 0) {
        historySeed = page.messages as SDKMessage[]
        log.info(
          `[session ${id}] resume historySeed: ${page.messages.length} msgs ` +
          `(disk total=${page.totalCount})`,
        )
      } else {
        log.warn(
          `[session ${id}] resume historySeed EMPTY (disk total=${page.totalCount}) — ` +
          `ring will spawn empty, first replay delivers 0 msgs`,
        )
      }
    } catch (err) {
      // Previously silent — a disk-read failure here is a prime suspect for
      // "blank message list after resume": the ring spawns empty and the
      // client has nothing to replay.
      log.warn(
        `[session ${id}] resume historySeed read FAILED, ring will spawn empty:`,
        err,
      )
    }
    // resolveConfiguredModel maps a bare SHORT model id (what the CLI records
    // in the transcript, e.g. `deepseek-v4-flash`) back to the configured
    // FULL id (`deepseek/deepseek-v4-flash`) the gateway accepts. Without it,
    // resume-after-/clear persisted the short id and the NEXT /clear spawned
    // a fresh session the gateway rejected with `400 Unsupported model`.
    const resolvedModel = resolveConfiguredModel(meta.model ?? firstAssistantModel(historySeed))
    const resumeOpts = this.deps.spawnOptions.base({
      provider,
      cwd: meta.cwd,
      // Carried so re-spawn's snapshotMeta captures it (spawn's existingMeta
      // re-read already has it via the upsert above — this keeps both paths
      // consistent for a resume that did NOT walk the recreate chain too).
      worktree: meta.worktree,
      model: resolvedModel,
      // Use the persisted permissionMode if available (sessions we created).
      // For CLI sessions adopted from disk (no permissionMode in meta), fall
      // back to the caller-supplied mode (the user's current panel mode) so
      // "resume in whatever mode I'm currently in" works as expected.
      permissionMode: meta.permissionMode ?? opts?.permissionMode,
      title: meta.title,
      effortLevel: meta.effortLevel,
      thinking: meta.thinking,
      taskBudget: meta.taskBudget,
      autoCompactWindow: meta.autoCompactWindow,
      betas: meta.betas,
      hooks: meta.hooks,
      // Same spawn-time reach as the source: a resumed / recreated / forked
      // session keeps the user's additional working directories.
      additionalDirectories: meta.additionalDirectories,
      enabledPlugins: meta.enabledPlugins,
      // Stored preset provenance rides the same respawn path as the agent
      // name; the composition values above are already the stored contract,
      // so nothing is re-resolved from the preset catalog.
      preset: meta.preset,
      presetRevision: meta.presetRevision,
      cliDebug: meta.cliDebug,
    })
    resumeOpts.resume = id
    // Carry the start-as agent forward only while its def still exists and
    // is enabled; otherwise resume drops it (logged) to a normal session.
    resumeOpts.agent = this.deps.host.effectiveStartAsAgent(meta, 'resume', id)
    // Re-apply the session's OWN MCP selection (falls back to the global set
    // only for sessions with no recorded selection) so a resumed session
    // picks up the same tools it had before the restart — no more, no less.
    await this.deps.spawnOptions.applySessionMcpServers(resumeOpts, meta.mcpServerNames, id)
    // uuid bridge: load the server-minted prompt uuids recorded for this
    // session and rewrite the disk-seed's top-level prompt uuids (SDK V →
    // server U) so the client's uuid-anchored replay overlap detection works
    // after a server restart. Returns the seed unchanged when there's nothing
    // to bridge (old/fresh session) or on any desync (signature fallback then
    // handles dedup). Loaded onto the session so subsequent sends append to it.
    const promptUuids = await this.deps.promptUuidStore.load(id)
    if (historySeed) {
      // Merge result frames from the sidecar — the SDK doesn't persist
      // result to disk, so the disk-read seed lacks per-turn result
      // summaries (cost/duration/turns/usage).
      const resultFrames = await this.deps.resultFrameStore.load(id)
      historySeed = mergeResultFrames(historySeed, resultFrames)
      historySeed = rewriteSeedPromptUuids(historySeed, promptUuids)
      // Resume ring seed carries refs, not base64: prefer the sidecar's public
      // ref form by uuid (wins even over a lost/altered SDK handle), else the
      // handle parse (spec §5). Applied after the uuid bridge so the sidecar
      // lookup keys on the same server `u` uuids the seed rows now carry.
      historySeed = projectSeedImageRefs(historySeed, await this.deps.host.loadSidecarImageContent(id))
      // Backfill background-subagent completions the seed lacks — the CLI
      // doesn't persist task_notification frames either, and a completion no
      // client consumed live is otherwise unrecoverable (the WorkingBubble
      // pill would strand on 'running' after every reload). See the helper.
      // discard() finalizes its seed through the same step (source id there).
      const extra = await backfillSubagentCompletions(historySeed, { cwd: meta.cwd, sessionId: id })
      if (extra.length > 0) {
        log.info(
          `[session ${id}] backfilled ${extra.length} background-subagent completion(s) ` +
          `missing from the disk seed (from sidecar transcripts)`,
        )
        historySeed = [...historySeed, ...extra]
      }
    }
    // Transcript seq reconciliation BEFORE spawn starts the pump (Task 3):
    // the seq store must cover the full pre-restart history before any live
    // ingest can allocate seqs into it, or a first-turn message would land
    // at seq 0 ahead of hundreds of older messages. (The fresh-id fork path
    // has the same ordering guarantee via preseedForkTranscript — its JSONL
    // is non-empty from birth because forkSession copies the source transcript
    // into the new id's file.)
    await this.deps.transcript.ensureTranscriptReconciled(id)
    // Degraded fence (spec §10 resume/spawn): a failed-reconcile holder must
    // NOT start a pump — the session stays read-only dormant until an explicit
    // rebuild retry clears degraded. This keeps degraded sessions out of the
    // live state (no seq-less live broadcast) and honors "no pump on
    // rebuild-required failure". retryTranscriptReconcile resumes only after
    // clearing degraded, so recovery still spawns. Reads the holder via the
    // map (same accessor as the other fences), not the reconcile return.
    if (this.deps.transcript.isDegradedSync(id)) throw new HttpError(423, 'transcript-degraded')
    const spawned = await this.deps.host.spawn(id, resumeOpts, undefined, historySeed, undefined, undefined, undefined, undefined, promptUuids ?? [])
    // Crash recovery (spec §7.2): re-materialize/re-dispatch prompts that were
    // queued-not-published / enqueue-not-attempted when the prior process died.
    await this.deps.host.recoverPendingInputs(id)
    // Drain-preserve replay (spec §8.1 step 6, Task 5 review #1): replay the
    // DURABLE drained-to-pending bucket on EVERY successful resume — independent
    // of whether this resume came from the auto-executor, an explicit Retry, or a
    // crash restart. A prior auto attempt's preserved rows must survive a later
    // Retry (preserveQueued:false) and a crash between drain and replay; gating on
    // the fresh live-queue drain would strand them in the read-only bucket forever.
    // No-ops when the bucket is empty.
    await this.deps.host.replayDrained(id)
    // Process recovery (spec §8.1, Task 4): the session is now live again. If a
    // durable pending rebuild survived the restart (re-armed during reconcile),
    // re-evaluate the auto-rebuild now that a provider exists to quiesce.
    this.deps.host.schedulePendingRebuilds(id)
    return spawned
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
  async respawnFresh(id: string, meta: SessionMeta): Promise<SessionInfo> {
    const provider = meta.provider ?? this.deps.host.defaultProvider()
    // Re-inject the persisted plugin subset so a turn-less session that goes
    // dormant keeps its picker selection on respawn (same as resume/fork/
    // clear). Without this, snapshotMeta would capture undefined and
    // writeStore would clobber the persisted subset.
    const freshOpts = this.deps.spawnOptions.base({
      provider,
      cwd: meta.cwd,
      model: meta.model,
      permissionMode: meta.permissionMode,
      title: meta.title,
      effortLevel: meta.effortLevel,
      thinking: meta.thinking,
      taskBudget: meta.taskBudget,
      autoCompactWindow: meta.autoCompactWindow,
      betas: meta.betas,
      hooks: meta.hooks,
      // Same spawn-time reach as the source: a resumed / recreated / forked
      // session keeps the user's additional working directories.
      additionalDirectories: meta.additionalDirectories,
      enabledPlugins: meta.enabledPlugins,
      preset: meta.preset,
      presetRevision: meta.presetRevision,
      cliDebug: meta.cliDebug,
    })
    // Carry the main-thread persona, same drop-guard as resume/fork. Without
    // this a turn-less dormant session comes back plain AND snapshotMeta
    // persists that as the new truth — silently clearing a persona the user
    // set, with nothing to restore it from.
    freshOpts.agent = this.deps.host.effectiveStartAsAgent(meta, 'respawnFresh', id)
    // Re-apply the session's OWN MCP selection (same as resume / clear).
    await this.deps.spawnOptions.applySessionMcpServers(freshOpts, meta.mcpServerNames, id)
    log.info(
      `[session ${id}] respawnFresh: no transcript + no completed turn — ` +
      `starting a fresh conversation on the same id`,
    )
    // spawn() with no `resume:` / `forkSession` sets sessionId=id (a fresh
    // conversation reusing the id) and builds a new canUseTool. The prior
    // persisted meta is read for carry-forward fields (gitStartSha, fastMode,
    // hooks, lastTurnAt=undefined, createdAt). No transcript file exists for a
    // turn-less session, so the fresh same-id spawn does not trip the CLI's
    // "Session ID already in use" file-existence guard.
    return this.deps.host.spawn(id, freshOpts)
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
  async adoptDiskSession(id: string): Promise<SessionMeta | undefined> {
    const rank = (p: AgentProvider) => (p.name === this.deps.host.defaultProvider() ? 0 : 1)
    const candidates = this.deps.providers.list().sort((a, b) => rank(a) - rank(b))
    for (const provider of candidates) {
      if (!provider.getSessionInfo) continue
      let info: ResumableSession | undefined
      try {
        info = await provider.getSessionInfo(id)
      } catch (err) {
        log.warn(`[session ${id}] adoptDiskSession(${provider.name}): getSessionInfo threw:`, err)
        continue
      }
      if (!info) continue
      if (this.deps.deletion.isTombstoned(id)) return undefined
      const now = Date.now()
      const meta: SessionMeta = {
        id,
        provider: provider.name,
        createdAt: info.createdAt ?? info.lastModified ?? now,
        lastActivityAt: info.lastModified ?? now,
        cwd: info.cwd,
        // Only a REAL title (on-disk customTitle — a CLI-side /rename) is
        // carried. Never derive one from firstPrompt/summary: conversation
        // content is not a name, and a derived title here would ride the resume
        // spawn as Options.title — the CLI then persists it as custom-title
        // entries, permanently masking any future CLI aiTitle. Untitled stays
        // untitled (sidebar falls back to the id prefix).
        title: info.title,
        messageCount: 0,
        terminated: false,
        // Non-null so the no_data guard passes — the transcript file existing
        // already proves a completed turn.
        lastTurnAt: info.lastModified ?? now,
        // Record the current global set as the adopted session's own selection
        // so future re-spawns carry THIS list (own-list semantics) instead of
        // re-widening to whatever is globally enabled at that future time.
        // An empty store records [] — correct: the host injects nothing, and
        // the CLI still discovers its own config-side servers independently.
        mcpServerNames: Object.keys(this.deps.mcpStore()?.toSdkConfig() ?? {}),
      }
      this.deps.store()?.upsert(meta)
      log.info(`[session ${id}] adopted disk session (provider=${provider.name}, cwd=${info.cwd ?? '<none>'}) for resume`)
      return meta
    }
    return undefined
  }

  /** Lazy adopt-on-resume entry point. The format work belongs to an active
   *  `adoptOnResume` transcript-importer plugin; the host only applies the
   *  native-credential gate, publishes through the atomic writer, and flips
   *  the meta. With the plugin disabled/absent, no candidate is found and the
   *  session stays on its CLI transcript (bytes untouched). */
  async adoptToNativeIfPossible(meta: SessionMeta): Promise<SessionMeta> {
    if (!this.deps.store()) return meta
    const defaultProvider = this.deps.providers.get(this.deps.host.defaultProvider())
    if (!defaultProvider?.capabilities?.supportsTranscriptAdoption) return meta
    if (!canAdoptToNative(meta.profileId)) return meta
    const stateDir = this.deps.store()!.getDir()
    if (await hasNativeSessionLog(stateDir, meta.id)) {
      const snapshot = await loadNativeSessionLog(stateDir, meta.id).catch(() => null)
      if (snapshot && snapshot.totalBytes === snapshot.completeBytes) {
        const healed = this.deps.host.clearTranscriptMissingTermination(meta)
        if (healed !== meta) this.deps.store()!.upsert(healed)
        return healed
      }
    }
    const adopted = await this.deps.transcriptImporters.adopt(meta.id)
    if (!adopted.ok) {
      if (!adopted.noSource) log.warn(`[${meta.id}] adopt-on-resume refused: ${adopted.reason}`)
      return meta
    }
    const published = await publishTranscriptLog({
      stateDir,
      id: adopted.targetId,
      cwd: adopted.cwd,
      events: adopted.events,
      tempSuffix: '.adopting',
    })
    if (published.status === 'refused') {
      log.warn(`[${meta.id}] adopt-on-resume publication refused: ${published.reason}`)
      return meta
    }
    const flipped = this.deps.host.clearTranscriptMissingTermination({ ...meta, provider: 'native' })
    this.deps.store()!.upsert(flipped)
    log.info(`[${meta.id}] adopt-on-resume: session is now native`)
    return flipped
  }

  /** Create a brand-new session and start pumping.
   *
   *  For resume, use `resume()` instead — this path always allocates a
   *  fresh UUID and won't wire up SDK `resume`. */
  async create(
    opts: Options & { provider?: string },
    customEnv?: Record<string, string>,
    /** Set by the restart flow: the id of the session Y joins. Threaded
     *  through to spawn() so the `created` broadcast carries `joinGroupOf`,
     *  letting every tab append Y to X's group (X is evicted later by
     *  swapSession / session-removed). */
    joinGroupOf?: string,
    /** Set by the restart flow (X is evicted): threaded to spawn() so the
     *  `created` broadcast carries `evictingSource`, letting the client
     *  bypass its maxGroupSize cap when appending Y. */
    evictingSource?: boolean,
  ): Promise<SessionInfo> {
    // Validate profileId first so we can use the effective profile for the
    // default model.
    const profileId = (opts as { profileId?: unknown }).profileId
    if (profileId !== undefined) {
      if (typeof profileId !== 'string') {
        throw new HttpError(400, 'profileId must be a string')
      }
      if (!findProfile(defaultConfig.profiles, profileId)) {
        throw new HttpError(400, `profile ${profileId} not found`)
      }
    }
    const profile = effectiveProfileFor(profileId as string | undefined)
    // Pin a concrete default model for brand-new sessions so we don't lean
    // on the CLI subprocess's built-in default. When the client omits a
    // model, use the first entry of the configured model list
    // (config.defaultModel === modelList[0]). This keeps session.model a
    // concrete id from the start — matching what the model picker shows as
    // selected — instead of an undefined that silently resolves to whatever
    // model the `claude` CLI happens to pick. Resume/fork are unaffected:
    // they carry the persisted model forward through their own opts.
    const withDefault: Options & { provider?: string } = {
      ...opts,
      provider: opts.provider ?? this.deps.host.defaultProvider(),
      model: opts.model ?? profileDefaultModel(profile),
      // Creation default only. Resume/fork/clear carry their persisted
      // permissionMode forward, and the broker still falls back to `default`
      // for legacy sessions whose meta has none — do not change that.
      permissionMode: opts.permissionMode ?? DEFAULT_NEW_SESSION_PERMISSION_MODE,
    }
    // A start-as agent can override the model and effort for the effective
    // session; validate the pair the provider will actually run, not just the
    // base request options.
    const startAsAgent = typeof withDefault.agent === 'string' ? this.deps.agentStore()?.get(withDefault.agent) : undefined
    const effectiveModel = startAsAgent?.model ?? withDefault.model
    const effectiveEffort = typeof startAsAgent?.effort === 'string' ? startAsAgent.effort : withDefault.effort
    if (effectiveEffort !== undefined) {
      if (typeof effectiveEffort !== 'string' || !isValidEffortId(effectiveEffort)) {
        throw new HttpError(400, 'effort must be a valid reasoning level id')
      }
      const offered = resolveModelCapabilities(profile, effectiveModel).reasoning.efforts
      if (!offered.some(effort => effort.id === effectiveEffort)) {
        throw new HttpError(400, `model ${String(effectiveModel ?? '(default)')} does not offer reasoning level ${effectiveEffort}`)
      }
    }
    // Create-time per-first-party-server override (app-level `firstPartyTools`
    // body field — NOT an SDK Options key; the provider whitelists what
    // reaches the subprocess). Rides into spawn() as prefs so the FIRST
    // injection honors it — no create-then-toggle round-trip. `appToolsGit`
    // is mirrored for the git-tools entry to keep the legacy surface coherent
    // (same as setFirstPartyTool). A pre-rename `apptools` key is migrated so
    // a stale client body cannot store a pin firstPartyEnabled never reads.
    const rawFirstParty = (opts as { firstPartyTools?: Record<string, boolean> }).firstPartyTools
    const firstParty = migrateLegacyGitToolsKey(rawFirstParty)
    // Create-time per-session UI prefs — sent by the client's restart flow so
    // the replacement session keeps the panel's overrides (a fresh id has no
    // persisted meta to fall back on). App-level body fields, never SDK
    // Options; `undefined` = inherit the global default.
    const uiPrefs = opts as {
      showPinnedUserMessage?: boolean
      autoRecap?: boolean
      transcriptDetail?: TranscriptDetailMode
      pinned?: boolean
    }
    const createPrefs = firstParty || uiPrefs.showPinnedUserMessage !== undefined
      || uiPrefs.autoRecap !== undefined
      || uiPrefs.transcriptDetail !== undefined
      || uiPrefs.pinned !== undefined
      ? {
          showPinnedUserMessage: uiPrefs.showPinnedUserMessage,
          autoRecap: uiPrefs.autoRecap,
          transcriptDetail: uiPrefs.transcriptDetail,
          appToolsGit: firstParty?.[APP_TOOLS_SERVER_NAME],
          firstPartyTools: firstParty,
          pinned: uiPrefs.pinned,
        }
      : undefined
    // Worktree isolation (方案 A"创建即替换"): provision BEFORE spawn so
    // opts.cwd / opts.worktree are final when snapshotMeta captures them.
    const isolate = (opts as { isolateWorktree?: unknown }).isolateWorktree
    if (isolate !== undefined && typeof isolate !== 'boolean') {
      throw new HttpError(400, 'isolateWorktree must be a boolean')
    }
    if (isolate === true) {
      const id = randomUUID()
      if (!this.deps.store()) throw new HttpError(400, 'worktree isolation requires a state dir')
      const mainRepo = withDefault.cwd
      if (!mainRepo) throw new HttpError(400, 'worktree isolation requires a cwd')
      const prov = await provisionWorktree(this.deps.store()!.getDir(), id, mainRepo)
      withDefault.cwd = prov.worktreePath
      ;(withDefault as Options & { worktree?: WorktreeInfo }).worktree = {
        mainRepoPath: mainRepo, branch: prov.branch, baseSha: prov.baseSha,
        // Record the actual dir so /clear inheritance (Y gets a NEW id) and
        // the orphan sweep can still find it. Legacy metas (pre-field) fall
        // back to the id-derived path via worktreePathOf.
        path: prov.worktreePath,
      }
      return this.deps.host.spawn(id, withDefault, customEnv, undefined, undefined, createPrefs, joinGroupOf, evictingSource)
    }
    return this.deps.host.spawn(randomUUID(), withDefault, customEnv, undefined, undefined, createPrefs, joinGroupOf, evictingSource)
  }

  /** Shared spawn path for create(), resume(), and fork(). */
  spawn(
    id: string,
    opts: Options & { provider?: string },
    customEnv?: Record<string, string>,
    historySeed?: SDKMessage[],
    skillOverride?: SessionSkillOverride,
    prefs?: { showPinnedUserMessage?: boolean; autoRecap?: boolean; transcriptDetail?: TranscriptDetailMode; appToolsGit?: boolean; firstPartyTools?: Record<string, boolean | null>; pinned?: boolean },
    /** When this spawn is a fresh Y that should land in an existing session
     *  X's sidebar group, pass X's id here so the `created` broadcast carries
     *  `joinGroupOf: X`. Set by `/clear`, restart, and fork. Append
     *  semantics: the client appends Y to X's group in the same render batch
     *  Y appears — X is NOT removed by this signal (for `/clear`/restart the
     *  POST-driven swapSession / session-removed evicts X afterward; for
     *  fork X stays). This append-then-evict ordering keeps X grouped until
     *  it's actually gone from `sessions`, so neither X nor Y flashes under
     *  "Ungrouped". Undefined for every other caller.
     *  `evictingSource`: pass `true` for `/clear` and restart — X is being
     *  evicted, so the client bypasses its `maxGroupSize` cap when appending
     *  Y (the group only grows transiently until swapSession / session-removed
     *  removes X). Without it, a FULL group skips the append and Y flashes
     *  under "Ungrouped". Absent for fork (X stays → the cap stands). */
    joinGroupOf?: string,
    evictingSource?: boolean,
    /** On resume: the promptUuids sidecar loaded from disk, used to seed
     *  `session.dispatch.promptUuids` (so subsequent sends append to the pre-restart
     *  list) AND — at the resume() call site — to rewrite the historySeed's
     *  prompt uuids (SDK V → server U). On fork: the mappings
     *  preseedForkTranscript bridged from the source — seeding the live
     *  session's in-memory list is what keeps onPromptEcho's whole-list
     *  writeAtomic save from wiping the bridged sidecar file on the fork's
     *  first post-fork echo. Undefined for every other caller (fresh spawn /
     *  clear start with an empty list). */
    promptUuids?: PromptUuidEntry[],
    /** Set by the crash-recovery "Fork from last completed turn" button: the
     *  source session X is dead and the fork Y is its continuation, so the
     *  client should REPLACE X with Y in the sidebar group (instead of the
     *  ordinary fork's append that X stays in the group). Lets Y land in X's
     *  group slot even when the group is at `maxGroupSize` — X leaves the
     *  group, so it never overflows. Undefined for every other caller. */
    replacesSource?: boolean,
    /** Per-session tool-surface profile to carry onto this spawn (RAM-only,
     *  like skillOverride): set by /clear and fork so a configured tool
     *  surface survives those respawns. On a fresh create, the create-body
     *  passthrough is captured instead (see extractToolProfile). Undefined =
     *  no default tool surface beyond whatever the create body set. */
    toolProfile?: SessionToolProfile,
    /** A provider reset owns the base skill policy even when it is explicitly
     *  undefined. Skip only the spawn-time override projection; clear re-applies
     *  the RAM override afterward without persisting it as the new base. */
    preserveBaseSkillPolicy = false,
    /** Hold store/list/created publication behind a provider durable seed. */
    deferPublication = false,
  ): SessionInfo {
    const providerName = opts.provider ?? this.deps.host.defaultProvider()
    const provider = this.deps.providers.get(providerName)
    const fullOpts: Options & { provider?: string } = { ...opts, provider: providerName }
    if (this.deps.deletion.isTombstoned(id)) {
      // delete() may overtake any slow async path via its op-lock escape
      // hatch. A tombstone covers both resume and turn-less fresh respawns,
      // and also the window before metadata removal has completed.
      throw new HttpError(410, `session ${id} was deleted and cannot be respawned`)
    }
    const requestedMode = fullOpts.permissionMode

    // NOTE: the spawn-time mode filter (which of plan/auto/… actually reaches
    // the SDK) lives in claude-provider's sdkForwardMode — there is nothing to
    // do with permissionMode here. `requestedMode` is read only for
    // snapshotMeta / logging below; the session's own `permissionMode` field
    // (set below) stays the source of truth for canUseTool and the UI.

    // The app's default is the 1M-context beta — the New Session dialog sends
    // it on every create. Fill the same default on every OTHER spawn path here
    // (the single funnel create / resume / respawnFresh / fork / clear pass
    // through) so a session that carries no betas — chiefly one adopted from
    // disk, CLI-created or re-opened after delete — doesn't resume bare-model
    // and silently drop to the model's default 200K window. Normalizing
    // fullOpts BEFORE snapshotMeta keeps the persisted meta and the subprocess
    // consistent, so resume/fork/clear/restart inherit the flag.
    //
    // Only ABSENT betas (undefined) are defaulted. An explicitly supplied
    // list — including `[]`, the API-visible way to opt out of the 1M window
    // and run at the model's native context — is respected verbatim.
    if (fullOpts.betas === undefined) {
      fullOpts.betas = [ONE_M_CONTEXT_BETA]
    }

    if (!fullOpts.resume || fullOpts.forkSession) {
      fullOpts.sessionId = id
    }

    const existingMeta = this.deps.store()?.get(id)
    const metaSnapshot = sessionMetaFromOptions(fullOpts, providerName)

    // Profile resolution: prefer opts.profileId (create/fork), fall back to
    // persisted meta (resume/respawn). A dangling pin self-heals to the
    // active profile.
    const requestedProfileId =
      (fullOpts as { profileId?: string }).profileId ?? existingMeta?.profileId
    let profile = effectiveProfileFor(requestedProfileId)
    let profileId = requestedProfileId
    if (profileId && !findProfile(defaultConfig.profiles, profileId)) {
      log.warn(`[session ${id}] profile ${profileId} no longer exists — clearing reference`)
      profileId = undefined
      profile = effectiveProfileFor(undefined)
    }
    metaSnapshot.profileId = profileId

    // Split the resume/discard seed by frame origin (see the Session literal
    // below for why). stampReceivedAt is set-only-if-absent, so frames that
    // already carry a timestamp (the normal case) keep it.
    const seedMain: SDKMessage[] = []
    const seedSub: SDKMessage[] = []
    for (const m of historySeed ?? []) {
      stampReceivedAt(m)
      if (getParentToolUseId(m) != null) seedSub.push(m)
      else seedMain.push(m)
    }

    // Seed the in-memory ring with the on-disk transcript tail on resume.
    // A normally-running session maintains the invariant "history holds the
    // session's recent messages"; a resumed session starts with an empty
    // ring because the SDK loads the transcript as CONTEXT and never
    // re-emits it through the Query stream. Without this seed, the first
    // subscribe replays nothing and the client shows a blank transcript
    // until a new turn lands. Seeding here ? before the pump starts and the
    // session enters the map ? restores the invariant so replay / reconnect
    // / second-panel subscribe all see the history with zero client-side
    // special-casing. readHistoryPage already normalizes to the live wire
    // shape AND applies the same oversized-tool_result cap the live pump
    // does (see history-reader.ts / trimLargeToolResults), so seeded and
    // live frames are indistinguishable downstream.
    // Seed split by frame origin: main-thread frames go to `history`,
    // subagent frames (parent_tool_use_id != null ? only present in seeds
    // built from a live session's merged view, e.g. discard(); the
    // claude/CLI disk reader drops isSidechain lines, while the native log
    // keeps them) to `subagentHistory`. Each ring takes
    // its own tail, so neither budget can crowd the other at seed time.
    // stampReceivedAt fills in any frame that lacks a timestamp (a disk
    // line without one) so the mergedHistory sort stays a total order.
    const historySeedMain = seedMain.slice(-this.deps.historyCap)
    const historySeedSub = seedSub.slice(-this.deps.subagentHistoryCap)
    // Persisted metadata is built once here (precedence / lifecycle resets
    // live in sessionMetaForSpawn). Every later field mutation goes through
    // the meta helpers ? there are no flat persisted fields on Session.
    const meta = sessionMetaForSpawn({
      id,
      provider: providerName,
      now: Date.now(),
      opts: fullOpts,
      snapshot: metaSnapshot,
      existingMeta,
      prefs,
      messageCount: historySeedMain.length + historySeedSub.length,
    })

    const runtime = createSessionRuntime({
      // The profile this subprocess is spawned WITH, recorded for the aux
      // calls: an unpinned session keeps running on it even after the user
      // activates another profile (RAM-only — see SessionCapabilityState.spawnProfile).
      spawnProfile: profile,
    })
    // Seed dispatch-side runtime state; promptUuids carries the resume
    // sidecar (empty for fresh spawn / fork / clear).
    runtime.dispatch = { ...runtime.dispatch, promptUuids: promptUuids ?? [] }
    runtime.turn = { ...runtime.turn, running: true }
    runtime.transcript = {
      ...runtime.transcript,
      history: historySeedMain,
      subagentHistory: historySeedSub,
    }
    runtime.ramOverrides = {
      // Carry a spawn-scoped tool-surface profile. A caller-supplied profile
      // (/clear, fork) wins; otherwise capture any create-body passthrough so
      // it too survives a later /clear. RAM-only — see SessionRamOverrideState.
      toolProfile: toolProfile ?? extractToolProfile(fullOpts),
      // Seed the session-level skill override. RAM-only — fork() passes
      // the parent's value through; create()/resume() pass undefined and
      // fall back to the global config via the spawn-time projection
      // below. Stored on the Session so info()/persist() can broadcast it
      // and so applyDynamicSkillOverrides can re-apply on later switches.
      skillOverride,
    }
    const session: Session = {
      meta,
      runtime,
      services: createPendingSessionServices(),
    }

    // Per-spawn memory loop: host-held state + live provider roots. The loop
    // resolves the active provider at spawn (fail-soft) and backs both the
    // native core's memory seam and the broker's live root view.
    const memoryLoop = this.deps.memoryLoopHost.createSessionLoop({
      sessionId: id,
      cwd: () => this.deps.sessions.get(id)?.meta.cwd ?? session.meta.cwd ?? fullOpts.cwd ?? '',
      settingsFor: (pluginId) => this.deps.control.effectivePluginSessionSettingsForSession(session, pluginId),
    })
    this.deps.memoryLoops.set(session, memoryLoop)
    session.memoryAccess = () => memoryLoop.accessRoots()

    wireSpawnSessionInteractions(session, fullOpts, {
      permBroker: this.deps.permBroker,
      elicitBroker: this.deps.elicitBroker,
      dialogBroker: this.deps.dialogBroker,
      wrapCanUseTool: (s, canUseTool) => this.withSnapshotCapture(s, canUseTool),
      onPermissionRequest: (s, snapshot) => this.deps.host.notifyGlobalPermissionRequest(s, snapshot),
      onPermissionPendingChanged: (s) => this.deps.host.notifyPermissionPendingChanged(s),
      onElicitationPendingChanged: (s) => this.deps.host.notifySessionPendingChanged(s),
      onDialogPendingChanged: (s) => this.deps.host.notifySessionPendingChanged(s),
    })

    // @-reference guidance on EVERY spawn path that passes through this
    // funnel (create / resume / respawnFresh / fork / clear).
    // Composes with whatever the caller supplied — a create-body custom
    // prompt included — and never replaces it. The CLI
    // appends a preset-append AFTER a main-thread agent's persona prompt
    // (probe-verified), so persona sessions keep their persona.
    fullOpts.systemPrompt = withFileReferenceGuidance(fullOpts.systemPrompt)

    const sdkOptions = this.deps.spawnOptions.sanitizeSdkOptions({
      ...applyToolProfile(applySkillPolicyToOptions(fullOpts, skillOverride, preserveBaseSkillPolicy), session.runtime.ramOverrides.toolProfile),
    } as Options & { provider?: string })

    // Inject the first-party in-process MCP servers (session-cwd-bound tools)
    // into the spawn-time mcpServers map. Done AFTER snapshotMeta so the
    // persisted `mcpServerNames` stays the user-configured set. Record the
    // pre-injection user map so an immediate first-party toggle can re-run
    // injection without dropping the user's servers.
    session.runtime.misc.dynamicMcpServers = fullOpts.mcpServers as Record<string, unknown> | undefined
    session.runtime.capabilities.firstPartyErrors = undefined
    fullOpts.mcpServers = this.deps.mcp.injectAll(fullOpts.mcpServers as Record<string, unknown> | undefined, session) as Options['mcpServers'] | undefined
    const handle = provider.createSession({
      id,
      provider: providerName,
      profile,
      cwd: fullOpts.cwd,
      model: fullOpts.model,
      agent: fullOpts.agent,
      permissionMode: requestedMode === 'plan' ? 'default' : requestedMode,
      title: fullOpts.title,
      betas: Array.isArray(fullOpts.betas) ? fullOpts.betas : undefined,
      effortLevel: session.meta.effortLevel,
      thinking: session.meta.thinking,
      taskBudget: session.meta.taskBudget,
      fastMode: session.meta.fastMode,
      memoryLoop: memoryLoop.port,
      cliDebug: this.resolveCliDebug(session),
      env: customEnv,
      mcpServers: fullOpts.mcpServers as Record<string, unknown> | undefined,
      enabledPlugins: (fullOpts as { enabledPlugins?: string[] }).enabledPlugins ?? existingMeta?.enabledPlugins,
      // The session pump acks every terminal result (buildPumpDeps), so an
      // in-process core can hold an injection-only turn until queued user
      // prompts are materialized — user input wins the idle window (T23).
      hostSettlesTurn: true,
      includePartialMessages: fullOpts.includePartialMessages,
      includeHookEvents: true,
      inProcessHookForward: (_sid, event) => this.deps.host.recordHookRun(id, event),
      inProcessTaskSnapshot: (_sid, tasks) => {
        void this.deps.host.reconcileTasksFromStopHook(id, tasks).catch((err) => {
          log.warn(`[session ${id}] Stop-hook task reconcile failed:`, err)
        })
      },
      inProcessSubagentStop: (_sid, info) => this.deps.taskWork.settleFromHook(id, info),
      // Forward subagent text/thinking frames so SubagentOverlay can render
      // the nested transcript. Spawn-time SDK Options key (config-gated;
      // not runtime-switchable — it's not a Settings key).
      forwardSubagentText: this.deps.forwardSubagentText,
      resume: fullOpts.resume,
      forkSession: fullOpts.forkSession,
      resumeSessionAt: (fullOpts as { resumeSessionAt?: string }).resumeSessionAt,
      onUserMessageConsumed: (msg) => this.deps.turn.onInputConsumed(id, msg),
      onUserMessagePersistence: (msg) => {
        if (typeof msg.uuid === 'string') this.deps.turn.releaseAttachmentLeasesForUuid(id, msg.uuid)
      },
      onSupplementDelivered: (uuid, outcome) => this.deps.turn.onSupplementDelivered(id, uuid, outcome),
      canUseTool: fullOpts.canUseTool as ((...args: unknown[]) => Promise<unknown>) | undefined,
      // Native `/compact` control action: record the request (with its focus
      // instructions) on the session; the post-settle trigger (onTurnSettling's
      // setImmediate — the same point as the auto-compact trigger) runs the
      // in-place compaction flow once the control turn has settled idle.
      // Recording here rather than compacting inline is the lifecycle contract:
      // compactInPlace refuses an in-flight turn, and the control turn IS in
      // flight until its result settles. A gone session (deleted mid-turn) has
      // nothing to compact.
      requestCompact: async (instructions) => {
        this.deps.usageCompaction.requestManualCompact(id, instructions)
      },
      // Host-bound mid-turn compaction (native loop round boundary): pressure
      // or post-overflow recovery while the turn is live. The session awaits
      // this callback, so a landed compaction returns true and the loop
      // continues/retries against the compacted history.
      compactDuringTurn: (req) => this.deps.usageCompaction.compactDuringTurn(id, req),
      onActiveWorktree: (worktree) => this.applyActiveWorktree(id, worktree),
      onElicitation: fullOpts.onElicitation as ((...args: unknown[]) => Promise<unknown>) | undefined,
      // Atomic pair: the SDK requires onUserDialog whenever
      // supportedDialogKinds is non-empty, so the two always travel together.
      onUserDialog: fullOpts.onUserDialog as ((...args: unknown[]) => Promise<unknown>) | undefined,
      supportedDialogKinds: (fullOpts as { supportedDialogKinds?: string[] }).supportedDialogKinds,
      // Every session carries the @-reference guidance — the native
      // provider builds its prompt in-process and has no SDK options, so it
      // gets the text through this provider-level field.
      systemPromptAppend: FILE_REFERENCE_GUIDANCE,
      teamPort: this.deps.teamHost.toolPort,
      providerExtras: { sdkOptions },
    })
    bindSessionHandle(session, handle)
    this.deps.control.syncEffectiveSettings(session)

    // Same-id replacement (resume()/respawnFresh() spawn with an existing
    // id): if a live handle already sits in the map under this id, destroy it
    // BEFORE overwriting. Otherwise the previous handle is orphaned and keeps
    // running — a duplicate session (observed with racing resume() calls).
    // destroy() detaches the old handle's lifecycle callbacks so its exit
    // can't fire cleanup into the new session.
    const superseded = this.deps.sessions.get(id)
    if (superseded && superseded.services.handle && superseded.services.handle !== handle) {
      log.warn(`[session ${id}] spawn superseding a live session — destroying prior handle`)
      this.deps.usageCompaction.cancelPrecomputed(superseded)
      try {
        void this.deps.host.destroyProviderHandle(superseded.services.handle, 'session superseded by new spawn').catch((err) => {
          log.warn(`[session ${id}] failed to destroy superseded handle:`, err)
        })
      } catch (err) {
        log.warn(`[session ${id}] failed to destroy superseded handle:`, err)
      }
    }

    session.runtime.turn.pumpTask = this.deps.host.pump(session)
    // Clear any snapshot / sidecar tombstone from a previous session with
    // this id, so the new session's sidecar writes are not silently suppressed.
    this.deps.snapshotStore.revive(id)
    this.deps.snapshots.revive(id)
    this.deps.turnAnchorStore.revive(id)
    this.deps.resultFrameStore.revive(id)
    this.deps.taskWork.revive(id)
    this.deps.promptUuidStore.revive(id)
    this.deps.clientOperationStore.revive(id)
    this.deps.steeredStore.revive(id)
    if (deferPublication) {
      this.deps.deferredPublications.set(id, { joinGroupOf, evictingSource, replacesSource })
    }
    this.deps.sessions.set(id, session)
    // Fill session.runtime.tasks.tasks from the durable sidecar (fire-and-forget — see the
    // method). AFTER the map insert so a load that lands late still folds into
    // the live object everyone else resolves by id.
    this.deps.taskWork.hydrate(id, session)
    metrics.gauge('sessions_active', this.deps.sessions.size)
    log.info(`[session ${id}] spawned model=${fullOpts.model ?? 'default'}, permissionMode=${requestedMode ?? 'default'}, resume=${!!fullOpts.resume}`)
    // Zero-turn Context bar seed — fire at spawn, NOT at init: control
    // requests answer seconds before the (proxy-delayable) init frame
    // reaches the pump. See seedContextUsage for the trigger family.
    this.deps.usageCompaction.seedContextUsage(session)
    // Resolve the route's DECLARED capability set (profile override → shipped
    // catalog → fail-soft default) so the very first `created` frame already
    // carries the correct visible/levels state — no follow-up update needed.
    // One resolved fact, shared with the wire gate: capability is never
    // re-derived from the model id at request time.
    this.deps.control.applyCapabilityProjection(session)
    // Brand-new session (or a resume, which also "creates" as far as the
    // UI list is concerned): persist to disk, then broadcast `created`
    // instead of `update`. The frontend `created` handler is the one
    // that knows how to insert, so there's a single canonical origin
    // for the row — no races with the POST /sessions response.
    this.deps.host.writeStore(session)
    // `joinGroupOf` (set by /clear, restart, fork) is conditionally spread so
    // the wire frame stays clean (no `undefined` key) for plain creates.
    if (!deferPublication) {
      this.deps.host.broadcastGlobal({
        kind: 'created',
        session: this.deps.host.info(session),
        ...(joinGroupOf ? { joinGroupOf } : {}),
        ...(evictingSource ? { evictingSource: true } : {}),
        ...(replacesSource ? { replacesSource: true } : {}),
      })
      this.captureGitHead(session)
    }

    return this.deps.host.info(session)
  }

  async clear(id: string, opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] }): Promise<SessionInfo> {
    // Refuse BEFORE touching in-flight sends: a rejected clear must be a pure
    // no-op (no cancelPendingSend / clearGeneration bump).
    this.deps.teamHost.assertTeamSessionClearable(id)
    // Team lead migration preflight: an unreadable/corrupt or busy-locked team
    // store refuses before ANY side effect (no pending-send cancellation, no
    // interrupt, no replacement session). doClear re-checks under its op lock.
    const clearMeta = this.deps.sessions.get(id)?.meta ?? this.deps.store()?.get(id)
    if (this.deps.teamHost.isTeamLeadRoot(clearMeta)) await this.deps.teamHost.service.assertTeamReadable(id)
    this.deps.turn.cancelPendingSend(id, 'clear')
    // Idempotency fast path BEFORE queueing on the op lock: a second clear()
    // while one is in flight returns the current info at once, as it always
    // has, instead of waiting for the first to remove X and then 404ing.
    const inFlight = this.deps.sessions.get(id)
    if (inFlight?.runtime.turn.clearing) {
      if (opts?.deleteTranscript) {
        throw new HttpError(409, `session ${id} is already clearing; retry permanent clear after it finishes`)
      }
      return this.deps.host.info(inFlight)
    }
    return this.deps.opLock.run(id, () => this.doClear(
      id,
      opts,
      opts?.deleteTranscript ? this.deps.deletion.replacementForPermanentClear(id) : undefined,
    ))
  }

  private async doClear(
    id: string,
    opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] },
    replacementId?: string,
  ): Promise<SessionInfo> {
    this.deps.teamHost.assertTeamSessionClearable(id)
    if (replacementId) {
      const replacement = this.deps.sessions.get(replacementId)
      if (!replacement && this.deps.store()?.has(replacementId)) {
        throw new HttpError(409, `replacement session ${replacementId} is dormant; resume it or permanently delete session ${id} directly`)
      }
      if (replacement) {
        const source = this.deps.sessions.get(id)
        // A retry of a failed permanent clear can see X only in the store (its
        // live handle was unloaded before the failure): read the team flag and
        // team binding from whichever copy exists so Y keeps X's Team mode.
        const sourceMeta = source?.meta ?? this.deps.store()?.get(id)
        if (source?.runtime.turn.clearing) {
          throw new HttpError(409, `session ${id} is already clearing; retry permanent clear after it finishes`)
        }
        const migratingTeam = this.deps.teamHost.isTeamLeadRoot(sourceMeta)
        if (migratingTeam) await this.deps.teamHost.service.assertTeamReadable(id)
        if (source) source.runtime.turn.clearing = true
        try {
          if (migratingTeam) {
            await this.deps.teamHost.migrateTeamToReplacement(id, replacementId, sourceMeta?.teamMode === true)
          }
          await this.deps.host.deleteSourceForPermanentClear(id, replacementId)
          return this.deps.host.info(this.deps.host.requireRunnable(replacementId))
        } finally {
          if (source) source.runtime.turn.clearing = false
        }
      }
      this.deps.deletion.clearPermanentClearReplacement(id)
    }

    const s = this.deps.host.requireRunnable(id)
    this.deps.usageCompaction.cancelPrecomputed(s)
    if (s.runtime.turn.clearing) {
      if (opts?.deleteTranscript) {
        throw new HttpError(409, `session ${id} is already clearing; retry permanent clear after it finishes`)
      }
      return this.deps.host.info(s)
    }

    // A SEEDED clear (the /handoff continuation, also the idle-compact
    // plugin's automatic compaction) must not drain input that arrived while
    // its summarize await was in flight — the drain below would silently
    // destroy a message the user sent from another tab (or a scheduled send
    // firing) instead of carrying it into the continuation. Checked here —
    // under the op lock, immediately before the drain — rather than in
    // compact(), so no race window exists between the check and the drain.
    // A plain /clear keeps the drain semantics: wiping IS the user's intent.
    // Must run BEFORE s.clearing = true — phaseOf maps clearing to 'working'.
    if (opts?.seedText && this.deps.host.phaseOf(s) !== 'idle') {
      throw new HttpError(409, `session ${id} became busy while the hand-off summary was generated; retry when idle`)
    }

    // Team lead migration preflight under the op lock: an unreadable/corrupt or
    // busy-locked team store refuses before any side effect (nothing has been
    // touched yet beyond the pending-send cancellation at entry).
    const migratingTeam = this.deps.teamHost.isTeamLeadRoot(s.meta)
    if (migratingTeam) await this.deps.teamHost.service.assertTeamReadable(id)

    s.runtime.turn.clearing = true
    log.info(`[session ${id}] clear: detaching pre-clear conversation`)
    try {
      // Resolve any pending tool-permission requests so SDK awaiters
      // don't hang once we destroy the handle.
      this.deps.permBroker.denyAll(s)
      this.deps.elicitBroker.cancelAll(s)
      this.deps.dialogBroker.cancelAll(s)

      // Drain any in-flight assistant turn or queued user input. The
      // interrupt lands against the OLD Query; its result frame won't
      // matter once we unload, but interrupting first lets the SDK exit
      // cleanly instead of mid-API-call.
      if (s.runtime.turn.pendingTurns > 0 || s.services.handle.queueDepth > 0) {
        try {
          await this.deps.host.requireHandleMethod<() => Promise<void>>(
            s,
            'interrupt',
            'interrupt',
            'supportsInterrupt',
          )()
        } catch (err) {
          log.warn(`[session ${id}] clear: interrupt before detach failed:`, err)
        }
      }
      s.services.handle.clearQueuedInput?.()

      // Capture the settings to clone into the fresh session BEFORE unloading
      // X (unload destroys the handle and removes X from the live map). A
      // provider with base/effective persona state supplies the pre-persona
      // base; its explicit undefined fields must not fall back to SessionInfo,
      // which exposes effective values. Other providers keep the old settings.
      const resetBase = s.services.handle.getResetBaseSettings?.()
      const settings = {
        provider: s.meta.provider,
        cwd: s.meta.cwd,
        model: resetBase ? resetBase.model : s.meta.model,
        permissionMode: (resetBase ? resetBase.permissionMode : s.meta.permissionMode) as Session['meta']['permissionMode'],
        // Plain /clear starts a FRESH conversation, so Y is untitled — the
        // sidebar falls back to the id prefix and the first post-clear message
        // auto-titles it. Carrying X's title over would stick a stale label on
        // the new conversation forever (autoGenerateTitle short-circuits once a
        // title exists). Compact (seedText) is a CONTINUATION of the same
        // conversation, so it keeps X's title: the client's isFirstUserTurn is
        // suppressed by the seeded summary, so a compacted Y would otherwise
        // stay untitled forever.
        title: opts?.seedText ? s.meta.title : undefined,
        effortLevel: (resetBase ? resetBase.effortLevel : s.meta.effortLevel) as Session['meta']['effortLevel'],
        skills: resetBase?.skills,
        thinking: s.meta.thinking,
        taskBudget: s.meta.taskBudget,
        autoCompactWindow: s.meta.autoCompactWindow,
        betas: s.meta.betas,
        hooks: s.meta.hooks,
        // /clear resets the conversation, not the configuration: X's extra
        // working directories carry onto Y (already normalized absolute).
        additionalDirectories: s.meta.additionalDirectories,
        fastMode: s.meta.fastMode,
        enabledPlugins: s.meta.enabledPlugins,
        // /clear resets the conversation, not the composition: Y keeps X's
        // preset label + revision (and the already-carried composition fields).
        preset: s.meta.preset,
        presetRevision: s.meta.presetRevision,
        // Carry X's MCP selection onto Y — a /clear must not widen the tool
        // set to whatever is globally enabled right now (same semantics as
        // resume / fork; applySessionMcpServers consumes this).
        mcpServerNames: s.meta.mcpServerNames,
        pluginSettings: s.meta.pluginSettings,
        // Carry X's session-level skill override onto Y so a pinned restrictive
        // policy survives /clear. fork() forwards this via its 5th spawn() arg;
        // clear() must do the same or Y silently falls back to the global
        // (possibly permissive) policy.
        skillOverride: s.runtime.ramOverrides.skillOverride,
        // Carry X's tool-surface profile onto Y the same way (tool surface is
        // spawn-time, so a fresh spawn would lose a configured tool set).
        toolProfile: resetBase ? resetBase.toolProfile : s.runtime.ramOverrides.toolProfile,
        // Carry X's main-thread persona onto Y for the same reason: /clear
        // (and compact, which shares this path) resets the CONVERSATION, not
        // the session's configuration. Dropping it here would silently hand
        // back a plain session after twenty turns as a custom agent.
        agent: s.meta.agent,
        // Carry X's worktree isolation onto Y: X's cwd IS the worktree path,
        // so Y runs there — without the metadata Y would be an unbadged
        // session inside a worktree dir the delete-confirm dirty check never
        // sees and whose registration would orphan when Y is deleted. /clear
        // resets the conversation, not the isolation (unlike fork, which
        // deliberately lands in the main repo).
        // Legacy metas (persisted before WorktreeInfo.path existed) have no
        // recorded path — backfill it from X's cwd (the actual dir), so Y's
        // meta claims the inherited dir for cleanup, the dirty check and the
        // orphan sweep instead of relying on cwd fallbacks everywhere.
        worktree: s.meta.worktree
          ? { ...s.meta.worktree, path: s.meta.worktree.path ?? s.meta.cwd }
          : undefined,
      }

      // Pure-UI pref overrides + per-server first-party tool pins ride the
      // same "reset the conversation, not the configuration" rule as agent /
      // toolProfile above. They must be passed as spawn's `prefs` arg: Y has
      // a NEW id, so `existingMeta` is undefined and the persisted-meta
      // fallback cannot see X's values.
      //
      // All-undefined (X inherits every global default and pins no server)
      // collapses to `undefined` rather than an empty object, so spawn's
      // `prefs?.field ?? existingMeta?.field` fallback stays live for any
      // future same-id caller — an empty object would shadow it.
      const carriedPrefs = s.meta.showPinnedUserMessage !== undefined
        || s.meta.autoRecap !== undefined
        || s.meta.transcriptDetail !== undefined
        || s.meta.appToolsGit !== undefined
        || s.meta.firstPartyTools !== undefined
        || s.meta.pinned !== undefined
        ? {
            showPinnedUserMessage: s.meta.showPinnedUserMessage,
            autoRecap: s.meta.autoRecap,
            transcriptDetail: s.meta.transcriptDetail,
            appToolsGit: s.meta.appToolsGit,
            firstPartyTools: s.meta.firstPartyTools,
            pinned: s.meta.pinned,
          }
        : undefined

      // Spawn a fresh session Y under a new id, same settings, no `resume:`.
      // spawn() persists Y, broadcasts `created`, and starts its pump.
      const freshOpts = this.deps.spawnOptions.base({
        provider: settings.provider,
        cwd: settings.cwd,
        model: settings.model,
        permissionMode: settings.permissionMode,
        title: settings.title,
        effortLevel: settings.effortLevel,
        thinking: settings.thinking,
        taskBudget: settings.taskBudget,
        autoCompactWindow: settings.autoCompactWindow,
        betas: settings.betas,
        hooks: settings.hooks,
        // settings.additionalDirectories rides the same "reset the
        // conversation, not the configuration" rule as hooks: /clear keeps
        // the user's extra working directories on the new session id.
        additionalDirectories: settings.additionalDirectories,
        enabledPlugins: settings.enabledPlugins,
        preset: settings.preset,
        presetRevision: settings.presetRevision,
        // snapshotMeta captures this — Y keeps the isolation metadata (badge,
        // delete-confirm dirty check, worktree cleanup) while running in the
        // inherited worktree dir.
        worktree: settings.worktree,
      }) as Options & { provider?: string; enabledPlugins?: string[]; pluginSettings?: unknown }
      // Carry the base spawn-time skill policy separately from skillOverride.
      // preserveBaseSkillPolicy below makes even an explicit undefined base win
      // over the spawn projection; the RAM override is re-applied afterward.
      if (resetBase) freshOpts.skills = settings.skills
      // Carry per-session plugin settings onto the fresh session (new id —
      // snapshotMeta captures it from here, same as fork).
      freshOpts.pluginSettings = settings.pluginSettings
      // Carry the persona, through the same drop-guard resume/fork use: a
      // definition deleted or disabled meanwhile must not be resurrected.
      freshOpts.agent = this.deps.host.effectiveStartAsAgent({ agent: settings.agent }, 'clear', id)
      await this.deps.spawnOptions.applySessionMcpServers(freshOpts, settings.mcpServerNames, id)
      // spawn() builds a fresh canUseTool for Y (permBroker.buildCanUseTool),
      // so we do NOT reuse X's canUseTool closure — Y gets its own permission
      // tracker. spawn() also applies the skill policy to sdkOptions.
      //
      // Spawn Y BEFORE unloading X: if spawn() throws (invalid resolved
      // options, provider createSession rejecting, mpStore path resolution
      // throwing), X is still live and runnable — the finally resets
      // s.clearing and the tab keeps its session. Unloading X first would
      // orphan the tab (X gone from the map, Y never registered). This also
      // keeps the `s.clearing` idempotency guard effective for the whole
      // spawn+fastMode window: a concurrent second clear(id) returns X's info
      // instead of racing into a 404 once X is removed.
      const deferSeedPublication = Boolean(opts?.seedText && typeof s.services.handle.seedCompactSummary === 'function')
      const newY = this.deps.host.spawn(
        randomUUID(),
        freshOpts,
        undefined,
        undefined,
        settings.skillOverride,
        carriedPrefs,
        id,
        // evictingSource: X is being detached by this clear(), so the client
        // bypasses its maxGroupSize cap when appending Y to X's group (the
        // group only grows transiently until swapSession / session-removed
        // evicts X). Without this, a full group flashes Y under "Ungrouped".
        true,
        undefined, // promptUuids
        undefined, // replacesSource
        settings.toolProfile,
        resetBase !== undefined,
        deferSeedPublication,
      )
      const newYId = newY.id

      // A reset base carries its own spawn-time skill policy, which deliberately
      // outranks the spawn projection of skillOverride. Re-apply that RAM-only
      // dynamic layer as fork() does, so the override still wins without
      // replacing the base policy that clearing the override must reveal.
      if (resetBase && settings.skillOverride && settings.skillOverride.kind !== 'inherit') {
        try {
          await this.deps.host.applyDynamicSkillOverrides(this.deps.host.requireLive(newYId))
        } catch (err) {
          log.warn(`[session ${newYId}] clear: re-applying skillOverride failed:`, err)
        }
      }

      // fastMode is runtime state re-applied via applyFlagSettings, not an
      // Options field spawn() reads (it only carries forward from an existing
      // persisted meta, which Y lacks). Re-apply it on the live Y so a fast-
      // mode session stays fast after /clear. Best-effort: a failure is logged
      // and the clear still completes (Y is usable, just without fast mode).
      if (settings.fastMode) {
        const provider = this.deps.providers.get(settings.provider)
        if (provider?.capabilities?.supportsFastMode) {
          try {
            await this.deps.host.setFastMode(newYId, true)
          } catch (err) {
            log.warn(`[session ${newYId}] clear: re-applying fastMode failed:`, err)
          }
        }
      }

      // Optional compaction seed. Native replacements stay unpublished until
      // their catalog+summary share one durable flush; legacy providers keep
      // the existing best-effort control-message path.
      if (opts?.seedText) {
        try {
          await this.deps.usageCompaction.seedCompactSummary(
            newYId,
            opts.seedText,
            opts.handoff === true,
            opts.attachments,
          )
        } catch (err) {
          if (deferSeedPublication) {
            try {
              await this.discardUnpublishedSession(newYId)
            } catch (cleanupErr) {
              log.warn(`[session ${newYId}] clear: destroying unpublished replacement failed:`, cleanupErr)
            }
            throw err
          }
          log.warn(`[session ${newYId}] clear: seeding compact summary failed:`, err)
        }
      }
      if (deferSeedPublication) this.publishDeferredSession(newYId)

      // Team lead: migrate the Agent Team (store file, member bindings, lead
      // binding) onto the replacement Y before X is detached. A failure rolls
      // the migration back in reverse and removes Y, leaving X's team live.
      // The old store file is gone after a successful transfer, so the detach
      // below never removes a team for X.
      if (migratingTeam) {
        try {
          await this.deps.teamHost.migrateTeamToReplacement(id, newYId, s.meta.teamMode === true)
        } catch (err) {
          await this.deps.teamHost.cleanupFailedTeamReplacement(newYId)
          throw err
        }
      }

      // Detach X now that Y is live. The ordinary path destroys the live
      // Query, removes X from the store, and leaves its transcript resumable.
      // The permanent path instead shares delete()'s process-exit barrier and
      // strict transcript/app-sidecar cleanup, but never removes the worktree
      // inherited by Y.
      //
      // Both paths remove X from sessions.json and broadcast `removed` only
      // after their cleanup succeeds, so X leaves the sidebar. The ordinary
      // trade-off is that resume(X) loses app-level config (model/
      // permissionMode/plugins/hooks/skillOverride), rebuilt from SDK disk
      // metadata by adoptDiskSession; the conversation content is intact,
      // which is the valuable part.
      if (opts?.deleteTranscript) {
        this.deps.deletion.setPermanentClearReplacement(id, newYId)
        await this.deps.host.deleteSourceForPermanentClear(id, newYId)
      } else {
        this.deps.deletion.clearPermanentClearReplacement(id)
        await this.unload(id, { removeFromStore: true })
      }

      log.info(`[session ${id}] clear: detached (fresh session=${newYId})`)
      if (opts?.deleteTranscript) return this.deps.host.info(this.deps.host.requireRunnable(newYId))
      return newY
    } finally {
      s.runtime.turn.clearing = false
    }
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
  async unload(id: string, opts: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean } = {}): Promise<void> {
    const s = this.deps.sessions.get(id)
    if (!s) return
    this.deps.usageCompaction.cancelPrecomputed(s)
    if (opts.terminated) {
      this.deps.host.patchMeta(s, {
        terminated: true,
        ...(opts.reason ? { terminatedReason: opts.reason } : {}),
      })
    }
    s.runtime.turn.running = false
    // A lead stop suppression only applies to the live turn it interrupted; a
    // teardown (sleep/delete/rebuild) has its own pending-delivery discard, so
    // no later genuine settle can be swallowed by a leftover token.
    this.deps.teamHost.clearTeamStopSuppression(id)
    // Queued team deliveries for this session cannot survive the teardown:
    // fail them now (the inbox mutation is synchronous) so they don't linger
    // in the Team log as delivered. Pick the most specific reason the caller
    // stamped before unloading (sleep sets slept, delete sets terminated). A
    // transient termination (transcript rebuild) is reported as unavailable —
    // the session is coming back, not permanently gone.
    const teamDiscardReason = opts.terminated
      ? isTransientTerminatedReason(s.meta.terminatedReason)
        ? 'target session is unavailable'
        : 'target session is terminated'
      : s.meta.slept
        ? 'target session is asleep'
        : 'target session is unavailable'
    void this.deps.teamHost.discardPendingForSession(id, teamDiscardReason).catch((err) => {
      log.warn(`[session ${id}] discarding queued team deliveries failed: ${(err as Error).message ?? err}`)
    })
    // Abort any in-flight `!`/`!!` exec so its child process doesn't outlive
    // the session. execInSession's finally still clears the controller, but
    // this fires the SIGKILL promptly rather than letting the orphan run to
    // its timeout / natural completion.
    this.deps.exec.abortFor(s)
    // Embedded terminal: same lifecycle bound — kill the shell tree, but
    // KEEP the persisted screen (unload is reversible; a later create
    // restores it). Delete removes the file separately (deleteLocked).
    this.deps.terminalService.dispose(id)
    // Abort an in-flight /handoff summarize on the same lifecycle bound: its
    // aux call must not keep burning tokens against a session being torn down
    // (the compact tail would 404 anyway once the store entry is gone).
    s.runtime.compaction.handoffAbort?.abort(new HttpError(409, 'session closed'))
    // Stop polling any background subagents' transcripts — a late completion
    // must not broadcast into a session being torn down.
    this.deps.taskWork.stopWatchers(id)
    if (opts.awaitDestroy) await this.deps.host.destroyProviderHandle(s.services.handle, opts.reason ?? 'unload')
    else void this.deps.host.destroyProviderHandle(s.services.handle, opts.reason ?? 'unload').catch((err) => {
      log.warn(`[session ${id}] provider destroy failed:`, err)
    })
    // Native destroy withdraws pending durable input synchronously, before its
    // first await. Only then may their deletion leases be released.
    this.deps.turn.releaseAllAttachmentLeases(id)
    // When terminating (explicit delete or graceful shutdown), await the
    // pump so the SDK subprocess has time to exit cleanly.
    if (opts.terminated) {
      try {
        await raceWithFallback(s.runtime.turn.pumpTask ?? Promise.resolve(), 1000, undefined)
      } catch { /* pump swallows errors internally */ }
    }
    this.deps.permBroker.denyAll(s)
    this.deps.elicitBroker.cancelAll(s)
    this.deps.dialogBroker.cancelAll(s)
    // Cancel any pending git-status broadcast — without this, a timer
    // scheduled by the last mutating tool_use could still fire after the
    // session is removed (the broadcast itself is a no-op then, but the
    // timer is dead code that should be released up front).
    this.deps.host.cancelGitBroadcast(id)
    endAllSubscribers(s)
    // Broadcast the running=false / terminated state BEFORE removing
    // from the map. Without this, the client's copy stays stale at
    // `running: true` — handleSelect then skips resume, and the user
    // hits a 409 on their next send. The session is still in the live
    // map at this point so info(s) works correctly.
    // `removeFromStore` suppresses the dormant `update` — `removed` is
    // broadcast at the tail instead (after the map delete), so the
    // client drops X from the sidebar rather than dimming it dormant.
    if (!opts.terminated && !opts.removeFromStore) {
      this.deps.host.broadcastGlobal({ kind: 'update', session: this.deps.host.info(s) })
    }
    this.deps.sessions.delete(id)
    // Synchronous state cleanup FIRST, before any await: fire-and-forget unload
    // callers (e.g. setCwd's `void unload()`) read the persisted meta / live map
    // immediately after the call returns, so the map removal, broadcasts and meta
    // persist must all land synchronously. The transcript HOLDER is deliberately
    // kept alive past this point — the in-flight durable work drained below
    // resolves it dynamically (eviction chains via ensureTranscriptReconciled; the
    // writer's appendBatch dep via holder() → getOrCreateTranscript, see writerFor).
    // Dropping the holder before that work settles would lose a tombstone append
    // still awaiting its reconcile (resurrecting an already-withdrawn prompt on the
    // next rebuild) and let a pending writer commit re-create a fresh sidecar out
    // from under the drain. (recoverTail no longer truncates the landed v1 suffix —
    // it keeps every complete line — so the drain is about ordering, not clipping.)
    metrics.gauge('sessions_active', this.deps.sessions.size)
    // Clear the recap state. The session is no longer in the manager's map so
    // getPhase will return 'unknown' from inside the manager — we still call
    // invalidate() to end any subscribers and clear the legacy in-flight slot.
    // Recap is in-memory only, so dropping the session here is the end of the line.
    this.deps.recapManager.invalidate(id)
    this.deps.recapManager.cleanup(id)
    // Delete / clear / permanent discard drop the session entirely; an
    // ordinary hibernate keeps the counters for the resumed session.
    if (opts.removeFromStore || opts.terminated) this.deps.usageCompaction.clearAuxUsage(id)
    this.deps.permBroker.removeDenialTracker(id)
    if (opts.removeFromStore) {
      // clear(): drop X from sessions.json so it leaves the sidebar, but
      // LEAVE the transcript file on disk — resume(X) re-adopts it via
      // adoptDiskSession and recovers the pre-clear conversation. Broadcast
      // `removed` (not dormant `update`) so the sidebar drops X entirely.
      // Not terminated, no pump await — X is a normal resumable session,
      // just hidden from the sidebar.
      this.deps.store()?.remove(id)
      this.deps.host.broadcastGlobal({ kind: 'removed', id })
    } else if (!this.deps.deletion.isPermanentlyDeleted(id)) {
      this.deps.host.writeStore(s)
    }
    // Drain in-flight durable work against the still-live holder before the
    // coordinator fences/drops the writer and closes the sidecar (file kept).
    // Conditional await keeps an idle unload synchronous past this point.
    const pendingQuiesce = this.deps.transcript.quiesceForUnload(id)
    if (pendingQuiesce) await pendingQuiesce
  }

  private publishDeferredSession(id: string): SessionInfo {
    const deferred = this.deps.deferredPublications.get(id)
    if (!deferred) return this.deps.host.info(this.deps.host.requireRunnable(id))
    const session = this.deps.host.requireRunnable(id)
    // Clear the suppression gate only after the provider's durable barrier has
    // resolved. The created frame is the first globally visible mutation.
    this.deps.deferredPublications.delete(id)
    this.deps.host.writeStore(session)
    this.deps.host.broadcastGlobal({
      kind: 'created',
      session: this.deps.host.info(session),
      ...(deferred.joinGroupOf ? { joinGroupOf: deferred.joinGroupOf } : {}),
      ...(deferred.evictingSource ? { evictingSource: true } : {}),
      ...(deferred.replacesSource ? { replacesSource: true } : {}),
    })
    this.captureGitHead(session)
    return this.deps.host.info(session)
  }

  async discardUnpublishedSession(id: string): Promise<void> {
    // Keep suppression active through teardown so neither update nor removed
    // can expose a session that was never successfully published. If destroy
    // rejects, Y may still be live in `sessions`; the gate must then stay in
    // place rather than exposing that ghost through lists or later persistence.
    await this.unload(id, { removeFromStore: true, awaitDestroy: true })
    this.deps.deferredPublications.delete(id)
  }

  /** Fire-and-forget capture of git anchors at session spawn: the
   *  worktree's HEAD SHA (gitStartSha, "This session" anchor) and the
   *  work-tree top level (repoRoot, git-snapshot fan-out group key).
   *  Extracted from spawn() for readability; gitStartSha is only captured
   *  once per session (autoResume restores it from meta), while repoRoot
   *  is re-captured whenever missing so sessions persisted before the
   *  field existed heal on their next spawn. */
  captureGitHead(session: Session): void {
    if (!session.meta.cwd) return
    const capturedFor = session.meta.cwd
    if (!session.meta.gitStartSha) {
      void tryCaptureGitHead(capturedFor).then((sha) => {
        // Identity check (not .has): a replaced Session object under the same
        // id must not write. cwd check: a relocation mid-capture must not let
        // a stale rev-parse re-anchor the session to the old tree. Patch only
        // this field — these callbacks land at an arbitrary point relative to
        // any locked op on the session, so a wholesale writeStore here could
        // revert a concurrent meta write.
        if (!sha || session.meta.terminated || session.meta.cwd !== capturedFor || this.deps.sessions.get(session.meta.id) !== session) return
        this.deps.host.patchMeta(session, { gitStartSha: sha })
        this.deps.store()?.patch(session.meta.id, { gitStartSha: sha })
        this.deps.host.broadcastGlobal({ kind: 'update', session: this.deps.host.info(session) })
      }).catch(() => {})
    }
    if (!session.meta.repoRoot) {
      void tryCaptureRepoRoot(capturedFor).then((root) => {
        if (!root || session.meta.terminated || session.meta.cwd !== capturedFor || this.deps.sessions.get(session.meta.id) !== session) return
        this.deps.host.patchMeta(session, { repoRoot: root })
        this.deps.store()?.patch(session.meta.id, { repoRoot: root })
      }).catch(() => {})
    }
  }

  /**
   * Wrap the permission broker so the first tool of a turn cannot mutate
   * before the turn-start snapshot lands, and so every mutation target gets
   * a whole-file before-copy for paths the git snapshots do not cover.
   * Capture failures are logged and never block the tool.
   */
  private withSnapshotCapture(session: Session, broker: BrokerCanUseTool): BrokerCanUseTool {
    return async (toolName, input, options) => {
      const state = session.runtime.transcript.turnSnapshot
      if (state !== undefined) {
        // The barrier: on a cold repo the first capture can take seconds.
        await state.anchorReady
        for (const target of toolTargetPaths(toolName, input, session.meta.cwd ?? '')) {
          if (state.captures.has(target)) continue
          try {
            state.captures.set(target, await this.deps.snapshots.captureToolTarget(session.meta.id, target))
          } catch (err) {
            log.warn(`[session ${session.meta.id}] tool-target capture failed for ${target}: ${(err as Error).message ?? err}`)
          }
        }
      }
      return broker(toolName, input, options)
    }
  }

  /** Effective per-session CLI debug intent: session override ?? global default. */
  resolveCliDebug(s: Session): boolean {
    return s.meta.cliDebug ?? defaultConfig.cliDebug ?? false
  }

  /** Provider-reported active worktree (EnterWorktree/ExitWorktree or the
   *  resume restore). Persist as last-known and broadcast on real change. */
  private applyActiveWorktree(id: string, next: ActiveWorktreeInfo | null): void {
    const s = this.deps.sessions.get(id)
    if (!s) return
    if (sameActiveWorktreeInfo(s.meta.activeWorktree ?? null, next)) return
    this.deps.host.updateMeta(s, { activeWorktree: next ?? undefined }, { touchActivity: false })
  }

  /** Destroy a provider handle. Native's destroy() resolves once the core is
   *  closed — there is no subprocess to wait for. */
  destroyProviderHandle(handle: ProviderSessionHandle, reason?: string): Promise<void> {
    return Promise.resolve(handle.destroy(reason))
  }

  /** Re-spawn a session's Query after a clean exit (idle timeout).
   *  Returns true if the session was successfully re-spawned. */
  async autoResume(session: Session): Promise<boolean> {
    // Guard: session must still be live and not explicitly stopped
    if (!this.deps.sessions.has(session.meta.id)) return false
    if (session.meta.terminated) return false
    // Degraded fence (spec §10): never auto-resume a degraded holder into a
    // live pump; recovery is an explicit Retry, not an idle ladder step.
    if (this.deps.transcript.isDegradedSync(session.meta.id)) return false
    // Guard: SessionManager.clear() is mid-flight and drives its own
    // respawn path. Returning false here lets handlePumpExit skip its
    // terminate tail (the `clearing` branch above) and clear() do the
    // fresh spawn without racing against an idle resume.
    if (session.runtime.turn.clearing) return false

    // Guard: the SDK only writes session data to disk after the first
    // `result` message. If no turn was completed, resume would fail
    // with "No conversation found with session ID: <uuid>".
    if (!session.meta.lastTurnAt) {
      log.warn(`[session ${session.meta.id}] auto-resume skipped — no completed turns (no disk data)`)
      return false
    }

    // Track consecutive resumes to avoid infinite loops
    const resumeCount = this.autoResumeCounts.get(session) ?? 0
    if (resumeCount >= MAX_AUTO_RESUME) {
      log.warn(`[session ${session.meta.id}] auto-resume limit reached (${resumeCount}/${MAX_AUTO_RESUME}), giving up`)
      return false
    }
    if (resumeCount >= MAX_AUTO_RESUME * 0.75) {
      log.warn(`[session ${session.meta.id}] auto-resume count approaching limit (${resumeCount}/${MAX_AUTO_RESUME})`)
    }

    log.info(`[session ${session.meta.id}] auto-resuming (attempt ${resumeCount + 1}/${MAX_AUTO_RESUME})`)

    // Keep the old handle (and its input queue) OPEN while buildResumeOpts
    // runs async (e.g. MCP OAuth refresh). A user turn sent during this
    // resume window lands in the still-open queue; respawnInPlace then
    // drains it (drainQueuedInput) and re-enqueues onto the fresh handle, so
    // the turn survives as the new Query's next input instead of being
    // dropped against an ended Pushable. Sends are rejected only once the
    // handle is actually closed.
    let resumeOpts: Options
    try {
      resumeOpts = await this.deps.spawnOptions.buildResumeOptions(session)
    } catch (err) {
      // No re-spawn will happen (the throw propagates to handlePumpExit,
      // which terminates the session). Surface any user turns that arrived during
      // the resume window but can't be carried over: we kept the old handle's
      // queue open precisely so a window send would queue, and a plain
      // destroy() would abandon them silently. Drain and report each as an
      // ephemeral notice (NOT history — the session is terminating anyway),
      // then destroy the old handle so its Pushable and lifecycle callbacks
      // are cleaned up exactly as the pre-window destroy used to, instead of
      // lingering on a terminated session.
      const stranded = session.services.handle.drainQueuedInput?.() ?? []
      this.deps.turn.releaseAttachmentLeasesForMessages(session.meta.id, stranded)
      for (const msg of stranded) {
        this.deps.host.broadcastSystemNotice(session, `自动恢复失败，消息未送达：${describeUserMessage(msg)}`)
      }
      await this.deps.host.destroyProviderHandle(session.services.handle, 'auto-resume-failed')
      throw err
    }
    // Re-check liveness after the async buildResumeOpts — a concurrent
    // unload() (Delete / shutdown) may have removed the session, and clear()
    // may have set `clearing` to drive its own respawn. Returning true makes
    // cleanupPump skip its termination tail in both cases (the session is
    // either gone or being taken over by clear()).
    if (!this.deps.sessions.has(session.meta.id) || session.meta.terminated || session.runtime.turn.clearing) return true
    await this.deps.host.respawnInPlace(session, resumeOpts, 'auto-resume')
    this.autoResumeCounts.set(session, resumeCount + 1)
    return true
  }

  /** Sole owner of the pump-exit decision. The pump reports "my stream
   *  ended" (PumpDeps.onPumpExit) and nothing else: supersession detection,
   *  auto-resume and the terminate tail all run here, and the decision half
   *  runs under the session's op lock so restart() / clear() / setProfile() /
   *  delete() serialize against it instead of racing it from another async
   *  context.
   *
   *  The races this closes (field-observed; previously guarded only by handle
   *  identity inside the pump's cleanup):
   *  - restart() destroys the old handle but stamps the replacement only
   *    after createSession returns. A teardown running in that window used to
   *    see its own handle as current, re-enter respawnInPlace through
   *    autoResume, destroy the handle the restart had just created, and
   *    cascade until the resume budget burned out — terminating a healthy
   *    session with 'query_ended' (the client's "session ended" dead end,
   *    observed on a profile-switch restart). Here the teardown queues on the
   *    lock and re-checks handle identity under it, after the restart stamped
   *    the replacement.
   *  - unload() stamps `terminated` BEFORE destroying the handle and (when
   *    terminated) awaits this very pumpTask. Taking the lock on that path
   *    would queue the pump exit behind a lock its own caller (delete /
   *    discard / shutdown) holds until the capped pump await lapses, so a
   *    pre-stamped session closes lock-free.
   *
   *  DEADLOCK RULE interaction: the only lock holders that await a pumpTask
   *  are unload({terminated:true}) paths, and those always stamp `terminated`
   *  first — the lock-free branch below — so a pump exit that needs the lock
   *  never waits on a context that is itself waiting on that pump. */
  async handlePumpExit(session: Session, pumpHandle: ProviderSessionHandle): Promise<void> {
    // Unloaded or same-id superseded: teardown already persisted the correct
    // state. Still release parked permits and end subscriber queues so an
    // attached client doesn't hang on a dead channel (idempotent when unload
    // already did both).
    if (this.deps.sessions.get(session.meta.id) !== session) {
      this.abandonPumpExit(session)
      return
    }
    // A replacement handle owns the lifecycle (restart / clear stamped it, or
    // clear is mid-flight with the handle untouched): neither terminate nor
    // auto-resume may run against the superseded pump, and subscribers stay
    // attached for the replacement.
    if (session.services.handle !== pumpHandle || session.runtime.turn.clearing) return
    // unload() stamped terminated before destroying the handle: it owns the
    // teardown and may be awaiting this pumpTask — close lock-free.
    if (session.meta.terminated) {
      this.closePumpExit(session)
      return
    }
    await this.deps.opLock.run(session.meta.id, async () => {
      // Re-check under the lock: a restart / clear / unload that landed after
      // the fast path shows up here before any decision runs.
      if (this.deps.sessions.get(session.meta.id) !== session) {
        this.abandonPumpExit(session)
        return
      }
      if (session.services.handle !== pumpHandle || session.runtime.turn.clearing) return
      if (session.meta.terminated) {
        this.closePumpExit(session)
        return
      }
      // Clean exit: try auto-resume first — an idle-timeout exit is not user
      // intent, and the respawn keeps the session alive transparently. A
      // throw (resume-opts build or respawn failure) falls through to the
      // terminate tail, same as a declined resume.
      if (!session.meta.error && this.deps.autoResumeEnabled) {
        try {
          const resumed = await this.autoResume(session)
          if (resumed) return
        } catch (resumeErr) {
          log.error(`[session ${session.meta.id}] auto-resume failed, falling back to termination:`, resumeErr)
        }
        // The resume attempt awaits (buildResumeOpts, respawn): re-check
        // before terminating so a concurrent unload / restart / clear that
        // landed inside it owns the outcome.
        if (this.deps.sessions.get(session.meta.id) !== session) return
        if (session.services.handle !== pumpHandle || session.runtime.turn.clearing || session.meta.terminated) return
      }
      this.closePumpExit(session)
    })
  }

  /** Terminal bookkeeping for a pump exit nobody superseded: settle stranded
   *  task records, stamp the terminal state, release parked brokers, end
   *  subscribers, persist + broadcast. Shared by the unload-owned lock-free
   *  path and the locked terminate decision. */
  private closePumpExit(session: Session): void {
    session.runtime.turn.running = false
    this.deps.host.patchMeta(session, { terminated: true })
    // Dead end for task records: the provider is gone, so no Stop hook and no
    // completion frame will ever settle what is left in the map, and a
    // `running` record would spin in the TasksPanel for the rest of the
    // session's life. Runs before endAllSubscribers so the snapshot reaches
    // live panels, and before persist so the terminating broadcast reads the
    // settled counts.
    this.deps.taskWork.settleOnProcessExit(session)
    // Only stamp a reason when none was set upstream (e.g. 'stuck' by the
    // health monitor's force-unload, or unload's own reason).
    if (!session.meta.terminatedReason) {
      this.deps.host.patchMeta(session, { terminatedReason: session.meta.error ? 'query_error' : 'query_ended' })
    }
    // Reset pending turns so the UI doesn't stay stuck in "working" when the
    // SDK merged queued messages into fewer turns than were sent, or the
    // session ended before emitting a result for every queued turn.
    session.runtime.turn.pendingTurns = 0
    session.runtime.turn.workingSince = undefined
    session.runtime.turn.turnActive = false
    completeAutomationTurn(session, 'interrupted', {
      error: session.meta.error ?? 'Session terminated before the automation turn completed',
    })
    // The provider is gone; queued team deliveries for this session can no
    // longer be flushed on an idle boundary.
    void this.deps.teamHost.discardPendingForSession(session.meta.id, 'target session is terminated').catch((err) => {
      log.warn(`[session ${session.meta.id}] discarding queued team deliveries failed: ${(err as Error).message ?? err}`)
    })
    this.abandonPumpExit(session, true)
  }

  /** Release everything parked on a dying session's channels — parked
   *  permission / elicitation / dialog awaits and live subscriber queues —
   *  and optionally persist + broadcast its state. Idempotent; safe on
   *  sessions unload() already tore down. */
  private abandonPumpExit(session: Session, persist = false): void {
    this.deps.permBroker.denyAll(session)
    this.deps.elicitBroker.cancelAll(session)
    this.deps.dialogBroker.cancelAll(session)
    endAllSubscribers(session)
    if (persist) this.deps.host.persist(session)
  }

  async shutdown(): Promise<void> {
    this.deps.healthMonitor.stop()
    // Stop the cross-host Team snapshot poller and end team subscriptions so
    // no interval survives the host and no subscriber iterator hangs.
    this.deps.teamHost.dispose()
    // Reject every parked client-debug tool call and clear its timer — an
    // armed request timer would otherwise keep the event loop alive up to
    // its full timeout after SIGINT (see ClientDebugBroker.disposeAll).
    this.deps.clientDebugBroker.disposeAll('host shutting down')
    // End all global subscribers so their iterators resolve and
    // don't hang waiting for events that will never arrive.
    for (const sub of this.deps.globalSubscribers.values()) sub.end()
    this.deps.globalSubscribers.clear()
    const ids = Array.from(this.deps.sessions.keys())
    // Collect pump tasks before unload removes sessions from the map.
    const pumpTasks: Promise<void>[] = []
    for (const id of ids) {
      const task = this.deps.sessions.get(id)?.runtime.turn.pumpTask
      if (task) pumpTasks.push(task)
    }
    // Unload without terminating: the user may have exited cleanly and
    // will want to resume on next launch. Only Query-ended sessions stay
    // terminated (that flag was already set by the pump's finally block).
    await Promise.all(ids.map((id) => this.unload(id)))
    // Terminal slots outlive the live map: a dormant session's terminal is a
    // real PTY too, and unload() only tears down live sessions. Sweep the
    // remaining slots with the same dispose + flush (keep-file) contract so
    // no shell outlives the server.
    this.deps.terminalService.disposeAll()
    // Await remaining pump tasks so SDK subprocesses exit cleanly.
    // unload() without terminate doesn't await the pump (GC speed), but
    // on shutdown we want a clean exit — give each pump up to 5 s.
    if (pumpTasks.length > 0) {
      await raceWithFallback(Promise.allSettled(pumpTasks), 5000, undefined)
    }
    await this.deps.store()?.flush()
  }
}
