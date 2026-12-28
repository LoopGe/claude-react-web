import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'

const mockRegistry = vi.hoisted(() => ({
  plugins: [] as AppPluginClientInfo[],
  refresh: vi.fn(),
  get: (id: string) => mockRegistry.plugins.find((p) => p.id === id),
}))
vi.mock('../../app-plugins/usePluginRegistry', () => ({
  usePluginRegistry: () => mockRegistry,
}))
vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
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
    host: 'web',
    pendingUpdate: false,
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
      sessionBadges: [],
      transcriptImporters: [],
      memorySources: [],
      settingsPages: [],
      contributionSources: [],
      memoryStores: [],
      sessionSettings: [],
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

  it('renders the Create plugin header action only when a handler is supplied', () => {
    const onCreatePlugin = vi.fn()
    const { rerender } = render(<PluginCenterPage onCreatePlugin={onCreatePlugin} />)

    fireEvent.click(screen.getByRole('button', { name: 'Create plugin' }))
    expect(onCreatePlugin).toHaveBeenCalledTimes(1)

    rerender(<PluginCenterPage />)
    expect(screen.queryByRole('button', { name: 'Create plugin' })).toBeNull()
  })

  it('opens on Installed and switches to Discover', () => {
    render(<PluginCenterPage />)

    expect(screen.getByRole('heading', { name: 'Extensions' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Installed' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Installed', { selector: 'h4' })).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Discover' }))
    expect(screen.getByRole('tab', { name: 'Discover' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('marketplace-catalogs')).toBeTruthy()
  })

  it('moves between tabs with arrow keys and focuses the new tab', () => {
    render(<PluginCenterPage />)

    const installed = screen.getByRole('tab', { name: 'Installed' })
    const connectors = screen.getByRole('tab', { name: 'Connectors' })
    const discover = screen.getByRole('tab', { name: 'Discover' })
    fireEvent.keyDown(installed, { key: 'ArrowRight' })
    expect(connectors.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(connectors)

    fireEvent.keyDown(connectors, { key: 'ArrowRight' })
    expect(discover.getAttribute('aria-selected')).toBe('true')
    expect(discover.getAttribute('tabindex')).toBe('0')
    expect(installed.getAttribute('tabindex')).toBe('-1')
    expect(document.activeElement).toBe(discover)

    fireEvent.keyDown(discover, { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: 'MCP servers' }).getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(screen.getByRole('tab', { name: 'MCP servers' }), { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: 'Skills' }).getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Skills' }), { key: 'ArrowRight' })
    expect(screen.getByRole('tab', { name: 'Agents' }).getAttribute('aria-selected')).toBe('true')
  })

  it('applies a pane deep-link request (e.g. openAgents from the picker)', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/presets') return { presets: [] }
      if (url === '/tool-servers') return { servers: [] }
      if (url === '/config') return {}
      return {}
    })
    render(<PluginCenterPage paneRequest={{ pane: 'agents', nonce: 1 }} />)

    const agents = screen.getByRole('tab', { name: 'Agents' })
    expect(agents.getAttribute('aria-selected')).toBe('true')
    expect(await screen.findByRole('heading', { name: 'Agent presets' })).toBeTruthy()
  })

  it('manages configured MCP servers from the MCP servers tab', async () => {
    let servers = [{
      name: 'github',
      type: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'server-github'],
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }]
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/mcp-config') return { servers }
      if (url === '/tool-servers') return { servers: [] }
      if (url === '/config') return {}
      return {}
    })
    ;(api.post as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, body: { enabled: boolean }) => {
      if (url === '/mcp-config/github/toggle') {
        servers = [{ ...servers[0], enabled: body.enabled }]
      }
      return {}
    })
    render(<PluginCenterPage />)

    fireEvent.click(screen.getByRole('tab', { name: 'MCP servers' }))
    expect(await screen.findByText('github')).toBeTruthy()
    expect(screen.getByText('1 server configured')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'ON' }))
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/mcp-config/github/toggle', { enabled: false }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Del' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() =>
      expect(api.delete).toHaveBeenCalledWith('/mcp-config/github'),
    )
  })

  it('closes Add plugin after install, returns to Installed and highlights the new card', async () => {
    ;(api.post as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/app-plugins/inspect') {
        return {
          inspection: {
            ok: true,
            errors: [],
            warnings: [],
            permissions: [],
            manifest: {
              id: 'new.plugin',
              name: 'New Plugin',
              version: '1.0.0',
              description: 'Just installed',
            },
          },
        }
      }
      if (url === '/app-plugins/install') {
        return { result: { id: 'new.plugin', version: '1.0.0' } }
      }
      return {}
    })
    mockRegistry.refresh.mockImplementation(async () => {
      mockRegistry.plugins = [makePlugin({ id: 'new.plugin', name: 'New Plugin' })]
    })
    render(<PluginCenterPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Add plugin' }))
    fireEvent.change(screen.getByLabelText('Plugin source path'), { target: { value: 'D:\\plugins\\new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    const install = await screen.findByRole('button', { name: 'Install plugin' })
    await waitFor(() => expect((install as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(install)

    const card = await screen.findByRole('button', { name: 'Open New Plugin' })
    expect(screen.getByRole('tab', { name: 'Installed' }).getAttribute('aria-selected')).toBe('true')
    expect(card.closest('li')?.className).toContain('app-plugins-row-highlight')
    await waitFor(() => expect(document.activeElement).toBe(card))
  })

  it('opens a plugin detail and returns to the list', () => {
    mockRegistry.plugins = [makePlugin()]
    render(<PluginCenterPage />)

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

  it('opens a plugin from the row action menu', () => {
    mockRegistry.plugins = [makePlugin()]
    render(<PluginCenterPage />)

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Example Plugin' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'View details' }))
    expect(screen.getByRole('heading', { name: 'Example Plugin' })).toBeTruthy()
  })

  it('restores the list scroll position after returning from detail', async () => {
    mockRegistry.plugins = [makePlugin()]
    render(<PluginCenterPage />)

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
    render(<PluginCenterPage />)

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
    render(<PluginCenterPage />)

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
    render(<PluginCenterPage />)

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
    render(<PluginCenterPage />)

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
    render(<PluginCenterPage />)

    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/tool-servers'))
    fireEvent.click(screen.getByRole('switch', { name: 'Disable Example Plugin' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/app-plugins/example.plugin/disable'))
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) => url === '/tool-servers'),
      ).toHaveLength(2),
    )
    expect(api.get).toHaveBeenLastCalledWith('/tool-servers')
  })

  it('edits a tool server global default from the Tool servers tab', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/tool-servers') {
        return {
          servers: [{
            id: 'skills-tools',
            pluginId: 'claude-react-web',
            source: 'bundled',
            title: 'Skills tools',
            defaultEnabled: true,
            requiresCwd: false,
            active: true,
            tools: [],
          }],
        }
      }
      if (url === '/config') return { firstPartyTools: { 'skills-tools': { enabled: false } } }
      return {}
    })
    ;(api.put as ReturnType<typeof vi.fn>).mockResolvedValue({})
    render(<PluginCenterPage />)
    fireEvent.click(screen.getByRole('tab', { name: 'Tool servers' }))

    const sw = await screen.findByRole('switch', { name: 'Enable Skills tools by default' })
    // The stored global default wins over the registry's defaultEnabled.
    expect(sw.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(sw)
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/config', {
        firstPartyTools: { 'skills-tools': { enabled: true } },
      }),
    )
    expect(screen.getByText('Built-in')).toBeTruthy()
  })

  it('edits a plugin tool server default from its detail and refreshes config consumers', async () => {
    mockRegistry.plugins = [
      makePlugin({
        contributions: {
          ...makePlugin().contributions,
          toolServers: [{ id: 'acme-tools', title: 'Acme tools', defaultEnabled: true, requiresCwd: false }],
        },
      }),
    ]
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/tool-servers') {
        return {
          servers: [{
            id: 'acme-tools',
            pluginId: 'example.plugin',
            source: 'installed',
            title: 'Acme tools',
            defaultEnabled: true,
            requiresCwd: false,
            active: true,
            tools: [],
          }],
        }
      }
      if (url === '/config') return { firstPartyTools: { 'acme-tools': { enabled: true } } }
      return {}
    })
    ;(api.put as ReturnType<typeof vi.fn>).mockResolvedValue({})
    const onConfigChanged = vi.fn()
    render(<PluginCenterPage onConfigChanged={onConfigChanged} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    const sw = await screen.findByRole('switch', { name: 'Enable Acme tools by default' })
    expect(sw.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(sw)
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/config', {
        firstPartyTools: { 'acme-tools': { enabled: false } },
      }),
    )
    await waitFor(() => expect(onConfigChanged).toHaveBeenCalled())
  })

  it('opens the inspect-first Add plugin dialog', () => {
    render(<PluginCenterPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Add plugin' }))
    expect(screen.getByRole('heading', { name: 'Add plugin' })).toBeTruthy()
    expect(screen.getByLabelText('Plugin source path')).toBeTruthy()
  })
})
