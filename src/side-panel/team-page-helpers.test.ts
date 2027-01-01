import { describe, expect, it } from 'vitest'
import { DEFAULT_LOCALE } from '../../shared/i18n/locales'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'
import type { SessionInfo } from '../types'
import type { TeamMessage, TeamTask } from '../../shared/team'
import {
  buildMemberConfigPatch,
  canonicalMemberMode,
  memberActivityMap,
  memberConfigDraft,
  notifyActive,
  notifyUnavailableReason,
  teamTaskBoardView,
  visibleTeamMessages,
  parseReportSummary,
  teamMemberInitials,
  teamMemberStateLabel,
  teamMemberTone,
} from './team-page-helpers'

const t = Object.assign(bindT(DEFAULT_LOCALE, 'chat'), {
  plural: bindTPlural(DEFAULT_LOCALE, 'chat'),
}) as TFunction<'chat'>

describe('team member identity', () => {
  it('gives the lead the neutral tone and teammates a stable 1..5 tone', () => {
    expect(teamMemberTone('lead')).toBe(0)
    for (const name of ['display-native', 'media-ledger', 'media-request', 'worker', 'ui-redesign']) {
      const tone = teamMemberTone(name)
      expect(tone).toBeGreaterThanOrEqual(1)
      expect(tone).toBeLessThanOrEqual(5)
      expect(teamMemberTone(name)).toBe(tone)
    }
  })

  it('derives two-letter initials from the name', () => {
    expect(teamMemberInitials('display-native')).toBe('DN')
    expect(teamMemberInitials('media-ledger')).toBe('ML')
    expect(teamMemberInitials('lead')).toBe('LE')
    expect(teamMemberInitials('worker')).toBe('WO')
  })
})

describe('teamMemberStateLabel', () => {
  const base = { terminated: false, working: false, running: true }

  it('names the three healthy states compactly', () => {
    expect(teamMemberStateLabel(t, { ...base, working: true })).toBe('Working')
    expect(teamMemberStateLabel(t, base)).toBe('Idle')
    expect(teamMemberStateLabel(t, { ...base, running: false })).toBe('Sleeping')
  })

  it('returns null when the detailed statusLabel must carry the reason', () => {
    expect(teamMemberStateLabel(t, { ...base, terminated: true })).toBeNull()
    expect(teamMemberStateLabel(t, { ...base, error: 'boom' })).toBeNull()
    expect(teamMemberStateLabel(t, { ...base, compacting: true })).toBeNull()
    expect(teamMemberStateLabel(t, { ...base, backgroundSubagentCount: 2 })).toBeNull()
  })
})

describe('parseReportSummary', () => {
  it('keeps paragraphs, section sub-heads, bullet lists and inline code in order', () => {
    const summary = [
      'M5A+M5B done, committed as `403a0d21` on `crw/037fb33e`.',
      '',
      'SHIPPED',
      '- hello: `dpi` + `monitor`',
      '- Geometry: mixed-DPI normalization',
      'TESTS',
      'All suites pass.',
    ].join('\n')
    expect(parseReportSummary(summary)).toEqual([
      { kind: 'paragraph', text: 'M5A+M5B done, committed as `403a0d21` on `crw/037fb33e`.' },
      { kind: 'subhead', text: 'SHIPPED' },
      {
        kind: 'list',
        items: ['hello: `dpi` + `monitor`', 'Geometry: mixed-DPI normalization'],
      },
      // An all-caps line right after a list (no blank line) still closes it.
      { kind: 'subhead', text: 'TESTS' },
      { kind: 'paragraph', text: 'All suites pass.' },
    ])
  })

  it('treats markdown headings as sub-heads and keeps multi-line paragraphs', () => {
    expect(parseReportSummary('## Plan\nline one\nline two\n\n* star item')).toEqual([
      { kind: 'subhead', text: 'Plan' },
      { kind: 'paragraph', text: 'line one\nline two' },
      { kind: 'list', items: ['star item'] },
    ])
  })

  it('returns no blocks for an empty summary', () => {
    expect(parseReportSummary('   \n\n')).toEqual([])
  })
})

function member(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    createdAt: 1,
    lastActivityAt: 1,
    subscribers: 0,
    messageCount: 0,
    running: true,
    terminated: false,
    working: false,
    phase: 'idle',
    team: { rootId: 'lead-1', name: id, role: 'member', enabled: true },
    ...overrides,
  } as SessionInfo
}

function task(id: string, overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id,
    subject: id,
    description: '',
    status: 'pending',
    createdBy: 'lead',
    blockedBy: [],
    writeScopes: [],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    ...overrides,
  }
}

