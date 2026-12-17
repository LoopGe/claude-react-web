// Host-managed MCP servers registered by connector plugins.
//
// The registry sits beside the user's McpConfigStore (it never writes
// mcp-config.json). It owns the live StoredMcpServer view of each registered
// server, persists only OAuth state through ManagedMcpStore, exposes a
// `toSdkConfig()` + `authFor()` pair for the native provider, and tracks a
// host-level connection status for the connector account UI.
//
// Session wiring: a core session-contribution source (created in bootstrap)
// publishes `toSdkConfig()`, so every native session hot-composes the managed
// servers through the existing contribution path. Only servers that are
// usable without OAuth, or that already hold a token, are exposed — a
// not-yet-connected server does not spray failed connection attempts into
// every session.

import type {
  McpOAuthProviderOptions,
  StoredMcpServer,
  StoredMcpOAuthState,
  StartMcpOAuthResult,
  TestConnectionResult,
} from '../mcp-config.js'
import {
  createMcpOAuthProvider,
  finishMcpOAuth,
  refreshMcpOAuth,
  startMcpOAuth,
  testMcpConnection,
} from '../mcp-config.js'
import type { McpConfigStore } from '../mcp-config.js'
import type {
  ManagedMcpServerEntry,
  ManagedMcpServerHandle,
  ManagedMcpServerStatus,
} from '../../shared/app-plugins/connector.js'
import { isValidManagedMcpServerName } from '../../shared/app-plugins/connector.js'
import { toolServerRegistry, type ToolServerRegistry } from '../tool-servers/registry.js'
import { managedMcpCredentialKey, ManagedMcpStore } from './managed-store.js'
import { createLogger } from '../log.js'

const log = createLogger('managed-mcp')

export type ManagedMcpChangeReason = 'registered' | 'unregistered' | 'status' | 'authorized' | 'signed-out'

export interface ManagedMcpChange {
  server: string
  reason: ManagedMcpChangeReason
  status: ManagedMcpServerStatus
  previousStatus?: ManagedMcpServerStatus
}

export interface ManagedMcpRegistryOptions {
  store: ManagedMcpStore
  /** The user's MCP store: a managed server may never shadow a user server. */
  userStore?: Pick<McpConfigStore, 'get'>
  /** Defaults to the process-wide tool server registry. */
  toolServers?: Pick<ToolServerRegistry, 'get'>
  now?: () => number
}

interface Registration {
  entry: ManagedMcpServerEntry
  ownerPluginId: string
  credentialKey: string
  stored: StoredMcpServer
  status: ManagedMcpServerStatus
  error?: string
  probing: Promise<void> | null
  listeners: Set<() => void>
  token: symbol
  disposed: boolean
}

type SdkServerConfig = { type: 'http' | 'sse'; url: string; headers?: Record<string, string> }

export class ManagedMcpRegistry {
  private readonly store: ManagedMcpStore
  private readonly userStore?: Pick<McpConfigStore, 'get'>
  private readonly toolServers: Pick<ToolServerRegistry, 'get'>
  private readonly now: () => number
  private readonly regs = new Map<string, Registration>()
  private readonly listeners = new Set<(change: ManagedMcpChange) => void>()

  constructor(opts: ManagedMcpRegistryOptions) {
    this.store = opts.store
    this.userStore = opts.userStore ?? undefined
    this.toolServers = opts.toolServers ?? toolServerRegistry
    this.now = opts.now ?? Date.now
  }

