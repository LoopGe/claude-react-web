// Presentational chrome shared by both browser carriers: toolbar, address
// bar, notices, restore card, empty state. The containers (iframe / webview)
// own their navigation models and hand this component a view-model; nothing
// here knows which carrier is underneath.

import { useState, type ReactNode, type SyntheticEvent } from 'react'
import type { BrowserAddressFailure } from './address'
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

/** What one carrier tells the chrome about itself. */
export interface BrowserChromeModel {
  /** Current address (requested or observed), or undefined before any load. */
  target: { readonly url: string; readonly title: string } | undefined
  /** Saved address offered before any load — a saved address never auto-loads. */
  restoreTarget: { readonly url: string; readonly title: string } | undefined
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  /** The page went somewhere the carrier cannot read (iframe only). */
  addressUnknown: boolean
  /** A controlled load failed (transient until the next command). */
  loadFailed: boolean
  /** Sandbox toggle state; undefined hides the control (webview carrier). */
  sandboxEnabled: boolean | undefined
  /** Address-bar parse refusal, transient until the next command. */
  failure: BrowserAddressFailure | null
  /** Bumped by the container on every navigation change; resets the draft. */
  addressRevision: number
  onSubmitAddress: (value: string) => void
  onRestore: () => void
  onBack: () => void
  onForward: () => void
  onReload: () => void
  /** Absent when the carrier exposes no sandbox control (webview). */
  onToggleSandbox?: () => void
  /** Whether the carrier has live content; when false the restore card or the
   *  empty hint shows instead (children sniffing cannot see `false`). */
  hasContent: boolean
  /** The carrier element, rendered in the content area. */
  children: ReactNode
}

export function BrowserChrome(model: BrowserChromeModel) {
  const t = useT('chat')
  const {
    target,
    restoreTarget,
    loading,
    canGoBack,
    canGoForward,
    addressUnknown,
    loadFailed,
    sandboxEnabled,
    failure,
    addressRevision,
    onSubmitAddress,
    onRestore,
    onBack,
    onForward,
    onReload,
    onToggleSandbox,
    hasContent,
    children,
  } = model
  const currentUrl = target?.url
  const [draftEdit, setDraftEdit] = useState<{ revision: number; value: string } | null>(null)
  const draft =
    draftEdit !== null && draftEdit.revision === addressRevision
      ? draftEdit.value
      : (currentUrl ?? '')

  const onSubmit = (event: SyntheticEvent) => {
    event.preventDefault()
    onSubmitAddress(draft)
  }
  const openExternal = () => {
    if (currentUrl !== undefined) window.open(currentUrl, '_blank', 'noopener,noreferrer')
  }

  return (
    <div className="browser-body">
      <form className="browser-toolbar" onSubmit={onSubmit}>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.back')}
          title={t('sidePanel.browser.back')}
          disabled={addressUnknown || !canGoBack}
          onClick={onBack}
        >
          <IconChevronLeft />
        </button>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.forward')}
          title={t('sidePanel.browser.forward')}
          disabled={addressUnknown || !canGoForward}
          onClick={onForward}
        >
          <IconChevronRight />
        </button>
        <button
          type="button"
          className="btn btn-icon-sm"
          aria-label={t('sidePanel.browser.reload')}
          title={t('sidePanel.browser.reload')}
          disabled={target === undefined && restoreTarget === undefined}
          onClick={onReload}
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
        {sandboxEnabled !== undefined && (
          <button
            type="button"
            className={`btn btn-icon-sm${sandboxEnabled ? '' : ' browser-sandbox-off'}`}
            aria-label={t(
              sandboxEnabled ? 'sidePanel.browser.sandboxDisable' : 'sidePanel.browser.sandboxEnable',
            )}
            title={t(
              sandboxEnabled ? 'sidePanel.browser.sandboxDisable' : 'sidePanel.browser.sandboxEnable',
            )}
            aria-pressed={!sandboxEnabled}
            onClick={() => onToggleSandbox?.()}
          >
            <IconShield />
          </button>
        )}
      </form>
      {sandboxEnabled === false && (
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
        {children}
        {!hasContent && restoreTarget !== undefined && (
          <div className="browser-restore">
            <SideCard title={t('sidePanel.browser.restoreLabel')}>
              <p className="browser-restore-title">{restoreTarget.title}</p>
              <p className="browser-restore-url">{restoreTarget.url}</p>
              <button type="button" className="btn btn-sm btn-primary" onClick={onRestore}>
                {t('sidePanel.browser.restoreAction')}
              </button>
            </SideCard>
          </div>
        )}
        {!hasContent && restoreTarget === undefined && (
          <div className="browser-empty">{t('sidePanel.browser.empty')}</div>
        )}
      </div>
      {addressUnknown && <p className="browser-limit">{t('sidePanel.browser.addressUnknown')}</p>}
    </div>
  )
}
