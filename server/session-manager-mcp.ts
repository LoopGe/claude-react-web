// MCP server management for live sessions — dynamic add/remove, first-party
// (in-process) server injection, and the merge-with-global-config helpers
// used by the create/resume/fork/clear spawn paths.
//
// Extracted from session-manager.ts for modularity. Mirrors the
// PermissionBroker/ElicitationBroker/DialogBroker pattern: SessionManager
// constructs one SessionMcpManager, injecting the handful of its own methods
// this module needs (session lookup, handle-method wrapping, persistence,
// broadcast), and keeps thin proxy methods on its own public API so routes
// and other callers see no change.
//
// SessionMcpManager owns:
//   - Dynamic MCP server add/remove on a live session (setMcpServers)
//   - Per-server reconnect / toggle / permission-mode override passthrough
//   - First-party (in-process) server injection + effective-enabled resolution
//   - toolServerStatus (per-session first-party server status projection)
//   - mergeMcpServers / mergeMcpServersAsync (global + session config merge)
//
// SessionManager retains:
//   - injectAll's call site inside spawn() (still calls into this module)
//   - Persisting mcpServerNames as part of the Session/SessionMeta shape

import type { McpSetServersResult } from '../shared/sdk-shapes/index.js'
import { randomUUID } from 'node:crypto'
import { HttpError, type ControlWrapOpts } from './errors.js'
import { planAttachGlobalMcpServer, planDetachGlobalMcpServer, type AttachPlan, type AttachPlanInput } from './mcp-attach.js'
import { APP_TOOLS_SERVER_NAME } from './sdk-tools/app-tools.js'
import { LEGACY_GIT_TOOLS_SERVER_NAME, migrateLegacyGitToolsKey } from '../shared/first-party.js'
import { toolServerRegistry } from './tool-servers/registry.js'
import { resolveHostText } from '../shared/app-plugins/localized-text.js'
import { firstPartyRegistry } from './sdk-tools/registry.js'
import { config as defaultConfig } from './config.js'
import type { McpConfigStore } from './mcp-config.js'
import type { GlobalSessionEvent, Session, SessionInfo, FirstPartyToolServerStatus } from './session-types.js'
import type { ProviderCapabilities, ProviderSessionHandle } from './providers/types.js'
import { createLogger } from './log.js'

const log = createLogger('mcp-manager')

/** Outcome of an attach/detach on the calling session. `alreadyAttached` is
 *  the session's membership state BEFORE the operation: attach no-ops when it
 *  was already true, detach no-ops when it was already false. */
export interface McpAttachResult {
  alreadyAttached: boolean
  added: string[]
  removed: string[]
  errors: Record<string, string>
}

/** Callbacks the MCP manager needs from its owner (SessionManager). Kept
 *  minimal and generic (no SessionManager import) so this module stays
 *  independently testable, same convention as HealthMonitorDeps. */
export interface McpManagerDeps {
  /** Resolve a session by id, requiring it to be alive (running Query). */
  requireLive(id: string): Session
  /** Resolve a session by id without any liveness requirement. */
  require(id: string): Session
  /** Bind + capability-gate + error-wrap a provider handle method. */
  requireHandleMethod<T extends (...args: never[]) => unknown>(
    s: Session,
    method: keyof ProviderSessionHandle,
    action: string,
    capability?: keyof ProviderCapabilities,
    opts?: ControlWrapOpts,
  ): T
  /** Persist session metadata without a global broadcast. */
  writeStore(s: Session): void
  /** Broadcast a global session event (used after a live MCP mutation so
   *  the sidebar's "available tools" projection stays in sync). */
  broadcastGlobal(ev: GlobalSessionEvent): void
  /** Project a live session into its public SessionInfo shape. */
  info(s: Session): SessionInfo
  /** Persist + broadcast (used by setFirstPartyTool's dormant-session path). */
  persist(s: Session): void
  /** All sessions known to the manager (running + dormant), for tool-server
   *  registry refresh. */
  listSessions(): Session[]
  /** Global MCP config store (undefined when no persistence configured). */
  mcpStore?: McpConfigStore
  /** Time an SDK control round-trip, logging slow (>=1s) calls and
   *  wrapping a plain failure into a semantic 502. Same wrapper
   *  SessionManager uses for every other SDK control call. */
  timeSdkControl<T>(id: string, label: string, fn: () => Promise<T>): Promise<T>
}

