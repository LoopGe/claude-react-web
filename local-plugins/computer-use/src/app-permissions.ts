// Per-application consent for the Computer Use plugin.
//
// Decisions live in the host's shared plugin storage (`global` scope) so the
// web and desktop hosts share them; every authorization check reads fresh
// state, which makes a revocation on the other host visible at the next check.
//
// Model (aligned with DSH's application consent):
// - "Allow for this session" records a session allow until revoked;
// - "Always allow" records a global always + a session allow (so revoking the
//   always grant later does not interrupt sessions that already have access);
// - "Deny" refuses only the current request and is not persisted;
// - "Always deny" records a global block, clears every allow and aborts
//   in-flight operations for the application;
// - revoking always allow leaves active sessions alone; "Allow asking again"
//   clears a persistent denial without granting anything.

import type { PluginApprovalRequest, PluginApprovalResult } from '@claude-react-web/plugin-api'
import { CuaHelperError } from './helper-client.js'
import type { AppIdentity } from './app-identity.js'

export const PERMISSIONS_STORAGE_KEY = 'permissions.v1'
const MAX_AUDIT_ENTRIES = 100
const SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const MAX_SESSIONS_PER_APP = 200

export interface PermissionStorage {
  get(scope: 'global', key: string): Promise<{ value: unknown } | { found: false }>
  set(
    scope: 'global',
    key: string,
    value: unknown,
  ): Promise<{ ok: true } | { ok: false; error: string; quota?: boolean }>
}

/** Per-call context handed from a tool handler to the service. */
export interface CuaCall {
  sessionId: string
  signal: AbortSignal
  approve(request: PluginApprovalRequest): Promise<PluginApprovalResult>
}

export type AccessPurpose = 'operate' | 'launch'

export interface SessionAllow {
  revision: number
  decidedAt: number
}

export interface AppRecord {
  id: string
  name: string
  executablePath?: string
  weak?: boolean
  revoked: number
  always: boolean
  alwaysDeny: boolean
  sessions: Record<string, SessionAllow>
}

export type AuditAction =
  | 'allow-session'
  | 'allow-always'
  | 'deny'
  | 'deny-always'
  | 'revoke-always'
  | 'clear-denied'
  | 'revoke-session'

export interface AuditEntry {
  ts: number
  action: AuditAction
  appId: string
  appName: string
  executablePath?: string
  sessionId?: string
}

export interface PermissionDoc {
  version: 1
  apps: Record<string, AppRecord>
  audit: AuditEntry[]
}

/** A granted access generation; live enforcement compares it with fresh state. */
export interface AccessLease {
  appId: string
  appName: string
  app: AppIdentity
  sessionId: string
  revoked: number
  sessionRevision: number
}

export interface AppGrantView {
  id: string
  name: string
  executablePath?: string
}

export interface PermissionStateView {
  allowedApps: AppGrantView[]
  blockedApps: AppGrantView[]
  persistent: boolean
  audit: AuditEntry[]
}

export interface SessionAppView extends AppGrantView {
  always: boolean
  alwaysDeny: boolean
}

export interface RevokeEvent {
  appId: string
  sessionId?: string
}

export interface AppPermissionServiceOptions {
  storage?: PermissionStorage
  now?: () => number
  log?: { warn?(message: string): void }
}

interface ActiveOperation {
  appId: string
  sessionId: string
  controller: AbortController
}

const AUDIT_ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  'allow-session',
  'allow-always',
  'deny',
  'deny-always',
  'revoke-always',
  'clear-denied',
  'revoke-session',
])

