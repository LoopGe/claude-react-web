// Global application settings modal. Edits config.json fields.
// All changes are persisted server-side on Save.

import { cloneElement, isValidElement, lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { getHostCapabilities } from '../host-capabilities'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { IconX, IconCheck, IconChevronDown, IconRefresh } from './icons/ToolIcons'
import { ErrorBoundary } from './ErrorBoundary'
import { Skeleton } from './Skeleton'
import { HoverHint } from './HoverHint'
import { buildUpgradeCommand } from '../utils/upgrade-command'
import { DEFAULT_MODAL_APPEARANCE, appearanceFromFullConfig, type ModalAppearancePrefs, type FullServerConfig } from '../types/config'
import type { SandboxMode } from '../../shared/sandbox'
import { AUTO_LOCALE_PREFERENCE, LOCALE_DEFINITIONS, isLocalePreference } from '../../shared/i18n/locales'
import { useT } from '../i18n/useT'
import { ProfilesSettingsTab } from './ProfilesSettingsTab'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { useToast } from '../hooks/useToast'
import { useExitPresence } from '../hooks/useExitPresence'
import { TRANSCRIPT_DETAIL_MODES } from '../../shared/transcript-detail'
import { TRANSCRIPT_DETAIL_LABEL_KEYS } from './transcript-detail-labels'
import { Segmented } from './Segmented'
import { Switch } from './Switch'
import { SettingsRow } from './SettingsRow'
import { DaemonSection } from './settings/DaemonSection'
import { Overlay } from './Overlay'
import { PerformancePanel } from './PerformancePanel'
import type { PublishedVersions, UpdateActionResult, UpdateInfo } from '../../shared/update-info'
import { isStableVersion, isUpdateNagNeeded, isVersionNewer } from '../../shared/update-info'
import { reportUpdateResult } from '../utils/update-action'
import { formatError } from '../utils/format-error'
import { formatRelativeFromMs } from '../utils/format'
import { SettingsTabNav } from './SettingsTabNav'
import type { SettingsNavGroup } from './SettingsTabNav'
import { CLAUDE_REACT_WEB_NAME, CONFIG_FILE_NAME, LOG_LEVEL_ENV, LOG_SCOPES_ENV, NPM_REGISTRY_URL } from './settings/settings-copy'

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

type Tab = 'profiles' | 'server' | 'appearance' | 'share' | 'logs' | 'about' | 'performance'

type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace'

interface LogConfig {
  level: LogLevel
  scopes: string[] | null
  availableLevels: readonly LogLevel[]
}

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

// ── Tab contents ─────────────────────────────────────────────────

// Raw config values for the two "unit" fields are bytes / milliseconds, but a
// human edits them in MB / minutes. Rounding only affects a value the user
// actually touches — untouched values are written back verbatim by the Save
// handler, so nothing is lost just by opening the modal.
const MB = 1024 * 1024
const MIN_MS = 60 * 1000

function ServerTab({
  maxUploadBytes, historyCap, workingStuckMs, sandboxMode,
  onMaxUploadBytesChange, onHistoryCapChange,
  onWorkingStuckMsChange, onSandboxModeChange,
}: {
  maxUploadBytes: number
  historyCap: number
  workingStuckMs: number
  sandboxMode: SandboxMode
  onMaxUploadBytesChange: (v: number) => void
  onHistoryCapChange: (v: number) => void
  onWorkingStuckMsChange: (v: number) => void
  onSandboxModeChange: (v: SandboxMode) => void
}) {
  const uploadMb = Math.round(maxUploadBytes / MB)
  const stuckMin = Math.round(workingStuckMs / MIN_MS)
  const t = useT('settings')

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.server.limits')}</h4>
          <span className="settings-group-desc">{t('global.server.limitsDesc')}</span>
        </div>
        <SettingsRow
          title={t('global.server.maxUploadTitle')}
          hint={t('global.server.maxUploadHint')}
        >
          <Stepper
            ariaLabel={t('global.server.maxUploadAria')}
            value={uploadMb}
            min={0}
            step={1}
            suffix="MB"
            onChange={(mb) => onMaxUploadBytesChange(mb * MB)}
          />
        </SettingsRow>
        <SettingsRow
          title={t('global.server.historyTitle')}
          hint={t('global.server.historyHint')}
        >
          <Stepper
            ariaLabel={t('global.server.historyTitle')}
            value={historyCap}
            min={1}
            step={100}
            onChange={onHistoryCapChange}
          />
        </SettingsRow>
        <SettingsRow
          title={t('global.server.stuckTitle')}
          hint={workingStuckMs > 0
            ? t('global.server.stuckHintOn', { min: stuckMin })
            : t('global.server.stuckHintOff')}
        >
          <Stepper
            ariaLabel={t('global.server.stuckAria')}
            value={stuckMin}
            min={0}
            step={5}
            suffix="min"
            onChange={(min) => onWorkingStuckMsChange(min * MIN_MS)}
          />
        </SettingsRow>
        {/* No "Max group panels" row: the main area shows one session at a
            time and groups are unbounded, so `maxGroupPanels` has no effect.
            The loaded value still round-trips on Save so an older build
            reading the same config.json keeps its setting. */}
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.server.sandboxGroup')}</h4>
          <span className="settings-group-desc">{t('global.server.sandboxDesc')}</span>
        </div>
        <SettingsRow
          title={t('global.server.sandboxTitle')}
          hint={t('global.server.sandboxHint')}
        >
          <select
            className="select"
            aria-label={t('global.server.sandboxTitle')}
            value={sandboxMode}
            onChange={(e) => onSandboxModeChange(e.target.value as SandboxMode)}
          >
            <option value="off">{t('global.server.sandboxOff')}</option>
            <option value="workspace-write">{t('global.server.sandboxWorkspace')}</option>
          </select>
        </SettingsRow>
      </section>

      <DaemonSection />
    </div>
  )
}

