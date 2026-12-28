// SessionSpawnOptions: SDK Options builders for spawn/resume/auto-resume and
// the MCP-selection helpers shared by every re-spawn path. Extracted from
// SessionManager so the option shapes cannot drift between resume, fork,
// clear, restart and Team member spawn.

import type { Options, Settings } from '../shared/sdk-shapes/index.js'
import type { Session } from './session-types.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { ReasoningEffortId } from '../shared/model-capability.js'
import type { ThinkingSetting, WorktreeInfo } from '../shared/session-info.js'
import { withFileReferenceGuidance } from './file-reference-guidance.js'
import { applyStoredSessionInteractions } from './session-services.js'
import { filterClientEnv } from './session-env.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { toSdkHooksSettings, type SessionHooksConfig } from '../shared/hooks.js'
import { createLogger } from './log.js'

const log = createLogger('session')

/** A persisted ThinkingSetting is NOT directly assignable to the SDK's
 *  spawn-time Options.thinking (ThinkingConfig): display 'highlights'
 *  (SDK 0.3.295) is a setMaxThinkingTokens-only value the spawn union
 *  rejects. The cast is type-honest at runtime because the claude provider
 *  strips it from the spawn options and re-applies it post-spawn via
 *  setMaxThinkingTokens (see claude-provider.ts) — centralized here so the
 *  three spawn-opts builders (snapshotMeta consumer, fork, buildResumeOpts)
 *  can't drift when the SDK spawn union eventually widens. */
export function thinkingForSpawn(t: ThinkingSetting | undefined): Options['thinking'] {
  return t as Options['thinking']
}

export interface SessionSpawnMcpDeps {
  mergeMcpServersAsync(
    names: string[],
  ): Promise<Record<string, unknown> | undefined>
  getGlobalMcpConfig(): Record<string, unknown> | undefined
  refreshGlobalMcpOAuthTokens(names: string[]): Promise<void>
}

export interface SessionSpawnSource {
  provider?: string
  cwd?: string
  worktree?: WorktreeInfo
  model?: string
  permissionMode?: SdkAgentPermissionMode
  title?: string
  effortLevel?: ReasoningEffortId
  thinking?: ThinkingSetting
  taskBudget?: { total: number }
  autoCompactWindow?: number
  betas?: string[]
  hooks?: SessionHooksConfig
  additionalDirectories?: string[]
  enabledPlugins?: string[]
  /** App-level preset provenance, copied from the stored meta on re-spawn
   *  paths. snapshotMeta captures it for the next persist; it never reaches
   *  the provider payload (spawn() strips it). */
  preset?: string
  presetRevision?: string
  cliDebug?: boolean
}

export interface SessionSpawnOptionsResult extends Options {
  provider?: string
  enabledPlugins?: string[]
  cliDebug?: boolean
  worktree?: WorktreeInfo
  preset?: string
  presetRevision?: string
}

export class SessionSpawnOptions {
  constructor(private readonly deps: SessionSpawnMcpDeps) {}

  /** Base Options fields shared by every "spawn a Query carrying forward
   *  this session's settings" builder: doResume, respawnFresh, fork, clear.
   *  Each call site still explicitly sets its own purpose-specific extras on
   *  top of this (agent, `resume`/`forkSession`/`resumeSessionAt`, the Side
   *  Chat systemPrompt) — which of those apply genuinely
   *  differs per path (e.g. only fork/clear carry `pluginSettings`), so
   *  folding them in here would hide at each call site which fields it
   *  actually carries forward. `agent` is deliberately NOT folded in either:
   *  all four builders carry it, but each must run it through
   *  `effectiveStartAsAgent` (the deleted/disabled drop-guard) rather than
   *  copying the raw value.
   *  Centralizing just the truly-identical base fields removes the ~10-line
   *  duplicate block from each of the four builders without obscuring the
   *  real per-path differences. NOT used by buildResumeOptions below, which
   *  builds a narrower `providerExtras.sdkOptions` payload for a different
   *  sub-system (respawnInPlace calls provider.createSession() directly,
   *  bypassing spawn() and reading model/enabledPlugins/etc.
   *  straight off the live Session instead of through this Options object). */
  base(source: SessionSpawnSource): SessionSpawnOptionsResult {
    return {
      provider: source.provider,
      cwd: source.cwd,
      // Worktree isolation metadata — snapshotMeta reads it off the Options
      // object handed to spawn(). Call sites that don't pass it (respawnFresh/
      // fork) leave undefined; spawn's existingMeta?.worktree ?? snapshot
      // merge keeps the persisted value alive there.
      worktree: source.worktree,
      model: source.model,
      permissionMode: source.permissionMode,
      title: source.title,
      effort: source.effortLevel,
      thinking: thinkingForSpawn(source.thinking),
      taskBudget: source.taskBudget,
      betas: source.betas as Options['betas'],
      // Pure spawn-time SDK key: the CLI gets `--add-dir`, the native provider
      // widens its containment roots. Carried on every re-spawn builder so a
      // refreshed session keeps the same reach.
      additionalDirectories: source.additionalDirectories,
      // The ONLY channel the CLI honors for the auto-compact window (the
      // applyFlagSettings route is inert for the key) — fold the spawn intent
      // into `settings.autoCompactWindow` alongside the hooks settings.
      settings: source.hooks || source.autoCompactWindow !== undefined
        ? ({
            ...(source.hooks ? { hooks: toSdkHooksSettings(source.hooks) } : {}),
            ...(source.autoCompactWindow !== undefined ? { autoCompactWindow: source.autoCompactWindow } : {}),
          } as Settings)
        : undefined,
      enabledPlugins: source.enabledPlugins,
      preset: source.preset,
      presetRevision: source.presetRevision,
      cliDebug: source.cliDebug,
    }
  }

