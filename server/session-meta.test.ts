import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SESSION_META_KEYS,
  checkpointSessionMeta,
  coerceTaskBudget,
  normalizeLegacyPlanPermissionMode,
  parseSessionMeta,
  patchSessionMeta,
  sessionMetaForSpawn,
  sessionMetaFromOptions,
  toSessionMeta,
  touchSessionMeta,
  type AllMetaKeysListed,
  type SessionMeta,
  type SessionMetaLive,
} from './session-meta.js'
import type { Options } from '../shared/sdk-shapes/index.js'

const REPO = resolve('fixture-repo')
const EXTRA = resolve('fixture-extra')

/** One value for every persisted field, so a key dropped from either the
 *  write projection (`toSessionMeta`) or the read coercion (`parseSessionMeta`)
 *  shows up as a roundtrip diff rather than hiding behind `undefined`. */
function fullMeta(): SessionMeta {
  return {
    id: 'sess-full',
    provider: 'native',
    createdAt: 1700000000000,
    lastActivityAt: 1700000005000,
    cwd: REPO,
    model: 'claude-sonnet-4-5',
    agent: 'reviewer',
    preset: 'code-review',
    presetRevision: 'sha256:abc',
    profileId: 'prof-1',
    permissionMode: 'acceptEdits',
    title: 'Fixture session',
    betas: ['context-1m-2025-08-07'],
    fastMode: true,
    pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true, autoDreamEnabled: false, autoMemoryDirectory: '/mem' } },
    effortLevel: 'high',
    thinking: { type: 'enabled', budgetTokens: 4096 },
    taskBudget: { total: 120000 },
    autoCompactWindow: 400000,
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
    additionalDirectories: [EXTRA],
    messageCount: 12,
    terminated: true,
    terminatedReason: 'completed',
    error: 'boom',
    lastTurnAt: 1700000005000,
    gitStartSha: 'abc123',
    repoRoot: REPO,
    worktree: { mainRepoPath: REPO, branch: 'wt/kb', baseSha: 'abc123', path: '/wt/kb' },
    activeWorktree: { name: 'agent-wt', path: '/wt/agent', branch: null },
    mcpServerNames: ['alpha'],
    enabledPlugins: ['plug@market'],
    showPinnedUserMessage: false,
    autoRecap: true,
    transcriptDetail: 'classic',
    cliDebug: true,
    appToolsGit: false,
    firstPartyTools: { 'git-tools': true, other: null },
    slept: true,
    pinned: true,
    // A lead binding so `teamMode` survives parse (teammates never carry it).
    teamRootId: 'sess-full',
    teamName: 'lead',
    teamParentId: undefined,
    teamMode: true,
    planAnnotations: { 'tu-1': [{ blockIndex: 1, quote: 'passage', comment: 'tighten it' }] },
    messageMetadata: { 'u-1': { body: 'look at this', comments: [{ type: 'quote', text: 'passage', comment: 'tighten it' }] } },
  }
}

