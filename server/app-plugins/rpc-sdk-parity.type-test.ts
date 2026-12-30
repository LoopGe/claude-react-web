// Compile-time drift guard between the host's internal RPC contract module
// (`shared/app-plugins/rpc.ts`) and the published SDK mirror
// (`packages/plugin-api/src/rpc.ts`). Both are imported by the host and by
// plugin bundles respectively; adding or changing a contract shape on one side
// must update the other in the same change.
import { expectTypeOf } from 'vitest'
import type * as Host from '../../shared/app-plugins/rpc.js'
import type * as Sdk from '../../packages/plugin-api/src/rpc.js'

// ── Primitive schema + contract vocabulary ──────────────────────────────

expectTypeOf<Host.RpcScope>().toEqualTypeOf<Sdk.RpcScope>()
expectTypeOf<Host.RpcIssue>().toEqualTypeOf<Sdk.RpcIssue>()
expectTypeOf<Host.RpcValidateResult<string>>().toEqualTypeOf<Sdk.RpcValidateResult<string>>()
expectTypeOf<Host.RpcStandardSchema<string, number>>().toEqualTypeOf<Sdk.RpcStandardSchema<string, number>>()
expectTypeOf<Host.RpcParseSchema<number>>().toEqualTypeOf<Sdk.RpcParseSchema<number>>()
expectTypeOf<Host.RpcSchema>().toEqualTypeOf<Sdk.RpcSchema>()
expectTypeOf<Host.RpcSchemaInput<Host.RpcStandardSchema<string, number>>>().toEqualTypeOf<
  Sdk.RpcSchemaInput<Sdk.RpcStandardSchema<string, number>>
>()
expectTypeOf<Host.RpcSchemaOutput<Host.RpcStandardSchema<string, number>>>().toEqualTypeOf<
  Sdk.RpcSchemaOutput<Sdk.RpcStandardSchema<string, number>>
>()
expectTypeOf<Host.RpcMethodDef>().toEqualTypeOf<Sdk.RpcMethodDef>()
expectTypeOf<Host.RpcEventDef>().toEqualTypeOf<Sdk.RpcEventDef>()
expectTypeOf<Host.RpcContract>().toEqualTypeOf<Sdk.RpcContract>()

// ── Concrete contract used for instantiated generics ────────────────────

type SampleContract = {
  readonly id: 'sample'
  readonly methods: {
    readonly ping: {
      readonly scope: 'session'
      readonly input: Host.RpcStandardSchema<void, void>
      readonly output: Host.RpcStandardSchema<{ readonly pong: boolean }, { readonly pong: boolean }>
    }
    readonly echo: {
      readonly input: Host.RpcStandardSchema<string, string>
      readonly output: Host.RpcStandardSchema<string, string>
    }
  }
  readonly events: {
    readonly changed: {
      readonly scope: 'session'
      readonly data: Host.RpcStandardSchema<{ readonly at: number }, { readonly at: number }>
    }
  }
}
type PingDef = SampleContract['methods']['ping']
type ChangedEvent = SampleContract['events']['changed']

// ── Handler + registration vocabulary ───────────────────────────────────

expectTypeOf<Host.RpcSessionInfo>().toEqualTypeOf<Sdk.RpcSessionInfo>()
expectTypeOf<Host.RpcCallContext>().toMatchTypeOf<Sdk.RpcCallContext>()
expectTypeOf<Sdk.RpcCallContext>().toMatchTypeOf<Host.RpcCallContext>()
expectTypeOf<Host.RpcHandler<PingDef>>().toMatchTypeOf<Sdk.RpcHandler<PingDef>>()
expectTypeOf<Sdk.RpcHandler<PingDef>>().toMatchTypeOf<Host.RpcHandler<PingDef>>()
expectTypeOf<Host.RpcHandlers<SampleContract>>().toMatchTypeOf<Sdk.RpcHandlers<SampleContract>>()
expectTypeOf<Sdk.RpcHandlers<SampleContract>>().toMatchTypeOf<Host.RpcHandlers<SampleContract>>()
expectTypeOf<Host.RpcEventEmitOptions<ChangedEvent>>().toEqualTypeOf<Sdk.RpcEventEmitOptions<ChangedEvent>>()
expectTypeOf<Host.RpcRegistration<SampleContract>>().toMatchTypeOf<Sdk.RpcRegistration<SampleContract>>()
expectTypeOf<Sdk.RpcRegistration<SampleContract>>().toMatchTypeOf<Host.RpcRegistration<SampleContract>>()
expectTypeOf<Host.RpcHandlerError>().toMatchTypeOf<Sdk.RpcHandlerError>()
expectTypeOf<Sdk.RpcHandlerError>().toMatchTypeOf<Host.RpcHandlerError>()

