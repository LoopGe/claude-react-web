import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ToolServersPane } from './ToolServersPane'
import type { ToolServerDiagnostic } from './tool-server-diagnostics'

function server(overrides: Partial<ToolServerDiagnostic> = {}): ToolServerDiagnostic {
  return {
    id: 'acme-tools',
    pluginId: 'acme.plugin',
    source: 'installed',
    title: 'Acme tools',
    description: 'Acme test tools',
    defaultEnabled: true,
    requiresCwd: false,
    active: true,
    tools: [
      { name: 'lookup', description: 'Look something up', readOnly: true, destructive: false },
      { name: 'write', description: 'Write something', readOnly: false, destructive: true },
    ],
    ...overrides,
  }
}

describe('ToolServersPane', () => {
  it('groups registered servers by plugin and renders their tool FQNs', () => {
    render(
      <ToolServersPane
        state={{
          status: 'ready',
          servers: [
            server(),
            server({ id: 'beta-tools', pluginId: 'beta.plugin', title: 'Beta tools', active: false }),
          ],
        }}
      />,
    )

    expect(screen.getByRole('heading', { name: 'acme.plugin' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'beta.plugin' })).toBeTruthy()
    expect(screen.getByText('mcp__acme-tools__lookup')).toBeTruthy()
    expect(screen.getByText('mcp__beta-tools__lookup')).toBeTruthy()
    expect(screen.getAllByText('read-only')).toHaveLength(2)
    expect(screen.getAllByText('destructive')).toHaveLength(2)
  })

  it('renders the shared empty state', () => {
    render(<ToolServersPane state={{ status: 'ready', servers: [] }} />)
    expect(screen.getByRole('heading', { name: 'Tool servers' })).toBeTruthy()
    expect(screen.getByText(/No Tool Provider is registered/)).toBeTruthy()
  })

  it('renders the shared error state and retries', () => {
    const onRetry = vi.fn()
    render(
      <ToolServersPane
        state={{ status: 'error', message: 'offline' }}
        onRetry={onRetry}
      />,
    )

    expect(screen.getByRole('alert').textContent).toContain('Failed to read tool servers: offline')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
