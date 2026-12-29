// AppPluginConfigService - configuration, permissions and mention RPC over AppPluginManager state.
// Extracted from AppPluginManager with an explicit host callback seam.

import { resolve as resolvePath } from 'node:path'
import { HttpError } from '../errors.js'
import { createLogger } from '../log.js'
import { AppPluginStore } from './app-plugin-store.js'
import { ConfigurationStore } from './configuration-store.js'
import { ContributionRegistry } from './contribution-registry.js'
import { InProcessRuntimePool } from './runtime-v2/pool.js'
import { PluginRuntimeError } from './runtime-v2/types.js'
import { diffPermissions, normalisePermissions, type PermissionSpec } from '../../shared/app-plugins/permissions.js'
import type { AppPluginClientInfo, AppPluginRecord, PluginRuntimeState } from '../../shared/app-plugins/runtime-state.js'
import type { ResolvedPluginContributions } from '../../shared/app-plugins/contributions.js'
import type { PluginCommandErrorCode } from '../../shared/app-plugins/command-result.js'
import type { MentionsCandidatesParams, MentionsResolveParams } from '../../shared/app-plugins/rpc-protocol.js'
import type { PluginMentionSourceContribution } from '../../shared/app-plugins/mention-sources.js'
import type { PluginMentionHost } from '../plugin-mentions.js'

const log = createLogger('app-plugins')

export interface AppPluginConfigHost {
  stateDir: string
  disabled: boolean
  store: AppPluginStore
  pmV2: InProcessRuntimePool
  contributions: ContributionRegistry
  guardEnabled(): void
  requireRecord(id: string): AppPluginRecord
  usableRecord(id: string): AppPluginRecord
  resolveContributions(record: AppPluginRecord): ResolvedPluginContributions | null
  declaredPermissions(record: AppPluginRecord): AppPluginClientInfo['declaredPermissions']
  transition(record: AppPluginRecord, to: PluginRuntimeState, lastError?: string): AppPluginRecord
  maybeRegisterContributions(record: AppPluginRecord): void
  refreshSnapshot(): void
  broadcastChanged(record: AppPluginRecord): void
  cancelPluginCommands(id: string, code: PluginCommandErrorCode): void
  deactivateRuntime(id: string, reason: 'disable' | 'uninstall' | 'shutdown' | 'reload'): Promise<void>
  activateRuntime(record: AppPluginRecord): Promise<void>
  runHostOperation<T>(operation: () => Promise<T>): Promise<T>
}

export class AppPluginConfigService {
  private readonly configStores = new Map<string, ConfigurationStore>()

  constructor(private readonly host: AppPluginConfigHost) {}

  // ── Configuration (Stage B2) ───────────────────────────────────────

  private configStoreFor(id: string): ConfigurationStore {
    let s = this.configStores.get(id)
    if (!s) {
      s = new ConfigurationStore(id, resolvePath(this.host.stateDir, 'app-plugins', 'data', id))
      this.configStores.set(id, s)
    }
    return s
  }

  async getConfiguration(id: string): Promise<Record<string, unknown>> {
    this.host.guardEnabled()
    const record = this.host.requireRecord(id)
    const props = this.host.resolveContributions(record)?.configuration.properties ?? []
    return this.configStoreFor(id).get(props)
  }

  async putConfiguration(id: string, values: Record<string, unknown>): Promise<void> {
    return this.host.runHostOperation(() => this.putConfigurationInternal(id, values))
  }

  private async putConfigurationInternal(id: string, values: Record<string, unknown>): Promise<void> {
    this.host.guardEnabled()
    const record = this.host.requireRecord(id)
    const props = this.host.resolveContributions(record)?.configuration.properties ?? []
    const { errors, changed } = await this.configStoreFor(id).set(props, values)
    if (errors.length > 0) throw new HttpError(400, `invalid configuration: ${errors.join('; ')}`)
    // A no-op PUT (the incoming values leave the stored config identical) must
    // not tear down and respawn the subprocess — there is nothing new for it to
    // pick up. The stored config is the source of truth for the next activation,
    // so the running service already has these values.
    if (!changed) return
    // Apply the new config to a running service immediately: reload (deactivate
    // → fresh activate) so it sees the new values without a manual disable/
    // enable. `waitForActive` covers a save landing while `enable()` is still
    // activating (get() returns undefined mid-activation). The record is
    // re-read AFTER the deactivate and only re-activated if still enabled.
    const running = this.host.pmV2.get(id) ?? (await this.host.pmV2.waitForActive(id))
    if (running) {
      // Cancel in-flight commands with a typed code so a reload that tears the
      // subprocess down doesn't surface as a misleading `plugin-crashed`.
      this.host.cancelPluginCommands(id, 'command-cancelled')
      await this.host.deactivateRuntime(id, 'reload')
      const live = this.host.store.get(id)
      if (live?.enabled) {
        try {
          await this.host.activateRuntime(live)
        } catch (err) {
          log.warn(`[${id}] reload after configuration change failed: ${(err as Error).message}`)
        }
      }
    }
  }

