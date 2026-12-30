import { describe, expect, it } from 'vitest'
import {
  defineManifest,
  definePlugin,
  defineTool,
  defineToolServer,
  fail,
  ok,
  type CallToolResult,
  PLUGIN_API_VERSION,
  type PluginPanelNode,
  type PluginPanelViewContext,
  type PluginPanelViewDefinition,
  type PluginClientHostApi,
  type RpcClient,
  defineRpc,
  isRpcCallError,
  rpcEmptyInput,
  rpcOptionalNumber,
  rpcOptionalString,
  rpcOptionalStringArray,
  rpcParams,
  rpcPassthroughOutput,
  rpcRequiredString,
  rpcSchema,
  z,
} from '../src/index.js'

describe('plugin SDK v2', () => {
  it('defines a manifest with the v2 discriminator and pluginApi engine', () => {
    const manifest = defineManifest({
      manifestVersion: 2,
      id: 'com.example.hello',
      name: 'Hello',
      version: '1.0.0',
      engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: [],
      contributes: {},
    })
    expect(manifest.id).toBe('com.example.hello')
    expect(PLUGIN_API_VERSION).toBe('2.14.0')
  })

  it('rejects a v1 manifest and a manifest without a runtime entry', () => {
    expect(() => defineManifest({ manifestVersion: 1 } as never)).toThrow(/manifestVersion/)
    expect(() =>
      defineManifest({
        manifestVersion: 2,
        id: 'x',
        name: 'x',
        version: '1.0.0',
        engines: { claudeReactWeb: '*', pluginApi: '*', node: '*' },
        runtime: {},
        permissions: [],
        contributes: {},
      }),
    ).toThrow(/at least one of service \/ client/)
  })

  it('requires activate() on a service module', () => {
    expect(() => definePlugin({} as never)).toThrow(/activate/)
    const mod = definePlugin({ activate: () => {} })
    expect(typeof mod.activate).toBe('function')
  })

  it('declares a tool server and rejects duplicate tool names', () => {
    const ping = defineTool({
      name: 'ping',
      description: 'Ping',
      input: { message: z.string() },
      handler: async ({ message }) => ok(message),
    })
    expect(defineToolServer({ tools: [ping] }).tools).toHaveLength(1)
    expect(() => defineToolServer({ tools: [ping, ping] })).toThrow(/duplicate/)
  })

  it('accepts text and image content blocks', () => {
    const result: CallToolResult = {
      content: [
        { type: 'text', text: 'screenshot' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
    }
    expect(result.content).toHaveLength(2)
    expect(result.content[1]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' })
  })

  it('builds MCP results without importing the MCP SDK', () => {
    expect(ok('hello').content[0]).toEqual({ type: 'text', text: 'hello' })
    const json = ok({ a: 1 }).content[0]
    expect(json?.type === 'text' ? json.text : null).toBe('{\n  "a": 1\n}')
    expect(fail('boom').isError).toBe(true)
  })

  it('declares typed RPC contracts and infers client method types', async () => {
    const DemoRpc = defineRpc({
      id: 'demo',
      methods: {
        echo: {
          input: z.object({ text: z.string() }),
          output: z.object({ text: z.string() }),
        },
        count: {
          input: rpcSchema((value) => {
            if (typeof value !== 'number') throw new Error('number required')
            return value
          }),
          output: rpcSchema((value) => Number(value)),
        },
      },
      events: {
        changed: { data: z.object({ at: z.number() }) },
      },
    })
    expect(DemoRpc.id).toBe('demo')
    expect(() => defineRpc({ id: 'bad id', methods: {} } as never)).toThrow(/contract id/)
    expect(() => defineRpc({ id: 'x', methods: {} } as never)).toThrow(/at least one method/)

    const input = z.object({ text: z.string() })
    expect(input['~standard'].validate({ text: 'hi' })).toEqual({ value: { text: 'hi' } })

    const checkTypes = (client: RpcClient<typeof DemoRpc>, host: PluginClientHostApi) => {
      void client.echo({ text: 'x' }).then((out) => {
        const text: string = out.text
        return text
      })
      void client.count(2).then((out) => {
        const n: number = out
        return n
      })
      client.events.on('changed', (ev) => {
        const at: number = ev.data.at
        return at
      })
      void host.rpc(DemoRpc, { sessionId: 's' })
    }
    expect(typeof checkTypes).toBe('function')

    const err = Object.assign(new Error('busy'), { name: 'RpcCallError', type: 'busy', data: { retryAfterMs: 1 }, status: 422 })
    expect(isRpcCallError(err)).toBe(true)
    expect(isRpcCallError(new Error('x'))).toBe(false)
  })

  it('ships the RPC contract helper schemas', async () => {
    const std = (schema: { '~standard': { validate(value: unknown): unknown } }) => schema['~standard'].validate
    const params = rpcParams((o) => ({
      name: rpcRequiredString(o, 'name'),
      note: rpcOptionalString(o, 'note'),
      count: rpcOptionalNumber(o, 'count'),
      tags: rpcOptionalStringArray(o, 'tags'),
    }))
    expect(std(params)({ name: 'a', count: 2, tags: ['x'] })).toEqual({
      value: { name: 'a', note: undefined, count: 2, tags: ['x'] },
    })
    expect(await std(params)(null)).toMatchObject({ issues: [{ message: 'params must be an object' }] })

    const empty = rpcEmptyInput()
    expect(std(empty)(undefined)).toEqual({ value: undefined })
    expect(std(empty)({})).toEqual({ value: undefined })
    expect(await std(empty)({ a: 1 })).toMatchObject({ issues: [{ message: 'params must be empty' }] })

    const passthrough = rpcPassthroughOutput<number>()
    expect(std(passthrough)(7)).toEqual({ value: 7 })
    const checked = rpcPassthroughOutput((value) => Number(value))
    expect(std(checked)('8')).toEqual({ value: 8 })
  })

  it('declares the 2.10 host-rendered panel view surface', () => {
    const definition: PluginPanelViewDefinition = {
      create(context: PluginPanelViewContext) {
        expect(context.pluginId).toBe('com.example.panel')
        expect(context.panelId).toBe('memory')
        expect(context.sessionId).toBe('s-1')
        expect(context.cwd).toBe('/repo')
        expect(context.services?.locale).toBe('en')
        return {
          render: (): PluginPanelNode => ({
            type: 'page',
            props: { viewKey: 'list' },
            children: [{ type: 'header', props: { title: 'Memory' } }, 'row'],
          }),
        }
      },
    }
    const view = definition.create({
      pluginId: 'com.example.panel',
      panelId: 'memory',
      sessionId: 's-1',
      cwd: '/repo',
      services: { locale: 'en' },
      invalidate: () => {},
      close: () => {},
    })
    const tree = view.render()
    expect(tree.type).toBe('page')
    expect(tree.children).toHaveLength(2)
  })
})