// ── Client vocabulary ───────────────────────────────────────────────────

expectTypeOf<Host.RpcClientOptions>().toEqualTypeOf<Sdk.RpcClientOptions>()
expectTypeOf<Host.RpcEventEnvelope<SampleContract, 'changed'>>().toMatchTypeOf<
  Sdk.RpcEventEnvelope<SampleContract, 'changed'>
>()
expectTypeOf<Sdk.RpcEventEnvelope<SampleContract, 'changed'>>().toMatchTypeOf<
  Host.RpcEventEnvelope<SampleContract, 'changed'>
>()
expectTypeOf<Host.RpcClient<SampleContract>>().toMatchTypeOf<Sdk.RpcClient<SampleContract>>()
expectTypeOf<Sdk.RpcClient<SampleContract>>().toMatchTypeOf<Host.RpcClient<SampleContract>>()
// The host's class is assignable to the SDK interface; the SDK interface is
// intentionally wider (`name: string` from Error vs the host's literal).
expectTypeOf<Host.RpcCallError>().toMatchTypeOf<Sdk.RpcCallError>()
expectTypeOf<Host.RpcCallError['name']>().toEqualTypeOf<'RpcCallError'>()

// ── Instantiated contract inference ─────────────────────────────────────

expectTypeOf<Host.RpcMethodNames<SampleContract>>().toEqualTypeOf<'ping' | 'echo'>()
expectTypeOf<Sdk.RpcMethodNames<SampleContract>>().toEqualTypeOf<'ping' | 'echo'>()
expectTypeOf<Host.RpcEventNames<SampleContract>>().toEqualTypeOf<'changed'>()
expectTypeOf<Sdk.RpcEventNames<SampleContract>>().toEqualTypeOf<'changed'>()
expectTypeOf<Host.RpcEventDefOf<SampleContract, 'changed'>>().toEqualTypeOf<ChangedEvent>()
expectTypeOf<Sdk.RpcEventDefOf<SampleContract, 'changed'>>().toEqualTypeOf<ChangedEvent>()

// ── Helper function signatures ──────────────────────────────────────────

expectTypeOf<typeof Host.defineRpc>().toEqualTypeOf<typeof Sdk.defineRpc>()
expectTypeOf<typeof Host.rpcSchema>().toEqualTypeOf<typeof Sdk.rpcSchema>()
expectTypeOf<typeof Host.rpcParams>().toEqualTypeOf<typeof Sdk.rpcParams>()
expectTypeOf<typeof Host.rpcEmptyInput>().toEqualTypeOf<typeof Sdk.rpcEmptyInput>()
expectTypeOf<typeof Host.rpcPassthroughOutput>().toEqualTypeOf<typeof Sdk.rpcPassthroughOutput>()
expectTypeOf<typeof Host.rpcOptionalString>().toEqualTypeOf<typeof Sdk.rpcOptionalString>()
expectTypeOf<typeof Host.rpcRequiredString>().toEqualTypeOf<typeof Sdk.rpcRequiredString>()
expectTypeOf<typeof Host.rpcOptionalNumber>().toEqualTypeOf<typeof Sdk.rpcOptionalNumber>()
expectTypeOf<typeof Host.rpcOptionalStringArray>().toEqualTypeOf<typeof Sdk.rpcOptionalStringArray>()
expectTypeOf<typeof Host.isRpcHandlerError>().toEqualTypeOf<typeof Sdk.isRpcHandlerError>()