  /** Re-apply the session's OWN MCP selection onto a re-spawn Options object.
   *  `names` is the session's persisted `mcpServerNames` (the user's
   *  create-time selection). Each name is resolved against the CURRENT global
   *  config (create-time semantics: an explicit name overrides the global
   *  `enabled` flag; names that no longer resolve are dropped + logged, not
   *  fatal). The RESOLVED keys are re-stamped onto the options so snapshotMeta
   *  persists the self-healed set — unresolvable names leave the recorded
   *  selection after the respawn that dropped them. (spawn()-based paths
   *  only: the respawnInPlace paths — autoResume / restart —
   *  never call snapshotMeta, so there the recorded set keeps a dead name
   *  until the next spawn()-based re-spawn.)
   *
   *  `names === undefined` (CLI-created sessions adopted from disk, or
   *  pre-field legacy sessions) falls back to the historical behavior:
   *  inject the current global enabled set. That fallback resolves once and
   *  is then recorded as the session's own list — so it also stabilizes
   *  (when the global store has servers; an empty store records nothing and
   *  the session keeps tracking global changes until it has some).
   *
   *  This replaces the previous unconditional `applyGlobalMcpServers` call on
   *  every re-spawn path, which silently WIDENED a session to the current
   *  global set — activating servers the user never selected for it
   *  (observed: chrome-devtools appearing on every session after a resume).
   *  Centralized here so none of the re-spawn paths can drift on semantics. */
  async applySessionMcpServers<T extends { mcpServers?: Options['mcpServers'] }>(
    opts: T,
    names: string[] | undefined,
    id: string,
  ): Promise<T> {
    if (names === undefined) return this.applyGlobalMcpServers(opts)
    const resolved = await this.deps.mergeMcpServersAsync(names)
    const resolvedKeys = new Set(Object.keys(resolved ?? {}))
    const dropped = names.filter((n) => !resolvedKeys.has(n))
    if (dropped.length > 0) {
      log.warn(
        `[session ${id}] dropped MCP servers no longer resolvable from the global config: ${dropped.join(', ')}`,
      )
    }
    opts.mcpServers = resolved as Options['mcpServers']
    // Re-stamp the RESOLVED keys (not the raw list) so snapshotMeta persists
    // the self-healed set: names that no longer resolve leave the recorded
    // selection after this respawn instead of haunting it forever.
    ;(opts as { enabledMcpServers?: string[] }).enabledMcpServers = resolved ? Object.keys(resolved) : []
    return opts
  }

  /** Legacy fallback for re-spawns of sessions with no recorded selection:
   *  re-apply the globally configured MCP servers. Refreshes OAuth tokens for
   *  any configured remote servers BEFORE snapshotting the config so the SDK
   *  receives fresh access tokens. No-op when no global servers are
   *  configured. This exact block was previously duplicated verbatim across
   *  doResume/respawnFresh/fork/clear/buildResumeOpts — centralized here. */
  async applyGlobalMcpServers<T extends { mcpServers?: Options['mcpServers'] }>(opts: T): Promise<T> {
    const allGlobalMcpNames = Object.keys(this.deps.getGlobalMcpConfig() ?? {})
    if (allGlobalMcpNames.length > 0) {
      await this.deps.refreshGlobalMcpOAuthTokens(allGlobalMcpNames)
      opts.mcpServers = this.deps.getGlobalMcpConfig() as Options['mcpServers']
    }
    return opts
  }

