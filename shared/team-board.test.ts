import { describe, expect, it } from 'vitest'
import {
  deriveTeamTaskStale,
  formatTaskAutoClaimText,
  formatTeamDeliveryBatch,
  formatTeamDeliveryBlockText,
  formatTeamMemberConfigChangeText,
  formatTeamPermissionDecisionText,
  formatTeamPermissionModeChangeText,
  formatTeamStaleTasksNoticeText,
  isTeamMemberActiveForStale,
  isTeamMemberPermissionMode,
  isTeamPermissionRequestKind,
  isTeamPermissionRequestState,
  isTeamWaitEventKind,
  parseTeamDeliveryBatch,
  TEAM_BOARD_NAME,
  TEAM_BOARD_NOTICE_PREFIX,
  TEAM_PERMISSION_PATH_MAX,
  TEAM_PERMISSION_REASON_MAX,
  TEAM_PERMISSION_REQUESTS_MAX,
  TEAM_STALE_AFTER_MS,
  TEAM_STALE_NOTICE_MAX,
  TEAM_WAIT_TIMEOUT_DEFAULT_MS,
  TEAM_WAIT_TIMEOUT_MAX_MS,
  teamPermissionModeRank,
  teamTaskOpenBlockers,
  type TeamPermissionRequest,
  type TeamTask,
} from './team'

function task(overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id: 'task-1',
    subject: 'Ship it',
    description: '',
    status: 'pending',
    createdBy: 'lead',
    blockedBy: [],
    writeScopes: [],
    createdAt: 0,
    updatedAt: 0,
    revision: 1,
    ...overrides,
  }
}

const T = TEAM_STALE_AFTER_MS

describe('deriveTeamTaskStale', () => {
  it('reports unclaimed / not_started for pending tasks after the threshold', () => {
    expect(deriveTeamTaskStale(task(), false, T - 1)).toBeNull()
    expect(deriveTeamTaskStale(task(), false, T)).toEqual({ reason: 'unclaimed', ageMs: T })
    expect(deriveTeamTaskStale(task({ owner: 'worker' }), false, T + 5))
      .toEqual({ reason: 'not_started', ageMs: T + 5 })
    expect(deriveTeamTaskStale(task({ owner: 'worker' }), true, T * 5)).toBeNull()
    expect(deriveTeamTaskStale(task(), true, T * 5)).toBeNull()
  })

  it('reports no_progress for inactive in_progress owners, measured from the later of updatedAt and report.at', () => {
    const base = task({ status: 'in_progress', owner: 'worker', updatedAt: 0 })
    expect(deriveTeamTaskStale(base, false, T - 1)).toBeNull()
    expect(deriveTeamTaskStale(base, false, T)).toEqual({ reason: 'no_progress', ageMs: T })
    expect(deriveTeamTaskStale(base, true, T * 3)).toBeNull()
    const reported = {
      ...base,
      report: { outcome: 'blocked' as const, summary: 'x', by: 'worker', at: 10 * 60_000 },
    }
    expect(deriveTeamTaskStale(reported, false, 20 * 60_000)).toBeNull()
    expect(deriveTeamTaskStale(reported, false, 25 * 60_000))
      .toEqual({ reason: 'no_progress', ageMs: 15 * 60_000 })
  })

  it('reports awaiting_review for pending_review tasks regardless of owner activity', () => {
    const review = task({
      status: 'pending_review',
      owner: 'worker',
      updatedAt: 0,
      report: { outcome: 'done', summary: 'ok', by: 'worker', at: 5 * 60_000 },
    })
    expect(deriveTeamTaskStale(review, true, 19 * 60_000)).toBeNull()
    expect(deriveTeamTaskStale(review, true, 20 * 60_000))
      .toEqual({ reason: 'awaiting_review', ageMs: 15 * 60_000 })
  })

  it('never marks lead tasks, completed/cancelled/deleted tasks, and honours threshold overrides', () => {
    expect(deriveTeamTaskStale(task({ owner: 'lead' }), false, T * 9)).toBeNull()
    expect(deriveTeamTaskStale(task({ owner: 'lead', status: 'in_progress' }), false, T * 9)).toBeNull()
    expect(deriveTeamTaskStale(task({ status: 'completed' }), false, T * 9)).toBeNull()
    expect(deriveTeamTaskStale(task({ status: 'cancelled' }), false, T * 9)).toBeNull()
    expect(deriveTeamTaskStale(task({ deletedAt: 10 }), false, T * 9)).toBeNull()
    expect(deriveTeamTaskStale(task({ createdAt: 50 }), false, 100, 50)).toEqual({ reason: 'unclaimed', ageMs: 50 })
    expect(deriveTeamTaskStale(task(), false, T * 9, 0)).toBeNull()
  })
})

