import { describe, expect, it, vi } from 'vitest'
import { pluginToolCtx } from '../__test-utils__/index.js'
import {
  AUTOMATION_TOOLS_SERVER_NAME,
  buildAutomationNewSessionTarget,
  buildAutomationTools,
  createAutomationTools,
  type AutomationToolsHost,
} from './automation-tools.js'
import type { AutomationRunRecord, AutomationView } from '../../shared/automation.js'

const view: AutomationView = {
  id: 'aut_1',
  name: 'Daily',
  createdAt: 1,
  updatedAt: 1,
  cwd: '/repo',
  trigger: { type: 'every', every: '10 minutes' },
  tz: 'UTC',
  action: { type: 'prompt', prompt: 'Check', target: { kind: 'session', sessionId: 'ses_1' } },
  status: 'active',
  nextDueAt: 1000,
  runCount: 0,
}

function makeHost() {
  return {
    now: vi.fn(() => 500),
    list: vi.fn(async () => [view]),
    newSessionTarget: vi.fn(() => ({
      kind: 'new-session' as const,
      composition: { cwd: '/repo', model: 'claude-test' },
    })),
    create: vi.fn(async () => view),
    update: vi.fn(async () => view),
    pause: vi.fn(async () => view),
    resume: vi.fn(async () => view),
    run: vi.fn(async () => view),
    listRuns: vi.fn(async (): Promise<AutomationRunRecord[]> => []),
    remove: vi.fn(async () => {}),
  } satisfies AutomationToolsHost
}

let host: ReturnType<typeof makeHost>

const call = (name: string, input: unknown) => {
  const def = buildAutomationTools(host).find((t) => t.name === name)
  if (!def) throw new Error(`no tool ${name}`)
  return def.handler(input as never, pluginToolCtx({ sessionId: 'ses_1', cwd: '/repo' }))
}
const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.find((c) => c.type === 'text')?.text ?? ''

