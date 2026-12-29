// SessionResumeService — resume/adopt/in-place respawn lifecycle for SessionLifecycleCoordinator.
// Explicit deps + host callbacks only; never imports SessionManager or the pump loop.

import { existsSync } from 'node:fs'
import { HttpError, sessionWriterHeldError } from './errors.js'
import { isInsideWorkTree } from './git.js'
import { createLogger } from './log.js'
import { canAdoptToNative } from './providers/native-availability.js'
import { hasNativeSessionLog, loadNativeSessionLog } from './providers/native/session-log/log.js'
import type { AgentProvider, CreateSessionOptions } from './providers/types.js'
import { rewriteSeedPromptUuids } from './prompt-uuid-store.js'
import { isTransientTerminatedReason } from './session-info-projection.js'
import { applyStoredSessionInteractions, bindSessionHandle } from './session-services.js'
import { backfillSubagentCompletions, mergeResultFrames, projectSeedImageRefs } from './session-transcript-seed.js'
import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { WorktreeInfo } from '../shared/session-info.js'
import { FILE_REFERENCE_GUIDANCE } from './file-reference-guidance.js'
import { applyToolProfile } from '../shared/tool-profile.js'
import { publishTranscriptLog } from './transcript-importers/publish.js'
import { ensureWorktreeForResume, removeWorktreeForSession } from './session-worktree.js'
import { cwdMissing, workingDirMissingMsg } from './working-dir.js'
import { effectiveProfileFor } from './config.js'
import type { SessionMeta } from './session-meta.js'
import type { ResumableSession, Session, SessionInfo } from './session-types.js'
import type { LifecycleUnload, SessionLifecycleDeps } from './session-lifecycle-shared.js'
import {
  applySkillPolicyToOptions,
  firstAssistantModel,
  resolveConfiguredModel,
  SessionLifecycleSupport,
} from './session-lifecycle-shared.js'

const log = createLogger('session')

export class SessionResumeService {
  private readonly resumeInFlight = new Map<string, { p: Promise<SessionInfo>; allowAdopt: boolean }>()

  constructor(
    protected readonly deps: SessionLifecycleDeps,
    protected readonly support: SessionLifecycleSupport,
    private readonly unloadFn: LifecycleUnload,
  ) {}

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
        cliDebug: this.support.resolveCliDebug(session),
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
        onActiveWorktree: (worktree) => this.support.applyActiveWorktree(session.meta.id, worktree),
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
    // Cross-host write-ownership gate BEFORE any side effect (tombstone
    // re-adoption, meta touch, prepareResume repair, seed read, transcript
    // reconcile). Another host holding this session's native writer lease
    // owns the shared native log + transcript sidecar; resuming here used to
    // fall through prepareResume's lock failure to a reconcile that wrote a
    // mid-turn synthetic repair row into the sidecar at the live host's next
    // seq (duplicate-seq → permanent transcript-degraded). Refuse with the
    // same writer-held contract spawn throws, so the client shows the
    // "in use by another instance" toast.
    if (this.deps.host.isSessionHeldElsewhere(id)) {
      log.warn(`[session ${id}] resume refused: session log is held by another running instance`)
      throw sessionWriterHeldError(id)
    }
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
        await this.unloadFn(id)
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
}
