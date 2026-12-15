import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, fireEvent, within, cleanup, screen } from '@testing-library/react'
import { PermissionDialog } from './PermissionDialog'
import { LocaleContext } from '../i18n/useT'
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

  it('renders the sandbox escalation notice with the model justification', () => {
    const { container } = render(
      <PermissionDialog
        request={{
          ...toolRequest(),
          sandboxEscalation: {
            requestedMode: 'danger-full-access',
            justification: 'write the generated config outside the workspace',
          },
        }}
        onDecide={vi.fn()}
      />,
    )
    const notice = within(container).getByRole('note')
    expect(notice.classList.contains('perm-escalation')).toBe(true)
    expect(notice.textContent).toContain('One-time sandbox escalation')
    expect(notice.textContent).toContain('Reason')
    expect(notice.textContent).toContain('write the generated config outside the workspace')
    expect(notice.textContent).toContain(
      'Approving runs this call without the workspace sandbox. It applies only to this call.',
    )
    // The notice sits after the summary badge and before the input preview.
    const summary = container.querySelector('.perm-summary')!
    const preview = container.querySelector('.perm-preview')!
    expect(summary.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(notice.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('does not render a sandbox escalation notice for ordinary requests', () => {
    const { container } = render(<PermissionDialog request={toolRequest()} onDecide={vi.fn()} />)
    expect(within(container).queryByRole('note')).toBeNull()
    expect(container.querySelector('.perm-escalation')).toBeNull()
  })

  it('hides the session-wide allow for an escalation request with suggestions', () => {
    const { container } = render(
      <PermissionDialog
        request={{
          ...toolRequest(),
          suggestions: [{ type: 'addRules', rules: [] }],
          suppressAlwaysAllowRule: true,
          sandboxEscalation: {
            requestedMode: 'danger-full-access',
            justification: 'touch a file outside the workspace',
          },
        }}
        onDecide={vi.fn()}
      />,
    )
    expect(within(container).getByRole('note').textContent).toContain('One-time sandbox escalation')
    expect(within(container).queryByRole('button', { name: 'Allow for session' })).toBeNull()
    expect(within(container).getByRole('button', { name: 'Allow once' })).toBeTruthy()
    expect(container.textContent).toContain("isn't offered")
  })

  it('renders the escalation notice in the active locale', () => {
    const { container } = render(
      <LocaleContext.Provider value="zh">
        <PermissionDialog
          request={{
            ...toolRequest(),
            sandboxEscalation: {
              requestedMode: 'danger-full-access',
              justification: '写工作区外的配置文件',
            },
          }}
          onDecide={vi.fn()}
        />
      </LocaleContext.Provider>,
    )
    const notice = within(container).getByRole('note')
    expect(notice.textContent).toContain('一次性沙箱升权')
    expect(notice.textContent).toContain('理由')
    expect(notice.textContent).toContain('写工作区外的配置文件')
    expect(notice.textContent).toContain('批准后本次调用将在工作区沙箱外执行，仅对本次调用生效。')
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

  it('asks with the Bash description the model authored', () => {
    const { container } = render(
      <PermissionDialog
        request={{
          ...toolRequest(),
          input: { command: 'npm install', description: 'install package dependencies' },
        }}
        onDecide={vi.fn()}
      />,
    )
    expect(container.textContent).toContain('Allow the assistant to install package dependencies?')
    // Consumed by the headline — not repeated as an input-preview row.
    expect(container.querySelector('.perm-preview')?.textContent ?? '').not.toContain('Why')
  })

  it('ignores a description-shaped input on tools where it is not an intent line', () => {
    const { container } = render(
      <PermissionDialog
        request={{ ...toolRequest(), toolName: 'Agent', input: { description: 'audit the parser' } }}
        onDecide={vi.fn()}
      />,
    )
    expect(container.textContent).toContain('The assistant wants to use Agent')
    expect(container.textContent).not.toContain('Allow the assistant to audit the parser?')
    // Still visible as the input-preview "Why" row.
    expect(container.textContent).toContain('audit the parser')
  })

  it('renders the ask in the active locale', () => {
    const { container } = render(
      <LocaleContext.Provider value="zh">
        <PermissionDialog
          request={{
            ...toolRequest(),
            input: { command: 'ls', description: '列出当前目录中的文件' },
          }}
          onDecide={vi.fn()}
        />
      </LocaleContext.Provider>,
    )
    expect(container.textContent).toContain('是否允许列出当前目录中的文件？')
    expect(within(container).getByRole('button', { name: '允许一次' })).toBeTruthy()
  })

  it('attaches the project overlay scrollbar to the modal-section scroll region', () => {
    const { container } = render(<PermissionDialog request={toolRequest()} onDecide={vi.fn()} />)
    const section = container.querySelector('.modal-section') as HTMLElement | null
    expect(section).toBeTruthy()
    expect(section!.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(container.querySelector('.perm-card .os-track')).toBeTruthy()
  })
})
