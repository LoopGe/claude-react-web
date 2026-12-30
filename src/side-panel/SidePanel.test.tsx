import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { useDockPageShown } from './page-slots'
import { PluginRegistryContext, type PluginRegistryApi } from '../app-plugins/plugin-registry-context'
import { useContext, useEffect } from 'react'
import { SidePanel } from './SidePanel'
import { ResourcePaneProvider } from '../resources/ResourcePaneProvider'
import { ResourcePaneContext } from '../resources/context'
import { RESOURCE_PANE_KEY_PREFIX } from '../resources/tab-store'
import { browserResource, fileResource, uploadResource } from '../../shared/resource-address'
import { browserAddressCheckpoint } from './browser/navigation'
import { BROWSER_TABS_STORAGE_KEY, loadBrowserTabState, saveBrowserTabState } from './browser/state-store'
import { forgetBrowserTabTitle, setBrowserTabTitle } from './browser/tab-titles'
import type { SessionInfo } from '../types'
import { terminalBindingKey } from '../constants/storageKeys'

const { wsSent } = vi.hoisted(() => ({ wsSent: vi.fn() }))
vi.mock('../hooks/useWsHub', () => {
  const hub = {
    send: wsSent,
    subscribe: () => () => {},
    addSessionListener: () => () => {},
  }
  return { useOptionalWsHub: () => hub, useWsHub: () => hub }
})

vi.mock('../hooks/useGitStatus', () => ({
  useGitStatus: () => ({ data: null, loading: false, error: null, refresh: () => {} }),
}))
vi.mock('../hooks/useTaskList', () => ({ useTaskList: () => null }))
vi.mock('../hooks/useTurnChanges', () => ({ useTurnChanges: () => ({ summary: null, loading: false }) }))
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

type Opener = (sessionId: string, address: string) => unknown
const grabbed: { open: Opener | null } = { open: null }
function Grab({ onReady }: { onReady: (open: Opener | null) => void }) {
  const open = useContext(ResourcePaneContext)?.openResource ?? null
  useEffect(() => onReady(open), [open, onReady])
  return null
}
const setGrabbed = (open: Opener | null) => { grabbed.open = open }