describe('isTeamMemberActiveForStale', () => {
  it('treats working / turn-in-flight / pending-approval live members as active', () => {
    expect(isTeamMemberActiveForStale({ running: true, working: true })).toBe(true)
    expect(isTeamMemberActiveForStale({ running: true, phase: 'working' })).toBe(true)
    expect(isTeamMemberActiveForStale({ running: true, turnInFlight: true })).toBe(true)
    expect(isTeamMemberActiveForStale({ running: true, pendingPermissionCount: 2 })).toBe(true)
  })

  it('treats idle, dormant, slept and terminated members as inactive', () => {
    expect(isTeamMemberActiveForStale({ running: true, phase: 'idle' })).toBe(false)
    expect(isTeamMemberActiveForStale({ running: false, working: true })).toBe(false)
    expect(isTeamMemberActiveForStale({ running: true, slept: true, working: true })).toBe(false)
    expect(isTeamMemberActiveForStale({ running: true, terminated: true, turnInFlight: true })).toBe(false)
  })
})

describe('teamTaskOpenBlockers', () => {
  it('lists missing, deleted and incomplete dependencies', () => {
    const tasks = [
      task({ id: 'done', status: 'completed' }),
      task({ id: 'open', status: 'in_progress' }),
      task({ id: 'gone', status: 'completed', deletedAt: 1 }),
      task({ id: 'target', blockedBy: ['done', 'open', 'gone', 'missing'] }),
    ]
    expect(teamTaskOpenBlockers(tasks[3]!, tasks)).toEqual(['open', 'gone', 'missing'])
    expect(teamTaskOpenBlockers(task({ blockedBy: [] }), tasks)).toEqual([])
  })
})

describe('board notice and auto-claim texts', () => {
  it('formats the auto-claim message with id and subject', () => {
    expect(formatTaskAutoClaimText({ id: 'task-3', subject: 'Write docs' }))
      .toBe('Task "Write docs" (task-3) was auto-claimed for you (team auto-claim is on). Start working on it now and report progress with team_report.')
  })

  it('formats stale task notices as a task-board notice with ages in minutes', () => {
    const text = formatTeamStaleTasksNoticeText([
      { task: task({ id: 'task-1', subject: 'Unowned' }), stale: { reason: 'unclaimed', ageMs: T } },
      {
        task: task({ id: 'task-2', subject: 'Owned', status: 'in_progress', owner: 'worker' }),
        stale: { reason: 'no_progress', ageMs: 30 * 60_000 },
      },
    ])
    expect(text.startsWith(TEAM_BOARD_NOTICE_PREFIX)).toBe(true)
    expect(text).toContain('Task "Unowned" (task-1) [pending, unowned] is stale (unclaimed, 15m).')
    expect(text).toContain('Task "Owned" (task-2) [in_progress, owner worker] is stale (no_progress, 30m).')
    expect(text.endsWith('Review the task board: reassign the work, request changes, or remind the owner.')).toBe(true)
    expect(formatTeamStaleTasksNoticeText([])).toBe('')

    // A large stale set is bounded and reports how many tasks did not fit.
    const many = Array.from({ length: 30 }, (_, index) => ({
      task: task({ id: `task-${index + 1}`, subject: `Stale task ${index + 1} ${'x'.repeat(120)}` }),
      stale: { reason: 'unclaimed' as const, ageMs: T },
    }))
    const clipped = formatTeamStaleTasksNoticeText(many)
    expect(clipped.length).toBeLessThanOrEqual(TEAM_STALE_NOTICE_MAX)
    expect(clipped).toMatch(/… and \d+ more stale task\(s\)\./)
    expect(clipped.endsWith('Review the task board: reassign the work, request changes, or remind the owner.')).toBe(true)
  })

  it('round-trips a board notice through the batch parser and text formatter', () => {
    const notice = formatTeamStaleTasksNoticeText([
      { task: task({ id: 'task-1', subject: 'Unowned' }), stale: { reason: 'unclaimed', ageMs: T } },
    ])
    const items = [
      { kind: 'notice' as const, from: TEAM_BOARD_NAME, text: notice },
      { kind: 'message' as const, from: 'lead', text: 'ping' },
    ]
    const batch = formatTeamDeliveryBatch(items, 'ab12cd34')
    const parsed = parseTeamDeliveryBatch(batch)
    expect(parsed).not.toBeNull()
    expect(parsed![0]).toEqual({
      kind: 'notice',
      from: TEAM_BOARD_NAME,
      body: notice.slice('Team notice: '.length),
    })
    expect(formatTeamDeliveryBlockText(parsed![0]!)).toBe(notice)
  })
})

