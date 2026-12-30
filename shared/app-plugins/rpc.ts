// Typed App Plugin RPC contracts (plugin API 2.13).
//
// A contract is plain data: a plugin-local id, methods with Standard Schema
// input/output/error validators, and optional events. The service half
// registers an implementation via `ctx.rpc.register(contract, handlers)`; the
// host validates every call and its result, and the client half calls
// `host.rpc(contract, options)` (see docs/plugin-api/rpc.md).
//
// Kept dependency-free and outside `packages/plugin-api` so the server can
// import it directly; the published SDK mirrors these shapes in
// `packages/plugin-api/src/rpc.ts` (the manifest/version drift test pattern
// applies there too).

import type { PluginSessionSettingValue } from './session-settings.js'

export const PLUGIN_RPC_REQUEST_MAX_BYTES = 64 * 1024
export const PLUGIN_RPC_RESPONSE_MAX_BYTES = 2 * 1024 * 1024
export const PLUGIN_RPC_EVENT_MAX_BYTES = 64 * 1024
export const PLUGIN_RPC_EVENT_MAX_PER_MINUTE = 240
export const PLUGIN_RPC_EVENT_BURST = 24
export const PLUGIN_RPC_CALL_MAX_PER_MINUTE = 600
export const PLUGIN_RPC_CALL_BURST = 60
export const PLUGIN_RPC_TIMEOUT_MS = 30_000
export const PLUGIN_RPC_MAX_TIMEOUT_MS = 120_000

export type RpcScope = 'global' | 'session'

export interface RpcIssue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

export type RpcValidateResult<T> = { readonly value: T } | { readonly issues: ReadonlyArray<RpcIssue> }

/** Standard Schema v1 shape (Zod 4 / Valibot / ArkType implement it). */
export interface RpcStandardSchema<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => RpcValidateResult<Output> | Promise<RpcValidateResult<Output>>
    readonly types?: { readonly input: Input; readonly output: Output }
  }
}

/** Minimal parser form for zero-dependency plugins (Zod also satisfies it). */
export interface RpcParseSchema<Output = unknown> {
  parse(value: unknown): Output
  readonly '~standard'?: undefined
}

export type RpcSchema<Input = unknown, Output = Input> =
  | RpcStandardSchema<Input, Output>
  | RpcParseSchema<Output>

export type RpcSchemaInput<S> = S extends RpcStandardSchema<infer I, unknown>
  ? I
  : S extends RpcParseSchema<infer O>
    ? O
    : never

export type RpcSchemaOutput<S> = S extends RpcStandardSchema<unknown, infer O>
  ? O
  : S extends RpcParseSchema<infer O>
    ? O
    : never

export interface RpcMethodDef {
  /** `global` (default) works without a session; `session` requires one. */
  readonly scope?: RpcScope
  readonly input: RpcSchema
  readonly output: RpcSchema
  /** Expected failures by type, each with an optional data schema. */
  readonly errors?: Readonly<Record<string, RpcSchema>>
  /** Per-call timeout, clamped to 1..120 s (default 30 s). */
  readonly timeoutMs?: number
}

export interface RpcEventDef {
  /** `global` (default) or `session` (requires a sessionId on emit). */
  readonly scope?: RpcScope
  readonly data: RpcSchema
}

export interface RpcContract {
  /** Plugin-local id (qualified by the host as `<pluginId>:<rpcId>`). */
  readonly id: string
  readonly methods: Readonly<Record<string, RpcMethodDef>>
  readonly events?: Readonly<Record<string, RpcEventDef>>
}

/** Identity + cheap shape validation for a contract. The host validates again
 *  at registration so a zero-dependency plugin can bypass this helper. */
export function defineRpc<C extends RpcContract>(contract: C): C {
  assertRpcContract(contract)
  return contract
}

/** Wrap a plain validator function as a Standard Schema-shaped validator.
 *  `validate` throws on invalid input; the returned value is the parsed value. */
export function rpcSchema<T>(validate: (value: unknown) => T): RpcStandardSchema<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'claude-react-web',
      validate(value: unknown) {
        try {
          return { value: validate(value) }
        } catch (err) {
          return { issues: [{ message: err instanceof Error ? err.message : String(err) }] }
        }
      },
    },
  }
}

/** Standard object-params input schema: rejects non-object/array values and
 *  hands `read` a plain params record. */
export function rpcParams<T>(read: (params: Record<string, unknown>) => T): RpcStandardSchema<T, T> {
  return rpcSchema<T>((value) => {
    if (!isRecord(value)) throw new Error('params must be an object')
    return read(value)
  })
}

/** Input schema for a method with no parameters: accepts `undefined` (no
 *  argument), `null`, or an empty object, and yields `undefined`. */
