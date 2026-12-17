// WebviewFrame: the desktop carrier's lease lifecycle and observation model,
// driven through a fake bridge and a decorated `<webview>` element. The
// element is created inside mount(), so document.createElement is stubbed for
// the tag — the base is a real (happy-dom) element with the tag's API mixed
// in; event dispatch uses real EventTarget semantics.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopBrowserBridgeSurface, DesktopBrowserReservation } from '../../../shared/desktop-bridge'
import { browserAddressCheckpoint, type BrowserNavState } from './navigation'
import { WebviewFrame, type WebviewElement } from './webview-frame'

/** A real element with the webview tag's observable API mixed in. */
interface FakeWebview extends HTMLElement {
  currentUrl: string
  titleText: string
  loadingFlag: boolean
  backFlag: boolean
  forwardFlag: boolean
  loadURL: ReturnType<typeof vi.fn>
  clearHistory: ReturnType<typeof vi.fn>
  goBack: ReturnType<typeof vi.fn>
  goForward: ReturnType<typeof vi.fn>
  reload: ReturnType<typeof vi.fn>
  getURL(): string
  getTitle(): string
  canGoBack(): boolean
  canGoForward(): boolean
  isLoading(): boolean
}

function decorate(el: HTMLElement): FakeWebview {
  const fake = el as FakeWebview
  fake.currentUrl = 'about:blank'
  fake.titleText = ''
  fake.loadingFlag = false
  fake.backFlag = false
  fake.forwardFlag = false
  fake.loadURL = vi.fn(async (url: string) => {
    fake.currentUrl = url
  })
  fake.getURL = () => fake.currentUrl
  fake.getTitle = () => fake.titleText
  fake.canGoBack = () => fake.backFlag
  fake.canGoForward = () => fake.forwardFlag
  fake.clearHistory = vi.fn(() => {
    fake.backFlag = false
    fake.forwardFlag = false
  })
  fake.goBack = vi.fn()
  fake.goForward = vi.fn()
  fake.reload = vi.fn()
  fake.isLoading = () => fake.loadingFlag
  return fake
}

interface FakeBridge extends DesktopBrowserBridgeSurface {
  released: string[]
  openListeners: Map<string, (url: string) => void>
}

function fakeBridge(): FakeBridge {
  let seq = 0
  const released: string[] = []
  const openListeners = new Map<string, (url: string) => void>()
  return {
    released,
    openListeners,
    acquire: vi.fn(async (): Promise<DesktopBrowserReservation> => ({
      lease: `lease-${++seq}`,
      partition: `partition-${seq}`,
    })),
    release: vi.fn(async (lease: string) => {
      released.push(lease)
    }),
    onOpenRequested: (lease, listener) => {
      openListeners.set(lease, listener)
      return () => openListeners.delete(lease)
    },
    onShortcut: () => () => {},
  }
}

interface Setup {
  frame: WebviewFrame
  bridge: FakeBridge
  persisted: BrowserNavState[]
  titles: string[]
  opened: string[]
  container: HTMLElement
  element: () => FakeWebview
}

let createElementSpy: { mockRestore: () => void }

function setup(initial?: BrowserNavState): Setup {
  const bridge = fakeBridge()
  const persisted: BrowserNavState[] = []
  const titles: string[] = []
  const opened: string[] = []
  const frame = new WebviewFrame({
    initial,
    persist: (state) => persisted.push(state),
    openRequested: (url) => opened.push(url),
    onTitle: (title) => titles.push(title),
    bridge,
    workspace: 'cwd:/repo',
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  return {
    frame,
    bridge,
    persisted,
    titles,
    opened,
    container,
    element: () => container.firstElementChild as FakeWebview,
  }
}

/** Mount once the reservation appears (what the container's effect does). */
function mountWhenReady(s: Setup): void {
  if (s.frame.getSnapshot().reservation !== undefined) s.frame.mount(s.container)
}

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  const original = document.createElement.bind(document)
  createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = original(tag)
    return tag === 'webview' ? decorate(el) : el
  }) as typeof document.createElement)
})

afterEach(() => {
  createElementSpy.mockRestore()
  document.body.replaceChildren()
})

