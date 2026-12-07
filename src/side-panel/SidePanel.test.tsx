import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { SidePanel } from './SidePanel'
import { ResourcePaneProvider } from '../resources/ResourcePaneProvider'
import { ResourcePaneContext } from '../resources/context'
import { fileResource } from '../../shared/resource-address'
import type { SessionInfo } from '../types'

vi.mock('../hooks/useGitStatus', () => ({
  useGitStatus: () => ({ data: null, loading: false, error: null, refresh: () => {} }),
}))
// Resource bodies fetch through providers; the dock test only needs the strip.
vi.mock('../resources/ResourceModal', () => ({
  ResourceBody: ({ tab }: { tab: { address: string } }) => <div data-testid="resource-body">{tab.address}</div>,
  TabGlyph: () => null,
}))

const session = {
  id: 's1',
  title: 'Alpha',
  cwd: '/repo',
  model: 'claude-test',
  permissionMode: 'default',
} as SessionInfo

let openResource: ((sessionId: string, address: string) => unknown) | null = null
function Grab() {
  openResource = useContext(ResourcePaneContext)?.openResource ?? null
  return null
}

function renderPanel(open: boolean, onOpenChange = vi.fn()) {
  window.localStorage.clear()
  const utils = render(
    <ResourcePaneProvider>
      <Grab />
      <SidePanel
        session={session}
        open={open}
        onOpenChange={onOpenChange}
        width={400}
        resizing={false}
        onResizeStart={() => {}}
        onResizeKeyDown={() => {}}
        onResizeReset={() => {}}
      />
    </ResourcePaneProvider>,
  )
  return { ...utils, onOpenChange }
}

describe('SidePanel', () => {
  it('starts on a pinned overview tab with the environment card', () => {
    renderPanel(true)
    const tab = screen.getByRole('tab', { name: 'Overview' })
    expect(tab.getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Close Overview' })).toBeNull()
    expect(screen.getByText('Environment')).toBeTruthy()
    expect(screen.getByText('/repo')).toBeTruthy()
  })

  it('reveals the panel and focuses a resource opened from the chat', () => {
    const { onOpenChange } = renderPanel(false)
    act(() => {
      openResource?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it('shows an opened resource as a closable tab after the overview', () => {
    renderPanel(true)
    act(() => {
      openResource?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['Overview', 'a.ts'])
    expect(screen.getByTestId('resource-body').textContent).toContain('/repo/a.ts')
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }))
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Overview'])
  })

  it('clicking the active rail page closes the panel', () => {
    const { onOpenChange } = renderPanel(true)
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
