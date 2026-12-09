import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    list: vi.fn(() => []),
    create: vi.fn((..._args: unknown[]) => ({ id: 's1' })),
    mergeMcpServersAsync: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async () => ({ id: 's1', permissionMode: 'default' })),
    setTaskBudget: vi.fn(async () => ({ id: 's1' })),
    setPrefs: vi.fn(async () => ({ id: 's1' })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

describe('session permission mode routes', () => {
  it('accepts auto as a valid permissionMode on session create', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'auto' }),
    })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalled()
  })

  it('accepts auto as a valid live permission-mode switch', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/permission-mode', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'auto' }),
    })
    expect(res.status).toBe(200)
    expect(sm.setPermissionMode).toHaveBeenCalledWith('s1', 'auto')
  })

  it('rejects truly unsupported permissionMode on session create', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'nonexistent' }),
    })
    expect(res.status).toBe(400)
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('normalizes hooks inside create-time settings', async () => {
    const { app, sm } = makeApp()
    const hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] }
    const res = await app.request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { hooks } }),
    })

    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({ settings: { hooks } }),
      undefined,
      undefined,
      false,
    )
  })

  it('rejects unsupported hooks inside create-time settings', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { hooks: { UnknownEvent: [{ hooks: [] }] } } }),
    })

    expect(res.status).toBe(400)
    const body = await res.json() as { error: string; errors: { path: string }[] }
    expect(body.error).toContain('UnknownEvent')
    expect(body.errors[0]?.path).toBe('UnknownEvent')
    expect(sm.create).not.toHaveBeenCalled()
  })
})