describe('WebviewFrame', () => {
  it('acquires a lease on the first command, then mounts and loads the pending URL', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    expect(s.frame.getSnapshot().loading).toBe(true)
    // The requested target persists immediately (crash keeps the record).
    expect(s.persisted.at(-1)?.entries[0]?.url).toBe('https://example.com/')
    await settle()
    const reservation = s.frame.getSnapshot().reservation
    expect(reservation).toEqual({ lease: 'lease-1', partition: 'partition-1' })
    mountWhenReady(s)
    const element = s.element()
    expect(element.getAttribute('partition')).toBe('partition-1')
    expect(element.getAttribute('src')).toBe('about:blank#lease-1')
    // Nothing loads before dom-ready.
    expect(element.loadURL).not.toHaveBeenCalled()
    element.dispatchEvent(new Event('dom-ready'))
    expect(element.loadURL).toHaveBeenCalledWith('https://example.com/')
  })

  it('observes committed navigations: title, persistence and native history', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    const element = s.element()
    element.dispatchEvent(new Event('dom-ready'))
    // A committed navigation to a URL with a real title. The first committed
    // document clears the lease-bearing bootstrap from native history.
    element.currentUrl = 'https://example.com/page'
    element.titleText = 'Example Page'
    element.backFlag = true
    element.loadingFlag = false
    element.dispatchEvent(new Event('did-navigate'))
    expect(element.clearHistory).toHaveBeenCalledTimes(1)
    expect(s.frame.getSnapshot().canGoBack).toBe(false) // cleared with the bootstrap
    const state = s.frame.getSnapshot()
    expect(state.target).toEqual({ kind: 'https', url: 'https://example.com/page', title: 'Example Page' })
    expect(state.loading).toBe(false)
    expect(s.titles.at(-1)).toBe('Example Page')
    expect(s.persisted.at(-1)?.entries[0]).toEqual({
      kind: 'https', url: 'https://example.com/page', title: 'Example Page',
    })
    // Later navigations read native history as-is, and clearHistory runs once.
    element.backFlag = true
    element.dispatchEvent(new Event('did-navigate'))
    expect(s.frame.getSnapshot().canGoBack).toBe(true)
    expect(element.clearHistory).toHaveBeenCalledTimes(1)
  })

  it('re-loading the observed address uses reload, and goBack follows native state', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    const element = s.element()
    element.dispatchEvent(new Event('dom-ready'))
    element.currentUrl = 'https://example.com/'
    element.dispatchEvent(new Event('did-navigate'))
    // History exists after the bootstrap was cleared.
    element.backFlag = true
    element.dispatchEvent(new Event('did-navigate'))
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    expect(element.reload).toHaveBeenCalledTimes(1)
    expect(element.loadURL).toHaveBeenCalledTimes(1)
    s.frame.goBack()
    expect(element.goBack).toHaveBeenCalledTimes(1)
    s.frame.goForward()
    expect(element.goForward).not.toHaveBeenCalled() // forwardFlag is false
  })

  it('ignores ERR_ABORTED and reports real load failures', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    const element = s.element()
    element.dispatchEvent(new Event('dom-ready'))
    const aborted = Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -3 })
    element.dispatchEvent(aborted)
    expect(s.frame.getSnapshot().failed).toBe(false)
    const failed = Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -105 })
    element.dispatchEvent(failed)
    expect(s.frame.getSnapshot().failed).toBe(true)
    expect(s.frame.getSnapshot().loading).toBe(false)
    // A retry re-issues through loadURL (guest still alive).
    s.frame.reload()
    expect(s.frame.getSnapshot().failed).toBe(false)
    expect(element.loadURL).toHaveBeenCalledTimes(2)
  })

  it('a destroyed guest releases its lease; the next command re-acquires', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    const element = s.element()
    element.dispatchEvent(new Event('dom-ready'))
    element.dispatchEvent(new Event('render-process-gone'))
    expect(s.bridge.released).toEqual(['lease-1'])
    expect(s.frame.getSnapshot().reservation).toBeUndefined()
    expect(s.frame.getSnapshot().failed).toBe(true)
    s.frame.reload()
    await settle()
    expect(s.frame.getSnapshot().reservation?.lease).toBe('lease-2')
    mountWhenReady(s)
    const second = s.element()
    second.dispatchEvent(new Event('dom-ready'))
    expect(second.loadURL).toHaveBeenCalledWith('https://example.com/')
  })

  it('a failed acquire surfaces as failed and reload retries', async () => {
    const s = setup()
    vi.mocked(s.bridge.acquire).mockRejectedValueOnce(new Error('boom'))
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    expect(s.frame.getSnapshot().failed).toBe(true)
    s.frame.reload()
    await settle()
    expect(s.frame.getSnapshot().reservation?.lease).toBe('lease-1')
  })

  it('routes approved popup URLs through openRequested while mounted', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    s.bridge.openListeners.get('lease-1')?.('https://popup.example/')
    expect(s.opened).toEqual(['https://popup.example/'])
  })

  it('refreshes a live page title from page-title-updated (SPA navigation)', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    const element = s.element()
    element.dispatchEvent(new Event('dom-ready'))
    element.currentUrl = 'https://example.com/app'
    element.titleText = 'App'
    element.dispatchEvent(new Event('did-navigate'))
    // The SPA retitles without navigating.
    element.titleText = 'App — Inbox (3)'
    element.dispatchEvent(new Event('page-title-updated'))
    expect(s.frame.getSnapshot().target).toEqual({
      kind: 'https', url: 'https://example.com/app', title: 'App — Inbox (3)',
    })
    expect(s.titles.at(-1)).toBe('App — Inbox (3)')
  })

  it('re-submitting an address still in flight re-issues loadURL, not reload', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    const element = s.element()
    element.dispatchEvent(new Event('dom-ready'))
    // The first load has not committed (no did-navigate yet).
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    expect(element.reload).not.toHaveBeenCalled()
    expect(element.loadURL).toHaveBeenCalledTimes(2)
  })

  it('offers the saved checkpoint as restoreTarget without auto-loading', () => {
    const s = setup(browserAddressCheckpoint(
      { kind: 'https', url: 'https://saved.example/', title: 'saved.example' }, 2))
    const state = s.frame.getSnapshot()
    expect(state.restoreTarget?.url).toBe('https://saved.example/')
    expect(state.target).toBeUndefined()
    expect(state.reservation).toBeUndefined()
    expect(s.bridge.acquire).not.toHaveBeenCalled()
  })

  it('dispose releases the lease exactly once and unsubscribes popups', async () => {
    const s = setup()
    s.frame.loadUrl({ kind: 'https', url: 'https://example.com/', title: 'example.com' })
    await settle()
    mountWhenReady(s)
    await s.frame.dispose()
    await s.frame.dispose()
    expect(s.bridge.released).toEqual(['lease-1'])
    expect(s.bridge.openListeners.size).toBe(0)
  })
})

// Structural guard: the decorated fake covers the tag API the frame uses.
function _typeCheck(fake: FakeWebview): WebviewElement {
  return fake
}
void _typeCheck
