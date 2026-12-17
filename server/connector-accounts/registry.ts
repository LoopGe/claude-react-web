// Host connector-account registry.
//
// One account per connector plugin activation: sources (the MCP adapter, the
// CLI adapter, …) own their account state and operations; this registry owns
// the shared operation lifecycle (one running operation per account, held by
// the Host, cancellation, authorization URL validation), the client-facing
// DTO, and the WS broadcaster the frame bridge subscribes to.

import { randomUUID } from 'node:crypto'
import { createAsyncSubscription } from '../async-subscription.js'
import { createLogger } from '../log.js'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import type {
  ConnectorAccountCopy,
  ConnectorAccountDisplay,
} from '../../shared/app-plugins/connector.js'
import type {
  ConnectorAccountClientEntry,
  ConnectorAccountFailure,
  ConnectorAccountOperationView,
} from '../../shared/app-plugins/connector-account.js'

const log = createLogger('connector-accounts')

export type ConnectorAccountErrorCode =
  | 'not-found'
  | 'conflict'
  | 'not-allowed'
  | 'operation-not-found'

export class ConnectorAccountError extends Error {
  constructor(
    readonly code: ConnectorAccountErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ConnectorAccountError'
  }
}

export interface ConnectorOperationContext {
  /** Base URL of the Host as seen by the browser that started the operation
   *  (derived from the REST request); used to build the OAuth redirect URL. */
  baseUrl?: string
}

export interface ConnectorOperationControl {
  readonly operationId: string
  readonly signal: AbortSignal
  stage(phase: string): void
  /** Offer an authorization page. Returns whether the Host accepted the URL
   *  (HTTPS, or loopback HTTP; never with userinfo). */
  offerAuthorization(url: string): boolean
  succeed(notice?: LocalizedText): void
  fail(message?: LocalizedText, diagnostics?: string[]): void
}

export interface ConnectorAccountSource {
  readonly key: string
  readonly pluginId: string
  readonly copy?: ConnectorAccountCopy
  snapshot(): ConnectorAccountDisplay
  observe(listener: () => void): () => void
  /** Start an operation. May stay pending after resolving (an OAuth connect
   *  waits for the callback); the source settles it through `control` or by
   *  failing through the registry. A rejected promise fails the operation. */
  perform(operation: string, control: ConnectorOperationControl, context: ConnectorOperationContext): void | Promise<void>
  /** Return false when the operation is in a non-cancellable phase (the
   *  cancel then no-ops). */
  cancel(operationId: string): boolean
  /** Called by the registry after the operation settles for any reason. */
  operationSettled?(operationId: string, status: 'done' | 'failed' | 'cancelled'): void
  dispose?(): void
}

export type ConnectorAccountEvent =
  | { kind: 'snapshot'; accounts: ConnectorAccountClientEntry[] }
  | { kind: 'changed'; account: ConnectorAccountClientEntry }

export interface ConnectorAccountBroadcaster {
  subscribeConnectorAccounts(): {
    iterable: AsyncIterable<ConnectorAccountEvent>
    snapshot: ConnectorAccountClientEntry[]
    unsubscribe: () => void
  }
}

interface OperationRecord {
  id: string
  operation: string
  phase: string
  startedAt: number
  status: 'running' | 'done' | 'cancelled' | 'failed'
  authorizationUrl?: string
  failure?: ConnectorAccountFailure
  notice?: LocalizedText
  controller: AbortController
  settled: boolean
  entry: AccountEntry
}

interface AccountEntry {
  source: ConnectorAccountSource
  disposeObserver: () => void
  operation: OperationRecord | null
  updatedAt: number
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** The Host opens only HTTPS authorization pages (or loopback HTTP for local
 *  development); credentials in the URL are never accepted. */
export function isAllowedAuthorizationUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  return false
}

export class ConnectorAccountRegistry implements ConnectorAccountBroadcaster {
  private readonly entries = new Map<string, AccountEntry>()
  private readonly subscribers = new Map<string, { push: (ev: ConnectorAccountEvent) => void; end: () => void }>()
  private closed = false