/** Display / behaviour defaults applied to every session, overridable per
 *  session from the session Settings panel's own Appearance tab. Split out of
 *  the Server tab, which now holds only server-wide limits.
 *  Receives the staged `ModalAppearancePrefs` object and a single `onPatch` callback
 *  that merges a Partial — each control patches only its own key, so an edit to
 *  one field never clobbers the others. Exported for direct unit testing of the
 *  values/onPatch contract. */

export function AppearanceTab({
  values,
  onPatch,
}: {
  values: ModalAppearancePrefs
  onPatch: (patch: Partial<ModalAppearancePrefs>) => void
}) {
  // The whole tab is translated through the `settings` namespace, so every
  // literal below is keyed — the one exception is the Accept-Language-style
  // language *names*, which are self-naming by design (LOCALE_DEFINITIONS).
  const t = useT('settings')
  return (
    <div className="settings-stack">
      {/* Language leads: it changes how every other label on this page reads,
          so it belongs above the rows it applies to. */}
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('language.group')}</h4>
          <span className="settings-group-desc">{t('language.groupHint')}</span>
        </div>
        <SettingsRow title={t('language.title')} hint={t('language.hint')}>
          <select
            className="select"
            aria-label={t('language.title')}
            value={values.language}
            onChange={(e) => {
              // Narrow the raw DOM string instead of casting: only a value the
              // catalog serves may reach PUT /config, where it would otherwise
              // persist as a preference no dictionary can answer.
              const next = e.target.value
              if (isLocalePreference(next)) onPatch({ language: next })
            }}
          >
            <option value={AUTO_LOCALE_PREFERENCE}>{t('language.auto')}</option>
            {LOCALE_DEFINITIONS.map((definition) => (
              <option key={definition.id} value={definition.id}>
                {definition.label}
              </option>
            ))}
          </select>
        </SettingsRow>
      </section>
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.display.title')}</h4>
          <span className="settings-group-desc">
            {t('global.display.desc')}
          </span>
        </div>
        <SettingsRow
          title={t('display.pinnedTitle')}
          hint={t('display.pinnedHint')}
        >
          <Switch
            label={t('display.pinnedTitle')}
            checked={values.showPinnedUserMessage}
            onChange={(on) => onPatch({ showPinnedUserMessage: on })}
          />
        </SettingsRow>
        <SettingsRow
          title={t('display.recapTitle')}
          hint={t('display.recapHint')}
        >
          <Switch
            label={t('display.recapTitle')}
            checked={values.autoRecap}
            onChange={(on) => onPatch({ autoRecap: on })}
          />
        </SettingsRow>
        <SettingsRow
          title={t('global.display.transcriptDetail')}
          hint={t('global.display.transcriptDetailHint')}
        >
          <Segmented
            variant="grid"
            ariaLabel={t('global.display.transcriptDetail')}
            value={values.transcriptDetail}
            options={TRANSCRIPT_DETAIL_MODES}
            labelFor={(mode) => t(TRANSCRIPT_DETAIL_LABEL_KEYS[mode])}
            onChange={(mode) => onPatch({ transcriptDetail: mode })}
          />
        </SettingsRow>
      </section>
    </div>
  )
}

