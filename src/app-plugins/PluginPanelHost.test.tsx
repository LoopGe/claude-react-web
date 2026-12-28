import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { pluginPanelRegistry } from './panel-registry'
import { PluginPanelHost } from './PluginPanelHost'
import { panelUi } from './panel-ui-builders'
import type { PluginPanelViewContext, PluginPanelViewDefinition } from './panel-ui-builders'
import { PluginRegistryContext, type PluginRegistryApi } from './plugin-registry-context'
import { usePluginTranslateServices } from './usePluginPanelServices'
import { LocaleContext } from '../i18n/useT'
import type { LocaleId } from '../../shared/i18n/locales'
import type { AppPluginClientInfo } from '../../shared/app-plugins/runtime-state.js'
import type { PluginSessionSettingsMap } from '../../shared/app-plugins/session-settings.js'

afterEach(() => pluginPanelRegistry.unregisterPlugin('demo'))

describe('PluginPanelHost', () => {
  it('mounts the registered surface into a host-owned container and cleans up', () => {
    const cleanup = vi.fn()
    pluginPanelRegistry.register('demo', 'git', (container) => {
      const node = document.createElement('div')
      node.textContent = 'plugin body'
      container.append(node)
      return cleanup
    })
    const { unmount } = render(<PluginPanelHost pluginId="demo" panelId="git" sessionId="s1" onClose={() => {}} />)
    expect(screen.getByText('plugin body')).toBeTruthy()
    unmount()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('shows a diagnostic instead of an empty overlay when no surface registered', () => {
    render(<PluginPanelHost pluginId="demo" panelId="git" sessionId="s1" onClose={() => {}} />)
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('keeps the panel mounted when only the onClose identity changes', () => {
    const mount = vi.fn(() => () => {})
    let latestClose: (() => void) | undefined
    pluginPanelRegistry.register('demo', 'git', (container, context) => {
      mount()
      latestClose = context.close
      const node = document.createElement('button')
      node.textContent = 'Close panel'
      node.addEventListener('click', () => context.close())
      container.append(node)
      return () => {}
    })
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const { rerender, unmount } = render(
      <PluginPanelHost pluginId="demo" panelId="git" sessionId="s1" onClose={firstClose} />,
    )
    rerender(<PluginPanelHost pluginId="demo" panelId="git" sessionId="s1" onClose={secondClose} />)
    expect(mount).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(latestClose).toBeTruthy()
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(firstClose).not.toHaveBeenCalled()
    unmount()
  })

  it('renders a registered tree view, keeps its instance across services/cwd, and disposes on session change/unmount', async () => {
    let captured: PluginPanelViewContext | undefined
    const counts = { create: 0, render: 0, dispose: 0 }
    const definition: PluginPanelViewDefinition = {
      create(context) {
        captured = context
        counts.create += 1
        return {
          render() {
            counts.render += 1
            return panelUi.page({
              label: 'View page',
              children: panelUi.header({
                title: `${context.sessionId}:${context.cwd ?? ''}:${context.services?.locale ?? 'none'}`,
              }),
            })
          },
          dispose() {
            counts.dispose += 1
          },
        }
      },
    }
    pluginPanelRegistry.registerView('demo', 'tree', definition)
    const { rerender, unmount } = render(
      <PluginPanelHost
        pluginId="demo"
        panelId="tree"
        sessionId="s1"
        cwd="/a"
        onClose={() => {}}
        services={{ locale: 'en' }}
      />,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 's1:/a:en' })).toBeTruthy())
    expect(counts.create).toBe(1)

    rerender(
      <PluginPanelHost
        pluginId="demo"
        panelId="tree"
        sessionId="s1"
        cwd="/b"
        onClose={() => {}}
        services={{ locale: 'zh' }}
      />,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 's1:/b:zh' })).toBeTruthy())
    expect(counts.create).toBe(1)
    expect(counts.render).toBe(2)
    expect(captured?.cwd).toBe('/b')
    expect(captured?.services?.locale).toBe('zh')

    rerender(
      <PluginPanelHost
        pluginId="demo"
        panelId="tree"
        sessionId="s2"
        cwd="/b"
        onClose={() => {}}
        services={{ locale: 'zh' }}
      />,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 's2:/b:zh' })).toBeTruthy())
    expect(counts.create).toBe(2)
    expect(counts.dispose).toBe(1)

    unmount()
    expect(counts.dispose).toBe(2)
  })

  it('derives live session settings for view panels from the registry and session pluginSettings', async () => {
    let captured: PluginPanelViewContext | undefined
    let creates = 0
    const definition: PluginPanelViewDefinition = {
      create(context) {
        captured = context
        creates += 1
        return {
          render() {
            const effective = context.sessionSettings
            return panelUi.page({
              label: 'Settings view',
              children: panelUi.header({
                title: effective
                  ? `${String(effective.autoMemoryEnabled)}:${String(context.explicitSessionSettings?.autoMemoryDirectory ?? 'none')}:${context.sessionSettingsEditable ? 'editable' : 'locked'}`
                  : 'nosettings',
              }),
            })
          },
        }
      },
    }
    pluginPanelRegistry.registerView('demo', 'settings-view', definition)
    const plugin = {
      id: 'demo',
      enabled: true,
      compatible: true,
      contributions: {
        sessionSettings: [{
          id: 'demo.memory',
          title: 'Memory',
          location: 'panel',
          properties: [
            { key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', default: true },
            { key: 'autoMemoryDirectory', type: 'string', title: 'Directory' },
          ],
        }],
      },
    } as unknown as AppPluginClientInfo
    const registry: PluginRegistryApi = {
      plugins: [plugin],
      refresh: async () => {},
      get: (id) => (id === 'demo' ? plugin : undefined),
    }
    const host = (pluginSettings?: PluginSessionSettingsMap, settingsEditable = true) => (
      <PluginRegistryContext.Provider value={registry}>
        <PluginPanelHost
          pluginId="demo"
          panelId="settings-view"
          sessionId="s1"
          pluginSettings={pluginSettings}
          settingsEditable={settingsEditable}
          onClose={() => {}}
        />
      </PluginRegistryContext.Provider>
    )
    const { rerender, unmount } = render(host())

    await waitFor(() => expect(screen.getByRole('heading', { name: 'true:none:editable' })).toBeTruthy())
    expect(captured?.sessionSettings).toEqual({ autoMemoryEnabled: true })
    expect(captured?.explicitSessionSettings).toEqual({})

    rerender(host({ demo: { autoMemoryDirectory: '/custom' } }, false))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'true:/custom:locked' })).toBeTruthy())
    expect(captured?.sessionSettings).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: '/custom' })
    expect(captured?.sessionSettingsEditable).toBe(false)
    expect(creates).toBe(1)

    unmount()

    const disabledRegistry: PluginRegistryApi = {
      plugins: [{ ...plugin, enabled: false }],
      refresh: async () => {},
      get: (id) => (id === 'demo' ? { ...plugin, enabled: false } : undefined),
    }
    render(
      <PluginRegistryContext.Provider value={disabledRegistry}>
        <PluginPanelHost pluginId="demo" panelId="settings-view" sessionId="s1" onClose={() => {}} />
      </PluginRegistryContext.Provider>,
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 'nosettings' })).toBeTruthy())
    expect(captured?.sessionSettings).toBeUndefined()
  })

  it('exposes the active locale through the shared panel services', () => {
    let locale: LocaleId = 'en'
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>
    )
    const { result, rerender } = renderHook(() => usePluginTranslateServices(), { wrapper })
    expect(result.current.locale).toBe('en')
    expect(result.current.translate?.('memory.title')).toBe('Memory')
    locale = 'zh'
    rerender()
    expect(result.current.locale).toBe('zh')
    expect(result.current.translate?.('memory.title')).toBe('记忆')
  })
})
