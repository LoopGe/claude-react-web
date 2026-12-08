import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { useDockPageShown } from './page-slots'
import { useContext, useEffect } from 'react'
import { SidePanel } from './SidePanel'
import { ResourcePaneProvider } from '../resources/ResourcePaneProvider'
import { ResourcePaneContext } from '../resources/context'
import { fileResource, uploadResource } from '../../shared/resource-address'
import type { SessionInfo } from '../types'

vi.mock('../hooks/useGitStatus', () => ({
  useGitStatus: () => ({ data: null, loading: false, error: null, refresh: () => {} }),
}))
vi.mock('../hooks/useTaskList', () => ({ useTaskList: () => null }))
vi.mock('../hooks/useTurnChanges', () => ({ useTurnChanges: () => ({ summary: null, loading: false }) }))
// Resource bodies fetch through providers; the dock test only needs the strip.
vi.mock('../resources/ResourceModal', () => ({
  ResourceBody: ({ tab }: { tab: { address: string } }) => <div data-testid="resource-body">{tab.address}</div>,
  TabGlyph: () => null,
  OpenInSystemBrowserButton: () => null,
}))

const session = {
  id: 's1',
  title: 'Alpha',
  cwd: '/repo',
  model: 'claude-test',
  permissionMode: 'default',
} as SessionInfo

type Opener = (sessionId: string, address: string) => unknown
const grabbed: { open: Opener | null } = { open: null }
function Grab({ onReady }: { onReady: (open: Opener | null) => void }) {
  const open = useContext(ResourcePaneContext)?.openResource ?? null
  useEffect(() => onReady(open), [open, onReady])
  return null
}
const setGrabbed = (open: Opener | null) => { grabbed.open = open }