describe('automation-tools', () => {
  it('exposes the eight automation tools with list/runs as the only read-only tools', () => {
    host = makeHost()
    const tools = buildAutomationTools(host)
    expect(tools.map((t) => t.name)).toEqual(['list', 'create', 'update', 'runs', 'pause', 'resume', 'run', 'delete'])
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint === true).toBe(t.name === 'list' || t.name === 'runs')
    }
    const server = createAutomationTools(host)
    expect(server.name).toBe(AUTOMATION_TOOLS_SERVER_NAME)
    expect(server.defaultEnabled).toBe(false)
    expect(server.requiresCwd).toBe(false)
  })

  it('list summarizes automations as text with ids, next run and execution summary', async () => {
    host = makeHost()
    host.list.mockResolvedValueOnce([
      { ...view, lastExecutionStatus: 'completed', lastDenialCount: 2 },
    ])
    const res = await call('list', {})
    expect(res.isError ?? false).toBe(false)
    const body = text(res)
    expect(body).toContain('Now: 1970-01-01T00:00:00.500Z')
    expect(body).toContain('aut_1 "Daily"')
    expect(body).toContain('every 10 minutes')
    expect(body).toContain('execution completed')
    expect(body).toContain('denials 2')
  })

  it('runs summarizes recent run history with structured failure/execution fields', async () => {
    host = makeHost()
    host.listRuns.mockResolvedValueOnce([
      {
        run: 2,
        trigger: 'manual',
        startedAt: 1_000,
        finishedAt: 2_000,
        attemptCount: 1,
        outcome: 'fired',
        execution: 'failed',
        sessionId: 'ses_1',
        errorCode: 'turn-failed',
        errorMessage: 'model failed',
        denials: [{ kind: 'permission', toolName: 'Bash', at: 1_500 }],
        denialCount: 1,
        output: 'raw output',
      },
      {
        run: 1,
        trigger: 'scheduled',
        startedAt: 500,
        attemptCount: 2,
        outcome: 'failed',
        execution: 'not-started',
        reasonCode: 'transient-error',
        reason: 'network down',
        denials: [],
        denialCount: 0,
      },
    ])
    const res = await call('runs', { id: 'aut_1', limit: 5 })
    expect(res.isError ?? false).toBe(false)
    expect(host.listRuns).toHaveBeenCalledWith('aut_1', '/repo', 5)
    const body = text(res)
    expect(body).toContain('run 2 (#1)')
    expect(body).toContain('execution failed')
    expect(body).toContain('session ses_1')
    expect(body).toContain('denials 1')
    expect(body).toContain('errorCode turn-failed')
    expect(body).toContain('denied permission Bash')
    expect(body).toContain('error "model failed"')
    expect(body).toContain('output "raw output"')
    expect(body).toContain('run 1 (#2)')
    expect(body).toContain('reason transient-error')
    expect(body).toContain('detail "network down"')

    host.listRuns.mockResolvedValueOnce([])
    expect(text(await call('runs', { id: 'aut_1' }))).toContain('No runs recorded.')
  })

  it('create builds the trigger and defaults the target to the calling session', async () => {
    host = makeHost()
    const res = await call('create', {
      name: 'Morning',
      trigger: { type: 'cron', cron: '0 9 * * 1-5', tz: 'Asia/Shanghai' },
      prompt: 'Check CI',
    })
    expect(res.isError ?? false).toBe(false)
    expect(host.create).toHaveBeenCalledWith(
      {
        name: 'Morning',
        trigger: { type: 'cron', cron: '0 9 * * 1-5', tz: 'Asia/Shanghai' },
        prompt: 'Check CI',
      },
      { sessionId: 'ses_1', cwd: '/repo' },
    )
  })

  it('create passes an explicit target session when given', async () => {
    host = makeHost()
    const res = await call('create', {
      name: 'T',
      trigger: { type: 'every', every: '5 minutes' },
      prompt: 'x',
      targetSessionId: 'ses_2',
      maxRuns: 2,
    })
    expect(res.isError ?? false).toBe(false)
    expect(host.create).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { kind: 'session', sessionId: 'ses_2' },
        maxRuns: 2,
      }),
      expect.anything(),
    )
  })

  it('create resolves a new-session target and rejects a conflicting target session', async () => {
    host = makeHost()
    const res = await call('create', {
      name: 'T',
      trigger: { type: 'every', every: '5 minutes' },
      prompt: 'x',
      newSession: { title: 'Morning', composition: { model: 'claude-test' } },
    })
    expect(res.isError ?? false).toBe(false)
    expect(host.newSessionTarget).toHaveBeenCalledWith(
      { title: 'Morning', composition: { model: 'claude-test' } },
      { sessionId: 'ses_1', cwd: '/repo' },
    )
    expect(host.create).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { kind: 'new-session', composition: { cwd: '/repo', model: 'claude-test' } },
      }),
      expect.anything(),
    )

    const both = await call('create', {
      name: 'T',
      trigger: { type: 'every', every: '5 minutes' },
      prompt: 'x',
      targetSessionId: 'ses_2',
      newSession: {},
    })
    expect(both.isError).toBe(true)
    expect(text(both)).toMatch(/either targetSessionId or newSession/)
  })

  it('update accepts a new-session target and requires prompt', async () => {
    host = makeHost()
    const missingPrompt = await call('update', { id: 'aut_1', newSession: {} })
    expect(missingPrompt.isError).toBe(true)
    expect(text(missingPrompt)).toMatch(/prompt is required/)

    const ok = await call('update', {
      id: 'aut_1',
      prompt: 'Run',
      newSession: { title: 'Fresh' },
    })
    expect(ok.isError ?? false).toBe(false)
    expect(host.newSessionTarget).toHaveBeenCalledWith(
      { title: 'Fresh' },
      { sessionId: 'ses_1', cwd: '/repo' },
    )
    expect(host.update).toHaveBeenCalledWith(
      'aut_1',
      {
        action: {
          type: 'prompt',
          prompt: 'Run',
          target: { kind: 'new-session', composition: { cwd: '/repo', model: 'claude-test' } },
        },
      },
      '/repo',
    )
  })

  it('update requires prompt when changing targetSessionId and maps fields', async () => {
    host = makeHost()
    const bad = await call('update', { id: 'aut_1', targetSessionId: 'ses_2' })
    expect(bad.isError).toBe(true)
    expect(text(bad)).toMatch(/prompt is required/)

    const ok = await call('update', {
      id: 'aut_1',
      name: 'New',
      trigger: { type: 'every', every: '1 hour' },
      prompt: 'New prompt',
      targetSessionId: 'ses_2',
      expires: false,
      maxRuns: false,
    })
    expect(ok.isError ?? false).toBe(false)
    expect(host.update).toHaveBeenCalledWith(
      'aut_1',
      {
        name: 'New',
        trigger: { type: 'every', every: '1 hour' },
        action: { type: 'prompt', prompt: 'New prompt', target: { kind: 'session', sessionId: 'ses_2' } },
        expires: false,
        maxRuns: false,
      },
      '/repo',
    )
  })

  it('pause/resume/run/delete forward the id and return results', async () => {
    host = makeHost()
    expect(text(await call('pause', { id: 'aut_1' }))).toContain('aut_1')
    expect(host.pause).toHaveBeenCalledWith('aut_1', '/repo')
    await call('resume', { id: 'aut_1' })
    expect(host.resume).toHaveBeenCalledWith('aut_1', '/repo')
    await call('run', { id: 'aut_1' })
    expect(host.run).toHaveBeenCalledWith('aut_1', '/repo')
    const del = JSON.parse(text(await call('delete', { id: 'aut_1' })))
    expect(del).toEqual({ id: 'aut_1', removed: true })
    expect(host.remove).toHaveBeenCalledWith('aut_1', '/repo')
  })

  it('buildAutomationNewSessionTarget clones the calling session snapshot and applies overrides', () => {
    const target = buildAutomationNewSessionTarget(
      {
        cwd: '/repo',
        model: 'claude-test',
        agent: 'reviewer',
        permissionMode: 'bypassPermissions',
        mcpServerNames: ['github'],
        enabledPlugins: [],
        firstPartyTools: { 'git-tools': true, 'skills-tools': null },
        appToolsGit: true,
      },
      {
        title: ' Fresh ',
        composition: { model: 'claude-other', permissionMode: 'auto', betas: ['b'] },
      },
      '/repo',
    )
    expect(target).toEqual({
      kind: 'new-session',
      title: 'Fresh',
      composition: {
        cwd: '/repo',
        model: 'claude-other',
        agent: 'reviewer',
        permissionMode: 'auto',
        betas: ['b'],
        mcpServerNames: ['github'],
        enabledPlugins: [],
        firstPartyTools: { 'git-tools': true },
      },
    })
    expect(buildAutomationNewSessionTarget({}, {}, '/repo')).toEqual({
      kind: 'new-session',
      composition: { cwd: '/repo' },
    })
  })

  it('turns host failures into isError results instead of rejecting', async () => {
    host = makeHost()
    host.pause.mockRejectedValue(new Error('Automation aut_1 not found in this workspace'))
    expect((await call('pause', { id: 'aut_1' })).isError).toBe(true)
    host.listRuns.mockRejectedValue(new Error('Automation aut_1 not found in this workspace'))
    const runs = await call('runs', { id: 'aut_1' })
    expect(runs.isError).toBe(true)
    expect(text(runs)).toMatch(/not found in this workspace/)
  })
})