export class SessionMcpManager {
  constructor(private deps: McpManagerDeps) {}

  async mcpServerStatus(id: string) {
    const s = this.deps.requireLive(id)
    const fn = this.deps.requireHandleMethod<() => Promise<unknown>>(
      s,
      'mcpServerStatus',
      'MCP status',
      'supportsMcp',
    )
    // Deliberately NO classify here: a failed mcp-status READ means the
    // session's own CLI subprocess died or wedged ("MCP status failed:
    // Connection closed"), not an individual MCP server — the server-process
    // taxonomy would hand out nonsense advice for that case. Per-server
    // failures are reported inside the status payload's `error` fields.
    return this.deps.timeSdkControl(id, 'mcpServerStatus', fn)
  }

  /** Read one MCP Apps (SEP-1865) `ui://` resource through the CLI's MCP
   *  connection (SDK Query.readMcpResource). HTTP-shape validation lives in
   *  the route; this is the thin capability-gated delegation, mirroring
   *  mcpServerStatus above (same no-classify reasoning: a failure here means
   *  the subprocess/connection, not a server-process taxonomy case —
   *  per-server errors arrive inside the SDK rejection). */
  async readMcpAppResource(id: string, serverName: string, uri: string): Promise<unknown> {
    const s = this.deps.requireLive(id)
    const fn = this.deps.requireHandleMethod<
      (serverName: string, uri: string) => Promise<unknown>
    >(s, 'readMcpResource', 'MCP resource read', 'supportsMcp')
    return this.deps.timeSdkControl(id, 'readMcpResource', fn.bind(null, serverName, uri))
  }

  async reconnectMcpServer(id: string, serverName: string): Promise<void> {
    // Mutations keep { classify: true } despite an irreducible ambiguity: a
    // 'Connection closed' here can mean the MCP server died OR the session's
    // own CLI subprocess died, and the two are indistinguishable host-side.
    // Mutations still opt in because the MCP-server cause is the common case
    // for a live session (the card disables these actions once
    // session.terminated), and the classifier's hint names the
    // possibilities rather than asserting one.
    const s = this.deps.requireLive(id)
    await this.deps.requireHandleMethod<(name: string) => Promise<void>>(
      s,
      'reconnectMcpServer',
      'MCP reconnect',
      'supportsMcp',
      { classify: true },
    )(serverName)
  }

  async toggleMcpServer(id: string, serverName: string, enabled: boolean): Promise<void> {
    const s = this.deps.requireLive(id)
    await this.deps.requireHandleMethod<(name: string, enabled: boolean) => Promise<void>>(
      s,
      'toggleMcpServer',
      'MCP toggle',
      'supportsMcp',
      { classify: true },
    )(serverName, enabled)
  }