function renderPanel(open: boolean, onOpenChange = vi.fn(), onToggleTerminal = vi.fn()) {
  window.localStorage.clear()
  const utils = render(
    <ResourcePaneProvider>
      <Grab onReady={setGrabbed} />
      <SidePanel
        session={session}
        open={open}
        onOpenChange={onOpenChange}
        widthFor={() => 400}
        resizing={false}
        onResizeStart={() => {}}
        onResizeKeyDown={() => {}}
        onResizeReset={() => {}}
        terminalOpen={false}
        terminalHeight={260}
        terminalResizing={false}
        onTerminalResizeStart={() => {}}
        onToggleTerminal={onToggleTerminal}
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
      grabbed.open?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it('shows an opened resource as a closable tab after the overview', () => {
    renderPanel(true)
    act(() => {
      grabbed.open?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    const tabs = screen.getAllByRole('tab')
    // The pinned overview is icon-only: its name is the accessible label.
    expect(tabs.map((t) => t.getAttribute('aria-label') ?? t.textContent)).toEqual(['Overview', 'a.ts'])
    expect(screen.getByTestId('resource-body').textContent).toContain('/repo/a.ts')
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }))
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('aria-label') ?? t.textContent)).toEqual(['Overview'])
  })

  it('takes the width of the active tab’s width group and resizes that group only', () => {
    window.localStorage.clear()
    const onResizeReset = vi.fn()
    const { container } = render(
      <ResourcePaneProvider>
        <Grab onReady={setGrabbed} />
        <SidePanel
          session={session}
          open
          onOpenChange={vi.fn()}
          widthFor={(group) => (group === 'preview' ? 600 : 400)}
          resizing={false}
          onResizeStart={() => {}}
          onResizeKeyDown={() => {}}
          onResizeReset={onResizeReset}
          terminalOpen={false}
          terminalHeight={260}
          terminalResizing={false}
          onTerminalResizeStart={() => {}}
          onToggleTerminal={() => {}}
        />
      </ResourcePaneProvider>,
    )
    const aside = container.querySelector<HTMLElement>('.side-panel')!
    expect(aside.style.width).toBe('400px')
    act(() => {
      grabbed.open?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    expect(aside.style.width).toBe('600px')
    expect(aside.dataset.widthGroup).toBe('preview')
    fireEvent.doubleClick(screen.getByRole('separator', { name: 'Resize side panel' }))
    expect(onResizeReset).toHaveBeenCalledWith('preview')
  })

  it('carries the upload Download action in the tab header', () => {
    renderPanel(true)
    act(() => {
      grabbed.open?.('s1', uploadResource({ id: 'u1', name: 'report.pdf', size: 10 }))
    })
    expect(screen.getByRole('link', { name: 'Download file' }).getAttribute('href')).toBe(
      '/api/uploads/u1/content?download=1',
    )
  })

  it('opens chat-owned pages as closable tabs with a portal slot', () => {
    const { container } = renderPanel(true)
    addPage('Settings')
    expect(screen.getByRole('tab', { name: 'Settings' }).getAttribute('aria-selected')).toBe('true')
    expect(container.querySelector('[data-side-page="settings"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close Settings' }))
    expect(container.querySelector('[data-side-page="settings"]')).toBeNull()
  })

  it('keeps an open chat-owned page slot mounted while another page shows', () => {
    const { container } = renderPanel(true)
    const shown = renderHook(() => useDockPageShown('settings'))
    addPage('Settings')
    const slot = container.querySelector<HTMLElement>('[data-side-page="settings"]')!
    expect(slot.hidden).toBe(false)
    expect(shown.result.current).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    // Same element, only hidden: the panel portaled into it keeps its state.
    expect(container.querySelector('[data-side-page="settings"]')).toBe(slot)
    expect(slot.hidden).toBe(true)
    expect(shown.result.current).toBe(false)
    expect(screen.getByText('Environment')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
    expect(container.querySelector('[data-side-page="settings"]')).toBe(slot)
    expect(slot.hidden).toBe(false)
    expect(shown.result.current).toBe(true)
  })

  it('keeps page slots mounted while the panel itself is hidden', () => {
    window.localStorage.clear()
    const props = {
      session,
      onOpenChange: vi.fn(),
      widthFor: () => 400,
      resizing: false,
      onResizeStart: () => {},
      onResizeKeyDown: () => {},
      onResizeReset: () => {},
      terminalOpen: false,
      terminalHeight: 260,
      terminalResizing: false,
      onTerminalResizeStart: () => {},
      onToggleTerminal: () => {},
    }
    const shown = renderHook(() => useDockPageShown('tasks'))
    const { container, rerender } = render(
      <ResourcePaneProvider><SidePanel {...props} open /></ResourcePaneProvider>,
    )
    addPage('Tasks')
    const slot = container.querySelector('[data-side-page="tasks"]')
    expect(slot).not.toBeNull()
    expect(shown.result.current).toBe(true)
    rerender(<ResourcePaneProvider><SidePanel {...props} open={false} /></ResourcePaneProvider>)
    expect(container.querySelector('[data-side-page="tasks"]')).toBe(slot)
    // Not on screen once the exit animation finishes.
    return vi.waitFor(() => expect(shown.result.current).toBe(false))
  })

  it('keeps a hidden terminal pane slot mounted and toggles it from the + menu', () => {
    const onToggle = vi.fn()
    const { container } = renderPanel(true, vi.fn(), onToggle)
    expect(container.querySelector('.side-terminal-slot')).not.toBeNull()
    expect((container.querySelector('.side-terminal') as HTMLElement).hidden).toBe(true)
    addPage('Terminal')
    expect(onToggle).toHaveBeenCalledOnce()
  })

  it('has no activity rail; the + menu lists every page in groups', () => {
    const { container } = renderPanel(true)
    expect(container.querySelector('.side-rail')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Overview', 'Git', 'Files', 'Tasks', 'Search', 'Side chat', 'Terminal', 'Settings',
    ])
  })

  it('shows the overview as a pinned, icon-only tab without a close button', () => {
    const { container } = renderPanel(true)
    const tab = container.querySelector('.side-tab.pinned')!
    expect(tab.querySelector('.side-tab-text')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Overview' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Close Overview' })).toBeNull()
  })

  it('pins a tab from its context menu and unpins it again', () => {
    const { container } = renderPanel(true)
    addPage('Files')
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'Files' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin tab' }))
    expect(container.querySelectorAll('.side-tab.pinned')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Close Files' })).toBeNull()
    fireEvent.contextMenu(screen.getByRole('tab', { name: 'Files' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin tab' }))
    expect(container.querySelectorAll('.side-tab.pinned')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Close Files' })).toBeTruthy()
  })

  it('lists a closed tab under Recently closed and reopens it', () => {
    renderPanel(true)
    act(() => {
      grabbed.open?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }))
    expect(screen.queryByRole('tab', { name: 'a.ts' })).toBeNull()
    addPage('a.ts')
    expect(screen.getByRole('tab', { name: 'a.ts' }).getAttribute('aria-selected')).toBe('true')
    // Reopened = no longer recently closed.
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(screen.queryByText('Recently closed')).toBeNull()
  })
})

/** Open the `+` menu and pick an item by its visible name. */
function addPage(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
  fireEvent.click(screen.getByRole('menuitem', { name }))
}