describe('session create body validation (narrowCreateBody)', () => {
  const post = (app: ReturnType<typeof makeApp>['app'], body: unknown) =>
    app.request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  it('rejects a non-string model with 400 and never reaches sm.create', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { model: 123 })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'model must be a string' })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('accepts a valid model string', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { model: 'claude-sonnet-4-6' })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-sonnet-4-6' }),
      undefined,
      undefined,
      false,
    )
  })

  it('rejects non-string cwd / title', async () => {
    for (const [field, bad] of [['cwd', 42], ['title', false]] as const) {
      const { app, sm } = makeApp()
      const res = await post(app, { [field]: bad })
      expect(res.status).toBe(400)
      expect(sm.create).not.toHaveBeenCalled()
    }
  })

  it('rejects a non-number maxTurns', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { maxTurns: 'abc' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'maxTurns must be a finite number' })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('rejects string-array fields given a bare string', async () => {
    for (const field of ['betas', 'additionalDirectories']) {
      const { app, sm } = makeApp()
      const res = await post(app, { [field]: 'not-an-array' })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: `${field} must be an array of strings` })
      expect(sm.create).not.toHaveBeenCalled()
    }
  })

  it('accepts valid string-array fields', async () => {
    const { app } = makeApp()
    const res = await post(app, { betas: ['context-1m-2025-08-07'], additionalDirectories: ['/a', '/b'] })
    expect(res.status).toBe(201)
  })

  it('rejects non-boolean includePartialMessages / includeHookEvents', async () => {
    for (const field of ['includePartialMessages', 'includeHookEvents']) {
      const { app, sm } = makeApp()
      const res = await post(app, { [field]: 'yes' })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: `${field} must be a boolean` })
      expect(sm.create).not.toHaveBeenCalled()
    }
  })

  it('rejects an unsupported effortLevel and accepts the 5-value surface', async () => {
    const bad = makeApp()
    const res = await post(bad.app, { effortLevel: 'ultra' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'effortLevel must be one of low, medium, high, xhigh, max' })
    expect(bad.sm.create).not.toHaveBeenCalled()

    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const ok = makeApp()
      const r = await post(ok.app, { effortLevel: level })
      expect(r.status).toBe(201)
    }
  })

  it('accepts all three documented systemPrompt shapes', async () => {
    for (const systemPrompt of [
      'plain string',
      ['static', 'boundary'],
      { type: 'preset', preset: 'claude_code' },
    ]) {
      const { app } = makeApp()
      const res = await post(app, { systemPrompt })
      expect(res.status).toBe(201)
    }
  })

  it('rejects a non-string systemPrompt', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { systemPrompt: 123 })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'systemPrompt must be a string, a string[], or a preset object' })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('drops unknown fields and pathToClaudeCodeExecutable (whitelist, not pass-through)', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, {
      model: 'claude-sonnet-4-6',
      someFutureOption: true,
      pathToClaudeCodeExecutable: 'C:/evil.exe',
      executable: 'node',
      extraArgs: { x: null },
    })
    expect(res.status).toBe(201)
    const arg = sm.create.mock.calls[0]?.[0] as Record<string, unknown> | undefined
    expect(arg).toBeDefined()
    expect(arg).toHaveProperty('model', 'claude-sonnet-4-6')
    for (const key of ['someFutureOption', 'pathToClaudeCodeExecutable', 'executable', 'extraArgs']) {
      expect(arg).not.toHaveProperty(key)
    }
  })

  it('forwards every field the real client flows send (New Session dialog, restart, new-like-this)', async () => {
    const sm = {
      list: vi.fn(() => []),
      create: vi.fn((..._args: unknown[]) => ({ id: 's1' })),
      mergeMcpServersAsync: vi.fn(async () => ({ srv: { type: 'stdio', command: 'x' } })),
    }
    const agentStore = { get: () => ({ enabled: true }), has: () => true }
    const app = buildSessionRouter(sm as unknown as SessionManager, undefined, agentStore as never)
    const full = {
      // NewSessionDialog.submit
      provider: 'test',
      cwd: '/tmp/x',
      model: 'claude-sonnet-4-6',
      agent: 'reviewer',
      permissionMode: 'default',
      systemPrompt: 'be brief',
      title: 'T',
      betas: ['context-1m-2025-08-07'],
      effort: 'high',
      thinking: { type: 'enabled', budgetTokens: 1000 },
      taskBudget: { total: 64000 },
      additionalDirectories: ['/a'],
      fallbackModel: 'claude-haiku-4-5',
      maxTurns: 5,
      maxBudgetUsd: 1.5,
      allowedTools: ['Read'],
      disallowedTools: ['Bash'],
      tools: ['Read', 'Edit'],
      enabledMcpServers: ['srv'],
      enabledPlugins: ['p@m'],
      firstPartyTools: { 'git-tools': false },
      mcpServers: { inline: { type: 'stdio', command: 'y' } },
      // restart flow (App.tsx handleRestart) — the UI prefs
      showPinnedUserMessage: false,
      autoRecap: false,
      // other whitelisted create-time fields
      profileId: 'default',
      effortLevel: 'medium',
      memory: { autoMemoryEnabled: true },
      settings: { model: 'x' },
      includePartialMessages: true,
      includeHookEvents: false,
      cliDebug: true,
      toolAliases: { Grep: 'Search' },
      toolConfig: { Bash: { timeout: 1000 } },
    }
    const res = await app.request('/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...full, joinGroupOf: 'old', evictingSource: true }),
    })
    expect(res.status).toBe(201)
    const arg = sm.create.mock.calls[0]?.[0] as Record<string, unknown> | undefined
    const { mcpServers: _inline, ...expected } = full
    // mcpServers is replaced by the merged map the route resolves.
    expect(arg).toMatchObject({ ...expected, mcpServers: { srv: { type: 'stdio', command: 'x' } } })
    expect(sm.create.mock.calls[0]?.[2]).toBe('old')
    expect(sm.create.mock.calls[0]?.[3]).toBe(true)
  })

  it('drops a stale autoCompactWindow key instead of forwarding it (feature removed)', async () => {
    // The app-managed pin was removed — thresholds ride settings.autoCompactWindow
    // (spawn) now. An older client still sending the top-level key gets it
    // dropped silently (dropped, not 400 — the whitelist contract).
    const { app, sm } = makeApp()
    const res = await post(app, { model: 'm', autoCompactWindow: 180000 })
    expect(res.status).toBe(201)
    const arg = sm.create.mock.calls[0]?.[0] as Record<string, unknown> | undefined
    expect(arg?.autoCompactWindow).toBeUndefined()
  })

  it.each([
    [{ provider: 1 }, 'provider must be a string'],
    [{ fallbackModel: false }, 'fallbackModel must be a string'],
    [{ effort: 3 }, 'effort must be a string'],
    [{ maxBudgetUsd: '5' }, 'maxBudgetUsd must be a finite number'],
    [{ settings: { autoCompactWindow: 0 } }, 'settings.autoCompactWindow must be a finite number > 0'],
    [{ settings: { autoCompactWindow: -5 } }, 'settings.autoCompactWindow must be a finite number > 0'],
    [{ settings: { autoCompactWindow: '100000' } }, 'settings.autoCompactWindow must be a finite number > 0'],
    [{ taskBudget: 'x' }, 'taskBudget.total must be a finite positive number'],
    [{ taskBudget: {} }, 'taskBudget.total must be a finite positive number'],
    [{ taskBudget: { total: 'x' } }, 'taskBudget.total must be a finite positive number'],
    [{ taskBudget: { total: -1 } }, 'taskBudget.total must be a finite positive number'],
    [{ taskBudget: { total: Number.POSITIVE_INFINITY } }, 'taskBudget.total must be a finite positive number'],
    [{ cliDebug: 'yes' }, 'cliDebug must be a boolean'],
  ])('400s on a bad create-body shape %j', async (body, error) => {
    const { app, sm } = makeApp()
    const res = await post(app, body)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('rejects a non-boolean firstPartyTools value', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { firstPartyTools: { 'git-tools': 'yes' } })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'firstPartyTools.git-tools must be a boolean' })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('rejects a non-object firstPartyTools', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { firstPartyTools: ['git-tools'] })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'firstPartyTools must be an object of booleans' })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('accepts a firstPartyTools override map (unknown server names tolerated) and forwards it', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { firstPartyTools: { 'git-tools': false, 'future-server': true } })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({ firstPartyTools: { 'git-tools': false, 'future-server': true } }),
      undefined,
      undefined,
      false,
    )
  })

  it('accepts create-time UI prefs (the restart flow) and forwards them', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, {
      showPinnedUserMessage: false,
      autoRecap: false,
    })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({
        showPinnedUserMessage: false,
        autoRecap: false,
      }),
      undefined,
      undefined,
      false,
    )
  })

  it('accepts a create-time transcriptDetail and forwards it', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { transcriptDetail: 'detailed' })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({ transcriptDetail: 'detailed' }),
      undefined,
      undefined,
      false,
    )
  })

  it('rejects an invalid create-time transcriptDetail', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { transcriptDetail: 'loud' })
    expect(res.status).toBe(400)
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('accepts a per-session transcriptDetail override and forwards it', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transcriptDetail: 'compact' }),
    })
    expect(res.status).toBe(200)
    expect(sm.setPrefs).toHaveBeenCalledWith('s1', { transcriptDetail: 'compact' })
  })

  it('clears a per-session transcriptDetail override with null', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transcriptDetail: null }),
    })
    expect(res.status).toBe(200)
    expect(sm.setPrefs).toHaveBeenCalledWith('s1', { transcriptDetail: undefined })
  })

  it('rejects an invalid per-session transcriptDetail', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ transcriptDetail: 'loud' }),
    })
    expect(res.status).toBe(400)
    expect(sm.setPrefs).not.toHaveBeenCalled()
  })

  it('rejects a non-boolean UI pref at create', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { autoRecap: 'yes' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'autoRecap must be a boolean' })
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('accepts a valid taskBudget at create and forwards it', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, { taskBudget: { total: 64000 } })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledWith(
      expect.objectContaining({ taskBudget: { total: 64000 } }),
      undefined,
      undefined,
      false,
    )
  })

  it('POST /sessions/:id/task-budget forwards the value to the manager', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/task-budget', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskBudget: { total: 128000 } }),
    })
    expect(res.status).toBe(200)
    expect(sm.setTaskBudget).toHaveBeenCalledWith('s1', { total: 128000 })
  })

  it('POST /sessions/:id/task-budget with an empty body clears the budget', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/task-budget', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    expect(sm.setTaskBudget).toHaveBeenCalledWith('s1', undefined)
  })
})