  /** Add/remove MCP servers on a live session via the SDK's setMcpServers API.
   *  `stampNames: false` leaves `mcpServerNames` untouched so a session that
   *  inherits the global enabled set is not pinned to today's snapshot. */
  async setMcpServers(
    id: string,
    servers: Record<string, unknown>,
    opts?: { stampNames?: boolean },
  ) {
    const s = this.deps.requireLive(id)
    const handle = s.handle
    // Build locally first. Session-visible revision/errors are committed only
    // after the SDK accepts the replacement and the handle is still current.
    const built = this.buildFirstPartyServers(servers, s)
    const result = await this.deps.requireHandleMethod<(servers: Record<string, unknown>) => Promise<McpSetServersResult>>(
      s,
      'setMcpServers',
      'dynamic MCP servers',
      'supportsMcp',
      { classify: true },
    )(built.servers ?? servers)

    const current = this.deps.requireLive(id)
    if (current !== s || s.handle !== handle) {
      throw new HttpError(409, `session ${id} changed while updating MCP servers`)
    }

    for (const name of built.injectedNames) {
      const message = result.errors[name]
      if (message !== undefined) built.errors[name] = message
    }
    s.firstPartyRevision = randomUUID()
    s.firstPartyErrors = Object.keys(built.errors).length > 0 ? built.errors : undefined

    // Update the tracked MCP server names + the runtime dynamic map so the
    // client's "available" computation stays in sync and an immediate
    // first-party toggle can re-run injection. Both keep the user-configured
    // set (pre-injection) — first-party servers are surfaced separately.
    if (opts?.stampNames !== false) s.mcpServerNames = Object.keys(servers)
    s.dynamicMcpServers = servers
    this.deps.writeStore(s)
    this.deps.broadcastGlobal({ kind: 'update', session: this.deps.info(s) })

    return result
  }

  /** Attach one globally configured MCP server to the calling session. An
   *  inheriting session (`mcpServerNames === undefined`) stays inheriting —
   *  the attach only reaches the live SDK set, never the pinned list. */
  async attachGlobalMcpServer(id: string, name: string): Promise<McpAttachResult> {
    return this.applyGlobalMembershipPlan(id, name, planAttachGlobalMcpServer, 'attach')
  }

  /** Detach one globally configured MCP server from the calling session,
   *  leaving every other server (global or inline) connected. */
  async detachGlobalMcpServer(id: string, name: string): Promise<McpAttachResult> {
    return this.applyGlobalMembershipPlan(id, name, planDetachGlobalMcpServer, 'detach')
  }

  /** Shared attach/detach body: plan the session's next set from its current
   *  names, preserve inline (session-only) entries, then re-apply through
   *  setMcpServers. A no-op when the session already has the desired state. */
  private async applyGlobalMembershipPlan(
    id: string,
    name: string,
    plan: (input: AttachPlanInput) => AttachPlan,
    action: 'attach' | 'detach',
  ): Promise<McpAttachResult> {
    const s = this.deps.requireLive(id)
    const dynamic = s.dynamicMcpServers ?? {}
    const next = plan({
      sessionNames: s.mcpServerNames,
      runtimeNames: Object.keys(dynamic),
      globalEnabledNames: Object.keys(this.deps.mcpStore?.toSdkConfig() ?? {}),
      name,
    })
    // attach is idempotent once live; detach is a no-op when nothing is live.
    const alreadySatisfied = action === 'attach' ? next.alreadyAttached : !next.alreadyAttached
    if (alreadySatisfied) {
      return { alreadyAttached: next.alreadyAttached, added: [], removed: [], errors: {} }
    }

    // Inline = dynamic entries that are NOT defined in the global store; they
    // must survive the replace-semantics setMcpServers call. Without a store
    // every dynamic entry is inline. The plan's target is excluded even when
    // the store no longer defines it (remove, or a disabled record the
    // caller wants gone): re-carrying it as inline would undo the detach.
    const inline: Record<string, unknown> = {}
    for (const [n, cfg] of Object.entries(dynamic)) {
      if (n !== name && !this.deps.mcpStore?.get(n)) inline[n] = cfg
    }

    const merged = await this.mergeMcpServersAsync(next.names, inline)
    const result = await this.setMcpServers(id, merged ?? {}, { stampNames: next.stampNames })
    return {
      alreadyAttached: next.alreadyAttached,
      added: result.added,
      removed: result.removed,
      errors: result.errors,
    }
  }

