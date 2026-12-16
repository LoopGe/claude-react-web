import { describe, it, expect, beforeEach, vi } from 'vitest'
import { pluginToolCtx } from '../__test-utils__/index.js'
import type { PresetDetail } from '../preset-ops.js'
import {
  AGENT_MUTATING_TOOLS,
  AGENT_READ_ONLY_TOOLS,
  buildAgentTools,
  createAgentTools,
  type AgentPresetCreateInput,
} from './agent-tools.js'

const preset = {
  name: 'reviewer',
  description: 'Reviews code',
  enabled: true,
  source: 'custom' as const,
  diagnostics: [],
}

const detail: PresetDetail = {
  preset,
  yaml: 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: You review.\n',
  diagnostics: [],
}

const VALID_YAML = detail.yaml

function makeHost() {
  return {
    list: vi.fn(() => [preset]),
    get: vi.fn((name: string): PresetDetail | null => (name === 'reviewer' ? detail : null)),
    create: vi.fn(async (_input: AgentPresetCreateInput) => detail),
    update: vi.fn(async (_name: string, _yaml: string) => detail),
    remove: vi.fn(async (_name: string) => {}),
  }
}

let host: ReturnType<typeof makeHost>

function call(name: string, input: unknown) {
  const def = buildAgentTools(host).find((t) => t.name === name)
  if (!def) throw new Error(`no tool ${name}`)
  return def.handler(input as never, pluginToolCtx())
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.find((c) => c.type === 'text')?.text ?? ''

beforeEach(() => {
  host = makeHost()
})

describe('agent-tools', () => {
  it('pins the read-only and mutating sets and the per-tool annotations exactly', () => {
    expect([...AGENT_READ_ONLY_TOOLS].sort()).toEqual(['get', 'list', 'validate'])
    expect([...AGENT_MUTATING_TOOLS].sort()).toEqual(['create', 'delete', 'update'])
    const tools = buildAgentTools(host)
    const readOnlyHintOf = (name: string) => {
      const def = tools.find((t) => t.name === name)
      if (!def) throw new Error(`no tool ${name}`)
      return def.annotations?.readOnlyHint
    }
    for (const name of ['list', 'get', 'validate']) {
      expect(readOnlyHintOf(name)).toBe(true)
    }
    for (const name of ['create', 'update', 'delete']) {
      expect(readOnlyHintOf(name) ?? false).toBe(false)
    }
  })

  it('keeps the annotation-derived sets equal to the exported sets', () => {
    const tools = buildAgentTools(host)
    const annotatedReadOnly = new Set(
      tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
    )
    const annotatedMutating = new Set(
      tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name),
    )
    expect(annotatedReadOnly).toEqual(AGENT_READ_ONLY_TOOLS)
    expect(annotatedMutating).toEqual(AGENT_MUTATING_TOOLS)
  })

  it('exposes exactly the six preset tools', () => {
    expect(buildAgentTools(host).map((t) => t.name)).toEqual([
      'list',
      'get',
      'validate',
      'create',
      'update',
      'delete',
    ])
  })

  it('list returns the host catalog summaries', async () => {
    const res = await call('list', {})
    expect(res.isError ?? false).toBe(false)
    expect(host.list).toHaveBeenCalled()
    const body = JSON.parse(text(res))
    expect(body.presets).toEqual([preset])
  })

  it('get returns the detail and errors for an unknown name', async () => {
    const res = await call('get', { name: 'reviewer' })
    expect(host.get).toHaveBeenCalledWith('reviewer')
    const body = JSON.parse(text(res))
    expect(body.preset.name).toBe('reviewer')
    expect(body.yaml).toBe(VALID_YAML)

    const missing = await call('get', { name: 'missing' })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toMatch(/not found/)
  })

  it('validate parses YAML without touching the host', async () => {
    const ok = JSON.parse(text(await call('validate', { yaml: VALID_YAML })))
    expect(ok).toMatchObject({ ok: true, diagnostics: [], name: 'reviewer', description: 'Reviews code' })

    const bad = JSON.parse(
      text(
        await call('validate', {
          yaml: 'version: 1\nname: bad\nenabled: true\ndescription: Bad\nprompt: ""\n',
        }),
      ),
    )
    expect(bad.ok).toBe(false)
    expect(bad.diagnostics.length).toBeGreaterThan(0)
    expect(host.create).not.toHaveBeenCalled()
    expect(host.update).not.toHaveBeenCalled()
  })

  it('create forwards the minimal shape to the host and returns the detail', async () => {
    const res = await call('create', { name: 'reviewer', description: 'Reviews code', prompt: 'You review.' })
    expect(res.isError ?? false).toBe(false)
    expect(host.create).toHaveBeenCalledWith({
      name: 'reviewer',
      description: 'Reviews code',
      prompt: 'You review.',
    })
    expect(JSON.parse(text(res)).yaml).toBe(VALID_YAML)
  })

  it('create forwards the YAML shape to the host', async () => {
    await call('create', { yaml: VALID_YAML })
    expect(host.create).toHaveBeenCalledWith({ yaml: VALID_YAML })
  })

  it('create surfaces host errors as isError results', async () => {
    host.create.mockRejectedValueOnce(new Error('preset "reviewer" already exists'))
    const res = await call('create', { name: 'reviewer' })
    expect(res.isError).toBe(true)
    expect(text(res)).toMatch(/already exists/)
  })

  it('update forwards name and YAML and returns the detail', async () => {
    const res = await call('update', { name: 'reviewer', yaml: VALID_YAML })
    expect(host.update).toHaveBeenCalledWith('reviewer', VALID_YAML)
    expect(JSON.parse(text(res)).preset.name).toBe('reviewer')
  })

  it('delete calls remove and reports ok', async () => {
    const res = await call('delete', { name: 'reviewer' })
    expect(host.remove).toHaveBeenCalledWith('reviewer')
    expect(JSON.parse(text(res))).toEqual({ ok: true, name: 'reviewer' })
  })

  it('builds a server with the expected name and flags', () => {
    const server = createAgentTools(host)
    expect(server.name).toBe('agent-tools')
    expect(server.description).toMatch(/agent presets/i)
    expect(server.defaultEnabled).toBe(true)
    expect(server.requiresCwd).toBe(false)
  })
})
