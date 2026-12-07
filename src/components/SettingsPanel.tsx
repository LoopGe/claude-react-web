// Right-side settings drawer. Focuses on mid-session controls — options that
// can only be set at session creation are shown read-only at the top.

import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { api } from '../hooks/useApi'
import type { ApiError } from '../transport/types'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { HoverHint } from './HoverHint'
import { measureSettingsPanelBodyHeight } from '../utils/settings-panel-measure'
import { useToast, apiErrorToastOpts } from '../hooks/useToast'
import { parseTaskBudgetInput } from '../../shared/session-info'
import { useSessionUsage } from '../hooks/useSessionUsage'
import { useSyncedCommitDraft } from '../hooks/useSyncedCommitDraft'
import { useModelOptions } from '../hooks/useModelOptions'
import type { AgentInfo, McpServerConfigMeta, McpServerStatus, PermissionMode, Plugin, SessionInfo, SessionSkillOverride, SkillFrontmatter, SlashCommand } from '../types'
import {
  PERMISSION_PRESETS,
  canonicalModeForPreset,
  presetForMode,
} from '../../shared/permission-modes'
import type { GlobalPrefs } from '../types/config'
import { resolveSessionPrefs } from '../types/config'
import { skillScopePrecedence, type SkillRecord } from '../../shared/skills'
import type { FirstPartyToolStatus } from '../../shared/first-party'
import { GIT_TOOLS_SERVER_NAME } from '../../shared/first-party'
import { classifyControlError } from '../../shared/control-errors'
import { useControlErrorText } from '../i18n/errorText'
import { mcpDiagnostic } from '../../shared/mcp-types'
import { McpToolRow, firstPartyToolDefsAsMcpTools } from './McpToolsList'
import { CopyButton } from './ToolCard'
import { FlagSettingsEditor } from './FlagSettingsEditor'
import { ContextBar } from './ContextBar'
import { ContextComposition } from './ContextComposition'
import { IconChevronUp, IconChevronDown, IconLoader, IconSparkles, IconTerminal } from './icons/ToolIcons'
import { EmptyState } from './EmptyState'
import { Skeleton } from './Skeleton'
import { ErrorBoundary } from './ErrorBoundary'
import { useExitPresence } from '../hooks/useExitPresence'
import { AnimatedCollapse, AnimatedDetails } from './AnimatedCollapse'
import { HooksPanel } from './HooksPanel'
import { LockedFeatureNotice } from './LockedFeatureNotice'
import { UsagePanel } from './UsagePanel'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { PerformancePanel } from './PerformancePanel'
import { SessionProfileSelect } from './SessionProfileSelect'
import { SettingsTabNav } from './SettingsTabNav'
import type { SettingsNavGroup } from './SettingsTabNav'
import { useT } from '../i18n/useT'
import type { TFunction } from '../i18n/useT'
import { BUILTIN_PLUGIN_NAME, CAN_USE_TOOL_CALLBACK, CLAUDE_REACT_WEB_NAME, MEMORY_DIR_PLACEHOLDER, TILDE_HOME_DIR } from './settings/settings-copy'
import { Overlay } from './Overlay'
import { Switch } from './Switch'
import { SettingsRow } from './SettingsRow'
import { AgentDefinitionsSection } from './agent-definitions/AgentDefinitionsSection'
import { SkillPreviewModal } from './settings/SkillPreviewModal'
import { MemoryStoreList } from './settings/MemoryStoreList'
import { useSkillPreview } from '../hooks/useSkillPreview'
import { useSkillList } from '../hooks/useSkillList'
import ToolsTab from './tools/ToolsTab'
import { useAgentDefinitions } from '../hooks/useAgentDefinitions'
import { providerDescription, providerLabel } from '../utils/provider-display'

// MarketplaceTab and McpInstaller are heavy modal-within-modal
// components opened only on user intent (Browse plugins / Add MCP).
// Lazy-load both so SettingsPanel itself stays thin.
const McpInstaller = lazy(() =>
  import('./McpInstaller').then((m) => ({ default: m.McpInstaller })),
)
const MarketplaceTab = lazy(() =>
  import('./MarketplaceTab').then((m) => ({ default: m.MarketplaceTab })),
)
import { formatTokens, formatJson } from '../utils/format'
import { pluginTagOf } from '../utils/text'
import type { ContextUsage } from '../types/context-usage'

type SettingsTab = 'general' | 'appearance' | 'context' | 'skills' | 'hooks' | 'plugins' | 'mcp' | 'usage' | 'agents' | 'tools' | 'diagnostics' | 'performance'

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
   *  label the "Inheriting global (ON/OFF)" hint when no override is set.
   *  `firstPartyTools` is the structured global-default map (from GET
   *  /config) consulted when a session has no per-server override. */
  globalPrefs: GlobalPrefs
  onClose: () => void
  onSessionUpdate: (s: SessionInfo) => void
  commands?: SlashCommand[]
  agents?: AgentInfo[]
  /** Live context-usage pushed over the WebSocket (the "lite" shape from
   *  session-pump.ts: totalTokens/maxTokens/rawMaxTokens/percentage/model).
   *  Enough to paint ContextBar immediately, with zero blocking SDK round-
   *  trip. The full breakdown (skills/agents/memoryFiles/categories) is
   *  fetched once the user opens the Context or Skills tab — see
   *  loadDetailedUsage(). */
  contextUsage?: ContextUsage | null
  /** Nonce-stamped request to switch tabs (the `/mcp` local command). The
   *  nonce changes on every request so the switch re-applies even when the
   *  panel is already mounted on another tab. */
  tabRequest?: { tab: SettingsTab; nonce: number } | null
  onPluginsReloaded?: () => void
  onSkillsReloaded?: () => void
}

/** Wire shape of `POST /sessions/:id/tools/:name/toggle`. */
interface ToolsToggleResponse {
  session: SessionInfo
}

// --- SettingsPanel component -------------------------------------------------