  /** Pin (or clear, mode:null) a per-MCP-server permission-mode override on a
   *  live session (SDK Query.setMcpPermissionModeOverride — tighten-only:
   *  'default' | 'auto' | null). Resolves `{ warning? }`; the warning is
   *  informational (server-name typo detection) and is forwarded to the client.
   *  NOTE: the override is per-process and the SDK does not report the pinned
   *  value back, so it is NOT persisted — a resume/reconnect starts clean. */
  async setMcpPermissionModeOverride(
    id: string,
    serverName: string,
    mode: 'default' | 'auto' | null,
  ): Promise<{ warning?: string }> {
    const s = this.deps.requireLive(id)
    return this.deps.requireHandleMethod<(n: string, m: 'default' | 'auto' | null) => Promise<{ warning?: string }>>(
      s,
      'setMcpPermissionModeOverride',
      'MCP permission mode',
      'supportsMcp',
      { classify: true },
    )(serverName, mode)
  }

  /** Effective first-party server enabled state: per-session override (null =
   *  inherit), legacy session `appToolsGit`, global structured config, legacy
   *  global `appToolsGit`, then the server's own default. */
  firstPartyEnabled(s: Session, name: string): boolean {
    let so = s.firstPartyTools?.[name]
    // Live-map fallback for an unmigrated pre-rename key (create body or a
    // stale writer). Persistence coerceMeta also migrates on reload.
    if (name === APP_TOOLS_SERVER_NAME && so === undefined) {
      so = s.firstPartyTools?.[LEGACY_GIT_TOOLS_SERVER_NAME]
    }
    if (so !== undefined && so !== null) return so
    if (name === APP_TOOLS_SERVER_NAME && s.appToolsGit !== undefined) return s.appToolsGit
    const go = defaultConfig.firstPartyTools?.[name]?.enabled
    if (go !== undefined) return go
    if (name === APP_TOOLS_SERVER_NAME && defaultConfig.appToolsGit !== undefined) return defaultConfig.appToolsGit
    return (toolServerRegistry.get(name) ?? firstPartyRegistry.get(name))?.defaultEnabled ?? false
  }

  /** Build first-party servers and collect their errors without mutating the
   *  session. Live setMcpServers uses this staging step so a rejected or stale
   *  SDK update cannot publish an injection that never became active. */
  private buildFirstPartyServers(
    servers: Record<string, unknown> | undefined,
    s: Session,
  ): { servers: Record<string, unknown> | undefined; errors: Record<string, string>; injectedNames: string[] } {
    const errors: Record<string, string> = {}
    const injected = toolServerRegistry.injectAll(
      s.cwd ?? null,
      s.id,
      (name) => this.firstPartyEnabled(s, name),
      (name, message) => {
        errors[name] = message
        log.error(`[session ${s.id}] tool server ${name} build failed: ${message}`)
      },
    )
    // Internal config tools still use the legacy per-session builder until
    // their migration lands. They share the same collision rules.
    const legacy = firstPartyRegistry.injectAll(
      s.cwd ?? null,
      (name) => this.firstPartyEnabled(s, name),
      (name, message) => {
        errors[name] = message
        log.error(`[session ${s.id}] first-party server ${name} build failed: ${message}`)
      },
      { sessionId: s.id },
    )
    const merged: Record<string, unknown> = {}
    for (const [name, server] of Object.entries(legacy ?? {})) merged[name] = server
    for (const [name, server] of Object.entries(injected ?? {})) {
      if (Object.prototype.hasOwnProperty.call(merged, name)) {
        const message = `tool server '${name}' is already provided by another internal source; not injected`
        errors[name] = message
        log.error(`[session ${s.id}] ${message}`)
        continue
      }
      merged[name] = server
    }
    // A user-configured MCP server with the same id wins the namespace; never
    // silently shadow it with an in-process provider.
    for (const name of Object.keys(merged)) {
      if (servers && Object.prototype.hasOwnProperty.call(servers, name)) {
        delete merged[name]
        const message = `tool server '${name}' conflicts with a configured MCP server; not injected`
        errors[name] = message
        log.error(`[session ${s.id}] ${message}`)
      }
    }
    return {
      servers: Object.keys(merged).length > 0 ? { ...(servers ?? {}), ...merged } : servers,
      errors,
      injectedNames: Object.keys(merged),
    }
  }

