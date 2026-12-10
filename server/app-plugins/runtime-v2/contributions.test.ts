import { describe, expect, it, vi } from 'vitest'
import { createContributionService } from './contributions.js'
import { ContributionRegistry } from '../../session-contributions/registry.js'
import type { PluginContributionSourceContribution } from '../../../shared/app-plugins/contributions.js'
import type { PluginContributionSource } from '../../../shared/session-contributions/types.js'

const PLUGIN = 'com.example.p'
const QUERY = { sessionId: 's1', cwd: '/repo', providerId: 'native' }

function declared(overrides: Partial<PluginContributionSourceContribution> = {}): PluginContributionSourceContribution {
  return {
    id: `${PLUGIN}.marketplace`,
    title: { en: 'Marketplace' },
    kinds: ['skill', 'command'],
    priority: 42,
    ...overrides,
  }
}

function harness(opts: {
  declared?: PluginContributionSourceContribution[]
  timeoutMs?: number
  checker?: { assert: (permission: string) => void }
  sm?: { get: (id: string) => { enabledPlugins?: string[] }; setContributionSelection: (id: string, tokens: string[] | undefined) => Promise<unknown> }
} = {}) {
  const registry = new ContributionRegistry()
  const checker = opts.checker ?? { assert: vi.fn() }
  const sm = opts.sm ?? {
    get: vi.fn(() => ({ enabledPlugins: ['tok'] })),
    setContributionSelection: vi.fn(async () => ({ id: 's1' })),
  }
  const service = createContributionService({
    pluginId: PLUGIN,
    declared: opts.declared ?? [declared()],
    registry,
    checker: checker as never,
    sm,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  })
  return { registry, checker, sm, service }
}

function source(id: string, list: PluginContributionSource['list']): PluginContributionSource {
  return { id, list }
}

describe('createContributionService', () => {
  it('registers a declared family with manifest trust/priority/kinds', async () => {
    const { registry, service } = harness()
    const list = vi.fn(async () => ({
      namespace: 'demo',
      commands: [{ name: 'c', description: '', argumentHint: '', body: 'x' }],
      agents: [{ name: 'a', description: '', prompt: '' } as never],
    }))
    const lease = service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:a`, list))
    expect(registry.has(`${PLUGIN}:marketplace:a`)).toBe(true)
    expect((await registry.descriptors())[0]).toMatchObject({
      name: 'Marketplace',
      trust: 'third-party',
      priority: 42,
    })
    const snapshot = await registry.snapshot(QUERY)
    expect(snapshot.commands.map((c) => `${c.namespace}:${c.name}`)).toEqual(['demo:c'])
    expect(snapshot.errors).toContainEqual({
      sourceId: `${PLUGIN}:marketplace:a`,
      kind: 'undeclared-kind',
      detail: 'source emitted agent without declaring it',
    })
    lease.dispose()
    expect(registry.has(`${PLUGIN}:marketplace:a`)).toBe(false)
  })

  it('rejects undeclared families, foreign ids and duplicates', () => {
    const { service } = harness()
    expect(() => service.register('missing', source(`${PLUGIN}:missing:x`, async () => ({ namespace: 'x' }))))
      .toThrow(/undeclared contribution family/)
    expect(() => service.register(`${PLUGIN}.marketplace`, source('other:marketplace:x', async () => ({ namespace: 'x' }))))
      .toThrow(/must be prefixed/)
    const lease = service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:x`, async () => ({ namespace: 'x' })))
    expect(() => service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:x`, async () => ({ namespace: 'x' }))))
      .toThrow(/already registered/)
    lease.dispose()
    lease.dispose()
  })

  it('asserts the permission at registration and before every list', async () => {
    let allow = true
    const checker = { assert: vi.fn(() => { if (!allow) throw new Error('denied') }) }
    const { registry, service } = harness({ checker })
    const lease = service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:x`, async () => ({ namespace: 'x' })))
    expect(checker.assert).toHaveBeenCalledWith('agent.contributions')
    allow = false
    const snapshot = await registry.snapshot(QUERY)
    expect(snapshot.errors).toContainEqual({
      sourceId: `${PLUGIN}:marketplace:x`,
      kind: 'source',
      detail: 'denied',
    })
    expect(() => service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:y`, async () => ({ namespace: 'y' }))))
      .toThrow(/denied/)
    lease.dispose()
  })

  it('times out a hung source without stalling the pass forever', async () => {
    const { registry, service } = harness({ timeoutMs: 10 })
    service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:slow`, () => new Promise(() => {})))
    const snapshot = await registry.snapshot(QUERY)
    expect(snapshot.errors).toContainEqual(expect.objectContaining({
      sourceId: `${PLUGIN}:marketplace:slow`,
      kind: 'source',
    }))
    expect(String(snapshot.errors[0]!.detail)).toMatch(/timed out/)
  })

  it('keeps the manifest title as the describe fallback and accepts an override', async () => {
    const { registry, service } = harness()
    service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:plain`, async () => ({ namespace: 'p' })))
    service.register(`${PLUGIN}.marketplace`, {
      ...source(`${PLUGIN}:marketplace:named`, async () => ({ namespace: 'n' })),
      selectionKey: 'tok',
      describe: async () => ({ name: 'Named', description: 'd', mcpServers: ['srv'], tags: ['hooks'] }),
    })
    const [plain, named] = await registry.descriptors()
    expect(plain).toMatchObject({ name: 'Marketplace' })
    expect(named).toMatchObject({
      name: 'Named',
      description: 'd',
      mcpServers: ['srv'],
      tags: ['hooks'],
      selectionKey: 'tok',
    })
  })

  it('exposes selection tokens and delegates session selection', async () => {
    const setContributionSelection = vi.fn(async () => ({ id: 's1' }))
    const { service } = harness({
      sm: { get: () => ({ enabledPlugins: ['tok'] }), setContributionSelection },
    })
    service.register(`${PLUGIN}.marketplace`, {
      ...source(`${PLUGIN}:marketplace:a`, async () => ({ namespace: 'a' })),
      selectionKey: 'tok',
    })
    service.register(`${PLUGIN}.marketplace`, {
      ...source(`${PLUGIN}:marketplace:b`, async () => ({ namespace: 'b' })),
      selectionKey: 'tok',
    })
    expect(service.getEnabledTokens()).toEqual(['tok'])
    expect(service.getSessionSelection('s1')).toEqual(['tok'])
    await service.setSessionSelection('s1', ['tok'])
    expect(setContributionSelection).toHaveBeenCalledWith('s1', ['tok'])
  })

  it('dispose releases every source it registered', () => {
    const { registry, service } = harness()
    service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:a`, async () => ({ namespace: 'a' })))
    service.register(`${PLUGIN}.marketplace`, source(`${PLUGIN}:marketplace:b`, async () => ({ namespace: 'b' })))
    expect(registry.ids()).toHaveLength(2)
    service.dispose()
    expect(registry.ids()).toHaveLength(0)
  })
})