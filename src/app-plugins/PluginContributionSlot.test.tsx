import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const { executeMock, contributionsMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  contributionsMock: vi.fn(),
}))

vi.mock('./usePluginRegistry', () => ({
  useAllContributions: contributionsMock,
}))
vi.mock('./usePluginCommands', () => ({
  usePluginCommands: () => ({ execute: executeMock }),
}))

import { PluginContributionSlot } from './PluginContributionSlot'
import type { ResolvedPluginContributions } from '../../shared/app-plugins/contributions.js'
import type { SessionInfo } from '../types'

function contributions(actionLocation: 'chat.header' | 'chat.composer' | 'sidebar.footer'): ResolvedPluginContributions {
  return {
    commands: [],
    contextMenus: [],
    actions: [
      { id: 'demo.run', location: actionLocation, commandId: 'run', title: 'Run check' },
      { id: 'demo.other', location: 'chat.header', commandId: 'other', title: 'Header only' },
    ],
    configuration: { properties: [] },
    statusIndicators: [],
    widgets: [],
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
}

const session = {
  id: 's1',
  provider: 'claude',
  cwd: '/repo',
  model: 'sonnet',
} as SessionInfo

describe('PluginContributionSlot', () => {
  beforeEach(() => {
    executeMock.mockReset()
    contributionsMock.mockReset()
  })

  it('renders nothing when no plugin contributes to this location', () => {
    contributionsMock.mockReturnValue([])
    const { container } = render(<PluginContributionSlot location="sidebar.footer" />)
    expect(container.firstChild).toBeNull()
  })

  it('renders only actions for the requested location', () => {
    contributionsMock.mockReturnValue([{ ...contributions('sidebar.footer'), pluginId: 'demo' }])
    render(<PluginContributionSlot location="sidebar.footer" />)
    expect(screen.getByText('Run check')).toBeTruthy()
    expect(screen.queryByText('Header only')).toBeNull()
  })

  it('wraps actions only when the host asks for a block container', () => {
    contributionsMock.mockReturnValue([{ ...contributions('sidebar.footer'), pluginId: 'demo' }])
    const { container } = render(
      <PluginContributionSlot location="sidebar.footer" className="sidebar-footer-actions" />,
    )
    expect(container.querySelector('.sidebar-footer-actions')).not.toBeNull()
  })

  it('fires the command with global context for a footer action', async () => {
    contributionsMock.mockReturnValue([{ ...contributions('sidebar.footer'), pluginId: 'demo' }])
    executeMock.mockResolvedValue(null)
    render(<PluginContributionSlot location="sidebar.footer" />)
    fireEvent.click(screen.getByText('Run check'))
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1))
    expect(executeMock.mock.calls[0][0]).toMatchObject({
      pluginId: 'demo',
      commandId: 'run',
      context: { source: 'global', commandId: 'run' },
    })
  })

  it('uses session context when the host passes a session', async () => {
    contributionsMock.mockReturnValue([{ ...contributions('chat.composer'), pluginId: 'demo' }])
    executeMock.mockResolvedValue(null)
    render(<PluginContributionSlot location="chat.composer" session={session} />)
    fireEvent.click(screen.getByText('Run check'))
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1))
    expect(executeMock.mock.calls[0][0].context).toMatchObject({
      source: 'session',
      sessionId: 's1',
      session: { provider: 'claude', cwd: '/repo', model: 'sonnet' },
    })
  })

  it('disables the slot while a command is in flight', async () => {
    contributionsMock.mockReturnValue([{ ...contributions('sidebar.footer'), pluginId: 'demo' }])
    let resolve: (v: null) => void = () => {}
    executeMock.mockReturnValue(new Promise<null>((r) => { resolve = r }))
    render(<PluginContributionSlot location="sidebar.footer" />)
    fireEvent.click(screen.getByText('Run check'))
    expect((screen.getByText('Run check') as HTMLButtonElement).disabled).toBe(true)
    resolve(null)
    await waitFor(() => expect((screen.getByText('Run check') as HTMLButtonElement).disabled).toBe(false))
  })
})
