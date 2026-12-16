import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readdirSync, rmSync } from 'node:fs'
import { ToolServerRegistry } from '../tool-servers/registry.js'
import { HOST_TOOL_PLUGIN_ID } from '../../shared/first-party.js'
import { registerConfigToolServers } from './config-tools.js'
import { McpConfigStore } from '../mcp-config.js'
import { createMcpServer } from '../mcp-ops.js'
import { PresetStore } from '../preset-store.js'
import { createPresetResolver } from '../preset-resolver.js'
import { tempDir, pluginToolCtx } from '../__test-utils__/index.js'
import type { SessionManager } from '../session-manager.js'

const BUILTIN = `version: 1
name: builtin-agent
enabled: true
description: Built in
prompt: You are built in.
`

function resultText(r: { content?: Array<{ type?: string; text?: string }> }): string {
  return r.content?.find((c) => c.type === 'text')?.text ?? ''
}

describe('registerConfigToolServers', () => {
  let dir: string
  let mcpStore: McpConfigStore
  let presetStore: PresetStore
  let presetResolver: ReturnType<typeof createPresetResolver>
  let onAgentsChange: ReturnType<typeof vi.fn>
  beforeEach(async () => {
    dir = tempDir('config-tools')
    mcpStore = new McpConfigStore({ stateDir: dir })
    await mcpStore.load()
    presetStore = new PresetStore({ stateDir: dir, builtins: [BUILTIN] })
    await presetStore.load()
    presetResolver = createPresetResolver(presetStore, {
      toolServerNames: () => ['git-tools'],
      mcpServerNames: () => ['github'],
    })
    onAgentsChange = vi.fn()
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const sm = {
    attachGlobalMcpServer: vi.fn(async () => ({
      alreadyAttached: false,
      added: ['pw'],
      removed: [],
      errors: {},
    })),
    detachGlobalMcpServer: vi.fn(async () => ({
      alreadyAttached: false,
      added: [],
      removed: ['pw'],
      errors: {},
    })),
    reloadSkillsForCwd: vi.fn(async () => ({ reloaded: [], failed: [] })),
    get: vi.fn((id: string) => ({ id, cwd: '/repo' })),
  } as unknown as SessionManager

  function register(registry: ToolServerRegistry) {
    registerConfigToolServers({
      registry,
      sm,
      mcpStore,
      presetStore,
      presetResolver,
      onAgentsChange,
      stateDir: dir,
    })
  }

  it('registers the three servers under the host identity and is idempotent', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    register(registry)
    expect(
      registry
        .list()
        .map((s) => s.serverId)
        .sort(),
    ).toEqual(['agent-tools', 'mcp-tools', 'skills-tools'])
    for (const name of ['skills-tools', 'mcp-tools', 'agent-tools']) {
      const server = registry.get(name)!
      expect(server.defaultEnabled).toBe(true)
      expect(server.requiresCwd).toBe(false)
      expect(server.pluginId).toBe(HOST_TOOL_PLUGIN_ID)
      expect(server.source).toBe('bundled')
      expect(server.tools.length).toBeGreaterThan(0)
    }
  })

  it('derives the read-only / mutating FQN sets from the tool annotations', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const readOnly = registry.readOnlyToolFqns()
    expect(readOnly).toEqual(
      new Set([
        'mcp__skills-tools__list',
        'mcp__skills-tools__get',
        'mcp__skills-tools__validate',
        'mcp__mcp-tools__list',
        'mcp__mcp-tools__get',
        'mcp__agent-tools__list',
        'mcp__agent-tools__get',
        'mcp__agent-tools__validate',
      ]),
    )
    const mutating = registry.mutatingToolFqns()
    for (const fqn of [
      'mcp__skills-tools__create',
      'mcp__mcp-tools__add',
      'mcp__agent-tools__create',
      'mcp__agent-tools__update',
      'mcp__agent-tools__delete',
    ]) {
      expect(mutating.has(fqn)).toBe(true)
    }
    for (const fqn of readOnly) expect(mutating.has(fqn)).toBe(false)
  })

  it('builds a session-bound in-process server from the registry', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const built = registry.build({ serverId: 'mcp-tools', sessionId: 's1', cwd: '/repo' })
    expect(built?.type).toBe('sdk')
    expect(built?.name).toBe('mcp-tools')
  })

  it('createContext reads the calling session cwd from the manager', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const ctx = registry.get('skills-tools')!.createContext({
      sessionId: 's1',
      signal: new AbortController().signal,
      toolCallId: 'call-1',
    })
    expect(ctx.pluginId).toBe(HOST_TOOL_PLUGIN_ID)
    expect(ctx.sessionId).toBe('s1')
    expect(ctx.cwd).toBe('/repo')
    expect(sm.get).toHaveBeenCalledWith('s1')
  })

  it('wires mcp-tools add to the store and the calling session', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const tool = registry.get('mcp-tools')!.tools.find((t) => t.name === 'add')!
    const res = await tool.handler(
      { name: 'pw', command: 'node', args: ['x.js'] } as never,
      pluginToolCtx({ sessionId: 's1' }),
    )
    expect(res.isError ?? false).toBe(false)
    expect(mcpStore.get('pw')?.command).toBe('node')
    expect(sm.attachGlobalMcpServer).toHaveBeenCalledWith('s1', 'pw')
  })

  it('mcp-tools list never exposes env/header values', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    createMcpServer(mcpStore, { name: 'pw', command: 'node', env: { TOKEN: 's3cr3t' } })
    const tool = registry.get('mcp-tools')!.tools.find((t) => t.name === 'list')!
    const res = await tool.handler({} as never, pluginToolCtx({ sessionId: 's1' }))
    const body = resultText(res)
    expect(body).toContain('envKeys')
    expect(body).not.toContain('s3cr3t')
  })

  it('wires agent-tools CRUD to the preset store and notifies agents changes', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const tool = (name: string) => registry.get('agent-tools')!.tools.find((t) => t.name === name)!
    const ctx = pluginToolCtx({ sessionId: 's1' })

    const created = await tool('create').handler(
      { name: 'reviewer', description: 'Reviews code', prompt: 'You review.' } as never,
      ctx,
    )
    expect(created.isError ?? false).toBe(false)
    expect(presetStore.get('reviewer')?.prompt).toBe('You review.')
    expect(onAgentsChange).toHaveBeenCalledTimes(1)

    const got = JSON.parse(resultText(await tool('get').handler({ name: 'reviewer' } as never, ctx)))
    expect(got.preset).toMatchObject({ name: 'reviewer', source: 'custom' })
    expect(got.yaml).toContain('name: reviewer')

    const listed = JSON.parse(resultText(await tool('list').handler({} as never, ctx)))
    expect(listed.presets.map((preset: { name: string }) => preset.name)).toEqual([
      'builtin-agent',
      'reviewer',
    ])

    const updatedYaml = `version: 1
name: reviewer
enabled: true
description: Updated
prompt: You review thoroughly.
`
    const updated = await tool('update').handler({ name: 'reviewer', yaml: updatedYaml } as never, ctx)
    expect(updated.isError ?? false).toBe(false)
    expect(presetStore.get('reviewer')?.description).toBe('Updated')
    expect(onAgentsChange).toHaveBeenCalledTimes(2)

    const deleted = await tool('delete').handler({ name: 'reviewer' } as never, ctx)
    expect(deleted.isError ?? false).toBe(false)
    expect(presetStore.getPreset('reviewer')).toBeUndefined()
    expect(onAgentsChange).toHaveBeenCalledTimes(3)
  })

  it('agent-tools rejects invalid YAML and built-in mutations without notifying', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const tool = (name: string) => registry.get('agent-tools')!.tools.find((t) => t.name === name)!
    const ctx = pluginToolCtx({ sessionId: 's1' })

    const invalid = await tool('create').handler(
      { yaml: 'version: 1\nname: bad\nenabled: true\ndescription: Bad\nprompt: ""\n' } as never,
      ctx,
    )
    expect(invalid.isError).toBe(true)
    expect(resultText(invalid)).toMatch(/invalid preset YAML/)
    expect(resultText(invalid)).toMatch(/prompt/)
    expect(presetStore.getPreset('bad')).toBeUndefined()
    expect(readdirSync(presetStore.presetsDir).filter((file) => file.endsWith('.yml'))).toEqual([])

    const duplicateBuiltin = await tool('create').handler({ yaml: BUILTIN } as never, ctx)
    expect(duplicateBuiltin.isError).toBe(true)
    expect(resultText(duplicateBuiltin)).toMatch(/already exists/)

    const builtinUpdate = await tool('update').handler(
      {
        name: 'builtin-agent',
        yaml: 'version: 1\nname: builtin-agent\nenabled: true\ndescription: X\nprompt: Y\n',
      } as never,
      ctx,
    )
    expect(builtinUpdate.isError).toBe(true)
    expect(resultText(builtinUpdate)).toMatch(/built-in and read-only/)

    const builtinDelete = await tool('delete').handler({ name: 'builtin-agent' } as never, ctx)
    expect(builtinDelete.isError).toBe(true)
    expect(resultText(builtinDelete)).toMatch(/built-in and read-only/)
    expect(onAgentsChange).not.toHaveBeenCalled()
  })

  it('agent-tools folds resolver composition diagnostics into create/get/list results', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const tool = (name: string) => registry.get('agent-tools')!.tools.find((t) => t.name === name)!
    const ctx = pluginToolCtx({ sessionId: 's1' })
    const yaml = `version: 1
name: bad-ref
enabled: true
description: Bad ref
prompt: You are bad-ref.
composition:
  mcpServers: [nope]
`

    const created = await tool('create').handler({ yaml } as never, ctx)
    expect(created.isError ?? false).toBe(false)
    const createdBody = JSON.parse(resultText(created))
    expect(
      createdBody.diagnostics.some(
        (diagnostic: { severity: string; message: string }) =>
          diagnostic.severity === 'error' && diagnostic.message.includes('nope'),
      ),
    ).toBe(true)

    const listed = JSON.parse(resultText(await tool('list').handler({} as never, ctx)))
    const badRef = listed.presets.find((preset: { name: string }) => preset.name === 'bad-ref')
    expect(
      badRef.diagnostics.some(
        (diagnostic: { severity: string; message: string }) =>
          diagnostic.severity === 'error' && diagnostic.message.includes('nope'),
      ),
    ).toBe(true)
  })
})