/** Custom stepper replacing the native number input's spinner. The value is
 *  still editable by typing; only digits are accepted and the value is
 *  clamped to [min, max] when it loses focus. */
function Stepper({
  value, onChange, min = 0, max, step = 1, suffix, ariaLabel,
}: {
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  suffix?: string
  ariaLabel: string
}) {
  const t = useT('settings')
  // null = not editing → show the prop value. While focused/typing we keep the
  // user's raw text so characters don't jump around as the prop updates.
  const [draft, setDraft] = useState<string | null>(null)
  const displayed = draft ?? String(value)

  /** Not the shared utils/clamp: rounds, maps NaN → min, and max is optional
   *  — stepper-specific input sanitizing for typed drafts. */
  const clampStepperDraft = (n: number) => {
    let v = Number.isFinite(n) ? Math.round(n) : min
    if (v < min) v = min
    if (max !== undefined && v > max) v = max
    return v
  }
  const commit = (raw: number) => {
    const next = clampStepperDraft(raw)
    setDraft(null)
    onChange(next)
  }
  const numericDraft = () => {
    if (draft == null || draft === '') return NaN
    return Number(draft)
  }
  const curValue = Number.isNaN(numericDraft()) ? value : clampStepperDraft(numericDraft())

  return (
    <div className="stepper">
      <button
        type="button"
        className="stepper-btn"
        aria-label={t('action.decrease', { label: ariaLabel })}
        disabled={value <= min}
        onClick={() => commit(curValue - step)}
      >−</button>
      <input
        className="stepper-input"
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="off"
        spellCheck={false}
        aria-label={ariaLabel}
        value={displayed}
        onChange={(e) => {
          // Digits only — this is a non-negative integer control.
          const raw = e.target.value.replace(/\D/g, '')
          setDraft(raw)
          if (raw !== '') {
            const n = Number(raw)
            if (n >= min && (max === undefined || n <= max)) onChange(n)
          }
        }}
        onBlur={() => {
          // Focus-then-blur without typing shouldn't touch the value. Only an
          // actual edit (draft set) is committed; an emptied field is restored
          // rather than snapped to the min.
          if (draft === null) return
          if (draft === '') { setDraft(null); return }
          commit(Number(draft))
        }}
      />
      {suffix && <span className="stepper-suffix">{suffix}</span>}
      <button
        type="button"
        className="stepper-btn"
        aria-label={t('action.increase', { label: ariaLabel })}
        disabled={max !== undefined && value >= max}
        onClick={() => commit(curValue + step)}
      >+</button>
    </div>
  )
}

// ── Logs tab ─────────────────────────────────────────────────────

/** Runtime log-level / scope-filter control and file-logging toggle.
 *  Level/scopes are in-memory only (reset on restart). File logging is
 *  persisted to config.json. */