  /** Build the SDK resume Options for autoResume (clean idle-exit) and the
   *  other re-spawn paths. Centralized so they can't drift on resume
   *  semantics — MCP re-apply, Side Chat systemPrompt re-injection, skill
   *  policy, beta flags, canUseTool. Async because MCP OAuth tokens may need
   *  refreshing. */
  async buildResumeOptions(session: Session): Promise<Options> {
    const resumeOpts: Options = {
      resume: session.meta.id,
      cwd: session.meta.cwd,
      model: session.meta.model,
      permissionMode: session.meta.permissionMode,
      title: session.meta.title,
      effort: session.meta.effortLevel,
      thinking: thinkingForSpawn(session.meta.thinking),
      taskBudget: session.meta.taskBudget,
      betas: session.meta.betas as Options['betas'],
      // Spawn-time-only reach: an in-place respawn must re-pass it or the
      // recovered session silently loses access to the user's extra
      // working directories.
      additionalDirectories: session.meta.additionalDirectories,
      settings: session.meta.hooks || session.meta.autoCompactWindow !== undefined
        ? ({
            ...(session.meta.hooks ? { hooks: toSdkHooksSettings(session.meta.hooks) } : {}),
            ...(session.meta.autoCompactWindow !== undefined ? { autoCompactWindow: session.meta.autoCompactWindow } : {}),
          } as Settings)
        : undefined,
    }
    // The @-reference guidance rides every respawn too (the SDK does not
    // persist systemPrompt across resume) — composed after the Side Chat
    // boundary above when present, same as the spawn() funnel.
    resumeOpts.systemPrompt = withFileReferenceGuidance(resumeOpts.systemPrompt)
    // Re-apply the session's OWN MCP selection (same as resume/fork).
    await this.applySessionMcpServers(resumeOpts, session.meta.mcpServerNames, session.meta.id)
    applyStoredSessionInteractions(session, resumeOpts)
    return resumeOpts
  }

  /** Strip app-only fields and filter client env before the SDK boundary.
   *  Called on the spawn-time `sdkOptions` copy AFTER snapshotMeta is built,
   *  so persisted meta still carries the app-level fields. */
  sanitizeSdkOptions<T extends Options>(options: T): T {
    const sdkOptions = options as T & Record<string, unknown>
    delete sdkOptions.provider
    // Normalize the spawn-time additional working directories ONCE, on the
    // payload EVERY provider sees: relative entries resolve against the
    // session cwd, a leading `~` expands, duplicates collapse. Without this
    // the raw create body (e.g. a repeated path) would reach the CLI's
    // --add-dir argv and the native roots verbatim — snapshotMeta normalizes
    // the persisted copy, but the provider payload is built from fullOpts.
    const normalizedAddDirs = normalizeAdditionalDirectories(
      options.cwd,
      (options as { additionalDirectories?: unknown }).additionalDirectories,
    )
    if (normalizedAddDirs) sdkOptions.additionalDirectories = normalizedAddDirs
    else delete sdkOptions.additionalDirectories
    // Strip the app-level plugin selection so it doesn't reach the SDK:
    // Options.enabledPlugins is a {[k:string]: string[]|boolean|object} MAP
    // (plugin@marketplace → enabled flag), but we carry a string[] of keys
    // for our own subset resolution. The SDK only needs Options.plugins
    // (resolved paths, set by applyStandardQueryOpts via the provider).
    delete sdkOptions.enabledPlugins
    // Strip cliDebug: not an SDK Option (applied post-spawn via the provider's
    // own resolution). baseSpawnOptions' return rides into sdkOptions through
    // providerExtras — leaving it in would hand the CLI arg builder an unknown key.
    delete sdkOptions.cliDebug
    // Strip the app-level MCP selection (the raw create-time name list): the
    // resolved map already rides as Options.mcpServers — the SDK has no
    // Options.enabledMcpServers key. Same unknown-key hazard as cliDebug.
    delete sdkOptions.enabledMcpServers
    // Strip the create-time per-session UI prefs (the client restart flow
    // sends them on the body). They are pure app-level state mirrored into
    // SessionInfo — the SDK has no such Options keys.
    for (const key of ['showPinnedUserMessage', 'autoRecap', 'transcriptDetail']) {
      delete sdkOptions[key]
    }
    // Strip the preset provenance: `preset`/`presetRevision` are app-level
    // snapshot metadata set by the create route (or copied back from the
    // stored meta on re-spawn), not SDK Options. Same unknown-key hazard as
    // cliDebug; the native provider's whitelist would drop them anyway.
    for (const key of ['preset', 'presetRevision', 'teamRootId', 'teamName', 'teamParentId', 'teamMode']) {
      delete sdkOptions[key]
    }
    // The create body's `settings` rides the flag-settings layer, which
    // outranks the top-level env — so it needs the same blocklist as the env
    // map filtered in the provider (see session-env.ts). The HTTP route
    // already rejects this with a 400; this covers non-HTTP callers.
    const sdkFlagSettings = (sdkOptions as { settings?: { env?: Record<string, string> } }).settings
    if (sdkFlagSettings?.env) {
      sdkFlagSettings.env = filterClientEnv(sdkFlagSettings.env)
    }
    return options
  }
}
