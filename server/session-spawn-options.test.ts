import { describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import {
  FILE_REFERENCE_GUIDANCE,
} from './file-reference-guidance.js'
import {
  SessionSpawnOptions,
  thinkingForSpawn,
} from './session-spawn-options.js'
import { makeTestSession } from './__test-utils__/session.js'
import type { SessionHooksConfig } from '../shared/hooks.js'
import type { Options } from '../shared/sdk-shapes/index.js'

function makeOptions() {
  const mergeMcpServersAsync = vi.fn(async () => ({
    docs: { type: 'stdio', command: 'docs' },
  }))
  const getGlobalMcpConfig = vi.fn(() => ({
    global: { type: 'stdio', command: 'global' },
  }))
  const refreshGlobalMcpOAuthTokens = vi.fn(async () => {})
  const options = new SessionSpawnOptions({
    mergeMcpServersAsync,
    getGlobalMcpConfig,
    refreshGlobalMcpOAuthTokens,
  })
  return {
    options,
    mergeMcpServersAsync,
    getGlobalMcpConfig,
    refreshGlobalMcpOAuthTokens,
  }
}

describe('SessionSpawnOptions', () => {
  it('builds the shared base spawn options without folding agent or provider-only fields', () => {
    const { options } = makeOptions()
    const hooks = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
    } as unknown as SessionHooksConfig
    const worktree = { path: '/tmp/wt', branch: 'crw/s1', baseSha: 'abc123', mainRepoPath: '/tmp/repo' }
    const out = options.base({
      provider: 'native',
      cwd: '/tmp/repo',
      worktree,
      model: 'm1',
      permissionMode: 'acceptEdits',
      title: 'T',
      effortLevel: 'high',
      thinking: { type: 'enabled', budgetTokens: 1024, display: 'highlights' } as never,
      taskBudget: { total: 12 },
      autoCompactWindow: 200000,
      betas: ['b1'],
      hooks,
      additionalDirectories: ['/tmp/extra'],
      enabledPlugins: ['p1'],
      preset: 'preset-a',
      presetRevision: 'rev-a',
      cliDebug: true,
    })

    expect(out).toMatchObject({
      provider: 'native',
      cwd: '/tmp/repo',
      worktree,
      model: 'm1',
      permissionMode: 'acceptEdits',
      title: 'T',
      effort: 'high',
      taskBudget: { total: 12 },
      betas: ['b1'],
      additionalDirectories: ['/tmp/extra'],
      enabledPlugins: ['p1'],
      preset: 'preset-a',
      presetRevision: 'rev-a',
      cliDebug: true,
    })
    const settings = out.settings as { hooks?: unknown; autoCompactWindow?: number }
    expect(settings).toMatchObject({ autoCompactWindow: 200000 })
    expect(settings.hooks).toBeDefined()
    expect('agent' in out).toBe(false)
  })

  it('preserves the thinkingForSpawn cast', () => {
    const thinking = { type: 'enabled', budgetTokens: 512, display: 'highlights' }
    expect(thinkingForSpawn(thinking as never)).toBe(thinking)
  })

  it('applies explicit session MCP names and self-heals enabledMcpServers', async () => {
    const { options, mergeMcpServersAsync } = makeOptions()
    const opts: { mcpServers?: Options['mcpServers']; enabledMcpServers?: string[] } = {}
    await options.applySessionMcpServers(opts, ['docs', 'gone'], 's1')
    expect(mergeMcpServersAsync).toHaveBeenCalledWith(['docs', 'gone'])
    expect(opts.mcpServers).toEqual({ docs: { type: 'stdio', command: 'docs' } })
    expect(opts.enabledMcpServers).toEqual(['docs'])
  })

  it('falls back to global MCP config when the session has no recorded names', async () => {
    const { options, getGlobalMcpConfig, refreshGlobalMcpOAuthTokens, mergeMcpServersAsync } = makeOptions()
    const opts: { mcpServers?: Options['mcpServers'] } = {}
    await options.applySessionMcpServers(opts, undefined, 's1')
    expect(mergeMcpServersAsync).not.toHaveBeenCalled()
    expect(getGlobalMcpConfig).toHaveBeenCalled()
    expect(refreshGlobalMcpOAuthTokens).toHaveBeenCalledWith(['global'])
    expect(opts.mcpServers).toEqual({ global: { type: 'stdio', command: 'global' } })
  })

  it('builds resume options with guidance, interactions and MCP', async () => {
    const { options, mergeMcpServersAsync } = makeOptions()
    const canUseTool = vi.fn()
    const session = makeTestSession({
      meta: {
        id: 's1',
        provider: 'test',
        cwd: '/tmp/repo',
        model: 'm1',
        permissionMode: 'default',
        title: 'T',
        mcpServerNames: ['docs'],
      },
      services: { canUseTool },
    })
    const resumeOpts = await options.buildResumeOptions(session)
    expect(resumeOpts).toMatchObject({
      resume: 's1',
      cwd: '/tmp/repo',
      model: 'm1',
      title: 'T',
      additionalDirectories: undefined,
    })
    expect((resumeOpts.systemPrompt as { append?: string }).append).toBe(FILE_REFERENCE_GUIDANCE)
    expect(resumeOpts.canUseTool).toBe(canUseTool)
    expect(mergeMcpServersAsync).toHaveBeenCalledWith(['docs'])
    expect(resumeOpts.mcpServers).toEqual({ docs: { type: 'stdio', command: 'docs' } })
  })

  it('sanitizes app-only SDK keys, normalizes additional directories and filters settings env', () => {
    const { options } = makeOptions()
    const cwd = process.cwd()
    const raw = {
      cwd,
      model: 'm1',
      additionalDirectories: ['extra', 'extra'],
      provider: 'native',
      enabledPlugins: ['p1'],
      cliDebug: true,
      enabledMcpServers: ['docs'],
      showPinnedUserMessage: true,
      autoRecap: false,
      transcriptDetail: 'full',
      preset: 'preset-a',
      presetRevision: 'rev-a',
      teamRootId: 'root',
      teamName: 'lead',
      teamParentId: 'p',
      teamMode: true,
      settings: { env: { CLAUDE_CONFIG_DIR: '/evil', KEEP: 'yes' }, hooks: {} },
    } as unknown as Options & Record<string, unknown>

    const out = options.sanitizeSdkOptions(raw)
    expect(out).toBe(raw)
    expect(out.additionalDirectories).toEqual([resolve(cwd, 'extra')])
    expect((out.settings as { env?: Record<string, string> }).env).toEqual({ KEEP: 'yes' })
    for (const key of [
      'provider',
      'enabledPlugins',
      'cliDebug',
      'enabledMcpServers',
      'showPinnedUserMessage',
      'autoRecap',
      'transcriptDetail',
      'preset',
      'presetRevision',
      'teamRootId',
      'teamName',
      'teamParentId',
      'teamMode',
    ]) {
      expect(key in (out as Record<string, unknown>), key).toBe(false)
    }
  })
})
