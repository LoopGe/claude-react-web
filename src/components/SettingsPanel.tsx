// Right-side settings drawer. Focuses on mid-session controls — options that
// can only be set at session creation are shown read-only at the top.

import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { api } from '../hooks/useApi'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { measureSettingsPanelBodyHeight } from '../utils/settings-panel-measure'
import { useToast } from '../hooks/useToast'
import { parseTaskBudgetInput } from '../../shared/session-info'
import { useSessionUsage } from '../hooks/useSessionUsage'
import { useModelOptions } from '../hooks/useModelOptions'
import type { PermissionMode, SessionInfo, SessionSkillOverride } from '../types'
import type { GlobalPrefs } from '../types/config'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { resolveSessionPrefs } from '../types/config'
import { ErrorBoundary } from './ErrorBoundary'
import { useExitPresence } from '../hooks/useExitPresence'
import { HooksPanel } from './HooksPanel'
import { LockedFeatureNotice } from './LockedFeatureNotice'
import { UsagePanel } from './UsagePanel'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { SettingsTabNav } from './SettingsTabNav'
import type { SettingsNavGroup } from './SettingsTabNav'
import { useT } from '../i18n/useT'
import ToolsTab from './tools/ToolsTab'
import { GeneralSettingsTab } from './settings/session/GeneralSettingsTab'
import { AppearanceSettingsTab } from './settings/session/AppearanceSettingsTab'
import { SkillsSettingsTab } from './settings/session/SkillsSettingsTab'
import { McpSettingsTab } from './settings/session/McpSettingsTab'
import { useSettingsMcp } from './useSettingsMcp'

// McpInstaller is a heavy modal-within-modal component opened only on user
// intent (Add MCP). Lazy-load it so SettingsPanel itself stays thin.
const McpInstaller = lazy(() =>
  import('./McpInstaller').then((m) => ({ default: m.McpInstaller })),
)
import type { ContextUsage } from '../types/context-usage'
export { McpServerCard } from './SettingsPanelSections'

// Session-scoped leaves only. Agent definitions and server performance
// metrics are app-wide and live in GlobalSettingsModal.
type SettingsTab = 'general' | 'appearance' | 'skills' | 'hooks' | 'mcp' | 'usage' | 'tools' | 'diagnostics'

// Two-level nav grouping (see SettingsTabNav). The tab state stays a flat
// leaf key; grouping is purely presentational, so the tabRequest deep link
// (`/mcp`) still lands on the exact leaf and its group is derived from it.
// Built inside the component (below) so the labels come from the dictionary;
// `useT` returns a locale-stable function, so the memoized nav does not
// re-diff on WS-driven re-renders.

interface Props {
  session: SessionInfo
  /** Global UI-pref defaults (server-backed). Used to compute the effective
   *  value shown by each pref checkbox (`session.<field> ?? global`) and to
   *  label the "Inheriting global (ON/OFF)" hint when no override is set. */
  globalPrefs: GlobalPrefs
  onClose: () => void
  onSessionUpdate: (s: SessionInfo) => void
  /** Live context-usage pushed over the WebSocket (the "lite" shape from
   *  session-pump.ts: totalTokens/maxTokens/rawMaxTokens/percentage/model).
   *  Combined with the detailed fetch for the Skills tab — see
   *  loadDetailedUsage(). */
  contextUsage?: ContextUsage | null
  /** Nonce-stamped request to switch tabs (the `/mcp` local command). The
   *  nonce changes on every request so the switch re-applies even when the
   *  panel is already mounted on another tab. */
  tabRequest?: { tab: SettingsTab; nonce: number } | null
  onSkillsReloaded?: () => void
}

// --- SettingsPanel component -------------------------------------------------


