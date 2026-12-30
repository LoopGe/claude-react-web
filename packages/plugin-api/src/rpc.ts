// Typed RPC contracts for @claude-react-web/plugin-api (plugin API 2.13).
//
// Self-contained mirror of `shared/app-plugins/rpc.ts` (the host imports the
// shared copy; the published SDK keeps its own to avoid importing host
// internals). Keep the two shapes in sync; `packages/plugin-api/test/sdk.test.ts`
// pins the contract-helper behavior.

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
  readonly scope?: RpcScope
  readonly input: RpcSchema
  readonly output: RpcSchema
  readonly errors?: Readonly<Record<string, RpcSchema>>
  readonly timeoutMs?: number
}

export interface RpcEventDef {
  readonly scope?: RpcScope
  readonly data: RpcSchema
}

export interface RpcContract {
  readonly id: string
  readonly methods: Readonly<Record<string, RpcMethodDef>>
  readonly events?: Readonly<Record<string, RpcEventDef>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRpcSchema(value: unknown): boolean {
  if (!isRecord(value)) return false
  const std = value['~standard']
  if (isRecord(std) && typeof std.validate === 'function') return true
  return typeof value.parse === 'function'
}

/** Identity + cheap shape validation for a typed RPC contract. The host
 *  validates again at registration (a zero-dependency plugin need not import
 *  this helper). */
export function defineRpc<C extends RpcContract>(contract: C): C {
  if (!isRecord(contract)) throw new Error('RPC contract must be an object')
  if (typeof contract.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(contract.id)) {
    throw new Error('RPC contract id must match [A-Za-z0-9._-]{1,64}')
  }
  if (!isRecord(contract.methods) || Object.keys(contract.methods).length === 0) {
    throw new Error(`RPC contract '${contract.id}' must declare at least one method`)
  }
  for (const [name, def] of Object.entries(contract.methods)) {
    if (!isRecord(def)) throw new Error(`RPC method '${contract.id}.${name}' must be an object`)
    if (!isRpcSchema(def.input)) throw new Error(`RPC method '${contract.id}.${name}' needs an input schema`)
    if (!isRpcSchema(def.output)) throw new Error(`RPC method '${contract.id}.${name}' needs an output schema`)
    if (def.scope !== undefined && def.scope !== 'global' && def.scope !== 'session') {
      throw new Error(`RPC method '${contract.id}.${name}' scope must be 'global' or 'session'`)
    }
    if (def.timeoutMs !== undefined && (typeof def.timeoutMs !== 'number' || !Number.isFinite(def.timeoutMs))) {
      throw new Error(`RPC method '${contract.id}.${name}' timeoutMs must be a finite number`)
    }
    if (def.errors !== undefined) {
      if (!isRecord(def.errors)) throw new Error(`RPC method '${contract.id}.${name}' errors must be an object`)
      for (const [type, schema] of Object.entries(def.errors)) {
        if (!isRpcSchema(schema)) {
          throw new Error(`RPC method '${contract.id}.${name}' error '${type}' needs a data schema`)
        }
      }
    }
  }
  if (contract.events !== undefined) {
    if (!isRecord(contract.events)) throw new Error(`RPC contract '${contract.id}' events must be an object`)
    for (const [name, def] of Object.entries(contract.events)) {
      if (!isRecord(def)) throw new Error(`RPC event '${contract.id}.${name}' must be an object`)
      if (!isRpcSchema(def.data)) throw new Error(`RPC event '${contract.id}.${name}' needs a data schema`)
      if (def.scope !== undefined && def.scope !== 'global' && def.scope !== 'session') {
        throw new Error(`RPC event '${contract.id}.${name}' scope must be 'global' or 'session'`)
      }
    }
  }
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

/** Error thrown by `host.rpc(...)` methods (interface form, like
 *  `SessionRpcError`, so plugins can type catch branches without importing
 *  host internals). Check with `isRpcCallError`. */
export interface RpcCallError extends Error {
  readonly type: string
  readonly data?: unknown
  readonly status?: number
}

export function isRpcCallError(value: unknown): value is RpcCallError {
  return (
    value instanceof Error &&
    value.name === 'RpcCallError' &&
    typeof (value as { type?: unknown }).type === 'string'
  )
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

/** Typed declared-error handle returned by `call.error(...)` and usable as a
 *  thrown/returned handler result. */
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
   *  (schema defaults + the session's explicit overrides); present on
   *  session-scoped calls, `{}` when the plugin declares no settings. */
  readonly sessionSettings?: Readonly<Record<string, boolean | string>>
  readonly signal: AbortSignal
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