function emptyDoc(): PermissionDoc {
  return { version: 1, apps: {}, audit: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneDoc(doc: PermissionDoc): PermissionDoc {
  return JSON.parse(JSON.stringify(doc)) as PermissionDoc
}

function parseDoc(value: unknown): PermissionDoc {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.apps)) return emptyDoc()
  const doc = emptyDoc()
  for (const [id, raw] of Object.entries(value.apps)) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name.trim() === '') continue
    const sessions: Record<string, SessionAllow> = {}
    if (isRecord(raw.sessions)) {
      for (const [sessionId, entry] of Object.entries(raw.sessions)) {
        if (!isRecord(entry) || typeof entry.revision !== 'number' || !Number.isFinite(entry.revision)) continue
        sessions[sessionId] = {
          revision: Math.max(0, Math.trunc(entry.revision)),
          decidedAt: typeof entry.decidedAt === 'number' && Number.isFinite(entry.decidedAt) ? entry.decidedAt : 0,
        }
      }
    }
    const alwaysDeny = raw.alwaysDeny === true
    doc.apps[id] = {
      id,
      name: raw.name,
      ...(typeof raw.executablePath === 'string' && raw.executablePath.length > 0
        ? { executablePath: raw.executablePath }
        : {}),
      ...(raw.weak === true ? { weak: true } : {}),
      revoked: typeof raw.revoked === 'number' && Number.isFinite(raw.revoked)
        ? Math.max(0, Math.trunc(raw.revoked))
        : 0,
      always: raw.always === true && !alwaysDeny,
      alwaysDeny,
      sessions,
    }
  }
  if (Array.isArray(value.audit)) {
    for (const raw of value.audit) {
      if (!isRecord(raw)) continue
      if (typeof raw.appId !== 'string' || typeof raw.appName !== 'string') continue
      if (typeof raw.action !== 'string' || !AUDIT_ACTIONS.has(raw.action)) continue
      doc.audit.push({
        ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : 0,
        action: raw.action as AuditAction,
        appId: raw.appId,
        appName: raw.appName,
        ...(typeof raw.executablePath === 'string' && raw.executablePath.length > 0
          ? { executablePath: raw.executablePath }
          : {}),
        ...(typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? { sessionId: raw.sessionId } : {}),
      })
    }
    if (doc.audit.length > MAX_AUDIT_ENTRIES) {
      doc.audit.splice(0, doc.audit.length - MAX_AUDIT_ENTRIES)
    }
  }
  return doc
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function deniedError(name: string): CuaHelperError {
  return new CuaHelperError(
    'APP_ACCESS_DENIED',
    `User denied access to "${name}". Do not use another tool to bypass this decision.`,
  )
}

function deniedAlwaysError(name: string): CuaHelperError {
  return new CuaHelperError(
    'APP_ACCESS_DENIED',
    `User denied this and all future access to "${name}". Do not use another tool to bypass this decision.`,
  )
}

function revokedError(name: string): CuaHelperError {
  return new CuaHelperError(
    'APP_ACCESS_REVOKED',
    `Access to "${name}" was revoked. Stop using this application; ask the user again if needed.`,
  )
}

function createRecord(app: AppIdentity): AppRecord {
  return {
    id: app.id,
    name: app.name,
    ...(app.executablePath ? { executablePath: app.executablePath } : {}),
    ...(app.weak ? { weak: true } : {}),
    revoked: 0,
    always: false,
    alwaysDeny: false,
    sessions: {},
  }
}

function refreshRecordDisplay(record: AppRecord, app: AppIdentity): void {
  record.name = app.name
  if (app.executablePath) record.executablePath = app.executablePath
  else delete record.executablePath
  if (app.weak) record.weak = true
  else delete record.weak
}

function leaseApp(app: AppIdentity, record: AppRecord): AppIdentity {
  return {
    ...app,
    name: record.name,
    ...(record.executablePath !== undefined ? { executablePath: record.executablePath } : {}),
    ...(record.weak ? { weak: true } : {}),
  }
}

function leaseFrom(record: AppRecord, session: SessionAllow, sessionId: string, app: AppIdentity): AccessLease {
  return {
    appId: record.id,
    appName: record.name,
    app: leaseApp(app, record),
    sessionId,
    revoked: record.revoked,
    sessionRevision: session.revision,
  }
}

function isSessionActive(session: SessionAllow | undefined, now: number): session is SessionAllow {
  return session !== undefined && session.decidedAt >= now - SESSION_RETENTION_MS
}

