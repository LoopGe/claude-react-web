// MCP controller for the session SettingsPanel: loads global library names,
// SDK-reported server status and first-party tool servers; derives provenance
// boxes and available-global additions; owns reconnect/toggle/add actions,
// optimistic status overrides and the lazy MCP installer open/save flow.

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from '../i18n/useT'
import { api } from '../hooks/useApi'
import { apiErrorToastOpts, type useToast } from '../hooks/useToast'
import type { ApiError } from '../transport/types'
import type { McpServerConfigMeta, McpServerStatus, SessionInfo } from '../types'
import { GIT_TOOLS_SERVER_NAME, type FirstPartyToolStatus } from '../../shared/first-party'

export interface UseSettingsMcpOptions {
  session: SessionInfo
  setBusy: Dispatch<SetStateAction<boolean>>
  toast: ReturnType<typeof useToast>
  tRuntime: TFunction<'runtime'>
}

export function useSettingsMcp({ session, setBusy, toast, tRuntime }: UseSettingsMcpOptions) {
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
  // True until the initial models/MCP/usage fetch settles. Drives skeleton
  // placeholders so the lists don't flash "No MCP servers" before data lands.
  const [loadingMeta, setLoadingMeta] = useState(true)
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
  const [mcpOverride, setMcpOverride] = useState<Record<string, Partial<McpServerStatus>>>({})
  const clearMcpOverride = useCallback((name: string) => {
    setMcpOverride((o) => {
      if (!(name in o)) return o
      const { [name]: _dropped, ...rest } = o
      return rest
    })
  }, [])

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

  // Global MCP servers not yet connected to this session.
  // Prefer the snapshot-derived mcpServerNames (reliable, arrives via WS)
  // over the mcp-status result (flaky SDK control request that may fail).
  // In-process tool servers (built-ins and plugin tool providers) are managed
  // in the Plugin Center's Tool servers surface, not this MCP server list —
  // exclude them from the SDK-reported status so they never render a
  // reconnect/toggle card. Names come from GET /sessions/:id/tools; fall back
  // to the known git-tools name before that fetch lands.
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

  // mcp-status is only ever fetched for running sessions (the server 410s
  // it otherwise), so the loading phase only exists for them.
  const mcpStatusLoading = loadingMeta && session.running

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

  const openMcpInstaller = (edit?: McpServerConfigMeta) => {
    setMcpInstallerEdit(edit)
    setShowMcpInstaller(true)
  }
  const closeMcpInstaller = () => {
    setShowMcpInstaller(false)
    setMcpInstallerEdit(undefined)
  }
  const handleMcpInstallerSave = () => {
    closeMcpInstaller()
    // Refresh both global names and MCP status
    void refetchGlobalServers()
      .catch(() => { /* ignore */ })
    void refreshMcp()
  }

  return {
    mcpStatusLoading,
    mcpLoadingMeta: loadingMeta,
    mcpCount: mcp.length,
    globalNamesSettled,
    globalNamesError,
    effectiveMcpWithOverride,
    globalMcpServers,
    sessionMcpServers,
    availableMcpNames,
    pendingMcp,
    showMcpInstaller,
    mcpInstallerEdit,
    openMcpInstaller,
    closeMcpInstaller,
    handleMcpInstallerSave,
    reconnectMcp,
    toggleMcp,
    addMcpServer,
  }
}
