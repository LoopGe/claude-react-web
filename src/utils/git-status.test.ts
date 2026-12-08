import { describe, expect, it } from 'vitest'
import { statusT } from '../test-utils/i18n'
import { GIT_STATUS_LABELS, gitStatusTitle } from './git-status'

describe('GIT_STATUS_LABELS', () => {
  it('maps the common git status letters to status keys', () => {
    expect(GIT_STATUS_LABELS.M).toBe('git.status.modified')
    expect(GIT_STATUS_LABELS.A).toBe('git.status.added')
    expect(GIT_STATUS_LABELS.D).toBe('git.status.deleted')
    expect(GIT_STATUS_LABELS.R).toBe('git.status.renamed')
    expect(GIT_STATUS_LABELS.C).toBe('git.status.copied')
    expect(GIT_STATUS_LABELS.U).toBe('git.status.unmerged')
    expect(GIT_STATUS_LABELS.T).toBe('git.status.typeChanged')
    expect(GIT_STATUS_LABELS['?']).toBe('git.status.untracked')
  })
})

describe('gitStatusTitle', () => {
  it('formats a known status as "letter — label"', () => {
    expect(gitStatusTitle('M', statusT)).toBe('M — modified')
    expect(gitStatusTitle('?', statusT)).toBe('? — untracked')
  })

  it('falls back to the raw status when unknown', () => {
    expect(gitStatusTitle('X', statusT)).toBe('X')
  })
})
