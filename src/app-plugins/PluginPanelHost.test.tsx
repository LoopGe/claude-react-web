import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { pluginPanelRegistry } from './panel-registry'
import { PluginPanelHost } from './PluginPanelHost'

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
})
