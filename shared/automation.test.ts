import { describe, expect, it } from 'vitest'
import {
  AUTOMATION_DENIAL_MAX,
  AUTOMATION_HISTORY_MAX,
  AUTOMATION_HISTORY_OUTPUT_MAX_BYTES,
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
      pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true } },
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
      pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true } },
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

  it('coerces bounded run history, drops malformed entries/denials and truncates long text', () => {
    const base = {
      id: 'aut_1',
      name: 'Daily',
      createdAt: 1,
      updatedAt: 2,
      cwd: '/repo',
      trigger: { type: 'every', every: '10 minutes' },
      tz: 'UTC',
      action: { type: 'prompt', prompt: 'x', target: { kind: 'session', sessionId: 'ses_1' } },
      status: 'active',
      runCount: 1,
    }
    const validDenial = {
      kind: 'permission',
      toolName: 'Bash',
      detail: 'auto-denied',
      at: 100,
    }
    const history = [
      ...Array.from({ length: AUTOMATION_HISTORY_MAX + 2 }, (_, i) => ({
        run: i + 1,
        trigger: 'scheduled',
        startedAt: i,
        attemptCount: 1,
        execution: 'completed',
        denials: [],
        denialCount: 0,
      })),
      {
        run: 99,
        trigger: 'scheduled',
        startedAt: 5,
        execution: 'dispatched',
        output: 'x'.repeat(AUTOMATION_HISTORY_OUTPUT_MAX_BYTES + 500),
        denials: [
          ...Array.from({ length: AUTOMATION_DENIAL_MAX + 3 }, () => ({ ...validDenial })),
          { kind: 'bogus', at: 1 },
        ],
        denialCount: AUTOMATION_DENIAL_MAX + 3,
      },
      { run: 'bad', trigger: 'scheduled', startedAt: 1, execution: 'completed' },
      { run: 1, trigger: 'scheduled', startedAt: 1, execution: 'not-a-status' },
    ]
    const parsed = coerceAutomationRecord({ ...base, history }) as AutomationRecord
    expect(parsed.history).toHaveLength(AUTOMATION_HISTORY_MAX)
    const last = parsed.history!.at(-1)!
    expect(last.run).toBe(99)
    expect(last.denials).toHaveLength(AUTOMATION_DENIAL_MAX)
    expect(last.denialCount).toBe(AUTOMATION_DENIAL_MAX + 3)
    expect(new TextEncoder().encode(last.output!).length).toBeLessThanOrEqual(AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
    expect(parsed.history!.map((entry) => entry.run)).not.toContain(NaN)
  })
})
