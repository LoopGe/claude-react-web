import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, fireEvent, within, cleanup, screen } from '@testing-library/react'
import { PermissionDialog } from './PermissionDialog'
import type { PermissionRequest } from '../types'

// Cleanup is registered globally in src/test-setup.ts. PermissionDialog keeps
// a document-level focus trap, so leaking instances across tests would
// accumulate listeners and destabilise later assertions.
afterEach(() => {
  cleanup()
})

function toolRequest(): Extract<PermissionRequest, { kind: 'permission' }> {
  return {
    kind: 'permission',
    id: 'p2',
    toolName: 'Bash',
    input: { command: 'ls' },
    toolUseID: 'tu2',
    createdAt: 0,
  }
}

describe('PermissionDialog', () => {
  it('offers Allow once and Deny for an ordinary tool permission', () => {
    const onDecide = vi.fn()
    const { container, unmount } = render(<PermissionDialog request={toolRequest()} onDecide={onDecide} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Allow once' }))
    expect(onDecide).toHaveBeenCalledWith({ behavior: 'allow', persistForSession: false })

    // The dialog locks after one decision; a deny is a fresh mount, which
    // is what actually happens when the next queued request re-renders.
    unmount()
    onDecide.mockClear()
    const deny = render(<PermissionDialog request={toolRequest()} onDecide={onDecide} />)
    fireEvent.click(within(deny.container).getByRole('button', { name: 'Deny' }))
    expect(onDecide).toHaveBeenCalledWith({ behavior: 'deny' })
  })

  it('no longer renders any plan approval affordance', () => {
    const { container } = render(<PermissionDialog request={toolRequest()} onDecide={vi.fn()} />)
    expect(within(container).queryByRole('button', { name: /Approve plan/ })).toBeNull()
    expect(within(container).queryByRole('button', { name: /Request changes/ })).toBeNull()
    expect(within(container).queryByRole('button', { name: /Stop & take over/ })).toBeNull()
    expect(container.textContent).not.toContain('Plan mode')
  })

  it('Esc denies without interrupting the turn', () => {
    const onDecide = vi.fn()
    const { container } = render(<PermissionDialog request={toolRequest()} onDecide={onDecide} />)
    const dialog = container.querySelector('.perm-card') as HTMLElement
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onDecide).toHaveBeenCalledWith({ behavior: 'deny' })
  })

  it('hides the session-wide allow when suppressAlwaysAllowRule is set', () => {
    const { container } = render(
      <PermissionDialog
        request={{ ...toolRequest(), suggestions: [{ type: 'addRules', rules: [] }], suppressAlwaysAllowRule: true }}
        onDecide={vi.fn()}
      />,
    )
    expect(within(container).queryByRole('button', { name: 'Allow for session' })).toBeNull()
    expect(container.textContent).toContain("isn't offered")
  })

  it('still offers the session-wide allow when suggestions are present and not suppressed', () => {
    const { container } = render(
      <PermissionDialog
        request={{ ...toolRequest(), suggestions: [{ type: 'addRules', rules: [] }] }}
        onDecide={vi.fn()}
      />,
    )
    fireEvent.click(within(container).getByRole('button', { name: 'Allow for session' }))
    expect(within(container).getByRole('button', { name: 'Allow for session' })).toBeTruthy()
  })

  it('opens on the decline option when defaultToNo is set', () => {
    const { container } = render(
      <PermissionDialog request={{ ...toolRequest(), defaultToNo: true }} onDecide={vi.fn()} />,
    )
    const deny = within(container).getByRole('button', { name: 'Deny' })
    expect(document.activeElement).toBe(deny)
  })

  it('shows the MCP server provenance when the request carries one', () => {
    const { container } = render(
      <PermissionDialog
        request={{ ...toolRequest(), mcpServer: { name: 'linear', source: 'project' } }}
        onDecide={vi.fn()}
      />,
    )
    expect(container.textContent).toContain('via linear')
    expect(container.textContent).toContain('(project)')
  })

  it('shows the raw tool input for inspection', () => {
    const { container } = render(<PermissionDialog request={toolRequest()} onDecide={vi.fn()} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Show raw input' }))
    expect(container.textContent).toContain('"command": "ls"')
    expect(screen.getAllByText(/Bash/).length).toBeGreaterThan(0)
  })

  it('attaches the project overlay scrollbar to the modal-section scroll region', () => {
    const { container } = render(<PermissionDialog request={toolRequest()} onDecide={vi.fn()} />)
    const section = container.querySelector('.modal-section') as HTMLElement | null
    expect(section).toBeTruthy()
    expect(section!.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(container.querySelector('.perm-card .os-track')).toBeTruthy()
  })
})
