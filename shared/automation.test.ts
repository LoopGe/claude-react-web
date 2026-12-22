import { describe, expect, it } from 'vitest'
import {
  automationPromptTargetEqual,
  coerceAutomationRecord,
  sessionSpawnSnapshotFromSession,
  type AutomationRecord,
} from './automation.js'

describe('sessionSpawnSnapshotFromSession', () => {
  it('copies the persisted create-time composition and drops inherit markers', () => {
    const snapshot = sessionSpawnSnapshotFromSession({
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
      memory: { autoMemoryEnabled: true },
      mcpServerNames: ['github'],
      enabledPlugins: ['a@market'],
      firstPartyTools: { apptools: false, 'skills-tools': true },
      appToolsGit: true,
    })
    expect(snapshot).toEqual({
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
      memory: { autoMemoryEnabled: true },
      mcpServerNames: ['github'],
      enabledPlugins: ['a@market'],
      firstPartyTools: { 'git-tools': false, 'skills-tools': true },

    })
  })

  it('falls back to the supplied cwd and returns undefined without any workspace', () => {
    expect(sessionSpawnSnapshotFromSession({ model: 'm' }, '/fallback')).toEqual({
      cwd: '/fallback',
      model: 'm',
    })
    expect(sessionSpawnSnapshotFromSession({ model: 'm' })).toBeUndefined()
  })
})

describe('automationPromptTargetEqual', () => {
  it('ignores object key order in new-session compositions', () => {
    const a = {
      kind: 'new-session' as const,
      title: 'Fresh',
      composition: {
        cwd: '/repo',
        model: 'm',
        firstPartyTools: { 'git-tools': true, 'skills-tools': false },
      },
    }
    const b = {
      kind: 'new-session' as const,
      title: 'Fresh',
      composition: {
        firstPartyTools: { 'skills-tools': false, 'git-tools': true },
        model: 'm',
        cwd: '/repo',
      },
    }
    expect(automationPromptTargetEqual(a, b)).toBe(true)
    expect(automationPromptTargetEqual(a, { ...b, title: 'Other' })).toBe(false)
    expect(
      automationPromptTargetEqual(
        { kind: 'session', sessionId: 'ses_1' },
        { kind: 'session', sessionId: 'ses_2' },
      ),
    ).toBe(false)
  })
})

describe('coerceAutomationRecord', () => {
  it('preserves lastSessionId and a positive lastSessionRun only', () => {
    const base = {
      id: 'aut_1',
      name: 'Daily',
      createdAt: 1,
      updatedAt: 2,
      cwd: '/repo',
      trigger: { type: 'every', every: '10 minutes' },
      tz: 'UTC',
      action: { type: 'prompt', prompt: 'x', target: { kind: 'new-session', composition: { cwd: '/repo' } } },
      status: 'active',
      runCount: 0,
      lastSessionId: 'ses_1',
      lastSessionRun: 2,
    }
    const parsed = coerceAutomationRecord(base) as AutomationRecord
    expect(parsed.lastSessionId).toBe('ses_1')
    expect(parsed.lastSessionRun).toBe(2)
    expect(coerceAutomationRecord({ ...base, lastSessionRun: 0 })?.lastSessionRun).toBeUndefined()
    expect(coerceAutomationRecord({ ...base, lastSessionRun: 1.5 })?.lastSessionRun).toBeUndefined()
  })
})
