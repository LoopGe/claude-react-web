// SessionControlService: per-session settings, capability projection,
// plugin/session settings and contribution selection extracted from
// SessionManager. Profile/restart/workspace controls are added in the next
// slice; this module owns only the settings surface and the shared
// flag-setting write path.

import { HttpError, type ControlWrapOpts } from './errors.js'
import { SessionOpLock } from './session-op-lock.js'
import type { GlobalSessionEvent, Session, SessionInfo } from './session-types.js'
import type { SessionMeta, SessionMetaPatch } from './session-meta.js'
import type { ProviderCapabilities, ProviderSessionHandle } from './providers/types.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import { agentUnusableReason } from './agent-definition-store.js'
import type { ContributionRegistry } from './session-contributions/registry.js'
import {
  emptyHooksConfig,
  toSdkHooksSettings,
  type HookRunRecord,
  type SessionHooksConfig,
} from '../shared/hooks.js'
import {
  applyPluginSessionSettingsPatch,
  effectivePluginSessionSettings,
  validatePluginSessionSettingsPatch,
  type PluginSessionSettingsMap,
} from '../shared/app-plugins/session-settings.js'
import type { PluginSessionSettingsContribution } from '../shared/app-plugins/contributions.js'
import {
  isValidEffortId,
  resolveModelCapabilities,
  sameCapabilities,
  type ReasoningEffortId,
} from '../shared/model-capability.js'
import { profileProtocol, type ProviderProfile } from '../shared/profile.js'
import { config as defaultConfig } from './config.js'
import { findProfile, profileDefaultModel } from './profiles.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { cwdMissing, workingDirMissingMsg } from './working-dir.js'
import type { Options } from '../shared/sdk-shapes/index.js'
import type { SessionSpawnOptions } from './session-spawn-options.js'
import type { ThinkingSetting } from '../shared/session-info.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import { createLogger } from './log.js'

const log = createLogger('session-control')

export interface SessionControlHost {
  getSession(id: string): Session | undefined
  requireLive(id: string): Session
  getStoredMeta(id: string): SessionMeta | undefined
  patchStoredMeta(id: string, patch: SessionMetaPatch): SessionMeta | undefined
  requireHandleMethod<T extends (...args: never[]) => unknown>(
    session: Session,
    method: keyof ProviderSessionHandle,
    action: string,
    capability?: keyof ProviderCapabilities,
    opts?: ControlWrapOpts,
  ): T
  patchMeta(session: Session, patch: SessionMetaPatch): void
  touchMeta(session: Session): void
  updateMeta(
    session: Session,
    patch: SessionMetaPatch,
    opts?: { touchActivity?: boolean },
  ): SessionInfo
  persist(session: Session): void
  info(session: Session): SessionInfo
  infoFromMeta(meta: SessionMeta): SessionInfo
  broadcastGlobal(event: GlobalSessionEvent): void
  assertRebuildAdmission(id: string): void
  supportedCommands(id: string): Promise<unknown>
  broadcastCommandsChanged(id: string, commands: unknown[]): void
  allSessions(): Iterable<Session>
  isDeleteTombstoned(id: string): boolean
  respawnInPlace(session: Session, resumeOpts: Options, destroyReason: string): Promise<void>
  unload(id: string, opts?: {
    terminated?: boolean
    reason?: string
    removeFromStore?: boolean
    awaitDestroy?: boolean
  }): Promise<void>
  removeSnapshotStore(id: string): void
  captureGitHead(session: Session): void
}

export interface SessionControlDeps {
  opLock: SessionOpLock
  agentStore?: AgentStoreReadSurface
  contributionRegistry: ContributionRegistry
  spawnOptions: Pick<SessionSpawnOptions, 'buildResumeOptions'>
  validateMemoryProviderSettings?: (
    session: Session,
    pluginId: string,
    settings: Record<string, unknown>,
  ) => Promise<void>
  host: SessionControlHost
}

export class SessionControlService {
  private pluginSessionSettingsLookup:
    | ((pluginId: string) => readonly PluginSessionSettingsContribution[] | null | undefined)
    | null = null
  private pluginConfigLookup: ((pluginId: string) => Promise<Record<string, unknown>>) | null = null

