// SessionForkDiscardService — fork and discard orchestration over transcripts, sidecars and the provider log.
//
// Owns fork()/discard() under the source op lock: fork-readiness gates, cut
// seeds, sidecar inheritance/truncation, provider fork spawn, worktree and
// transcript cleanup on discard, and fastMode/skill override replay. All host
// operations enter through explicit deps callbacks; the service never imports
// SessionManager or the pump loop.

import { randomUUID } from 'node:crypto'
import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import type { WorktreeInfo } from '../shared/session-info.js'
import type { SessionSkillOverride } from '../shared/skills.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import { ClientOperationStore } from './client-operation-store.js'
import { HttpError } from './errors.js'
import { ForkSeedStore } from './fork-seed-store.js'
import { jsonlPageCache } from './jsonl-cache.js'
import { createLogger } from './log.js'
import { PromptUuidStore } from './prompt-uuid-store.js'
import type { PromptUuidEntry } from './prompt-uuid-store.js'
import type { ProviderRegistry } from './providers/registry.js'
import { ResultFrameStore } from './result-frame-store.js'
import type { SessionCutService } from './session-cut.js'
import type { SessionMeta } from './session-meta.js'
import { SessionSpawnOptions } from './session-spawn-options.js'
import { SessionTaskWorkService } from './session-task-work.js'
import { SessionTranscriptCoordinator } from './session-transcript.js'
import type { Session, SessionInfo } from './session-types.js'
import { SnapshotStore } from './snapshot/snapshot-store.js'
import { SteeredStore } from './steered-store.js'
import { copySubagentTranscripts } from './subagent-watcher.js'
import { TurnAnchorStore } from './turn-anchor-store.js'

const log = createLogger('session')

export type ForkOpts = {
  resumeSessionAt?: string
  historySeed?: SDKMessage[]
  inheritIdentity?: boolean
  replacesSource?: boolean
  forkFromLastSafe?: boolean
}

export interface ForkSpawnInput {
  id: string
  opts: Options & { provider?: string }
  historySeed?: SDKMessage[]
  skillOverride?: SessionSkillOverride
  prefs: {
    showPinnedUserMessage?: boolean
    autoRecap?: boolean
    transcriptDetail?: TranscriptDetailMode
    appToolsGit?: boolean
    firstPartyTools?: Record<string, boolean | null>
    pinned?: boolean
  }
  joinGroupOf?: string
  promptUuids?: PromptUuidEntry[]
  replacesSource?: boolean
  toolProfile?: SessionToolProfile
}

export interface SessionForkDiscardDeps {
  cut: SessionCutService
  transcript: SessionTranscriptCoordinator
  spawnOptions: SessionSpawnOptions
  taskWork: SessionTaskWorkService
  snapshotStore: SnapshotStore
  turnAnchorStore: TurnAnchorStore
  resultFrameStore: ResultFrameStore
  promptUuidStore: PromptUuidStore
  clientOperationStore: ClientOperationStore
  steeredStore: SteeredStore
  forkSeedStore: ForkSeedStore
  providers: ProviderRegistry
  host: {
    runOpLock: <T>(key: string, fn: () => Promise<T> | T) => Promise<T>
    getLiveSession: (id: string) => Session | undefined
    getStoredMeta: (id: string) => SessionMeta | undefined
    getDefaultProvider: () => string
    assertTranscriptMutable: (id: string) => void
    assertRebuildAdmissionDurable: (id: string) => Promise<void>
    adoptToNativeIfPossible: (meta: SessionMeta) => Promise<SessionMeta>
    hasSdkTranscript: (meta: { id: string; cwd?: string; provider?: string }) => Promise<boolean>
    markTranscriptMissing: (meta: SessionMeta, caller: 'fork') => void
    effectiveStartAsAgent: (
      meta: { agent?: string } | undefined,
      what: string,
      id: string,
    ) => string | undefined
    spawnFork: (input: ForkSpawnInput) => SessionInfo
    applyDynamicSkillOverrides: (session: Session) => Promise<void>
    setFastMode: (id: string, enabled: boolean) => Promise<unknown>
    unload: (
      id: string,
      opts?: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean },
    ) => Promise<void>
    deleteProviderTranscript: (
      providerName: string,
      id: string,
      opts: { single: boolean },
    ) => Promise<unknown>
    removeDiscardedWorktree: (
      id: string,
      worktree: WorktreeInfo,
      cwd?: string,
    ) => Promise<void>
  }
}

