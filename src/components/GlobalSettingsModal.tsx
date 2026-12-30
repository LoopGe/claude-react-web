// Global application settings modal. Edits config.json fields.
// All changes are persisted server-side on Save.

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { getHostCapabilities } from '../host-capabilities'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { IconX } from './icons/ToolIcons'
import { ErrorBoundary } from './ErrorBoundary'
import { Skeleton } from './Skeleton'
import { DEFAULT_MODAL_APPEARANCE, appearanceFromFullConfig, type ModalAppearancePrefs, type FullServerConfig } from '../types/config'
import type { SandboxMode } from '../../shared/sandbox'
import { useT } from '../i18n/useT'
import { ProfilesSettingsTab } from './ProfilesSettingsTab'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { useExitPresence } from '../hooks/useExitPresence'
import { Overlay } from './Overlay'
import { PerformancePanel } from './PerformancePanel'
import { StoragePanel } from './StoragePanel'
import type { PublishedVersions, UpdateActionResult, UpdateInfo } from '../../shared/update-info'
import { SettingsTabNav } from './SettingsTabNav'
import type { SettingsNavGroup } from './SettingsTabNav'
import { CONFIG_FILE_NAME } from './settings/settings-copy'
import { ServerTab } from './settings/global/ServerTab'
import { AppearanceTab } from './settings/global/AppearanceTab'
import { LogsTab } from './settings/global/LogsTab'
import { AboutTab } from './settings/global/AboutTab'

export { AppearanceTab }

// ResetConfigDialog is only opened on demand from inside the settings dialog,
// so load it lazily so the global-settings chunk isn't carrying its weight on
// every open.
const ResetConfigDialog = lazy(() =>
  import('./ResetConfigDialog').then((m) => ({ default: m.ResetConfigDialog })),
)
// ShareTab pulls in the `qrcode` dependency — lazy-load it so that weight
// only lands when the user opens the "Open on phone" tab.
const ShareTab = lazy(() =>
  import('./ShareTab').then((m) => ({ default: m.ShareTab })),
)

type Tab = 'profiles' | 'server' | 'appearance' | 'share' | 'logs' | 'about' | 'performance' | 'storage'

interface Props {
  open?: boolean
  onClose: () => void
  /** Called after config is saved so the parent can refresh its state. */
  onSaved?: () => void
  /** Update-info shared from <App>. Lets the About tab show the same
   *  state the top banner uses, and hitting "Check now" updates both. */
  updateInfo?: UpdateInfo | null
  updateRefreshing?: boolean
  updateError?: string | null
  onRefreshUpdate?: () => void
  /** True while an in-app update (POST /api/update) is running. */
  updating?: boolean
  /** Trigger the in-app update; resolves with the action result. With a
   *  `version` arg it pins that published release (version switcher). */
  onUpdate?: (version?: string) => Promise<UpdateActionResult>
  /** Published-versions list for the About-tab version switcher. */
  versions?: PublishedVersions | null
  /** True while the versions list is fetching. */
  versionsLoading?: boolean
  /** Error from the most recent versions fetch. */
  versionsError?: string | null
  /** Fetch the published-versions list (on demand when the switcher opens). */
  onFetchVersions?: (force?: boolean) => void
  /** Open the read-only What's New dialog for the RUNNING version — the About
   *  tab's "what did this version bring" entry. Owned by <App> (the dialog is
   *  app-level, one instance across all panels). */
  onOpenCurrentReleaseNotes?: () => void
}

