// Per-activation registry for typed plugin RPC contracts (plugin API 2.13).
//
// Owned by the runtime pool, one per active plugin activation. The service
// half registers contracts through `ctx.rpc.register`; the manager/HTTP route
// invokes them through `invoke`. Every input, handler output, declared error
// payload, and event payload is validated here against the contract.

import { randomUUID } from 'node:crypto'
import { createLogger } from '../../log.js'
import {
  PLUGIN_RPC_CALL_BURST,
  PLUGIN_RPC_CALL_MAX_PER_MINUTE,
  PLUGIN_RPC_EVENT_BURST,
  PLUGIN_RPC_EVENT_MAX_PER_MINUTE,
  jsonByteLength,
  PLUGIN_RPC_MAX_TIMEOUT_MS,
  PLUGIN_RPC_RESPONSE_MAX_BYTES,
  PLUGIN_RPC_TIMEOUT_MS,
  RpcHandlerError,
  assertRpcContract,
  isRpcHandlerError,
  validateRpcEventData,
  validateRpcSchema,
  validateRpcSchemaSync,
  type PluginRpcInvokeResult,
  type RpcCallContext,
  type RpcContract,
  type RpcEventEmitOptions,
  type RpcHandler,
  type RpcHandlers,
  type RpcRegistration,
  type RpcSessionInfo,
} from '../../../shared/app-plugins/rpc.js'

const log = createLogger('app-plugins:v2-rpc')

export interface RpcEventEmission {
  pluginId: string
  rpcId: string
  event: string
  sessionId?: string
  data: unknown
}

export interface RpcRegistryOptions {
  pluginId: string
  onEvent?: (emission: RpcEventEmission) => void
  /** Default per-call timeout; contract `timeoutMs` overrides it. */
  timeoutMs?: number
}

export interface RpcInvokeRequest {
  rpcId: string
  method: string
  params: unknown
  /** Present for session-scoped methods. */
  sessionId?: string
  getSession: (sessionId: string) => RpcSessionInfo | null
  /** Effective per-session plugin settings (schema defaults + overrides). */
  getSessionSettings?: (sessionId: string) => Record<string, boolean | string>
  signal?: AbortSignal
}

interface RegisteredRpc {
  readonly contract: RpcContract
  readonly handlers: Record<string, RpcHandler<any>>
  disposed: boolean
}

