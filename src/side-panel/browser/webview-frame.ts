// Desktop carrier: Electron webview navigation and guest lifetime, ported
// from DSH's ElectronWebViewImpl. No React here — the class owns the lease,
// the element (created on mount) and the observable state; the container
// component renders from the snapshot and provides the DOM slot.
//
// Differences from the iframe carrier are inherent to the platform: history
// is Chromium-native (no application-known stack), the address is OBSERVED
// from the guest (real title included), and there is no embedding sandbox to
// toggle — the isolation lives in the main process (browser-guests.ts).

import type {
  DesktopBrowserBridgeSurface,
  DesktopBrowserLeaseId,
  DesktopBrowserReservation,
} from '../../../shared/desktop-bridge'
import { parseBrowserAddress, type BrowserTarget } from './address'
import { browserAddressCheckpoint, currentBrowserTarget, type BrowserNavState } from './navigation'

/** The Electron `<webview>` tag API this carrier uses. */
export interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  getURL(): string
  getTitle(): string
  canGoBack(): boolean
  canGoForward(): boolean
  clearHistory(): void
  goBack(): void
  goForward(): void
  reload(): void
  isLoading(): boolean
}

export interface WebviewFrameState {
  /** Observed (committed) or requested address; undefined before any command. */
  readonly target: BrowserTarget | undefined
  /** Saved address offered before any load. */
  readonly restoreTarget: BrowserTarget | undefined
  readonly loading: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly failed: boolean
  /** The approved reservation; the container mounts the element when set. */
  readonly reservation: DesktopBrowserReservation | undefined
}

interface Options {
  readonly initial: BrowserNavState | undefined
  readonly persist: (state: BrowserNavState) => void
  /** Approved popup URLs (already main-process filtered). */
  readonly openRequested: (url: string) => void
  /** Observed document title, for the tab chip. */
  readonly onTitle: (title: string) => void
  readonly bridge: DesktopBrowserBridgeSurface
  /** Storage account: `cwd:<path>` or `session:<id>`. */
  readonly workspace: string
}

interface NavigationEvent extends Event {
  readonly isMainFrame: boolean
}
interface LoadFailureEvent extends NavigationEvent {
  readonly errorCode: number
}

export class WebviewFrame {
  private readonly listeners = new Set<() => void>()
  private state: WebviewFrameState
  private element: WebviewElement | undefined
  private readonly lifetime = new AbortController()
  private guestLifetime: AbortController | undefined
  private initializing: Promise<void> | undefined
  private ready = false
  private pending: BrowserTarget | undefined
  private revision = 0
  private firstDocument = true
  private checkpoint: BrowserTarget | undefined
  /** Last COMMITTED address; distinguishes a live page from an in-flight
   *  request so re-submitting an address still loading re-issues loadURL. */
  private observedUrl: string | undefined
  private readonly releases = new Set<Promise<void>>()
  private unsubscribeOpen: (() => void) | undefined
  private disposal: Promise<void> | undefined

  constructor(private readonly options: Options) {
    this.checkpoint = currentBrowserTarget(options.initial)
    this.state = {
      target: undefined,
      restoreTarget: this.checkpoint,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      failed: false,
      reservation: undefined,
    }
  }

  getSnapshot = (): WebviewFrameState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** @param target - validated address; the same OBSERVED address reloads. */
  loadUrl(target: BrowserTarget): void {
    if (this.lifetime.signal.aborted) return
    if (this.ready && this.observedUrl === target.url) {
      this.reload()
      return
    }
    this.revision++
    this.pending = target
    this.publish({ ...this.state, target, loading: true, failed: false, restoreTarget: undefined })
    this.persist(target)
    if (this.ready) this.loadPending()
    else this.initialize()
  }

  goBack(): void {
    if (this.state.canGoBack) this.navigate('goBack')
  }

  goForward(): void {
    if (this.state.canGoForward) this.navigate('goForward')
  }