function pruneSessions(record: AppRecord, now: number): void {
  const cutoff = now - SESSION_RETENTION_MS
  let kept = Object.entries(record.sessions).filter(([, session]) => session.decidedAt >= cutoff)
  if (kept.length > MAX_SESSIONS_PER_APP) {
    kept = kept.sort((a, b) => a[1].decidedAt - b[1].decidedAt).slice(-MAX_SESSIONS_PER_APP)
  }
  record.sessions = Object.fromEntries(kept)
}

function pushAudit(doc: PermissionDoc, entry: AuditEntry): void {
  doc.audit.push(entry)
  if (doc.audit.length > MAX_AUDIT_ENTRIES) {
    doc.audit.splice(0, doc.audit.length - MAX_AUDIT_ENTRIES)
  }
}

function grantView(record: AppRecord): AppGrantView {
  return {
    id: record.id,
    name: record.name,
    ...(record.executablePath !== undefined ? { executablePath: record.executablePath } : {}),
  }
}

export function buildApprovalRequest(
  app: AppIdentity,
  purpose: AccessPurpose,
  remember: boolean,
): PluginApprovalRequest {
  const launch = purpose === 'launch'
  return {
    title: launch
      ? {
          en: `Allow computer use to launch and control "${app.name}"?`,
          zh: `允许电脑操作启动并控制“${app.name}”吗？`,
        }
      : {
          en: `Allow computer use to read, capture, and control "${app.name}"?`,
          zh: `允许电脑操作读取、截取并控制“${app.name}”吗？`,
        },
    detail: {
      en: 'Access covers every window of this application.',
      zh: '本次授权覆盖该应用的所有窗口。',
    },
    warning: {
      en: 'The assistant can read and capture this app, bring it to the foreground, and move the pointer or type on your behalf.',
      zh: '助手可读取并截取此应用，将其切到前台，并可能移动鼠标或代你输入。',
    },
    subject: {
      name: app.name,
      ...(app.executablePath ? { detail: app.executablePath } : {}),
      ...(app.icon ? { icon: app.icon } : {}),
    },
    remember,
  }
}

export class AppPermissionService {
  private memoryDoc: PermissionDoc = emptyDoc()
  private storageBroken = false
  private docEpoch = 0
  private inFlightWrites = 0
  private readonly locks = new Map<string, Promise<void>>()
  private readonly active = new Map<string, Set<ActiveOperation>>()
  private readonly issued = new Map<string, Set<string>>()
  private readonly revokeListeners = new Set<(event: RevokeEvent) => void>()
  private readonly now: () => number

  constructor(private readonly opts: AppPermissionServiceOptions = {}) {
    this.now = opts.now ?? (() => Date.now())
  }

  /** Observe local revocations (always-deny / session revoke) so callers can
   *  drop cached target state. Returns a disposer. */
  onRevoked(listener: (event: RevokeEvent) => void): () => void {
    this.revokeListeners.add(listener)
    return () => {
      this.revokeListeners.delete(listener)
    }
  }

