import { describe, it, expect, vi } from 'vitest'
import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { GitPage, type DockedWorktreeView, type GitSegment } from './GitPage'

vi.mock('../components/WorktreeChanges', () => ({
  WorktreeChanges: ({ displayName, docked }: { displayName: string; docked?: boolean }) => (
    <div data-testid="worktree" data-docked={String(!!docked)}>{displayName}</div>
  ),
}))

const WORKTREE: DockedWorktreeView = {
  cwd: '/wt',
  branchName: 'crw/x',
  baseRef: 'main',
  displayName: 'wt-x',
}

/** The segment is controlled by ChatPanel in the app; this harness owns it
 *  the same way so tab clicks are observable. */
function Harness({ worktree, initial = 'repo' }: { worktree: DockedWorktreeView | null; initial?: GitSegment }) {
  const [segment, setSegment] = useState<GitSegment>(initial)
  return (
    <GitPage sessionId="s1" worktree={worktree} segment={segment} onSegmentChange={setSegment}>
      <div data-testid="repo" />
    </GitPage>
  )
}

describe('GitPage', () => {
  it('shows only the repository workbench when no worktree is active', () => {
    render(
      <GitPage sessionId="s1" worktree={null} segment="repo" onSegmentChange={() => {}}>
        <div data-testid="repo" />
      </GitPage>,
    )
    expect(screen.getByTestId('repo')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'Worktree' })).toBeNull()
  })

  it('switches to the docked worktree view and back', async () => {
    render(<Harness worktree={WORKTREE} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Worktree' }))
    // WorktreeChanges is lazy (on-demand chunk): wait for it to land.
    const view = await screen.findByTestId('worktree', undefined, { timeout: 5000 })
    expect(view.dataset.docked).toBe('true')
    expect(screen.queryByTestId('repo')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Repository' }))
    expect(screen.getByTestId('repo')).toBeTruthy()
  })

  it('renders the segment the owner requests (composer reveal)', async () => {
    render(<Harness worktree={WORKTREE} initial="worktree" />)
    expect(await screen.findByTestId('worktree', undefined, { timeout: 5000 })).toBeTruthy()
    expect(screen.queryByTestId('repo')).toBeNull()
  })
})