export function rpcEmptyInput(): RpcStandardSchema<void, void> {
  return rpcSchema<void>((value) => {
    if (value === undefined || value === null) return undefined
    if (isRecord(value) && Object.keys(value).length === 0) return undefined
    throw new Error('params must be empty')
  })
}

/** Named shallow output schema for large/simple payloads where the plugin's
 *  TypeScript type is authoritative and no deep runtime check is intended.
 *  Pass an optional validator when a real structural check is wanted. */
export function rpcPassthroughOutput<T>(validate?: (value: unknown) => T): RpcStandardSchema<T, T> {
  return rpcSchema<T>(validate ?? ((value) => value as T))
}

/** Optional string field on a params record. */
export function rpcOptionalString(o: Record<string, unknown>, key: string): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value
}

/** Required non-empty string field on a params record. */
export function rpcRequiredString(o: Record<string, unknown>, key: string): string {
  const value = o[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${key} is required`)
  return value
}

/** Optional finite number field on a params record. */
export function rpcOptionalNumber(o: Record<string, unknown>, key: string): number | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a number`)
  return value
}

/** Optional string-array field on a params record. */
export function rpcOptionalStringArray(o: Record<string, unknown>, key: string): string[] | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`${key} must be an array of strings`)
  }
  return value as string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isRpcSchema(value: unknown): value is RpcSchema {
  if (!isRecord(value)) return false
  const std = value['~standard']
  if (isRecord(std) && typeof std.validate === 'function') return true
  return typeof value.parse === 'function'
}

function isRpcScope(value: unknown): value is RpcScope {
  return value === 'global' || value === 'session'
}

const CONTRACT_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

export function assertRpcContract(contract: unknown): asserts contract is RpcContract {
  if (!isRecord(contract)) throw new Error('RPC contract must be an object')
  if (typeof contract.id !== 'string' || !CONTRACT_ID_PATTERN.test(contract.id)) {
    throw new Error('RPC contract id must match [A-Za-z0-9._-]{1,64}')
  }
  if (!isRecord(contract.methods) || Object.keys(contract.methods).length === 0) {
    throw new Error(`RPC contract '${contract.id}' must declare at least one method`)
  }
  for (const [name, def] of Object.entries(contract.methods)) {
    if (!name) throw new Error(`RPC contract '${contract.id}' has an empty method name`)
    if (!isRecord(def)) throw new Error(`RPC method '${contract.id}.${name}' must be an object`)
    if (!isRpcSchema(def.input)) throw new Error(`RPC method '${contract.id}.${name}' needs an input schema`)
    if (!isRpcSchema(def.output)) throw new Error(`RPC method '${contract.id}.${name}' needs an output schema`)
    if (def.scope !== undefined && !isRpcScope(def.scope)) {
      throw new Error(`RPC method '${contract.id}.${name}' scope must be 'global' or 'session'`)
    }
    if (def.timeoutMs !== undefined && (typeof def.timeoutMs !== 'number' || !Number.isFinite(def.timeoutMs))) {
      throw new Error(`RPC method '${contract.id}.${name}' timeoutMs must be a finite number`)
    }
    if (def.errors !== undefined) {
      if (!isRecord(def.errors)) throw new Error(`RPC method '${contract.id}.${name}' errors must be an object`)
      for (const [type, schema] of Object.entries(def.errors)) {
        if (!type) throw new Error(`RPC method '${contract.id}.${name}' has an empty error type`)
        if (!isRpcSchema(schema)) {
          throw new Error(`RPC method '${contract.id}.${name}' error '${type}' needs a data schema`)
        }
      }
    }
  }
  if (contract.events !== undefined) {
    if (!isRecord(contract.events)) throw new Error(`RPC contract '${contract.id}' events must be an object`)
    for (const [name, def] of Object.entries(contract.events)) {
      if (!name) throw new Error(`RPC contract '${contract.id}' has an empty event name`)
      if (!isRecord(def)) throw new Error(`RPC event '${contract.id}.${name}' must be an object`)
      if (!isRpcSchema(def.data)) throw new Error(`RPC event '${contract.id}.${name}' needs a data schema`)
      if (def.scope !== undefined && !isRpcScope(def.scope)) {
        throw new Error(`RPC event '${contract.id}.${name}' scope must be 'global' or 'session'`)
      }
    }
  }
}

export type RpcMethodNames<C extends RpcContract> = keyof C['methods'] & string

export type RpcEventNames<C extends RpcContract> = C['events'] extends Readonly<Record<string, RpcEventDef>>
  ? keyof C['events'] & string
  : never

export type RpcEventDefOf<C extends RpcContract, K extends PropertyKey> = C['events'] extends Readonly<
  Record<K, infer E>