  /** Register a managed server for one plugin activation. Throws on a bad
   *  name, invalid transport, or collision with a user server, another
   *  managed server, an in-process tool server, or an in-use credential key. */
  register(entry: ManagedMcpServerEntry, ownerPluginId: string): ManagedMcpServerHandle {
    validateEntry(entry)
    const server = entry.server
    if (this.regs.has(server)) {
      throw new Error(`managed MCP server '${server}' is already registered`)
    }
    if (this.userStore?.get(server)) {
      throw new Error(`managed MCP server '${server}' conflicts with a configured MCP server`)
    }
    if (this.toolServers.get(server)) {
      throw new Error(`managed MCP server '${server}' conflicts with an in-process tool server`)
    }
    const credentialKey = entry.oauth?.credentialKey?.trim() || managedMcpCredentialKey(server)
    for (const other of this.regs.values()) {
      if (other.credentialKey === credentialKey) {
        throw new Error(`managed MCP server '${server}' reuses credential key '${credentialKey}' already held by '${other.entry.server}'`)
      }
    }

    const existing = this.store.get(credentialKey)
    const oauth: StoredMcpOAuthState | undefined = existing?.oauth
      ? structuredClone(existing.oauth)
      : entry.oauth
        ? {}
        : undefined
    const now = this.now()
    const stored: StoredMcpServer = {
      name: server,
      type: entry.transport.type,
      url: entry.transport.url,
      ...(entry.headers && Object.keys(entry.headers).length > 0 ? { headers: { ...entry.headers } } : {}),
      ...(oauth ? { oauth } : {}),
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
    const initialStatus: ManagedMcpServerStatus =
      entry.oauth && !hasToken(stored) ? 'needs-auth' : 'pending'
    const reg: Registration = {
      entry: { ...entry, oauth: entry.oauth ? { ...entry.oauth } : undefined, transport: { ...entry.transport } },
      ownerPluginId,
      credentialKey,
      stored,
      status: initialStatus,
      probing: null,
      listeners: new Set(),
      token: Symbol('managed-mcp-registration'),
      disposed: false,
    }
    this.regs.set(server, reg)
    this.emit({ server, reason: 'registered', status: initialStatus })
    if (initialStatus === 'pending') {
      void this.ensureProbe(reg, true).catch((err) => {
        log.warn(`[${server}] initial MCP probe failed: ${(err as Error).message}`)
      })
    }
    return this.createHandle(reg)
  }

  private createHandle(reg: Registration): ManagedMcpServerHandle {
    const server = reg.entry.server
    return {
      serverName: server,
      snapshot: () => ({ status: reg.status, ...(reg.error !== undefined ? { error: reg.error } : {}) }),
      observe: (listener) => {
        if (reg.disposed) return () => {}
        reg.listeners.add(listener)
        return () => { reg.listeners.delete(listener) }
      },
      check: () => this.check(server),
      retry: () => this.retry(server),
      dispose: () => this.unregister(server, reg.token),
    }
  }

  /** Remove a registration (idempotent). With `token`, only that registration
   *  is removed — a stale handle can never unregister a newer one. */
  unregister(server: string, token?: symbol): void {
    const reg = this.regs.get(server)
    if (!reg) return
    if (token !== undefined && reg.token !== token) return
    reg.disposed = true
    this.regs.delete(server)
    reg.listeners.clear()
    this.emit({ server, reason: 'unregistered', status: 'disabled', previousStatus: reg.status })
  }

  get(server: string): boolean {
    return this.regs.has(server)
  }

  status(server: string): ManagedMcpServerStatus | undefined {
    return this.regs.get(server)?.status
  }

  error(server: string): string | undefined {
    return this.regs.get(server)?.error
  }

  /** All registered servers as plugin-facing handles (used by tests / diagnostics). */
  list(): Array<{ server: string; ownerPluginId: string; status: ManagedMcpServerStatus }> {
    return [...this.regs.values()].map((reg) => ({
      server: reg.entry.server,
      ownerPluginId: reg.ownerPluginId,
      status: reg.status,
    }))
  }

  /** Subscribe to registry changes (registration, status, OAuth outcomes). */
  subscribe(listener: (change: ManagedMcpChange) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Observe one server's status changes (no-op when it is not registered). */
  observeServer(server: string, listener: () => void): () => void {
    const reg = this.regs.get(server)
    if (!reg) return () => {}
    reg.listeners.add(listener)
    return () => { reg.listeners.delete(listener) }
  }

  /** SDK configs for the session contribution source. Excludes servers that
   *  require OAuth but have no stored token yet; tokens themselves never ride
   *  in the config (the native connection authenticates through authFor). */
  toSdkConfig(): Record<string, SdkServerConfig> {
    const out: Record<string, SdkServerConfig> = {}
    for (const reg of this.regs.values()) {
      if (reg.entry.oauth && !hasToken(reg.stored)) continue
      const cfg: SdkServerConfig = {
        type: reg.entry.transport.type,
        url: reg.entry.transport.url,
      }
      if (reg.stored.headers && Object.keys(reg.stored.headers).length > 0) {
        cfg.headers = { ...reg.stored.headers }
      }
      out[reg.entry.server] = cfg
    }
    return out
  }

  /** OAuth provider resolver for the native provider (managed servers only). */
  authFor(server: string): ReturnType<typeof createMcpOAuthProvider> {
    const reg = this.regs.get(server)
    if (!reg || !reg.entry.oauth) return undefined
    if (!reg.stored.oauth) reg.stored.oauth = {}
    const options = oauthOptions(reg)
    return options
      ? createMcpOAuthProvider(reg.stored, () => this.persistOAuth(reg), options)
      : createMcpOAuthProvider(reg.stored, () => this.persistOAuth(reg))
  }

  /** Adopt OAuth state another host wrote to the shared credential store.
   *  Called on the 2 s settings-sync tick after the store's read-only sync;
   *  unchanged records are ignored, a new grant probes and flips status so
   *  live sessions reconnect, and a remote sign-out withdraws the server from
   *  session composition. */
  syncFromStore(): void {
    for (const reg of [...this.regs.values()]) {
      if (reg.disposed) continue
      const record = this.store.get(reg.credentialKey)
      const next = record?.oauth
        ? structuredClone(record.oauth)
        : (reg.entry.oauth ? {} : undefined)
      if (next === undefined) continue
      if (JSON.stringify(reg.stored.oauth) === JSON.stringify(next)) continue
      if (next) reg.stored.oauth = next
      else reg.stored.oauth = {}
      if (reg.entry.oauth && !hasToken(reg.stored)) {
        this.setStatus(reg, 'needs-auth', undefined, 'signed-out')
        continue
      }
      void this.ensureProbe(reg, true).catch((err) => {
        log.warn(`[${reg.entry.server}] cross-host MCP sync probe failed: ${(err as Error).message}`)
      })
    }
  }

  /** Start an OAuth authorization attempt for a managed server. */
  async startAuthorization(server: string, redirectUrl: string): Promise<StartMcpOAuthResult> {
    const reg = this.require(server)
    if (!reg.entry.oauth) throw new Error(`managed MCP server '${server}' has no OAuth configuration`)
    const previousStatus = reg.status
    reg.stored.oauth ??= {}
    let result: StartMcpOAuthResult
    try {
      const options = oauthOptions(reg)
      result = options
        ? await startMcpOAuth(reg.stored, redirectUrl, options)
        : await startMcpOAuth(reg.stored, redirectUrl)
    } catch (err) {
      if (!reg.disposed) this.setStatus(reg, previousStatus, (err as Error).message)
      throw err
    }
    this.persistOAuth(reg)
    if (!reg.disposed) this.setStatus(reg, 'pending')
    return result
  }

  /** Complete an OAuth authorization attempt (callback route / tests). */
  async finishAuthorization(server: string, code: string, state: string | undefined, redirectUrl: string): Promise<void> {
    const reg = this.require(server)
    if (!reg.entry.oauth) throw new Error(`managed MCP server '${server}' has no OAuth configuration`)
    if (reg.stored.oauth?.state && state !== reg.stored.oauth.state) {
      throw new Error('Authorization state did not match. Please start auth again.')
    }
    if (!code) throw new Error('code is required')
    const effectiveRedirect = redirectUrl || reg.stored.oauth?.redirectUrl || ''
    const options = oauthOptions(reg)
    if (options) await finishMcpOAuth(reg.stored, code, effectiveRedirect, options)
    else await finishMcpOAuth(reg.stored, code, effectiveRedirect)
    this.persistOAuth(reg)
    await this.ensureProbe(reg, true)
    if (!reg.disposed) {
      this.emit({ server, reason: 'authorized', status: reg.status, previousStatus: 'pending' })
    }
  }

  /** Delete the stored token grant, keeping the dynamic client registration
   *  and discovery state so a re-connect skips re-registration. */
  async signOut(server: string): Promise<void> {
    const reg = this.require(server)
    if (reg.entry.oauth) {
      reg.stored.oauth ??= {}
      delete reg.stored.oauth.tokens
      delete reg.stored.oauth.codeVerifier
      delete reg.stored.oauth.state
      this.persistOAuth(reg)
      this.setStatus(reg, 'needs-auth', undefined, 'signed-out')
    }
  }

  /** Abort an in-flight authorization attempt: drop its state/verifier and
   *  return the server to needs-auth (no token was stored yet). */
  async abortAuthorization(server: string): Promise<void> {
    const reg = this.regs.get(server)
    if (!reg || reg.disposed) return
    if (reg.entry.oauth) {
      reg.stored.oauth ??= {}
      delete reg.stored.oauth.state
      delete reg.stored.oauth.codeVerifier
      this.persistOAuth(reg)
      this.setStatus(reg, 'needs-auth')
    }
  }

  /** Re-check one server (coalescing with an in-flight probe only for the
   *  registration's own automatic probe; an explicit check waits and re-runs). */
  async check(server: string): Promise<void> {
    const reg = this.require(server)
    await this.ensureProbe(reg, true)
  }

  async retry(server: string): Promise<void> {
    const reg = this.require(server)
    reg.error = undefined
    await this.ensureProbe(reg, true)
  }

  /** Wait for any in-flight probe (tests / shutdown diagnostics). */
  async whenSettled(server: string): Promise<void> {
    const reg = this.regs.get(server)
    if (reg?.probing) await reg.probing.catch(() => undefined)
  }

  private require(server: string): Registration {
    const reg = this.regs.get(server)
    if (!reg) throw new Error(`managed MCP server '${server}' is not registered`)
    return reg
  }

  private ensureProbe(reg: Registration, force: boolean): Promise<void> {
    if (reg.disposed) return Promise.resolve()
    if (reg.probing && !force) return reg.probing
    if (reg.probing) return reg.probing.then(() => (reg.disposed ? undefined : this.ensureProbe(reg, true)))
    const probe = this.probe(reg).finally(() => {
      if (reg.probing === probe) reg.probing = null
    })
    reg.probing = probe
    return probe
  }

  private async probe(reg: Registration): Promise<void> {
    const server = reg.entry.server
    if (reg.disposed) return
    this.setStatus(reg, 'pending')
    if (reg.entry.oauth) {
      await this.refreshIfPossible(reg)
      if (reg.disposed) return
      if (!hasToken(reg.stored)) {
        this.setStatus(reg, 'needs-auth')
        return
      }
    }
    let result: TestConnectionResult
    try {
      const options = oauthOptions(reg)
      result = await testMcpConnection(reg.stored, {
        includeTools: false,
        ...(options ? { oauthOptions: options } : {}),
      })
    } catch (err) {
      if (!reg.disposed) this.setStatus(reg, 'failed', (err as Error).message)
      return
    }
    if (reg.disposed) return
    this.persistOAuth(reg)
    const status: ManagedMcpServerStatus =
      result.status === 'connected' ? 'connected' : result.status === 'needs-auth' ? 'needs-auth' : 'failed'
    this.setStatus(reg, status, status === 'failed' ? result.error : undefined)
    if (status === 'failed') {
      log.warn(`[${server}] managed MCP connection failed: ${result.error ?? 'unknown error'}`)
    }
  }

  private async refreshIfPossible(reg: Registration): Promise<void> {
    const oauth = reg.stored.oauth
    if (!oauth?.tokens?.refresh_token) return
    if (!oauth.clientInformation && !reg.entry.oauth?.clientId) return
    try {
      const before = JSON.stringify(oauth)
      const options = oauthOptions(reg)
      if (options) await refreshMcpOAuth(reg.stored, options)
      else await refreshMcpOAuth(reg.stored)
      if (JSON.stringify(reg.stored.oauth) !== before) this.persistOAuth(reg)
    } catch (err) {
      log.warn(`[${reg.entry.server}] OAuth refresh failed: ${(err as Error).message}`)
      this.persistOAuth(reg)
    }
  }

  private persistOAuth(reg: Registration): void {
    const oauth = reg.stored.oauth ? structuredClone(reg.stored.oauth) : undefined
    const patch: Partial<{ server: string; oauth: StoredMcpOAuthState | undefined; updatedAt: number }> = {
      server: reg.entry.server,
      oauth,
      updatedAt: this.now(),
    }
    const merged = this.store.patch(reg.credentialKey, patch as never)
    if (!merged) {
      this.store.upsert({
        credentialKey: reg.credentialKey,
        server: reg.entry.server,
        ...(oauth ? { oauth } : {}),
        updatedAt: this.now(),
      })
    }
    void this.store.flush().catch((err) => {
      log.warn(`failed to flush managed MCP credentials: ${(err as Error).message}`)
    })
  }

  private setStatus(
    reg: Registration,
    status: ManagedMcpServerStatus,
    error?: string,
    reason: ManagedMcpChangeReason = 'status',
  ): void {
    const previousStatus = reg.status
    const changed = previousStatus !== status || reg.error !== error
    reg.status = status
    if (error === undefined) delete reg.error
    else reg.error = error
    if (!changed) return
    for (const listener of reg.listeners) {
      try {
        listener()
      } catch (err) {
        log.warn(`[${reg.entry.server}] status listener failed: ${(err as Error).message}`)
      }
    }
    this.emit({ server: reg.entry.server, reason, status, previousStatus })
  }

  private emit(change: ManagedMcpChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change)
      } catch (err) {
        log.warn(`managed MCP change listener failed: ${(err as Error).message}`)
      }
    }
  }
}

