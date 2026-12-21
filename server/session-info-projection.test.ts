import { describe, expect, it } from 'vitest'
import type { SessionMeta } from './session-meta.js'
import {
  SESSION_INFO_SOURCE,
  projectSessionInfo,
  teamInfoOf,
  type SessionInfoProjectionContext,
  type SessionInfoSource,
  type SessionLiveOverlay,
} from './session-info-projection.js'
import type { SessionInfo } from './session-types.js'
import type { ProviderCapabilities } from './providers/types.js'

const caps = {
  supportsTaskControl: true,
  supportsTaskOutputStream: false,
  supportsPlugins: true,
  supportsHooks: false,
  supportsMemory: true,
  supportsPluginSkills: true,
  supportsSteering: true,
} as unknown as ProviderCapabilities

function makeContext(overrides: Partial<SessionInfoProjectionContext> = {}): SessionInfoProjectionContext {
  return {
    defaultProvider: 'native',
    capsOf: () => caps,
    terminalSupported: true,
    terminalRunning: () => false,
    teamModeEnabled: () => true,
    ...overrides,
  }
}

function fullMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    provider: 'native',
    createdAt: 100,
    lastActivityAt: 200,
    cwd: '/repo',
    model: 'test-model',
    agent: 'reviewer',
    preset: 'review',
    presetRevision: 'rev:1',
    profileId: undefined,
    permissionMode: 'acceptEdits',
    title: 'Session one',
    betas: ['context-1m'],
    fastMode: true,
    memory: { autoMemoryEnabled: true },
    effortLevel: 'high',
    thinking: { type: 'adaptive' },
    taskBudget: { total: 1000 },
    autoCompactWindow: 200_000,
    hooks: {},
    additionalDirectories: ['/extra'],
    messageCount: 12,
    terminated: false,
    terminatedReason: undefined,
    error: undefined,
    lastTurnAt: 150,
    gitStartSha: 'abc123',
    repoRoot: '/repo',
    worktree: undefined,
    activeWorktree: undefined,
    parentId: undefined,
    forkBoundaryUuid: undefined,
    mcpServerNames: ['alpha'],
    enabledPlugins: ['plug@market'],
    showPinnedUserMessage: true,
    autoRecap: false,
    transcriptDetail: 'classic',
    cliDebug: true,
    appToolsGit: true,
    firstPartyTools: { 'git-tools': true },
    slept: false,
    pinned: true,
    teamRootId: 's1',
    teamName: 'lead',
    teamParentId: undefined,
    teamMode: true,
    ...overrides,
  }
}

function liveOverlay(overrides: Partial<SessionLiveOverlay> = {}): SessionLiveOverlay {
  return {
    subscribers: 3,
    messageCount: 14,
    betas: ['live-beta'],
    fastModeState: 'on',
    fastModeSupported: true,
    sandbox: { enabled: true, mode: 'workspace-write' } as unknown as SessionInfo['sandbox'],
    compacting: true,
    pluginErrors: [{ plugin: 'x@m', type: 'path-not-found', message: 'missing' }],
    effortOptions: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    effortDefault: 'high',
    thinkingSupported: true,
    steeringSupported: true,
    running: true,
    working: true,
    workingSince: 190,
    backgroundSubagentCount: 2,
    lastTurnSummary: 'done',
    pendingPermissionCount: 1,
    phase: 'working',
    recap: undefined,
    skillOverride: { kind: 'disabled' },
    transcriptDegraded: true,
    firstPartyRevision: 'fp-rev',
    ...overrides,
  }
}

