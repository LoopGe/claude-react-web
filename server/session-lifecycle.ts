// SessionLifecycleCoordinator — session create/resume/respawn/clear/unload/pump-exit/shutdown facade.
//
// Owns no lifecycle logic itself anymore: SessionSpawnService, SessionResumeService
// and SessionTeardownService hold the three phase state machines over the Session
// pool, and SessionLifecycleSupport holds shared spawn/capture helpers. This
// coordinator keeps the stable public facade, wiring and the single place that
// constructs the phase services. Domain services and stores are explicit deps;
// manager-resident helpers enter through host callbacks. No phase service or this
// module imports SessionManager or the pump loop.

import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { SessionSkillOverride } from '../shared/skills.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import type { PromptUuidEntry } from './prompt-uuid-store.js'
import type { ProviderCompactSeed, ProviderSessionHandle } from './providers/types.js'
import type { SessionMeta } from './session-meta.js'
import type { Session, SessionInfo } from './session-types.js'
import type { SessionLifecycleDeps } from './session-lifecycle-shared.js'
import { SessionLifecycleSupport } from './session-lifecycle-shared.js'
import { SessionResumeService } from './session-lifecycle-resume.js'
import { SessionSpawnService } from './session-lifecycle-spawn.js'
import { SessionTeardownService } from './session-lifecycle-teardown.js'

export type { SessionLifecycleDeps } from './session-lifecycle-shared.js'
export { effectiveSkillPolicyFor, resolveConfiguredModel } from './session-lifecycle-shared.js'

export class SessionLifecycleCoordinator {
  private readonly support: SessionLifecycleSupport
  private readonly resumer: SessionResumeService
  private readonly spawner: SessionSpawnService
  private readonly teardown: SessionTeardownService

  constructor(deps: SessionLifecycleDeps) {
    this.support = new SessionLifecycleSupport(deps)
    this.teardown = new SessionTeardownService(deps)
    const unload = (id: string, opts?: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean }) =>
      this.teardown.unload(id, opts)
    this.resumer = new SessionResumeService(deps, this.support, unload)
    this.spawner = new SessionSpawnService(deps, this.support, unload)
  }

  /** Reset the consecutive auto-resume counter for a freshly-started turn. */
  resetAutoResume(session: Session): void {
    this.teardown.resetAutoResume(session)
  }

  /** Re-spawn a session's Query in-place on the SAME id (resume). */
  respawnInPlace(session: Session, resumeOpts: Options, destroyReason: string): Promise<void> {
    return this.resumer.respawnInPlace(session, resumeOpts, destroyReason)
  }

  /** Resume a previously-persisted session (coalesced per id). */
  resume(id: string, opts?: { permissionMode?: SdkAgentPermissionMode; allowAdopt?: boolean }): Promise<SessionInfo> {
    return this.resumer.resume(id, opts)
  }

  /** Respawn a FRESH conversation on an existing session id. */
  respawnFresh(id: string, meta: SessionMeta): Promise<SessionInfo> {
    return this.resumer.respawnFresh(id, meta)
  }

  /** Adopt a session that exists on disk but isn't in our store. */
  adoptDiskSession(id: string): Promise<SessionMeta | undefined> {
    return this.resumer.adoptDiskSession(id)
  }

  /** Lazy adopt-on-resume entry point. */
  adoptToNativeIfPossible(meta: SessionMeta): Promise<SessionMeta> {
    return this.resumer.adoptToNativeIfPossible(meta)
  }

  /** Create a brand-new session and start pumping. */
  create(
    opts: Options & { provider?: string },
    customEnv?: Record<string, string>,
    joinGroupOf?: string,
    evictingSource?: boolean,
  ): Promise<SessionInfo> {
    return this.spawner.create(opts, customEnv, joinGroupOf, evictingSource)
  }

  /** Shared spawn path for create(), resume(), and fork(). */
  spawn(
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
    preserveBaseSkillPolicy = false,
    deferPublication = false,
  ): SessionInfo {
    return this.spawner.spawn(
      id,
      opts,
      customEnv,
      historySeed,
      skillOverride,
      prefs,
      joinGroupOf,
      evictingSource,
      promptUuids,
      replacesSource,
      toolProfile,
      preserveBaseSkillPolicy,
      deferPublication,
    )
  }

  /** Clear a session by spawning a replacement and detaching the source. */
  clear(
    id: string,
    opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] },
  ): Promise<SessionInfo> {
    return this.spawner.clear(id, opts)
  }

  /** Close the Query and drop the in-memory session, keeping metadata on disk. */
  unload(id: string, opts: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean } = {}): Promise<void> {
    return this.teardown.unload(id, opts)
  }

  /** Discard a replacement session whose provider seed was never published. */
  discardUnpublishedSession(id: string): Promise<void> {
    return this.spawner.discardUnpublishedSession(id)
  }

  /** Fire-and-forget capture of git anchors at session spawn. */
  captureGitHead(session: Session): void {
    this.support.captureGitHead(session)
  }

  /** Effective per-session CLI debug intent: session override ?? global default. */
  resolveCliDebug(s: Session): boolean {
    return this.support.resolveCliDebug(s)
  }

  /** Destroy a provider handle. */
  destroyProviderHandle(handle: ProviderSessionHandle, reason?: string): Promise<void> {
    return this.support.destroyProviderHandle(handle, reason)
  }

  /** Re-spawn a session's Query after a clean exit (idle timeout). */
  autoResume(session: Session): Promise<boolean> {
    return this.teardown.autoResume(session)
  }

  /** Sole owner of the pump-exit decision. */
  handlePumpExit(session: Session, pumpHandle: ProviderSessionHandle): Promise<void> {
    return this.teardown.handlePumpExit(session, pumpHandle)
  }

  /** Stop background services and unload every live session. */
  shutdown(): Promise<void> {
    return this.teardown.shutdown()
  }
}
