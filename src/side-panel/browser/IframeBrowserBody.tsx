// Iframe container: the web carrier's navigation model (the application-known
// history + revision load machine) driving the shared chrome. This is the
// Phase 2 BrowserBody logic, extracted so the webview carrier can share the
// chrome without inheriting iframe semantics.

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ResourceTab } from '../../resources/tab-store'
import { parseBrowserAddress, type BrowserAddressFailure } from './address'
import { BrowserChrome } from './BrowserChrome'
import { BrowserNavigation, currentBrowserTarget, type BrowserNavState } from './navigation'
import { IframeCarrier, type CarrierRequest } from './IframeCarrier'
import { loadBrowserTabState, saveBrowserTabState } from './state-store'
import { setBrowserTabTitle } from './tab-titles'

export function IframeBrowserBody({ tab, initialUrl }: { tab: ResourceTab; initialUrl?: string }) {
  // Lazy state initializer, not a ref: the saved record is read exactly once
  // per mounted tab, and the instance identity is stable across renders.
  const [nav] = useState(() => new BrowserNavigation(loadBrowserTabState(tab.id)))
  const [navState, setNavState] = useState<BrowserNavState>(nav.snapshot)
  const [request, setRequest] = useState<CarrierRequest | null>(null)
  const [sandboxed, setSandboxed] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [failure, setFailure] = useState<BrowserAddressFailure | null>(null)
  const [addressRevision, setAddressRevision] = useState(0)

  const currentTarget = currentBrowserTarget(navState)

  const command = (run: () => BrowserNavState['request']) => {
    setFailure(null)
    const next = run()
    if (next === undefined) return
    setLoadFailed(false)
    setRequest({ revision: next.revision, target: next.target })
    setAddressRevision((revision) => revision + 1)
    setNavState(nav.snapshot)
    saveBrowserTabState(tab.id, nav.snapshot)
  }

  const loadUrl = useCallback(
    (value: string) => {
      const parsed = parseBrowserAddress(value, window.location.origin)
      if (!parsed.ok) {
        setFailure(parsed.reason)
        return
      }
      // Re-submitting the current address reloads it instead of stacking a
      // duplicate history entry.
      command(() =>
        currentBrowserTarget(nav.snapshot)?.url === parsed.target.url
          ? nav.reload()
          : nav.navigate(parsed.target),
      )
    },
    // `command` closes over stable setters plus the per-mount nav/tab, so a
    // stale first-render copy behaves identically.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nav, tab.id],
  )

  // An explicit open-tab address loads once; a saved record only offers.
  const startedRef = useRef(false)
  useEffect(() => {
    if (startedRef.current || initialUrl === undefined) return
    startedRef.current = true
    loadUrl(initialUrl)
  }, [initialUrl, loadUrl])

  // Stable identities: the carrier attaches/detaches its listeners on every
  // identity change, and an inline pair would churn them on each render.
  const handleLoaded = useCallback(
    (revision: number) => {
      nav.frameLoaded(revision)
      setNavState(nav.snapshot)
      saveBrowserTabState(tab.id, nav.snapshot)
    },
    [nav, tab.id],
  )
  const handleFailed = useCallback(
    (revision: number) => {
      if (nav.snapshot.request?.revision !== revision) return
      setLoadFailed(true)
    },
    [nav],
  )

  // The web carrier cannot read a cross-origin title; the hostname names the
  // chip until a carrier that can observe one (desktop) reports better.
  useEffect(() => {
    setBrowserTabTitle(tab.address, currentTarget?.title ?? '')
  }, [tab.address, currentTarget?.title])

  return (
    <BrowserChrome
      target={currentTarget}
      restoreTarget={request === null ? currentTarget : undefined}
      loading={request !== null && navState.navigation.status === 'loading' && !loadFailed}
      canGoBack={BrowserNavigation.canGoBack(navState)}
      canGoForward={BrowserNavigation.canGoForward(navState)}
      addressUnknown={navState.navigation.status === 'unknown'}
      loadFailed={loadFailed}
      sandboxEnabled={sandboxed}
      failure={failure}
      addressRevision={addressRevision}
      onSubmitAddress={loadUrl}
      onRestore={() => {
        if (currentTarget !== undefined) loadUrl(currentTarget.url)
      }}
      onBack={() => command(() => nav.back())}
      onForward={() => command(() => nav.forward())}
      onReload={() => command(() => nav.reload())}
      onToggleSandbox={() => {
        setSandboxed(!sandboxed)
        // Re-issue the current load so the new policy applies immediately.
        if (request !== null) command(() => nav.reload())
      }}
      hasContent={request !== null}
    >
      {request !== null && (
        <IframeCarrier
          request={request}
          sandboxed={sandboxed}
          onLoaded={handleLoaded}
          onFailed={handleFailed}
        />
      )}
    </BrowserChrome>
  )
}