function failure(
  status: number,
  type: string,
  message: string,
  data?: unknown,
): PluginRpcInvokeResult {
  return { ok: false, status, error: { type, message, ...(data === undefined ? {} : { data }) } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class PluginRpcRegistry {
  private readonly entries = new Map<string, RegisteredRpc>()
  private readonly callStamps = new Map<string, number[]>()
  private readonly eventStamps = new Map<string, number[]>()
  private readonly inFlight = new Map<AbortController, string>()
  private closed = false

  constructor(private readonly opts: RpcRegistryOptions) {}

  get pluginId(): string {
    return this.opts.pluginId
  }

  register<C extends RpcContract>(contract: C, handlers: RpcHandlers<C>): RpcRegistration<C> {
    if (this.closed) {
      throw new Error(`plugin '${this.opts.pluginId}' rpc '${String((contract as { id?: unknown })?.id ?? '')}' registered after teardown`)
    }
    assertRpcContract(contract)
    const existing = this.entries.get(contract.id)
    if (existing && !existing.disposed) {
      throw new Error(`rpc '${contract.id}' is already registered`)
    }
    if (!isRecord(handlers)) {
      throw new Error(`rpc '${contract.id}' needs a handlers object`)
    }
    const methodNames = Object.keys(contract.methods)
    for (const name of methodNames) {
      if (typeof handlers[name] !== 'function') {
        throw new Error(`rpc '${contract.id}' is missing a handler for method '${name}'`)
      }
    }
    for (const key of Object.keys(handlers)) {
      if (!Object.prototype.hasOwnProperty.call(contract.methods, key)) {
        throw new Error(`rpc '${contract.id}' declares no method '${key}'`)
      }
    }

    const entry: RegisteredRpc = {
      contract,
      handlers: handlers as unknown as Record<string, RpcHandler<any>>,
      disposed: false,
    }
    this.entries.set(contract.id, entry)

    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      entry.disposed = true
      if (this.entries.get(contract.id) === entry) this.entries.delete(contract.id)
      this.abortRpcCalls(contract.id)
    }
    const events = {
      emit: ((name: string, data: unknown, ...options: [options?: RpcEventEmitOptions<any>]) => {
        this.emitEvent(entry, name, data, options[0])
      }) as RpcRegistration<C>['events']['emit'],
    }
    return { dispose, events }
  }

  async invoke(req: RpcInvokeRequest): Promise<PluginRpcInvokeResult> {
    if (this.closed) return failure(409, 'plugin-not-active', `plugin '${this.opts.pluginId}' is not active`)
    const entry = this.entries.get(req.rpcId)
    if (!entry || entry.disposed) {
      return failure(404, 'rpc-not-found', `plugin '${this.opts.pluginId}' registered no rpc '${req.rpcId}'`)
    }
    const def = entry.contract.methods[req.method]
    if (!def) {
      return failure(404, 'method-not-found', `rpc '${req.rpcId}' declares no method '${req.method}'`)
    }
    if (!this.takeBudget(this.callStamps, req.rpcId, PLUGIN_RPC_CALL_MAX_PER_MINUTE, PLUGIN_RPC_CALL_BURST)) {
      return failure(429, 'rpc-rate-limited', `rpc '${req.rpcId}' call budget exhausted; try again later`)
    }

    const scope = def.scope ?? 'global'
    let sessionId: string | undefined
    let session: RpcSessionInfo | undefined
    let sessionSettings: Record<string, boolean | string> | undefined
    if (scope === 'session') {
      if (typeof req.sessionId !== 'string' || req.sessionId.length === 0) {
        return failure(404, 'unknown-session', `rpc '${req.rpcId}.${req.method}' requires a session`)
      }
      const resolved = req.getSession(req.sessionId)
      if (!resolved) {
        return failure(404, 'unknown-session', `session '${req.sessionId}' not found or has no cwd`)
      }
      sessionId = req.sessionId
      session = resolved
      sessionSettings = req.getSessionSettings?.(req.sessionId) ?? {}
    }

    const inputCheck = await validateRpcSchema(def.input, req.params)
    if (!inputCheck.ok) {
      const issues = inputCheck.issues.slice(0, 20)
      return failure(400, 'invalid-params', `Invalid params: ${issues.join('; ')}`, { issues })
    }
    if (entry.disposed || this.closed) {
      return failure(409, 'plugin-not-active', `plugin '${this.opts.pluginId}' is not active`)
    }

    const handler = entry.handlers[req.method]
    if (typeof handler !== 'function') {
      return failure(404, 'method-not-found', `rpc '${req.rpcId}' declares no method '${req.method}'`)
    }

    const controller = new AbortController()
    let timedOut = false
    const rawTimeout = def.timeoutMs ?? this.opts.timeoutMs ?? PLUGIN_RPC_TIMEOUT_MS
    const timeoutMs = Math.min(PLUGIN_RPC_MAX_TIMEOUT_MS, Math.max(1, rawTimeout))
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref?.()
    const onAbort = (): void => controller.abort()
    if (req.signal) {
      if (req.signal.aborted) controller.abort()
      else req.signal.addEventListener('abort', onAbort, { once: true })
    }
    this.inFlight.set(controller, req.rpcId)

    const call: RpcCallContext = {
      invocationId: randomUUID(),
      pluginId: this.opts.pluginId,
      rpcId: req.rpcId,
      method: req.method,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(sessionSettings !== undefined ? { sessionSettings } : {}),
      signal: controller.signal,
      error(type: string, message: string, data?: unknown) {
        return new RpcHandlerError(type, message, data)
      },
    }

    let onControllerAbort: (() => void) | null = null
    const aborted = new Promise<never>((_resolve, reject) => {
      onControllerAbort = () => reject(new Error('__rpc_aborted__'))
      if (controller.signal.aborted) onControllerAbort()
      else controller.signal.addEventListener('abort', onControllerAbort, { once: true })
    })
    // The race settles the invocation even if a plugin handler ignores
    // call.signal; its late resolution/rejection is already observed by race.
    void aborted.catch(() => {})

    let returned: unknown
    let thrown: unknown
    let threw = false
    try {
      returned = await Promise.race([Promise.resolve().then(() => handler(inputCheck.value, call)), aborted])
    } catch (err) {
      threw = true
      thrown = err
    } finally {
      clearTimeout(timer)
      if (onControllerAbort) controller.signal.removeEventListener('abort', onControllerAbort)
      req.signal?.removeEventListener('abort', onAbort)
      this.inFlight.delete(controller)
    }

    if (entry.disposed || this.closed) {
      return failure(409, 'plugin-not-active', `plugin '${this.opts.pluginId}' is not active`)
    }
    if (threw) {
      if (isRpcHandlerError(thrown)) return this.declaredError(def, thrown)
      if (timedOut) return failure(504, 'rpc-timeout', `rpc '${req.rpcId}.${req.method}' timed out after ${timeoutMs}ms`)
      if (controller.signal.aborted) return failure(503, 'rpc-cancelled', `rpc '${req.rpcId}.${req.method}' was cancelled`)
      const detail = thrown instanceof Error ? thrown.stack ?? thrown.message : String(thrown)
      log.warn(`[${this.opts.pluginId}] rpc '${req.rpcId}.${req.method}' threw: ${detail}`)
      return failure(500, 'rpc-handler-failed', `rpc '${req.rpcId}.${req.method}' failed`)
    }
    if (isRpcHandlerError(returned)) return this.declaredError(def, returned)

    const outputCheck = await validateRpcSchema(def.output, returned)
    if (!outputCheck.ok) {
      log.warn(
        `[${this.opts.pluginId}] rpc '${req.rpcId}.${req.method}' returned invalid output: ${outputCheck.issues.join('; ')}`,
      )
      return failure(502, 'invalid-output', `rpc '${req.rpcId}.${req.method}' returned invalid output`)
    }
    const bytes = jsonByteLength(outputCheck.value)
    if (bytes === null) {
      return failure(502, 'invalid-output', `rpc '${req.rpcId}.${req.method}' returned non-JSON output`)
    }
    if (bytes > PLUGIN_RPC_RESPONSE_MAX_BYTES) {
      return failure(502, 'response-too-large', `rpc '${req.rpcId}.${req.method}' response exceeds ${PLUGIN_RPC_RESPONSE_MAX_BYTES} bytes`)
    }
    return { ok: true, data: outputCheck.value }
  }

  /** Abort in-flight calls and drop every registration. Idempotent. */
  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const entry of this.entries.values()) entry.disposed = true
    this.entries.clear()
    for (const controller of this.inFlight.keys()) controller.abort()
    this.inFlight.clear()
    this.callStamps.clear()
    this.eventStamps.clear()
  }

  private async declaredError(
    def: RpcContract['methods'][string],
    err: RpcHandlerError,
  ): Promise<PluginRpcInvokeResult> {
    const declared = def.errors?.[err.type]
    if (!declared) {
      log.warn(`[${this.opts.pluginId}] rpc emitted undeclared error type '${err.type}'`)
      return failure(500, 'rpc-handler-failed', `rpc failed (undeclared error)`)
    }
    let data = err.data
    if (data !== undefined) {
      const check = await validateRpcSchema(declared, data)
      if (!check.ok) {
        log.warn(
          `[${this.opts.pluginId}] rpc declared error '${err.type}' has invalid data: ${check.issues.join('; ')}`,
        )
        return failure(500, 'rpc-handler-failed', `rpc failed (invalid error data)`)
      }
      data = check.value
    }
    return {
      ok: false,
      status: 422,
      error: { type: err.type, message: err.message, ...(data === undefined ? {} : { data }) },
    }
  }

  private emitEvent(
    entry: RegisteredRpc,
    name: string,
    data: unknown,
    options: RpcEventEmitOptions<any> | undefined,
  ): void {
    if (this.closed || entry.disposed) {
      log.warn(`[${this.opts.pluginId}] rpc '${entry.contract.id}' emitted '${name}' after teardown; ignored`)
      return
    }
    const def = entry.contract.events?.[name]
    if (!def) {
      throw new Error(`rpc '${entry.contract.id}' declares no event '${name}'`)
    }
    let sessionId: string | undefined
    if ((def.scope ?? 'global') === 'session') {
      const raw = options?.sessionId
      if (typeof raw !== 'string' || raw.length === 0) {
        throw new Error(`rpc event '${entry.contract.id}.${name}' requires sessionId`)
      }
      sessionId = raw
    }
    const checked = validateRpcSchemaSync(def.data, data)
    if (!checked.ok) {
      throw new Error(`rpc event '${entry.contract.id}.${name}' payload is invalid: ${checked.issues.join('; ')}`)
    }
    const payloadCheck = validateRpcEventData(checked.value)
    if (!payloadCheck.ok) {
      throw new Error(`rpc event '${entry.contract.id}.${name}' payload is invalid: ${payloadCheck.error}`)
    }
    if (!this.takeBudget(this.eventStamps, entry.contract.id, PLUGIN_RPC_EVENT_MAX_PER_MINUTE, PLUGIN_RPC_EVENT_BURST)) {
      log.warn(`[${this.opts.pluginId}] rpc '${entry.contract.id}' event budget exhausted; dropping '${name}'`)
      return
    }
    try {
      this.opts.onEvent?.({
        pluginId: this.opts.pluginId,
        rpcId: entry.contract.id,
        event: name,
        ...(sessionId !== undefined ? { sessionId } : {}),
        data: checked.value,
      })
    } catch (err) {
      log.warn(`[${this.opts.pluginId}] rpc event '${entry.contract.id}.${name}' delivery failed: ${(err as Error).message}`)
    }
  }

  private abortRpcCalls(rpcId: string): void {
    for (const [controller, owner] of this.inFlight) {
      if (owner === rpcId) controller.abort()
    }
  }

  private takeBudget(
    map: Map<string, number[]>,
    key: string,
    maxPerMinute: number,
    burst: number,
  ): boolean {
    const now = Date.now()
    const stamps = (map.get(key) ?? []).filter((t) => now - t < 60_000)
    const burstCount = stamps.filter((t) => now - t < 10_000).length
    if (stamps.length >= maxPerMinute || burstCount >= burst) {
      map.set(key, stamps)
      return false
    }
    stamps.push(now)
    map.set(key, stamps)
    return true
  }
}
