import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { SidePanelToggle } from './SidePanelToggle'
import { SidePanelToggleContext } from './dock-context'

vi.mock('./RunningBadge', () => ({ RunningBadge: () => <span data-testid="badge" /> }))

describe('SidePanelToggle', () => {
  it('renders nothing without a dock', () => {
    const { container } = render(<SidePanelToggle sessionId="s1" />)
    expect(container.firstChild).toBeNull()
  })

  it('reflects the open state and toggles on click', () => {
    const toggle = vi.fn()
    const { rerender } = render(
      <SidePanelToggleContext.Provider value={{ open: false, toggle }}>
        <SidePanelToggle sessionId="s1" />
      </SidePanelToggleContext.Provider>,
    )
    const button = screen.getByRole('button', { name: 'Show side panel' })
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByTestId('badge')).toBeTruthy()
    fireEvent.click(button)
    expect(toggle).toHaveBeenCalledOnce()

    rerender(
      <SidePanelToggleContext.Provider value={{ open: true, toggle }}>
        <SidePanelToggle sessionId="s1" />
      </SidePanelToggleContext.Provider>,
    )
    expect(screen.getByRole('button', { name: 'Hide side panel' }).getAttribute('aria-pressed')).toBe('true')
  })
})
