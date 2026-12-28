// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PluginRegistryContext } from '../../app-plugins/plugin-registry-context'
import { LocaleContext } from '../../i18n/useT'
import { ToastProvider } from '../ToastProvider'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state'
import type { LocaleId } from '../../../shared/i18n/locales'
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
        description: { en: 'Per-session memory controls', zh: '逐会话记忆控制' },
        properties: [
          {
            key: 'autoMemoryEnabled',
            type: 'boolean',
            title: { en: 'Auto-memory', zh: '自动记忆' },
            description: { en: 'Store and recall', zh: '存储与回忆' },
            default: true,
          },
          {
            key: 'autoMemoryDirectory',
            type: 'string',
            title: { en: 'Memory directory', zh: '记忆目录' },
            placeholder: { en: '~/memory', zh: '~/记忆' },
          },
          { key: 'mode', type: 'enum', title: { en: 'Recall mode', zh: '回忆模式' }, enum: ['select', 'off'], default: 'select' },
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

function renderSections(opts: {
  plugins?: AppPluginClientInfo[]
  session?: SessionInfo
  onUpdate?: (s: SessionInfo) => void
  locale?: LocaleId
} = {}) {
  const registry = {
    plugins: opts.plugins ?? [plugin()],
    refresh: () => Promise.resolve(),
    get: (id: string) => (opts.plugins ?? [plugin()]).find((p) => p.id === id),
  }
  return render(
    <LocaleContext.Provider value={opts.locale ?? 'en'}>
      <PluginRegistryContext.Provider value={registry}>
        <ToastProvider>
          <PluginSessionSettingsSections
            session={opts.session ?? session()}
            onSessionUpdate={opts.onUpdate ?? (() => {})}
          />
        </ToastProvider>
      </PluginRegistryContext.Provider>
    </LocaleContext.Provider>,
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

  it('skips plugins the host reports as incompatible', () => {
    const { container } = renderSections({ plugins: [plugin({ compatible: false })] })
    expect(container.querySelector('.settings-group')).toBeNull()
  })

  it('omits sections declared location: panel from General', () => {
    const base = plugin()
    const section = base.contributions.sessionSettings[0]
    const panelPlugin: AppPluginClientInfo = {
      ...base,
      contributions: {
        ...base.contributions,
        sessionSettings: [
          { ...section, id: 'panel', location: 'panel', title: { en: 'Panel only', zh: '仅面板' } },
          { ...section, id: 'settings', title: { en: 'General only', zh: '仅通用' } },
        ],
      },
    }
    const { container } = renderSections({ plugins: [panelPlugin] })
    const titles = [...container.querySelectorAll('.settings-group-head h4')].map((el) => el.textContent)
    expect(titles).toEqual(['General only'])
  })

  it('renders plugin-declared text and host labels in the active locale', () => {
    const { container } = renderSections({
      locale: 'zh',
      session: session({
        pluginSettings: { 'com.example.memory': { autoMemoryEnabled: false, autoMemoryDirectory: '/custom' } },
      }),
    })
    expect(screen.getByRole('heading', { name: '记忆' })).toBeTruthy()
    expect(container.textContent).toContain('逐会话记忆控制')
    expect(container.textContent).toContain('已关闭。')
    const toggle = screen.getByRole('switch', { name: '自动记忆' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getAllByRole('button', { name: '重置（使用默认）' })).toHaveLength(2)
    expect(screen.getByDisplayValue('/custom').getAttribute('placeholder')).toBe('~/记忆')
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

  it('commits a trimmed string once on Enter', async () => {
    vi.mocked(api.post).mockResolvedValue({ session: session() })
    renderSections({
      session: session({ pluginSettings: { 'com.example.memory': { autoMemoryDirectory: '/old/memory' } } }),
    })
    const input = screen.getByDisplayValue('/old/memory') as HTMLInputElement
    act(() => input.focus())
    fireEvent.change(input, { target: { value: '  /new/memory  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/s1/plugin-settings/com.example.memory', {
        autoMemoryDirectory: '/new/memory',
      }),
    )
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('clears an emptied string to null and restores the canonical value on a normalized no-op', async () => {
    vi.mocked(api.post).mockResolvedValue({ session: session() })
    renderSections({
      session: session({ pluginSettings: { 'com.example.memory': { autoMemoryDirectory: '/old/memory' } } }),
    })
    const input = screen.getByDisplayValue('/old/memory') as HTMLInputElement
    act(() => input.focus())
    fireEvent.change(input, { target: { value: '  /old/memory  ' } })
    fireEvent.blur(input)
    expect(api.post).not.toHaveBeenCalled()
    expect(input.value).toBe('/old/memory')

    act(() => input.focus())
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.blur(input)
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/s1/plugin-settings/com.example.memory', {
        autoMemoryDirectory: null,
      }),
    )
  })

  it('restores the source on Escape without committing', () => {
    renderSections({
      session: session({ pluginSettings: { 'com.example.memory': { autoMemoryDirectory: '/server/memory' } } }),
    })
    const input = screen.getByDisplayValue('/server/memory') as HTMLInputElement
    act(() => input.focus())
    fireEvent.change(input, { target: { value: '/local/draft' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(api.post).not.toHaveBeenCalled()
    expect(input.value).toBe('/server/memory')
  })
})