  /** Return a lease after checking fresh state or obtaining user approval. */
  async ensureAccess(call: CuaCall, app: AppIdentity, purpose: AccessPurpose): Promise<AccessLease> {
    const key = `${call.sessionId}\u0000${app.id}`
    return this.withLock(key, async () => {
      const pre = await this.withLock('doc', async () => {
        const { doc, persistent } = await this.readDoc()
        const record = doc.apps[app.id]
        if (record?.alwaysDeny) {
          this.invalidateApp(app.id, () => deniedAlwaysError(record.name))
          throw deniedAlwaysError(record.name)
        }
        const now = this.now()
        const existing = record?.sessions[call.sessionId]
        const active = isSessionActive(existing, now) ? existing : undefined
        if (record && active) {
          return { kind: 'lease' as const, lease: this.rememberLease(leaseFrom(record, active, call.sessionId, app)) }
        }
        if (record && (this.hasIssued(call.sessionId, app.id) || existing !== undefined)) {
          // A missing or expired session entry for an application this session
          // previously held means the grant vanished (possibly on the other
          // host); clear cached target state and abort stale work before asking.
          this.invalidateApp(app.id, () => revokedError(record.name), { sessionId: call.sessionId })
        }
        if (record?.always && persistent) {
          const updated = cloneDoc(doc)
          const target = updated.apps[app.id]
          refreshRecordDisplay(target, app)
          const revision = (target.sessions[call.sessionId]?.revision ?? 0) + 1
          target.sessions[call.sessionId] = { revision, decidedAt: now }
          pruneSessions(target, now)
          await this.saveDoc(updated, persistent)
          return {
            kind: 'lease' as const,
            lease: this.rememberLease(leaseFrom(target, target.sessions[call.sessionId], call.sessionId, app)),
          }
        }
        return { kind: 'ask' as const, persistent }
      })
      if (pre.kind === 'lease') return pre.lease

      const remember = pre.persistent && app.weak !== true
      if (call.signal.aborted) {
        throw new CuaHelperError('APP_ACCESS_CANCELLED', 'Application approval was cancelled.')
      }
      let result: PluginApprovalResult
      try {
        result = await call.approve(buildApprovalRequest(app, purpose, remember))
      } catch (error) {
        throw new CuaHelperError(
          'APP_APPROVAL_UNAVAILABLE',
          `Application approval is unavailable: ${messageOf(error)}`,
        )
      }
      if (result.outcome === 'unavailable') {
        throw new CuaHelperError('APP_APPROVAL_UNAVAILABLE', `Application approval is unavailable: ${result.reason}`)
      }
      if (result.outcome === 'cancelled') {
        throw new CuaHelperError(
          'APP_ACCESS_CANCELLED',
          `Approval for "${app.name}" was cancelled. Do not retry without the user's request.`,
        )
      }
      if (result.remember === true && !remember) {
        throw new CuaHelperError(
          'APP_ACCESS_CANCELLED',
          `Approval for "${app.name}" was cancelled. Do not retry without the user's request.`,
        )
      }

      return this.withLock('doc', async () => {
        const fresh = await this.readDoc()
        const freshRecord = fresh.doc.apps[app.id]
        if (freshRecord?.alwaysDeny) {
          this.invalidateApp(app.id, () => deniedAlwaysError(freshRecord.name))
          throw deniedAlwaysError(freshRecord.name)
        }
        const now = this.now()

        if (result.outcome === 'denied') {
          const scopeAlways = result.remember === true && remember && fresh.persistent
          const updated = cloneDoc(fresh.doc)
          if (scopeAlways) {
            const target = updated.apps[app.id] ?? createRecord(app)
            refreshRecordDisplay(target, app)
            target.always = false
            target.alwaysDeny = true
            target.sessions = {}
            target.revoked += 1
            updated.apps[app.id] = target
            this.audit(updated, 'deny-always', target, call.sessionId)
            await this.saveDoc(updated, fresh.persistent)
            this.invalidateApp(app.id, () => deniedAlwaysError(app.name))
            throw deniedAlwaysError(app.name)
          }
          this.audit(updated, 'deny', app, call.sessionId)
          await this.saveDoc(updated, fresh.persistent)
          throw deniedError(app.name)
        }

        const scopeAlways = result.remember === true && remember && fresh.persistent
        const updated = cloneDoc(fresh.doc)
        const target = updated.apps[app.id] ?? createRecord(app)
        refreshRecordDisplay(target, app)
        if (scopeAlways) target.always = true
        const revision = (target.sessions[call.sessionId]?.revision ?? 0) + 1
        target.sessions[call.sessionId] = { revision, decidedAt: now }
        pruneSessions(target, now)
        updated.apps[app.id] = target
        this.audit(updated, scopeAlways ? 'allow-always' : 'allow-session', target, call.sessionId)
        await this.saveDoc(updated, fresh.persistent)
        return this.rememberLease(leaseFrom(target, target.sessions[call.sessionId], call.sessionId, app))
      })
    })
  }

  private hasIssued(sessionId: string, appId: string): boolean {
    return this.issued.get(appId)?.has(sessionId) === true
  }

