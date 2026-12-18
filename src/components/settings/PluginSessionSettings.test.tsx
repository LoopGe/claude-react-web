// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PluginRegistryContext } from '../../app-plugins/plugin-registry-context'
import { ToastProvider } from '../ToastProvider'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state'
import type { SessionInfo } from '../../types'

vi.mock('../../hooks/useApi', () => ({ api: { get: vi.fn(), post: vi.fn() } }))
import { api } from '../../hooks/useApi'
import { PluginSessionSettingsSections } from './PluginSessionSettings'

function plugin(overrides: Partial<AppPluginClientInfo> = {}): AppPluginClientInfo {
  return {
    id: 'com.example.memory',
    host: 'web',
    pendingUpdate: false,
    name: { en: 'Memory', zh: '记忆' },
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
      sessionSettings: [{
        id: 'com.example.memory.memory',
        title: { en: 'Memory', zh: '记忆' },
        description: 'Per-session memory controls',
        properties: [
          { key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', description: 'Store and recall', default: true },
          { key: 'autoMemoryDirectory', type: 'string', title: 'Memory directory', placeholder: '~/memory' },
          { key: 'mode', type: 'enum', title: 'Recall mode', enum: ['select', 'off'], default: 'select' },
        ],
      }],
      settingsPages: [],
      toolServers: [],
      contributionSources: [],
      diagnostics: [],
    },
    ...overrides,
  }
}

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    running: true,
    terminated: false,
    ...overrides,
  } as SessionInfo
}

function renderSections(opts: { plugins?: AppPluginClientInfo[]; session?: SessionInfo; onUpdate?: (s: SessionInfo) => void } = {}) {
  const registry = {
    plugins: opts.plugins ?? [plugin()],
    refresh: () => Promise.resolve(),
    get: (id: string) => (opts.plugins ?? [plugin()]).find((p) => p.id === id),
  }
  return render(
    <PluginRegistryContext.Provider value={registry}>
      <ToastProvider>
        <PluginSessionSettingsSections
          session={opts.session ?? session()}
          onSessionUpdate={opts.onUpdate ?? (() => {})}
        />
      </ToastProvider>
    </PluginRegistryContext.Provider>,
  )
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('PluginSessionSettingsSections', () => {
  it('renders nothing when no enabled plugin declares session settings', () => {
    const { container } = renderSections({ plugins: [plugin({ enabled: false })] })
    expect(container.querySelector('.settings-group')).toBeNull()
  })

  it('renders the declared section with effective defaults and posts a one-click toggle', async () => {
    const onUpdate = vi.fn()
    const updated = session({ pluginSettings: { 'com.example.memory': { autoMemoryEnabled: false } } })
    vi.mocked(api.post).mockResolvedValue({ session: updated })
    renderSections({ onUpdate })

    expect(screen.getByText('Memory')).toBeTruthy()
    const toggle = screen.getByRole('switch', { name: 'Auto-memory' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/s1/plugin-settings/com.example.memory', {
        autoMemoryEnabled: false,
      }),
    )
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith(updated))
  })

  it('shows a reset link for explicit values and clears with null', async () => {
    vi.mocked(api.post).mockResolvedValue({ session: session() })
    renderSections({
      session: session({ pluginSettings: { 'com.example.memory': { autoMemoryDirectory: '/custom' } } }),
    })
    const input = screen.getByDisplayValue('/custom') as HTMLInputElement
    expect(input).toBeTruthy()
    const reset = screen.getAllByRole('button', { name: 'Reset (use default)' })[0]
    fireEvent.click(reset)
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/s1/plugin-settings/com.example.memory', {
        autoMemoryDirectory: null,
      }),
    )
  })

  it('commits a string input on blur and an enum select on change', async () => {
    vi.mocked(api.post).mockResolvedValue({ session: session() })
    renderSections()
    const input = screen.getByPlaceholderText('~/memory') as HTMLInputElement
    fireEvent.change(input, { target: { value: '  ~/custom  ' } })
    fireEvent.blur(input)
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/s1/plugin-settings/com.example.memory', {
        autoMemoryDirectory: '~/custom',
      }),
    )
    const select = screen.getByRole('combobox') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'off' } })
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/s1/plugin-settings/com.example.memory', {
        mode: 'off',
      }),
    )
  })

  it('disables controls when the session is dormant', () => {
    renderSections({ session: session({ running: false }) })
    expect(screen.getByRole('switch', { name: 'Auto-memory' }).hasAttribute('disabled')).toBe(true)
  })
})
