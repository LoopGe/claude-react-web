import { describe, it, expect } from 'vitest'
import { buildNewLikeThisForm, buildRestartSessionBody } from './new-like-this'
import type { SessionInfo, SessionGroup } from '../types'

const mkSource = (fields: Partial<SessionInfo>) => fields as unknown as SessionInfo

const groupOf = (id: string, sessionIds: string[]): SessionGroup =>
  ({ id, name: id, sessionIds })

describe('buildNewLikeThisForm', () => {
  it('copies cwd / model / permission mode / betas but never the title', () => {
    const form = buildNewLikeThisForm(
      mkSource({
        id: 's1',
        cwd: '/repo',
        model: 'claude-sonnet-4-6',
        permissionMode: 'acceptEdits',
        title: 'Fix bug',
        betas: ['context-1m-2025-08-07'],
      }),
      groupOf('g1', ['s1']),
      10,
    )
    expect(form).toMatchObject({
      cwd: '/repo',
      model: 'claude-sonnet-4-6',
      permissionMode: 'acceptEdits',
      betas: ['context-1m-2025-08-07'],
      groupId: 'g1',
    })
    // No `title` in the form at all — the copy is named by the server's
    // default (auto-derived) title, not "<source> (copy)".
    expect(form).not.toHaveProperty('title')
  })

  it('copies the main-thread persona', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1', agent: 'reviewer' }), undefined, 10)
    expect(form.agent).toBe('reviewer')
  })

  it('carries the preset provenance alongside the copied persona', () => {
    const form = buildNewLikeThisForm(
      mkSource({ id: 's1', agent: 'reviewer', preset: 'reviewer', presetRevision: 'rev-1' }),
      undefined,
      10,
    )
    expect(form.preset).toBe('reviewer')
    // The revision is server-derived on create, never replayed from the source.
    expect(form).not.toHaveProperty('presetRevision')
  })

  it('carries the source thinking config and MCP selection', () => {
    const form = buildNewLikeThisForm(
      mkSource({
        id: 's1',
        preset: 'reviewer',
        thinking: { type: 'enabled', budgetTokens: 4096 },
        mcpServerNames: ['srvA'],
      }),
      undefined,
      10,
    )
    expect(form.preset).toBe('reviewer')
    expect(form.thinking).toEqual({ type: 'enabled', budgetTokens: 4096 })
    // The create route treats an absent field as no selection — dropping the
    // source's list would widen the copy to whatever is global later.
    expect(form.enabledMcpServers).toEqual(['srvA'])
  })

  it('keeps a switched persona and its preset provenance', () => {
    const form = buildNewLikeThisForm(
      mkSource({ id: 's1', agent: 'helper', preset: 'reviewer' }),
      undefined,
      10,
    )
    expect(form.agent).toBe('helper')
    expect(form.preset).toBe('reviewer')
  })

  it('omits agent when the source has no persona', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1' }), undefined, 10)
    expect(form.agent).toBeUndefined()
  })

  it('leaves the title undefined when the source has none', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1' }), undefined, 10)
    expect(form.title).toBeUndefined()
  })

  it('inherits the source group only; an ungrouped source stays ungrouped', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1' }), undefined, 10)
    expect(form.groupId).toBeUndefined()
  })

  it('drops the group when the source group is already full', () => {
    const form = buildNewLikeThisForm(
      mkSource({ id: 's1' }),
      groupOf('g1', ['a', 'b', 'c']),
      3,
    )
    expect(form.groupId).toBeUndefined()
  })

  it('carries the source per-first-party-server overrides into the form', () => {
    const form = buildNewLikeThisForm(
      mkSource({ id: 's1', firstPartyTools: { 'git-tools': false } }),
      undefined,
      10,
    )
    expect(form.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('folds the legacy appToolsGit into the override map', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1', appToolsGit: false }), undefined, 10)
    expect(form.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('omits firstPartyTools when the source has no overrides (inherit global)', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1' }), undefined, 10)
    expect(form.firstPartyTools).toBeUndefined()
  })

  it('carries the plugin subset — a narrowed copy must not silently widen', () => {
    const form = buildNewLikeThisForm(
      mkSource({ id: 's1', enabledPlugins: ['plugA@mp1'] }),
      undefined,
      10,
    )
    expect(form.enabledPlugins).toEqual(['plugA@mp1'])
  })

  it('carries an explicit empty plugin subset (none enabled)', () => {
    // `[]` is meaningful ("no plugins") and distinct from `undefined`
    // ("all enabled") — collapsing the two would flip the copy's tool surface.
    const form = buildNewLikeThisForm(
      mkSource({ id: 's1', enabledPlugins: [] }),
      undefined,
      10,
    )
    expect(form.enabledPlugins).toEqual([])
  })

  it('leaves enabledPlugins undefined when the source uses all enabled plugins', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1' }), undefined, 10)
    expect(form.enabledPlugins).toBeUndefined()
  })

  it('maps an isolated source cwd to the main repo (never the live worktree)', () => {
    const form = buildNewLikeThisForm(
      mkSource({
        id: 's1',
        cwd: '/state/worktrees/ws-x',
        worktree: { mainRepoPath: '/repo', branch: 'crw-ws-x', baseSha: 'abc123' },
      }),
      undefined,
      10,
    )
    expect(form.cwd).toBe('/repo')
  })

  it('keeps the plain cwd when the source is not isolated', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1', cwd: '/repo' }), undefined, 10)
    expect(form.cwd).toBe('/repo')
  })

  it('carries the source provider so a native copy stays native', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1', provider: 'native' }), undefined, 10)
    expect(form.provider).toBe('native')
  })

  it('does not inherit the source pin', () => {
    const form = buildNewLikeThisForm(mkSource({ id: 's1', pinned: true }), undefined, 10)
    expect('pinned' in form).toBe(false)
  })
})