  private rememberLease(lease: AccessLease): AccessLease {
    let sessions = this.issued.get(lease.appId)
    if (!sessions) {
      sessions = new Set()
      this.issued.set(lease.appId, sessions)
    }
    sessions.add(lease.sessionId)
    return lease
  }

  /**
   * Run one dispatch under a lease: checks fresh state before and after the
   * helper call, and cancels the call when the lease is revoked meanwhile.
   */
  async runLease<T>(
    lease: AccessLease,
    signal: AbortSignal,
    dispatch: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController()
    const operation: ActiveOperation = { appId: lease.appId, sessionId: lease.sessionId, controller }
    let operations = this.active.get(lease.appId)
    if (!operations) {
      operations = new Set()
      this.active.set(lease.appId, operations)
    }
    operations.add(operation)
    const lifetime = AbortSignal.any([signal, controller.signal])
    try {
      await this.assertPermitted(lease)
      if (controller.signal.aborted) throw abortReason(controller.signal.reason)
      const result = await dispatch(lifetime)
      if (controller.signal.aborted) throw abortReason(controller.signal.reason)
      await this.assertPermitted(lease)
      return result
    } catch (error) {
      if (controller.signal.aborted) throw abortReason(controller.signal.reason)
      throw error
    } finally {
      operations.delete(operation)
      if (operations.size === 0) this.active.delete(lease.appId)
    }
  }

  /** Saved always-allow / always-deny applications and recent decisions. */
  async state(): Promise<PermissionStateView> {
    return this.withLock('doc', async () => {
      const { doc, persistent } = await this.readDoc()
      const allowedApps: AppGrantView[] = []
      const blockedApps: AppGrantView[] = []
      for (const record of Object.values(doc.apps)) {
        if (record.alwaysDeny) blockedApps.push(grantView(record))
        else if (record.always) allowedApps.push(grantView(record))
      }
      return { allowedApps, blockedApps, persistent, audit: doc.audit.map((entry) => ({ ...entry })) }
    })
  }

  /** Applications with a live session grant in this session. */
  async sessionState(sessionId: string): Promise<SessionAppView[]> {
    return this.withLock('doc', async () => {
      const { doc } = await this.readDoc()
      const now = this.now()
      const apps: SessionAppView[] = []
      for (const record of Object.values(doc.apps)) {
        if (!isSessionActive(record.sessions[sessionId], now)) continue
        apps.push({ ...grantView(record), always: record.always, alwaysDeny: record.alwaysDeny })
      }
      return apps
    })
  }

  /** Remove a saved always-allow decision without interrupting active sessions. */
  async revokeAlways(appId: string): Promise<boolean> {
    return this.withLock('doc', async () => {
      const { doc, persistent } = await this.readDoc()
      const record = doc.apps[appId]
      if (!record?.always) return false
      const updated = cloneDoc(doc)
      const target = updated.apps[appId]
      target.always = false
      this.audit(updated, 'revoke-always', target)
      await this.saveDoc(updated, persistent)
      return true
    })
  }

  /** Clear a persistent denial so future requests prompt again (no grant). */
  async clearDenial(appId: string): Promise<boolean> {
    return this.withLock('doc', async () => {
      const { doc, persistent } = await this.readDoc()
      const record = doc.apps[appId]
      if (!record?.alwaysDeny) return false
      const updated = cloneDoc(doc)
      const target = updated.apps[appId]
      target.alwaysDeny = false
      this.audit(updated, 'clear-denied', target)
      await this.saveDoc(updated, persistent)
      return true
    })
  }

  /** Revoke one application's grant for one session and abort its active work. */
  async revokeSession(sessionId: string, appId: string): Promise<boolean> {
    return this.withLock('doc', async () => {
      const { doc, persistent } = await this.readDoc()
      const record = doc.apps[appId]
      if (!record?.sessions[sessionId]) return false
      const updated = cloneDoc(doc)
      delete updated.apps[appId].sessions[sessionId]
      this.audit(updated, 'revoke-session', record, sessionId)
      await this.saveDoc(updated, persistent)
      this.invalidateApp(appId, () => revokedError(record.name), { sessionId })
      return true
    })
  }

