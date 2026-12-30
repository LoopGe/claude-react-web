// Compile-time drift guard between the host's client API implementation types
// (`src/app-plugins/plugin-api.ts`, `panel-registry.ts`, `panel-ui-builders.ts`)
// and the published SDK's browser-facing mirror
// (`packages/plugin-api/src/client.ts`). The host implementation must satisfy
// the published contract; adding or renaming a member on one side fails here.
import { expectTypeOf } from 'vitest'
import type {
  PluginClientHostApi as SdkClientHostApi,
  PluginPanelContext as SdkPanelContext,
  PluginPanelMediaUpdate as SdkPanelMediaUpdate,
  PluginPanelRpcEvent as SdkPanelRpcEvent,
  PluginPanelServices as SdkPanelServices,
  PluginPanelStateUpdate as SdkPanelStateUpdate,
  RpcClient as SdkRpcClient,
} from '@claude-react-web/plugin-api'
import type { PluginClientHostApi as HostClientHostApi } from './plugin-api.js'
import type { RpcClient as HostRpcClient, RpcStandardSchema as HostRpcStandardSchema } from '../../shared/app-plugins/rpc.js'
import type {
  PluginPanelContext as HostPanelContext,
  PluginPanelMediaUpdate as HostPanelMediaUpdate,
  PluginPanelRpcEvent as HostPanelRpcEvent,
  PluginPanelServices as HostPanelServices,
  PluginPanelStateUpdate as HostPanelStateUpdate,
} from './panel-registry.js'

// ── Client host API ─────────────────────────────────────────────────────

expectTypeOf<keyof HostClientHostApi>().toEqualTypeOf<keyof SdkClientHostApi>()

type SampleRpcContract = {
  readonly id: 'sample'
  readonly methods: {
    readonly ping: {
      readonly scope: 'session'
      readonly input: HostRpcStandardSchema<void, void>
      readonly output: HostRpcStandardSchema<{ readonly ok: true }, { readonly ok: true }>
    }
  }
}
declare const hostApi: HostClientHostApi
declare const sdkApi: SdkClientHostApi
declare const sampleRpcContract: SampleRpcContract

// Generic `rpc` methods are compared through a concrete contract; comparing
// the raw generic signatures trips over the mirrored constraint identity.
expectTypeOf(hostApi.rpc(sampleRpcContract, { sessionId: 's' })).toMatchTypeOf<
  SdkRpcClient<SampleRpcContract>
>()
expectTypeOf(sdkApi.rpc(sampleRpcContract, { sessionId: 's' })).toMatchTypeOf<
  HostRpcClient<SampleRpcContract>
>()
// The host context carries a few host-only optional fields (e.g. `actionId`);
// what the SDK allows must remain callable against the host.
expectTypeOf<HostClientHostApi['executeCommand']>().toMatchTypeOf<SdkClientHostApi['executeCommand']>()
expectTypeOf<HostClientHostApi['sessionRpc']>().toEqualTypeOf<SdkClientHostApi['sessionRpc']>()
expectTypeOf<HostClientHostApi['updateSessionSettings']>().toEqualTypeOf<
  SdkClientHostApi['updateSessionSettings']
>()
expectTypeOf<HostClientHostApi['log']>().toEqualTypeOf<SdkClientHostApi['log']>()
expectTypeOf<HostClientHostApi['pluginId']>().toEqualTypeOf<SdkClientHostApi['pluginId']>()
expectTypeOf<HostClientHostApi['version']>().toEqualTypeOf<SdkClientHostApi['version']>()
expectTypeOf<HostClientHostApi['ui']>().toMatchTypeOf<SdkClientHostApi['ui']>()
expectTypeOf<SdkClientHostApi['ui']>().toMatchTypeOf<HostClientHostApi['ui']>()

// ── Panel services + service payloads ───────────────────────────────────

expectTypeOf<keyof HostPanelServices>().toEqualTypeOf<keyof SdkPanelServices>()
expectTypeOf<HostPanelServices>().toMatchTypeOf<SdkPanelServices>()
expectTypeOf<HostPanelStateUpdate>().toEqualTypeOf<SdkPanelStateUpdate>()
expectTypeOf<HostPanelRpcEvent>().toEqualTypeOf<SdkPanelRpcEvent>()
expectTypeOf<HostPanelMediaUpdate>().toEqualTypeOf<SdkPanelMediaUpdate>()
expectTypeOf<HostPanelServices['notify']>().toEqualTypeOf<SdkPanelServices['notify']>()
expectTypeOf<HostPanelServices['watchPanelState']>().toEqualTypeOf<SdkPanelServices['watchPanelState']>()
expectTypeOf<HostPanelServices['watchPanelMedia']>().toEqualTypeOf<SdkPanelServices['watchPanelMedia']>()
expectTypeOf<HostPanelServices['watchRpcEvent']>().toEqualTypeOf<SdkPanelServices['watchRpcEvent']>()
expectTypeOf<HostPanelServices['translate']>().toMatchTypeOf<SdkPanelServices['translate']>()
expectTypeOf<SdkPanelServices['translate']>().toMatchTypeOf<HostPanelServices['translate']>()
expectTypeOf<HostPanelServices['translatePlural']>().toMatchTypeOf<SdkPanelServices['translatePlural']>()
expectTypeOf<SdkPanelServices['translatePlural']>().toMatchTypeOf<HostPanelServices['translatePlural']>()
expectTypeOf<HostPanelServices['locale']>().toEqualTypeOf<SdkPanelServices['locale']>()
// The SDK deliberately erases the Git snapshot frame to `unknown` so plugin
// code does not import host wire types; a callback written against `unknown`
// is accepted by the host's concrete `WsGitSnapshot` listener parameter.
expectTypeOf<NonNullable<HostPanelServices['watchGitSnapshot']>>().toMatchTypeOf<
  NonNullable<SdkPanelServices['watchGitSnapshot']>
>()

// ── Panel context ───────────────────────────────────────────────────────

expectTypeOf<keyof HostPanelContext>().toEqualTypeOf<keyof SdkPanelContext>()
expectTypeOf<HostPanelContext>().toMatchTypeOf<SdkPanelContext>()
