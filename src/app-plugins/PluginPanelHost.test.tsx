import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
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
})