  getPermissions(id: string): { declared: AppPluginClientInfo['declaredPermissions']; granted: AppPluginClientInfo['grantedPermissions'] } {
    const record = this.host.requireRecord(id)
    return { declared: this.host.declaredPermissions(record), granted: record.grantedPermissions }
  }

  async setPermissions(id: string, granted: PermissionSpec[]): Promise<void> {
    return this.host.runHostOperation(() => this.setPermissionsInternal(id, granted))
  }

  private async setPermissionsInternal(id: string, granted: PermissionSpec[]): Promise<void> {
    this.host.guardEnabled()
    const record = this.host.requireRecord(id)
    // Re-normalise the incoming grant so a hand-crafted or stale payload
    // (unknown permissions, malformed hosts) is cleaned before it's stored —
    // the registry file is hand-editable, and consent should only ever
    // honour well-formed permissions the host recognises.
    const { permissions } = normalisePermissions(granted)
    // Clear the consent gate once the new grant covers the manifest. A
    // disabled plugin goes to `disabled` (not `inactive`, which would imply
    // enabled); this also clears the shared `pendingConsent` derived from the
    // record, so the other host stops showing the prompt.
    const declared = this.host.declaredPermissions(record)
    const stillEscalated = diffPermissions(permissions, declared).isEscalation
    const next =
      record.runtimeState === 'permission-required' && !stillEscalated
        ? this.host.transition(
            { ...record, grantedPermissions: permissions },
            record.enabled ? 'inactive' : 'disabled',
            undefined,
          )
        : { ...record, grantedPermissions: permissions }
    this.host.store.upsert(next)
    await this.host.store.flush()
    this.host.maybeRegisterContributions(next)
    // Push the new grants to the live in-process runtime so Host API checks
    // see them immediately (no re-activate needed).
    this.host.pmV2.refreshGrants(id, permissions)
    this.host.refreshSnapshot()
    this.host.broadcastChanged(next)
  }


  /** Declared mention sources of every ENABLED plugin (phase 5.3), prefix-
   *  unique and ordered. Empty when plugins are disabled entirely. */
  mentionSources(): Array<PluginMentionSourceContribution & { pluginId: string }> {
    if (this.host.disabled) return []
    return this.host.contributions.mentionSources()
  }

  /** The narrow surface the mention pipeline is wired to (phase 5.3). Exists so
   *  the router never holds a reference to the whole manager, and so tests can
   *  hand the same object to the pipeline they exercise. */
  mentionHost(): PluginMentionHost {
    return {
      sources: () => this.mentionSources(),
      candidates: (pluginId, params, signal) => this.mentionCandidates(pluginId, params, signal),
      resolve: (pluginId, params, signal) => this.mentionResolve(pluginId, params, signal),
    }
  }

  /** Candidates for one declared mention source. Same runtime-state guards as
   *  a command invocation, but no invocation registry: a candidate list is a
   *  read, it never mutates a session and never blocks a rebuild.
   *
   *  Errors are normalised to this module's typed `HttpError`, but fail-open
   *  stays the CALLER's job: both the route (empty menu) and the send pipeline
   *  (token stays literal) already swallow them. */
  async mentionCandidates(pluginId: string, params: MentionsCandidatesParams, signal?: AbortSignal): Promise<unknown> {
    const record = this.host.usableRecord(pluginId)
    try {
      const runtime = await this.host.pmV2.ensureActive(record)
      return await runtime.mentionCandidates(params.sourceId, params, signal)
    } catch (err) {
      throw mapMentionError(err)
    }
  }

  /** Resolved text for one mention token. Fail-open is the CALLER's job (a
   *  thrown error must leave the token literal), so this only translates the
   *  runtime state into typed errors. */
  async mentionResolve(pluginId: string, params: MentionsResolveParams, signal?: AbortSignal): Promise<unknown> {
    const record = this.host.usableRecord(pluginId)
    try {
      const runtime = await this.host.pmV2.ensureActive(record)
      return await runtime.mentionResolve(params.sourceId, params, signal)
    } catch (err) {
      throw mapMentionError(err)
    }
  }

}

function mapMentionError(err: unknown): HttpError {
  const msg = err instanceof Error ? err.message : String(err)
  if (err instanceof PluginRuntimeError) {
    if (err.code === 'timeout') return new HttpError(504, msg)
    if (err.code === 'not-active' || err.code === 'no-activate') return new HttpError(503, msg)
  }
  if (/permission denied/i.test(msg)) return new HttpError(403, msg)
  return new HttpError(502, msg)
}