export function GlobalSettingsModal({
  open = true,
  onClose,
  onSaved,
  updateInfo,
  updateRefreshing,
  updateError,
  onRefreshUpdate,
  updating,
  onUpdate,
  versions,
  versionsLoading,
  versionsError,
  onFetchVersions,
  onOpenCurrentReleaseNotes,
}: Props) {
  const t = useT('settings')
  const [tab, setTab] = useState<Tab>('profiles')
  const settingsBodyRef = useRef<HTMLDivElement | null>(null)
  const setSettingsBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const settingsBodyRefMerged = useMergedRef(settingsBodyRef, setSettingsBodyOs)
  const settingsContentRef = useRef<HTMLDivElement | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Set by ProfilesSettingsTab when it has dirty cards; called by handleSave
  // so the unified Save also flushes unsaved profile edits.
  const profilesSaveAllRef = useRef<(() => Promise<void>) | null>(null)

  // — Server tab state (Limits + Permissions) ?
  const [maxUploadBytes, setMaxUploadBytes] = useState(0)
  const [historyCap, setHistoryCap] = useState(500)
  const [maxGroupPanels, setMaxGroupPanels] = useState(3)
  const [workingStuckMs, setWorkingStuckMs] = useState(0)
  const [sandboxMode, setSandboxMode] = useState<SandboxMode>('workspace-write')

  // — Appearance tab state ?
  // Display / behaviour defaults for every session, staged as one object.
  // Sessions without an explicit per-session override inherit these. Sent as
  // literal booleans — never `|| null`, which PUT /config would treat as
  // "delete key". Initialized from /config/full via `appearanceFromFullConfig`
  // (which preserves explicit `false`); patched field-by-field through
  // `patchAppearance`, which merges a Partial so an edit to one field never
  // clobbers the others.
  // Clone: never hand the shared module constant to a state setter.
  const [appearance, setAppearance] = useState<ModalAppearancePrefs>(() => ({ ...DEFAULT_MODAL_APPEARANCE }))
  // useCallback so onPatch has stable identity across re-renders — a future
  // React.memo on AppearanceTab would then skip re-renders driven by unrelated
  // modal state changes. The merge preserves every non-patched field.
  const patchAppearance = useCallback((patch: Partial<ModalAppearancePrefs>) => {
    setAppearance((prev) => ({ ...prev, ...patch }))
  }, [])

  // — About tab state ?
  // The registry URL is editable from the About tab. Empty string =
  // feature disabled (matches server-side semantics in
  // applyParsedConfig — empty trims to '' and the checker treats that
  // as `{ disabled: true }`).
  const [updateCheckRegistry, setUpdateCheckRegistry] = useState('')

  const [showResetConfig, setShowResetConfig] = useState(false)
  const resetConfigPresence = useExitPresence(showResetConfig)

  // Load full config on mount
  useEffect(() => {
    const ac = new AbortController()
    ;(async () => {
      try {
        const cfg = await api.get<FullServerConfig>('/config/full', { signal: ac.signal })
        setMaxUploadBytes(cfg.maxUploadBytes ?? 0)
        setHistoryCap(cfg.historyCap ?? 500)
        setMaxGroupPanels(cfg.maxGroupPanels ?? 3)
        setWorkingStuckMs(cfg.workingStuckMs ?? 0)
        setUpdateCheckRegistry(cfg.updateCheckRegistry ?? '')
        setSandboxMode(cfg.sandbox?.mode ?? 'workspace-write')
        setAppearance(appearanceFromFullConfig(cfg))
      } catch (e) {
        if ((e as Error).name !== 'AbortError') setErr((e as Error).message)
      } finally {
        setLoading(false)
      }
    })()
    return () => { ac.abort() }
  }, [])

  const handleSave = async () => {
    setSaving(true)
    setErr(null)
    try {
      // Flush any dirty profile cards first so the unified Save covers them.
      if (profilesSaveAllRef.current) {
        await profilesSaveAllRef.current()
      }
      const updates: Record<string, unknown> = {
        maxUploadBytes: maxUploadBytes > 0 ? maxUploadBytes : null,
        historyCap: historyCap > 0 ? historyCap : null,
        maxGroupPanels,
        workingStuckMs,
        'sandbox.mode': sandboxMode,
        // Empty / whitespace clears the override (server treats that as
        // "feature disabled"). PUT /config translates null/'' to a key
        // delete, so the next reload reverts to the default empty
        // string.
        updateCheckRegistry: updateCheckRegistry.trim() || null,
        // The staged appearance slice — exhaustive by construction: its type
        // (ModalAppearancePrefs) and loader only ever contain the six fields
        // this modal owns (four behaviour defaults + interface language).
        // The four display presets live in the header Theme
        // popover and are deliberately absent, so echoing a mount-time copy
        // cannot undo a parallel change. Literal `false` is sent explicitly
        // (PUT /config treats null/'' as "delete key", so `false` must persist
        // a real OFF default).
        ...appearance,
      }
      await api.put('/config', updates)
      onSaved?.()
      onClose()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const caps = getHostCapabilities()
  // Two-level nav (see SettingsTabNav): group pills over leaf tabs. The tab
  // state stays a flat leaf key; grouping is purely presentational.
  const tabGroups: SettingsNavGroup<Tab>[] = [
    {
      key: 'general',
      label: t('tab.general'),
      tabs: [
        { key: 'profiles', label: t('tab.profiles') },
        { key: 'server', label: t('tab.server') },
        { key: 'appearance', label: t('tab.appearance') },
      ],
    },
    {
      key: 'system',
      label: t('tab.system'),
      tabs: [
        // Logs and About lead the group so a System pill click (the normal
        // path here) lands on a free render — "Open on phone" last, since
        // mounting ShareTab fires GET /access-info plus the lazy qrcode
        // chunk nobody asked for.
        { key: 'logs', label: t('tab.logs') },
        { key: 'about', label: t('tab.about') },
        // Server-wide metrics (fetches GET /metrics on mount), so it sits
        // after the free-render leaves.
        { key: 'performance', label: t('tab.performance') },
        // Read-only conversation storage scan (fetches GET /storage-stats on
        // mount), likewise after the free-render leaves.
        { key: 'storage', label: t('tab.storage') },
        // "Open on phone" shares a LAN URL — meaningless on the desktop build,
        // which has no reachable HTTP origin.
        ...(caps.lanSharing ? [{ key: 'share' as const, label: t('tab.openOnPhone') }] : []),
      ],
    },
  ]

  const heightAnimationKey = [
    tab,
    loading,
    err ?? '',
    updateInfo?.latest ?? '',
    updateError ?? '',
  ].join('|')
  const measureSettingsBodyHeight = useCallback(() => {
    const body = settingsBodyRef.current
    const content = settingsContentRef.current
    if (!body || !content) return null
    const modal = body.closest('.global-settings-modal') as HTMLElement | null
    const footer = modal?.querySelector('.modal-footer') as HTMLElement | null
    const availableModalHeight = modal?.parentElement?.clientHeight ? modal.parentElement.clientHeight * 0.84 : Number.POSITIVE_INFINITY
    const availableBodyHeight = Math.max(0, availableModalHeight - body.offsetTop - (footer?.offsetHeight ?? 0))
    const bodyStyle = window.getComputedStyle(body)
    const bodyVerticalPadding = parseFloat(bodyStyle.paddingTop) + parseFloat(bodyStyle.paddingBottom)
    const contentHeight = content.scrollHeight + bodyVerticalPadding
    return Math.min(contentHeight, availableBodyHeight || contentHeight)
  }, [])
  const { captureHeight: captureSettingsBodyHeight } = useAutoHeightTransition(settingsBodyRef, heightAnimationKey, {
    measureTargetHeight: measureSettingsBodyHeight,
    observe: settingsContentRef,
  })
  const switchTab = useCallback((nextTab: Tab) => {
    if (nextTab === tab) return
    captureSettingsBodyHeight()
    setTab(nextTab)
  }, [captureSettingsBodyHeight, tab])

  return (
    <Overlay
      variant="globalSettings"
      ariaLabel={t('global.title')}
      open={open}
      onClose={onClose}
      // The card carries `inert` while closed (it stays mounted through the
      // exit animation); `inertOnExit` applies the same flag for that window.
      inertOnExit
    >
        <div className="modal-header">
          <h3>{t('global.title')}</h3>
          <button className="btn btn-sm" onClick={onClose} aria-label={t('action.close')}><IconX size={14} /></button>
        </div>

        {/* Tab bar — two-level nav (group pills over leaf tabs). */}
        <SettingsTabNav groups={tabGroups} active={tab} onSelect={switchTab} />

        {err && <div className="modal-error">{err}</div>}

        <div ref={settingsBodyRefMerged} className="global-settings-body">
          <div ref={settingsContentRef} className="global-settings-body-content" data-animate={tab}>
          {/* Contain a crashed tab inside the modal body — the header and the
              tab nav stay alive so the user can simply switch away. resetKey
              per tab gives a clean retry on tab change. */}
          <ErrorBoundary resetKey={tab}>
          {loading ? (
            <div className="settings-loading">{t('state.loading')}</div>
          ) : (
            <>
              {tab === 'profiles' && (
                <ProfilesSettingsTab saveAllRef={profilesSaveAllRef} />
              )}
              {tab === 'server' && (
                <ServerTab
                  maxUploadBytes={maxUploadBytes}
                  historyCap={historyCap}
                  workingStuckMs={workingStuckMs}
                  sandboxMode={sandboxMode}
                  onMaxUploadBytesChange={setMaxUploadBytes}
                  onHistoryCapChange={setHistoryCap}
                  onWorkingStuckMsChange={setWorkingStuckMs}
                  onSandboxModeChange={setSandboxMode}
                />
              )}
              {tab === 'appearance' && (
                <AppearanceTab
                  values={appearance}
                  onPatch={patchAppearance}
                />
              )}
              {tab === 'share' && (
                <Suspense fallback={<Skeleton className="lazy-tab-loading" />}>
                  <ShareTab />
                </Suspense>
              )}
              {tab === 'logs' && <LogsTab />}
              {tab === 'performance' && <PerformancePanel />}
              {tab === 'storage' && <StoragePanel />}
              {tab === 'about' && (
                <AboutTab
                  info={updateInfo ?? null}
                  refreshing={!!updateRefreshing}
                  error={updateError ?? null}
                  onRefresh={onRefreshUpdate}
                  registry={updateCheckRegistry}
                  onRegistryChange={setUpdateCheckRegistry}
                  updating={!!updating}
                  onUpdate={onUpdate}
                  versions={versions ?? null}
                  versionsLoading={!!versionsLoading}
                  versionsError={versionsError ?? null}
                  onFetchVersions={onFetchVersions}
                  onOpenCurrentReleaseNotes={onOpenCurrentReleaseNotes}
                  onOpenResetConfig={() => setShowResetConfig(true)}
                  selfUpdate={caps.npxSelfUpdate}
                />
              )}
            </>
          )}
          </ErrorBoundary>
          </div>
        </div>

        <div className="modal-footer">
          <span className="hint">{t('global.footer.saved', { file: CONFIG_FILE_NAME })}</span>
          <div className="u-flex u-gap-2">
            <button className="btn" onClick={onClose}>{t('action.cancel')}</button>
            <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
              {saving ? t('profiles.saving') : t('action.save')}
            </button>
          </div>
        </div>

        {resetConfigPresence.shouldRender && (
          <Suspense fallback={null}>
            <ResetConfigDialog open={showResetConfig} onClose={() => setShowResetConfig(false)} />
          </Suspense>
        )}
    </Overlay>
  )
}