describe('session-meta contract', () => {
  it('drops legacy Side Chat records instead of resurfacing them', () => {
    expect(parseSessionMeta({ id: 'side-1', parentId: 'main-1' })).toBeNull()
    expect(parseSessionMeta({ id: 'side-2', forkBoundaryUuid: 'u-1' })).toBeNull()
  })

  it('lists every SessionMeta key in SESSION_META_KEYS', () => {
    // Type-level guard: resolves to true only while the key list covers the
    // interface. A new field on SessionMeta without a list entry surfaces here
    // (and in typecheck) instead of silently vanishing on write.
    const covered: AllMetaKeysListed = true
    expect(covered).toBe(true)
    expect([...SESSION_META_KEYS].sort()).toEqual(Object.keys(fullMeta()).sort())
  })

  it('round-trips a fully populated meta through toSessionMeta -> JSON -> parseSessionMeta', () => {
    const full = fullMeta()
    const { messageCount, ...source } = full
    const projected = toSessionMeta(source, messageCount)
    expect(projected).toEqual(full)
    const parsed = parseSessionMeta(JSON.parse(JSON.stringify(projected)))
    expect(parsed).toEqual(full)
  })

  it('projection takes messageCount from the caller (live ring count)', () => {
    const { messageCount: _unused, ...source } = fullMeta()
    expect(toSessionMeta(source, 42).messageCount).toBe(42)
  })

  it('parseSessionMeta rejects non-objects and id-less rows', () => {
    expect(parseSessionMeta(null)).toBeNull()
    expect(parseSessionMeta('x')).toBeNull()
    expect(parseSessionMeta({})).toBeNull()
    expect(parseSessionMeta({ id: 7 })).toBeNull()
  })

  it('parseSessionMeta normalizes legacy provider / plan mode and drops malformed fields', () => {
    const parsed = parseSessionMeta({
      id: 'legacy-1',
      provider: 'claude',
      permissionMode: 'plan',
      createdAt: 10,
      lastActivityAt: 'not-a-number',
      betas: [1, 'ok'],
      effortLevel: 'bad id',
      taskBudget: { total: -1 },
      autoCompactWindow: -4,
      hooks: 'nope',
      firstPartyTools: { 'git-tools': true, bad: 'yes' },
      teamRootId: 'lead-1',
      teamMode: true,
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.provider).toBe('native')
    expect(parsed!.permissionMode).toBe('default')
    expect(parsed!.lastActivityAt).toBe(10)
    expect(parsed!.messageCount).toBe(0)
    expect(parsed!.terminated).toBe(false)
    expect(parsed!.betas).toBeUndefined()
    expect(parsed!.effortLevel).toBeUndefined()
    expect(parsed!.taskBudget).toBeUndefined()
    expect(parsed!.autoCompactWindow).toBeUndefined()
    expect(parsed!.hooks).toBeUndefined()
    expect(parsed!.teamRootId).toBeUndefined()
    expect(parsed!.teamName).toBeUndefined()
  })

  it('parseSessionMeta adopts a lead team binding and migrates legacy git-tools key', () => {
    const lead = parseSessionMeta({ id: 'lead-1', teamRootId: 'lead-1', teamMode: true })
    expect(lead).toMatchObject({ teamRootId: 'lead-1', teamName: 'lead', teamParentId: undefined, teamMode: true })

    const teammate = parseSessionMeta({ id: 'member-1', teamRootId: 'lead-1', teamName: 'builder' })
    expect(teammate).toMatchObject({ teamRootId: 'lead-1', teamName: 'builder', teamParentId: 'lead-1' })

    const migrated = parseSessionMeta({ id: 's1', firstPartyTools: { 'git-tools': true } })
    expect(migrated!.firstPartyTools).toEqual({ 'git-tools': true })
  })

  it('coerceTaskBudget narrows and preserves the valid shapes', () => {
    expect(coerceTaskBudget({ total: 10.6 })).toEqual({ total: 11 })
    expect(coerceTaskBudget({ total: 0 })).toBeUndefined()
  })

  it('parseSessionMeta migrates legacy memory into the bundled memory plugin settings', () => {
    const parsed = parseSessionMeta({
      id: 'legacy-mem',
      memory: { autoMemoryEnabled: true, autoDreamEnabled: false, autoMemoryDirectory: '  /mem  ' },
    })
    expect(parsed!.pluginSettings).toEqual({
      'memory.claude-react-web': { autoMemoryEnabled: true, autoDreamEnabled: false, autoMemoryDirectory: '/mem' },
    })
    expect((parsed as unknown as { memory?: unknown }).memory).toBeUndefined()
  })

  it('normalizeLegacyPlanPermissionMode folds plan to default only', () => {
    expect(normalizeLegacyPlanPermissionMode({ permissionMode: 'plan' })).toEqual({ permissionMode: 'default' })
    expect(normalizeLegacyPlanPermissionMode({ permissionMode: 'acceptEdits' })).toEqual({ permissionMode: 'acceptEdits' })
    expect(normalizeLegacyPlanPermissionMode({})).toEqual({ permissionMode: undefined })
  })

  it('sessionMetaFromOptions projects the spawn-intent subset and normalizes it', () => {
    const opts = {
      cwd: REPO,
      model: 'claude-sonnet-4-5',
      agent: 'reviewer',
      preset: 'code-review',
      presetRevision: 'sha256:abc',
      profileId: 'prof-1',
      permissionMode: 'plan',
      title: 'Fixture',
      betas: ['context-1m-2025-08-07'],
      additionalDirectories: ['extra'],
      pluginSettings: { 'test.plugin': { autoMemoryEnabled: true } },
      effort: 'medium',
      thinking: { type: 'enabled', budgetTokens: 2048 },
      taskBudget: { total: 50000 },
      settings: { autoCompactWindow: 300000, hooks: { Stop: [] } },
      enabledMcpServers: ['alpha', 'beta'],
      enabledPlugins: ['plug@market'],
      cliDebug: true,
      worktree: { mainRepoPath: REPO, branch: 'wt/x', baseSha: 'deadbeef' },
      teamRootId: 'lead-1',
      teamName: 'lead',
      teamParentId: 'lead-1',
      teamMode: true,
    } as unknown as Options
    expect(sessionMetaFromOptions(opts, 'native')).toEqual({
      provider: 'native',
      cwd: REPO,
      model: 'claude-sonnet-4-5',
      agent: 'reviewer',
      preset: 'code-review',
      presetRevision: 'sha256:abc',
      profileId: 'prof-1',
      permissionMode: 'default',
      title: 'Fixture',
      betas: ['context-1m-2025-08-07'],
      additionalDirectories: [resolve(REPO, 'extra')],
      pluginSettings: { 'test.plugin': { autoMemoryEnabled: true } },
      effortLevel: 'medium',
      thinking: { type: 'enabled', budgetTokens: 2048 },
      taskBudget: { total: 50000 },
      autoCompactWindow: 300000,
      hooks: { Stop: [] },
      mcpServerNames: ['alpha', 'beta'],
      enabledPlugins: ['plug@market'],
      cliDebug: true,
      worktree: { mainRepoPath: REPO, branch: 'wt/x', baseSha: 'deadbeef' },
      teamRootId: 'lead-1',
      teamName: 'lead',
      teamParentId: 'lead-1',
      teamMode: true,
    })

    // mcpServerNames falls back to the resolved spawn map when no explicit
    // selection was carried.
    const fallback = sessionMetaFromOptions(
      { cwd: REPO, mcpServers: { alpha: {}, beta: {} } } as unknown as Options,
      'native',
    )
    expect(fallback.mcpServerNames).toEqual(['alpha', 'beta'])
  })

  it('sessionMetaForSpawn builds fresh spawn meta from options, prefs and lifecycle defaults', () => {
    const opts = {
      cwd: REPO,
      model: 'claude-sonnet-4-5',
      permissionMode: 'plan',
      teamRootId: 'lead-1',
      teamName: 'lead',
      teamParentId: 'lead-1',
      teamMode: true,
    } as unknown as Options
    const snapshot = sessionMetaFromOptions(opts, 'native')
    const meta = sessionMetaForSpawn({
      id: 'fresh-1',
      provider: 'native',
      now: 1234,
      opts,
      snapshot,
      prefs: {
        showPinnedUserMessage: false,
        autoRecap: true,
        transcriptDetail: 'classic',
        appToolsGit: false,
        firstPartyTools: { 'git-tools': null },
        pinned: true,
      },
      messageCount: 7,
    }) satisfies SessionMetaLive
    expect(meta).toMatchObject({
      id: 'fresh-1',
      provider: 'native',
      createdAt: 1234,
      lastActivityAt: 1234,
      cwd: REPO,
      model: 'claude-sonnet-4-5',
      permissionMode: 'default',
      messageCount: 7,
      terminated: false,
      slept: false,
      pinned: true,
      showPinnedUserMessage: false,
      autoRecap: true,
      transcriptDetail: 'classic',
      appToolsGit: false,
      firstPartyTools: { 'git-tools': null },
      teamRootId: 'lead-1',
      teamName: 'lead',
      teamParentId: 'lead-1',
      teamMode: true,
    })
    expect(meta.terminatedReason).toBeUndefined()
    expect(meta.error).toBeUndefined()
  })

  it('sessionMetaForSpawn carries resume-owned fields and resets lifecycle/prefs precedence', () => {
    const existingMeta: SessionMeta = {
      ...fullMeta(),
      id: 'resume-1',
      createdAt: 100,
      terminated: true,
      terminatedReason: 'query_ended',
      error: 'boom',
      slept: true,
      lastTurnAt: 555,
      gitStartSha: 'sha-old',
      repoRoot: 'root-old',
      worktree: { mainRepoPath: REPO, branch: 'wt/old', baseSha: 'abc', path: '/wt/old' },
      activeWorktree: { name: 'wt-old', path: '/wt/old', branch: 'wt/old' },
      hooks: { Stop: [] },
      additionalDirectories: [EXTRA],
      cliDebug: true,
      showPinnedUserMessage: true,
      autoRecap: false,
      transcriptDetail: 'standard',
      appToolsGit: true,
      firstPartyTools: { 'git-tools': true },
      pinned: true,
      title: 'old title',
      teamRootId: 'resume-1',
      teamName: 'lead',
      teamParentId: undefined,
      teamMode: true,
    }
    const opts = {
      cwd: REPO,
      model: 'new-model',
      permissionMode: 'acceptEdits',
      title: 'snapshot title',
    } as unknown as Options
    const snapshot = sessionMetaFromOptions(opts, 'native')
    const meta = sessionMetaForSpawn({
      id: 'resume-1',
      provider: 'native',
      now: 2000,
      opts,
      snapshot,
      existingMeta,
      prefs: { showPinnedUserMessage: false, pinned: false },
      messageCount: 3,
    })
    expect(meta).toMatchObject({
      id: 'resume-1',
      createdAt: 100,
      lastActivityAt: 2000,
      title: 'old title',
      cwd: REPO,
      worktree: existingMeta.worktree,
      activeWorktree: existingMeta.activeWorktree,
      gitStartSha: 'sha-old',
      repoRoot: 'root-old',
      lastTurnAt: 555,
      terminated: false,
      slept: false,
      pinned: undefined,
      showPinnedUserMessage: false,
      autoRecap: false,
      transcriptDetail: 'standard',
      cliDebug: true,
      appToolsGit: true,
      firstPartyTools: { 'git-tools': true },
      hooks: existingMeta.hooks,
      additionalDirectories: [EXTRA],
      teamRootId: 'resume-1',
      teamName: 'lead',
      teamMode: true,
      permissionMode: 'acceptEdits',
      model: 'new-model',
      messageCount: 3,
    })
    expect(meta.terminatedReason).toBeUndefined()
    expect(meta.error).toBeUndefined()
  })

  it('meta write helpers patch/touch/checkpoint without aliasing the store copy', () => {
    const live = fullMeta() as SessionMetaLive
    patchSessionMeta(live, { title: 'renamed', pinned: true, agent: undefined })
    expect(live.title).toBe('renamed')
    expect(live.pinned).toBe(true)
    expect(live.agent).toBeUndefined()
    expect(live.id).toBe('sess-full')

    touchSessionMeta(live, 9999)
    expect(live.lastActivityAt).toBe(9999)

    const checkpoint = checkpointSessionMeta(live, 42)
    expect(live.messageCount).toBe(42)
    expect(checkpoint.messageCount).toBe(42)
    expect(checkpoint).not.toBe(live)
    live.title = 'mutated-after-checkpoint'
    expect(checkpoint.title).toBe('renamed')
  })
})