describe('team_wait contract helpers', () => {
  it('accepts only known wait event kinds and exports sane timing bounds', () => {
    for (const kind of ['task', 'message', 'shutdown', 'member', 'approval', 'stale', 'settings']) {
      expect(isTeamWaitEventKind(kind)).toBe(true)
    }
    expect(isTeamWaitEventKind('nope')).toBe(false)
    expect(isTeamWaitEventKind(1)).toBe(false)
    expect(TEAM_WAIT_TIMEOUT_DEFAULT_MS).toBeLessThanOrEqual(TEAM_WAIT_TIMEOUT_MAX_MS)
  })
})

describe('permission collaboration contract helpers', () => {
  const modeRequest: TeamPermissionRequest = {
    id: 'perm-aa11bb22', kind: 'permission_mode', memberId: 'm-1', memberName: 'worker',
    permissionMode: 'auto', state: 'pending', requestedAt: 1,
  }
  const pathRequest: TeamPermissionRequest = {
    id: 'perm-cc33dd44', kind: 'allowed_path', memberId: 'm-1', memberName: 'worker',
    allowedPath: '/tmp/extra', state: 'pending', requestedAt: 2,
  }

  it('exports bounded request constants and guards', () => {
    expect(TEAM_PERMISSION_REQUESTS_MAX).toBe(16)
    expect(TEAM_PERMISSION_REASON_MAX).toBe(500)
    expect(TEAM_PERMISSION_PATH_MAX).toBe(1024)
    expect(isTeamPermissionRequestKind('permission_mode')).toBe(true)
    expect(isTeamPermissionRequestKind('allowed_path')).toBe(true)
    expect(isTeamPermissionRequestKind('other')).toBe(false)
    expect(isTeamPermissionRequestState('pending')).toBe(true)
    expect(isTeamPermissionRequestState('approved')).toBe(true)
    expect(isTeamPermissionRequestState('rejected')).toBe(true)
    expect(isTeamPermissionRequestState('done')).toBe(false)
    expect(isTeamMemberPermissionMode('default')).toBe(true)
    expect(isTeamMemberPermissionMode('auto')).toBe(true)
    expect(isTeamMemberPermissionMode('bypassPermissions')).toBe(true)
    expect(isTeamMemberPermissionMode('acceptEdits')).toBe(false)
  })

  it('ranks permission modes ask < auto < bypass by their nearest preset', () => {
    expect(teamPermissionModeRank('default')).toBe(0)
    expect(teamPermissionModeRank('acceptEdits')).toBe(1)
    expect(teamPermissionModeRank('auto')).toBe(1)
    expect(teamPermissionModeRank('bypassPermissions')).toBe(2)
    expect(teamPermissionModeRank(undefined)).toBe(0)
  })

  it('formats decision notices for both kinds, decisions and optional reasons', () => {
    expect(formatTeamPermissionDecisionText('worker', modeRequest, 'approved'))
      .toBe('Team notice: teammate "worker" had permission request perm-aa11bb22 (permission mode auto) approved by the user.')
    expect(formatTeamPermissionDecisionText('worker', modeRequest, 'rejected', ' too broad '))
      .toBe('Team notice: teammate "worker" had permission request perm-aa11bb22 (permission mode auto) rejected by the user — too broad.')
    expect(formatTeamPermissionDecisionText('worker', pathRequest, 'approved', 'ok'))
      .toBe('Team notice: teammate "worker" had permission request perm-cc33dd44 (allowed path /tmp/extra) approved by the user — ok.')
    expect(formatTeamPermissionDecisionText('worker', pathRequest, 'rejected'))
      .toBe('Team notice: teammate "worker" had permission request perm-cc33dd44 (allowed path /tmp/extra) rejected by the user.')
  })

  it('formats the direct mode-change notice', () => {
    expect(formatTeamPermissionModeChangeText('worker', 'bypassPermissions'))
      .toBe('Team notice: teammate "worker" permission mode was changed to bypassPermissions by the user; any pending permission-mode request for this teammate was superseded.')
  })

  it('round-trips permission decision and mode-change notices through the batch parser', () => {
    const approved = formatTeamPermissionDecisionText('worker', modeRequest, 'approved', 'looks good')
    const rejected = formatTeamPermissionDecisionText('worker', pathRequest, 'rejected')
    const changed = formatTeamPermissionModeChangeText('worker', 'auto')
    const batch = formatTeamDeliveryBatch([
      { kind: 'notice', from: 'worker', text: approved },
      { kind: 'notice', from: 'worker', text: rejected },
      { kind: 'notice', from: 'worker', text: changed },
      { kind: 'message', from: 'lead', text: 'noted' },
    ], 'ab12cd34')
    const parsed = parseTeamDeliveryBatch(batch)
    expect(parsed).toEqual([
      { kind: 'notice', from: 'worker', body: approved.slice('Team notice: '.length) },
      { kind: 'notice', from: 'worker', body: rejected.slice('Team notice: '.length) },
      { kind: 'notice', from: 'worker', body: changed.slice('Team notice: '.length) },
      { kind: 'message', from: 'lead', body: 'noted' },
    ])
    expect(formatTeamDeliveryBlockText(parsed![0]!)).toBe(approved)
    expect(formatTeamDeliveryBlockText(parsed![2]!)).toBe(changed)
  })
})