describe('SessionInfo projection', () => {
  it('classifies every SessionInfo key and keeps base fields identical live vs dormant', () => {
    const declared: Record<SessionInfoSource, number> = { base: 0, live: 0 }
    for (const source of Object.values(SESSION_INFO_SOURCE)) declared[source]++
    expect(declared.base + declared.live).toBe(69)
    expect(Object.keys(SESSION_INFO_SOURCE)).toHaveLength(69)

    const ctx = makeContext()
    const meta = fullMeta()
    const dormant = projectSessionInfo(meta, undefined, ctx)
    const live = projectSessionInfo(meta, liveOverlay(), ctx)

    for (const key of Object.keys(SESSION_INFO_SOURCE) as Array<keyof SessionInfo>) {
      if (SESSION_INFO_SOURCE[key] !== 'base') continue
      expect(live[key], key).toEqual(dormant[key])
    }
  })

  it('projects dormant defaults and live overlay values independently', () => {
    const ctx = makeContext()
    const meta = fullMeta()
    const dormant = projectSessionInfo(meta, undefined, ctx)
    expect(dormant).toMatchObject({
      id: 's1',
      provider: 'native',
      title: 'Session one',
      agent: 'reviewer',
      profileId: undefined,
      subscribers: 0,
      messageCount: 12,
      running: false,
      working: false,
      workingSince: undefined,
      backgroundSubagentCount: undefined,
      pendingPermissionCount: 0,
      phase: 'dormant',
      recap: undefined,
      skillOverride: undefined,
      team: { rootId: 's1', name: 'lead', role: 'lead', enabled: true },
    })
    expect(dormant.betas).toBeUndefined()
    expect(dormant.firstPartyRevision).toBeUndefined()

    const live = projectSessionInfo(meta, liveOverlay(), ctx)
    expect(live).toMatchObject({
      subscribers: 3,
      messageCount: 14,
      betas: ['live-beta'],
      fastModeState: 'on',
      fastModeSupported: true,
      sandbox: { enabled: true, mode: 'workspace-write' },
      compacting: true,
      pluginErrors: [{ plugin: 'x@m', type: 'path-not-found', message: 'missing' }],
      effortOptions: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
      effortDefault: 'high',
      thinkingSupported: true,
      steeringSupported: true,
      running: true,
      working: true,
      workingSince: 190,
      backgroundSubagentCount: 2,
      lastTurnSummary: 'done',
      pendingPermissionCount: 1,
      phase: 'working',
      skillOverride: { kind: 'disabled' },
      transcriptDegraded: true,
      firstPartyRevision: 'fp-rev',
    })
  })

  it('falls back to the default provider, reads capabilities/terminal/team from context', () => {
    const ctx = makeContext({
      defaultProvider: 'fallback',
      capsOf: (provider) => {
        expect(provider).toBe('fallback')
        return caps
      },
      terminalSupported: false,
      terminalRunning: (id) => id === 's1',
      teamModeEnabled: () => false,
    })
    const meta = fullMeta({
      provider: undefined,
      teamRootId: 'lead-root',
      teamName: 'worker',
      teamParentId: undefined,
    })
    const info = projectSessionInfo(meta, undefined, ctx)
    expect(info.provider).toBe('fallback')
    expect(info.terminalSupported).toBe(false)
    expect(info.terminalRunning).toBe(true)
    expect(info.team).toEqual({ rootId: 'lead-root', name: 'worker', parentId: 'lead-root', role: 'member', enabled: false })
    expect(info.taskControlSupported).toBe(true)
    expect(info.taskOutputStreamSupported).toBe(false)
    expect(info.pluginsSupported).toBe(true)
    expect(info.hooksSupported).toBe(false)
    expect(info.memorySupported).toBe(true)
    expect(info.pluginSkillsSupported).toBe(true)
    expect(info.profileId).toBeUndefined()
  })

  it('derives canRetryResume and terminated phase from persisted lifecycle meta', () => {
    const ctx = makeContext()
    const retryable = projectSessionInfo(
      fullMeta({ terminated: true, terminatedReason: 'query_ended' }),
      undefined,
      ctx,
    )
    expect(retryable.phase).toBe('terminated')
    expect(retryable.canRetryResume).toBe(true)
    const hard = projectSessionInfo(
      fullMeta({ terminated: true, terminatedReason: 'deleted' }),
      undefined,
      ctx,
    )
    expect(hard.phase).toBe('terminated')
    expect(hard.canRetryResume).toBe(false)
  })

  it('teamInfoOf returns undefined without a root or member name', () => {
    const meta = fullMeta({ teamRootId: undefined })
    expect(teamInfoOf(meta, () => true)).toBeUndefined()
    expect(teamInfoOf(fullMeta({ teamRootId: 'other', teamName: undefined }), () => true)).toBeUndefined()
  })
})