export class SessionForkDiscardService {
  constructor(private readonly deps: SessionForkDiscardDeps) {}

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
    // Locked on the SOURCE id (see opLock): the source's meta / sidecars are
    // what fork reads across its awaits.
    return this.deps.host.runOpLock(id, () => this.doFork(id, opts))
  }

  private async doFork(id: string, opts?: ForkOpts): Promise<SessionInfo> {
    const live = this.deps.host.getLiveSession(id)
    let meta: SessionMeta | undefined = live ? live.meta : this.deps.host.getStoredMeta(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    this.deps.host.assertTranscriptMutable(id)
    // Durable-aware (Task 5): a DORMANT source's holder is gone, so the sync
    // flag gate would miss its durable pending payload — fork pre-seeds from
    // the provider log and could lose the only pending copy (spec §11).
    await this.deps.host.assertRebuildAdmissionDurable(id)
    if (!meta.lastTurnAt) {
      throw new HttpError(
        400,
        `session ${id} has no completed turns yet — send at least one message and wait for the reply before forking`,
      )
    }
    // resumeSessionAt (branch-from-a-point) only takes effect with
    // forkSession (empirically verified: --resume-session-at without
    // --fork-session is a no-op, because truncating the persisted history
    // is destructive on a same-id resume but safe on a fork copy). fork()
    // always sets forkSession, so passing resumeSessionAt here is honored.
    // forkFromLastSafe (the crash-recovery "Fork from last completed turn"
    // button) resolves the newest successful turn below, dropping a
    // poisonous trailing turn.
    // `forkFromLastSafe` (the crash-recovery "Fork from last completed turn"
    // button): resolve the newest successfully-completed turn as the fork
    // point, dropping any poisonous trailing turn. ensureAnchorsLoaded
    // returns chronological anchors; the last entry is the newest. No anchor
    // means no completed turn, which the lastTurnAt guard above already
    // covers — keep the explicit error so the UI can explain why.
    let resumeSessionAt = opts?.resumeSessionAt
    if (!resumeSessionAt && opts?.forkFromLastSafe) {
      const anchors = await this.deps.cut.ensureAnchorsLoaded(id)
      const last = anchors[anchors.length - 1]
      if (!last) {
        throw new HttpError(400, `session ${id} has no completed turn to fork from`)
      }
      resumeSessionAt = last.assistantUuid
    }
    // Phase 3b: AFTER the fork refusal gates (mutable/rebuild/
    // completed-turn), a dormant claude source adopts to native before the
    // probe + seed read; a live source forks on its own provider. When !live,
    // meta IS the store's SessionMeta (opLock holds the id — the re-read is
    // the same value, typed as the persistence shape the helper takes).
    if (!live) {
      const stored = this.deps.host.getStoredMeta(id)
      if (stored) meta = await this.deps.host.adoptToNativeIfPossible(stored)
    }
    // The lastTurnAt guard above only proves we once saw a `result` in
    // memory; it doesn't prove the SDK's transcript file is still on
    // disk. Without this probe a missing jsonl spawns a doomed Query
    // whose CLI subprocess errors with "No conversation found with
    // session ID: <uuid>" — confusing for the user (the fork panel
    // opens, then crashes a beat later). Mark the source terminated so
    // the sidebar dims it and the user can clear it out.
    if (!(await this.deps.host.hasSdkTranscript(meta))) {
      // Mark the persisted meta so reloads / sidebar refreshes show the
      // session as terminated. We don't unload a live source here: the
      // user might still want to scroll its in-memory history one more
      // time, and the next resume attempt will re-trip this same guard.
      const persisted: SessionMeta = this.deps.host.getStoredMeta(id) ?? {
        id: meta.id,
        provider: meta.provider ?? this.deps.host.getDefaultProvider(),
        createdAt: meta.createdAt,
        lastActivityAt: meta.lastActivityAt,
        cwd: meta.cwd,
        model: meta.model,
        permissionMode: meta.permissionMode,
        title: meta.title,
        betas: meta.betas,
        // SessionMeta tracks messageCount; the live Session tracks
        // history. Use whichever applies. (`meta` is one or the other.)
        messageCount: live ? live.runtime.transcript.history.length + live.runtime.transcript.subagentHistory.length : (meta as SessionMeta).messageCount,
        terminated: true,
        terminatedReason: 'transcript_missing',
        lastTurnAt: meta.lastTurnAt,
        gitStartSha: meta.gitStartSha,
      }
      this.deps.host.markTranscriptMissing(persisted, 'fork')
      throw new HttpError(
        410,
        `session ${id}'s SDK transcript file is missing on disk — it cannot be forked. The session has been marked terminated; delete it from the sidebar.`,
      )
    }
    // `inheritIdentity`: for discard (which is an in-place truncation, not a
    // sibling branch) keep the source's title verbatim instead of appending
    // " (fork)" — the user expects the conversation to continue under the
    // same name, not a renamed fork.
    const title = opts?.inheritIdentity ? meta.title : (meta.title ? `${meta.title} (fork)` : undefined)
    const sourceProvider = meta.provider ?? this.deps.host.getDefaultProvider()
    const forkOpts = this.deps.spawnOptions.base({
      provider: sourceProvider,
      // An isolated source forks back to the user's main repo: two sessions
      // sharing one worktree is a clobber hazard, and forking INTO a second
      // worktree is out of scope for v1. The user can re-check isolation on
      // the fork's own create path.
      cwd: meta.worktree?.mainRepoPath ?? meta.cwd,
      model: meta.model,
      permissionMode: meta.permissionMode,
      title,
      // Carry effort + thinking forward so the fork matches the source.
      // Thinking is a spawn-time Options key, so unlike fastMode (re-applied
      // post-spawn below) it rides the opts directly.
      effortLevel: meta.effortLevel,
      thinking: meta.thinking,
      // Same for the task budget (Options.taskBudget — pure spawn-time key,
      // no post-spawn re-apply exists).
      taskBudget: meta.taskBudget,
      autoCompactWindow: meta.autoCompactWindow,
      // Same as resume: preserve `context-1m-...` etc. so the fork has the
      // same effective window as the source. See resume() for the cast rationale.
      betas: meta.betas,
      hooks: meta.hooks,
      // Same spawn-time reach as the source: a resumed / recreated / forked
      // session keeps the user's additional working directories.
      additionalDirectories: meta.additionalDirectories,
      enabledPlugins: meta.enabledPlugins,
      preset: meta.preset,
      presetRevision: meta.presetRevision,
      cliDebug: meta.cliDebug,
    }) as Options & { provider?: string; enabledPlugins?: string[]; pluginSettings?: unknown; cliDebug?: boolean }
    forkOpts.resume = id
    forkOpts.forkSession = true
    // Carry the start-as agent forward only while its def still exists and
    // is enabled; otherwise the fork drops it (logged) to a normal session.
    forkOpts.agent = this.deps.host.effectiveStartAsAgent(meta, 'fork', id)
    // When branching from a specific point (the turn-tail "Fork from here"
    // button / crash-recovery forkFromLastSafe / explicit resumeSessionAt),
    // truncate the fork's model history to this uuid. Only honored because
    // forkSession is set (see method-header note). The CLIENT-visible
    // transcript is cut separately below — the provider seed alone leaves the
    // manager's pre-seed showing the source's full conversation.
    forkOpts.resumeSessionAt = resumeSessionAt
    // Carry per-session plugin settings onto the new id (fork has no
    // existingMeta — snapshotMeta captures it from here).
    forkOpts.pluginSettings = meta.pluginSettings
    // Re-apply the source session's OWN MCP selection (same as resume).
    await this.deps.spawnOptions.applySessionMcpServers(forkOpts, meta.mcpServerNames, id)
    // Inherit the parent's session-level skill override when the source is
    // currently live (override is RAM-only — dormant sources have nothing to
    // copy and the fork falls back to the global policy, same as resume).
    // Pass it through spawn() so the new Query starts with the correct
    // initial skills (Options.skills) and so applyDynamicSkillOverrides
    // below can re-pin the same map at the flag layer if the parent had
    // moved away from `inherit`.
    const parentOverride = live?.runtime.ramOverrides.skillOverride
    // Seq-space ordering guarantee (Task 3, review round 1): pre-seed the
    // fork's store from the source's composition BEFORE spawn starts the
    // fork's pump — same contract as resume()'s pre-spawn reconcile.
    // forkSession makes the CLI copy the source transcript into the fork's
    // own JSONL only when its subprocess starts, so a post-spawn reconcile
    // could never see the pre-fork rows before the first live ingest.
    // discard() passes its finalized historySeed (the kept prefix, already
    // carrying the source's result frames and rewritten prompt uuids —
    // composeCutSeed cuts the source's reconciled transcript, which
    // composeTranscriptEntries built that way). A fork FROM AN ANCHOR
    // (resumeSessionAt, including forkFromLastSafe) composes the same cut
    // prefix here: the provider's fork seed retains only events up to the
    // anchor, so an uncut pre-seed would make every fork's UI show the full
    // source conversation while only the model context differed. A plain
    // fork (no anchor) keeps composing the source's full renderable
    // transcript, which is what the provider copy contains.
    const forkId = randomUUID()
    let forkHistorySeed = opts?.historySeed
    if (!forkHistorySeed && resumeSessionAt) {
      try {
        forkHistorySeed = await this.deps.cut.composeCutSeed(id, resumeSessionAt, { live: live !== undefined })
      } catch (err) {
        // The provider's fork seed is the authority on cut validity (an
        // unknown uuid throws fork-boundary there). A manager transcript
        // that cannot place the anchor — a stale sidecar, a non-renderable
        // frame — falls back to the full pre-seed instead of failing a fork
        // the provider may still accept. The pre-seed is already a
        // best-effort accelerator (preseedForkTranscript degrades on error).
        log.warn(`[session ${id}] fork: cannot cut transcript at ${resumeSessionAt}: ${(err as Error).message}`)
      }
    }
    // The task-result sidecar follows the fork like every other sidecar.
    // Full copy (no cut-point filter — a task record is not tied to a
    // specific message, so there is nothing to truncate at). Lives HERE —
    // pre-spawn — rather than in discard()'s post-fork sidecar block: spawn
    // fires hydrateTasks on the new id immediately, so a copy that lands
    // after spawn races (and loses to) the hydrate load and the fork's
    // tasks map stays blank. Pre-spawn the file is already there when the
    // hydrate reads it, and a plain fork() (which never reaches discard's
    // block) inherits too.
    await this.deps.taskWork.copyForFork(id, forkId)
    const forkSeed = await this.deps.transcript.preseedForkTranscript(forkId, id, { seed: forkHistorySeed })
    const bridgedPromptUuids = forkSeed.promptUuids
    // Mark spawn started BEFORE the CLI copies the source transcript into the
    // fork's log (spec §11): from here, a missing target log can no longer be
    // proven "never created", so recovery fails closed (source-lost) rather
    // than falling back to the possibly-stale pre-seed snapshot.
    await this.deps.forkSeedStore.markSpawnStarted(forkId)
    const forkInfo = this.deps.host.spawnFork({
      id: forkId,
      opts: forkOpts,
      historySeed: forkSeed.historySeed,
      ...(parentOverride !== undefined ? { skillOverride: parentOverride } : {}),
      // Carry the source's pure-UI pref overrides + first-party tool pins onto
      // the fork so a pinned header / auto-recap override survives forking.
      // No-op when the source inherits global (all undefined) — the fork then
      // inherits global too.
      prefs: { showPinnedUserMessage: meta.showPinnedUserMessage, autoRecap: meta.autoRecap, transcriptDetail: meta.transcriptDetail, appToolsGit: meta.appToolsGit, firstPartyTools: meta.firstPartyTools },
      // joinGroupOf: the source id — Y joins X's group (append semantics;
      // X stays, since fork doesn't remove the source). The crash-recovery
      // "Fork from last completed turn" button sets `replacesSource` so the
      // client instead REPLACES X with Y (X is dead) — Y takes X's group
      // slot, never overflowing the cap.
      joinGroupOf: id,
      // promptUuids: seed the live fork's in-memory list with the bridged
      // inherited mappings (round 3). onPromptEcho persists the WHOLE
      // in-memory list with writeAtomic REPLACE semantics, so without this
      // seed the fork's first post-fork echo would overwrite the sidecar
      // file and wipe the bridged mappings off disk — reintroducing the
      // restart duplication on the normal fork→send→restart flow.
      promptUuids: bridgedPromptUuids,
      ...(opts?.replacesSource !== undefined ? { replacesSource: opts.replacesSource } : {}),
      // Carry the parent's tool-surface profile so a fork doesn't silently
      // drop a configured built-in tool set (RAM-only, like skillOverride).
      ...(live?.runtime.ramOverrides.toolProfile !== undefined
        ? { toolProfile: live.runtime.ramOverrides.toolProfile }
        : {}),
    })
    if (parentOverride && parentOverride.kind !== 'inherit') {
      // Best-effort — the dynamic flag-layer pin matters mostly when the
      // override switches between sets the SDK loads at boot vs. at flag
      // time. Failures are logged but never block the fork (the user still
      // has a working forked session; we'd rather complete the fork and
      // tell them the override didn't replay than fail the whole call).
      const forked = this.deps.host.getLiveSession(forkInfo.id)
      if (forked) {
        void this.deps.host.applyDynamicSkillOverrides(forked).catch((err) => {
          log.warn(`[session ${forkInfo.id}] fork: re-applying parent skillOverride failed:`, err)
        })
      }
    }
    // fastMode is runtime state re-applied via applyFlagSettings, not an
    // Options field spawn() reads (it only carries forward from an existing
    // persisted meta, which the fork's brand-new UUID lacks). Re-apply it on
    // the live fork so a fast-mode session stays fast after forking — same
    // workaround clear() uses. The crash-recovery "Fork from last completed
    // turn" button forks a fast-mode session, so without this the fork would
    // silently drop fast mode. Best-effort: a failure is logged and the fork
    // still completes.
    const sourceFastMode = live?.meta.fastMode ?? meta.fastMode
    if (sourceFastMode) {
      const provider = this.deps.providers.get(sourceProvider)
      if (provider?.capabilities?.supportsFastMode) {
        try {
          await this.deps.host.setFastMode(forkInfo.id, true)
        } catch (err) {
          log.warn(`[session ${forkInfo.id}] fork: re-applying fastMode failed:`, err)
        }
      }
    }
    return forkInfo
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
    return this.deps.host.runOpLock(id, () => this.doDiscard(id, fromAssistantUuid, opts))
  }

  private async doDiscard(
    id: string,
    fromAssistantUuid: string,
    opts?: { deleteOriginal?: boolean },
  ): Promise<SessionInfo> {
    this.deps.host.assertTranscriptMutable(id)
    // Durable-aware (Task 5): refuse discard of a dormant source carrying a
    // durable pending payload (the holder is gone; the sync gate would miss it).
    await this.deps.host.assertRebuildAdmissionDurable(id)
    // 1. Validate the anchor: it must be a recorded turn anchor (a success
    //    turn's last assistant frame). A uuid not in the sidecar is either
    //    a non-anchor message or a turn whose anchor was never persisted —
    //    either way, cutting there would orphan tool pairs, so refuse.
    //    ensureAnchorsLoaded backfills from disk for sessions whose turns
    //    predate the sidecar, so historical sessions are usable too.
    const anchors = await this.deps.cut.ensureAnchorsLoaded(id)
    const anchorIdx = anchors.findIndex((e) => e.assistantUuid === fromAssistantUuid)
    if (anchorIdx < 0) {
      throw new HttpError(
        400,
        `Cannot discard from this message — it isn't the last reply of a ` +
        `successfully-completed turn. Pick an assistant reply to cut after.`,
      )
    }

    // 2. Fork from the anchor. fork() probes the transcript on disk and
    //    throws 410 (marking X terminated) if it's gone, same as resume.
    //    resumeSessionAt is inclusive (SDK: "up to and including"), so the
    //    anchor's whole turn is preserved and only LATER turns are dropped.
    //    Seed Y's in-memory history ring with X's transcript up to (and
    //    including) the anchor, so the panel shows the kept history
    //    immediately instead of an empty "start a conversation" state.
    //    fork()'s SDK subprocess writes Y's disk transcript async after
    //    spawn, so we can't read Y's disk at spawn time — seed from X's
    //    renderable transcript truncated at the anchor (composeCutSeed).
    //    Older history beyond the seed is paged in by the client's
    //    loadOlder() scroll-up.
    const liveX = this.deps.host.getLiveSession(id)
    const metaX = liveX ? liveX.meta : this.deps.host.getStoredMeta(id)
    const historySeed = await this.deps.cut.composeCutSeed(id, fromAssistantUuid, { live: liveX !== undefined })
    log.info(`[session ${id}] discard historySeed: ${historySeed.length} msgs`)
    const forkInfo = await this.fork(id, { resumeSessionAt: fromAssistantUuid, historySeed, inheritIdentity: true })

    // 3. Copy X's turn-anchor sidecar to Y, truncated to the cut point
    //    (anchor inclusive). Without this, Y only has anchors for turns it
    //    produces itself — a second discard on Y couldn't cut any earlier
    //    than Y's first new turn, breaking the "repeatedly walk back"
    //    contract. Entries are in completion order, so slice(0, anchorIdx+1)
    //    keeps the anchor and everything before it.
    const inherited = anchors.slice(0, anchorIdx + 1)
    await this.deps.turnAnchorStore.save(forkInfo.id, inherited)

    // Copy X's result-frame sidecar to Y, truncated to the cut point. Only
    // result frames whose assistantUuid is in the inherited anchors (i.e.
    // the turn is at or before the cut point) are kept — later turns'
    // result summaries are discarded along with the turns themselves.
    const resultFrames = (await this.deps.resultFrameStore.load(id)) ?? []
    if (resultFrames.length > 0) {
      const anchorUuids = new Set(inherited.map((a) => a.assistantUuid))
      const inheritedResults = resultFrames.filter((e) => anchorUuids.has(e.assistantUuid))
      if (inheritedResults.length > 0) {
        await this.deps.resultFrameStore.merge(forkInfo.id, inheritedResults)
      }
    }

    // Copy X's subagent sidecar transcripts to Y (whole dir — agent ids are
    // globally unique, so there is nothing to truncate). Without this, Y's
    // own next resume finds no transcripts for the acks Y inherited from X's
    // history and degrades every backfilled completion to 'stopped' — the
    // turn-anchor / result-frame / snapshot sidecars all follow the fork;
    // this one was the missing sibling. Best-effort (see the helper).
    if (metaX?.cwd) {
      await copySubagentTranscripts(metaX.cwd, id, forkInfo.id)
    }

    // Copy X's snapshot sidecar to Y, truncated to the cut point. Mirrors
    // the turn-anchor + result-frame copy logic above:
    //   - keepPatchMessageIds: the inherited anchor assistant uuids (only
    //     patches for turns at/before the cut survive, so a rewind-to-
    //     anchor on Y doesn't reference patches for dropped turns).
    //   - keepMessageIds: the user-message uuids at/before the cut, taken
    //     from the seed (which carries the rewritten server uuids — the
    //     client's uuid-anchored snapshots key on those).
    {
      const keepPatchIds = new Set(inherited.map((a) => a.assistantUuid))
      const keepMessageIds = new Set<string>()
      for (const m of historySeed) {
        if ((m as { type?: string }).type === 'user') {
          const u = (m as { uuid?: string }).uuid
          if (typeof u === 'string') keepMessageIds.add(u)
        }
      }
      await this.deps.snapshotStore.copyForFork(id, forkInfo.id, keepMessageIds, keepPatchIds)
    }

    // 4. Unload X. removeFromStore drops it from the sidebar (clear-style
    //    X→Y swap). deleteOriginal additionally unlinks X's transcript: we
    //    pass `terminated: true` so unload AWAITS the pump (the CLI
    //    subprocess exits, releasing the file handle) before we unlink —
    //    otherwise Windows EPERM/EBUSY on a still-locked jsonl.
    if (opts?.deleteOriginal) {
      await this.deps.host.unload(id, { terminated: true, reason: 'discarded', removeFromStore: true, awaitDestroy: true })
      const providerName = metaX?.provider ?? this.deps.host.getDefaultProvider()
      const deletesViaProvider = Boolean(this.deps.providers.get(providerName).deleteTranscript)
      await this.deps.host.deleteProviderTranscript(providerName, id, { single: true })
      if (!deletesViaProvider) jsonlPageCache.invalidate(id)
      // The transcript is gone — its seq sidecar must go too (a stale
      // sidecar surviving the jsonl would rehydrate seqs for messages
      // that no longer exist).
      await this.deps.transcript.removeTranscriptState(id)
      // Await the sidecar removals (not fire-and-forget): callers — the REST
      // route and tests — read them immediately after discard returns, so a
      // pending remove races the read (observed as a flaky "sidecar gone"
      // assertion under full-suite load).
      await this.deps.turnAnchorStore.remove(id)
      await this.deps.resultFrameStore.remove(id)
      await this.deps.taskWork.remove(id)
      await this.deps.snapshotStore.remove(id)
      await this.deps.promptUuidStore.remove(id)
      await this.deps.clientOperationStore.remove(id)
      await this.deps.steeredStore.remove(id)
      await this.deps.transcript.removeResetJournal(id)
      await this.deps.forkSeedStore.remove(id)
    } else {
      await this.deps.host.unload(id, { removeFromStore: true })
    }

    // Worktree teardown for the discarded session. Y (the fork) landed in the
    // main repo per the fork ruling, so X's worktree is ownerless — and
    // unload() never runs delete()'s cleanup, so without this the worktree
    // dir + git registration leak forever. Best-effort: the helper never
    // throws (branch kept, dir removed).
    if (metaX?.worktree) {
      await this.deps.host.removeDiscardedWorktree(id, metaX.worktree, metaX.cwd)
    }

    log.info(
      `[session ${id}] discarded ${anchors.length - anchorIdx - 1} turn(s) after anchor ` +
      `${fromAssistantUuid.slice(0, 8)} → forked to ${forkInfo.id}` +
      (opts?.deleteOriginal ? ' (original transcript deleted)' : ' (original kept on disk)'),
    )
    return forkInfo
  }
}
