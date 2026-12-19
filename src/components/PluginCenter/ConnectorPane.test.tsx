import { describe, expect, it, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { ConnectorAccountClientEntry } from '../../../shared/app-plugins/connector-account.js'

const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('../../hooks/useApi', () => ({ api: apiMock }))

import { ConnectorAccountsContext, type ConnectorAccountsApi } from '../../app-plugins/connector-accounts'
import { ConnectorPane } from './ConnectorPane'

function connectorPlugin(overrides: Partial<AppPluginClientInfo> = {}): AppPluginClientInfo {
  return {
    id: 'com.acme.linear',
    host: 'web',
    pendingUpdate: false,
    name: 'Linear',
    version: '1.0.0',
    enabled: true,
    runtimeState: 'active',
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
      memoryStores: [],
      settingsPages: [],
      toolServers: [],
      contributionSources: [],
      diagnostics: [],
      connector: { kind: 'mcp', title: { en: 'Linear' } },
    },
    ...overrides,
  }
}

const account: ConnectorAccountClientEntry = {
  key: 'mcp:linear',
  pluginId: 'com.acme.linear',
  phase: 'disconnected',
  buttons: [],
  updatedAt: 1,
}

function renderPane(props: Partial<Parameters<typeof ConnectorPane>[0]> = {}) {
  const accountsApi: ConnectorAccountsApi = {
    accounts: { [account.key]: account },
    getByPlugin: (pluginId) => (pluginId === account.pluginId ? account : undefined),
    startOperation: vi.fn(async () => {}),
    cancelOperation: vi.fn(async () => {}),
    openAuthorization: vi.fn(),
  }
  const onOpen = vi.fn()
  const onToggleEnabled = vi.fn()
  render(
    <ConnectorAccountsContext.Provider value={accountsApi}>
      <ConnectorPane
        plugins={[connectorPlugin()]}
        busyId={null}
        onOpen={onOpen}
        onToggleEnabled={onToggleEnabled}
        {...props}
      />
    </ConnectorAccountsContext.Provider>,
  )
  return { onOpen, onToggleEnabled }
}

describe('ConnectorPane', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMock.get.mockImplementation(async (url: string) => {
      if (url === '/app-plugins/marketplaces') {
        return { marketplaces: [{ id: 'builtin', displayName: 'Builtin' }] }
      }
      if (url === '/app-plugins/marketplaces/builtin/plugins') {
        return {
          plugins: [
            { name: 'catalog-notion', dir: 'notion', installed: false, connector: { kind: 'mcp', title: { en: 'Catalog Notion' }, description: 'Notion desc', icon: 'icon.svg' } },
            { name: 'already', dir: 'already', installed: true, connector: { kind: 'cli', title: 'Already' } },
            { name: 'plain', dir: 'plain', installed: false },
          ],
        }
      }
      return {}
    })
    apiMock.post.mockResolvedValue({ ok: true, result: { id: 'com.acme.notion', version: '1.0.0' } })
  })

  it('lists installed connectors with their account badge and uninstalled catalog connectors', async () => {
    const { onOpen } = renderPane()
    expect(screen.getByRole('heading', { name: 'Connectors' })).toBeTruthy()
    expect(screen.getByText('Linear')).toBeTruthy()
    expect(screen.getByText('Not connected')).toBeTruthy()
    await waitFor(() => expect(screen.getByText('Catalog Notion')).toBeTruthy())
    expect(screen.getByText('Notion desc')).toBeTruthy()
    expect(screen.queryByText('Already')).toBeNull()
    expect(screen.queryByText('plain')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Open Linear' }))
    expect(onOpen).toHaveBeenCalledWith('com.acme.linear')
  })

  it('installs and enables a catalog connector, then opens its plugin page', async () => {
    const { onOpen } = renderPane()
    await waitFor(() => expect(screen.getByText('Catalog Notion')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Install' }))
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('com.acme.notion'))
    expect(apiMock.post).toHaveBeenNthCalledWith(
      1,
      '/app-plugins/marketplaces/builtin/plugins/catalog-notion/install',
    )
    expect(apiMock.post).toHaveBeenNthCalledWith(
      2,
      '/app-plugins/com.acme.notion/enable',
      {},
    )
  })

  it('shows the installed connector icon from its plugin assets route', () => {
    const base = connectorPlugin()
    const withIcon = connectorPlugin({
      contributions: {
        ...base.contributions,
        connector: { kind: 'mcp', title: { en: 'Linear' }, icon: 'icon.svg' },
      },
    })
    renderPane({ plugins: [withIcon] })
    const img = document.querySelector<HTMLImageElement>('img.app-plugins-card-icon-img')
    expect(img?.getAttribute('src')).toBe('/api/app-plugins/com.acme.linear/assets/icon.svg')
  })

  it('shows an uninstalled catalog connector icon from its marketplace assets route', async () => {
    renderPane()
    await waitFor(() => expect(screen.getByText('Catalog Notion')).toBeTruthy())
    const row = screen.getByText('Catalog Notion').closest('li')
    const img = row?.querySelector<HTMLImageElement>('img.app-plugins-card-icon-img')
    expect(img?.getAttribute('src')).toBe(
      '/api/app-plugins/marketplaces/builtin/plugins/catalog-notion/assets/icon.svg',
    )
  })
})