  /** Spawn-time injection: the session has no live SDK set yet, so the fresh
   *  build result can be committed immediately. */
  injectAll(
    servers: Record<string, unknown> | undefined,
    s: Session,
  ): Record<string, unknown> | undefined {
    const built = this.buildFirstPartyServers(servers, s)
    s.firstPartyRevision = randomUUID()
    s.firstPartyErrors = Object.keys(built.errors).length > 0 ? built.errors : undefined
    return built.servers
  }

  /** Status of each registered first-party server for a session (independent
   *  of the SDK's mcpServerStatus, which is unreliable for in-process
   *  servers). `injected` = would be injected under the current effective
   *  state; `error` = last build/registration failure. Each entry also
   *  embeds the server's static tool definitions (the registry's listToolDefs
   *  output for that server) so one fetch paints status AND the tool list. */
  toolServerStatus(id: string, opts?: { includeTools?: boolean }): FirstPartyToolServerStatus[] {
    const s = this.deps.require(id)
    const toolDefs = opts?.includeTools === false
      ? null
      : new Map(toolServerRegistry.listToolDefs().map((info) => [info.id, info]))
    const out: FirstPartyToolServerStatus[] = []
    for (const server of toolServerRegistry.list()) {
      if (!server.active) continue
      const enabled = this.firstPartyEnabled(s, server.serverId)
      const hasCwd = !!s.cwd
      const injected = enabled && (!server.requiresCwd || hasCwd)
      out.push({
        name: server.serverId,
        description: resolveHostText(server.description ?? server.title),
        enabled,
        injected,
        requiresCwd: server.requiresCwd,
        hasCwd,
        tools: (toolDefs?.get(server.serverId)?.tools ?? []).map((tool) => ({
          name: tool.name,
          description: tool.description,
          readOnly: tool.readOnly,
        })),
        error: s.firstPartyErrors?.[server.serverId],
      })
    }
    const legacyDefs = opts?.includeTools === false
      ? null
      : new Map(firstPartyRegistry.listToolDefs().map((info) => [info.name, info]))
    for (const server of firstPartyRegistry.list()) {
      const enabled = this.firstPartyEnabled(s, server.name)
      const hasCwd = !!s.cwd
      const injected = enabled && (!server.requiresCwd || hasCwd)
      out.push({
        name: server.name,
        description: server.description,
        enabled,
        injected,
        requiresCwd: server.requiresCwd,
        hasCwd,
        tools: legacyDefs?.get(server.name)?.tools ?? [],
        error: s.firstPartyErrors?.[server.name],
      })
    }
    return out
  }