export const SettingsPanel = memo(function SettingsPanel({ session, globalPrefs, onClose, onSessionUpdate, commands = [], agents = [], contextUsage, tabRequest, onPluginsReloaded, onSkillsReloaded }: Props) {
  const modelOptions = useModelOptions(session.id, true, session.profileId)
  // Stable per-instance prefix for label/control id linkage. SettingsPanel
  // mounts once per Chat panel (up to 3), so ids must not collide across
  // instances — useId guarantees document-unique values.
  const panelUid = useId()
  const [settingsText, setSettingsText] = useState('{}')
  // Full context-usage breakdown from the (blocking) REST endpoint. Null
  // until it is fetched — now automatic when the Context or Skills tab
  // opens (see the effect near loadDetailedUsage()).
  // ContextBar itself runs off the WS-pushed `contextUsage` prop and never
  // waits on this.
  const [detailedUsage, setDetailedUsage] = useState<ContextUsage | null>(null)
  // True when the last detailed-fetch attempt failed — the Skills tab offers
  // a retry link (on the Context tab the raw-JSON disclosure is the retry
  // path). Cleared on the next successful read.
  const [usageError, setUsageError] = useState(false)
  const [loadingUsage, setLoadingUsage] = useState(false)
  // One-shot guard so re-opening a <details> doesn't re-fire the request.
  const usageFetchedRef = useRef(false)
  // Session usage (cost / duration / rate limits) — pull-only, fetched on
  // demand when the Usage tab mounts (UsagePanel's mount effect calls
  // refresh()). The hook itself never fires a request by itself.
  const sessionUsage = useSessionUsage(session.id)
  const agentDefs = useAgentDefinitions()
  const [mcp, setMcp] = useState<McpServerStatus[]>([])
  const [firstPartyTools, setFirstPartyTools] = useState<FirstPartyToolStatus[]>([])
  // Raw global-library payload; the two name-views below derive from it so
  // they can never desynchronize. Fetched for NON-running sessions too —
  // see the mount effect.
  const [globalServers, setGlobalServers] = useState<McpServerConfigMeta[]>([])
  // Every name defined in the global library, DISABLED ONES INCLUDED. The
  // partition must use this: a session can stay connected to a server that
  // was later disabled globally, and dropping it from the known set would
  // by-elimination mislabel it "Session only — not persisted".
  const allGlobalNames = useMemo(
    () => new Set(globalServers.map((s) => s.name)),
    [globalServers],
  )
  // Enabled-only view — governs the "Available from global config" list:
  // a disabled server can never be connected (toSdkConfig filters it), so
  // offering Add for it is misleading.
  const globalMcpNames = useMemo(
    () => new Set(globalServers.filter((s) => s.enabled !== false).map((s) => s.name)),
    [globalServers],
  )
  // Settles (true) once the /mcp-config read lands or fails — the gate for
  // the MCP tab's provenance boxes. Before it settles, by-elimination
  // partitioning could mislabel a global server as "Session only".
  const [globalNamesSettled, setGlobalNamesSettled] = useState(false)
  // The read itself failed (store unreadable / timeout): provenance is
  // unknown, so the tab falls back to one neutral ungrouped box instead of
  // partitioning on empty sets (which would affirmatively mislabel every
  // global-library server as "Session only — not persisted"). Latched for
  // the panel mount — the component remounts per session, so the next open
  // re-reads.
  const [globalNamesError, setGlobalNamesError] = useState(false)
  const [showMcpInstaller, setShowMcpInstaller] = useState(false)
  const [mcpInstallerEdit, setMcpInstallerEdit] = useState<McpServerConfigMeta | undefined>(undefined)
  const mcpInstallerPresence = useExitPresence(showMcpInstaller)
  const [busy, setBusy] = useState(false)
  // True until the initial models/MCP/usage fetch settles. Drives skeleton
  // placeholders so the lists don't flash "No MCP servers" before data lands.
  const [loadingMeta, setLoadingMeta] = useState(true)
  // All settings success/error feedback rides on the global toast hub.
  // The previous in-panel `err` state and the inline success banner have
  // been removed in favour of right-bottom toasts.
  const toast = useToast()
  const [reloadedPlugins, setReloadedPlugins] = useState<Plugin[]>([])
  // Per-server optimistic state for MCP toggle (Disable/Enable). The SDK's
  // mcp-status control read is flaky and may not reflect a toggle promptly,
  // so we flip the card status locally on click and reconcile against the
  // refreshed truth afterwards. `pendingMcp` tracks in-flight names so the
  // clicked button shows a spinner instead of silently awaiting a round-trip;
  // Reconnect rides the same set for its in-flight spinner.
  const [pendingMcp, setPendingMcp] = useState<Set<string>>(new Set())
  // Monotonic per-server epoch for toggleMcp's self-heal reads — see
  // toggleMcp. Ref, not state: bumping it must not re-render, only
  // invalidate stale async clears.
  const mcpToggleEpochs = useRef(new Map<string, number>())
  // In-flight first-party toggle names (mirror of pendingMcp for the
  // first-party section) so the card shows the same spinner the MCP cards do.
  const [pendingFirstParty, setPendingFirstParty] = useState<Set<string>>(new Set())
  const [mcpOverride, setMcpOverride] = useState<Record<string, Partial<McpServerStatus>>>({})
  const clearMcpOverride = useCallback((name: string) => {
    setMcpOverride((o) => {
      if (!(name in o)) return o
      const { [name]: _dropped, ...rest } = o
      return rest
    })
  }, [])
  // One-shot guard so opening the Plugins tab auto-loads the plugin list
  // exactly once per mount (the panel remounts per session via key=).
  const pluginsAutoLoadedRef = useRef(false)
  const [showMarketplace, setShowMarketplace] = useState(false)
  // Active tab. Mirrors the global settings modal's tabbed layout so the
  // session panel reads as one long scroll no more — each concern is its
  // own tab (General controls, Context usage, Plugins, MCP servers).
  const [tab, setTab] = useState<SettingsTab>('general')
  const t = useT('settingsPanel')
  const tRuntime = useT('runtime')
  const tStatus = useT('status')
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
        { key: 'agents', label: t('tab.agents') },
        { key: 'tools', label: t('tab.tools') },
        { key: 'hooks', label: t('tab.hooks') },
      ],
    },
    {
      key: 'integrations',
      label: t('tab.integrations'),
      tabs: [
        { key: 'mcp', label: t('tab.mcpServers') },
        { key: 'plugins', label: t('tab.plugins') },
      ],
    },
    {
      key: 'diagnostics',
      label: t('tab.diagnostics'),
      tabs: [
        { key: 'context', label: t('tab.context') },
        { key: 'usage', label: t('tab.usage') },
        { key: 'performance', label: t('tab.performance') },
        { key: 'diagnostics', label: t('tab.diagnostics') },
      ],
    },
  ], [t])
  // Locked-feature gates: each surface reads its own capability boolean
  // projected from the provider registry into SessionInfo. `!== false` keeps
  // legacy frames (booleans undefined) claude-compatible; explicit false
  // shows the surface locked with a LockedFeatureNotice instead of hiding it.
  const pluginsSupported = session.pluginsSupported !== false
  const hooksSupported = session.hooksSupported !== false

  // Effective UI prefs: a per-session override wins, else the global default.
  // Resolved via the shared resolver so the override UI hints stay in sync
  // with Chat/ChatPanel. `firstPartyTools` is read directly off globalPrefs
  // in the first-party display chain (no per-session session-prefs field).
  const sessionPrefs = resolveSessionPrefs(session, globalPrefs)
  const effShowPinned = sessionPrefs.showPinnedUserMessage
  const effAutoRecap = sessionPrefs.autoRecap
  const effToolGroupCards = sessionPrefs.toolGroupCards
  const effAutoExpandRunningGroups = sessionPrefs.autoExpandRunningGroups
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
      toolGroupCards?: boolean | null
      autoExpandRunningGroups?: boolean | null
    },
  ) => {
    try {
      const r = await api.post<{ session: SessionInfo }>(`/sessions/${session.id}/prefs`, partial)
      onSessionUpdate(r.session)
    } catch (e) {
      toast.error(tRuntime('settings.updatePreferenceFailed', { message: (e as Error).message }))
    }
  }

  /** Per-session first-party tool server override (e.g. the `git-tools` git
   *  server). `null` clears the override to re-inherit the global default.
   *  Immediate on live sessions (the server re-injects via setMcpServers). */
  const toggleFirstParty = async (name: string, enabled: boolean | null) => {
    setPendingFirstParty((s) => new Set(s).add(name))
    try {
      const r = await api.post<ToolsToggleResponse>(
        `/sessions/${session.id}/tools/${encodeURIComponent(name)}/toggle`,
        { enabled },
      )
      onSessionUpdate(r.session)
    } catch (e) {
      toast.error(tRuntime('settings.updateFieldFailed', { field: name, message: (e as Error).message }))
    } finally {
      setPendingFirstParty((s) => {
        const n = new Set(s)
        n.delete(name)
        return n
      })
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
  // The marketplace overlay is portaled to <body>, so it lives OUTSIDE App's
  // global Escape chain (which would otherwise close the settings panel
  // underneath it, orphaning the portal on screen). It's rendered as
  // <Overlay variant="marketplace" portal>, which registers in the escape
  // stack: the settings overlay is registered first, so the marketplace lands
  // on top and wins by containment — one Esc dismisses just the marketplace
  // and leaves the settings panel open.

  // Load the model list and MCP status when the panel opens. Parent
  // remounts this component on session switch (via `key={session.id}`),
  // so there's no need to imperatively reset state here. The MCP calls
  // forward SDK control requests to the subprocess — if the session isn't
  // running the server returns 410; skip them rather than surface noise.
  //
  // Models come from useModelOptions (profile-aware; falls back to
  // /api/config for the active profile). The SDK's supportedModels
  // (/api/sessions/:id/models) are deliberately NOT queried: the
  // gateway advertises extra models (e.g. *-omni) the user didn't
  // configure, so the picker would show entries beyond the list.
  // The single /mcp-config read, shared by the mount effect and the MCP
  // installer's post-save refresh — one copy of the timeout, payload
  // validation, and settle/error bookkeeping so the two callers can't drift.
  // A success always clears the error latch; a failure latches it (the tab
  // renders the neutral fallback box) until the next successful read.
  const refetchGlobalServers = useCallback(async (signal?: AbortSignal) => {
    try {
      const gcResult = await api.get<{ servers: McpServerConfigMeta[] }>(
        '/mcp-config',
        // Local-disk store read — 3s is generous. A short explicit timeout
        // keeps a wedged backend from holding every MCP card behind the
        // settle gate for the full transport timeout; on timeout the error
        // fallback renders instead (bounded: worst case a few seconds of
        // skeleton, not the 30s transport default).
        { signal, timeoutMs: 3_000 },
      )
      if (signal?.aborted) return
      // Validate the payload shape before it reaches render: a malformed
      // response must degrade to an empty store, not crash the memos.
      setGlobalServers(Array.isArray(gcResult?.servers) ? gcResult.servers : [])
      setGlobalNamesError(false)
    } catch {
      // Non-fatal: keep the payload as-is and mark provenance unknown —
      // the tab renders the neutral fallback box rather than partitioning
      // on empty sets (every global server would be mislabeled).
      if (signal?.aborted) return
      setGlobalNamesError(true)
    } finally {
      if (!signal?.aborted) setGlobalNamesSettled(true)
    }
  }, [])

  useEffect(() => {
    // Global MCP config is a local-disk store read — cheap, session-
    // independent, and fetched for NON-running sessions too: the MCP tab's
    // provenance boxes partition snapshot-derived cards by global
    // membership, which must not depend on a live subprocess. Keyed to the
    // session ONLY: the running↔dormant flip must not abort and re-issue
    // this read.
    const ac = new AbortController()
    // Async IIFE so every setState inside the helper happens after an await
    // (react-hooks/set-state-in-effect — same shape as the effect below).
    void (async () => {
      await refetchGlobalServers(ac.signal)
    })()
    return () => { ac.abort() }
  }, [session.id, refetchGlobalServers])

  useEffect(() => {
    // NOTE: /context-usage is intentionally NOT fetched here. It's a
    // blocking SDK control request that hangs the whole panel open while
    // the subprocess is mid-turn or the proxy init handshake stalls.
    // ContextBar runs off the WebSocket-pushed `contextUsage` prop
    // instead (zero round-trip); the full breakdown is lazy-loaded only
    // when a detail section is expanded — see loadDetailedUsage().

    // mcp-status forwards an SDK control request to the subprocess and
    // depends on its init handshake — for a non-running session the server
    // returns 410, so skip it rather than surface noise. While the
    // handshake is still in flight (common on proxy backends, or right
    // after spawn) the call times out or fails — and a single failure
    // would otherwise leave the panel stuck on an empty list forever.
    // Retry with a short timeout and exponential backoff so the list
    // fills in once the subprocess is ready.
    if (!session.running) return
    const ac = new AbortController()
    ;(async () => {
      const delays = [0, 1_000, 2_000, 4_000, 8_000, 8_000]
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (delays[attempt] > 0) {
          await new Promise<void>((res) => setTimeout(res, delays[attempt]))
        }
        if (ac.signal.aborted) return
        try {
          const r = await api.get<{ mcp: McpServerStatus[] }>(
            `/sessions/${session.id}/mcp-status`,
            { signal: ac.signal, timeoutMs: 10_000 },
          )
          if (ac.signal.aborted) return
          setMcp(r.mcp)
          setLoadingMeta(false)
          return
        } catch {
          // Failed (timeout / handshake not ready / 410) — fall through to
          // the next backoff attempt. An aborted signal is caught at the
          // top of the next iteration and bails out.
        }
      }
      // Retries exhausted: stop the skeleton so the empty-state note shows.
      if (!ac.signal.aborted) setLoadingMeta(false)
    })()
    return () => { ac.abort() }
  }, [session.id, session.running])

  // First-party tool server status — cheap (registry-derived, no SDK control
  // request). Fetched per panel mount and server-stamped injection revision;
  // toggles also update it via the toggle POST's fresh SessionInfo.
  useEffect(() => {
    let cancelled = false
    api
      .get<{ tools: FirstPartyToolStatus[] }>(`/sessions/${session.id}/tools`)
      .then((r) => { if (!cancelled) setFirstPartyTools(r.tools) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [session.id, session.firstPartyRevision])

  // Lazy-load the full context-usage breakdown (skills / agents /
  // memoryFiles / mcpTools / categories). This is the BLOCKING SDK control
  // request we deliberately keep off the panel-open path; it fires when the
  // user opens the Context or Skills tab (see the effect below) or expands
  // the raw-JSON disclosure. Fetched once per panel mount.
  // Monotonic token for the detailed fetch. reloadSkills re-arms the
  // one-shot guard mid-flight, so two GETs CAN overlap (retry link /
  // disclosure / reload are independent entry points); only the LATEST
  // request may write state — a stale pre-reload response landing last
  // must not silently overwrite fresh numbers.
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

  // Opening the Context or Skills tab IS the request for the breakdown —
  // don't make the user expand a disclosure to trigger it. Same one-shot
  // guard as above makes this idempotent with the disclosure's own
  // onOpenChange trigger. Deferred through setTimeout so the synchronous
  // setLoadingUsage inside loadDetailedUsage never runs during the effect
  // body (react-hooks/set-state-in-effect — same shape as the plugins
  // auto-load effect below).
  useEffect(() => {
    if (tab !== 'context' && tab !== 'skills') return
    if (!session.running || session.terminated) return
    const t = setTimeout(() => loadDetailedUsage(), 0)
    return () => clearTimeout(t)
  }, [tab, session.running, session.terminated, loadDetailedUsage])

  // Merge: WS-pushed lite usage paints the bar and keeps tracking every
  // turn; the detailed REST payload (when loaded) supplies the extra
  // breakdown sections (skills/agents/memoryFiles/mcpTools). We spread
  // detailedUsage FIRST and contextUsage LAST so the live lite fields
  // (totalTokens/maxTokens/percentage/model) always win — otherwise the
  // one-shot detailed snapshot would shadow the live prop and freeze the
  // ContextBar at the moment the user first expanded the breakdown.
  // Memoized on identity: a fresh literal every render would defeat
  // ContextComposition's memo (re-render on every unrelated panel state
  // change, e.g. title typing).
  const usage: ContextUsage | null = useMemo(
    () => (detailedUsage || contextUsage ? { ...detailedUsage, ...contextUsage } : null),
    [detailedUsage, contextUsage],
  )

  // ── Auto-compact window ──
  // Display-only (ContextBar): the drag-to-pin feature was removed. Set the
  // window on the New session form or mid-session via the CLI's /autocompact.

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

  const applySettings = async () => {
    let parsed: unknown
    try {
      parsed = JSON.parse(settingsText || '{}')
    } catch (e) {
      toast.error(tRuntime('settings.invalidJson', { message: (e as Error).message }))
      return
    }
    await runAndRefresh(() =>
      api.post<{ session: SessionInfo }>(`/sessions/${session.id}/settings`, { settings: parsed }),
    )
  }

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

  // ── Auto-memory (enable / directory / auto-dream) ──────────────────
  // Persisted per-session intent: forwarded to the SDK via
  // applyFlagSettings and re-applied on every re-spawn, so unlike the
  // FlagSettingsEditor above these survive resume / fork / clear.
  // Dormant sessions have no live Query (setMemorySettings 404s), so the
  // controls are disabled until resumed. A provider without the memory
  // pipeline (memorySupported === false) locks them permanently — the
  // section stays visible with a LockedFeatureNotice.
  const memoryLocked = session.memorySupported === false
  const memoryDisabled = busy || session.terminated || !session.running || memoryLocked
  // Bumped after every successful memory write so the read-only file list
  // below re-reads the store (a model-written file needs a manual refresh —
  // the panel cannot know about writes that never crossed this route).
  const [memoryRefreshToken, setMemoryRefreshToken] = useState(0)

  const changeMemory = (
    partial: { autoMemoryEnabled?: boolean | null; autoMemoryDirectory?: string | null; autoDreamEnabled?: boolean | null },
  ) =>
    runAndRefresh(async () => {
      const res = await api.post<{ session: SessionInfo }>(`/sessions/${session.id}/memory`, partial)
      setMemoryRefreshToken((n) => n + 1)
      return res
    })

  // Editable memory directory — seeded from the server value and synced while
  // unfocused by the shared draft hook. Clearing commits null (the default).
  const memoryDirSource = session.memory?.autoMemoryDirectory ?? ''
  const memoryDir = useSyncedCommitDraft({ source: memoryDirSource, onCommit: commitMemoryDir })

  async function commitMemoryDir(draft: string): Promise<void> {
    const dir = draft.trim()
    if (dir === memoryDirSource) {
      memoryDir.reset()
      return
    }
    await runAndRefresh(async () => {
      const res = await api.post<{ session: SessionInfo }>(`/sessions/${session.id}/memory`, { autoMemoryDirectory: dir || null })
      setMemoryRefreshToken((n) => n + 1)
      return res
    })
  }

  const refreshMcp = async (timeoutMs?: number): Promise<McpServerStatus[] | undefined> => {
    try {
      const r = await api.get<{ mcp: McpServerStatus[] }>(`/sessions/${session.id}/mcp-status`, {
        timeoutMs,
      })
      setMcp(r.mcp)
      return r.mcp
    } catch { /* ignore — non-fatal status refresh */ }
  }

  const reconnectMcp = async (name: string) => {
    if (pendingMcp.has(name)) return
    // In-flight feedback mirrors toggleMcp: mark the name pending so the card
    // swaps the action buttons for a spinner until the round-trip resolves.
    setPendingMcp((s) => new Set(s).add(name))
    try {
      await api.post(`/sessions/${session.id}/mcp/${encodeURIComponent(name)}/reconnect`)
      // mcp-status is a hang-prone SDK control read (the mount effect caps it
      // at 10s + backoff), so bound this follow-up read rather than let the
      // pending spinner ride out the 30s default timeout.
      const fresh = await refreshMcp(10_000)
      const status = fresh?.find((s) => s.name === name)?.status
      // A Reconnect button is only reachable when the card isn't 'disabled',
      // so the only optimistic override that can coexist with it is an
      // unconfirmed Enable's 'pending'. Drop it once the read confirms the
      // server moved to a real state; a 'disabled' read (or a read that didn't
      // land) still means the SDK hasn't caught up, so keep it rather than
      // regress the card to the pre-toggle state.
      if (status && status !== 'disabled') {
        clearMcpOverride(name)
      }
      // Match toast severity to the confirmed outcome: a live connection is a
      // success, a confirmed 'failed' is an error, and anything unconfirmed
      // (still settling, needs-auth, or a flaky read that didn't land) is an
      // acknowledgement — never a false green success over a red card.
      if (status === 'connected') {
        toast.success(tRuntime('settings.mcpReconnected', { name }))
      } else if (status === 'failed') {
        toast.error(tRuntime('settings.mcpReconnectUnconfirmed', { name }))
      } else {
        toast.info(tRuntime('settings.mcpReconnectRequested', { name }))
      }
    } catch (e) {
      // Server errors are already self-describing (e.g. "MCP reconnect
      // failed: Connection closed") — no client-side prefix needed. The card
      // is left untouched on failure: no override teardown or background
      // refresh that could contradict the error toast.
      const err = e as ApiError
      toast.error(err.message, apiErrorToastOpts(err))
    } finally {
      setPendingMcp((s) => {
        const n = new Set(s)
        n.delete(name)
        return n
      })
    }
  }

  const toggleMcp = async (name: string, enabled: boolean) => {
    if (pendingMcp.has(name)) return
    // Monotonic per-server epoch: the fire-and-forget self-heal below
    // resolves AFTER pendingMcp is cleared, so the user can start a NEW
    // toggle (of this or any server) before it lands. A stale read confirming
    // an OLD direction must not clear a NEWER toggle's optimistic override.
    const epoch = (mcpToggleEpochs.current.get(name) ?? 0) + 1
    mcpToggleEpochs.current.set(name, epoch)
    // Optimistic status shown while the round-trip is in flight. Disable lands
    // on 'disabled'; Enable passes through 'pending' on its way to connected.
    const optimisticStatus: McpServerStatus['status'] = enabled ? 'pending' : 'disabled'
    // Confirm against a direction-aware predicate, not a single expected value:
    // Disable is done once the SDK reports 'disabled'; Enable is done once it
    // reports anything *but* 'disabled' (connected / failed / needs-auth …).
    // Equality against 'pending' would never match a successful Enable that
    // lands as 'connected', leaving the card stuck on the optimistic state.
    const isConfirmed = (s: McpServerStatus['status'] | undefined): boolean =>
      s === undefined ? false : enabled ? s !== 'disabled' : s === 'disabled'
    setPendingMcp((s) => new Set(s).add(name))
    // Optimistically flip the card so the dot + button react instantly —
    // don't make the user wait on the SDK round-trip to see anything happen.
    setMcpOverride((o) => ({ ...o, [name]: { ...o[name], status: optimisticStatus } }))
    try {
      await api.post(`/sessions/${session.id}/mcp/${encodeURIComponent(name)}/toggle`, { enabled })
      // Cap the confirm-read like reconnectMcp does: mcp-status is a
      // hang-prone SDK control read, and letting it hit the catch below would
      // report a SUCCESSFUL toggle as a failure and revert the optimistic
      // card. refreshMcp swallows its own errors — an unconfirmed read keeps
      // the override so the card doesn't flicker back to the pre-toggle state;
      // a later refresh corrects it.
      const fresh = await refreshMcp(10_000)
      if (isConfirmed(fresh?.find((s) => s.name === name)?.status)) {
        clearMcpOverride(name)
      } else if (fresh === undefined) {
        // The capped confirm-read didn't land at all. Schedule one uncapped
        // self-heal read so a slow-but-successful status fetch still resolves
        // the optimistic override — otherwise the card sits on 'pending'
        // until the user's next action (the mcp fetch otherwise runs once on
        // mount and after actions). The epoch guard drops the self-heal when
        // a newer toggle has started: a stale read confirming THIS direction
        // must not wipe the newer toggle's override.
        void refreshMcp().then((r) => {
          if (epoch !== mcpToggleEpochs.current.get(name)) return
          if (isConfirmed(r?.find((s) => s.name === name)?.status)) {
            clearMcpOverride(name)
          }
        })
      }
    } catch (e) {
      const err = e as ApiError
      toast.error(err.message, apiErrorToastOpts(err))
      // Revert to the real status — drop the optimistic override and re-sync.
      clearMcpOverride(name)
      void refreshMcp()
    } finally {
      setPendingMcp((s) => {
        const n = new Set(s)
        n.delete(name)
        return n
      })
    }
  }

  const [reloadingPlugins, setReloadingPlugins] = useState(false)
  const reloadPlugins = async () => {
    if (reloadingPlugins) return
    setReloadingPlugins(true)
    try {
      const res = await api.post<{ result: { plugins?: Plugin[] } }>(`/sessions/${session.id}/plugins/reload`)
      if (res.result?.plugins) setReloadedPlugins(res.result.plugins)
      await refreshMcp()
      onPluginsReloaded?.()
    } catch (e) {
      toast.error(tRuntime('settings.pluginsReloadFailed', { message: (e as Error).message }))
    } finally {
      setReloadingPlugins(false)
    }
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

  // Global MCP servers not yet connected to this session.
  // Prefer the snapshot-derived mcpServerNames (reliable, arrives via WS)
  // over the mcp-status result (flaky SDK control request that may fail).
  // First-party in-process servers (e.g. `git-tools`) are managed by their own
  // section below, not the MCP server management list — exclude them from the
  // SDK-reported status so they never render a reconnect/toggle card. Names
  // come from GET /sessions/:id/tools; fall back to the known git-tools name
  // before that fetch lands.
  const firstPartyNames = useMemo(
    () => new Set(firstPartyTools.length > 0 ? firstPartyTools.map((t) => t.name) : [GIT_TOOLS_SERVER_NAME]),
    [firstPartyTools],
  )
  const mcpSdkList = useMemo(() => mcp.filter((s) => !firstPartyNames.has(s.name)), [mcp, firstPartyNames])

  // Fallback to mcp for sessions created before mcpServerNames was added.
  const availableMcpNames = useMemo(() => {
    const currentNames = new Set(
      session.mcpServerNames ?? mcpSdkList.map((s) => s.name),
    )
    return [...globalMcpNames].filter((n) => !currentNames.has(n)).sort()
  }, [session.mcpServerNames, mcpSdkList, globalMcpNames])

  // Merge the SDK-reported mcp list with session.mcpServerNames so that
  // servers known to be connected (from the snapshot) always show up —
  // even when the mcp-status SDK control request fails or times out.
  // Servers present in mcpServerNames but missing from mcp are rendered
  // as "pending" cards (the existing McpServerCard already styles that
  // status and shows a Reconnect button).
  const effectiveMcp = useMemo(() => {
    const names = session.mcpServerNames
    if (!names || names.length === 0) return mcpSdkList
    const byName = new Map(mcpSdkList.map((s) => [s.name, s]))
    const result: McpServerStatus[] = []
    for (const name of names) {
      result.push(byName.get(name) ?? { name, status: 'pending' })
    }
    // Append SDK-reported servers NOT in mcpServerNames (inline / session-only).
    for (const s of mcpSdkList) {
      if (!names.includes(s.name)) result.push(s)
    }
    return result
  }, [session.mcpServerNames, mcpSdkList])
  // Apply optimistic overrides (toggle in-flight) on top of the resolved list.
  const effectiveMcpWithOverride = useMemo(() => {
    if (!mcpOverride || Object.keys(mcpOverride).length === 0) return effectiveMcp
    return effectiveMcp.map((s) =>
      mcpOverride[s.name] ? { ...s, ...mcpOverride[s.name] } : s,
    )
  }, [effectiveMcp, mcpOverride])

  // Partition the effective list into the provenance boxes rendered on the
  // MCP tab. Client-side truth first: a name defined in the global library
  // (disabled included — see allGlobalNames) lands in the Global box; the
  // remainder are session-inline injections (or agent-definition servers).
  // Native's only `source` value is 'sdk' (a host-registered in-process
  // server), so there is no config-scope provenance to bucket separately.
  // Known accepted edge: an inline server deliberately named after a global
  // library entry (inline wins at merge time) still buckets as Global —
  // disambiguating needs server-side provenance stamping on McpServerStatus.
  const { globalMcpServers, sessionMcpServers } = useMemo(() => {
    const globalMcpServers: McpServerStatus[] = []
    const sessionMcpServers: McpServerStatus[] = []
    for (const srv of effectiveMcpWithOverride) {
      if (allGlobalNames.has(srv.name)) globalMcpServers.push(srv)
      else sessionMcpServers.push(srv)
    }
    return { globalMcpServers, sessionMcpServers }
  }, [effectiveMcpWithOverride, allGlobalNames])

  // The two provenance boxes, data-driven so the card wiring is written
  // once (a per-box prop divergence would otherwise be a silent bug).

  // mcp-status is only ever fetched for running sessions (the server 410s
  // it otherwise), so the loading phase only exists for them — deriving
  // here (instead of settling the raw flag in the effect) lets a dormant
  // session reach the "No MCP servers" empty state immediately while
  // leaving the raw loadingMeta untouched for its other consumers.
  const mcpStatusLoading = loadingMeta && session.running
  const mcpBoxes: Array<{ title: string; desc: string; servers: McpServerStatus[]; isGlobal: boolean }> = [
    { title: t('panel.mcp.globalBox'), desc: t('panel.mcp.globalBoxDesc'), servers: globalMcpServers, isGlobal: true },
    { title: t('panel.mcp.sessionBox'), desc: t('panel.mcp.sessionBoxDesc'), servers: sessionMcpServers, isGlobal: false },
  ]

  const addMcpServer = async (name: string) => {
    try {
      setBusy(true)
      // setMcpServers has REPLACE semantics over the dynamic set. Build
      // the new set from the snapshot baseline (reliable) + the new name,
      // then send only the global subset as enabledMcpServers. Inline
      // (non-global) servers already in the session are forwarded via the
      // `servers` map so they aren't dropped by the replace.
      const baseline = new Set(
        session.mcpServerNames ?? mcpSdkList.map((s) => s.name),
      )
      baseline.add(name)
      // enabledMcpServers: only names that exist in the global config.
      const enabledMcpServers = [...baseline]
        .filter((n) => globalMcpNames.has(n))
        .sort()
      // Inline (non-global) session servers — preserve them so replace
      // doesn't silently drop them.
      const servers: Record<string, unknown> = {}
      for (const srv of mcp) {
        if (!globalMcpNames.has(srv.name) && srv.config) {
          servers[srv.name] = srv.config
        }
      }
      const body: { enabledMcpServers: string[]; servers?: Record<string, unknown> } = { enabledMcpServers }
      if (Object.keys(servers).length > 0) body.servers = servers
      await api.post(`/sessions/${session.id}/mcp/servers`, body)
      await refreshMcp()
      toast.success(tRuntime('settings.mcpAdded', { name }))
    } catch (e) {
      toast.error(tRuntime('settings.mcpAddFailed', { message: (e as Error).message }))
    } finally {
      setBusy(false)
    }
  }

  // Auto-load the plugin list the first time the Plugins tab is opened. The
  // reload response carries the plugin NAMES the grouping logic needs to
  // associate skills/agents with their owning plugin (the description's
  // "(plugin)" tag is matched against these names) — without it everything
  // falls back to "Built-in". Fires once per mount; the panel remounts per
  // session, so a new session re-loads. Skipped if a manual reload already
  // populated the list.
  useEffect(() => {
    if (!pluginsSupported) return
    if (tab !== 'plugins') return
    if (pluginsAutoLoadedRef.current) return
    if (!session.running || session.terminated) return
    pluginsAutoLoadedRef.current = true
    // Defer out of the synchronous effect body — reloadPlugins() awaits an
    // HTTP round-trip before any setState, so the state update never happens
    // during this effect's render pass.
    const t = setTimeout(() => { void reloadPlugins() }, 0)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginsSupported, tab, session.running, session.terminated])

  const handleMcpInstallerSave = () => {
    setShowMcpInstaller(false)
    setMcpInstallerEdit(undefined)
    // Refresh both global names and MCP status
    void refetchGlobalServers()
      .catch(() => { /* ignore */ })
    void refreshMcp()
  }

  // Derive plugin groups. The SDK does NOT namespace plugin commands as
  // `plugin:command` — it returns bare skill names and encodes the owning
  // plugin as a leading `(pluginName)` tag in the description (e.g.
  // "(skills) Use this skill…"). We associate a command/agent with a plugin
  // when that tag matches a name from the reloadPlugins response; everything
  // else is genuinely built-in (core CLI commands, core agents).
  const pluginGroups = useMemo(() => {
    const groups = new Map<string, { plugin: Plugin | undefined; commands: SlashCommand[]; agents: AgentInfo[] }>()
    const pluginMeta = new Map(reloadedPlugins.map((p) => [p.name, p]))
    const pluginNames = new Set(reloadedPlugins.map((p) => p.name))
    // Per-group seen-sets guard against residual SDK duplicates (the same
    // skill surfacing twice — see the dedupe note in mp-store).
    const seenCommands = new Map<string, Set<string>>()
    const seenAgents = new Map<string, Set<string>>()

    const keyFor = (description: string | undefined): string => {
      const tag = pluginTagOf(description)
      return tag && pluginNames.has(tag) ? tag : '__builtin__'
    }
    const ensure = (key: string) => {
      if (!groups.has(key)) {
        groups.set(key, { plugin: pluginMeta.get(key), commands: [], agents: [] })
        seenCommands.set(key, new Set())
        seenAgents.set(key, new Set())
      }
      return groups.get(key)!
    }

    for (const cmd of commands) {
      // SDK `builtin` marker is authoritative; fall back to the "(plugin)"
      // description tag only when it's absent.
      const key = cmd.builtin === true ? '__builtin__' : keyFor(cmd.description)
      ensure(key)
      if (seenCommands.get(key)!.has(cmd.name)) continue
      seenCommands.get(key)!.add(cmd.name)
      groups.get(key)!.commands.push(cmd)
    }
    for (const agent of agents) {
      const key = keyFor(agent.description)
      ensure(key)
      if (seenAgents.get(key)!.has(agent.name)) continue
      seenAgents.get(key)!.add(agent.name)
      groups.get(key)!.agents.push(agent)
    }
    // Move built-in group to end
    const result = [...groups.entries()]
    const builtinIdx = result.findIndex(([k]) => k === '__builtin__')
    if (builtinIdx >= 0) {
      const [builtin] = result.splice(builtinIdx, 1)
      result.push(builtin)
    }
    return result
  }, [commands, agents, reloadedPlugins])

  const panelBodyRef = useRef<HTMLDivElement | null>(null)
  const setPanelBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const panelBodyRefMerged = useMergedRef(panelBodyRef, setPanelBodyOs)
  const panelContentRef = useRef<HTMLDivElement | null>(null)
  const heightAnimationKey = [
    tab,
    busy,
    loadingMeta,
    loadingUsage,
    modelOptions.models.length,
    mcp.length,
    commands.length,
    agents.length,
    pluginGroups.length,
    reloadedPlugins.length,
    detailedUsage ? 'detailed' : 'summary',
    usage?.totalTokens ?? 0,
    sessionUsage.loading ? 'usage-loading' : sessionUsage.data ? 'usage-loaded' : 'usage-empty',
  ].join('|')
  const measureSettingsBodyHeight = useCallback(() => {
    const body = panelBodyRef.current
    const content = panelContentRef.current
    if (!body || !content) return null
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
          The module-level SESSION_TAB_GROUPS is fully static: a stable
          identity keeps the memoized nav from re-diffing on WS-driven
          re-renders. Locked tabs (native plugins/hooks) stay selectable and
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
      <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.session.title')}</h4>
          <span className="settings-group-desc">{t('panel.session.desc')}</span>
        </div>
        <SettingsRow stack title={t('panel.session.id')}>
          <HoverHint label={session.id} side="top">
            <div className="settings-readonly-value mono">{session.id}</div>
          </HoverHint>
        </SettingsRow>
        <SettingsRow stack title={t('panel.session.provider')} hint={providerDescription(session.provider, tStatus)}>
          <div className="settings-readonly-value">{providerLabel(session.provider, tStatus)}</div>
        </SettingsRow>
        <SettingsRow stack title={t('panel.session.cwd')}>
          <HoverHint label={session.cwd ?? '—'} side="top">
            <div className="settings-readonly-value mono">{session.cwd ?? '—'}</div>
          </HoverHint>
        </SettingsRow>
        <SettingsRow stack title={t('panel.session.created')}>
          <HoverHint label={new Date(session.createdAt).toLocaleString()} side="top">
            <div className="settings-readonly-value">{new Date(session.createdAt).toLocaleString()}</div>
          </HoverHint>
        </SettingsRow>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.live.title')}</h4>
          <span className="settings-group-desc">{t('panel.live.desc')}</span>
        </div>
        <SettingsRow stack title={<label htmlFor={panelUid + '-title'}>{t('panel.live.titleField')}</label>}>
          <input
            id={panelUid + '-title'}
            ref={titleInputRef}
            className="input"
            value={titleDraft}
            placeholder={t('panel.live.autoPlaceholder')}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                ;(e.currentTarget as HTMLInputElement).blur()
              } else if (e.key === 'Escape') {
                // Only intercept Escape when there are pending edits —
                // otherwise let it propagate so the global Escape chain
                // closes the panel as usual.
                if (titleDraft.trim() !== (session.title ?? '').trim()) {
                  e.preventDefault()
                  e.stopPropagation()
                  skipCommitRef.current = true
                  setTitleDraft(session.title ?? '')
                }
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
        </SettingsRow>
        <SessionProfileSelect session={session} onSessionUpdate={onSessionUpdate} />
        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-model'}>{t('panel.live.model')}</label>}
          hint={t('panel.live.modelHint')}
        >
          <select
            id={panelUid + '-model'}
            className="select"
            value={session.model ?? ''}
            onChange={(e) => void changeModel(e.target.value)}
            disabled={busy || session.terminated}
          >
            <option value="">{t('models.defaultOption')}</option>
            {modelOptions.models.map((m) => (
              <option key={m.id} value={m.id}>
                {/* `||` not `??` — SDK has been observed to return
                 *  display_name as an empty string for some proxy
                 *  providers, which would render a blank label even
                 *  though the id is well-formed. */}
                {m.displayName || m.id}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-permission-mode'}>{t('panel.live.permissionMode')}</label>}
          hint={<>{t('panel.live.permissionHintPrefix')}{' '}
            <code>{CAN_USE_TOOL_CALLBACK}</code> {t('panel.live.permissionHintSuffix')}</>}
        >
          <select
            id={panelUid + '-permission-mode'}
            className="select"
            value={canonicalModeForPreset(presetForMode(session.permissionMode))}
            onChange={(e) => void changePermissionMode(e.target.value as PermissionMode)}
            disabled={busy || session.terminated}
          >
            {PERMISSION_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.mode}>
                {preset.label}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-task-budget'}>{t('panel.live.taskBudget')}</label>}
          hint={t('panel.live.taskBudgetHint')}
        >
          <input
            id={panelUid + '-task-budget'}
            ref={taskBudgetInputRef}
            className="input"
            type="text"
            inputMode="numeric"
            placeholder={t('panel.live.nonePlaceholder')}
            value={taskBudgetDraft}
            onChange={(e) => setTaskBudgetDraft(e.target.value)}
            onBlur={() => void commitTaskBudget()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
        </SettingsRow>

        <div className="settings-group-body">
          <FlagSettingsEditor
            value={settingsText}
            onChange={setSettingsText}
            disabled={busy || session.terminated}
          />
          <button className="btn btn-primary settings-apply-btn" onClick={applySettings} disabled={busy || session.terminated}>
            {t('panel.live.apply')}
          </button>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.memory.title')}</h4>
          <span className="settings-group-desc">
            {/* A locked provider never unlocks on resume — the notice below
                carries the explanation instead of the resume hint. */}
            {!memoryLocked && !session.running && !session.terminated
              ? t('panel.memory.descResume')
              : t('panel.memory.desc')}
          </span>
        </div>
        {memoryLocked && <LockedFeatureNotice />}
        <SettingsRow
          title={t('panel.memory.autoTitle')}
          hint={<>{t('panel.memory.autoHint')}{' '}
            {session.memory?.autoMemoryEnabled === undefined
              ? t('panel.memory.notSetProject')
              : session.memory.autoMemoryEnabled
                ? t('panel.memory.isEnabled')
                : t('panel.memory.isDisabled')}
            {session.memory?.autoMemoryEnabled !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={memoryDisabled}
                onClick={() => void changeMemory({ autoMemoryEnabled: null })}
              >
                {t('panel.memory.resetDefault')}
              </button>
            )}</>}
        >
          <Switch
            label={t('panel.memory.autoTitle')}
            checked={session.memory?.autoMemoryEnabled === true}
            disabled={memoryDisabled}
            onChange={(next) => void changeMemory({ autoMemoryEnabled: next })}
          />
        </SettingsRow>

        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-memory-dir'}>{t('panel.memory.dirTitle')}</label>}
          hint={<>{t('panel.memory.dirHintPrefix')} <code>{TILDE_HOME_DIR}</code>{t('panel.memory.dirHintSuffix')}
            {session.memory?.autoMemoryDirectory !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={memoryDisabled}
                onClick={() => void changeMemory({ autoMemoryDirectory: null })}
              >
                {t('panel.memory.resetDefault')}
              </button>
            )}</>}
        >
          <input
            id={panelUid + '-memory-dir'}
            type="text"
            className="input"
            placeholder={MEMORY_DIR_PLACEHOLDER}
            disabled={memoryDisabled}
            {...memoryDir.inputProps}
          />
        </SettingsRow>

        <SettingsRow
          title={t('panel.memory.dreamTitle')}
          hint={<>{t('panel.memory.dreamHint')}{' '}
            {session.memory?.autoDreamEnabled === undefined
              ? t('panel.memory.notSetServer')
              : session.memory.autoDreamEnabled
                ? t('panel.memory.isEnabled')
                : t('panel.memory.isDisabled')}
            {session.memory?.autoDreamEnabled !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={memoryDisabled}
                onClick={() => void changeMemory({ autoDreamEnabled: null })}
              >
                {t('panel.memory.resetDefault')}
              </button>
            )}</>}
        >
          <Switch
            label={t('panel.memory.dreamTitle')}
            checked={session.memory?.autoDreamEnabled === true}
            disabled={memoryDisabled}
            onChange={(next) => void changeMemory({ autoDreamEnabled: next })}
          />
        </SettingsRow>

        <MemoryStoreList
          sessionId={session.id}
          enabled={session.memory?.autoMemoryEnabled}
          refreshToken={memoryRefreshToken}
          locked={memoryLocked}
        />
      </section>

      </div>
      )}

      {tab === 'appearance' && (
      <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.display.title')}</h4>
          <span className="settings-group-desc">
            {t('panel.display.desc')}
          </span>
        </div>
        {/* The switch reflects the EFFECTIVE value (session override ??
            global); toggling writes a per-session override. "Reset" clears
            the override so the session re-inherits the global default live. */}
        <SettingsRow
          title={t('display.pinnedTitle')}
          hint={<> {t('display.pinnedHint')}{' '}
            {session.showPinnedUserMessage === undefined
              ? t('panel.display.inheritingGlobal', {
                state: globalPrefs.showPinnedUserMessage ? t('state.on') : t('state.off'),
              })
              : t('panel.display.override')}
            {session.showPinnedUserMessage !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={busy || session.terminated}
                onClick={() => void changePref({ showPinnedUserMessage: null })}
              >
                {t('panel.display.resetInherit')}
              </button>
            )}</>}
        >
          <Switch
            label={t('panel.display.pinnedTitle')}
            checked={effShowPinned}
            disabled={busy || session.terminated}
            onChange={(next) => void changePref({ showPinnedUserMessage: next })}
          />
        </SettingsRow>

        <SettingsRow
          title={t('display.recapTitle')}
          hint={<> {t('display.recapHint')}{' '}
            {session.autoRecap === undefined
              ? t('panel.display.inheritingGlobal', {
                state: globalPrefs.autoRecap ? t('state.on') : t('state.off'),
              })
              : t('panel.display.override')}
            {session.autoRecap !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={busy || session.terminated}
                onClick={() => void changePref({ autoRecap: null })}
              >
                {t('panel.display.resetInherit')}
              </button>
            )}</>}
        >
          <Switch
            label={t('display.recapTitle')}
            checked={effAutoRecap}
            disabled={busy || session.terminated}
            onChange={(next) => void changePref({ autoRecap: next })}
          />
        </SettingsRow>

        <SettingsRow
          title={t('display.cardsTitle')}
          hint={<> {t('display.cardsHint')}{' '}
            {session.toolGroupCards === undefined
              ? t('panel.display.inheritingGlobal', {
                state: globalPrefs.toolGroupCards ? t('state.on') : t('state.off'),
              })
              : t('panel.display.override')}
            {session.toolGroupCards !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={busy || session.terminated}
                onClick={() => void changePref({ toolGroupCards: null })}
              >
                {t('panel.display.resetInherit')}
              </button>
            )}</>}
        >
          <Switch
            label={t('display.cardsTitle')}
            checked={effToolGroupCards}
            disabled={busy || session.terminated}
            onChange={(next) => void changePref({ toolGroupCards: next })}
          />
        </SettingsRow>

        {/* Sub-setting of the row above. Hidden while the effective parent is
            off — the override value (if any) is kept and reappears with the
            parent. Gated on the EFFECTIVE parent so a session whose override
            re-enables the cards gets the sub-row back. */}
        {effToolGroupCards && (
          <SettingsRow
            rowClassName="settings-row-sub"
            title={t('display.expandTitle')}
            hint={<> {t('display.expandHint')}{' '}
              {session.autoExpandRunningGroups === undefined
                ? t('panel.display.inheritingGlobal', {
                  state: globalPrefs.autoExpandRunningGroups ? t('state.on') : t('state.off'),
                })
                : t('panel.display.override')}
              {session.autoExpandRunningGroups !== undefined && (
                <button
                  type="button"
                  className="settings-reset-link"
                  disabled={busy || session.terminated}
                  onClick={() => void changePref({ autoExpandRunningGroups: null })}
                >
                  {t('panel.display.resetInherit')}
                </button>
              )}</>}
          >
            <Switch
              label={t('display.expandTitle')}
              checked={effAutoExpandRunningGroups}
              disabled={busy || session.terminated}
              onChange={(next) => void changePref({ autoExpandRunningGroups: next })}
            />
          </SettingsRow>
        )}

      </section>
      </div>
      )}

      {tab === 'context' && (
      <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.context.title')}</h4>
          <span className="settings-group-desc">{t('panel.context.desc')}</span>
        </div>
        <div className="settings-group-body">
          {/* ContextBar runs off the WS-pushed lite usage — paints instantly,
              no blocking request. The full breakdown (composition table and
              agents below) comes from the detailed fetch, which the tab-open
              effect fires automatically for running sessions. */}
          <ContextBar usage={usage} />
          <span className="hint">
            {usage?.autoCompactEnabled === false
              ? t('panel.context.autoCompactOff')
              : t('panel.context.autoCompactMarker')}
          </span>
          <span className="hint">
            {t('panel.context.autoCompactWhere')}
          </span>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.context.compositionTitle')}</h4>
          <span className="settings-group-desc">
            {t('panel.context.compositionDesc')}
          </span>
        </div>
        <div className="settings-group-body">
          {/* Composition table — the SDK's canonical categories rows
              (kind-badged). Skill loading policy and the per-skill token
              detail live on their own Skills tab. error is gated on
              liveness: a dormant session gets the resume hint below instead
              of a retry that would silently no-op. */}
          <ContextComposition
            usage={usage}
            loading={loadingUsage}
            error={usageError && session.running}
            onRetry={loadDetailedUsage}
          />
          {!session.running && !session.terminated && (
            <span className="hint">{t('panel.context.resumeHint')}</span>
          )}
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.context.detailsTitle')}</h4>
          <span className="settings-group-desc">{t('panel.context.detailsDesc')}</span>
        </div>
        <div className="settings-group-body">
          {usage?.agents && (
            <AnimatedDetails
              className="settings-detail"
              summary={t('panel.context.agentsSummary', {
                count: usage.agents.agents?.length ?? 0,
                tokens: formatTokens(usage.agents.tokenCount),
              })}
            >
              <div className="settings-detail-body">
                {usage.agents.agents?.map((a, i) => (
                  <div key={i} className="settings-kv-row">
                    <code>{a.agentType}</code>
                    <span className="settings-kv-source">{a.source}</span>
                    <span className="settings-kv-tokens">{formatTokens(a.tokens)}</span>
                  </div>
                ))}
              </div>
            </AnimatedDetails>
          )}
          {/* Always-present disclosure: opening it triggers the lazy fetch of
              the full breakdown (a no-op when the tab-open effect already
              fired — the one-shot guard dedupes). */}
          <AnimatedDetails
            className="settings-detail"
            onOpenChange={(nextOpen) => { if (nextOpen) loadDetailedUsage() }}
            summary={!detailedUsage && loadingUsage
              ? t('panel.context.detailedLoading')
              : t('panel.context.detailed')}
          >
            <pre className="tool-input settings-raw-pre">
              {detailedUsage
                ? formatJson(detailedUsage)
                : loadingUsage
                  ? t('state.loading')
                  : usage
                    ? formatJson(usage)
                    : '-'}
            </pre>
          </AnimatedDetails>
        </div>
      </section>
      </div>
      )}

      {tab === 'skills' && (
      <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.skills.policyTitle')}</h4>
          <span className="settings-group-desc">
            {t('panel.skills.policyDesc')}
          </span>
        </div>
        <div className="settings-group-body">
          <SessionSkillPolicyCard
            session={session}
            disabled={busy || session.terminated}
            onApply={setSkillOverride}
          />
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.skills.loadedTitle')}</h4>
          <span className="settings-group-desc">{t('panel.skills.loadedDesc')}</span>
        </div>
        <div className="settings-group-body">
          {usage?.skills && (
            <div className="settings-skill-reload-row">
              <AnimatedDetails
                className="settings-detail"
                summary={t('panel.skills.summary', {
                  loaded: usage.skills.includedSkills,
                  total: usage.skills.totalSkills,
                  tokens: formatTokens(usage.skills.tokenCount),
                })}
              >
                <div className="settings-detail-body">
                  <LoadedSkillsRows
                    rows={usage.skills.skillFrontmatter ?? []}
                    cwd={session.cwd}
                  />
                </div>
              </AnimatedDetails>
              {/* Also disabled for dormant sessions: a cached breakdown keeps
                  the row visible after running→dormant (the panel is keyed by
                  session id, not liveness), but the reload POST would 410 and
                  the follow-up refetch could never run. */}
              <button className="btn btn-sm" onClick={reloadSkills} disabled={busy || session.terminated || !session.running || reloadingSkills || loadingUsage}>
                {reloadingSkills ? <IconLoader size={12} className="settings-card-spin" /> : t('panel.skills.reload')}
              </button>
            </div>
          )}
          {/* The token detail rides the live-only detailed read; surface its
              non-success states instead of silently rendering nothing. The
              error hint is gated on usageError ALONE (plus !loadingUsage): a
              failed refresh must stay visible even while stale rows render,
              but not double up with the loading hint during a retry. */}
          {!session.running && !session.terminated && (
            <span className="hint">{t('panel.skills.resumeHint')}</span>
          )}
          {/* Shown for BOTH the initial load and a reload-triggered refetch —
              gating it on !usage?.skills would leave a refresh spinning with
              stale rows and no visible reason for the disabled button. */}
          {session.running && loadingUsage && (
            <span className="hint">{t('panel.skills.loading')}</span>
          )}
          {session.running && usageError && !loadingUsage && (
            <span className="hint">
              {usage?.skills
                ? t('panel.skills.refreshFailed') + ' '
                : t('panel.skills.loadFailed') + ' '}
              <button type="button" className="settings-reset-link" onClick={loadDetailedUsage}>{t('panel.skills.retryLink')}</button>
            </span>
          )}
        </div>
      </section>
      </div>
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

      {tab === 'plugins' && (
      pluginsSupported ? (
      <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('panel.plugins.title')}</h4>
            <div className="settings-section-head-actions">
              <button className="btn btn-sm" onClick={reloadPlugins} disabled={busy || session.terminated || reloadingPlugins}>
                {reloadingPlugins ? <IconLoader size={12} className="settings-card-spin" /> : t('panel.plugins.reload')}
              </button>
            </div>
          </div>
          <span className="settings-group-desc">{t('panel.plugins.desc')}</span>
        </div>
        <div className="settings-group-body settings-carded-group-body">
          {/* Plugin load failures the CLI reported on this session's latest
              system/init frame (SDK 0.3.295 `plugin_errors`). A plugin that
              did not load at all is absent from the loaded-plugins list
              below, so this card is the only place its absence is explained.
              Empty list = clean load — render nothing. */}
          {(session.pluginErrors?.length ?? 0) > 0 && (
            <div className="plugin-errors-note" role="alert">
              {session.pluginErrors!.map((e, i) => (
                <div key={`${e.plugin}-${i}`} className="plugin-error-row">
                  <span className="plugin-error-name">{e.plugin}</span>
                  <span className="plugin-error-type">{e.type}</span>
                  <span className="plugin-error-message">{e.message}</span>
                  {e.path && <span className="plugin-error-path">{e.path}</span>}
                </div>
              ))}
            </div>
          )}
          {pluginGroups.length === 0 && !commands.length && (
            <div className="settings-note">{t('panel.plugins.none')}</div>
          )}
          {pluginGroups.map(([key, group]) => (
            <PluginCard
              key={key}
              name={key === '__builtin__' ? BUILTIN_PLUGIN_NAME : key}
              plugin={group.plugin}
              commands={group.commands}
              agents={group.agents}
              sessionId={session.id}
              sessionEnabledPlugins={session.enabledPlugins}
              disabled={busy || session.terminated}
            />
          ))}
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('panel.marketplaceTitle')}</h4>
            <div className="settings-section-head-actions">
              <button className="btn btn-sm" onClick={() => setShowMarketplace(true)}>
                {t('panel.browsePlugins')}
              </button>
            </div>
          </div>
          <span className="settings-group-desc">{t('panel.marketplaceDesc')}</span>
        </div>
      </section>
      </div>
      ) : (
        /* Locked: the leaf stays visible and selectable; the panel explains
           the lock instead of offering reload/browse actions that would 501.
           The auto-load effect is gated on the same flag, so no reload fires. */
        <div className="settings-stack">
          <LockedFeatureNotice />
        </div>
      )
      )}

      {tab === 'mcp' && (
      <div className="settings-stack">
        <div className="settings-tab-head">
          <h4>{t('panel.mcp.title')}</h4>
          <div className="settings-section-head-actions">
            <button
              className="btn btn-sm"
              onClick={() => { setMcpInstallerEdit(undefined); setShowMcpInstaller(true) }}
            >
              {t('panel.mcp.manage')}
            </button>
          </div>
        </div>
        {/* One boxed group per provenance (empty boxes stay unrendered), so a
            card's source is readable from its container alone; the per-card
            badges remain as the per-entry confirmation. The boxes wait for
            the global-names read to settle: partitioning before that would
            flash global servers as "Session only" (no source marker yet,
            membership unknown). The read is a local store fetch bounded at
            3s — normally milliseconds; a wedged backend degrades to the
            error fallback box, never an unbounded skeleton. */}
        {firstPartyTools.length > 0 && (
          <section className="settings-group">
            <div className="settings-group-head">
              <h4>{t('panel.mcp.builtinTitle')}</h4>
              <span className="settings-group-desc">
                {t('panel.mcp.builtinDesc', { product: CLAUDE_REACT_WEB_NAME })}
              </span>
            </div>
            <div className="settings-group-body settings-carded-group-body">
              {firstPartyTools.map((tool) => {
                const override = session.firstPartyTools?.[tool.name]
                // Display chain mirrors the server's firstPartyEnabled:
                // session override → global structured default → the live
                // tool status (last known injection state). The global map is
                // read straight off globalPrefs, so a global-settings save
                // updates open panels in place — no /tools refetch needed.
                const enabled = override ?? globalPrefs.firstPartyTools?.[tool.name]?.enabled ?? tool.enabled
                return (
                  <FirstPartyStatusCard
                    key={tool.name}
                    tool={tool}
                    enabled={enabled}
                    hasOverride={override !== undefined}
                    disabled={busy || session.terminated}
                    pending={pendingFirstParty.has(tool.name)}
                    onToggle={(next) => void toggleFirstParty(tool.name, next)}
                    onReset={() => void toggleFirstParty(tool.name, null)}
                  />
                )
              })}
            </div>
          </section>
        )}
        {(!globalNamesSettled || (mcpStatusLoading && effectiveMcpWithOverride.length === 0)) && <Skeleton rows={2} />}
        {globalNamesSettled && !mcpStatusLoading && effectiveMcpWithOverride.length === 0 && <EmptyState icon={<IconTerminal size={16} />} title={t('panel.mcp.noServers')} />}
        {globalNamesSettled && !globalNamesError && mcpBoxes.filter((box) => box.servers.length > 0).map((box) => (
          <section className="settings-group" key={box.title}>
            <div className="settings-group-head">
              <h4>{box.title}</h4>
              <span className="settings-group-desc">{box.desc}</span>
            </div>
            <div className="settings-group-body settings-carded-group-body">
              {box.servers.map((srv) => (
                <McpServerCard
                  key={srv.name}
                  server={srv}
                  isGlobal={box.isGlobal}
                  onReconnect={reconnectMcp}
                  onToggle={toggleMcp}
                  pending={pendingMcp.has(srv.name)}
                  disabled={busy || session.terminated}
                />
              ))}
            </div>
          </section>
        ))}
        {/* Store-read failure fallback: provenance is unknown, so render one
            neutral ungrouped box (no session badges — they would be guesses)
            instead of partitioning on empty global-name sets. */}
        {globalNamesSettled && globalNamesError && effectiveMcpWithOverride.length > 0 && (
          <section className="settings-group">
            <div className="settings-group-head">
              <h4>{t('panel.mcp.allServers')}</h4>
              <span className="settings-group-desc">
                {t('panel.mcp.storeUnavailable')}
              </span>
            </div>
            <div className="settings-group-body settings-carded-group-body">
              {effectiveMcpWithOverride.map((srv) => (
                <McpServerCard
                  key={srv.name}
                  server={srv}
                  isGlobal={false}
                  provenanceKnown={false}
                  onReconnect={reconnectMcp}
                  onToggle={toggleMcp}
                  pending={pendingMcp.has(srv.name)}
                  disabled={busy || session.terminated}
                />
              ))}
            </div>
          </section>
        )}
        {/* Live sessions only: Add POSTs setMcpServers, which the server
            rejects for non-live sessions — the global-names fetch is now
            unconditional, so without this gate the buttons would render on
            dormant sessions and every click would toast an error. */}
        {session.running && availableMcpNames.length > 0 && (
          <section className="settings-group">
            <div className="settings-group-head">
              <h4>{t('panel.mcp.available')}</h4>
              <span className="settings-group-desc">{t('panel.mcp.availableDesc')}</span>
            </div>
            <div className="settings-group-body settings-carded-group-body">
              {availableMcpNames.map((name) => (
                <div key={name} className="settings-mcp-available-row">
                  <span className="settings-mcp-available-name">{name}</span>
                  <button
                    className="btn btn-sm"
                    onClick={() => void addMcpServer(name)}
                    disabled={busy || session.terminated}
                  >
                    {t('panel.mcp.add')}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      )}

      {tab === 'usage' && (
        <UsagePanel
          sessionId={session.id}
          data={sessionUsage.data}
          account={sessionUsage.account}
          accountInfoSupported={session.accountInfoSupported}
          loading={sessionUsage.loading}
          error={sessionUsage.error}
          onRefresh={sessionUsage.refresh}
          available={session.running && !session.terminated}
        />
      )}

      {tab === 'agents' && (
        <AgentDefinitionsSection
          agents={agentDefs.agents}
          error={agentDefs.error}
          toggleEnabled={(n, on) => void agentDefs.toggleEnabled(n, on)}
          remove={(n) => void agentDefs.remove(n)}
          refresh={() => void agentDefs.refresh()}
        />
      )}

      {tab === 'tools' && (
        <ToolsTab sessionId={session.id} />
      )}

      {tab === 'diagnostics' && (
        <DiagnosticsPanel sessionId={session.id} />
      )}

      {tab === 'performance' && (
        <PerformancePanel />
      )}
        </ErrorBoundary>
        </div>
      </div>

      <Overlay
        variant="marketplace"
        portal
        ariaLabel={t('panel.marketplaceAria')}
        open={showMarketplace}
        onClose={() => setShowMarketplace(false)}
        trapFocus
        // The `.marketplace-overlay` has no CSS transition, so match the old
        // immediate unmount behavior with a zero-length exit window.
        exitDurationMs={0}
      >
        <div className="modal-header">
          <h3>{t('panel.marketplaceHeading')}</h3>
          <button className="btn btn-sm" onClick={() => setShowMarketplace(false)}>{t('action.close')}</button>
        </div>
        <div style={{ overflowY: 'auto', padding: 16 }}>
          <Suspense fallback={<Skeleton className="lazy-tab-loading" />}>
            <MarketplaceTab onPluginToggled={() => { onPluginsReloaded?.() }} />
          </Suspense>
        </div>
      </Overlay>

      {mcpInstallerPresence.shouldRender && (
        <Suspense fallback={null}>
          <McpInstaller
            open={showMcpInstaller}
            server={mcpInstallerEdit}
            onSave={handleMcpInstallerSave}
            onClose={() => { setShowMcpInstaller(false); setMcpInstallerEdit(undefined) }}
          />
        </Suspense>
      )}
    </aside>
  )
})

// ── Loaded-skill rows (Skills tab) ─────────────────────────────────
//
// The token breakdown's rows double as the entry point to the shared
// skill preview modal. Each row name is resolved against the filesystem
// skill list (useSkillList, same source the policy card's allowlist uses)
// to learn its scope for the content fetch. Plugin-bundled skills are
// not in that list — and must never borrow a same-named filesystem
// record's content, so rows the CLI marks as plugin skills (source
// 'plugin', or the pluginName sidecar) stay plain text. Same-name
// filesystem collisions resolve by the shared scope precedence, mirroring
// the policy card's de-dup rule (the provider loads the winning copy when
// one shadows the other); the opaque `source` value is otherwise unused — it
// is an SDK identifier like 'userSettings' / 'syncedSkills', not a scope.

function LoadedSkillsRows({ rows, cwd }: { rows: SkillFrontmatter[]; cwd?: string }) {
  const t = useT('settingsPanel')
  const { skills: fsSkills, error: listError } = useSkillList(cwd)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const { preview, open: openRecord, close } = useSkillPreview(cwd)

  const byName = useMemo(() => {
    const map = new Map<string, SkillRecord>()
    for (const s of fsSkills) {
      // Mirroring the native catalog: invalid records never shadow valid ones.
      const existing = map.get(s.name)
      if (
        !existing
        || (s.valid && !existing.valid)
        || (s.valid === existing.valid && skillScopePrecedence(s.scope) > skillScopePrecedence(existing.scope))
      ) map.set(s.name, s)
    }
    return map
  }, [fsSkills])

  const openPreview = (record: SkillRecord) => {
    setPreviewError(null)
    // useSkillPreview already formats the failure message.
    openRecord(record).catch((e: unknown) => {
      setPreviewError((e as Error).message)
    })
  }

  return (
    <>
      {rows.map((s, i) => {
        const record = s.pluginName || s.source === 'plugin' ? undefined : byName.get(s.name)
        const cells = (
          <>
            <code>{s.name}</code>
            <span className="settings-kv-source">{s.source}</span>
            <span className="settings-kv-tokens">{formatTokens(s.tokens)}</span>
          </>
        )
        return record ? (
          <button
            key={`${s.name}:${s.source}:${i}`}
            type="button"
            className="settings-kv-row settings-kv-row-clickable"
            onClick={() => openPreview(record)}
          >
            {cells}
          </button>
        ) : (
          <div key={`${s.name}:${s.source}:${i}`} className="settings-kv-row">{cells}</div>
        )
      })}
      {listError && (
        <span className="hint">{t('panel.skills.listError', { error: listError })}</span>
      )}
      {previewError && <span className="hint">{previewError}</span>}
      <SkillPreviewModal skill={preview} onClose={close} />
    </>
  )
}

// ── Session skill policy card ─────────────────────────────────────
//
// Per-session override of the global skill loading policy. Mirrors the
// global Settings → Skills card visually so both pages feel like one
// system, but adds two extra options that only make sense at the session
// scope:
//   - Inherit  : follow the server-wide config (the implicit default).
//   - Disabled : force every skill 'off' for this session, regardless of
//                the global mode.
// Plus the same default / all / allowlist trio as the global card.
//
// RAM-only by design (see shared/skills.ts SessionSkillOverride): pinning
// a session-level override is a "for the current run" gesture; it resets
// when the live Query is unloaded so multi-panel users can run two
// sessions side-by-side with different skill policies without having to
// remember to clear them.

type SessionSkillKind = 'inherit' | 'default' | 'all' | 'allowlist' | 'disabled'

const SESSION_SKILL_OPTION_KINDS: SessionSkillKind[] = ['inherit', 'default', 'all', 'allowlist', 'disabled']

function overrideToKind(override: SessionSkillOverride | undefined): SessionSkillKind {
  if (!override || override.kind === 'inherit') return 'inherit'
  if (override.kind === 'disabled') return 'disabled'
  return override.mode
}

function kindToOverride(kind: SessionSkillKind, allowlist: string[]): SessionSkillOverride {
  if (kind === 'inherit') return { kind: 'inherit' }
  if (kind === 'disabled') return { kind: 'disabled' }
  if (kind === 'allowlist') return { kind: 'mode', mode: 'allowlist', allowlist }
  return { kind: 'mode', mode: kind }
}

function SessionSkillPolicyCard({
  session,
  disabled,
  onApply,
}: {
  session: SessionInfo
  disabled: boolean
  onApply: (override: SessionSkillOverride) => Promise<void>
}) {
  const t = useT('settingsPanel')
  // The skill set + current global policy, scoped to session.cwd so
  // project-only skills surface in the allowlist for the right workspace.
  // Shared read via useSkillList (re-runs when cwd changes).
  const {
    skills: allSkills,
    policy: globalPolicy,
    loaded,
    error,
  } = useSkillList(session.cwd)
  // The allowlist only offers valid skills; the loaded-rows copy keeps invalid
  // ones previewable on purpose (the modal shows why). Native discovers every
  // writable root plus plugin skills, so no scope filter is needed.
  const skills = useMemo(
    () => allSkills.filter((s) => s.valid),
    [allSkills],
  )

  const override = session.skillOverride
  const kind = overrideToKind(override)
  const currentAllowlist = useMemo(() => {
    if (override?.kind === 'mode' && override.mode === 'allowlist') {
      return override.allowlist ?? []
    }
    return []
  }, [override])
  const allowlistSet = useMemo(() => new Set(currentAllowlist), [currentAllowlist])

  // Skill names ordered by scope precedence (project-level first — the more
  // local / opinionated surface) then alpha, mirroring the global Skills tab.
  const skillNames = useMemo(() => {
    const names = skills
      .slice()
      .sort((a, b) => {
        if (a.scope !== b.scope) return skillScopePrecedence(b.scope) - skillScopePrecedence(a.scope)
        return a.name.localeCompare(b.name)
      })
      .map((s) => s.name)
    // De-duplicate (a project skill can shadow a user skill of the same
    // name; the SDK uses one of them but the user only needs one checkbox).
    return [...new Set(names)]
  }, [skills])

  const onPickKind = (next: SessionSkillKind) => {
    if (next === kind) return
    void onApply(kindToOverride(next, currentAllowlist))
  }

  const toggleAllow = (name: string) => {
    const set = new Set(currentAllowlist)
    if (set.has(name)) set.delete(name); else set.add(name)
    void onApply(kindToOverride('allowlist', [...set]))
  }

  // Effective hint — what the SDK is actually loading right now. Mirrors
  // the resolveEffectiveSkillPolicy logic used on the server (inherit ⇒
  // follow global; everything else ⇒ this session's pin).
  const effectiveHint = useMemo(() => {
    if (kind === 'disabled') return t('panel.effective.disabled')
    if (kind === 'inherit') {
      if (!globalPolicy) return t('panel.effective.inheritLoading')
      const m = globalPolicy.mode
      if (m === 'allowlist') return t('panel.effective.inheritAllowlist', { count: globalPolicy.enabledSkills.length })
      if (m === 'all') return t('panel.effective.inheritAll')
      return t('panel.effective.inheritDefault')
    }
    if (kind === 'allowlist') {
      return t('panel.effective.allowlist', { count: currentAllowlist.length, total: skillNames.length })
    }
    if (kind === 'all') return t('panel.effective.all')
    return t('panel.effective.default')
  }, [kind, globalPolicy, currentAllowlist, skillNames, t])

  return (
    // Plain wrapper — the Skills tab's .settings-group provides the card
    // chrome (border/background/head) and the title now lives in its
    // settings-group-head. The old .settings-skill-policy-card class is gone:
    // the global settings modal's Skills tab converted to groups too.
    <div>
      <div className="settings-skill-mode-grid">
        {SESSION_SKILL_OPTION_KINDS.map((option) => (
          <label
            key={option}
            className={`settings-skill-mode-card${kind === option ? ' active' : ''}`}
          >
            <input
              type="radio"
              name={`session-skill-${session.id}`}
              checked={kind === option}
              disabled={disabled}
              onChange={() => onPickKind(option)}
            />
            <span>
              <strong>{t(`panel.skillOpt.${option}`)}</strong>
              <small>{t(`panel.skillOpt.${option}Desc`)}</small>
            </span>
          </label>
        ))}
      </div>
      <span className="hint" style={{ display: 'block', marginTop: 8 }}>{effectiveHint}</span>
      {kind === 'allowlist' && (
        <div className="settings-skill-allowlist">
          {!loaded && <div className="settings-empty-note">{t('panel.skillPolicy.loading')}</div>}
          {loaded && error && <div className="settings-empty-note">{t('panel.skillPolicy.loadError', { error })}</div>}
          {loaded && !error && skillNames.length === 0 && (
            <EmptyState icon={<IconSparkles size={16} />} title={t('panel.skillPolicy.noneForWorkspace')} />
          )}
          {skillNames.map((name) => (
            <label
              key={name}
              className={`settings-skill-check${allowlistSet.has(name) ? ' active' : ''}`}
            >
              <input
                type="checkbox"
                checked={allowlistSet.has(name)}
                disabled={disabled}
                onChange={() => toggleAllow(name)}
              />
              <span>{name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

function PluginCard({
  name,
  plugin,
  commands,
  agents,
  sessionId,
  sessionEnabledPlugins,
  disabled,
}: {
  name: string
  plugin?: Plugin
  commands: SlashCommand[]
  agents: AgentInfo[]
  sessionId?: string
  /** The session's materialized plugin subset (SessionInfo.enabledPlugins).
   *  Undefined = spawn contract "all enabled" → every loaded plugin starts
   *  enabled; an explicit array is the durable per-session truth recorded by
   *  the server's materialized toggle (the SDK offers no state read-back).
   *  Key match is by `${name}@` prefix — compound keys are
   *  `<plugin>@<marketplace>`, and a trailing `@` can't false-positive on a
   *  different plugin name. */
  sessionEnabledPlugins?: string[]
  disabled?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  // Initial state derives from the materialized subset when present; after a
  // toggle the optimistic local state stays the source of truth until this
  // card remounts (tab re-entry) and re-derives from the session's subset.
  const [enabled, setEnabled] = useState<boolean>(() =>
    sessionEnabledPlugins === undefined
      ? true
      : sessionEnabledPlugins.some((k) => k === name || k.startsWith(`${name}@`)),
  )
  const [toggling, setToggling] = useState(false)
  const toast = useToast()
  const t = useT('settingsPanel')

  const toggle = async () => {
    if (!sessionId || name === BUILTIN_PLUGIN_NAME || toggling) return
    const next = !enabled
    // Optimistically flip the dot + label so the user sees the change
    // instantly — the SDK doesn't expose authoritative state to reconcile
    // against, so local state is the source of truth (ephemeral by design).
    setEnabled(next)
    setToggling(true)
    try {
      await api.post(`/sessions/${sessionId}/plugins/${encodeURIComponent(name)}/toggle`, { enabled: next })
    } catch (e) {
      setEnabled(!next) // rollback
      toast.error(t('panel.plugins.toggleFailed', { error: (e as Error).message }))
    } finally {
      setToggling(false)
    }
  }

  const isBuiltin = name === BUILTIN_PLUGIN_NAME
  // Undefined subset = the session follows the marketplace toggle (its live
  // state is NOT observable client-side — the global ripple applies live
  // without materializing). A filled dot would claim on/off either way, so
  // the follow state renders as a hollow ring that asserts nothing.
  const followGlobal = !isBuiltin && sessionEnabledPlugins === undefined
  const dotColor = isBuiltin || enabled ? 'var(--plugin-active)' : 'var(--plugin-inactive)'

  return (
    <div className="settings-card">
      <div className="settings-card-head">
        <HoverHint
          label={t('panel.plugins.followsMarketplace')}
          side="top"
          disabled={!followGlobal}
        >
          <span
            className="settings-card-dot"
            style={{ '--dot': dotColor } as CSSProperties}
            data-follow={followGlobal || undefined}
          />
        </HoverHint>
        <span className="settings-card-name">{name}</span>
        {plugin?.source && (
          <span className="settings-card-badge">{plugin.source}</span>
        )}
        <span className="settings-card-meta">
          {commands.length} {t.plural('panel.plugins.skillSuffix', commands.length)}
          {agents.length > 0 && `, ${agents.length} ${t.plural('panel.plugins.agentSuffix', agents.length)}`}
        </span>
        {!isBuiltin && sessionId && (
          toggling ? (
            <span className="settings-card-pending" aria-label={t('panel.updating')}>
              <IconLoader size={12} className="settings-card-spin" />
            </span>
          ) : (
            <button
              className="btn btn-xs"
              onClick={toggle}
              disabled={disabled}
            >
              {enabled ? t('panel.mcp.disable') : t('panel.mcp.enable')}
            </button>
          )
        )}
        {(commands.length > 0 || agents.length > 0) && (
          <button className="btn btn-xs" onClick={() => setExpanded(!expanded)} aria-label={expanded ? t('panel.collapse') : t('panel.expand')} aria-expanded={expanded}>
            {expanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
          </button>
        )}
      </div>
      {plugin?.path && (
        <div className="settings-card-path">{plugin.path}</div>
      )}
      <AnimatedCollapse open={expanded}>
        <div className="settings-card-body">
          {commands.length > 0 && (
            <div className="settings-card-grouplabel">{t('tab.skills')}</div>
          )}
          {commands.map((cmd) => (
            <div key={cmd.name} className="settings-card-item">
              <code>/{cmd.name}</code>
              <span className="settings-card-desc">{cmd.description}</span>
            </div>
          ))}
          {agents.length > 0 && (
            <div className="settings-card-grouplabel spaced">{t('tab.agents')}</div>
          )}
          {agents.map((agent) => (
            <div key={agent.name} className="settings-card-item">
              <code>{agent.name}</code>
              <span className="settings-card-desc">{agent.description}</span>
            </div>
          ))}
        </div>
      </AnimatedCollapse>
    </div>
  )
}

// Map MCP server status to existing semantic theme tokens. Keeps light/dark
// parity (CLAUDE.md forbids hardcoded hex in components — every colour must
// resolve via a CSS variable defined in both :root and [data-theme="light"]).
const STATUS_COLORS: Record<string, string> = {
  connected: 'var(--ok)',
  failed: 'var(--danger)',
  'needs-auth': 'var(--warn)',
  disabled: 'var(--fg-muted)',
  pending: 'var(--accent)',
}

/** Provenance badge for one MCP server card: tone class + tooltip. The boxed
 *  groups on the tab are the primary distinction; this badge marks a
 *  host-registered in-process server (`source: 'sdk'` — the same family as the
 *  first-party cards, so it shares their green tone). Null for a spawned or
 *  remote server, which carries no source marker. */
function sourceBadgeOf(
  server: McpServerStatus,
  t: TFunction<'settingsPanel'>,
): { className: string; text: string; title: string } | null {
  if (server.source !== 'sdk') return null
  return {
    className: 'settings-card-badge built-in',
    text: t('panel.mcp.inProcess'),
    title: t('panel.mcp.inProcessTitle'),
  }
}

/** Per-session first-party server card. Mirrors the MCP server card's
 *  controls: Enable/Disable at .btn-xs with an in-flight spinner, and an
 *  inline chevron expansion of the tool listing (no overlay). The toggle
 *  applies immediately (server re-injects via setMcpServers) instead of
 *  staging for a Save. Tool listings come embedded in the /tools payload
 *  (static registry metadata), so expansion needs no extra fetch. */
function FirstPartyStatusCard({
  tool,
  enabled,
  hasOverride,
  disabled,
  pending,
  onToggle,
  onReset,
}: {
  tool: FirstPartyToolStatus
  enabled: boolean
  hasOverride: boolean
  disabled: boolean
  pending: boolean
  onToggle: (enabled: boolean) => void
  onReset: () => void
}) {
  const t = useT('settingsPanel')
  const [toolsOpen, setToolsOpen] = useState(false)
  const inert = disabled || pending
  return (
    <div className="settings-card settings-mcp-card settings-first-party-card">
      <div className="settings-card-head">
        <span className="settings-card-dot" style={{ '--dot': enabled ? 'var(--plugin-active)' : 'var(--plugin-inactive)' } as CSSProperties} />
        <span className="settings-card-name">{tool.name}</span>
        <span className="settings-card-badge built-in">{t('panel.mcp.builtIn')}</span>
        {tool.tools.length > 0 && (
          <span className="settings-card-meta">{tool.tools.length} {t.plural('panel.plugins.toolSuffix', tool.tools.length)}</span>
        )}
        {pending ? (
          <span className="settings-card-pending" aria-label={t('panel.updating')}>
            <IconLoader size={12} className="settings-card-spin" />
          </span>
        ) : (
          <HoverHint label={enabled ? t('panel.mcp.disable') : t('panel.mcp.enable')} side="top">
            <button
              className="btn btn-xs"
              onClick={() => onToggle(!enabled)}
              disabled={inert}
            >
              {enabled ? t('panel.mcp.disable') : t('panel.mcp.enable')}
            </button>
          </HoverHint>
        )}
        {tool.tools.length > 0 && (
          <button
            className="btn btn-xs"
            onClick={() => setToolsOpen(!toolsOpen)}
            aria-label={toolsOpen ? t('panel.collapse') : t('panel.expand')}
            aria-expanded={toolsOpen}
          >
            {toolsOpen ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
          </button>
        )}
      </div>
      {tool.description && <div className="settings-card-note">{tool.description}</div>}
      {tool.error !== undefined && <div className="settings-first-party-error">{tool.error || t('panel.mcp.registrationFailed')}</div>}
      {!tool.hasCwd && tool.requiresCwd && <div className="settings-card-note">{t('panel.mcp.noCwd')}</div>}
      {hasOverride && (
        <div className="settings-card-note">
          <button type="button" className="settings-reset-link" disabled={inert} onClick={onReset}>
            {t('panel.display.resetInherit')}
          </button>
        </div>
      )}
      <AnimatedCollapse open={toolsOpen && tool.tools.length > 0}>
        <div className="settings-card-body">
          {firstPartyToolDefsAsMcpTools(tool.tools).map((t) => (
            <McpToolRow key={t.name} tool={t} />
          ))}
        </div>
      </AnimatedCollapse>
    </div>
  )
}

/** Failed-state panel for McpServerCard. Layers three kinds of guidance over
 *  the raw CLI error, which is transport-level text ("Connection closed") and
 *  never carries the real cause (the CLI swallows MCP-server stderr):
 *  1. The shared classifier's title/hint when the message matches a known
 *     pattern — unknown messages keep the raw text only, no invented reasons.
 *  2. The raw error itself, always.
 *  3. A self-diagnosis block — the runnable start command (stdio) or the
 *     endpoint URL (http/sse) — since running it in a terminal is how the
 *     real cause (npm E401, crash on boot, unreachable host …) shows. */
function McpFailedPanel({ error, config }: { error: string; config?: unknown }) {
  const t = useT('settingsPanel')
  const info = classifyControlError(error)
  const text = useControlErrorText(info)
  const diag = mcpDiagnostic(config)
  return (
    <>
      {text && <div className="settings-card-error-title">{text.title}</div>}
      <div className="settings-card-error">{error}</div>
      {text && <div className="settings-card-error-hint">{text.hint}</div>}
      {diag && (
        <>
          <div className="settings-mcp-diagnostic">
            <code>{diag.value}</code>
            <CopyButton getValue={() => diag.value} label={t('panel.mcp.copy')} />
          </div>
          <div className="settings-mcp-diagnostic-hint">
            {diag.kind === 'command'
              ? t('panel.mcp.runInTerminal')
              : t('panel.mcp.checkEndpoint')}
          </div>
        </>
      )}
    </>
  )
}

export function McpServerCard({
  server,
  isGlobal,
  provenanceKnown = true,
  onReconnect,
  onToggle,
  disabled,
  pending,
}: {
  server: McpServerStatus
  isGlobal: boolean
  /** False only in the store-error fallback box, where global membership is
   *  unknown — the by-elimination "session" badge would then be a guess. */
  provenanceKnown?: boolean
  onReconnect: (name: string) => void
  onToggle: (name: string, enabled: boolean) => void
  disabled: boolean
  pending: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const t = useT('settingsPanel')
  const color = STATUS_COLORS[server.status] ?? 'var(--fg-muted)'
  const sourceBadge = sourceBadgeOf(server, t)
  // Allow reconnecting any server that isn't disabled — even a healthy
  // `connected` one, since users sometimes need to force a refresh (e.g. the
  // upstream server changed its tool set). Disabled servers use Enable instead.
  const canReconnect = server.status !== 'disabled'
  const canDisable = server.status !== 'disabled'
  const canEnable = server.status === 'disabled'
  const inert = disabled || pending

  return (
    <div className="settings-card">
      <div className="settings-card-head">
        <span className="settings-card-dot" style={{ '--dot': color } as CSSProperties} />
        <span className="settings-card-name">
          {server.name}
          {isGlobal && (
            <HoverHint label={t('panel.mcp.globalBadgeHint')} side="top">
              <span className="settings-card-badge global">{t('panel.mcp.globalBadge')}</span>
            </HoverHint>
          )}
          {sourceBadge && (
            <HoverHint label={sourceBadge.title} side="top" disabled={!sourceBadge.title}>
              <span className={sourceBadge.className}>{sourceBadge.text}</span>
            </HoverHint>
          )}
          {provenanceKnown && !isGlobal && !server.source && (
            // No global-membership and no SDK-reported scope: the card can
            // only come from a session-inline injection (dynamic set or an
            // agent definition's inline servers). By-elimination, but a
            // deterministic bucket — see the partition memo above.
            <HoverHint label={t('panel.mcp.sessionBadgeHint')} side="top">
              <span className="settings-card-badge session">{t('panel.mcp.sessionBadge')}</span>
            </HoverHint>
          )}
        </span>
        {server.tools && (
          <span className="settings-card-meta">{server.tools.length} {t.plural('panel.plugins.toolSuffix', server.tools.length)}</span>
        )}
        {canReconnect && (
          <button className="btn btn-xs" onClick={() => onReconnect(server.name)} disabled={inert}>
            {t('panel.mcp.reconnect')}
          </button>
        )}
        {pending ? (
          // While a toggle or reconnect is in flight, hide both Disable/Enable
          // and show a spinner. Re-rendering the *other* button (status flips
          // optimistically) would be confusing — e.g. clicking Disable then
          // seeing a spinning Enable. A dedicated spinner avoids that ambiguity.
          <span className="settings-card-pending" aria-label={t('panel.updating')}>
            <IconLoader size={12} className="settings-card-spin" />
          </span>
        ) : (
          <>
            {canDisable && (
              <button className="btn btn-xs" onClick={() => onToggle(server.name, false)} disabled={inert}>
                {t('panel.mcp.disable')}
              </button>
            )}
            {canEnable && (
              <button className="btn btn-xs" onClick={() => onToggle(server.name, true)} disabled={inert}>
                {t('panel.mcp.enable')}
              </button>
            )}
          </>
        )}
        {server.tools && server.tools.length > 0 && (
          <button className="btn btn-xs" onClick={() => setExpanded(!expanded)} aria-label={expanded ? t('panel.collapse') : t('panel.expand')} aria-expanded={expanded}>
            {expanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
          </button>
        )}
      </div>
      {server.status === 'failed' && server.error ? (
        <McpFailedPanel error={server.error} config={server.config} />
      ) : (
        server.error && <div className="settings-card-error">{server.error}</div>
      )}
      {server.status === 'needs-auth' && (
        <div className="settings-card-desc">
          {t('panel.mcp.authorizationRequired')}
        </div>
      )}
      <AnimatedCollapse open={expanded && !!server.tools}>
        <div className="settings-card-body">
          {server.tools?.map((t) => (
            <McpToolRow key={t.name} tool={t} />
          ))}
        </div>
      </AnimatedCollapse>
    </div>
  )
}
