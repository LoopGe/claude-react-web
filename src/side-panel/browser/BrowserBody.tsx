// Browser tab chrome: toolbar, address bar, restore card, and load state.
//
// One BrowserBody instance per open browser tab, kept mounted by the dock
// (hidden, not unmounted, while another tab shows) so the page survives tab
// switches. Navigation is the carrier-neutral BrowserNavigation state machine;
// the active load request selects what the content area shows — an iframe for
// a live request, a Restore card when a saved record exists but nothing was
// requested yet (a saved address never auto-loads), an empty hint otherwise.

import { useCallback, useEffect, useState, type SyntheticEvent } from 'react'
import type { ResourceTab } from '../../resources/tab-store'
import { parseBrowserAddress, type BrowserAddressFailure } from './address'
import {
  BrowserNavigation,
  currentBrowserTarget,
  type BrowserNavState,
} from './navigation'
import { IframeCarrier, type CarrierRequest } from './IframeCarrier'
import { loadBrowserTabState, saveBrowserTabState } from './state-store'
import { setBrowserTabTitle } from './tab-titles'
import { SideCard } from '../SideCard'
import {
  IconChevronLeft,
  IconChevronRight,
  IconCornerDownLeft,
  IconExternalLink,
  IconRefresh,
  IconShield,
} from '../../components/icons/ToolIcons'
import { useT } from '../../i18n/useT'

export function BrowserBody({ tab }: { tab: ResourceTab }) {
  const t = useT('chat')
  // Lazy state initializer, not a ref: the saved record is read exactly once
  // per mounted tab, and the instance identity is stable across renders.
  const [nav] = useState(() => new BrowserNavigation(loadBrowserTabState(tab.id)))
  const [navState, setNavState] = useState<BrowserNavState>(nav.snapshot)
  const [request, setRequest] = useState<CarrierRequest | null>(null)
  const [sandboxed, setSandboxed] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [failure, setFailure] = useState<BrowserAddressFailure | null>(null)
  const [addressRevision, setAddressRevision] = useState(0)
  const [draftEdit, setDraftEdit] = useState<{ revision: number; value: string } | null>(null)

  const currentTarget = currentBrowserTarget(navState)
  const currentUrl = currentTarget?.url

  const publish = () => {
    setNavState(nav.snapshot)
    saveBrowserTabState(tab.id, nav.snapshot)
  }

  const command = (run: () => BrowserNavState['request']) => {
    setFailure(null)
    const next = run()
    if (next === undefined) return
    setLoadFailed(false)
    setRequest({ revision: next.revision, target: next.target })
    setAddressRevision((revision) => revision + 1)
    publish()
  }

  const loadUrl = (value: string) => {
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
  }

  const draft =
    draftEdit !== null && draftEdit.revision === addressRevision
      ? draftEdit.value
      : (currentUrl ?? '')
  const addressUnknown = navState.navigation.status === 'unknown'

  const onSubmit = (event: SyntheticEvent) => {
    event.preventDefault()
    loadUrl(draft)
  }

  const goBack = () => command(() => nav.back())
  const goForward = () => command(() => nav.forward())
  const reload = () => command(() => nav.reload())
  const toggleSandbox = () => {
    setSandboxed(!sandboxed)
    // Re-issue the current load so the new policy applies immediately.
    if (request !== null) command(() => nav.reload())
  }
  const openExternal = () => {
    if (currentUrl !== undefined) window.open(currentUrl, '_blank', 'noopener,noreferrer')
  }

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

  const loading = request !== null && navState.navigation.status === 'loading' && !loadFailed

  return (
    <div className="browser-body">
      <form className="browser-toolbar" onSubmit={onSubmit}>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.back')}
          title={t('sidePanel.browser.back')}
          disabled={addressUnknown || !BrowserNavigation.canGoBack(navState)}
          onClick={goBack}
        >
          <IconChevronLeft />
        </button>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.forward')}
          title={t('sidePanel.browser.forward')}
          disabled={addressUnknown || !BrowserNavigation.canGoForward(navState)}
          onClick={goForward}
        >
          <IconChevronRight />
        </button>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.reload')}
          title={t('sidePanel.browser.reload')}
          disabled={currentTarget === undefined}
          onClick={reload}
        >
          <IconRefresh />
        </button>
        <div className="browser-address-box">
          <input
            className={`input browser-address${addressUnknown ? ' browser-address-unknown' : ''}`}
            value={draft}
            aria-label={t('sidePanel.browser.addressAria')}
            placeholder={t('sidePanel.browser.addressPlaceholder')}
            spellCheck={false}
            onChange={(event) =>
              setDraftEdit({ revision: addressRevision, value: event.currentTarget.value })
            }
          />
          {addressUnknown && (
            <span className="browser-address-changed">{t('sidePanel.browser.addressChanged')}</span>
          )}
          <button
            type="submit"
            className="btn btn-icon-sm"
            aria-label={t('sidePanel.browser.go')}
            title={t('sidePanel.browser.go')}
          >
            <IconCornerDownLeft />
          </button>
        </div>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.openExternal')}
          title={t('sidePanel.browser.openExternal')}
          disabled={addressUnknown || currentUrl === undefined}
          onClick={openExternal}
        >
          <IconExternalLink />
        </button>
        <button
          type="button"
          className={`btn btn-icon-sm${sandboxed ? '' : ' browser-sandbox-off'}`}
          aria-label={t(
            sandboxed ? 'sidePanel.browser.sandboxDisable' : 'sidePanel.browser.sandboxEnable',
          )}
          title={t(
            sandboxed ? 'sidePanel.browser.sandboxDisable' : 'sidePanel.browser.sandboxEnable',
          )}
          aria-pressed={!sandboxed}
          onClick={toggleSandbox}
        >
          <IconShield />
        </button>
      </form>
      {!sandboxed && (
        <div className="browser-sandbox-warning" role="status">
          {t('sidePanel.browser.sandboxWarning')}
        </div>
      )}
      {failure !== null && (
        <div className="browser-failure" role="alert">
          {t(`sidePanel.browser.error.${failure}`)}
        </div>
      )}
      {loadFailed && (
        <div className="browser-failure" role="status">
          {t('sidePanel.browser.loadFailed')}
        </div>
      )}
      <div className="browser-content" aria-busy={loading}>
        {request !== null && (
          <IframeCarrier
            request={request}
            sandboxed={sandboxed}
            onLoaded={handleLoaded}
            onFailed={handleFailed}
          />
        )}
        {request === null && currentTarget !== undefined && (
          <div className="browser-restore">
            <SideCard title={t('sidePanel.browser.restoreLabel')}>
              <p className="browser-restore-title">{currentTarget.title}</p>
              <p className="browser-restore-url">{currentTarget.url}</p>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => loadUrl(currentTarget.url)}
              >
                {t('sidePanel.browser.restoreAction')}
              </button>
            </SideCard>
          </div>
        )}
        {request === null && currentTarget === undefined && (
          <div className="browser-empty">{t('sidePanel.browser.empty')}</div>
        )}
      </div>
      {addressUnknown && <p className="browser-limit">{t('sidePanel.browser.addressUnknown')}</p>}
    </div>
  )
}