  /** Reload the current page, or retry a failed guest creation. */
  reload(): void {
    if (this.lifetime.signal.aborted) return
    const target = this.state.target ?? this.state.restoreTarget
    if (target === undefined) return
    if (!this.ready || this.state.failed) {
      this.revision++
      this.pending = target
      this.publish({ ...this.state, target, loading: true, failed: false, restoreTarget: undefined })
      if (this.ready) this.loadPending()
      else this.initialize()
    } else this.navigate('reload')
  }

  /**
   * Create and attach the guest element into the container (the container
   * component calls this once the reservation appears in the snapshot).
   */
  mount(container: HTMLElement): void {
    const reservation = this.state.reservation
    if (reservation === undefined || this.element !== undefined) return
    this.guestLifetime = new AbortController()
    const signal = AbortSignal.any([this.lifetime.signal, this.guestLifetime.signal])
    const element = document.createElement('webview') as unknown as WebviewElement
    element.className = 'browser-frame'
    element.dataset.browserFrame = 'webview'
    element.setAttribute('name', reservation.lease)
    element.setAttribute('partition', reservation.partition)
    element.setAttribute('allowpopups', '')
    element.setAttribute('src', `about:blank#${reservation.lease}`)
    this.element = element
    this.unsubscribeOpen = this.options.bridge.onOpenRequested(reservation.lease, (url) => {
      if (this.element === element && !signal.aborted) this.options.openRequested(url)
    })
    signal.addEventListener(
      'abort',
      () => {
        this.unsubscribeOpen?.()
        this.unsubscribeOpen = undefined
      },
      { once: true },
    )
    element.addEventListener(
      'dom-ready',
      () => {
        this.ready = true
        this.observe(this.state.target !== undefined)
        this.loadPending()
      },
      { signal },
    )
    element.addEventListener('did-navigate', () => this.observe(true), { signal })
    element.addEventListener(
      'did-navigate-in-page',
      (event) => {
        if ((event as NavigationEvent).isMainFrame) this.observe(true)
      },
      { signal },
    )
    element.addEventListener(
      'did-start-navigation',
      (event) => {
        if ((event as NavigationEvent).isMainFrame) {
          this.publish({ ...this.state, loading: true, failed: false })
        }
      },
      { signal },
    )
    for (const name of ['did-start-loading', 'did-stop-loading', 'page-title-updated']) {
      element.addEventListener(name, () => this.observe(false), { signal })
    }
    element.addEventListener(
      'did-fail-load',
      (event) => {
        const failure = event as LoadFailureEvent
        // -3 (ERR_ABORTED) is an ordinary superseded navigation.
        if (failure.isMainFrame && failure.errorCode !== -3) {
          this.publish({ ...this.state, loading: false, failed: true })
        }
      },
      { signal },
    )
    for (const name of ['render-process-gone', 'destroyed']) {
      element.addEventListener(
        name,
        () => {
          this.dropGuest()
          this.publish({ ...this.state, loading: false, failed: true })
        },
        { signal },
      )
    }
    container.replaceChildren(element)
  }

  /** Detach the guest element (listeners die with it); the lease survives. */
  unmount(): void {
    this.guestLifetime?.abort()
    this.guestLifetime = undefined
    this.element = undefined
    this.ready = false
    this.firstDocument = true
  }

