// Unified SessionInfo projection: one persisted meta base plus an optional live
// overlay. `info(session)` and `infoFromMeta(meta)` both funnel through
// `projectSessionInfo`, so live and dormant sessions cannot drift on a base
// field. The SESSION_INFO_SOURCE table classifies every SessionInfo key as
// base (meta-derived, identical for live/dormant) or live (overlay-derived).

import type { SessionTeamInfo } from '../shared/team.js'
import { TEAM_LEAD_NAME } from '../shared/team.js'
import { effectiveProfileFor } from './config.js'
import type { SessionMeta } from './session-meta.js'
import type { SessionInfo } from './session-types.js'
import type { ProviderCapabilities } from './providers/types.js'

/** `terminatedReason` values that reflect a transient process/query failure
 *  rather than a true terminal state. The SDK transcript may still be intact
 *  on disk, so `resume()` defers to the `hasSdkTranscript` probe instead of
 *  hard-410-ing — a turn may have failed even though the conversation data is
 *  perfectly recoverable.
 *
 *  Truly-terminal reasons keep the 410: `deleted` (user intent), and
 *  `transcript_missing` / `crash_recovered_fork` (the data is genuinely gone
 *  or already succeeded-into a fork). An unknown/undefined reason is also
 *  treated as hard-terminal (defensive: don't assume recoverable). */
const TRANSIENT_TERMINATED_REASONS = new Set([
  'query_error',
  'query_ended',
  'process_killed',
  'process_exited',
  'spawn_failed',
  // Quiesced for a transcript rebuild retry (spec §10): resumable once the
  // reconcile succeeds — no server restart needed.
  'transcript_rebuild_required',
  // GC stuck-escalation force-unload: the subprocess was wedged mid-turn, but
  // the SDK transcript is intact on disk — a fresh CLI re-spawned from it
  // clears the wedge, so a manual resume recovers (same posture as a crash).
  'stuck',
])

export function isTransientTerminatedReason(reason?: string): boolean {
  return !!reason && TRANSIENT_TERMINATED_REASONS.has(reason)
}

export type SessionInfoSource = 'base' | 'live'

/** Every SessionInfo key classified by its projection source. A new field on
 *  SessionInfoBase fails the Record type until it is classified here. */
export const SESSION_INFO_SOURCE: Record<keyof SessionInfo, SessionInfoSource> = {
  // Base: derived from the persisted meta (+ provider capabilities, profile
  // lookup, terminal/team context). Live and dormant must agree on all of these.
  id: 'base',
  provider: 'base',
  createdAt: 'base',
  lastActivityAt: 'base',
  cwd: 'base',
  model: 'base',
  agent: 'base',
  preset: 'base',
  presetRevision: 'base',
  profileId: 'base',
  profileName: 'base',
  permissionMode: 'base',
  title: 'base',
  fastMode: 'base',
  memory: 'base',
  effortLevel: 'base',
  thinking: 'base',
  taskBudget: 'base',
  taskControlSupported: 'base',
  taskOutputStreamSupported: 'base',
  pluginsSupported: 'base',
  hooksSupported: 'base',
  memorySupported: 'base',
  pluginSkillsSupported: 'base',
  terminalSupported: 'base',
  terminalRunning: 'base',
  terminated: 'base',
  terminatedReason: 'base',
  canRetryResume: 'base',
  error: 'base',
  lastTurnAt: 'base',
  gitStartSha: 'base',
  worktree: 'base',
  activeWorktree: 'base',
  additionalDirectories: 'base',
  parentId: 'base',
  team: 'base',
  mcpServerNames: 'base',
  enabledPlugins: 'base',
  showPinnedUserMessage: 'base',
  autoRecap: 'base',
  transcriptDetail: 'base',
  appToolsGit: 'base',
  firstPartyTools: 'base',
  slept: 'base',
  pinned: 'base',
  // Live: runtime-only or computed from the live handle/rings/manager state.
  subscribers: 'live',
  messageCount: 'live',
  sandbox: 'live',
  betas: 'live',
  fastModeState: 'live',
  fastModeSupported: 'live',
  compacting: 'live',
  pluginErrors: 'live',
  effortOptions: 'live',
  effortDefault: 'live',
  effortLevels: 'live',
  thinkingSupported: 'live',
  steeringSupported: 'live',
  running: 'live',
  transcriptDegraded: 'live',
  working: 'live',
  workingSince: 'live',
  backgroundSubagentCount: 'live',
  lastTurnSummary: 'live',
  pendingPermissionCount: 'live',
  phase: 'live',
  recap: 'live',
  skillOverride: 'live',
  firstPartyRevision: 'live',
}

