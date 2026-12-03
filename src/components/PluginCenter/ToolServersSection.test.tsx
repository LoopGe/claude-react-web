import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import { ToolServersSection } from './ToolServersSection'
import type { ToolServerDiagnostic } from './tool-server-diagnostics'

function plugin(toolServerIds: string[]): AppPluginClientInfo {
  return {
    id: 'acme.plugin',
    contributions: {
      toolServers: toolServerIds.map((id) => ({
        id,
        title: id,
        description: '',
        requiresCwd: false,
        defaultEnabled: true,
      })),
    },
  } as unknown as AppPluginClientInfo
}

function server(overrides: Partial<ToolServerDiagnostic> = {}): ToolServerDiagnostic {
  return {
    id: 'acme-tools',
    pluginId: 'acme.plugin',
    source: 'installed',
    title: 'Acme tools',
    defaultEnabled: true,
    requiresCwd: false,
    active: true,
    tools: [
      { name: 'lookup', description: 'Look something up', readOnly: true, destructive: false },
    ],
    ...overrides,
  }
}

describe('ToolServersSection', () => {
  it('shows only the servers owned by the open plugin', () => {
    render(
      <ToolServersSection
        plugin={plugin(['acme-tools'])}
        state={{
          status: 'ready',
          servers: [server(), server({ id: 'other-tools', pluginId: 'other.plugin', title: 'Other tools' })],
        }}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Tool servers' })).toBeTruthy()
    expect(screen.getByText('Acme tools')).toBeTruthy()
    expect(screen.getByText('mcp__acme-tools__lookup')).toBeTruthy()
    expect(screen.queryByText('Other tools')).toBeNull()
  })

  it('explains declared-but-not-registered servers', () => {
    render(
      <ToolServersSection
        plugin={plugin(['acme-tools'])}
        state={{ status: 'ready', servers: [] }}
      />,
    )

    expect(screen.getByText(/No live Tool Provider is registered for acme-tools/)).toBeTruthy()
  })

  it('renders the shared loading and error states', () => {
    const onRetry = vi.fn()
    const view = render(
      <ToolServersSection
        plugin={plugin([])}
        state={{ status: 'loading' }}
        onRetry={onRetry}
      />,
    )
    expect(screen.getByRole('status').textContent).toContain('Reading tool servers')

    view.rerender(
      <ToolServersSection
        plugin={plugin([])}
        state={{ status: 'error', message: 'offline' }}
        onRetry={onRetry}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain('Failed to read tool servers: offline')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