function hasToken(stored: StoredMcpServer): boolean {
  return !!(stored.oauth?.tokens?.access_token || stored.oauth?.tokens?.refresh_token)
}

function oauthOptions(reg: Registration): McpOAuthProviderOptions | undefined {
  const clientId = reg.entry.oauth?.clientId
  const scopes = reg.entry.oauth?.scopes
  if (clientId === undefined && scopes === undefined) return undefined
  return {
    ...(clientId !== undefined ? { clientId } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  }
}

function validateEntry(entry: ManagedMcpServerEntry): void {
  if (!entry || typeof entry !== 'object') throw new Error('managed MCP server entry is required')
  if (typeof entry.server !== 'string' || !isValidManagedMcpServerName(entry.server)) {
    throw new Error(`invalid managed MCP server name: ${JSON.stringify(entry.server)}`)
  }
  if (entry.transport?.type !== 'http' && entry.transport?.type !== 'sse') {
    throw new Error(`managed MCP server '${entry.server}' transport must be 'http' or 'sse'`)
  }
  let url: URL
  try {
    url = new URL(entry.transport.url)
  } catch {
    throw new Error(`managed MCP server '${entry.server}' has an invalid transport url`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`managed MCP server '${entry.server}' transport url must use http(s)`)
  }
  if (entry.oauth !== undefined) {
    if (!entry.oauth || typeof entry.oauth !== 'object' || Array.isArray(entry.oauth)) {
      throw new Error(`managed MCP server '${entry.server}' oauth must be an object`)
    }
    if (entry.oauth.credentialKey !== undefined && (typeof entry.oauth.credentialKey !== 'string' || !entry.oauth.credentialKey.trim())) {
      throw new Error(`managed MCP server '${entry.server}' credentialKey must be a non-empty string`)
    }
    if (entry.oauth.scopes !== undefined && (!Array.isArray(entry.oauth.scopes) || !entry.oauth.scopes.every((s) => typeof s === 'string'))) {
      throw new Error(`managed MCP server '${entry.server}' oauth.scopes must be an array of strings`)
    }
    if (entry.oauth.clientId !== undefined && (typeof entry.oauth.clientId !== 'string' || !entry.oauth.clientId.trim())) {
      throw new Error(`managed MCP server '${entry.server}' oauth.clientId must be a non-empty string`)
    }
  }
  if (entry.headers !== undefined) {
    if (!entry.headers || typeof entry.headers !== 'object' || Array.isArray(entry.headers) || !Object.values(entry.headers).every((v) => typeof v === 'string')) {
      throw new Error(`managed MCP server '${entry.server}' headers must be a string record`)
    }
  }
}
