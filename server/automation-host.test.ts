import { describe, expect, it, vi } from 'vitest'
import { createAutomationRunnerHost } from './automation-host.js'
import type { SessionManager } from './session-manager.js'

function makeFakeSm(opts: { fastModeError?: boolean } = {}) {
  const create = vi.fn(async () => ({ id: 'ses_new', cwd: '/repo' }))
  const mergeMcpServersAsync = vi.fn(async () => ({ github: { type: 'http', url: 'https://example.test' } }))
  const setFastMode = vi.fn(async () => {
    if (opts.fastModeError) throw new Error('not supported')
    return {}
  })
  const send = vi.fn(async () => ({ uuid: 'msg-1' }))
  const get = vi.fn(() => ({ id: 'ses_1', cwd: '/repo' }))
  const sm = {
    get,
    isSessionLive: vi.fn(() => true),
    isSessionHeldElsewhere: vi.fn(() => false),
    isPromptPending: vi.fn(() => false),
    resume: vi.fn(async () => ({})),
    send,
    create,
    mergeMcpServersAsync,
    setFastMode,
  }
  return { sm, create, mergeMcpServersAsync, setFastMode, send, get }
}

describe('createAutomationRunnerHost', () => {
  it('maps a stored composition snapshot onto SessionManager.create + MCP resolution + fast mode', async () => {
    const fake = makeFakeSm()
    const host = createAutomationRunnerHost(fake.sm as unknown as SessionManager)
    const result = await host.createSession({
      title: 'Fresh',
      composition: {
        cwd: '/repo',
        model: 'claude-test',
        agent: 'reviewer',
        preset: 'reviewer',
        presetRevision: 'rev-1',
        profileId: 'work',
        permissionMode: 'bypassPermissions',
        effortLevel: 'high',
        thinking: { type: 'adaptive' },
        betas: ['beta-x'],
        fastMode: true,
        taskBudget: { total: 1000 },
        additionalDirectories: ['/other'],
        pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true } },
        mcpServerNames: ['github'],
        enabledPlugins: [],
        firstPartyTools: { 'git-tools': true, 'skills-tools': null },
      },
    })
    expect(result).toEqual({ id: 'ses_new', cwd: '/repo' })
    expect(fake.mergeMcpServersAsync).toHaveBeenCalledWith(['github'], undefined)
    expect(fake.create).toHaveBeenCalledWith({
      cwd: '/repo',
      model: 'claude-test',
      agent: 'reviewer',
      preset: 'reviewer',
      presetRevision: 'rev-1',
      profileId: 'work',
      permissionMode: 'bypassPermissions',
      effort: 'high',
      thinking: { type: 'adaptive' },
      betas: ['beta-x'],
      taskBudget: { total: 1000 },
      additionalDirectories: ['/other'],
      pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true } },
      enabledPlugins: [],
      enabledMcpServers: ['github'],
      mcpServers: { github: { type: 'http', url: 'https://example.test' } },
      firstPartyTools: { 'git-tools': true },
      title: 'Fresh',
    })
    expect(fake.setFastMode).toHaveBeenCalledWith('ses_new', true)
  })

  it('omits unset fields and does not toggle fast mode when disabled', async () => {
    const fake = makeFakeSm()
    const host = createAutomationRunnerHost(fake.sm as unknown as SessionManager)
    await host.createSession({ composition: { cwd: '/repo', fastMode: false } })
    expect(fake.create).toHaveBeenCalledWith({ cwd: '/repo' })
    expect(fake.mergeMcpServersAsync).not.toHaveBeenCalled()
    expect(fake.setFastMode).not.toHaveBeenCalled()
  })

  it('does not fail the run when the best-effort fast-mode toggle is rejected', async () => {
    const fake = makeFakeSm({ fastModeError: true })
    const host = createAutomationRunnerHost(fake.sm as unknown as SessionManager)
    await expect(host.createSession({ composition: { cwd: '/repo', fastMode: true } })).resolves.toMatchObject({
      id: 'ses_new',
    })
  })

  it('delegates session queries and sends with the automation origin', async () => {
    const fake = makeFakeSm()
    const host = createAutomationRunnerHost(fake.sm as unknown as SessionManager)
    expect(host.get('ses_1')).toEqual({ id: 'ses_1', cwd: '/repo' })
    expect(host.isSessionLive('ses_1')).toBe(true)
    expect(host.isSessionHeldElsewhere('ses_1')).toBe(false)
    await host.send('ses_1', 'hi', 'op', undefined, {
      kind: 'automation',
      automationId: 'aut_1',
      name: 'Daily',
      run: 2,
    })
    expect(fake.send).toHaveBeenCalledWith('ses_1', 'hi', 'op', undefined, {
      kind: 'automation',
      automationId: 'aut_1',
      name: 'Daily',
      run: 2,
    })
  })
})