  /** Set a per-session first-party tool server override. `enabled: null`
   *  clears the override so the session re-inherits the global default.
   *  IMMEDIATE on live sessions: after persisting the override, re-runs the
   *  injection path (setMcpServers with the stored user map) so the SDK picks
   *  up the change now, not at the next spawn. If the re-injection's SDK call
   *  fails, the override is reverted and the error rethrown (never leave the
   *  UI showing a state the session isn't actually in). Dormant sessions just
   *  persist the override — it applies at the next spawn. */
  async setFirstPartyTool(id: string, name: string, enabled: boolean | null): Promise<SessionInfo> {
    const s = this.deps.require(id)
    const handle = s.handle
    // Normalize the pre-rename server name so a stale caller cannot store a
    // pin under a key firstPartyEnabled only reads as a fallback.
    const server = name === LEGACY_GIT_TOOLS_SERVER_NAME ? APP_TOOLS_SERVER_NAME : name
    // Snapshot the raw map (including any unmigrated legacy key) so a failed
    // live re-injection restores the exact prior state; operate on a migrated
    // copy so the pin lands under the canonical key.
    const original = s.firstPartyTools
    const originalAppToolsGit = s.appToolsGit
    const migrated = migrateLegacyGitToolsKey(original) ?? {}
    const next: Record<string, boolean | null> = { ...migrated }
    if (enabled === null) delete next[server]
    else next[server] = enabled
    s.firstPartyTools = Object.keys(next).length > 0 ? next : undefined
    // Keep the legacy appToolsGit surface coherent for the git-tools entry.
    if (server === APP_TOOLS_SERVER_NAME) s.appToolsGit = enabled ?? undefined
    s.lastActivityAt = Date.now()

    if (s.running) {
      try {
        await this.setMcpServers(id, s.dynamicMcpServers ?? {})
      } catch (err) {
        // Revert only while the failed request still owns the live handle;
        // a respawn may already have applied the new override successfully.
        if (s.handle === handle) {
          s.firstPartyTools = original
          if (server === APP_TOOLS_SERVER_NAME) s.appToolsGit = originalAppToolsGit
          this.deps.broadcastGlobal({ kind: 'update', session: this.deps.info(s) })
        }
        throw err
      }
    } else {
      s.firstPartyRevision = randomUUID()
      this.deps.persist(s)
    }
    return this.deps.info(s)
  }

  /** Re-inject tool servers into every live session after a provider plugin
   *  registers or disposes. Failures are logged per session and never abort
   *  the others. */
  async refreshToolServers(reason: string): Promise<void> {
    for (const s of this.deps.listSessions()) {
      if (!s.running) continue
      try {
        await this.setMcpServers(s.id, s.dynamicMcpServers ?? {}, { stampNames: false })
      } catch (err) {
        log.warn(`[session ${s.id}] tool server refresh after ${reason} failed: ${(err as Error).message}`)
      }
    }
  }

  /** Merge global MCP configs with session-specific overrides.
   *  enabledGlobal: names of global servers the user selected.
   *  sessionMcp: session-specific overrides (win on name collision).
   *  Returns undefined if the merged result is empty. */
  mergeMcpServers(
    enabledGlobal?: string[],
    sessionMcp?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    const global = this.deps.mcpStore?.toSdkConfig() ?? {}
    const result: Record<string, unknown> = {}

    // Add explicitly-requested global servers. The parameter is typed
    // `string[]` and the HTTP routes validate it via `validateStringArray`
    // before calling, so no runtime Array.isArray / typeof guard is needed
    // here — the type system is the single boundary.
    //
    // An explicit request overrides the global `enabled` flag: a globally
    // disabled server is "off by default" (not pre-checked in the new-session
    // dialog) but the user can still opt into it per session by checking its
    // box. `toSdkConfig` skips disabled servers, so for names not present
    // there we fall back to `getSdkServerConfig`, which ignores `enabled`.
    // Unknown names resolve to nothing and are silently dropped.
    if (enabledGlobal) {
      for (const name of enabledGlobal) {
        const cfg = global[name] ?? this.deps.mcpStore?.getSdkServerConfig(name)
        if (cfg) result[name] = cfg
      }
    }

    // Session overrides replace or add
    if (sessionMcp) {
      Object.assign(result, sessionMcp)
    }

    return Object.keys(result).length > 0 ? result : undefined
  }

  /** Async merge path for HTTP routes: refresh remote OAuth tokens first. */
  async mergeMcpServersAsync(
    enabledGlobal?: string[],
    sessionMcp?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.deps.mcpStore && enabledGlobal) {
      await this.deps.mcpStore.refreshOAuthTokens(enabledGlobal)
    }
    return this.mergeMcpServers(enabledGlobal, sessionMcp)
  }
}