  /** Register one account source (key and pluginId must be unique; one
   *  connector account per plugin). The returned disposer withdraws the
   *  account, cancels its running operation, and disposes the source. */
  register(source: ConnectorAccountSource): { dispose(): void } {
    if (!source || typeof source.key !== 'string' || !source.key.trim()) {
      throw new ConnectorAccountError('not-allowed', 'connector account key is required')
    }
    if (typeof source.pluginId !== 'string' || !source.pluginId.trim()) {
      throw new ConnectorAccountError('not-allowed', 'connector account pluginId is required')
    }
    if (this.entries.has(source.key)) {
      throw new ConnectorAccountError('conflict', `connector account '${source.key}' is already registered`)
    }
    for (const existing of this.entries.values()) {
      if (existing.source.pluginId === source.pluginId) {
        throw new ConnectorAccountError('conflict', `plugin '${source.pluginId}' already has a connector account`)
      }
    }
    const entry: AccountEntry = {
      source,
      disposeObserver: () => {},
      operation: null,
      updatedAt: Date.now(),
    }
    entry.disposeObserver = source.observe(() => {
      if (!this.closed && this.entries.get(source.key) === entry) this.notifyEntry(entry)
    })
    this.entries.set(source.key, entry)
    this.notifyEntry(entry)
    let disposed = false
    return {
      dispose: () => {
        if (disposed) return
        disposed = true
        if (this.entries.get(source.key) !== entry) return
        this.entries.delete(source.key)
        if (entry.operation && entry.operation.status === 'running') {
          entry.operation.controller.abort()
          entry.operation.settled = true
          source.operationSettled?.(entry.operation.id, 'cancelled')
        }
        try { entry.disposeObserver() } catch { /* observer teardown is best effort */ }
        try { source.dispose?.() } catch (err) {
          log.warn(`disposing connector account '${source.key}' failed: ${(err as Error).message}`)
        }
        this.notifySnapshot()
      },
    }
  }

  list(): ConnectorAccountClientEntry[] {
    return [...this.entries.values()].map((entry) => this.toClientEntry(entry))
  }

  get(key: string): ConnectorAccountClientEntry | undefined {
    const entry = this.entries.get(key)
    return entry ? this.toClientEntry(entry) : undefined
  }

