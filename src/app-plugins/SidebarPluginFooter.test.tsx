import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const { contributionsMock, widgetStateMock } = vi.hoisted(() => ({
  contributionsMock: vi.fn(),
  widgetStateMock: vi.fn(),
}))

vi.mock('./usePluginRegistry', () => ({
  useAllContributions: contributionsMock,
}))
vi.mock('./usePluginWidgetStream', () => ({
  usePluginWidgetStream: widgetStateMock,
}))
vi.mock('./usePluginCommands', () => ({
  usePluginCommands: () => ({ execute: vi.fn() }),
}))

import { SidebarPluginFooter } from './SidebarPluginFooter'
import type { ResolvedPluginContributions } from '../../shared/app-plugins/contributions.js'

const contribution: ResolvedPluginContributions = {
  commands: [],
  contextMenus: [],
  actions: [{ id: 'demo.ping', location: 'sidebar.footer', commandId: 'ping', title: 'Ping plugin' }],
  configuration: { properties: [] },
  statusIndicators: [],
  widgets: [{ id: 'sys.stats', location: 'global.bottomLeft', kind: 'stat-grid', title: 'Stats' }],
  mentionSources: [],
  panels: [],
  headerChips: [],
  sessionBadges: [],
  transcriptImporters: [],
  memorySources: [],
  settingsPages: [],
  contributionSources: [],
  memoryStores: [],
  sessionSettings: [],
  toolServers: [],
  diagnostics: [],
}

describe('SidebarPluginFooter', () => {
  beforeEach(() => {
    contributionsMock.mockReset()
    widgetStateMock.mockReset()
  })

  it('puts plugin actions above the system widget stack', () => {
    contributionsMock.mockReturnValue([{ ...contribution, pluginId: 'demo' }])
    widgetStateMock.mockReturnValue({
      payload: { values: [{ id: 'cpu', label: 'CPU', value: '12', unit: '%' }] },
      updatedAt: 1,
    })
    const { container } = render(<SidebarPluginFooter />)
    const action = screen.getByText('Ping plugin')
    const widget = screen.getByText('CPU')
    expect(container.querySelector('.sidebar-footer')).not.toBeNull()
    // DOCUMENT_POSITION_FOLLOWING (4) — the widget is after the action row.
    expect(action.compareDocumentPosition(widget) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders nothing but the empty shell when no plugin contributes', () => {
    contributionsMock.mockReturnValue([])
    const { container } = render(<SidebarPluginFooter />)
    expect(container.querySelector('.sidebar-footer')?.childElementCount).toBe(0)
  })
})
