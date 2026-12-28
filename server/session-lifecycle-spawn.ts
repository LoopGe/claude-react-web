// SessionSpawnService — create/spawn/clear lifecycle for SessionLifecycleCoordinator.
// Explicit deps + host callbacks only; never imports SessionManager or the pump loop.

import { randomUUID } from 'node:crypto'
import { ONE_M_CONTEXT_BETA } from '../shared/context-steps.js'
import { migrateLegacyGitToolsKey } from '../shared/first-party.js'
import { isValidEffortId, resolveModelCapabilities } from '../shared/model-capability.js'
import { DEFAULT_NEW_SESSION_PERMISSION_MODE } from '../shared/permission-modes.js'
import { applyToolProfile, extractToolProfile } from '../shared/tool-profile.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import type { PromptUuidEntry } from './prompt-uuid-store.js'
import { APP_TOOLS_SERVER_NAME } from './sdk-tools/app-tools.js'
import { bindSessionHandle, createPendingSessionServices, wireSpawnSessionInteractions } from './session-services.js'
import { sessionMetaForSpawn, sessionMetaFromOptions } from './session-meta.js'
import { provisionWorktree } from './session-worktree.js'
import { config as defaultConfig, effectiveProfileFor } from './config.js'
import { findProfile, profileDefaultModel } from './profiles.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { metrics } from './metrics.js'
import { FILE_REFERENCE_GUIDANCE, withFileReferenceGuidance } from './file-reference-guidance.js'
import { getParentToolUseId, stampReceivedAt } from './history-utils.js'
import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import type { SessionSkillOverride } from '../shared/skills.js'
import type { ProviderCompactSeed } from './providers/types.js'
import { createSessionRuntime } from './session-types.js'
import type { Session, SessionInfo } from './session-types.js'
import type { WorktreeInfo } from '../shared/session-info.js'
import type { LifecycleUnload, SessionLifecycleDeps } from './session-lifecycle-shared.js'
import {
  applySkillPolicyToOptions,
  SessionLifecycleSupport,
} from './session-lifecycle-shared.js'

const log = createLogger('session')

export class SessionSpawnService {
  constructor(
    protected readonly deps: SessionLifecycleDeps,
    protected readonly support: SessionLifecycleSupport,
    private readonly unloadFn: LifecycleUnload,
  ) {}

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
      wrapCanUseTool: (s, canUseTool) => this.support.withSnapshotCapture(s, canUseTool),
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
      cliDebug: this.support.resolveCliDebug(session),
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
      onActiveWorktree: (worktree) => this.support.applyActiveWorktree(id, worktree),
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
      this.support.captureGitHead(session)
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
        await this.unloadFn(id, { removeFromStore: true })
      }

      log.info(`[session ${id}] clear: detached (fresh session=${newYId})`)
      if (opts?.deleteTranscript) return this.deps.host.info(this.deps.host.requireRunnable(newYId))
      return newY
    } finally {
      s.runtime.turn.clearing = false
    }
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
    this.support.captureGitHead(session)
    return this.deps.host.info(session)
  }

  async discardUnpublishedSession(id: string): Promise<void> {
    // Keep suppression active through teardown so neither update nor removed
    // can expose a session that was never successfully published. If destroy
    // rejects, Y may still be live in `sessions`; the gate must then stay in
    // place rather than exposing that ghost through lists or later persistence.
    await this.unloadFn(id, { removeFromStore: true, awaitDestroy: true })
    this.deps.deferredPublications.delete(id)
  }
}