function LogsTab() {
  const t = useT('settings')
  const [config, setConfig] = useState<LogConfig | null>(null)
  const [scopesInput, setScopesInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  // — File logging state ?
  const [fileLogEnabled, setFileLogEnabled] = useState(false)
  const [fileLogPath, setFileLogPath] = useState<string | null>(null)
  const [fileBusy, setFileBusy] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    api
      .get<LogConfig>('/log', { signal: ac.signal })
      .then((cfg) => {
        setConfig(cfg)
        setScopesInput(cfg.scopes ? cfg.scopes.join(',') : '')
      })
      .catch((e) => {
        if ((e as Error).name !== 'AbortError') setErr((e as Error).message)
      })
    // Fetch file logging state
    api
      .get<{ enabled: boolean; path: string | null }>('/log/file', { signal: ac.signal })
      .then((r) => {
        setFileLogEnabled(r.enabled)
        setFileLogPath(r.path)
      })
      .catch(() => { /* non-critical */ })
    return () => ac.abort()
  }, [])

  const apply = useCallback(async (patch: { level?: LogLevel; scopes?: string[] | null }) => {
    setBusy(true)
    setErr(null)
    try {
      const next = await api.put<LogConfig>('/log', patch)
      setConfig(next)
      setScopesInput(next.scopes ? next.scopes.join(',') : '')
      setSavedAt(Date.now())
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }, [])

  const toggleFileLogging = useCallback(async () => {
    setFileBusy(true)
    setErr(null)
    try {
      const next = await api.put<{ enabled: boolean; path: string | null }>('/log/file', { enabled: !fileLogEnabled })
      setFileLogEnabled(next.enabled)
      setFileLogPath(next.path)
      setSavedAt(Date.now())
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setFileBusy(false)
    }
  }, [fileLogEnabled])

  if (!config) {
    return <div className="settings-loading">{t('global.logs.loadingConfig')}</div>
  }

  const onScopesBlur = () => {
    const trimmed = scopesInput.trim()
    const parsed = trimmed ? trimmed.split(',').map((s) => s.trim()).filter(Boolean) : null
    const current = config.scopes ?? null
    // Only PUT if it changed.
    const changed =
      (parsed === null) !== (current === null) ||
      (parsed && current && (parsed.length !== current.length || parsed.some((s, i) => s !== current[i])))
    if (changed) void apply({ scopes: parsed && parsed.length > 0 ? parsed : null })
  }

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.logs.title')}</h4>
          <span className="settings-group-desc">
            {t('global.logs.descPrefix')}{' '}<strong>{t('global.logs.descNotPersisted')}</strong>
            {t('global.logs.descSuffix', { level: LOG_LEVEL_ENV, scopes: LOG_SCOPES_ENV })}
          </span>
        </div>
        <div className="settings-group-body">
          <Field
            label={t('global.logs.fieldLevel')}
            hint={t('global.logs.levelHint')}
          >
            <select
              className="input"
              value={config.level}
              disabled={busy}
              onChange={(e) => void apply({ level: e.target.value as LogLevel })}
            >
              {config.availableLevels.map((lvl) => (
                <option key={lvl} value={lvl}>{lvl}</option>
              ))}
            </select>
          </Field>

          <Field
            label={t('global.logs.fieldScope')}
            hint={t('global.logs.scopeHint')}
          >
            <input
              className="input u-w-full"
              type="text"
              value={scopesInput}
              disabled={busy}
              placeholder={t('global.logs.scopePlaceholder')}
              onChange={(e) => setScopesInput(e.target.value)}
              onBlur={onScopesBlur}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  ;(e.target as HTMLInputElement).blur()
                }
              }}
            />
          </Field>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.logs.fileTitle')}</h4>
          <span className="settings-group-desc">
            {fileLogEnabled && fileLogPath
              ? t('global.logs.writingTo', { path: fileLogPath })
              : t('global.logs.fileDesc')}
          </span>
        </div>
        <div className="settings-group-body">
          <Field label={t('global.logs.logToFile')}>
            <button
              className="btn btn-sm"
              disabled={fileBusy}
              onClick={toggleFileLogging}
            >
              {fileBusy ? '...' : fileLogEnabled ? t('state.on') : t('state.off')}
            </button>
          </Field>
        </div>
      </section>

      {/* Tab-level status strip — err/savedAt are shared by BOTH groups
          (apply() and toggleFileLogging() write the same state), so it must
          not read as belonging to the File logging card. */}
      {err && <div className="modal-error">{err}</div>}
      {savedAt && !err && (
        <div className="u-fs-sm u-ok-text u-inline-flex u-items-center u-gap-1">
          <IconCheck size={12} /> {t('global.logs.updated')}
        </div>
      )}
    </div>
  )
}

// ── About / Updates ──────────────────────────────────────────────
//
// Shows the running version, the latest npm version (or an error), the
// last-checked timestamp, and a "Check now" button. The data is owned
// by <App>'s useUpdateInfo hook so dismissing this modal and opening
// the banner stays in sync.

