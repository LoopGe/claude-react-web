// Shared types, helpers and support functions for the session lifecycle phase services.
//
// SessionLifecycleDeps is the explicit dependency contract used by
// SessionSpawnService, SessionResumeService and SessionTeardownService;
// SessionLifecycleSupport holds spawn/capture/worktree helpers shared by the
// phase services. Domain services and stores are explicit deps;
// manager-resident helpers enter through host callbacks. Never imports
// SessionManager or the pump loop.

import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import type { HookRuntimeEvent } from '../shared/hooks.js'
import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import { sameActiveWorktreeInfo } from '../shared/session-info.js'
import type { ActiveWorktreeInfo } from '../shared/session-info.js'
import { policyToInitialSkillsOption, resolveEffectiveSkillPolicy, type EffectiveSkillPolicy, type SessionSkillOverride } from '../shared/skills.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import type { AgentUserMessage } from './agent-message.js'
import type { ClientDebugBroker } from './client-debug-broker.js'
import type { ClientOperationStore } from './client-operation-store.js'
import { config as defaultConfig } from './config.js'
import type { ElicitationBroker } from './elicitation-broker.js'
import type { ControlWrapOpts } from './errors.js'
import { tryCaptureGitHead, tryCaptureRepoRoot } from './git.js'
import { createLogger } from './log.js'
import type { McpConfigStore } from './mcp-config.js'
import type { MemoryLoopHost, SessionMemoryLoop } from './memory-providers/host-memory-loop.js'
import type { PermissionBroker } from './permission-broker.js'
import type { BrokerCanUseTool } from './permission-broker.js'
import type { SessionStore } from './persistence.js'
import type { PromptUuidEntry, PromptUuidStore } from './prompt-uuid-store.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { ProviderCapabilities, ProviderSessionHandle } from './providers/types.js'
import type { RecapManager } from './recap.js'
import type { ResultFrameStore } from './result-frame-store.js'
import type { SessionCatalogService } from './session-catalog.js'
import type { SessionControlService } from './session-control.js'
import type { SessionDeletionRegistry } from './session-deletion-registry.js'
import type { SessionExecController } from './session-exec.js'
import type { SessionHealthMonitor } from './session-health.js'
import type { SessionMcpManager } from './session-manager-mcp.js'
import type { SessionMeta, SessionMetaPatch } from './session-meta.js'
import type { SessionOpLock } from './session-op-lock.js'
import type { SessionSpawnOptions } from './session-spawn-options.js'
import type { StopHookTaskSummary } from './session-task-events.js'
import type { SessionTaskWorkService } from './session-task-work.js'
import type { SessionTeamHostAdapter } from './session-team-host.js'
import type { SessionTerminalService } from './session-terminal.js'
import type { SessionTranscriptCoordinator } from './session-transcript.js'
import type { SessionTurnController } from './session-turn.js'
import type { GlobalSessionEvent, GlobalSubscriber, PermissionRequestSnapshot, Session, SessionInfo, SessionPhase } from './session-types.js'
import type { SessionUsageCompactionCoordinator } from './session-usage-compaction.js'
import type { SnapshotService } from './snapshot/snapshot-service.js'
import type { SnapshotStore } from './snapshot/snapshot-store.js'
import { toolTargetPaths } from './snapshot/tool-targets.js'
import type { SteeredStore } from './steered-store.js'
import type { TranscriptImporterRegistry } from './transcript-importers/registry.js'
import type { TurnAnchorStore } from './turn-anchor-store.js'
import type { DialogBroker } from './user-dialog-broker.js'

/** First assistant frame's model id from a disk seed, when present. */
export function firstAssistantModel(seed: SDKMessage[] | undefined): string | undefined {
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
export function applySkillPolicyToOptions<T extends Options>(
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
export function describeUserMessage(msg: AgentUserMessage): string {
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
    /** Read-only cross-host probe: another host/process holds this session's
     *  native writer lease. Checked BEFORE any resume side effect (repair,
     *  seed read, transcript reconcile) so a second host never writes the
     *  shared sidecar from a mid-turn snapshot of a live log. */
    isSessionHeldElsewhere: (id: string) => boolean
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

export const MAX_AUTO_RESUME = 20

export type LifecycleUnload = (
  id: string,
  opts?: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean },
) => Promise<void>

export class SessionLifecycleSupport {
  constructor(private readonly deps: SessionLifecycleDeps) {}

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
  withSnapshotCapture(session: Session, broker: BrokerCanUseTool): BrokerCanUseTool {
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
  applyActiveWorktree(id: string, next: ActiveWorktreeInfo | null): void {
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
}