>
  ? E extends RpcEventDef
    ? E
    : never
  : never

/** Typed declared-error handle returned by `call.error(...)` and also usable
 *  as a thrown/returned value. `type` must be declared in the method's
 *  `errors` map. */
export class RpcHandlerError extends Error {
  readonly name = 'RpcHandlerError'
  constructor(
    readonly type: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export function isRpcHandlerError(value: unknown): value is RpcHandlerError {
  return (
    value instanceof RpcHandlerError ||
    (value instanceof Error &&
      value.name === 'RpcHandlerError' &&
      typeof (value as { type?: unknown }).type === 'string')
  )
}

export interface RpcSessionInfo {
  provider: string
  cwd: string
  model?: string
}

export interface RpcCallContext {
  readonly invocationId: string
  readonly pluginId: string
  readonly rpcId: string
  readonly method: string
  readonly sessionId?: string
  readonly session?: RpcSessionInfo
  /** Effective `contributes.sessionSettings` values for the invoking plugin
   *  (schema defaults + the session's explicit overrides). Present on
   *  session-scoped calls; `{}` when the plugin declares no settings. */
  readonly sessionSettings?: Readonly<Record<string, PluginSessionSettingValue>>
  readonly signal: AbortSignal
  /** Produce a declared error to return or throw. The host validates `type`
   *  against the method's declared `errors` and `data` against its schema. */
  error(type: string, message: string, data?: unknown): RpcHandlerError
}

export type RpcHandlerOutput<M extends RpcMethodDef> =
  | RpcSchemaOutput<M['output']>
  | RpcHandlerError

export type RpcHandler<M extends RpcMethodDef> = (
  input: RpcSchemaInput<M['input']>,
  call: RpcCallContext,
) => RpcHandlerOutput<M> | Promise<RpcHandlerOutput<M>>

export type RpcHandlers<C extends RpcContract> = {
  readonly [K in keyof C['methods']]: C['methods'][K] extends RpcMethodDef
    ? RpcHandler<C['methods'][K]>
    : never
}

export type RpcEventEmitOptions<E extends RpcEventDef> = E extends { readonly scope: 'session' }
  ? { readonly sessionId: string }
  : { readonly sessionId?: string }

export interface RpcRegistration<C extends RpcContract> {
  dispose(): void
  readonly events: {
    emit<K extends RpcEventNames<C>>(
      name: K,
      data: RpcSchemaOutput<RpcEventDefOf<C, K>['data']>,
      ...options: RpcEventDefOf<C, K> extends { readonly scope: 'session' }
        ? [options: { readonly sessionId: string }]
        : [options?: { readonly sessionId?: string }]
    ): void
  }
}

// ── Wire shapes ────────────────────────────────────────────────────────

export interface PluginRpcRequest {
  sessionId?: string
  params?: unknown
}

export interface PluginRpcErrorBody {
  type: string
  message: string
  data?: unknown
}

export interface PluginRpcSuccess {
  ok: true
  data: unknown
}

export interface PluginRpcFailure {
  ok: false
  error: PluginRpcErrorBody
}

export type PluginRpcResponse = PluginRpcSuccess | PluginRpcFailure

/** Registry-internal failure carrying the HTTP status the route should use. */
export interface PluginRpcInvokeFailure extends PluginRpcFailure {
  status: number
}

export type PluginRpcInvokeResult = PluginRpcSuccess | PluginRpcInvokeFailure

/** WS frame pushed for a contract event. No history/replay; clients filter by
 *  pluginId + rpcId + event (+ sessionId for session-scoped events). */
export interface PluginRpcEventFrame {
  pluginId: string
  rpcId: string
  event: string
  sessionId?: string
  data: unknown
}

/** Error thrown by `host.rpc(...)` methods and declared handler errors. */
export class RpcCallError extends Error {
  readonly name = 'RpcCallError'
  constructor(
    readonly type: string,
    message: string,
    readonly data?: unknown,
    readonly status?: number,
  ) {
    super(message)
  }
}

export interface RpcClientOptions {
  /** Required for calling session-scoped methods and subscribing to
   *  session-scoped events; ignored for global ones. */
  sessionId?: string
}

export interface RpcEventEnvelope<C extends RpcContract, K extends RpcEventNames<C>> {
  event: K
  data: RpcSchemaOutput<RpcEventDefOf<C, K>['data']>
  sessionId?: string
}

type RpcMethodArgs<M extends RpcMethodDef> = undefined extends RpcSchemaInput<M['input']>
  ? [input?: RpcSchemaInput<M['input']>]
  : [input: RpcSchemaInput<M['input']>]

export type RpcClient<C extends RpcContract> = {
  readonly [K in keyof C['methods']]: C['methods'][K] extends RpcMethodDef
    ? (...args: RpcMethodArgs<C['methods'][K]>) => Promise<RpcSchemaOutput<C['methods'][K]['output']>>
    : never
} & {
  readonly events: {
    on<K extends RpcEventNames<C>>(
      name: K,
      listener: (event: RpcEventEnvelope<C, K>) => void,
    ): () => void
  }
}

// ── Validation helpers ─────────────────────────────────────────────────

function issueText(issue: { message?: unknown; path?: RpcIssue['path'] }): string {
  const message = typeof issue.message === 'string' ? issue.message : 'invalid value'
  if (!Array.isArray(issue.path) || issue.path.length === 0) return message
  const path = issue.path
    .map((part) => (typeof part === 'object' && part !== null && 'key' in part ? String(part.key) : String(part)))
    .join('.')
  return path ? `${path}: ${message}` : message
}

function errorIssues(err: unknown): string[] {
  return [err instanceof Error ? err.message : String(err)]
}

function validateWithStandardSync(
  std: { validate: (value: unknown) => unknown },
  value: unknown,
): { ok: true; value: unknown } | { ok: false; issues: string[] } | 'async' {
  let result: unknown
  try {
    result = std.validate(value)
  } catch (err) {
    return { ok: false, issues: errorIssues(err) }
  }
  if (result && typeof (result as { then?: unknown }).then === 'function') return 'async'
  if (isRecord(result) && Array.isArray(result.issues)) {
    return { ok: false, issues: result.issues.map((issue) => issueText(issue as RpcIssue)) }
  }
  if (isRecord(result) && 'value' in result) return { ok: true, value: result.value }
  return { ok: false, issues: ['schema returned no value'] }
}

export type RpcValidationResult =
  | { ok: true; value: unknown }
  | { ok: false; issues: string[] }

export async function validateRpcSchema(schema: RpcSchema, value: unknown): Promise<RpcValidationResult> {
  const std = (schema as { '~standard'?: { validate?: (value: unknown) => unknown } })['~standard']
  if (std && typeof std.validate === 'function') {
    try {
      const result = await std.validate(value)
      if (isRecord(result) && Array.isArray(result.issues)) {
        return { ok: false, issues: result.issues.map((issue) => issueText(issue as RpcIssue)) }
      }
      if (isRecord(result) && 'value' in result) return { ok: true, value: result.value }
      return { ok: false, issues: ['schema returned no value'] }
    } catch (err) {
      return { ok: false, issues: errorIssues(err) }
    }
  }
  const parse = (schema as { parse?: (value: unknown) => unknown }).parse
  if (typeof parse === 'function') {
    try {
      return { ok: true, value: parse.call(schema, value) }
    } catch (err) {
      return { ok: false, issues: errorIssues(err) }
    }
  }
  return { ok: false, issues: ['invalid schema'] }
}

/** Synchronous validation for events (`emit` is synchronous). Returns
 *  `{ ok: false }` for an async-only schema so the caller can surface it. */
export function validateRpcSchemaSync(schema: RpcSchema, value: unknown): RpcValidationResult {
  const std = (schema as { '~standard'?: { validate?: (value: unknown) => unknown } })['~standard']
  if (std && typeof std.validate === 'function') {
    const result = validateWithStandardSync(std as { validate: (value: unknown) => unknown }, value)
    if (result === 'async') return { ok: false, issues: ['async schemas are not supported for events'] }
    return result
  }
  const parse = (schema as { parse?: (value: unknown) => unknown }).parse
  if (typeof parse === 'function') {
    try {
      return { ok: true, value: parse.call(schema, value) }
    } catch (err) {
      return { ok: false, issues: errorIssues(err) }
    }
  }
  return { ok: false, issues: ['invalid schema'] }
}

/** Byte length of the JSON encoding, or null when not JSON-serializable. */
export function jsonByteLength(value: unknown): number | null {
  try {
    const json = JSON.stringify(value)
    if (json === undefined) return null
    return new TextEncoder().encode(json).length
  } catch {
    return null
  }
}

/** Event payloads are JSON objects (non-array) within the size cap. */
export function validateRpcEventData(
  data: unknown,
): { ok: true; bytes: number } | { ok: false; error: string } {
  if (!isRecord(data)) return { ok: false, error: 'event data must be a JSON object' }
  const bytes = jsonByteLength(data)
  if (bytes === null) return { ok: false, error: 'event data is not JSON-serializable' }
  if (bytes > PLUGIN_RPC_EVENT_MAX_BYTES) {
    return { ok: false, error: `event data exceeds ${PLUGIN_RPC_EVENT_MAX_BYTES} bytes` }
  }
  return { ok: true, bytes }
}