describe('member config change notice', () => {
  it('formats model, effort (including null) and agent (including null) changes', () => {
    expect(formatTeamMemberConfigChangeText('worker', { model: 'm-strong' }))
      .toBe('Team notice: teammate "worker" configuration was changed by the user (model → m-strong).')
    expect(formatTeamMemberConfigChangeText('worker', { effort: null }))
      .toBe('Team notice: teammate "worker" configuration was changed by the user (effort → model default).')
    expect(formatTeamMemberConfigChangeText('worker', { agent: null }))
      .toBe('Team notice: teammate "worker" configuration was changed by the user (agent → none).')
    expect(formatTeamMemberConfigChangeText('worker', {
      model: 'm-strong', effort: 'max', agent: 'reviewer',
    })).toBe(
      'Team notice: teammate "worker" configuration was changed by the user (model → m-strong, effort → max, agent → reviewer).',
    )
  })

  it('round-trips the config change notice through the batch parser', () => {
    const notice = formatTeamMemberConfigChangeText('worker', { model: 'm-strong', effort: null, agent: 'scribe' })
    const batch = formatTeamDeliveryBatch([
      { kind: 'notice', from: 'worker', text: notice },
      { kind: 'message', from: 'lead', text: 'got it' },
    ], 'ab12cd34')
    const parsed = parseTeamDeliveryBatch(batch)
    expect(parsed).toEqual([
      { kind: 'notice', from: 'worker', body: notice.slice('Team notice: '.length) },
      { kind: 'message', from: 'lead', body: 'got it' },
    ])
    expect(formatTeamDeliveryBlockText(parsed![0]!)).toBe(notice)
  })
})