  constructor(private readonly deps: SessionControlDeps) {}

  private get host(): SessionControlHost {
    return this.deps.host
  }

  private get opLock(): SessionOpLock {
    return this.deps.opLock
  }

  /** Shared implementation for the "forward a flag to the SDK via
   *  applyFlagSettings, then record the intent locally" pattern shared by
   *  setFastMode, setEffortLevel, setAgent, applyHooks, togglePlugin and
   *  setContributionSelection. */
  private async applyFlagSettingAndPersist(
    id: string,
    flags: Record<string, unknown>,
    action: string,
    mutate: SessionMetaPatch | ((s: Session) => SessionMetaPatch | void),
    capability?: keyof ProviderCapabilities,
    validate?: (s: Session) => void,
  ): Promise<SessionInfo> {
    // The op lock is taken HERE (not in each caller): this helper is the sole
    // persist path of every setter that delegates to it — see opLock.
    return this.opLock.run(id, async () => {
      const s = this.host.requireLive(id)
      validate?.(s)
      await this.host.requireHandleMethod<(settings: Record<string, unknown>) => Promise<void>>(
        s,
        'applyFlagSettings',
        action,
        capability,
      )(flags)
      const patch = typeof mutate === 'function' ? mutate(s) : mutate
      if (patch) this.host.patchMeta(s, patch)
      this.syncEffectiveSettings(s)
      this.host.touchMeta(s)
      this.host.persist(s)
      return this.host.info(s)
    })
  }

  /** Mirror the provider's next-turn values into the one Session object read
   *  by SessionInfo, persistence, auxiliary calls, and the permission broker. */
  syncEffectiveSettings(session: Session): void {
    const settings = session.services.handle.getEffectiveSettings?.()
    if (!settings) return
    this.host.patchMeta(session, {
      model: settings.model,
      ...(settings.permissionMode !== undefined
        ? { permissionMode: settings.permissionMode as Session['meta']['permissionMode'] }
        : {}),
      effortLevel: settings.effortLevel as Session['meta']['effortLevel'],
      agent: settings.agent ?? undefined,
    })
  }

