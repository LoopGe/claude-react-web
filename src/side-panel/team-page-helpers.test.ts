import { describe, expect, it } from 'vitest'
import { DEFAULT_LOCALE } from '../../shared/i18n/locales'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'
import {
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
