import { describe, expect, it, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { ConnectorAccountClientEntry } from '../../../shared/app-plugins/connector-account.js'
import { ConnectorAccountsContext, type ConnectorAccountsApi } from '../../app-plugins/connector-accounts'
import { ConnectorAccountSection } from './ConnectorAccountSection'

function makePlugin(overrides: Partial<AppPluginClientInfo> = {}): AppPluginClientInfo {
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
      sessionSettings: [],
      settingsPages: [],
      toolServers: [],
      contributionSources: [],
      diagnostics: [],
      connector: { kind: 'mcp', title: { en: 'Linear' } },
    },
    ...overrides,
  }
}

function makeAccount(overrides: Partial<ConnectorAccountClientEntry> = {}): ConnectorAccountClientEntry {
  return {
    key: 'mcp:linear',
    pluginId: 'com.acme.linear',
    phase: 'disconnected',
    buttons: [{ id: 'connect', action: { kind: 'start', operation: 'connect' } }],
    activation: { operation: 'connect' },
    updatedAt: 1,
    ...overrides,
  }
}

function renderSection(plugin: AppPluginClientInfo, account: ConnectorAccountClientEntry | undefined) {
  const api: ConnectorAccountsApi = {
    accounts: account ? { [account.key]: account } : {},
    getByPlugin: (pluginId) => (account && account.pluginId === pluginId ? account : undefined),
    startOperation: vi.fn(async () => {}),
    cancelOperation: vi.fn(async () => {}),
    openAuthorization: vi.fn(),
  }
  render(
    <ConnectorAccountsContext.Provider value={api}>
      <ConnectorAccountSection plugin={plugin} />
    </ConnectorAccountsContext.Provider>,
  )
  return api
}

describe('ConnectorAccountSection', () => {
  afterEach(() => { cleanup() })

  it('renders nothing for a non-connector plugin or a missing account', () => {
    const plain = makePlugin({ contributions: { ...makePlugin().contributions, connector: undefined } })
    const { container, rerender } = render(
      <ConnectorAccountsContext.Provider value={{ ...({} as ConnectorAccountsApi), getByPlugin: () => undefined, accounts: {}, startOperation: async () => {}, cancelOperation: async () => {}, openAuthorization: () => {} }}>
        <ConnectorAccountSection plugin={plain} />
      </ConnectorAccountsContext.Provider>,
    )
    expect(container.textContent).toBe('')
    rerender(
      <ConnectorAccountsContext.Provider value={{ ...({} as ConnectorAccountsApi), getByPlugin: () => undefined, accounts: {}, startOperation: async () => {}, cancelOperation: async () => {}, openAuthorization: () => {} }}>
        <ConnectorAccountSection plugin={makePlugin()} />
      </ConnectorAccountsContext.Provider>,
    )
    expect(container.textContent).toBe('')
  })

  it('shows the disconnected state, activation banner, and starts connect', () => {
    const api = renderSection(makePlugin(), makeAccount())
    expect(screen.getByRole('heading', { name: 'Linear account' })).toBeTruthy()
    expect(screen.getAllByText('Not connected').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Connect Linear')).toBeTruthy()
    const connectButtons = screen.getAllByRole('button', { name: 'Connect' })
    expect(connectButtons.length).toBeGreaterThanOrEqual(1)
    fireEvent.click(connectButtons[0])
    expect(api.startOperation).toHaveBeenCalledWith('mcp:linear', 'connect')
  })

  it('confirms sign-out before starting it', () => {
    const account = makeAccount({
      phase: 'connected',
      activation: undefined,
      buttons: [
        { id: 'connect', action: { kind: 'start', operation: 'connect' } },
        { id: 'sign-out', action: { kind: 'start', operation: 'sign-out' } },
      ],
    })
    const api = renderSection(makePlugin(), account)
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(api.startOperation).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Sign out of Linear?' })
    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Sign out')
    expect(confirm).toBeTruthy()
    fireEvent.click(confirm!)
    expect(api.startOperation).toHaveBeenCalledWith('mcp:linear', 'sign-out')
  })

  it('routes cancel and open-auth to the matching context calls', () => {
    const account = makeAccount({
      phase: 'connecting',
      activation: undefined,
      buttons: [
        { id: 'cancel', action: { kind: 'cancel' } },
        { id: 'open-auth', action: { kind: 'open-auth' } },
      ],
      operation: {
        id: 'op-1',
        operation: 'connect',
        phase: 'authorizing',
        authorizationUrl: 'https://auth.example/authorize',
        startedAt: 1,
        status: 'running',
      },
    })
    const api = renderSection(makePlugin(), account)
    fireEvent.click(screen.getByRole('button', { name: 'Open authorization page' }))
    expect(api.openAuthorization).toHaveBeenCalledWith('mcp:linear')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.cancelOperation).toHaveBeenCalledWith('mcp:linear', 'op-1')
  })

  it('shows the shared failure message plus non-translated diagnostics', () => {
    const account = makeAccount({
      phase: 'disconnected',
      activation: undefined,
      operation: {
        id: 'op-2',
        operation: 'connect',
        phase: 'authorizing',
        startedAt: 1,
        status: 'failed',
        failure: { diagnostics: ['lark-cli auth login', 'exit 3'] },
      },
    })
    renderSection(makePlugin(), account)
    expect(screen.getByRole('alert').textContent).toContain('Could not complete the operation')
    expect(screen.getByText('Troubleshooting')).toBeTruthy()
    expect(screen.getByText(/lark-cli auth login/)).toBeTruthy()
  })

  it('uses plugin activation copy and shows plugin confirm messages as the dialog body', () => {
    const account = makeAccount({
      phase: 'disconnected',
      activation: { operation: 'connect' },
      activationCopy: {
        title: { en: 'Connect Linear account' },
        body: { en: 'Use your Linear workspace in conversations.' },
        connect: { en: 'Connect Linear' },
      },
      buttons: [{
        id: 'rebind',
        action: { kind: 'start', operation: 'rebind' },
        label: { en: 'Change workspace' },
        confirm: { en: 'This replaces the current workspace.' },
      }],
    })
    const api = renderSection(makePlugin(), account)
    expect(screen.getByText('Connect Linear account')).toBeTruthy()
    expect(screen.getByText('Use your Linear workspace in conversations.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Connect Linear' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Change workspace' }))
    const dialog = screen.getByRole('dialog', { name: 'Confirm Linear action?' })
    expect(dialog.textContent).toContain('This replaces the current workspace.')
    expect(api.startOperation).not.toHaveBeenCalled()
    const confirm = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Change workspace')
    fireEvent.click(confirm!)
    expect(api.startOperation).toHaveBeenCalledWith('mcp:linear', 'rebind')
  })
})