describe('team page member helpers', () => {
  it('projects and patches only changed member configuration fields', () => {
    const target = member('worker', { model: 'lead-model', effortLevel: 'high', agent: 'reviewer' })
    expect(memberConfigDraft(target)).toEqual({ model: 'lead-model', effort: 'high', agent: 'reviewer' })
    expect(memberConfigDraft({ ...target, model: undefined, effortLevel: undefined, agent: undefined }))
      .toEqual({ model: '', effort: '', agent: '' })

    expect(buildMemberConfigPatch(target, { model: '', effort: '', agent: '' }, false)).toEqual({
      model: null,
      effort: null,
      agent: null,
    })
    expect(buildMemberConfigPatch(target, { model: 'lead-model', effort: 'low', agent: 'reviewer' }, true))
      .toEqual({})
    expect(buildMemberConfigPatch(target, { model: 'other', effort: 'low', agent: 'reviewer' }, false))
      .toEqual({ model: 'other', effort: 'low' })
    expect(buildMemberConfigPatch(target, { model: 'lead-model', effort: 'high', agent: 'reviewer' }, false))
      .toEqual({})
  })

  it('projects legacy permission modes onto a valid team member mode', () => {
    expect(canonicalMemberMode('default')).toBe('default')
    expect(canonicalMemberMode(undefined)).toBe('default')
  })

  it('computes stale-activity and notification availability from member state', () => {
    const sleeping = member('sleeping', { slept: true })
    const terminated = member('terminated', { terminated: true })
    const active = member('active', { working: true })
    const members = [sleeping, terminated, active]

    expect(memberActivityMap(members)).toEqual(new Map([
      ['sleeping', false],
      ['terminated', false],
      ['active', true],
    ]))
    expect(notifyUnavailableReason('sleeping', members)).toBe('sleeping')
    expect(notifyUnavailableReason('terminated', members)).toBe('terminated')
    expect(notifyUnavailableReason('active', members)).toBeNull()
    expect(notifyUnavailableReason('lead', members)).toBeNull()
    expect(notifyUnavailableReason('missing', members)).toBeNull()
    expect(notifyActive('active', true, members)).toBe(true)
    expect(notifyActive('sleeping', true, members)).toBe(false)
    expect(notifyActive('active', false, members)).toBe(false)
  })
})

describe('team page message helpers', () => {
  const messages: TeamMessage[] = [
    { seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'one', createdAt: 1, delivered: true },
    { seq: 2, kind: 'notice', from: 'worker', to: 'lead', text: 'two', createdAt: 2, delivered: true },
    { seq: 3, kind: 'message', from: 'worker', to: 'lead', text: 'three', createdAt: 3, delivered: true },
  ]

  it('filters before taking the newest limited window in reverse order', () => {
    expect(visibleTeamMessages(messages, 'all', 1, 2)).toEqual({
      filtered: messages,
      visible: [messages[2], messages[1]],
    })
    expect(visibleTeamMessages(messages, 'notice', 0, 50).visible.map((m) => m.seq)).toEqual([2])
    expect(visibleTeamMessages(messages, 'unread', 2, 50).visible.map((m) => m.seq)).toEqual([3])
  })
})

describe('team page task board helpers', () => {
  const tasks = [
    task('t1', { status: 'pending', owner: 'worker' }),
    task('t2', { status: 'in_progress', owner: 'lead' }),
    task('t3', { status: 'pending_review', owner: 'worker' }),
    task('t4', { status: 'completed' }),
    task('t5', { status: 'cancelled', owner: 'worker' }),
  ]

  it('derives counts and slices for the owner and status filters', () => {
    const all = teamTaskBoardView(tasks, 'pending_review', 'all')
    expect(all.counts).toEqual({
      all: 5,
      pending: 1,
      in_progress: 1,
      pending_review: 1,
      completed: 1,
      cancelled: 1,
    })
    expect(all.activeFilter).toBe('pending_review')
    expect(all.activeVisible.map((t) => t.id)).toEqual(['t1', 't2', 't3'])
    expect(all.doneVisible.map((t) => t.id)).toEqual(['t4', 't5'])
    expect(all.statusVisible.map((t) => t.id)).toEqual(['t3'])
    expect([all.completedDoneCount, all.cancelledDoneCount]).toEqual([1, 1])

    const unassigned = teamTaskBoardView(tasks, 'cancelled', 'none')
    expect(unassigned.counts.all).toBe(1)
    expect(unassigned.activeFilter).toBe('all')
    expect(unassigned.doneVisible.map((t) => t.id)).toEqual(['t4'])
    expect(unassigned.statusVisible).toEqual([])
  })
})