function AboutTab({
  info,
  refreshing,
  error,
  onRefresh,
  registry,
  onRegistryChange,
  updating,
  onUpdate,
  versions,
  versionsLoading,
  versionsError,
  onFetchVersions,
  onOpenCurrentReleaseNotes,
  onOpenResetConfig,
  selfUpdate = true,
}: {
  info: UpdateInfo | null
  refreshing: boolean
  error: string | null
  /** Force a fresh probe. The optional argument lets the caller probe a
   *  registry the user has type but not yet saved — passed by "Check now"
   *  so the result reflects the in-progress edit rather than the stale
   *  saved value. */
  onRefresh?: (registryOverride?: string) => void
  /** Pending value of `updateCheckRegistry` — saved when the modal's
   *  Save button fires `handleSave`. Empty string means "disable". */
  registry: string
  onRegistryChange: (v: string) => void
  updating: boolean
  onUpdate?: (version?: string) => Promise<UpdateActionResult>
  /** Published-versions list for the version switcher. */
  versions: PublishedVersions | null
  versionsLoading: boolean
  versionsError: string | null
  onFetchVersions?: (force?: boolean) => void
  /** Open the read-only What's New dialog for this version. */
  onOpenCurrentReleaseNotes?: () => void
  onOpenResetConfig?: () => void
  /** Whether the npx/registry self-update flow applies to this host. False on
   *  the desktop build, whose updates come from the app bundle, not npm. The
   *  version-info rows above stay visible either way. */
  selfUpdate?: boolean
}) {
  const t = useT('settings')
  const tRuntime = useT('runtime')
  const toast = useToast()
  // Error from the most recent in-app update attempt (POST /api/update),
  // shown inline below the Update button. Separate from the registry probe
  // error above.
  const [updateError, setUpdateError] = useState<string | null>(null)

  // Formatted "last checked" — relative time tends to read as fresher
  // than an absolute date for a quick "did this just check?" glance.
  const checkedAtLabel = info?.checkedAt ? formatRelativeFromMs(info.checkedAt) : t('global.updates.never')

  // The probe error from the server (info.error) is the more useful
  // value for the user — it describes WHY the registry couldn't be
  // reached. Only fall back to the local fetch error (`error`) when
  // the server itself was unreachable.
  const displayError = info?.error ?? error
  // Suppress the "Update now" nag once the on-disk `installed` version
  // already satisfies `latest` (in-app update applied, restart pending) —
  // mirrors the nag's suppression rule via `isUpdateNagNeeded`.
  // `restartPending` below then carries the
  // "restart to apply" message, so the two states don't contradict.
  const hasUpdate = isUpdateNagNeeded(info)
  const disabled = !!info?.disabled
  // The on-disk package was upgraded but the running process is still the old
  // build (in-app update applied, restart pending). Uses the same version
  // comparison as the server's `updateApplied` so the two ends agree — a
  // strict "installed is newer than running", NOT a bare inequality (which
  // would also fire on a downgrade and mislabel it "newer version").
  const restartPending =
    !!info?.installed && !!info.current && isVersionNewer(info.current, info.installed)
  const upToDate =
    !!info && !info.checking && !info.hasUpdate && info.latest && !displayError && !disabled
  // An in-app update can only replace a global install. For npx / dev runs
  // there's nothing to upgrade in place, so we show only the copy-command.
  const canUpdateInApp = hasUpdate && info?.installMethod === 'global' && !!onUpdate

  const runUpdate = async () => {
    if (!onUpdate) return
    setUpdateError(null)
    try {
      const res = await onUpdate()
      reportUpdateResult(toast, res, tRuntime)
      // Refresh the update-info snapshot either way (no-op installs still
      // refresh `checkedAt` / `installed` overlays) — preserves the old
      // About-tab behaviour of re-probing after any performed install.
      if (res.performed) onRefresh?.()
    } catch (e) {
      setUpdateError(formatError(e))
    }
  }

  // ── Version switcher ──────────────────────────────────────────────
  // Lets the user pin/roll back to any published stable version. Collapsible
  // so it doesn't clutter the normal About view; fetches the versions list
  // on first expand. For a global install the "Install" button runs the
  // pinned install in-app (with an explicit confirm — a downgrade replaces
  // the installed package). For npx/unknown there's no in-place install, so
  // we show the copy-command instead: that's the recovery command that works
  // from a terminal even when the app is bricked.
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [pickedVersion, setPickedVersion] = useState('')
  const [installVersionError, setInstallVersionError] = useState<string | null>(null)

  // The versions list comes from a separate endpoint (heavier packument
  // fetch), so we only hit it when the switcher is first opened.
  useEffect(() => {
    if (switcherOpen && onFetchVersions && !versions && !versionsLoading) {
      onFetchVersions()
    }
  }, [switcherOpen, onFetchVersions, versions, versionsLoading])

  // The selected version, defaulting to the newest published one until the
  // user picks something. Derived in render (not via a setState-in-effect)
  // so we don't trip cascading renders — the user's explicit pick, when
  // present, always wins.
  const effectivePicked = pickedVersion || versions?.versions[0] || ''

  const versionsDisabled = !!versions?.disabled
  const canInstallVersion =
    !!onUpdate &&
    !versionsLoading &&
    !updating &&
    !!effectivePicked &&
    !versionsDisabled

  const runInstallVersion = async () => {
    if (!onUpdate || !effectivePicked) return
    // Downgrade replaces the installed package — confirm explicitly, unlike
    // the no-confirm "Update now" (which only ever moves forward to latest).
    const isDowngrade = !!info?.current && effectivePicked !== info.current
    if (
      isDowngrade &&
      !window.confirm(
        t('global.updates.downgradeConfirm', {
          pkg: CLAUDE_REACT_WEB_NAME,
          version: effectivePicked,
          current: info?.current ?? '',
        }),
      )
    ) {
      return
    }
    setInstallVersionError(null)
    try {
      const res = await onUpdate(effectivePicked)
      if (res.performed) {
        if (res.versionChanged) {
          toast.success(
            t('global.updates.installedToast', {
              version: res.installedVersion ?? res.targetVersion ?? effectivePicked,
            }),
          )
        } else {
          toast.info(
            res.installedVersion
              ? t('global.updates.alreadyOn', { version: res.installedVersion })
              : t('global.updates.installUnconfirmed'),
          )
        }
        onFetchVersions?.(true)
        onRefresh?.()
      } else {
        toast.info(t('global.updates.noInAppInstall'))
      }
    } catch (e) {
      setInstallVersionError(formatError(e))
    }
  }

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.about.versionTitle')}</h4>
          <span className="settings-group-desc">{t('global.about.versionDesc')}</span>
        </div>
        <div className="settings-group-body">
      <Field label={t('global.about.fieldProject')}>
        <div className="u-fs-base">{CLAUDE_REACT_WEB_NAME}</div>
      </Field>
      {/* The URL is the server's — derived from package.json's `repository`, so it
          always names the repository the release notes beside it come from.
          A build-time constant here would be a second source of truth that
          diverges on a fork; the row waits for the first snapshot instead. */}
      {info?.repoUrl && (
        <Field label={t('global.about.fieldSource')} hint={t('global.about.sourceHint')}>
          <a
            href={info.repoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="u-fs-base u-accent-text u-no-underline"
          >
            {info.repoUrl.replace(/^https?:\/\//, '')}
          </a>
        </Field>
      )}
      <Field
        label={t('global.about.fieldRunning')}
        hint={
          info?.deprecated
            ? typeof info.deprecated === 'string'
              ? info.deprecated
              : t('global.about.deprecatedByMaintainer')
            : restartPending
              ? undefined
              : t('global.about.runningHint')
        }
      >
        <div className="u-flex u-items-center u-gap-2">
          <span className="u-fs-base u-mono">
            {info?.current ?? '?'}
          </span>
          {info?.deprecated && (
            <span className="settings-pill settings-pill--danger">
              {t('global.about.deprecatedBadge')}
            </span>
          )}
        </div>
      </Field>
      {/* Release notes for the RUNNING version — the same dialog the update nag
          opens, in its read-only `current` mode. Gated four ways, each of which
          would otherwise leave a one-click dead end:
          - `current` present: a cold snapshot has no version to ask about;
          - update checks ON: the release-notes route refuses while the registry
            is unconfigured;
          - a `repoUrl`: the route's other unconditional refusal is a build with
            no parseable GitHub repository ("no GitHub repository configured in
            this build"), which only the server can see;
          - a STABLE version: the update stack is stable-only throughout, and
            compareSemver ignores prerelease suffixes — a `0.8.0-rc.1` build
            would otherwise be shown stable 0.8.0's notes as its own. */}
      {info?.current &&
        !disabled &&
        !!info.repoUrl &&
        isStableVersion(info.current) &&
        onOpenCurrentReleaseNotes && (
          <Field
            label={t('global.about.fieldReleaseNotes')}
            hint={t('global.about.releaseNotesHint')}
          >
            <button className="btn" type="button" onClick={onOpenCurrentReleaseNotes}>
              {t('global.about.whatsNew', { version: info.current })}
            </button>
          </Field>
        )}
      {restartPending && (
        <Field
          label={t('global.about.fieldInstalled')}
          hint={t('global.about.installedHint')}
        >
          <div className="u-flex u-items-center u-gap-2">
            <span className="u-fs-base u-mono">
              {info?.installed}
            </span>
            <span className="settings-pill settings-pill--ok">
              {t('global.about.restartToApply')}
            </span>
          </div>
        </Field>
      )}
        </div>
      </section>
      {/* Self-update block: the registry probe, the in-app npm install, and
          the version switcher. All of it is meaningless on the desktop build
          (updates ship as a new app bundle), so it is gated on `selfUpdate`.
          Everything above — running version, restart state — stays visible on
          every host. */}
      {selfUpdate && (
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.updates.title')}</h4>
          <span className="settings-group-desc">{t('global.updates.desc')}</span>
        </div>
        <div className="settings-group-body">
      <Field
        label={t('global.updates.fieldRegistry')}
        hint={t('global.updates.registryHint')}
      >
        <input
          className="input"
          type="url"
          value={registry}
          onChange={(e) => onRegistryChange(e.target.value)}
          placeholder={NPM_REGISTRY_URL}
          spellCheck={false}
        />
      </Field>
      <Field label={t('global.updates.fieldLatest')} hint={t('global.updates.lastChecked', { when: checkedAtLabel })}>
        <div className="u-flex u-items-center u-gap-2">
          <span className="u-fs-base u-mono">
            {disabled
              ? '—'
              : info?.latest ?? (info?.checking ? t('global.updates.checking') : '?')}
          </span>
          {hasUpdate && (
            <span className="settings-pill settings-pill--accent">
              {t('global.updates.updateAvailable')}
            </span>
          )}
          {upToDate && (
            <span className="u-fs-sm u-ok-text u-inline-flex u-items-center u-gap-1"><IconCheck size={12} /> {t('global.updates.upToDate')}</span>
          )}
          {disabled && (
            <span className="u-fs-sm u-muted">
              {t('global.updates.checksDisabled')}
            </span>
          )}
        </div>
      </Field>
      {hasUpdate && info && (
        <Field
          label={t('global.updates.fieldUpgrade')}
          hint={t('global.updates.upgradeHint', { command: buildUpgradeCommand(info.packageName, info.registry, true) })}
        >
          <div className="u-mono u-fs-sm">
            {buildUpgradeCommand(info.packageName, info.registry)}
          </div>
        </Field>
      )}
      {displayError && !disabled && (
        <div className="modal-error">
          {t('global.updates.registryUnreachable', { error: displayError })}
        </div>
      )}
      {updateError && (
        <div className="modal-error">
          {t('global.updates.updateFailed', { error: updateError })}
        </div>
      )}
      <div className="u-flex u-gap-2 u-items-center">
        <HoverHint
          label={t('global.updates.registryFirst')}
          side="top"
          disabled={!!registry.trim()}
        >
          <button
            className="btn"
            // Probe the CURRENTLY-TYPED registry, not the saved value — the
            // user may be editing the field and wants to validate the new URL
            // before committing it with Save. We no longer gate on the saved
            // `disabled` snapshot; instead we gate on the live input being
            // empty (probing an empty registry just yields `disabled` again).
            onClick={() => onRefresh?.(registry)}
            disabled={refreshing || !onRefresh || !registry.trim() || updating}
          >
            {refreshing ? t('global.updates.checkingNow') : t('global.updates.checkNow')}
          </button>
        </HoverHint>
        {canUpdateInApp && (
          <HoverHint
            label={t('global.updates.updateNowHint')}
            side="top"
          >
            <button
              className="btn btn-primary"
              onClick={() => void runUpdate()}
              disabled={updating || refreshing}
            >
              {updating ? t('global.updates.updatingNow') : t('global.updates.updateNow')}
            </button>
          </HoverHint>
        )}
        {onOpenResetConfig && (
          <button
            className="btn btn-danger u-ml-auto"
            onClick={onOpenResetConfig}
          >
            {t('global.updates.clearConfig')}
          </button>
        )}
      </div>

      {/* Version switcher — pin/roll back to any published stable version.
          Collapsible; fetches the list on first expand. For global installs
          an in-app "Install" button runs the pinned install; for npx/unknown
          the copy-command is the recovery path that works from a terminal
          even when the app is bricked. */}
      <div>
        <HoverHint label={t('global.updates.switchVersionHint')} side="top">
          <button
            className="btn u-w-full u-justify-between"
            onClick={() => setSwitcherOpen((v) => !v)}
            aria-expanded={switcherOpen}
          >
            <span>{t('global.updates.switchVersion')}</span>
            <IconChevronDown
            size={14}
            className={switcherOpen ? 'settings-switcher-chev open' : 'settings-switcher-chev'}
          />
        </button>
        </HoverHint>
        {switcherOpen && (
          // Plain block (not a .settings-group-body), so spacing between the
          // Field / Install button / error strips comes from this flex gap —
          // Field itself carries no margin since it moved into group bodies.
          <div className="u-mt-2-5 u-flex u-col u-gap-2">
            {versionsDisabled ? (
              <div className="hint u-mt-0">
                {t('global.updates.versionsDisabledHint')}
              </div>
            ) : (
              <>
                <Field
                  label={t('global.updates.fieldPublished')}
                  hint={
                    versions?.checkedAt
                      ? t('global.updates.lastChecked', { when: formatRelativeFromMs(versions.checkedAt) })
                      : t('global.updates.stableNewest')
                  }
                >
                  <div className="u-flex u-gap-2 u-items-center">
                    <select
                      className="select u-grow"
                      value={effectivePicked}
                      onChange={(e) => setPickedVersion(e.target.value)}
                      disabled={versionsLoading || !versions?.versions.length}
                    >
                      {versionsLoading && !versions?.versions.length && (
                        <option value="">{t('state.loading')}</option>
                      )}
                      {versions?.versions.map((v) => {
                        const isCurrent = v === info?.current
                        const isInstalled = v === versions?.installed
                        const isLatest = v === versions?.latest
                        // A version is deprecated if it's in the published-versions'
                        // deprecated list, OR if it's the current version and
                        // UpdateInfo reports it as deprecated (fallback for stale
                        // versions-cache that predates the deprecatedVersions field).
                        const isDeprecated =
                          versions?.deprecatedVersions?.includes(v) ||
                          !!(isCurrent && info?.deprecated)
                        const tag = isCurrent
                          ? t('global.updates.tagCurrent')
                          : isInstalled
                            ? t('global.updates.tagInstalled')
                            : isLatest
                              ? t('global.updates.tagLatest')
                              : ''
                        const deprecatedTag = isDeprecated ? t('global.updates.tagDeprecated') : ''
                        return (
                          <option key={v} value={v}>
                            {v}
                            {tag ? ` ${tag}` : ''}
                            {deprecatedTag ? ` ${deprecatedTag}` : ''}
                          </option>
                        )
                      })}
                    </select>
                    {onFetchVersions && (
                      <HoverHint label={t('global.updates.forceFetch')} side="top">
                        <button
                          className="btn"
                          onClick={() => onFetchVersions(true)}
                          disabled={versionsLoading}
                          aria-label={t('global.updates.forceFetch')}
                        >
                          <IconRefresh size={14} />
                        </button>
                      </HoverHint>
                    )}
                  </div>
                </Field>
                <HoverHint label={t('global.updates.installSelectedHint')} side="top">
                  <button
                    className="btn btn-primary"
                    onClick={() => void runInstallVersion()}
                    disabled={!canInstallVersion}
                  >
                    {updating
                      ? t('global.updates.installing')
                      : t('global.updates.installVersion', { version: effectivePicked })}
                  </button>
                </HoverHint>
                {versionsError && (
                  <div className="modal-error">
                    {t('global.updates.versionsLoadFailed', { error: versionsError })}
                  </div>
                )}
                {installVersionError && (
                  <div className="modal-error">
                    {t('global.updates.installFailed', { error: installVersionError })}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
        </div>
      </section>
      )}
    </div>
  )
}

// ── Shared primitives ────────────────────────────────────────────

function Field({ label, hint, controlId, children }: { label: string; hint?: string; controlId?: string; children: React.ReactNode }) {
  // Link the visible label to the field's control (WCAG 1.3.1 / 3.3.2).
  // Field receives a single <input>/<select>/<textarea> child — give it a
  // stable generated id and point <label htmlFor> at it so clicking the
  // label focuses the control and ATs announce them as one unit.
  // Controls wrapped in a styling div (e.g. the model-select chevron wrapper)
  // aren't a direct child, so pass controlId and set id={controlId} on the
  // real control yourself — Field points the label at it either way.
  // Non-control children (a <div> model list, a toggle <button>, …) carry no
  // id — there's nothing to focus, so the label renders without htmlFor.
  const fieldId = useId()
  const isControl =
    isValidElement(children) &&
    (children.type === 'input' || children.type === 'select' || children.type === 'textarea')
  const linkedId = controlId ?? (isControl ? fieldId : undefined)
  const control = isControl
    ? cloneElement(children as React.ReactElement<{ id?: string }>, { id: fieldId })
    : children
  return (
    <div className="settings-field">
      <label htmlFor={linkedId}>{label}</label>
      {control}
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}