  /** Project the session's resolved capability facts onto the SessionInfo
   *  fields the client chips read. */
  applyCapabilityProjection(s: Session): void {
    const capabilities = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, s.meta.model)
    // Fresh arrays: SessionInfo's list is rewritten in place on switch and must
    // never alias the shared catalog/default array.
    s.runtime.capabilities.effortOptions = capabilities.reasoning.efforts.map(({ id, name }) => ({ id, name }))
    s.runtime.capabilities.effortDefault = capabilities.reasoning.defaultEffort
    if (s.meta.effortLevel !== undefined && !capabilities.reasoning.efforts.some(effort => effort.id === s.meta.effortLevel)) {
      this.host.patchMeta(s, { effortLevel: undefined })
    }
    s.runtime.capabilities.thinkingSupported = capabilities.thinking
    s.runtime.capabilities.fastModeSupported = capabilities.fastMode
  }

  /** Refresh the state derived from `s.model` after it changes — the single
   *  writer shared by setModel and setProfile. */
  applyModelDerivedState(s: Session): void {
    // The route changed — re-resolve its declared capabilities against the
    // SPAWN profile. A switch between routes changes what the chip offers; a
    // declaration EDIT lands only on the next respawn (the spawn profile object
    // is stale until then, deliberately — see applyCapabilityProjection).
    this.applyCapabilityProjection(s)
    // The CLI's cached auto-compact threshold was computed for the OLD model's
    // window. resolveAutoCompactThreshold gates on the model name so a stale
    // entry can't leak into the bar, but drop it eagerly so the next turn
    // doesn't carry a dead object around.
    s.runtime.usage.lastSdkAutoCompact = undefined
  }

  async setAgent(id: string, name: string | null): Promise<SessionInfo> {
    if (name != null) {
      const reason = agentUnusableReason(this.deps.agentStore, name)
      if (reason) throw new HttpError(400, reason)
    }
    return this.applyFlagSettingAndPersist(
      id,
      { agent: name ?? null },
      'agent',
      { agent: name ?? undefined },
    )
  }

  /** Switch the session's model. `effort` is the optional reasoning level to
   *  land WITH the switch; validated against the TARGET model's resolved
   *  levels before the provider is touched. */
  async setModel(id: string, model?: string, effort?: ReasoningEffortId | null): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.host.requireLive(id)
      // Resolve the control method OUTSIDE the retry: a provider without
      // model-switch support must 501 immediately, not after two attempts.
      const pickModel = this.host.requireHandleMethod<(model?: string) => Promise<void>>(
        s,
        'setModel',
        'model switching',
        'supportsModelSwitch',
      )
      if (effort !== undefined && effort !== null) {
        if (!isValidEffortId(effort)) {
          throw new HttpError(400, `invalid reasoning level id ${effort}`)
        }
        const target = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, model ?? s.meta.model)
        if (!target.reasoning.efforts.some(option => option.id === effort)) {
          throw new HttpError(400, `model ${model ?? s.meta.model ?? '(default)'} does not offer reasoning level ${effort}`)
        }
      }
      await pickModel(model)
      this.host.patchMeta(s, { model })
      this.syncEffectiveSettings(s)
      this.applyModelDerivedState(s)
      // Land the picked effort AFTER the switch: the provider's setModel has
      // already dropped the old model's explicit level, and this replay
      // records the picker's choice (null = back to the model default).
      if (effort !== undefined) {
        await this.host.requireHandleMethod<(settings: Record<string, unknown>) => Promise<void>>(
          s,
          'applyFlagSettings',
          'effort level',
          'supportsEffortLevel',
        )({ effortLevel: effort })
        this.host.patchMeta(s, { effortLevel: effort ?? undefined })
        this.syncEffectiveSettings(s)
      }
      return this.host.updateMeta(s, {})
    })
  }

  async setEffortLevel(id: string, level: ReasoningEffortId | null): Promise<SessionInfo> {
    return this.applyFlagSettingAndPersist(
      id,
      { effortLevel: level ?? null },
      'effort level',
      { effortLevel: level ?? undefined },
      'supportsEffortLevel',
      (s) => {
        if (level === null) return
        if (!isValidEffortId(level)) {
          throw new HttpError(400, `invalid reasoning level id ${level}`)
        }
        const caps = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, s.meta.model)
        if (!caps.reasoning.efforts.some(effort => effort.id === level)) {
          throw new HttpError(400, `model ${s.meta.model ?? '(default)'} does not offer reasoning level ${level}`)
        }
      },
    )
  }

  async setFastMode(id: string, enabled: boolean): Promise<SessionInfo> {
    return this.applyFlagSettingAndPersist(
      id,
      { fastMode: enabled },
      'fast mode',
      { fastMode: enabled },
      'supportsFastMode',
    )
  }

  async setThinking(id: string, setting: ThinkingSetting, opts?: { clearDisplay?: boolean }): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.host.requireLive(id)
      if (setting.type === 'enabled' && (setting.budgetTokens == null || setting.budgetTokens <= 0)) {
        throw new HttpError(400, "thinking 'enabled' requires a positive budgetTokens for a live switch")
      }
      const tokens = setting.type === 'adaptive' ? null
        : setting.type === 'disabled' ? 0
        : (setting.budgetTokens as number)
      const display = setting.type === 'disabled'
        ? undefined
        : opts?.clearDisplay ? null : setting.display
      await this.host.requireHandleMethod<(tokens: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null) => Promise<void>>(
        s,
        'setMaxThinkingTokens',
        'thinking config',
        'supportsThinkingControl',
      )(tokens, display)
      return this.host.updateMeta(s, { thinking: setting })
    })
  }

  async setPermissionMode(id: string, mode: SdkAgentPermissionMode): Promise<SessionInfo> {
    return this.opLock.run(id, () => this.doSetPermissionMode(id, mode))
  }

  private async doSetPermissionMode(id: string, mode: SdkAgentPermissionMode): Promise<SessionInfo> {
    const s = this.host.requireLive(id)
    // Local state is updated FIRST and unconditionally — it is the source of
    // truth for canUseTool and the UI, and guarantees the switch never fails
    // (including — bypassPermissions, which the SDK refuses mid-session).
    this.host.patchMeta(s, { permissionMode: mode })
    this.host.touchMeta(s)
    // The provider owns the actual base mode in its handle, so it receives the
    // mode as-is. Any provider error is swallowed: local state already took
    // effect, so the switch never fails.
    const setProviderMode = () =>
      this.host.requireHandleMethod<(mode: string) => Promise<void>>(
        s,
        'setPermissionMode',
        'permission mode switching',
        'supportsFineGrainedPermissions',
      )
    try {
      await setProviderMode()(mode)
    } catch (err) {
      // A previously-held 'auto' is left alone: the broker pipeline enforces
      // it locally, and releasing on an ambiguous error could strip a mode
      // that actually engaged.
      log.warn(
        `[session ${id}] provider setPermissionMode(${mode}) failed; ` +
        `mode kept locally and enforced via canUseTool:`,
        err,
      )
    }
    this.syncEffectiveSettings(s)
    this.host.persist(s)
    return this.host.info(s)
  }

  getHooks(id: string): { hooks: SessionHooksConfig; runs: HookRunRecord[] } {
    const s = this.host.getSession(id)
    if (s) return { hooks: s.meta.hooks ?? {}, runs: s.runtime.transcript.hookRuns.slice() }
    const meta = this.host.getStoredMeta(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    return { hooks: meta.hooks ?? {}, runs: [] }
  }

  async applyHooks(id: string, hooks: SessionHooksConfig): Promise<{ session: SessionInfo; hooks: SessionHooksConfig }> {
    const normalized = emptyHooksConfig(hooks) ? {} : hooks
    const session = await this.applyFlagSettingAndPersist(
      id,
      { hooks: toSdkHooksSettings(normalized) },
      'hooks',
      { hooks: normalized },
    )
    return { session, hooks: normalized }
  }

  async setTaskBudget(id: string, value: { total: number } | undefined): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const live = this.host.getSession(id)
      if (live) {
        return this.host.updateMeta(live, { taskBudget: value })
      }
      if (!this.host.getStoredMeta(id)) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.host.patchStoredMeta(id, { taskBudget: value, lastActivityAt: Date.now() })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.host.infoFromMeta(nextMeta)
      this.host.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  async setPrefs(
    id: string,
    partial: {
      showPinnedUserMessage?: boolean | undefined
      autoRecap?: boolean | undefined
      transcriptDetail?: import('../shared/transcript-detail.js').TranscriptDetailMode | undefined
    },
  ): Promise<SessionInfo> {
    return this.opLock.run(id, () => {
      const s = this.host.requireLive(id)
      const patch: SessionMetaPatch = {}
      if ('showPinnedUserMessage' in partial) {
        patch.showPinnedUserMessage = partial.showPinnedUserMessage
      }
      if ('autoRecap' in partial) {
        patch.autoRecap = partial.autoRecap
      }
      if ('transcriptDetail' in partial) {
        patch.transcriptDetail = partial.transcriptDetail
      }
      return this.host.updateMeta(s, patch)
    })
  }

  async togglePlugin(id: string, pluginName: string, enabled: boolean, opts?: { materialize?: boolean }): Promise<SessionInfo> {
    this.host.assertRebuildAdmission(id)
    if (opts?.materialize) {
      const s = this.host.requireLive(id)
      const base = s.meta.enabledPlugins !== undefined
        ? [...s.meta.enabledPlugins]
        : this.deps.contributionRegistry.selectionTokens()
      // A content no-op must not pin: an unpinned session follows the global
      // list, and freezing it to the toggle-time set would cut it off from
      // future global changes.
      if (base.includes(pluginName) !== enabled) {
        const next = enabled ? [...base, pluginName] : base.filter((key) => key !== pluginName)
        return this.setContributionSelection(id, next)
      }
    }
    const info = await this.applyFlagSettingAndPersist(
      id,
      { enabledPlugins: { [pluginName]: enabled } },
      'plugins',
      () => {},
      'supportsPlugins',
    )
    // A plugin toggle mutates the slash surface; native commits the catalog
    // but does not broadcast it, so re-read and broadcast best-effort.
    try {
      this.host.broadcastCommandsChanged(id, (await this.host.supportedCommands(id)) as unknown[])
    } catch (err) {
      log.warn(`[session ${id}] plugin toggle applied; commands-changed broadcast failed:`, err)
    }
    return info
  }

  async setContributionSelection(id: string, tokens: string[] | undefined): Promise<SessionInfo> {
    this.host.assertRebuildAdmission(id)
    const all = new Set(this.deps.contributionRegistry.selectionTokens())
    const deduped = tokens === undefined
      ? undefined
      : [...new Set(tokens.filter((token): token is string => typeof token === 'string' && token.length > 0))].sort()
    const normalised = deduped !== undefined &&
      deduped.length === all.size &&
      deduped.every((token) => all.has(token))
      ? undefined
      : deduped
    const live = this.host.getSession(id)
    if (!live) {
      const nextMeta = this.host.patchStoredMeta(id, { enabledPlugins: normalised, lastActivityAt: Date.now() })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.host.infoFromMeta(nextMeta)
      this.host.broadcastGlobal({ kind: 'update', session: info })
      return info
    }
    const effectiveNext = normalised ?? [...all]
    const nextSet = new Set(effectiveNext)
    const currentSet = new Set(live.meta.enabledPlugins ?? [...all])
    const flags: Record<string, boolean> = {}
    for (const key of new Set([...all, ...currentSet, ...nextSet])) flags[key] = nextSet.has(key)
    const info = await this.applyFlagSettingAndPersist(
      id,
      { enabledPlugins: flags },
      'plugins',
      { enabledPlugins: normalised },
      'supportsPlugins',
    )
    try {
      this.host.broadcastCommandsChanged(id, (await this.host.supportedCommands(id)) as unknown[])
    } catch (err) {
      log.warn(`[session ${id}] contribution selection applied; commands-changed broadcast failed:`, err)
    }
    return info
  }

  /** Host wiring: the manifest-declared session-settings schema lookup by
   *  plugin id (supplied by AppPluginManager in bootstrap). */
  setPluginSessionSettingsLookup(
    lookup: (pluginId: string) => readonly PluginSessionSettingsContribution[] | null | undefined,
  ): void {
    this.pluginSessionSettingsLookup = lookup
  }

  /** Host wiring: plugin configuration reader for the memory-provider turn-end
   *  input (`contributes.configuration` effective values). */
  setMemoryProviderConfigLookup(
    lookup: (pluginId: string) => Promise<Record<string, unknown>>,
  ): void {
    this.pluginConfigLookup = lookup
  }

  /** Effective per-session settings for one plugin (schema defaults overlaid
   *  with the session's explicit values). Host memory-loop adapter input. */
  getEffectivePluginSessionSettings(id: string, pluginId: string): Record<string, unknown> {
    const sections = this.pluginSessionSettingsLookup?.(pluginId)
    if (!sections || sections.length === 0) return {}
    const explicit = this.getPluginSettings(id)?.[pluginId]
    return effectivePluginSessionSettings(sections, explicit)
  }

  /** Effective settings from the live/meta session object directly (spawn
   *  memory-loop wiring, before the session is registered in the map). */
  effectivePluginSessionSettingsForSession(session: Session, pluginId: string): Record<string, unknown> {
    const sections = this.pluginSessionSettingsLookup?.(pluginId)
    if (!sections || sections.length === 0) return {}
    return effectivePluginSessionSettings(sections, session.meta.pluginSettings?.[pluginId])
  }

  async readPluginConfig(pluginId: string): Promise<Record<string, unknown>> {
    return this.pluginConfigLookup ? this.pluginConfigLookup(pluginId) : {}
  }

  /** Raw explicit per-session plugin settings for live or dormant sessions. */
  getPluginSettings(id: string): PluginSessionSettingsMap | undefined {
    const live = this.host.getSession(id)
    if (live) return live.meta.pluginSettings
    return this.host.getStoredMeta(id)?.pluginSettings
  }

  /** Apply a partial patch to one plugin's per-session settings. Only the keys
   *  present in the patch are touched; `null` clears a key back to the schema
   *  default. Validated against the plugin's declared `sessionSettings`
   *  sections. */
  async setPluginSessionSettings(id: string, pluginId: string, patch: unknown): Promise<SessionInfo> {
    const sections = this.pluginSessionSettingsLookup?.(pluginId)
    if (!sections || sections.length === 0) {
      throw new HttpError(404, `plugin '${pluginId}' declares no session settings`)
    }
    const validated = validatePluginSessionSettingsPatch(sections, patch)
    if (!validated.ok) throw new HttpError(400, validated.error)
    return this.opLock.run(id, async () => {
      const s = this.host.requireLive(id)
      const current = s.meta.pluginSettings
      const nextInner = applyPluginSessionSettingsPatch(current?.[pluginId], validated.patch)
      // Memory-provider settings are validated by the active provider's
      // resolve() BEFORE they persist; a throwing resolve is a 400 and leaves
      // the session record untouched.
      if (this.deps.validateMemoryProviderSettings) {
        const candidate = effectivePluginSessionSettings(sections, nextInner)
        try {
          await this.deps.validateMemoryProviderSettings(s, pluginId, candidate)
        } catch (err) {
          throw new HttpError(400, `invalid session settings: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      const nextMap: PluginSessionSettingsMap = { ...(current ?? {}) }
      if (nextInner) nextMap[pluginId] = nextInner
      else delete nextMap[pluginId]
      const nextSettings = Object.keys(nextMap).length > 0 ? nextMap : undefined
      return this.host.updateMeta(s, { pluginSettings: nextSettings })
    })
  }

  /** Sessions whose spawn-time model settings DIFFER from the ones `next`
   *  produces — the honest "not applied yet" set. Pure read: no projection,
   *  no persist, no broadcast, no lock. */
  pendingSessionsOnProfile(profileId: string, next: ProviderProfile): string[] {
    const ids: string[] = []
    for (const s of this.host.allSessions()) {
      if (this.host.isDeleteTombstoned(s.meta.id)) continue
      if (s.meta.terminatedReason === 'deleted') continue
      if (s.runtime.capabilities.spawnProfile.id !== profileId) continue
      // A wire-protocol change alters the dialect of every request this session
      // sends: it must respawn to pick up the new adapter.
      if (profileProtocol(s.runtime.capabilities.spawnProfile) !== profileProtocol(next)) {
        ids.push(s.meta.id)
        continue
      }
      if (
        s.meta.model !== undefined &&
        s.runtime.capabilities.spawnProfile.modelContextWindows?.[s.meta.model] !== next.modelContextWindows?.[s.meta.model]
      ) {
        ids.push(s.meta.id)
        continue
      }
      // Output caps follow the same spawn-snapshot rule: the profile ceiling
      // or the running model's exact-id cap changed → this session needs a
      // respawn to pick it up (the global value is live and lands without one).
      if (s.runtime.capabilities.spawnProfile.maxOutputTokens !== next.maxOutputTokens) {
        ids.push(s.meta.id)
        continue
      }
      if (
        s.meta.model !== undefined &&
        s.runtime.capabilities.spawnProfile.modelMaxOutputTokens?.[s.meta.model] !== next.modelMaxOutputTokens?.[s.meta.model]
      ) {
        ids.push(s.meta.id)
        continue
      }
      const held = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, s.meta.model)
      const wanted = resolveModelCapabilities(next, s.meta.model)
      if (!sameCapabilities(held, wanted)) ids.push(s.meta.id)
    }
    return ids
  }

  /** Apply saved model settings by respawning the sessions that are behind.
   *  Busy sessions get their OWN bucket instead of being counted as restarted. */
  async restartSessions(ids: readonly string[]): Promise<{
    restarted: string[]
    busy: string[]
    skipped: string[]
  }> {
    const restarted: string[] = []
    const busy: string[] = []
    const skipped: string[] = []
    for (const id of ids) {
      const s = this.host.getSession(id)
      if (!s || s.meta.terminatedReason === 'deleted' || this.host.isDeleteTombstoned(id)) {
        skipped.push(id)
        continue
      }
      // The same pre-condition `restart()` checks under the op lock. A session
      // that becomes busy in between is caught there and changes nothing, so
      // the worst case is a stale "restarted" label, not a lost turn.
      if (s.runtime.turn.pendingTurns > 0 || s.services.handle.queueDepth > 0 || s.runtime.turn.clearing) {
        busy.push(id)
        continue
      }
      try {
        await this.restart(id)
        restarted.push(id)
      } catch {
        skipped.push(id)
      }
    }
    return { restarted, busy, skipped }
  }

  /** Pin a session to a provider profile. Deliberately NO live setModel
   *  control request: the running CLI still holds the OLD profile's
   *  credentials. `apply === 'now'` respawns in place under the new profile;
   *  deferred persists only. */
  async setProfile(id: string, profileId: string, apply: 'now' | 'deferred' = 'now'): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.host.requireLive(id)
      if (s.meta.profileId === profileId) return this.host.info(s)
      const profile = findProfile(defaultConfig.profiles, profileId)
      if (!profile) throw new HttpError(400, `profile ${profileId} not found`)
      this.host.patchMeta(s, { profileId })
      // The pin carries the profile's default model: model ids are
      // provider-specific, so the old model is unservable under the new
      // endpoint. Same derived-field refresh setModel does after a successful
      // switch — minus syncEffectiveSettings, which would read the OLD
      // handle's effective settings back over the new model.
      this.host.patchMeta(s, { model: profileDefaultModel(profile) })
      this.applyModelDerivedState(s)
      this.host.updateMeta(s, {})
      if (apply === 'now') {
        await this.restart(id)
      }
      return this.host.info(s)
    })
  }

  /** Restart a live session's Query in-place, preserving the transcript
   *  (same id, `resume: id`). No-op (deferred) while a turn is in flight or a
   *  clear is already driving its own respawn. */
  async restart(id: string): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.host.requireLive(id)
      if (s.runtime.turn.pendingTurns > 0 || s.services.handle.queueDepth > 0 || s.runtime.turn.clearing) {
        return this.host.info(s)
      }
      const resumeOpts = await this.deps.spawnOptions.buildResumeOptions(s)
      if (
        this.host.isDeleteTombstoned(id)
        || this.host.getSession(id) !== s
        || s.meta.terminatedReason === 'deleted'
      ) {
        throw new HttpError(410, `session ${id} was deleted and cannot be restarted`)
      }
      await this.host.respawnInPlace(s, resumeOpts, 'restart')
      return this.host.info(s)
    })
  }

  /** Relocate a session's workspace. Live provider relocation (native
   *  setWorkingDirectory) switches in place between turns; otherwise a live
   *  session must be slept first and dormant state is patched in the store. */
  async setCwd(id: string, cwd: string): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      if (cwdMissing(cwd)) {
        throw new HttpError(400, workingDirMissingMsg(cwd))
      }
      const live = this.host.getSession(id)
      // Live relocation: a provider that can re-point its own cwd (native)
      // switches in place between turns, so the session keeps its context and
      // no sleep/resume round trip is needed. A turn in flight is refused (the
      // tools of that turn already read the old directory).
      if (live && live.runtime.turn.running && !live.meta.terminated && live.services.handle.setWorkingDirectory) {
        if (live.runtime.turn.pendingTurns > 0 || live.runtime.turn.turnActive === true) {
          throw new HttpError(409, `session ${id} is mid-turn — wait for it to finish, then change the workspace`)
        }
        // Expose the new cwd to host-wired callbacks BEFORE the provider
        // re-seeds its cwd-derived state inside setWorkingDirectory (the
        // memory loop's host adapter resolves roots from session meta cwd).
        // Rolled back if the provider refuses the switch.
        const prevCwd = live.meta.cwd
        this.host.patchMeta(live, { cwd })
        try {
          await live.services.handle.setWorkingDirectory(cwd)
        } catch (err) {
          this.host.patchMeta(live, { cwd: prevCwd })
          throw new HttpError(409, `cannot change the workspace: ${err instanceof Error ? err.message : String(err)}`)
        }
        // Git anchors and the worktree isolation belong to the OLD tree.
        this.host.patchMeta(live, {
          cwd,
          repoRoot: undefined,
          gitStartSha: undefined,
          worktree: undefined,
        })
        this.host.touchMeta(live)
        this.host.persist(live)
        this.host.patchStoredMeta(id, { repoRoot: undefined, gitStartSha: undefined, worktree: undefined })
        this.host.removeSnapshotStore(id)
        this.host.captureGitHead(live)
        const liveInfo = this.host.info(live)
        this.host.broadcastGlobal({ kind: 'update', session: liveInfo })
        return liveInfo
      }
      // The "sleep it first" 409 exists only because a live provider keeps the
      // cwd it was spawned with.
      if (live && live.runtime.turn.running) {
        throw new HttpError(
          409,
          `session ${id} is running — sleep it first, then change the workspace ` +
          `(a live CLI keeps the cwd it was spawned with)`,
        )
      }
      if (live) {
        // Terminated zombie lingering in the live map: drop it and relocate
        // through the dormant path below — one code path owns the un-kill /
        // re-arm-resume semantics (doResume re-spawns map-absent sessions;
        // an un-killed zombie left in the map would be returned as-is).
        void this.host.unload(id)
      }
      const meta = this.host.getStoredMeta(id)
      if (!meta) throw new HttpError(404, `session ${id} not found`)
      // Both reasons mean "the old path was wrong/missing". transcript_missing
      // is how the pre-id-scoped hasTranscript false-negative used to
      // permanently kill relocated sessions — a PATCH cwd is the user saying
      // "here is where the project lives now", so re-arm resume. The id-scoped
      // probe will authoritatively accept or refuse the transcript.
      const cleared =
        meta.terminatedReason === 'spawn_failed' ||
        meta.terminatedReason === 'transcript_missing'
      // Field-scoped patch (not a wholesale upsert of the snapshot above).
      const nextMeta = this.host.patchStoredMeta(id, {
        cwd,
        lastActivityAt: Date.now(),
        // Git anchors were captured against the OLD tree.
        repoRoot: undefined,
        gitStartSha: undefined,
        // The user re-pointed the session by hand — worktree isolation no
        // longer applies (and the recreate chain must not resurrect a
        // worktree at the new cwd's expense).
        worktree: undefined,
        ...(cleared
          ? { terminated: false, terminatedReason: undefined, error: undefined }
          : {}),
      })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      // Stale shadow-repo meta points at the OLD cwd (resolveRepo reuses it
      // blindly) — drop it so the next capture re-resolves against the new
      // dir. This also drops the session's snapshot anchors deliberately.
      this.host.removeSnapshotStore(id)
      const info = this.host.infoFromMeta(nextMeta)
      this.host.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  /** Replace a session's additional working directories (SDK
   *  `additionalDirectories` / CLI `--add-dir`). Dormant sessions persist and
   *  the next resume picks it up; live providers with in-place support switch
   *  between turns, otherwise 409 asks the user to sleep first. */
  async setAdditionalDirectories(id: string, value: unknown): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const live = this.host.getSession(id)
      const baseCwd = live?.meta.cwd ?? this.host.getStoredMeta(id)?.cwd
      const dirs = normalizeAdditionalDirectories(baseCwd, value)
      if (live && live.runtime.turn.running && !live.meta.terminated) {
        if (!live.services.handle.setAdditionalDirectories) {
          throw new HttpError(
            409,
            `session ${id} is running — sleep it first, then change the additional directories ` +
            `(a live CLI keeps the directories it was spawned with)`,
          )
        }
        if (live.runtime.turn.pendingTurns > 0 || live.runtime.turn.turnActive === true) {
          throw new HttpError(409, `session ${id} is mid-turn — wait for it to finish, then change the additional directories`)
        }
        try {
          await live.services.handle.setAdditionalDirectories(dirs ?? [])
        } catch (err) {
          throw new HttpError(409, `cannot change the additional directories: ${err instanceof Error ? err.message : String(err)}`)
        }
        this.host.patchMeta(live, { additionalDirectories: dirs })
        this.host.touchMeta(live)
        this.host.persist(live)
        const liveInfo = this.host.info(live)
        this.host.broadcastGlobal({ kind: 'update', session: liveInfo })
        return liveInfo
      }
      if (live) void this.host.unload(id)
      const meta = this.host.getStoredMeta(id)
      if (!meta) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.host.patchStoredMeta(id, {
        additionalDirectories: dirs,
        lastActivityAt: Date.now(),
      })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.host.infoFromMeta(nextMeta)
      this.host.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }
}
