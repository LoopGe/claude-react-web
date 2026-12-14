import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { TurnChangedFile, TurnChangesSummary } from '../../shared/turn-changes'

const hooks = vi.hoisted(() => ({
  summary: null as TurnChangesSummary | null,
}))

vi.mock('../hooks/useTurnChanges', () => ({
  useTurnChanges: () => ({ summary: hooks.summary, loading: false }),
}))
vi.mock('../hooks/useGitStatus', () => ({
  useGitStatus: () => ({ data: null, loading: false, error: null, refresh: () => {} }),
}))
vi.mock('../hooks/useTaskList', () => ({ useTaskList: () => null }))

import { OverviewPage } from './OverviewPage'
import { ResourcePaneProvider } from '../resources/ResourcePaneProvider'

const sessionA = {
  id: 's1',
  title: 'Alpha',
  cwd: '/repo',
  model: 'claude-test',
  permissionMode: 'default',
} as SessionInfo
const sessionB = { ...sessionA, id: 's2', title: 'Beta' } as SessionInfo

function summaryOf(resultUuid: string, count: number): TurnChangesSummary {
  const files: TurnChangedFile[] = Array.from({ length: count }, (_, index) => ({
    path: `src/f${index}.ts`,
    display: `src/f${index}.ts`,
    status: 'modified',
    additions: 1,
    deletions: 1,
  }))
  return {
    resultUuid,
    assistantUuid: 'a1',
    files,
    total: files.length,
    added: count,
    deleted: count,
  }
}

function page(session: SessionInfo) {
  return (
    <ResourcePaneProvider>
      <OverviewPage session={session} />
    </ResourcePaneProvider>
  )
}

beforeEach(() => {
  hooks.summary = null
})

describe('OverviewPage — last turn changed files', () => {
  it('folds past four rows and toggles the tail', () => {
    hooks.summary = summaryOf('r1', 6)
    const { container } = render(page(sessionA))

    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    // The logical list stays one list across the fold boundary.
    expect(screen.getAllByRole('list')).toHaveLength(1)

    const toggle = screen.getByRole('button', { name: 'Show all 6 files' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const controls = toggle.getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    expect(container.querySelector(`[id="${controls}"]`)).not.toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getAllByRole('listitem')).toHaveLength(6)

    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }))
    expect(screen.getByRole('button', { name: 'Show all 6 files' }).getAttribute('aria-expanded')).toBe('false')
    // The settled close drops the tail again.
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
  })

  it('folds an expanded list back when a new turn lands', () => {
    hooks.summary = summaryOf('r1', 6)
    const view = render(page(sessionA))
    fireEvent.click(screen.getByRole('button', { name: 'Show all 6 files' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(6)

    hooks.summary = summaryOf('r2', 6)
    view.rerender(page(sessionA))

    expect(screen.getByRole('button', { name: 'Show all 6 files' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    // Still expandable, and it opens the new turn's rows.
    fireEvent.click(screen.getByRole('button', { name: 'Show all 6 files' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(6)
  })

  it('does not return to a previously expanded turn with an empty tail', () => {
    // A session switch can run the close fold to completion while another
    // result is shown. Coming back to the expanded result must start folded —
    // otherwise the toggle says "Show fewer" while the tail is unmounted.
    hooks.summary = summaryOf('r1', 6)
    const view = render(page(sessionA))
    fireEvent.click(screen.getByRole('button', { name: 'Show all 6 files' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(6)

    hooks.summary = summaryOf('r2', 6)
    view.rerender(page(sessionB))
    expect(screen.getByRole('button', { name: 'Show all 6 files' })).toBeTruthy()

    hooks.summary = summaryOf('r1', 6)
    view.rerender(page(sessionA))
    expect(screen.getByRole('button', { name: 'Show all 6 files' }).getAttribute('aria-expanded')).toBe('false')
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    // One click is enough to show the tail again.
    fireEvent.click(screen.getByRole('button', { name: 'Show all 6 files' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(6)
  })
})