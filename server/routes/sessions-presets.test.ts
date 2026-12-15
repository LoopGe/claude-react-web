import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'
import { PresetStore } from '../preset-store.js'
import { createPresetResolver } from '../preset-resolver.js'
import { tempDir, rmRf } from '../__test-utils__/index.js'

const PORTS = {
  selectionTokens: () => ['plugin@market'],
  toolServerNames: () => ['git-tools', 'skills-tools'],
  mcpServerNames: () => ['github'],
}

const REVIEWER = `version: 1
name: reviewer
enabled: true
description: Reviews code
prompt: You are a reviewer.
composition:
  toolServers:
    git-tools: true
  contributionSources: [plugin@market]
  mcpServers: [github]
  thinking: adaptive
`

const DISABLED = `version: 1
name: disabled-preset
enabled: false
description: Off
prompt: Never used.
`

const INVALID_REF = `version: 1
name: broken-ref
enabled: true
description: Broken
prompt: Broken.
composition:
  mcpServers: [nope]
`

/** A second valid persona, so an explicit `agent` that differs from the
 *  preset survives the create route's enabled-definition check. */
const HELPER = `version: 1
name: helper
enabled: true
description: Helpful
prompt: You are a helper.
`

const jsonReq = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('POST /sessions with a preset', () => {
  let dir: string
  let store: PresetStore
  let app: Hono
  let create: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    dir = tempDir('sessions-presets')
    store = new PresetStore({ stateDir: dir, builtins: [] })
    await store.load()
    await store.write('reviewer', REVIEWER)
    await store.write('disabled-preset', DISABLED)
    await store.write('broken-ref', INVALID_REF)
    await store.write('helper', HELPER)

    create = vi.fn(async (body: Record<string, unknown>) => ({ id: 'created', ...body }))
    const sm = {
      create,
      mergeMcpServersAsync: vi.fn(async (enabled?: string[]) =>
        enabled === undefined
          ? undefined
          : Object.fromEntries(enabled.map((name) => [name, { command: 'stub' }])),
      ),
    }
    app = new Hono()
    app.route(
      '/',
      buildSessionRouter(
        sm as unknown as SessionManager,
        store,
        undefined,
        undefined,
        createPresetResolver(store, PORTS),
        store,
      ),
    )
  })

  afterEach(() => {
    rmRf(dir)
  })

  function createdBody(): Record<string, unknown> {
    expect(create).toHaveBeenCalledTimes(1)
    return create.mock.calls[0][0] as Record<string, unknown>
  }

  it('composes a preset-only create with the resolved session fields', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 'reviewer' }))
    expect(res.status).toBe(201)

    const body = createdBody()
    expect(body.agent).toBe('reviewer')
    expect(body.preset).toBe('reviewer')
    expect(body.presetRevision).toBe(store.getPreset('reviewer')?.hash)
    expect(body.enabledPlugins).toEqual(['plugin@market'])
    expect(body.enabledMcpServers).toEqual(['github'])
    expect(body.firstPartyTools).toEqual({ 'git-tools': true })
    expect(body.thinking).toEqual({ type: 'adaptive' })
  })

  it('keeps an explicit enabledMcpServers: [] over the preset list', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 'reviewer', enabledMcpServers: [] }))
    expect(res.status).toBe(201)

    const body = createdBody()
    expect(body.enabledMcpServers).toEqual([])
    expect((body.mcpServers as Record<string, unknown> | undefined) ?? {}).toEqual({})
  })

  it('keeps explicit enabledPlugins and thinking over the preset values', async () => {
    const res = await app.request(
      '/sessions',
      jsonReq({ preset: 'reviewer', enabledPlugins: [], thinking: { type: 'disabled' } }),
    )
    expect(res.status).toBe(201)

    const body = createdBody()
    expect(body.enabledPlugins).toEqual([])
    expect(body.thinking).toEqual({ type: 'disabled' })
  })

  it('merges firstPartyTools with the body map winning per key', async () => {
    const res = await app.request(
      '/sessions',
      jsonReq({ preset: 'reviewer', firstPartyTools: { 'skills-tools': false } }),
    )
    expect(res.status).toBe(201)

    expect(createdBody().firstPartyTools).toEqual({
      'git-tools': true,
      'skills-tools': false,
    })
  })

  it('accepts an explicit agent that matches the preset', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 'reviewer', agent: 'reviewer' }))
    expect(res.status).toBe(201)
    expect(createdBody().agent).toBe('reviewer')
  })

  it('keeps an explicit agent that differs from the preset (mid-session switch)', async () => {
    // Restart / new-like-this copy the session's LIVE persona, which can differ
    // from the preset after POST /sessions/:id/agent. The preset still supplies
    // the unset composition fields and its provenance snapshot.
    const res = await app.request('/sessions', jsonReq({ preset: 'reviewer', agent: 'helper' }))
    expect(res.status).toBe(201)

    const body = createdBody()
    expect(body.agent).toBe('helper')
    expect(body.preset).toBe('reviewer')
    expect(body.presetRevision).toBe(store.getPreset('reviewer')?.hash)
    expect(body.enabledMcpServers).toEqual(['github'])
  })

  it('rejects an unknown preset with diagnostics', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 'missing' }))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; diagnostics: unknown[] }
    expect(body.error).toContain('missing')
    expect(body.diagnostics).toEqual([])
    expect(create).not.toHaveBeenCalled()
  })

  it('rejects an invalid preset with resolver diagnostics', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 'broken-ref' }))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string; diagnostics: Array<{ message: string }> }
    expect(body.diagnostics.some((diagnostic) => diagnostic.message.includes('nope'))).toBe(true)
    expect(create).not.toHaveBeenCalled()
  })

  it('treats a preset with legacy enabled:false as available', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 'disabled-preset' }))
    expect(res.status).toBe(201)
    const body = createdBody()
    expect(body.agent).toBe('disabled-preset')
    expect(body.preset).toBe('disabled-preset')
  })

  it('rejects a non-string preset', async () => {
    const res = await app.request('/sessions', jsonReq({ preset: 42 }))
    expect(res.status).toBe(400)
    expect(create).not.toHaveBeenCalled()
  })

  it('leaves a preset-less create untouched', async () => {
    const res = await app.request('/sessions', jsonReq({ enabledMcpServers: ['github'] }))
    expect(res.status).toBe(201)

    const body = createdBody()
    expect(body.agent).toBeUndefined()
    expect(body.preset).toBeUndefined()
    expect(body.presetRevision).toBeUndefined()
    expect(body.firstPartyTools).toBeUndefined()
    expect(body.thinking).toBeUndefined()
  })
})