  getByPlugin(pluginId: string): ConnectorAccountClientEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.source.pluginId === pluginId) return this.toClientEntry(entry)
    }
    return undefined
  }

  /** Start one operation on an account. Validates the operation against the
   *  source's current display (activation or a `start` button), rejects a
   *  second running operation, then returns synchronously. */
  startOperation(
    key: string,
    operation: string,
    context: ConnectorOperationContext = {},
  ): { operationId: string } {
    if (this.closed) throw new ConnectorAccountError('not-found', 'connector accounts are shut down')
    const entry = this.require(key)
    if (entry.operation?.status === 'running') {
      throw new ConnectorAccountError('conflict', `account '${key}' already has a running operation`)
    }
    const display = entry.source.snapshot()
    const allowed =
      display.activation?.operation === operation ||
      display.buttons.some((button) => button.action.kind === 'start' && button.action.operation === operation)
    if (!allowed) {
      throw new ConnectorAccountError('not-allowed', `operation '${operation}' is not available for account '${key}'`)
    }
    const op: OperationRecord = {
      id: randomUUID(),
      operation,
      phase: 'starting',
      startedAt: Date.now(),
      status: 'running',
      controller: new AbortController(),
      settled: false,
      entry,
    }
    entry.operation = op
    this.notifyEntry(entry)
    const control = this.createControl(op)
    let result: void | Promise<void>
    try {
      result = entry.source.perform(operation, control, context)
    } catch {
      control.fail()
      return { operationId: op.id }
    }
    if (result && typeof (result as Promise<void>).then === 'function') {
      void Promise.resolve(result).catch(() => {
        if (!op.settled) control.fail()
      })
    }
    return { operationId: op.id }
  }

  /** Cancel a running operation. Returns false when the source refuses (the
   *  operation is in a non-cancellable phase) or it already settled. */
  cancelOperation(key: string, operationId: string): boolean {
    const entry = this.require(key)
    const op = entry.operation
    if (!op || op.id !== operationId) {
      throw new ConnectorAccountError('operation-not-found', `operation '${operationId}' not found on account '${key}'`)
    }
    if (op.settled || op.status !== 'running') return false
    let allowed = false
    try {
      allowed = entry.source.cancel(op.id)
    } catch {
      allowed = false
    }
    if (!allowed) return false
    op.settled = true
    op.status = 'cancelled'
    op.controller.abort()
    entry.source.operationSettled?.(op.id, 'cancelled')
    this.notifyEntry(entry)
    return true
  }

  /** Fail the account's running operation from the Host side (for example an
   *  OAuth callback that was denied or rejected before the token exchange).
   *  Returns whether a running operation was failed. */
  failActiveOperation(key: string, message?: LocalizedText, diagnostics?: string[]): boolean {
    const entry = this.entries.get(key)
    const op = entry?.operation
    if (!entry || !op || op.settled || op.status !== 'running') return false
    op.settled = true
    op.status = 'failed'
    if (message !== undefined || (diagnostics && diagnostics.length > 0)) {
      op.failure = {
        ...(message !== undefined ? { message } : {}),
        ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
      }
    }
    op.controller.abort()
    entry.source.operationSettled?.(op.id, 'failed')
    this.notifyEntry(entry)
    return true
  }

  subscribeConnectorAccounts(): {
    iterable: AsyncIterable<ConnectorAccountEvent>
    snapshot: ConnectorAccountClientEntry[]
    unsubscribe: () => void
  } {
    const id = Math.random().toString(36).slice(2)
    const sub = createAsyncSubscription<ConnectorAccountEvent>(() => {
      this.subscribers.delete(id)
    })
    this.subscribers.set(id, { push: sub.push, end: sub.end })
    const snapshot = this.list()
    sub.push({ kind: 'snapshot', accounts: snapshot })
    return {
      iterable: sub.iterable,
      snapshot,
      unsubscribe: () => {
        sub.end()
        this.subscribers.delete(id)
      },
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const entry of [...this.entries.values()]) {
      if (entry.operation && entry.operation.status === 'running') {
        entry.operation.controller.abort()
        entry.operation.settled = true
      }
      try { entry.disposeObserver() } catch { /* best effort */ }
      try { entry.source.dispose?.() } catch { /* best effort */ }
    }
    this.entries.clear()
    for (const sub of this.subscribers.values()) sub.end()
    this.subscribers.clear()
  }

  private require(key: string): AccountEntry {
    const entry = this.entries.get(key)
    if (!entry) throw new ConnectorAccountError('not-found', `connector account '${key}' not found`)
    return entry
  }

  private createControl(op: OperationRecord): ConnectorOperationControl {
    const entry = op.entry
    const live = (): boolean =>
      !op.settled && entry.operation?.id === op.id && this.entries.get(entry.source.key) === entry
    return {
      operationId: op.id,
      signal: op.controller.signal,
      stage: (phase: string) => {
        if (!live()) return
        op.phase = phase
        this.notifyEntry(entry)
      },
      offerAuthorization: (url: string) => {
        if (!live()) return false
        if (!isAllowedAuthorizationUrl(url)) return false
        op.authorizationUrl = url
        this.notifyEntry(entry)
        return true
      },
      succeed: (notice?: LocalizedText) => {
        if (op.settled) return
        op.settled = true
        op.status = 'done'
        if (notice !== undefined) op.notice = notice
        entry.source.operationSettled?.(op.id, 'done')
        this.notifyEntry(entry)
      },
      fail: (message?: LocalizedText, diagnostics?: string[]) => {
        if (op.settled) return
        op.settled = true
        op.status = 'failed'
        if (message !== undefined || (diagnostics && diagnostics.length > 0)) {
          op.failure = {
            ...(message !== undefined ? { message } : {}),
            ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
          }
        }
        entry.source.operationSettled?.(op.id, 'failed')
        this.notifyEntry(entry)
      },
    }
  }

  private toClientEntry(entry: AccountEntry): ConnectorAccountClientEntry {
    const display = entry.source.snapshot()
    const copy = entry.source.copy
    const operation = entry.operation ? toOperationView(entry.operation) : undefined
    return {
      key: entry.source.key,
      pluginId: entry.source.pluginId,
      ...(copy?.title !== undefined ? { title: copy.title } : {}),
      ...(copy?.hint !== undefined ? { hint: copy.hint } : {}),
      ...(copy?.activation !== undefined ? { activationCopy: copy.activation } : {}),
      phase: display.phase,
      ...(display.detail !== undefined ? { detail: display.detail } : {}),
      ...(display.reason !== undefined ? { reason: display.reason } : {}),
      buttons: display.buttons,
      ...(display.activation !== undefined ? { activation: display.activation } : {}),
      ...(operation ? { operation } : {}),
      updatedAt: entry.updatedAt,
    }
  }

  private notifyEntry(entry: AccountEntry): void {
    if (this.closed) return
    if (this.entries.get(entry.source.key) !== entry) return
    entry.updatedAt = Date.now()
    const account = this.toClientEntry(entry)
    for (const sub of this.subscribers.values()) sub.push({ kind: 'changed', account })
  }

  private notifySnapshot(): void {
    if (this.closed) return
    const accounts = this.list()
    for (const sub of this.subscribers.values()) sub.push({ kind: 'snapshot', accounts })
  }
}

function toOperationView(op: OperationRecord): ConnectorAccountOperationView {
  return {
    id: op.id,
    operation: op.operation,
    phase: op.phase,
    ...(op.authorizationUrl !== undefined ? { authorizationUrl: op.authorizationUrl } : {}),
    startedAt: op.startedAt,
    status: op.status,
    ...(op.failure !== undefined ? { failure: op.failure } : {}),
    ...(op.notice !== undefined ? { notice: op.notice } : {}),
  }
}
