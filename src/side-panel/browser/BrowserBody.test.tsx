// IframeBrowserBody: toolbar routing, the revision load machine's UI, and the
// sandbox toggle. Rendered directly with a tab record — no pane store needed;
// persistence lands in the (happy-dom) localStorage.
import { describe, it, expect, beforeEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { BrowserBody } from './BrowserBody'
import { IframeBrowserBody } from './IframeBrowserBody'
import { ResourcePaneProvider } from '../../resources/ResourcePaneProvider'
import { browserResource } from '../../../shared/resource-address'
import { BROWSER_TABS_STORAGE_KEY } from './state-store'
import { useBrowserTabTitles } from './tab-titles'
import type { ResourceTab } from '../../resources/tab-store'
import type { SessionInfo } from '../../types'

function makeTab(uid: string): ResourceTab {
  return { id: `rt-${uid}`, kind: 'browser', address: browserResource('s1', uid) }
}

function frame(container: HTMLElement): HTMLIFrameElement | null {
  return container.querySelector<HTMLIFrameElement>('iframe[data-browser-frame="iframe"]')
}

function submitAddress(value: string) {
  const input = screen.getByRole('textbox', { name: 'Address' })
  fireEvent.change(input, { target: { value } })
  fireEvent.submit(input.closest('form')!)
}

beforeEach(() => {
  window.localStorage.clear()
})

describe('IframeBrowserBody', () => {
  it('starts empty and navigates to a submitted address in a sandboxed iframe', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('a')} />)
    expect(screen.getByText('Enter an address above to start browsing.')).toBeTruthy()
    expect(frame(container)).toBeNull()
    submitAddress('example.com')
    const iframe = frame(container)!
    expect(iframe.src).toBe('https://example.com/')
    expect(iframe.getAttribute('sandbox')).toContain('allow-scripts')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
    expect(iframe.referrerPolicy).toBe('no-referrer')
    // Persisted immediately so a crash keeps the record.
    expect(window.localStorage.getItem(BROWSER_TABS_STORAGE_KEY)).toContain('https://example.com/')
  })

  it('feeds the hostname to the tab-title registry until a carrier observes better', () => {
    const tab = makeTab('b')
    function TitleProbe() {
      const titles = useBrowserTabTitles()
      return <output data-testid="tab-title">{titles.get(tab.address) ?? ''}</output>
    }
    render(
      <>
        <IframeBrowserBody tab={tab} />
        <TitleProbe />
      </>,
    )
    expect(screen.getByTestId('tab-title').textContent).toBe('')
    submitAddress('https://example.com/page')
    // Web cannot read a cross-origin title; the hostname names the chip.
    expect(screen.getByTestId('tab-title').textContent).toBe('example.com')
    // The draft shows the canonical address after the command.
    expect((screen.getByRole('textbox', { name: 'Address' }) as HTMLInputElement).value).toBe(
      'https://example.com/page',
    )
  })

  it('rejects an invalid address with the matching refusal copy', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('c')} />)
    submitAddress('file:///etc/passwd')
    expect(screen.getByRole('alert').textContent).toContain('Only http and https addresses')
    expect(frame(container)).toBeNull()
    submitAddress('   ')
    expect(screen.getByRole('alert').textContent).toContain('Enter an address.')
  })

  it('marks a second load of one revision as unknown and disables history moves', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('d')} />)
    submitAddress('https://example.com/')
    submitAddress('https://example.com/next')
    const iframe = frame(container)!
    fireEvent.load(iframe)
    expect(screen.queryByText('Address changed')).toBeNull()
    // Same element loads again: the page went somewhere unreadable.
    fireEvent.load(iframe)
    expect(screen.getByText('Address changed')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: 'Open in system browser' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    // Reload returns to the last controlled address and clears the marker.
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(screen.queryByText('Address changed')).toBeNull()
    expect(frame(container)!.src).toBe('https://example.com/next')
  })

  it('goes back and forward through the application-known history', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('e')} />)
    submitAddress('https://example.com/1')
    submitAddress('https://example.com/2')
    expect(
      (screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(frame(container)!.src).toBe('https://example.com/1')
    expect(
      (screen.getByRole('button', { name: 'Forward' }) as HTMLButtonElement).disabled,
    ).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }))
    expect(frame(container)!.src).toBe('https://example.com/2')
  })

  it('shows a transient load-failure notice until the next controlled load', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('f')} />)
    submitAddress('https://example.com/')
    fireEvent.error(frame(container)!)
    expect(screen.getByText(/could not be loaded/)).toBeTruthy()
    submitAddress('https://example.com/again')
    expect(screen.queryByText(/could not be loaded/)).toBeNull()
  })

  it('sandbox toggle warns, remounts the frame, and reloads the page', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('g')} />)
    submitAddress('https://example.com/')
    const before = frame(container)!
    fireEvent.click(screen.getByRole('button', { name: 'Disable sandbox' }))
    expect(screen.getByText(/Sandbox off/)).toBeTruthy()
    const after = frame(container)!
    expect(after).not.toBe(before)
    expect(after.getAttribute('sandbox')).toBeNull()
    expect(after.src).toBe('https://example.com/')
    // Re-enabling drops the warning and restores the attribute.
    fireEvent.click(screen.getByRole('button', { name: 'Enable sandbox' }))
    expect(screen.queryByText(/Sandbox off/)).toBeNull()
    expect(frame(container)!.getAttribute('sandbox')).toContain('allow-scripts')
  })

  it('re-submitting the current address reloads instead of stacking an entry', () => {
    const { container } = render(<IframeBrowserBody tab={makeTab('h')} />)
    submitAddress('https://example.com/')
    const before = frame(container)!
    submitAddress('https://example.com/')
    const after = frame(container)!
    expect(after).not.toBe(before)
    expect(
      (screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('renders a Restore card from a saved record and loads only on request', () => {
    window.localStorage.setItem(
      BROWSER_TABS_STORAGE_KEY,
      JSON.stringify({
        'rt-i': {
          entries: [{ kind: 'https', url: 'https://example.com/saved', title: 'example.com' }],
          index: 0,
          request: {
            revision: 3,
            target: { kind: 'https', url: 'https://example.com/saved', title: 'example.com' },
          },
          navigation: { status: 'known', revision: 3 },
        },
      }),
    )
    const { container } = render(<IframeBrowserBody tab={makeTab('i')} />)
    expect(frame(container)).toBeNull()
    expect(screen.getByText('Restore previous page')).toBeTruthy()
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    })
    expect(frame(container)!.src).toBe('https://example.com/saved')
    // Restoring reloads the current entry — no duplicate history stack.
    expect(
      (screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})

describe('BrowserBody carrier chooser', () => {
  const session = { id: 's1', title: 'Alpha', cwd: '/repo' } as SessionInfo

  function renderChooser() {
    return render(
      <ResourcePaneProvider>
        <BrowserBody tab={makeTab('choose')} session={session} />
      </ResourcePaneProvider>,
    )
  }

  it('uses the sandboxed iframe on the web host', () => {
    renderChooser()
    // The iframe carrier exposes the sandbox control.
    expect(screen.getByRole('button', { name: 'Disable sandbox' })).toBeTruthy()
  })

  it('uses the webview carrier on the desktop host (no sandbox control)', () => {
    ;(window as { __CRW_DESKTOP__?: unknown }).__CRW_DESKTOP__ = {
      platform: 'win32',
      browser: {
        acquire: async () => ({ lease: 'l1', partition: 'p1' }),
        release: async () => {},
        onOpenRequested: () => () => {},
      },
    }
    try {
      renderChooser()
      expect(screen.queryByRole('button', { name: 'Disable sandbox' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Enable sandbox' })).toBeNull()
      // Same chrome otherwise: address bar and empty hint are shared.
      expect(screen.getByRole('textbox', { name: 'Address' })).toBeTruthy()
      expect(screen.getByText('Enter an address above to start browsing.')).toBeTruthy()
    } finally {
      delete (window as { __CRW_DESKTOP__?: unknown }).__CRW_DESKTOP__
    }
  })
})
