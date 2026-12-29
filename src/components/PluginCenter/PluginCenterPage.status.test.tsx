import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { PluginCenterPage } from './PluginCenterPage'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'

const mockRegistry = vi.hoisted(() => ({
  plugins: [] as AppPluginClientInfo[],
  refresh: vi.fn(),
  get: (id: string) => mockRegistry.plugins.find((p) => p.id === id),
}))

vi.mock('../../app-plugins/usePluginRegistry', () => ({ usePluginRegistry: () => mockRegistry }))
vi.mock('../AppPluginMarketplaceSection', () => ({ AppPluginMarketplaceSection: () => null }))
vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn() },
  apiRequest: vi.fn(),
}))

import { api, apiRequest } from '../../hooks/useApi'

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

function renderPlugin(overrides: Partial<AppPluginClientInfo> = {}) {
  mockRegistry.plugins = [makePlugin(overrides)]
  return render(<PluginCenterPage />)
}

describe('PluginCenterPage status projection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRegistry.plugins = []
    mockRegistry.refresh.mockResolvedValue(undefined)
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise(() => {}))
  })

  it('separates enabled intent from an inactive runtime', () => {
    renderPlugin()
    expect(screen.getByText('Not running')).toBeTruthy()
    // The summary row omits the healthy file diagnostic; the detail page's
    // Source section still carries it.
    expect(screen.queryByText('No recorded file error')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    expect(screen.getByText('No recorded file error')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    const toggle = screen.getByRole('switch', { name: 'Disable Example Plugin' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText('Enabled')).toBeNull()
    expect(screen.queryByText('inactive')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Revalidate' })).toBeNull()
  })

  it('shows Running only for an active plugin', async () => {
    renderPlugin({ runtimeState: 'active' })
    expect(screen.getByText('Running').className).toContain('status-badge-accent')
    expect(screen.getByText('Running').parentElement?.getAttribute('role')).toBe('status')

    const toggle = screen.getByRole('button', { name: 'Open Example Plugin' })
    fireEvent.focus(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-describedby')).toBeTruthy())
    expect(
      screen.getByText('Activation was confirmed by the host. This is not a live OS process heartbeat.'),
    ).toBeTruthy()
  })

  it('shows a disabled switch independently of runtime state', () => {
    renderPlugin({ enabled: false, runtimeState: 'disabled' })
    const toggle = screen.getByRole('switch', { name: 'Enable Example Plugin' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Not running')).toBeTruthy()
    expect(screen.queryByText('Disabled')).toBeNull()
  })

  it('distinguishes an incompatible manifest from unavailable files', async () => {
    renderPlugin({
      runtimeState: 'incompatible',
      compatible: false,
      lastError: 'engines.claudeReactWeb ^0.7.0 not satisfied by host 0.8.0',
    })
    expect(screen.getByText('Blocked · incompatible')).toBeTruthy()
    expect(screen.getByText('Manifest readable')).toBeTruthy()
    const files = screen.getByText('Manifest readable')
    expect(files.getAttribute('tabindex')).toBe('0')
    expect(files.getAttribute('title')).toBeNull()
    fireEvent.focus(files)
    await waitFor(() => expect(files.getAttribute('aria-describedby')).toBeTruthy())
    expect(
      screen.getByText(/The plugin directory and manifest were readable at the last validation/),
    ).toBeTruthy()
    const reason = screen.getByText(
      'The manifest was read, but its structure or engine requirements are not supported by this host.',
    )
    expect(reason).toBeTruthy()
    expect(reason.parentElement?.getAttribute('role')).toBe('status')
    expect(screen.getByText('engines.claudeReactWeb ^0.7.0 not satisfied by host 0.8.0')).toBeTruthy()
    expect(screen.queryByText('File check failed')).toBeNull()
    expect(screen.getByRole('switch', { name: 'Disable Example Plugin' })).toBeTruthy()
  })

  it('reports file failures without calling them host incompatibility', () => {
    renderPlugin({ runtimeState: 'corrupted', compatible: false, lastError: 'manifest is not valid JSON' })
    expect(screen.getByText('File check failed')).toBeTruthy()
    expect(screen.getByText('Unavailable · file error')).toBeTruthy()
    expect(
      screen.getByText(
        'The plugin directory or crw-plugin.json could not be read or parsed during the last validation.',
      ),
    ).toBeTruthy()
    expect(screen.getByText('manifest is not valid JSON')).toBeTruthy()
    expect(screen.queryByText('Blocked · incompatible')).toBeNull()
  })

  it('keeps permission consent separate from enabled intent', () => {
    renderPlugin({ runtimeState: 'permission-required', permissionRequired: true })
    expect(screen.getByRole('switch', { name: 'Disable Example Plugin' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByText('Disabled')).toBeNull()
    expect(screen.getByText('Blocked · permissions')).toBeTruthy()
    expect(screen.getByText('This version requires permission consent before activation.')).toBeTruthy()
  })

  it('names the pending consent version and the source host', () => {
    renderPlugin({
      host: 'desktop',
      runtimeState: 'permission-required',
      permissionRequired: true,
      pendingConsent: { version: '1.1.0', declaredPermissions: [] },
    })
    expect(screen.getByText('Status shown is from the Desktop host')).toBeTruthy()
    expect(screen.getByText('Version 1.1.0 requires permission consent before activation.')).toBeTruthy()
  })

  it('shows a pending update on the card and in the detail source section', () => {
    renderPlugin({ desiredVersion: '1.1.0', pendingUpdate: true })
    expect(screen.getByText('Pending v1.1.0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Example Plugin' }))
    expect(screen.getByText('Pending update')).toBeTruthy()
    expect(screen.getByText('v1.1.0 (not applied on this host yet)')).toBeTruthy()
    expect(screen.getByText('Host')).toBeTruthy()
    expect(screen.getByText('Web')).toBeTruthy()
  })

  it.each([
    ['crashed', 'Not running · crashed', 'The plugin subprocess exited unexpectedly.'],
    [
      'quarantined',
      'Stopped · crash loop',
      'Activation is blocked after repeated crashes. Disable and enable the plugin to reset it.',
    ],
  ] as const)('explains %s without requiring lastError', (runtimeState, label, reason) => {
    renderPlugin({ runtimeState })
    expect(screen.getByText(label).className).toContain('status-badge-danger')
    expect(screen.getByText(reason)).toBeTruthy()
  })

  it('does not surface stale errors in healthy states', () => {
    renderPlugin({ runtimeState: 'active', lastError: 'stale failure' })
    expect(screen.queryByText('stale failure')).toBeNull()
  })

  it('merges bundled and installed plugins into one list and exposes removal for bundled too', async () => {
    mockRegistry.plugins = [
      makePlugin({ id: 'app.bundled', name: 'Bundled One', bundled: true }),
      makePlugin({ id: 'user.third', name: 'Third Party' }),
    ]
    render(<PluginCenterPage />)
    expect(screen.queryByText('Bundled', { selector: 'h4' })).toBeNull()
    expect(screen.getByText('Installed', { selector: 'h4' })).toBeTruthy()
    expect(document.querySelectorAll('.app-plugins-installed-list .app-plugins-row')).toHaveLength(2)

    const bundledRow = screen.getByText('Bundled One').closest('li') as HTMLLIElement
    const thirdPartyRow = screen.getByText('Third Party').closest('li') as HTMLLIElement
    expect(within(bundledRow).getByRole('button', { name: /More actions for Bundled One/ })).toBeTruthy()
    expect(within(thirdPartyRow).getByRole('button', { name: /More actions for Third Party/ })).toBeTruthy()
    fireEvent.click(within(bundledRow).getByRole('button', { name: /More actions for Bundled One/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Remove plugin/ }))
    expect(screen.getByText(/will be uninstalled and disabled/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove plugin' }))
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith('/app-plugins/app.bundled', {
      method: 'DELETE',
      body: JSON.stringify({ confirm: true, deleteData: false }),
    }))
  })

  it('wires the shared switch to enable and disable the plugin', async () => {
    renderPlugin({ enabled: false, runtimeState: 'disabled' })
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Example Plugin' }))
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/app-plugins/example.plugin/enable'),
    )
  })

  it('confirms removal and passes the delete-data choice', async () => {
    mockRegistry.plugins = [makePlugin({ id: 'user.third', name: 'Third Party' })]
    render(<PluginCenterPage />)

    const row = screen.getByText('Third Party').closest('li') as HTMLLIElement
    fireEvent.click(within(row).getByRole('button', { name: /More actions for Third Party/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Remove plugin/ }))
    expect(screen.getByText(/will be uninstalled and disabled/)).toBeTruthy()

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove plugin' }))
    await waitFor(() => expect(apiRequest).toHaveBeenCalled())
    expect(apiRequest).toHaveBeenCalledWith('/app-plugins/user.third', {
      method: 'DELETE',
      body: JSON.stringify({ confirm: true, deleteData: true }),
    })
  })
})