export interface SessionInfoProjectionContext {
  defaultProvider: string
  capsOf(provider: string): ProviderCapabilities
  terminalSupported: boolean
  terminalRunning(id: string): boolean
  teamModeEnabled(rootId: string): boolean
}

/** Live-only SessionInfo fields assembled by SessionManager from the live
 *  Session/handle. Every field here is classified `live` above. */
export interface SessionLiveOverlay {
  subscribers: number
  messageCount: number
  betas?: SessionInfo['betas']
  fastModeState?: SessionInfo['fastModeState']
  fastModeSupported?: SessionInfo['fastModeSupported']
  sandbox?: SessionInfo['sandbox']
  compacting?: SessionInfo['compacting']
  pluginErrors?: SessionInfo['pluginErrors']
  effortOptions?: SessionInfo['effortOptions']
  effortDefault?: SessionInfo['effortDefault']
  effortLevels?: SessionInfo['effortLevels']
  thinkingSupported?: SessionInfo['thinkingSupported']
  steeringSupported?: SessionInfo['steeringSupported']
  running: boolean
  working: boolean
  workingSince?: number
  backgroundSubagentCount?: number
  lastTurnSummary?: string
  pendingPermissionCount: number
  phase: SessionInfo['phase']
  recap?: SessionInfo['recap']
  skillOverride?: SessionInfo['skillOverride']
  transcriptDegraded?: boolean
  firstPartyRevision?: string
}

/** Agent Team binding projection — pure over the persisted identity + team
 *  fields. The lead's enabled bit comes from its own teamMode; a member reads
 *  the lead root's current mode through `teamModeEnabled`. */
export function teamInfoOf(
  x: Pick<SessionMeta, 'id' | 'teamRootId' | 'teamName' | 'teamParentId' | 'teamMode'>,
  teamModeEnabled: (rootId: string) => boolean,
): SessionTeamInfo | undefined {
  const rootId = x.teamRootId
  if (!rootId) return undefined
  if (rootId === x.id) {
    return { rootId, name: TEAM_LEAD_NAME, role: 'lead', enabled: x.teamMode === true }
  }
  if (!x.teamName) return undefined
  return {
    rootId,
    name: x.teamName,
    parentId: x.teamParentId ?? rootId,
    role: 'member',
    enabled: teamModeEnabled(rootId),
  }
}

/** Meta-only half of SessionInfo. Shared by live and dormant projections; a
 *  change here automatically reaches both. */
