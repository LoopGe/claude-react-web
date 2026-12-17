import { describe, expect, it, vi } from 'vitest'
import * as zod from 'zod'
import { activate } from '../../plugins/git-tools/dist/service.mjs'
import type { PluginToolContext, PluginToolDefinition } from './types.js'

function fakeGit() {
  return {
    status: vi.fn(async () => ({ isRepo: true, branch: 'main', staged: [], unstaged: [], untracked: [] })),
    diff: vi.fn(async () => ({ path: 'a.ts', staged: false, truncated: false, totalLines: 1, text: '', isBinary: false })),
    diffRange: vi.fn(async () => []),
    log: vi.fn(async () => []),
    commitFiles: vi.fn(async () => ({ hash: 'abc', files: [] })),
    commitDiffFile: vi.fn(async () => ({ path: 'a.ts', staged: false, truncated: false, totalLines: 1, text: '', isBinary: false })),
    branches: vi.fn(async () => []),
    stashes: vi.fn(async () => []),
    worktrees: vi.fn(async () => []),
    stage: vi.fn(async () => ({ data: null, snapshot: {} })),
    unstage: vi.fn(async () => ({ data: null, snapshot: {} })),
    discard: vi.fn(async () => ({ data: null, snapshot: {} })),
    commit: vi.fn(async () => ({ data: null, snapshot: {} })),
    abortMerge: vi.fn(async () => ({ data: null, snapshot: {} })),
    abortRebase: vi.fn(async () => ({ data: null, snapshot: {} })),
    stashCreate: vi.fn(async () => ({ data: null, snapshot: {} })),
    stashPop: vi.fn(async () => ({ data: null, snapshot: {} })),
    stashDrop: vi.fn(async () => ({ data: null, snapshot: {} })),
    branchCreate: vi.fn(async () => ({ data: { stashed: false }, snapshot: {} })),
    checkoutBranch: vi.fn(async () => ({ data: { stashed: false }, snapshot: {} })),
    pull: vi.fn(async () => ({ data: { updated: false }, snapshot: {} })),
    push: vi.fn(async () => ({ data: null, snapshot: {} })),
    worktreeCreate: vi.fn(async () => ({ data: null, snapshot: {} })),
    worktreeRemove: vi.fn(async () => ({ data: null, snapshot: {} })),
    worktreePrune: vi.fn(async () => ({ data: null, snapshot: {} })),
  }
}

function ctx(git: ReturnType<typeof fakeGit>): PluginToolContext {
  return {
    pluginId: 'git-tools.claude-react-web',
    sessionId: 's1',
    cwd: '/repo',
    toolCallId: 'c1',
    signal: new AbortController().signal,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    git: git as never,
    ai: { request: vi.fn() },
    storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
    secrets: { get: vi.fn(), set: vi.fn() },
    config: { get: vi.fn(async () => ({})) },
    workspace: { read: vi.fn(), write: vi.fn() },
    session: { read: vi.fn(), send: vi.fn(), interrupt: vi.fn(), list: vi.fn(), contextUsage: vi.fn(), compact: vi.fn() },
    network: { fetch: vi.fn() },
    dialogs: { approve: vi.fn(async () => ({ outcome: 'unavailable' as const, reason: 'test' })) },
  }
}

describe('bundled git-tools provider', () => {
  it('registers the full 26-tool surface under git-tools', async () => {
    let registered: { serverId: string; provider: { tools: PluginToolDefinition[] } } | undefined
    const register = vi.fn((serverId: string, provider: { tools: PluginToolDefinition[] }) => {
      registered = { serverId, provider }
      return { serverId, leaseId: 'l', active: true, dispose: vi.fn() }
    })
    await activate({
      tools: {
        z: zod,
        defineTool: (def: PluginToolDefinition) => def,
        register,
      },
    })
    expect(registered?.serverId).toBe('git-tools')
    const names = registered!.provider.tools.map((t) => t.name)
    expect(names).toHaveLength(26)
    expect(names).toEqual(expect.arrayContaining([
      'git_status', 'git_diff', 'git_diff_range', 'git_log', 'git_show_commit',
      'git_branches', 'git_stashes', 'git_worktrees',
      'git_stage', 'git_unstage', 'git_discard', 'git_commit', 'git_amend',
      'git_abort_merge', 'git_abort_rebase',
      'git_stash_create', 'git_stash_pop', 'git_stash_drop',
      'git_branch_create', 'git_checkout', 'git_pull', 'git_push', 'git_force_push',
      'git_worktree_create', 'git_worktree_remove', 'git_worktree_prune',
    ]))
  })

  it('routes a write through ctx.git and returns its post-write snapshot', async () => {
    let tools: PluginToolDefinition[] = []
    await activate({
      tools: {
        z: zod,
        defineTool: (def: PluginToolDefinition) => def,
        register: (_id: string, provider: { tools: PluginToolDefinition[] }) => {
          tools = provider.tools
          return { serverId: 'git-tools', leaseId: 'l', active: true, dispose: vi.fn() }
        },
      },
    })
    const git = fakeGit()
    const stage = tools.find((t) => t.name === 'git_stage')!
    const result = await stage.handler({ paths: ['a.ts'] }, ctx(git))
    expect(git.stage).toHaveBeenCalledWith({ paths: ['a.ts'] })
    expect(result.isError).not.toBe(true)
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('staged 1 file(s)') })
  })

  it('never exposes raw runGit or an unguarded confirm bypass', async () => {
    let tools: PluginToolDefinition[] = []
    await activate({
      tools: {
        z: zod,
        defineTool: (def: PluginToolDefinition) => def,
        register: (_id: string, provider: { tools: PluginToolDefinition[] }) => {
          tools = provider.tools
          return { serverId: 'git-tools', leaseId: 'l', active: true, dispose: vi.fn() }
        },
      },
    })
    const commit = tools.find((t) => t.name === 'git_commit')!
    expect(commit.input).toHaveProperty('message')
    expect(commit.input).not.toHaveProperty('confirm')
  })

  it('works without a Git UI surface', async () => {
    // Independence: activate() is handed ONLY the tool registry. There is
    // no panel registry, client runtime, or React surface in this host, so
    // the git-tools agent surface never depends on the built-in Git page.
    // The tools must still register and run.
    let tools: PluginToolDefinition[] = []
    await activate({
      tools: {
        z: zod,
        defineTool: (def: PluginToolDefinition) => def,
        register: (_id: string, provider: { tools: PluginToolDefinition[] }) => {
          tools = provider.tools
          return { serverId: 'git-tools', leaseId: 'l', active: true, dispose: vi.fn() }
        },
      },
    })
    const status = tools.find((t) => t.name === 'git_status')!
    const result = await status.handler({}, ctx(fakeGit()))
    expect(result.isError).not.toBe(true)
    expect(result.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('main') })
  })
})