  /** Tear down the guest and release the lease; repeated calls join. Waits
   *  for in-flight initialization and every pending release, so a closed tab
   *  never leaves an unreleased lease behind. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.lifetime.abort()
    this.pending = undefined
    this.unmount()
    const reservation = this.state.reservation
    this.publish({ ...this.state, reservation: undefined })
    if (reservation !== undefined) this.trackRelease(reservation.lease)
    this.disposal = Promise.allSettled([
      ...this.releases,
      this.initializing ?? Promise.resolve(),
    ]).then(() => undefined)
    return this.disposal
  }

  private publish(next: WebviewFrameState): void {
    this.state = next
    for (const listener of [...this.listeners]) listener()
  }

  private navigate(command: 'goBack' | 'goForward' | 'reload'): void {
    if (this.lifetime.signal.aborted || !this.ready || this.element === undefined) return
    this.revision++
    this.pending = undefined
    this.publish({ ...this.state, loading: true, failed: false })
    try {
      this.element[command]()
    } catch (error) {
      this.commandFailed(error)
    }
  }

  private initialize(): void {
    if (this.initializing !== undefined || this.lifetime.signal.aborted) return
    if (this.state.reservation !== undefined) return
    this.initializing = this.options.bridge
      .acquire(this.options.workspace)
      .then((reservation) => {
        if (this.lifetime.signal.aborted) {
          this.trackRelease(reservation.lease)
          return
        }
        this.publish({ ...this.state, reservation })
      })
      .catch((error: unknown) => {
        console.error('desktop browser: guest acquire failed', error)
        if (!this.lifetime.signal.aborted) {
          this.publish({ ...this.state, loading: false, failed: true })
        }
      })
      .finally(() => {
        this.initializing = undefined
      })
  }

  /** Fire one release, tracked so dispose() can await it. */
  private trackRelease(lease: DesktopBrowserLeaseId): void {
    const released = this.options.bridge
      .release(lease)
      .catch(reportReleaseError)
      .finally(() => {
        this.releases.delete(released)
      })
    this.releases.add(released)
  }

  private loadPending(): void {
    const target = this.pending
    const element = this.element
    if (!this.ready || target === undefined || element === undefined) return
    const revision = this.revision
    this.pending = undefined
    void element.loadURL(target.url).catch((error: unknown) => {
      if (this.element !== element || this.lifetime.signal.aborted || this.revision !== revision) {
        return
      }
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERR_ABORTED') {
        return
      }
      if (!this.state.failed) this.commandFailed(error)
    })
  }

  /** Read the guest's observable state into the snapshot. `committed` marks a
   *  completed navigation, whose URL is authoritative enough to persist; the
   *  uncommitted path still refreshes a live page's title (SPA title changes
   *  arrive as `page-title-updated` with no navigation). */
  private observe(committed: boolean): void {
    const element = this.element
    if (!this.ready || element === undefined || this.lifetime.signal.aborted) return
    try {
      const parsed = committed ? parseBrowserAddress(element.getURL()) : undefined
      if (parsed?.ok && this.firstDocument) {
        // The lease-bearing bootstrap document is not a user history entry.
        element.clearHistory()
        this.firstDocument = false
      }
      let target = this.state.target
      if (parsed?.ok) {
        const observed: BrowserTarget = {
          ...parsed.target,
          title: element.getTitle() || parsed.target.title,
        }
        target = observed
        this.observedUrl = observed.url
        this.options.onTitle(observed.title)
        this.persist(observed)
      } else if (this.observedUrl !== undefined && target !== undefined) {
        // Same committed page, newer title (or same title — a no-op publish).
        const title = element.getTitle() || target.title
        if (title !== target.title) {
          target = { ...target, title }
          this.options.onTitle(title)
          this.persist(target)
        }
      }
      this.publish({
        ...this.state,
        target,
        restoreTarget: undefined,
        loading: this.state.failed ? false : element.isLoading(),
        canGoBack: element.canGoBack(),
        canGoForward: element.canGoForward(),
      })
    } catch (error) {
      this.commandFailed(error)
    }
  }

  private persist(target: BrowserTarget): void {
    if (target.url === this.checkpoint?.url && target.title === this.checkpoint.title) return
    this.checkpoint = target
    this.options.persist(browserAddressCheckpoint(target, this.revision))
  }

  private commandFailed(error: unknown): void {
    console.error('desktop browser operation failed', error)
    if (!this.lifetime.signal.aborted) {
      this.publish({ ...this.state, loading: false, failed: true })
    }
  }

  private dropGuest(): void {
    this.unmount()
    const reservation = this.state.reservation
    if (reservation !== undefined) {
      this.trackRelease(reservation.lease)
      this.publish({ ...this.state, reservation: undefined })
    }
  }
}

/** A failed release is logged, never thrown — teardown must not cascade. */
function reportReleaseError(error: unknown): void {
  console.error('desktop browser: guest release failed', error)
}