function baseSessionInfo(
  meta: SessionMeta,
  ctx: SessionInfoProjectionContext,
): Omit<SessionInfo, keyof SessionLiveOverlay> {
  const provider = meta.provider ?? ctx.defaultProvider
  const caps = ctx.capsOf(provider)
  return {
    id: meta.id,
    provider,
    createdAt: meta.createdAt,
    lastActivityAt: meta.lastActivityAt,
    cwd: meta.cwd,
    model: meta.model,
    // Main-thread agent. Projected here (not in the live overlay) so a DORMANT
    // session reports its persona too — the sidebar/panel must not show a
    // resumable session as agent-less.
    agent: meta.agent,
    // Preset provenance. Projected for dormant sessions too: the sidebar
    // label must survive a restart exactly like the persona name.
    preset: meta.preset,
    presetRevision: meta.presetRevision,
    profileId: meta.profileId,
    profileName: effectiveProfileFor(meta.profileId).name,
    permissionMode: meta.permissionMode,
    title: meta.title,
    fastMode: meta.fastMode,
    memory: meta.memory,
    effortLevel: meta.effortLevel,
    thinking: meta.thinking,
    taskBudget: meta.taskBudget,
    taskControlSupported: caps.supportsTaskControl,
    taskOutputStreamSupported: caps.supportsTaskOutputStream,
    // Locked-feature gating projection: capability-derived booleans the UI
    // reads to show-but-disable surfaces the provider cannot honor.
    pluginsSupported: caps.supportsPlugins,
    hooksSupported: caps.supportsHooks,
    memorySupported: caps.supportsMemory,
    // Plugin-skill discovery is distinct from plugin agent extensions
    // (pluginsSupported): native consumes enabledPlugins to narrow its
    // plugin-skill catalog.
    pluginSkillsSupported: caps.supportsPluginSkills,
    // Host property (the cached node-pty probe), not a provider one — the
    // same value for every session, live or dormant.
    terminalSupported: ctx.terminalSupported,
    // Lifecycle fact for the composer terminal indicator: a live PTY in
    // this session's slot (manager-owned, so it reads the same for live
    // and dormant sessions). Broadcast on every terminal transition via
    // broadcastTerminalLifecycle — never per output chunk.
    terminalRunning: ctx.terminalRunning(meta.id),
    terminated: meta.terminated,
    terminatedReason: meta.terminatedReason,
    canRetryResume: meta.terminated && isTransientTerminatedReason(meta.terminatedReason),
    error: meta.error,
    lastTurnAt: meta.lastTurnAt,
    gitStartSha: meta.gitStartSha,
    worktree: meta.worktree,
    activeWorktree: meta.activeWorktree,
    // Known root for ranged file mentions (alongside cwd). Present on both
    // live and persisted shapes, so the dormant projection reports it too.
    additionalDirectories: meta.additionalDirectories,
    parentId: meta.parentId,
    team: teamInfoOf(meta, ctx.teamModeEnabled),
    mcpServerNames: meta.mcpServerNames,
    enabledPlugins: meta.enabledPlugins,
    showPinnedUserMessage: meta.showPinnedUserMessage,
    autoRecap: meta.autoRecap,
    transcriptDetail: meta.transcriptDetail,
    appToolsGit: meta.appToolsGit,
    firstPartyTools: meta.firstPartyTools,
    slept: meta.slept,
    pinned: meta.pinned,
  }
}

/** Project one SessionMeta (optionally overlaid with live runtime values) into
 *  the single SessionInfo wire shape. Dormant sessions pass no overlay and get
 *  the persisted lifecycle snapshot + zeroed live counters. */
export function projectSessionInfo(
  meta: SessionMeta,
  live: SessionLiveOverlay | undefined,
  ctx: SessionInfoProjectionContext,
): SessionInfo {
  const base = baseSessionInfo(meta, ctx)
  if (!live) {
    return {
      ...base,
      subscribers: 0,
      messageCount: meta.messageCount,
      // Dormant: no live Query, so the SDK isn't reporting a runtime state.
      // Leave betas/fastModeState/etc undefined — the UI hides those chips
      // until resume re-populates them from the live Session.
      running: false,
      working: false,
      workingSince: undefined,
      // A dormant session has no live Query, so no subagent watchers.
      backgroundSubagentCount: undefined,
      // A dormant Query holds no canUseTool callbacks; pending is always 0.
      pendingPermissionCount: 0,
      // Terminated stays terminated; everything else is dormant. Recap is
      // in-memory only (per spec — no persistence), so dormant sessions always
      // come back without one until the user resumes and recapManager rebuilds it.
      phase: meta.terminated ? 'terminated' : 'dormant',
      recap: undefined,
      // Overrides are RAM-only (live Session field, never persisted to
      // SessionMeta) — a dormant projection always shows "inherit".
      skillOverride: undefined,
    } as SessionInfo
  }
  return {
    ...base,
    // firstPartyRevision is live-only and intentionally absent from the base
    // object; the overlay supplies it (possibly undefined) for live sessions.
    ...live,
  } as SessionInfo
}