function renderPanel(open: boolean, onOpenChange = vi.fn(), sessionInfo: SessionInfo = session) {
  window.localStorage.clear()
  const utils = render(
    <ResourcePaneProvider>
      <Grab onReady={setGrabbed} />
      <SidePanel
        session={sessionInfo}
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
  it('starts on a pinned overview tab with the environment card', async () => {
    renderPanel(true)
    const tab = screen.getByRole('tab', { name: 'Overview' })
    expect(tab.getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Close Overview' })).toBeNull()
    // OverviewPage is lazy (on-demand chunk): wait for it to land.
    expect(await screen.findByText('Environment', undefined, { timeout: 5000 })).toBeTruthy()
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

  it('keeps one width for every page; switching tabs never resizes the panel', () => {
    window.localStorage.clear()
    const onResizeReset = vi.fn()
    const { container } = render(
      <ResourcePaneProvider>
        <Grab onReady={setGrabbed} />
        <SidePanel
          session={session}
          open
          onOpenChange={vi.fn()}
          width={520}
          resizing={false}
          onResizeStart={() => {}}
          onResizeKeyDown={() => {}}
          onResizeReset={onResizeReset}
        />
      </ResourcePaneProvider>,
    )
    const aside = container.querySelector<HTMLElement>('.side-panel')!
    expect(aside.style.width).toBe('520px')
    act(() => {
      grabbed.open?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    expect(aside.style.width).toBe('520px')
    addPage('Settings')
    expect(aside.style.width).toBe('520px')
    fireEvent.doubleClick(screen.getByRole('separator', { name: 'Resize side panel' }))
    expect(onResizeReset).toHaveBeenCalledOnce()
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

  it('keeps an open chat-owned page slot mounted while another page shows', async () => {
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
    expect(await screen.findByText('Environment', undefined, { timeout: 5000 })).toBeTruthy()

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
      width: 400,
      resizing: false,
      onResizeStart: () => {},
      onResizeKeyDown: () => {},
      onResizeReset: () => {},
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

  it('opens the terminal as a page with its own slot (no lower pane)', () => {
    const { container } = renderPanel(true)
    expect(container.querySelector('.side-terminal')).toBeNull()
    addPage('Terminal')
    expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true')
    const slot = container.querySelector<HTMLElement>('[data-side-page="terminal"]')!
    expect(slot.hidden).toBe(false)
    // Switching away keeps the terminal's slot (and the xterm inside) alive.
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(container.querySelector('[data-side-page="terminal"]')).toBe(slot)
    expect(slot.hidden).toBe(true)
  })

  it('closes a non-running terminal tab immediately without a confirmation', () => {
    renderPanel(true)
    addPage('Terminal')
    fireEvent.click(screen.getByRole('button', { name: 'Close Terminal' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Terminal' })).toBeNull()
  })

  it('confirms before closing a running terminal tab, cancels cleanly, and kills the shell on confirm', () => {
    wsSent.mockClear()
    const runningSession = { ...session, terminalRunning: true } as SessionInfo
    window.localStorage.setItem(terminalBindingKey('s1'), 'term-1')
    renderPanel(true, vi.fn(), runningSession)
    addPage('Terminal')

    fireEvent.click(screen.getByRole('button', { name: 'Close Terminal' }))
    const dialog = screen.getByRole('dialog', { name: 'Close running terminal?' })
    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeTruthy()

    // Cancel keeps the tab and the shell untouched.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeTruthy()
    expect(wsSent).not.toHaveBeenCalled()

    // Confirm kills the shell and closes the tab.
    fireEvent.click(screen.getByRole('button', { name: 'Close Terminal' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close terminal' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Terminal' })).toBeNull()
    expect(wsSent).toHaveBeenCalledWith({ kind: 'terminal-close', sessionId: 's1' })
    expect(window.localStorage.getItem(terminalBindingKey('s1'))).toBeNull()
  })

  it('has no activity rail; the + menu lists every page in groups', () => {
    const { container } = renderPanel(true)
    expect(container.querySelector('.side-rail')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Overview', 'Context', 'Git', 'Files', 'Tasks', 'Team', 'Search', 'Terminal', 'Browser', 'Settings',
    ])
  })

  it('shows the overview as a pinned, icon-only tab without a close button', () => {
    const { container } = renderPanel(true)
    const tab = container.querySelector('.side-tab.pinned')!
    expect(tab.querySelector('.side-tab-text')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Overview' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Close Overview' })).toBeNull()
  })

  it('switches tabs from the tab dropdown, marking the active one', () => {
    renderPanel(true)
    act(() => {
      grabbed.open?.('s1', fileResource('s1', '/repo/a.ts'))
    })
    act(() => {
      grabbed.open?.('s1', fileResource('s1', '/repo/b.ts'))
    })
    // The newest resource tab is active.
    expect(screen.getByRole('tab', { name: 'b.ts' }).getAttribute('aria-selected')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Switch tab' }))
    const options = screen.getAllByRole('menuitemradio')
    expect(options.map((item) => item.textContent)).toEqual(['Overview', 'a.ts', 'b.ts'])
    expect(options.map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true'])

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'a.ts' }))
    expect(screen.getByRole('tab', { name: 'a.ts' }).getAttribute('aria-selected')).toBe('true')
  })

  it('uses the project overlay scrollbar on the tab body', () => {
    const { container } = renderPanel(true)
    const body = container.querySelector('.side-body')!
    // Presence marker hides the native bar; the floating track is the
    // project's own scrollbar (inner panels already attach it).
    expect(body.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(container.querySelector('.side-main .os-track')).toBeTruthy()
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

describe('SidePanel plugin pages', () => {
  const contributions = {
    commands: [], contextMenus: [], actions: [], statusIndicators: [], widgets: [], mentionSources: [],
    headerChips: [], transcriptImporters: [], memorySources: [], settingsPages: [],
    sessionBadges: [],
    panels: [
      { id: 'acme.notes.notes', title: { en: 'Notes', zh: '笔记' }, location: 'session.side' },
      { id: 'acme.notes.popup', title: 'Popup', location: 'chat.overlay' },
    ],
  }
  const registry = {
    plugins: [{ id: 'acme.notes', enabled: true, compatible: true, contributions }],
    refresh: () => Promise.resolve(),
    get: () => undefined,
  } as unknown as PluginRegistryApi

  function renderWithPlugins() {
    window.localStorage.clear()
    const utils = render(
      <PluginRegistryContext.Provider value={registry}>
        <ResourcePaneProvider>
          <SidePanel
            session={session}
            open
            onOpenChange={vi.fn()}
            width={400}
            resizing={false}
            onResizeStart={() => {}}
            onResizeKeyDown={() => {}}
            onResizeReset={() => {}}
          />
        </ResourcePaneProvider>
      </PluginRegistryContext.Provider>,
    )
    return utils
  }

  it('lists session.side panels in the + menu and opens them as slotted pages', () => {
    const { container } = renderWithPlugins()
    fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
    const names = screen.getAllByRole('menuitem').map((item) => item.textContent)
    expect(names).toContain('Notes')
    expect(names).not.toContain('Popup')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Notes' }))
    expect(screen.getByRole('tab', { name: 'Notes' }).getAttribute('aria-selected')).toBe('true')
    const slot = container.querySelector<HTMLElement>('[data-side-page="plugin:acme.notes/notes"]')
    expect(slot).not.toBeNull()
    expect(slot!.hidden).toBe(false)
  })
})

/** Open the `+` menu and pick an item by its visible name. */
function addPage(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'New tab' }))
  fireEvent.click(screen.getByRole('menuitem', { name }))
}

describe('SidePanel browser tabs', () => {
  it('opens a browser tab from the + menu as a keep-mounted slot', async () => {
    const { container } = renderPanel(true)
    addPage('Browser')
    // The chip carries the fallback name until a page title is observed.
    const tab = screen.getByRole('tab', { name: 'Browser' })
    expect(tab.getAttribute('aria-selected')).toBe('true')
    const slot = container.querySelector<HTMLElement>('.side-browser-slot')!
    expect(slot.hidden).toBe(false)
    // BrowserBody is lazy (on-demand chunk): wait for it to land.
    expect(await screen.findByText('Enter an address above to start browsing.', undefined, { timeout: 5000 })).toBeTruthy()
    // Switching away hides but keeps the slot (and the page inside) alive.
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    expect(container.querySelector('.side-browser-slot')).toBe(slot)
    expect(slot.hidden).toBe(true)
  })

  it('opens another browser tab on every activation (fresh uid each time)', () => {
    renderPanel(true)
    addPage('Browser')
    addPage('Browser')
    expect(screen.getAllByRole('tab', { name: 'Browser' })).toHaveLength(2)
  })

  it('closing the tab removes the slot and forgets its saved record', () => {
    const { container } = renderPanel(true)
    let tabId = ''
    act(() => {
      const result = grabbed.open?.('s1', browserResource('s1', 'u-close')) as { tabId: string }
      tabId = result.tabId
    })
    act(() => {
      saveBrowserTabState(tabId, browserAddressCheckpoint(
        { kind: 'https', url: 'https://example.com/', title: 'example.com' }, 1))
    })
    expect(loadBrowserTabState(tabId)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close Browser' }))
    expect(container.querySelector('.side-browser-slot')).toBeNull()
    expect(loadBrowserTabState(tabId)).toBeUndefined()
  })

  it('shows the observed page title on the chip', () => {
    renderPanel(true)
    act(() => {
      grabbed.open?.('s1', browserResource('s1', 'u-title'))
    })
    act(() => {
      setBrowserTabTitle(browserResource('s1', 'u-title'), 'Example Domain')
    })
    expect(screen.getByRole('tab', { name: 'Example Domain' })).toBeTruthy()
    act(() => {
      forgetBrowserTabTitle(browserResource('s1', 'u-title'))
    })
  })

  it('restores a saved record after a restart without auto-loading', () => {
    window.localStorage.clear()
    // Simulated restart: the pane layout and the browser record are already
    // in storage before the provider hydrates (renderPanel would clear them).
    window.localStorage.setItem(
      `${RESOURCE_PANE_KEY_PREFIX}s1`,
      JSON.stringify({
        tabs: [{ id: 'rt-restart', kind: 'browser', address: browserResource('s1', 'u-r') }],
        activeTabId: 'rt-restart',
        closed: [],
      }),
    )
    window.localStorage.setItem(
      BROWSER_TABS_STORAGE_KEY,
      JSON.stringify({
        'rt-restart': browserAddressCheckpoint(
          { kind: 'https', url: 'https://example.com/', title: 'example.com' }, 1),
      }),
    )
    const { container } = render(
      <ResourcePaneProvider>
        <SidePanel
          session={session}
          open
          onOpenChange={vi.fn()}
          width={400}
          resizing={false}
          onResizeStart={() => {}}
          onResizeKeyDown={() => {}}
          onResizeReset={() => {}}
        />
      </ResourcePaneProvider>,
    )
    // A saved address never auto-loads: the card offers it instead. The
    // record's hostname also names the tab chip, so match the card's node.
    expect(container.querySelector('iframe')).toBeNull()
    expect(screen.getByText('Restore previous page')).toBeTruthy()
    expect(container.querySelector('.browser-restore-title')?.textContent).toBe('example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    const frame = container.querySelector<HTMLIFrameElement>('iframe[data-browser-frame="iframe"]')!
    expect(frame.src).toBe('https://example.com/')
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts')
  })
})
