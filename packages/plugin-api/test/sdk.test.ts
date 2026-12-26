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
    expect(PLUGIN_API_VERSION).toBe('2.11.0')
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
