import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { GitPage } from './GitPage'

vi.mock('../components/WorktreeChanges', () => ({
  WorktreeChanges: ({ displayName, docked }: { displayName: string; docked?: boolean }) => (
    <div data-testid="worktree" data-docked={String(!!docked)}>{displayName}</div>
  ),
}))

describe('GitPage', () => {
  it('shows only the repository workbench when no worktree is active', () => {
    render(<GitPage sessionId="s1" worktree={null}><div data-testid="repo" /></GitPage>)
    expect(screen.getByTestId('repo')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Worktree' })).toBeNull()
  })

  it('switches to the docked worktree view and back', () => {
    render(
      <GitPage
        sessionId="s1"
        worktree={{ cwd: '/wt', branchName: 'crw/x', baseRef: 'main', displayName: 'wt-x' }}
      >
        <div data-testid="repo" />
      </GitPage>,
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Worktree' }))
    expect(screen.getByTestId('worktree').dataset.docked).toBe('true')
    expect(screen.queryByTestId('repo')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Repository' }))
    expect(screen.getByTestId('repo')).toBeTruthy()
  })
})
