// Webview container: renders the shared chrome from a WebviewFrame's
// observable state and gives the frame a DOM slot for its guest element.
// Only chosen when desktopBrowserSurface() exists (Electron host).

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ResourceTab } from '../../resources/tab-store'
import { parseBrowserAddress, type BrowserAddressFailure } from './address'
import { BrowserChrome } from './BrowserChrome'
import { loadBrowserTabState, saveBrowserTabState } from './state-store'
import { setBrowserTabTitle } from './tab-titles'
import { WebviewFrame, type WebviewFrameState } from './webview-frame'
import type { DesktopBrowserBridgeSurface } from '../../../shared/desktop-bridge'

export interface WebviewBrowserBodyProps {
  tab: ResourceTab
  /** Storage account for the guest partition: `cwd:<path>` / `session:<id>`. */
  workspace: string
  /** Approved popup URL → open a new browser tab (never a native window). */
  onOpenLink: (url: string) => void
  /** Explicit open-tab address; loads immediately (a saved record never does). */
  initialUrl?: string
  bridge: DesktopBrowserBridgeSurface
}

export function WebviewBrowserBody({ tab, workspace, onOpenLink, initialUrl, bridge }: WebviewBrowserBodyProps) {
  const [frame] = useState(
    () =>
      new WebviewFrame({
        initial: loadBrowserTabState(tab.id),
        persist: (state) => saveBrowserTabState(tab.id, state),
        openRequested: onOpenLink,
        onTitle: (title) => setBrowserTabTitle(tab.address, title),
        bridge,
        workspace,
      }),
  )
  const state: WebviewFrameState = useSyncExternalStore(frame.subscribe, frame.getSnapshot)
  const [failure, setFailure] = useState<BrowserAddressFailure | null>(null)
  const [addressRevision, setAddressRevision] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const startedRef = useRef(false)
  const lastUrlRef = useRef<string | undefined>(undefined)

  // Tab teardown destroys the guest and frees the lease.
  useEffect(() => () => void frame.dispose(), [frame])

  // The guest element exists only while a reservation does; re-mount after a
  // dropped guest follows the next reservation automatically.
  useEffect(() => {
    const container = containerRef.current
    if (state.reservation === undefined || container === null) return
    frame.mount(container)
    return () => frame.unmount()
  }, [frame, state.reservation])

  // Observed address changes reset the chrome's draft.
  useEffect(() => {
    const url = state.target?.url
    if (url !== lastUrlRef.current) {
      lastUrlRef.current = url
      setAddressRevision((revision) => revision + 1)
    }
  }, [state.target?.url])

  const loadUrl = (value: string) => {
    const parsed = parseBrowserAddress(value, window.location.origin)
    if (!parsed.ok) {
      setFailure(parsed.reason)
      return
    }
    setFailure(null)
    setAddressRevision((revision) => revision + 1)
    frame.loadUrl(parsed.target)
  }

  // An explicit open-tab address loads once; a saved record only offers.
  useEffect(() => {
    if (startedRef.current || initialUrl === undefined) return
    startedRef.current = true
    loadUrl(initialUrl)
    // loadUrl is stable enough here: the effect runs once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUrl])

  return (
    <BrowserChrome
      target={state.target}
      restoreTarget={state.restoreTarget}
      loading={state.loading}
      canGoBack={state.canGoBack}
      canGoForward={state.canGoForward}
      addressUnknown={false}
      loadFailed={state.failed}
      sandboxEnabled={undefined}
      failure={failure}
      addressRevision={addressRevision}
      onSubmitAddress={loadUrl}
      onRestore={() => frame.reload()}
      onBack={() => frame.goBack()}
      onForward={() => frame.goForward()}
      onReload={() => frame.reload()}
      hasContent={state.reservation !== undefined}
    >
      {state.reservation !== undefined && (
        <div ref={containerRef} className="browser-webview-host" />
      )}
    </BrowserChrome>
  )
}