export const SettingsPanel = memo(function SettingsPanel({ session, globalPrefs, onClose, onSessionUpdate, contextUsage, tabRequest, onSkillsReloaded }: Props) {
  const modelOptions = useModelOptions(session.id, true, session.profileId)
  // Stable per-instance prefix for label/control id linkage. SettingsPanel
  // mounts once per Chat panel (up to 3), so ids must not collide across
  // instances — useId guarantees document-unique values.
  const panelUid = useId()
  // Full context-usage breakdown from the (blocking) REST endpoint. Null
  // until it is fetched — now automatic when the Skills tab opens (see the
  // effect near loadDetailedUsage()).
  const [detailedUsage, setDetailedUsage] = useState<ContextUsage | null>(null)
  // True when the last detailed-fetch attempt failed — the Skills tab offers
  // a retry link. Cleared on the next successful read.
  const [usageError, setUsageError] = useState(false)
  const [loadingUsage, setLoadingUsage] = useState(false)
  // One-shot guard so switching away from and back to the Skills tab doesn't
  // re-fire the request.
  const usageFetchedRef = useRef(false)
  // Session usage (cost / duration / rate limits) — pull-only, fetched on
  // demand when the Usage tab mounts (UsagePanel's mount effect calls
  // refresh()). The hook itself never fires a request by itself.
  const sessionUsage = useSessionUsage(session.id)
  const [busy, setBusy] = useState(false)
  // All settings success/error feedback rides on the global toast hub.
  // The previous in-panel `err` state and the inline success banner have
  // been removed in favour of right-bottom toasts.
  const toast = useToast()
  // Active tab. Mirrors the global settings modal's tabbed layout so the
  // session panel reads as one long scroll no more — each concern is its
  // own tab (General controls, MCP servers).
  const [tab, setTab] = useState<SettingsTab>('general')
  const t = useT('settingsPanel')
  const tRuntime = useT('runtime')
  const mcpSettings = useSettingsMcp({ session, setBusy, toast, tRuntime })
  const mcpInstallerPresence = useExitPresence(mcpSettings.showMcpInstaller)
  // Two-level nav (see SettingsTabNav). Built here so the group/label copy
  // comes from the dictionary; `useT` hands back the same function until the
  // locale changes, which keeps the memoized nav from re-diffing.
  const sessionTabGroups = useMemo<SettingsNavGroup<SettingsTab>[]>(() => [
    {
      key: 'general',
      label: t('tab.general'),
      tabs: [
        { key: 'general', label: t('tab.general') },
        { key: 'appearance', label: t('tab.appearance') },
      ],
    },
    {
      key: 'behavior',
      label: t('tab.behavior'),
      tabs: [
        { key: 'skills', label: t('tab.skills') },
        { key: 'tools', label: t('tab.tools') },
        { key: 'hooks', label: t('tab.hooks') },
      ],
    },
    {
      key: 'integrations',
      label: t('tab.integrations'),
      tabs: [
        { key: 'mcp', label: t('tab.mcpServers') },
      ],
    },
    {
      key: 'diagnostics',
      label: t('tab.diagnostics'),
      tabs: [
        { key: 'usage', label: t('tab.usage') },
        { key: 'diagnostics', label: t('tab.diagnostics') },
      ],
    },
  ], [t])
  // Locked-feature gates: each surface reads its own capability boolean
  // projected from the provider registry into SessionInfo. `!== false` keeps
  // legacy frames (booleans undefined) claude-compatible; explicit false
  // shows the surface locked with a LockedFeatureNotice instead of hiding it.
  const hooksSupported = session.hooksSupported !== false

  // Effective UI prefs: a per-session override wins, else the global default.
  // Resolved via the shared resolver so the override UI hints stay in sync
  // with Chat/ChatPanel.
  const sessionPrefs = resolveSessionPrefs(session, globalPrefs)
  const effShowPinned = sessionPrefs.showPinnedUserMessage
  const effAutoRecap = sessionPrefs.autoRecap
  const effTranscriptDetail = sessionPrefs.transcriptDetail
  /** POST a per-session pref override. A boolean pins it; `null` clears the
   *  override so the session re-inherits the global default. No success toast
   *  — checkbox toggles are too frequent to toast on every change; only
   *  failures surface. The response carries the updated SessionInfo, which
   *  onSessionUpdate propagates optimistically (the server's follow-up
   *  session-update frame confirms). */
  const changePref = async (
    partial: {
      showPinnedUserMessage?: boolean | null
      autoRecap?: boolean | null
      transcriptDetail?: TranscriptDetailMode | null
    },
  ) => {
    try {
      const r = await api.post<{ session: SessionInfo }>(`/sessions/${session.id}/prefs`, partial)
      onSessionUpdate(r.session)
    } catch (e) {
      toast.error(tRuntime('settings.updatePreferenceFailed', { message: (e as Error).message }))
    }
  }

  // Apply an external deep-link tab request (e.g. the `/mcp` local command).
  // Uses React's "adjust state during render" pattern
  // (https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes):
  // we track the last-seen nonce in state, and when a fresh request arrives
  // we switch tabs. Keying on the nonce (not the tab value) means the same
  // target tab re-applies on every request even when the panel is already
  // mounted on a different tab — without an effect or a cascading render.
  const [appliedTabNonce, setAppliedTabNonce] = useState<number | null>(null)
  if (tabRequest && tabRequest.nonce !== appliedTabNonce) {
    setAppliedTabNonce(tabRequest.nonce)
    setTab(tabRequest.tab)
  }
  // Model options come from useModelOptions (profile-aware; falls back to
  // /api/config for the active profile). The SDK's supportedModels
  // (/api/sessions/:id/models) are deliberately NOT queried: the gateway
  // advertises extra models (e.g. *-omni) the user didn't configure, so the
  // picker would show entries beyond the list. MCP loading/status, global
  // library names and first-party tool filtering live in useSettingsMcp.

  // Lazy-load the detailed context-usage breakdown (the Skills tab reads
  // its `skills` section). This is the BLOCKING SDK control request we
  // deliberately keep off the panel-open path; it fires when the user opens
  // the Skills tab (see the effect below). Fetched once per panel mount.
  // Monotonic token for the detailed fetch. reloadSkills re-arms the
  // one-shot guard mid-flight, so two GETs CAN overlap (retry link / reload
  // are independent entry points); only the LATEST request may write state —
  // a stale pre-reload response landing last must not silently overwrite
  // fresh numbers.
  const usageFetchSeqRef = useRef(0)
  // The GET is a blocking SDK control request serialized on the CLI
  // subprocess — a superseded request is aborted, not just ignored, so it
  // can't hold the control channel and delay its replacement.
  const usageAbortRef = useRef<AbortController | null>(null)
  // Panel unmount (session switch / close) releases an in-flight read too.
  useEffect(() => () => { usageAbortRef.current?.abort() }, [])
  const loadDetailedUsage = useCallback(() => {
    if (usageFetchedRef.current || !session.running) return
    usageFetchedRef.current = true
    usageAbortRef.current?.abort()
    const ac = new AbortController()
    usageAbortRef.current = ac
    const seq = ++usageFetchSeqRef.current
    setLoadingUsage(true)
    api
      .get<{ usage: unknown }>(`/sessions/${session.id}/context-usage`, { signal: ac.signal })
      .then((r) => {
        if (seq !== usageFetchSeqRef.current) return // superseded
        setDetailedUsage(r.usage as ContextUsage)
        setUsageError(false)
      })
      .catch(() => {
        if (seq !== usageFetchSeqRef.current) return // superseded / aborted
        usageFetchedRef.current = false /* allow retry */
        setUsageError(true)
      })
      .finally(() => {
        if (seq === usageFetchSeqRef.current) setLoadingUsage(false)
      })
  }, [session.id, session.running])

  // Opening the Skills tab IS the request for the breakdown. The one-shot
  // guard above makes this idempotent. Deferred through setTimeout so the
  // synchronous setLoadingUsage inside loadDetailedUsage never runs during
  // the effect body (react-hooks/set-state-in-effect).
  useEffect(() => {
    if (tab !== 'skills') return
    if (!session.running || session.terminated) return
    const t = setTimeout(() => loadDetailedUsage(), 0)
    return () => clearTimeout(t)
  }, [tab, session.running, session.terminated, loadDetailedUsage])

  // Merge: WS-pushed lite usage keeps tracking every turn; the detailed REST
  // payload (when loaded) supplies the skills breakdown for the Skills tab.
  // We spread detailedUsage FIRST and contextUsage LAST so the live lite
  // fields (totalTokens/maxTokens/percentage/model) always win — otherwise
  // the one-shot detailed snapshot would shadow the live prop and freeze the
  // numbers at the moment the user first opened the Skills tab. Memoized on
  // identity: a fresh literal every render would re-render every consumer on
  // unrelated panel state changes (e.g. title typing).
  const usage: ContextUsage | null = useMemo(
    () => (detailedUsage || contextUsage ? { ...detailedUsage, ...contextUsage } : null),
    [detailedUsage, contextUsage],
  )

  const runAndRefresh = async (fn: () => Promise<{ session: SessionInfo }>) => {
    setBusy(true)
    try {
      const r = await fn()
      onSessionUpdate(r.session)
      toast.success(tRuntime('settings.applied'))
    } catch (e) {
      toast.error(tRuntime('settings.applyFailed', { message: (e as Error).message }))
    } finally {
      setBusy(false)
    }
  }

  // Editable session title. Seeded from `session.title`; re-synced from the
  // server-propagated value when the input isn't focused (e.g. the title was
  // changed from the sidebar's inline rename while this panel was open).
  // Commits on Enter / blur; Escape cancels and stops propagation so the
  // first Esc cancels the edit instead of closing the panel.
  const [titleDraft, setTitleDraft] = useState(session.title ?? '')
  const titleInputRef = useRef<HTMLInputElement>(null)
  // Set by the Escape handler to tell the synchronous blur→commitTitle path
  // to skip committing. blur() fires onBlur synchronously inside the same
  // keydown call, before the queued setTitleDraft(state reset) is applied —
  // so commitTitle would otherwise read the stale (edited) draft and treat
  // Escape as a submit. The ref is the one safe channel across that gap.
  const skipCommitRef = useRef(false)
  useEffect(() => {
    if (titleInputRef.current && document.activeElement === titleInputRef.current) return
    setTitleDraft(session.title ?? '')
  }, [session.title])

  const commitTitle = async () => {
    if (skipCommitRef.current) {
      skipCommitRef.current = false
      setTitleDraft(session.title ?? '')
      return
    }
    const title = titleDraft.trim()
    if (title === (session.title ?? '').trim()) {
      setTitleDraft(session.title ?? '')
      return
    }
    try {
      const r = await api.patch<{ session: SessionInfo }>(`/sessions/${session.id}`, { title })
      onSessionUpdate(r.session)
    } catch (e) {
      toast.error(tRuntime('settings.renameSessionFailed', { message: (e as Error).message }))
      setTitleDraft(session.title ?? '')
    }
  }

  const changeModel = (model: string) =>
    runAndRefresh(() => api.post<{ session: SessionInfo }>(`/sessions/${session.id}/model`, { model: model || undefined }))

  const changePermissionMode = (mode: PermissionMode) =>
    runAndRefresh(() => api.post<{ session: SessionInfo }>(`/sessions/${session.id}/permission-mode`, { mode }))

  const setSkillOverride = (override: SessionSkillOverride) =>
    runAndRefresh(() => api.post<{ session: SessionInfo }>(`/sessions/${session.id}/skill-override`, { override }))

  // ── Task budget (SDK Options.taskBudget — spawn-time only) ─────────
  // Persisted per-session intent. The SDK has no live setter (no Settings
  // key, no control method), so unlike the controls above this never
  // touches the running subprocess — it rides the next spawn (auto-recovery
  // resume / fork / clear). Empty draft = clear. Same draft pattern as the
  // memory directory input below: seeded from the server value, re-synced
  // while unfocused, commits on Enter / blur.
  const [taskBudgetDraft, setTaskBudgetDraft] = useState(session.taskBudget ? String(session.taskBudget.total) : '')
  const taskBudgetInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (taskBudgetInputRef.current && document.activeElement === taskBudgetInputRef.current) return
    setTaskBudgetDraft(session.taskBudget ? String(session.taskBudget.total) : '')
  }, [session.taskBudget])

  const commitTaskBudget = async () => {
    // '' = deliberate clear; garbage = toast and keep the persisted value —
    // never silently destroy a budget because of a typo (parseTaskBudgetInput's
    // three-way contract).
    const parsed = parseTaskBudgetInput(taskBudgetDraft)
    if (parsed === null) {
      toast.error(tRuntime('settings.taskBudgetInvalid'))
      return
    }
    if ((parsed?.total ?? 0) === (session.taskBudget?.total ?? 0)) return
    await runAndRefresh(() =>
      api.post<{ session: SessionInfo }>(`/sessions/${session.id}/task-budget`, { taskBudget: parsed }),
    )
  }

  const [reloadingSkills, setReloadingSkills] = useState(false)
  const reloadSkills = async () => {
    if (reloadingSkills) return
    setReloadingSkills(true)
    try {
      await api.post(`/sessions/${session.id}/skills/reload`)
      onSkillsReloaded?.()
      // Refresh the token breakdown too: the 'Skills: X/Y loaded' summary
      // and per-skill rows sit directly beside this button and read from
      // the detailed usage snapshot — without a re-fetch they would keep
      // mount-time numbers until the panel remounts. Re-arm the one-shot
      // guard first (loadDetailedUsage early-returns while it is set).
      usageFetchedRef.current = false
      loadDetailedUsage()
    } catch (e) {
      toast.error(tRuntime('settings.skillsReloadFailed', { message: (e as Error).message }))
    } finally {
      setReloadingSkills(false)
    }
  }

  const panelBodyRef = useRef<HTMLDivElement | null>(null)
  const setPanelBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const panelBodyRefMerged = useMergedRef(panelBodyRef, setPanelBodyOs)
  const panelContentRef = useRef<HTMLDivElement | null>(null)
  const heightAnimationKey = [
    tab,
    busy,
    mcpSettings.mcpLoadingMeta,
    loadingUsage,
    modelOptions.models.length,
    mcpSettings.mcpCount,
    detailedUsage ? 'detailed' : 'summary',
    usage?.totalTokens ?? 0,
    sessionUsage.loading ? 'usage-loading' : sessionUsage.data ? 'usage-loaded' : 'usage-empty',
  ].join('|')
  const measureSettingsBodyHeight = useCallback(() => {
    const body = panelBodyRef.current
    const content = panelContentRef.current
    if (!body || !content) return null
    // Docked in the side panel (wide viewports) the body fills its slot by
    // flex, so there is no overlay ceiling to tween toward — skip the
    // height transition instead of tripping the overlay-layout contract.
    if (!body.closest('.settings-overlay')) return null
    return measureSettingsPanelBodyHeight(body, content)
  }, [])
  const { captureHeight: captureSettingsHeight } = useAutoHeightTransition(panelBodyRef, heightAnimationKey, {
    measureTargetHeight: measureSettingsBodyHeight,
    observe: panelContentRef,
  })

  const switchTab = useCallback((nextTab: SettingsTab) => {
    if (nextTab === tab) return
    captureSettingsHeight()
    setTab(nextTab)
  }, [captureSettingsHeight, tab])

  return (
    <aside className="settings-panel" aria-label={t('panel.title')}>
      <div className="settings-panel-header">
        <h3>{t('panel.title')}</h3>
        <button className="btn btn-sm" onClick={onClose}>
          {t('action.close')}
        </button>
      </div>

      {/* Tab bar — two-level nav (group pills over leaf tabs), sharing the
          leaf styling with the global settings modal for visual consistency.
          The memoized sessionTabGroups re-diffs only on locale change. Locked
          tabs (e.g. hooks when the provider lacks support) stay selectable and
          render a LockedFeatureNotice panel — no leaf is hidden. */}
      <SettingsTabNav groups={sessionTabGroups} active={tab} onSelect={switchTab} />

      {/* All settings feedback (success/error) flows through the global
          toast hub now (see ToastHost). The toast itself is the live
          region; screen readers pick up the role=alert from there. */}

      {/* Scrollable body — header + tab bar stay pinned above it, mirroring
          the global settings modal (where only .global-settings-body scrolls). */}
      <div ref={panelBodyRefMerged} className="settings-panel-body">
        <div ref={panelContentRef} className="settings-panel-content" data-animate={tab}>
        {/* Contain a crashed tab inside the panel body — header + tab nav stay
            alive so the user can switch away. resetKey per tab gives a clean
            retry on tab change. */}
        <ErrorBoundary resetKey={tab}>
      {tab === 'general' && (
        <GeneralSettingsTab
          session={session}
          onSessionUpdate={onSessionUpdate}
          panelUid={panelUid}
          titleInputRef={titleInputRef}
          titleDraft={titleDraft}
          setTitleDraft={setTitleDraft}
          skipCommitRef={skipCommitRef}
          commitTitle={commitTitle}
          modelOptions={modelOptions}
          changeModel={changeModel}
          changePermissionMode={changePermissionMode}
          busy={busy}
          taskBudgetInputRef={taskBudgetInputRef}
          taskBudgetDraft={taskBudgetDraft}
          setTaskBudgetDraft={setTaskBudgetDraft}
          commitTaskBudget={commitTaskBudget}
        />
      )}

      {tab === 'appearance' && (
        <AppearanceSettingsTab
          session={session}
          globalPrefs={globalPrefs}
          busy={busy}
          effShowPinned={effShowPinned}
          effAutoRecap={effAutoRecap}
          effTranscriptDetail={effTranscriptDetail}
          changePref={changePref}
        />
      )}

      {tab === 'skills' && (
        <SkillsSettingsTab
          session={session}
          busy={busy}
          usage={usage}
          usageError={usageError}
          loadingUsage={loadingUsage}
          reloadingSkills={reloadingSkills}
          onReloadSkills={reloadSkills}
          onRetryUsage={loadDetailedUsage}
          onApplySkillOverride={setSkillOverride}
        />
      )}

      {tab === 'hooks' && (
        hooksSupported ? (
          <HooksPanel
            session={session}
            disabled={busy || session.terminated}
            onSessionUpdate={onSessionUpdate}
          />
        ) : (
          /* Locked: the tab stays selectable, but the editor is not mounted —
             no config read, no controls that would save into a void. */
          <div className="settings-stack">
            <LockedFeatureNotice />
          </div>
        )
      )}

      {tab === 'mcp' && (
        <McpSettingsTab
          session={session}
          busy={busy}
          globalNamesSettled={mcpSettings.globalNamesSettled}
          globalNamesError={mcpSettings.globalNamesError}
          mcpStatusLoading={mcpSettings.mcpStatusLoading}
          effectiveMcpWithOverride={mcpSettings.effectiveMcpWithOverride}
          globalMcpServers={mcpSettings.globalMcpServers}
          sessionMcpServers={mcpSettings.sessionMcpServers}
          availableMcpNames={mcpSettings.availableMcpNames}
          pendingMcp={mcpSettings.pendingMcp}
          onManage={() => mcpSettings.openMcpInstaller()}
          onReconnect={mcpSettings.reconnectMcp}
          onToggle={mcpSettings.toggleMcp}
          onAdd={mcpSettings.addMcpServer}
        />
      )}

      {tab === 'usage' && (
        <UsagePanel
          sessionId={session.id}
          data={sessionUsage.data}
          loading={sessionUsage.loading}
          error={sessionUsage.error}
          onRefresh={sessionUsage.refresh}
          available={session.running && !session.terminated}
        />
      )}

      {tab === 'tools' && (
        <ToolsTab sessionId={session.id} />
      )}

      {tab === 'diagnostics' && (
        <DiagnosticsPanel sessionId={session.id} />
      )}

        </ErrorBoundary>
        </div>
      </div>

      {mcpInstallerPresence.shouldRender && (
        <Suspense fallback={null}>
          <McpInstaller
            open={mcpSettings.showMcpInstaller}
            server={mcpSettings.mcpInstallerEdit}
            onSave={mcpSettings.handleMcpInstallerSave}
            onClose={mcpSettings.closeMcpInstaller}
          />
        </Suspense>
      )}
    </aside>
  )
})