describe('buildRestartSessionBody', () => {
  it('carries the source provider (a restart must not revert native → claude)', () => {
    const body = buildRestartSessionBody(mkSource({ id: 's1', provider: 'native' }))
    expect(body.provider).toBe('native')
  })

  it('preserves every restart field and the swap bookkeeping', () => {
    const body = buildRestartSessionBody(
      mkSource({
        id: 's1',
        provider: 'native',
        cwd: '/repo',
        model: 'claude-sonnet-4-6',
        permissionMode: 'acceptEdits',
        agent: 'reviewer',
        preset: 'reviewer',
        title: 'Fix bug',
        betas: ['context-1m-2025-08-07'],
        thinking: { type: 'enabled', budgetTokens: 4096 },
        mcpServerNames: ['srvA'],
        enabledPlugins: ['plugA@mp1'],
        firstPartyTools: { 'git-tools': false },
        showPinnedUserMessage: false,
        autoRecap: true,
        pinned: true,
      }),
    )
    expect(body).toEqual({
      provider: 'native',
      cwd: '/repo',
      model: 'claude-sonnet-4-6',
      permissionMode: 'acceptEdits',
      agent: 'reviewer',
      preset: 'reviewer',
      title: 'Fix bug',
      betas: ['context-1m-2025-08-07'],
      thinking: { type: 'enabled', budgetTokens: 4096 },
      enabledMcpServers: ['srvA'],
      enabledPlugins: ['plugA@mp1'],
      firstPartyTools: { 'git-tools': false },
      showPinnedUserMessage: false,
      autoRecap: true,
      pinned: true,
      joinGroupOf: 's1',
      evictingSource: true,
    })
  })

  it.each(['claude', 'native'] as const)('leaves agent undefined for a %s source without a persona', (provider) => {
    const body = buildRestartSessionBody(mkSource({ id: 's1', provider }))
    expect(body.agent).toBeUndefined()
  })

  it('preserves the preset provenance and the live persona after a switch', () => {
    const body = buildRestartSessionBody(
      mkSource({ id: 's1', agent: 'helper', preset: 'reviewer', presetRevision: 'rev-1' }),
    )
    expect(body.agent).toBe('helper')
    expect(body.preset).toBe('reviewer')
    // Server-derived on create; copying the stale revision would be wrong.
    expect(body).not.toHaveProperty('presetRevision')
  })

  it('maps an isolated source cwd to the main repo (never the live worktree)', () => {
    const body = buildRestartSessionBody(
      mkSource({
        id: 's1',
        cwd: '/state/worktrees/ws-x',
        worktree: { mainRepoPath: '/repo', branch: 'crw-ws-x', baseSha: 'abc123' },
      }),
    )
    expect(body.cwd).toBe('/repo')
  })
})
