import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'

const mockRegistry = vi.hoisted(() => ({
  plugins: [] as AppPluginClientInfo[],
  refresh: vi.fn(),
}))

vi.mock('../../app-plugins/usePluginRegistry', () => ({
  usePluginRegistry: () => mockRegistry,
}))
vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
  apiRequest: vi.fn(),
}))
vi.mock('../AppPluginMarketplaceSection', () => ({
  AppPluginMarketplaceSection: () => <div>marketplace-catalogs</div>,
}))

import { api, apiRequest } from '../../hooks/useApi'
import { PluginCenterPage } from './PluginCenterPage'

function makePlugin(overrides: Partial<AppPluginClientInfo> = {}): AppPluginClientInfo {
  return {
    id: 'example.plugin',
    name: 'Example Plugin',
    version: '1.0.0',
    enabled: true,
    runtimeState: 'inactive',
    declaredPermissions: [],
    grantedPermissions: [],
    permissionRequired: false,
    compatible: true,
    sourceMode: 'store',
    secretsBackend: 'none',
    contributions: {
      commands: [],
      contextMenus: [],
      actions: [],
      configuration: { properties: [] },
      statusIndicators: [],
      widgets: [],
      mentionSources: [],
      panels: [],
      headerChips: [],
      transcriptImporters: [],
      settingsPages: [],
      toolServers: [],
      diagnostics: [],
    },
    ...overrides,
  }
}

describe('PluginCenterPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRegistry.plugins = []
    mockRegistry.refresh.mockResolvedValue(undefined)
    ;(api.get as ReturnType<typeof vi.fn>).mockResolvedValue({})
  })

  it('opens on Installed and switches to Discover', () => {
    render(<PluginCenterPage open onClose={() => {}} />)

    expect(screen.getByRole('heading', { name: 'Plugins' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Installed' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Installed', { selector: 'h4' })).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Discover' }))
    expect(screen.getByRole('tab', { name: 'Discover' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('marketplace-catalogs')).toBeTruthy()
  })

  it('opens a plugin detail and returns to the list', () => {
    mockRegistry.plugins = [makePlugin()]
    render(<PluginCenterPage open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    expect(screen.getByRole('heading', { name: 'Example Plugin' })).toBeTruthy()
    expect(screen.getByText('Components', { selector: 'h4' })).toBeTruthy()
    expect(screen.getByText('Permissions', { selector: 'h4' })).toBeTruthy()
    expect(screen.getByText('Source', { selector: 'h4' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Disable Example Plugin' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    expect(screen.getByRole('button', { name: 'Open Example Plugin' })).toBeTruthy()
    expect(screen.getByText('Installed', { selector: 'h4' })).toBeTruthy()
  })

  it('restores the list scroll position after returning from detail', async () => {
    mockRegistry.plugins = [makePlugin()]
    render(<PluginCenterPage open onClose={() => {}} />)

    const body = document.querySelector('.global-settings-body') as HTMLDivElement
    body.scrollTop = 420
    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    await waitFor(() => expect(body.scrollTop).toBe(0))

    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    await waitFor(() => expect(body.scrollTop).toBe(420))
  })

  it('saves plugin settings from the detail page', async () => {
    const base = makePlugin()
    mockRegistry.plugins = [
      makePlugin({
        contributions: {
          ...base.contributions,
          configuration: {
            properties: [{ key: 'model', title: 'Model', type: 'string' }],
          },
        },
      }),
    ]
    render(<PluginCenterPage open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    await screen.findByText('Settings', { selector: 'h4' })
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-sonnet' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/app-plugins/example.plugin/configuration', {
        values: { model: 'claude-sonnet' },
      }),
    )
  })

  it('saves permissions from the detail page', async () => {
    mockRegistry.plugins = [
      makePlugin({
        declaredPermissions: [{ permission: 'sessions.read', params: {} }],
      }),
    ]
    render(<PluginCenterPage open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'sessions.read' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }))

    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/app-plugins/example.plugin/permissions', {
        granted: ['sessions.read'],
      }),
    )
  })

  it('removes a plugin from its detail page and returns to the list', async () => {
    mockRegistry.plugins = [makePlugin()]
    render(<PluginCenterPage open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Example Plugin' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove plugin' }))

    await waitFor(() => expect(apiRequest).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open Example Plugin' })).toBeTruthy())
  })

  it('scopes live tool servers to plugin detail and shows all in the global tab', async () => {
    const base = makePlugin()
    mockRegistry.plugins = [
      makePlugin({
        contributions: {
          ...base.contributions,
          toolServers: [{
            id: 'acme-tools',
            title: 'Acme tools',
            description: '',
            requiresCwd: false,
            defaultEnabled: true,
          }],
        },
      }),
    ]
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/tool-servers') {
        return {
          servers: [
            {
              id: 'acme-tools',
              pluginId: 'example.plugin',
              source: 'installed',
              title: 'Acme tools',
              defaultEnabled: true,
              requiresCwd: false,
              active: true,
              tools: [{ name: 'lookup', description: '', readOnly: true, destructive: false }],
            },
            {
              id: 'other-tools',
              pluginId: 'other.plugin',
              source: 'installed',
              title: 'Other tools',
              defaultEnabled: true,
              requiresCwd: false,
              active: true,
              tools: [{ name: 'ping', description: '', readOnly: false, destructive: false }],
            },
          ],
        }
      }
      if (url === '/config') return { models: [] }
      return {}
    })
    render(<PluginCenterPage open onClose={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    await screen.findByText('mcp__acme-tools__lookup')
    expect(screen.queryByText('Other tools')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Tool servers' }))
    await screen.findByText('mcp__other-tools__ping')
    expect(screen.getByText('mcp__acme-tools__lookup')).toBeTruthy()
  })

  it('reloads tool servers after a plugin is enabled or disabled', async () => {
    mockRegistry.plugins = [makePlugin()]
    ;(api.post as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    render(<PluginCenterPage open onClose={() => {}} />)

    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/tool-servers'))
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Example Plugin' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/app-plugins/example.plugin/disable'))
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    expect(api.get).toHaveBeenLastCalledWith('/tool-servers')
  })

  it('closes from the header button', () => {
    const onClose = vi.fn()
    render(<PluginCenterPage open onClose={onClose} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    expect(onClose).toHaveBeenCalled()
  })

  it('opens the inspect-first Add plugin dialog', () => {
    render(<PluginCenterPage open onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add plugin' }))
    expect(screen.getByRole('heading', { name: 'Add plugin' })).toBeTruthy()
    expect(screen.getByLabelText('Plugin source path')).toBeTruthy()
  })
})
