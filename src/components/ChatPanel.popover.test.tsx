import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import { ChatPanelWorktreeChip } from './ChatPanelWorktreeChip'
import type { GitLinkedWorktree } from '../../shared/git-types'

vi.stubGlobal('matchMedia', () => ({
  matches: false,
  media: '',
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
}))

const worktree: GitLinkedWorktree = {
  path: '/repo/.claude/worktrees/x',
  branch: 'worktree-x',
  locked: false,
  lockMessage: null,
}

function hover(trigger: HTMLElement): void {
  vi.useFakeTimers()
  try {
    fireEvent.pointerEnter(trigger)
    act(() => {
      vi.advanceTimersByTime(200)
    })
  } finally {
    vi.useRealTimers()
  }
}

describe('ChatPanelWorktreeChip', () => {
  it('shows the worktree path and branch on hover', () => {
    const onOpen = vi.fn()
    const { container } = render(
      <ChatPanelWorktreeChip name="x" match={worktree} onOpen={onOpen} />,
    )
    const chip = container.querySelector('.chat-panel-worktree-badge') as HTMLElement
    expect(chip.textContent).toBe('x')
    expect(chip.getAttribute('title')).toBeNull()

    hover(chip)
    const pop = document.querySelector('.hover-pop')!
    expect(pop.textContent).toContain('Agent isolated in worktree')
    expect(pop.textContent).toContain('Worktree: /repo/.claude/worktrees/x')
    expect(pop.textContent).toContain('Branch: worktree-x')

    fireEvent.click(chip)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('explains an unconfirmed worktree', () => {
    const { container } = render(
      <ChatPanelWorktreeChip name="x" match={null} onOpen={vi.fn()} />,
    )
    const chip = container.querySelector('.chat-panel-worktree-badge') as HTMLElement
    expect(chip.classList.contains('unconfirmed')).toBe(true)
    hover(chip)
    expect(document.querySelector('.hover-pop')?.textContent).toContain('Git worktree not yet confirmed')
  })
})