  private async assertPermitted(lease: AccessLease): Promise<void> {
    const { doc } = await this.readDoc()
    const record = doc.apps[lease.appId]
    const session = record?.sessions[lease.sessionId]
    const permitted = record !== undefined
      && !record.alwaysDeny
      && record.revoked === lease.revoked
      && isSessionActive(session, this.now())
      && session.revision === lease.sessionRevision
    if (!permitted) {
      if (record?.alwaysDeny) {
        this.invalidateApp(lease.appId, () => deniedAlwaysError(record.name))
        throw deniedAlwaysError(record.name)
      }
      this.invalidateApp(lease.appId, () => revokedError(lease.appName), { sessionId: lease.sessionId })
      throw revokedError(lease.appName)
    }
  }

  private invalidateApp(
    appId: string,
    reason: (operation: ActiveOperation) => Error,
    opts: { sessionId?: string } = {},
  ): void {
    const issued = this.issued.get(appId)
    if (issued) {
      if (opts.sessionId !== undefined) issued.delete(opts.sessionId)
      else this.issued.delete(appId)
      if (issued.size === 0) this.issued.delete(appId)
    }
    const operations = this.active.get(appId)
    if (operations) {
      for (const operation of [...operations]) {
        if (opts.sessionId !== undefined && operation.sessionId !== opts.sessionId) continue
        operation.controller.abort(reason(operation))
      }
    }
    for (const listener of [...this.revokeListeners]) {
      listener({ appId, ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}) })
    }
  }

  private audit(
    doc: PermissionDoc,
    action: AuditAction,
    app: { id: string; name: string; executablePath?: string },
    sessionId?: string,
  ): void {
    pushAudit(doc, {
      ts: this.now(),
      action,
      appId: app.id,
      appName: app.name,
      ...(app.executablePath ? { executablePath: app.executablePath } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    })
  }

  private async readDoc(): Promise<{ doc: PermissionDoc; persistent: boolean }> {
    if (this.storageBroken || !this.opts.storage) return { doc: this.memoryDoc, persistent: false }
    const epoch = this.docEpoch
    try {
      const result = await this.opts.storage.get('global', PERMISSIONS_STORAGE_KEY)
      // A write that overlaps this read may hold a newer in-memory document
      // (and may fail after the read resolves); never replace it with the
      // older stored snapshot.
      if (this.storageBroken || this.inFlightWrites > 0 || this.docEpoch !== epoch) {
        return { doc: this.memoryDoc, persistent: !this.storageBroken }
      }
      this.memoryDoc = 'found' in result ? emptyDoc() : parseDoc(result.value)
      return { doc: this.memoryDoc, persistent: true }
    } catch (error) {
      if (this.inFlightWrites === 0) this.degradeStorage()
      this.opts.log?.warn?.(`computer-use permission store read failed: ${messageOf(error)}`)
      return { doc: this.memoryDoc, persistent: false }
    }
  }

  private async saveDoc(doc: PermissionDoc, persistent: boolean): Promise<boolean> {
    this.docEpoch += 1
    this.memoryDoc = doc
    if (!persistent || !this.opts.storage) return false
    this.inFlightWrites += 1
    try {
      const result = await this.opts.storage.set('global', PERMISSIONS_STORAGE_KEY, doc)
      if (!result.ok) {
        this.degradeStorage()
        this.opts.log?.warn?.(`computer-use permission store write failed: ${result.error}`)
        return false
      }
      return true
    } catch (error) {
      this.degradeStorage()
      this.opts.log?.warn?.(`computer-use permission store write failed: ${messageOf(error)}`)
      return false
    } finally {
      this.inFlightWrites -= 1
      this.docEpoch += 1
    }
  }

  private degradeStorage(): void {
    this.storageBroken = true
    for (const record of Object.values(this.memoryDoc.apps)) {
      record.always = false
      record.alwaysDeny = false
    }
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.locks.set(key, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }
}

function abortReason(reason: unknown): Error {
  if (reason instanceof Error) return reason
  return new CuaHelperError('APP_ACCESS_REVOKED', 'Application access was revoked.')
}