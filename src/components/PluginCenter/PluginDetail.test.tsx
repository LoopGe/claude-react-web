import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AppPluginClientInfo } from '../../../shared/app-plugins/runtime-state.js'
import type { PluginPanelContext } from '../../app-plugins/panel-registry'
import { pluginPanelRegistry, settingsPagePanelKey } from '../../app-plugins/panel-registry'
import { LocaleContext } from '../../i18n/useT'
import { PluginDetail } from './PluginDetail'

vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(async () => ({})), post: vi.fn(), put: vi.fn() },
  apiRequest: vi.fn(),
}))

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
      settingsPages: [
        {
          id: 'example.plugin.permissions',
          title: { en: 'Permissions', zh: '授权管理' },
          description: { en: 'Manage grants', zh: '管理授权' },
        },
      ],
      contributionSources: [],
      memoryStores: [],
      sessionSettings: [],
      toolServers: [],
      diagnostics: [],
    },
    ...overrides,
  }
}

describe('PluginDetail settings pages', () => {
  it('mounts declared settings pages with panel translation services', async () => {
    const contexts: PluginPanelContext[] = []
    const dispose = pluginPanelRegistry.register(
      'example.plugin',
      settingsPagePanelKey('example.plugin.permissions'),
      (container, ctx) => {
        contexts.push(ctx)
        container.textContent = ctx.services?.translate?.('cua.title') ?? 'missing translation'
        return () => {}
      },
    )
    try {
      const { container } = render(
        <LocaleContext.Provider value="zh">
          <PluginDetail
            plugin={makePlugin()}
            busy={false}
            toolServers={{ status: 'ready', servers: [] }}
            onReloadToolServers={() => {}}
            onBack={() => {}}
            onToggleEnabled={() => {}}
            onRequestRemove={() => {}}
          />
        </LocaleContext.Provider>,
      )
      await waitFor(() => expect(container.textContent).toContain('电脑操作'))
      expect(container.textContent).toContain('授权管理')
      // The page is its own host settings-group: manifest title/description
      // become the group head and the plugin DOM mounts in the group body.
      const section = Array.from(container.querySelectorAll('.settings-group')).find(
        (el) => el.querySelector('h4')?.textContent === '授权管理',
      )
      expect(section).toBeDefined()
      expect(section?.querySelector('.settings-group-head .settings-group-desc')?.textContent).toBe('管理授权')
      expect(section?.querySelector('.settings-group-body .plugin-settings-page-mount')).not.toBeNull()
      expect(contexts[0]).toMatchObject({
        pluginId: 'example.plugin',
        panelId: 'example.plugin.permissions',
        sessionId: '',
      })
      expect(contexts[0]?.services?.translate?.('cua.title')).toBe('电脑操作')
    } finally {
      dispose()
      pluginPanelRegistry.unregisterPlugin('example.plugin')
    }
  })

  it('offers removal for bundled plugins', () => {
    const onRequestRemove = vi.fn()
    render(
      <PluginDetail
        plugin={makePlugin({ id: 'app.bundled', name: 'Bundled One', bundled: true })}
        busy={false}
        toolServers={{ status: 'ready', servers: [] }}
        onReloadToolServers={() => {}}
        onBack={() => {}}
        onToggleEnabled={() => {}}
        onRequestRemove={onRequestRemove}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove Bundled One' }))
    expect(onRequestRemove).toHaveBeenCalled()
  })
})