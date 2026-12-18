// Persisted session metadata: the durable SessionMeta contract, its parsing
// from untrusted JSON, and the single projection out of a live Session.
//
// Everything in this module is the only code that knows which Session fields
// survive a restart. `SessionStore` (persistence.ts) owns the on-disk file and
// delegates parsing here; `SessionManager` keeps a thin `snapshotMeta`
// wrapper / `writeStore` call so the spawn-path comments that name it still
// point at a method.

import type { Options, PermissionMode } from '../shared/sdk-shapes/index.js'
import { isValidEffortId, type ReasoningEffortId } from '../shared/model-capability.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { validateSessionHooksConfig, type SessionHooksConfig } from '../shared/hooks.js'
import { coerceThinkingSetting, type ActiveWorktreeInfo, type SessionMemorySettings, type ThinkingSetting, type WorktreeInfo } from '../shared/session-info.js'
import {
  SESSION_SETTING_STRING_MAX,
  hasControlChars,
  type PluginSessionSettingsMap,
} from '../shared/app-plugins/session-settings.js'
import { migrateLegacyGitToolsKey } from '../shared/first-party.js'
import { isValidTeamMemberName, TEAM_LEAD_NAME } from '../shared/team.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import { isTranscriptDetailMode } from '../shared/transcript-detail.js'

/** Metadata we need to resurrect a session. Deliberately a subset of
 *  Options — no auth tokens, no full SDK config. Everything here must
 *  be safe to ship to the frontend inside SessionInfo. */
export interface SessionMeta {
  id: string
  provider?: string
  createdAt: number
  lastActivityAt: number
  cwd?: string
  model?: string
  /** Start-as custom agent name (described in the agent-definitions store).
   *  Persisted so resume/restart/fork keep spinning the session in the same
   *  persona; dropped (with a warning) if the def is later deleted/disabled. */
  agent?: string
  /** YAML preset this session was composed from. Label/provenance only:
   *  resume never re-resolves it — the composition values persisted beside it
   *  (`enabledPlugins`, `mcpServerNames`, `firstPartyTools`, `thinking`) are
   *  the contract. Undefined for preset-less sessions. */
  preset?: string
  /** Content hash of the preset YAML at create time. A later edit to the
   *  preset file does not move it; it records WHAT composed this session. */
  presetRevision?: string
  /** Provider profile id this session is pinned to. Persisted so
   *  resume/fork/clear keep the pin. */
  profileId?: string
  permissionMode?: SdkAgentPermissionMode
  title?: string
  /** Anthropic beta flags forwarded verbatim to the SDK on every
   *  re-spawn (restart / resume / fork). Persists the 1M-context flag
   *  for Sonnet 4 across server restarts. */
  betas?: string[]
  /** User intent: whether fast mode was requested. Re-applied to the SDK
   *  on re-spawn (resume / restart). Only the intent is persisted — the
   *  SDK's runtime fast_mode_state is re-reported after respawn. */
  fastMode?: boolean
  /** Per-session auto-memory settings (enable / directory / auto-dream).
   *  Re-applied to the SDK via applyFlagSettings on every re-spawn. The
   *  whole object is undefined when no memory key has been pinned. */
  memory?: SessionMemorySettings
  /** Explicit per-session plugin settings (`contributes.sessionSettings`),
   *  keyed by plugin id then property key. */
  pluginSettings?: PluginSessionSettingsMap
  /** User intent: reasoning effort level (an opaque model-declared id).
   *  Re-applied to the SDK on re-spawn (resume / restart / fork). */
  effortLevel?: ReasoningEffortId
  /** User intent: extended-thinking configuration (SDK ThinkingConfig
   *  shape). Re-applied to the SDK on re-spawn (resume / restart / fork). */
  thinking?: ThinkingSetting
  /** User intent: API-side task budget in tokens (SDK Options.taskBudget).
   *  Pure spawn-time key — no Settings entry and no control method — so it
   *  re-applies to the SDK only on re-spawn (resume / restart / fork); a
   *  running session is never contacted. */
  taskBudget?: { total: number }
  /** Spawn intent: the auto-compact window chosen on the New session form
   *  (absolute tokens; undefined = auto). Folded into
   *  `Options.settings.autoCompactWindow` on EVERY spawn (create / resume /
   *  fork / clear / restart). Both providers consume it at spawn as a policy
   *  window clamped under the model window (native derives its threshold from
   *  `min(modelWindow, pin)`). Spawn-time-only plumbing, like taskBudget: the
   *  pin re-applies on re-spawn and never touches a running subprocess.
   *  claude's runtime `applyFlagSettings` channel is inert for this key
   *  (docs/research/2026-11-25-claude-cli-auto-compact.md §4.2.1), corroborating
   *  the spawn-only contract. */
  autoCompactWindow?: number
  /** Structured hook configuration applied via Query.applyFlagSettings(). */
  hooks?: SessionHooksConfig
  /** User intent: directories the session may access beyond its cwd (SDK
   *  `Options.additionalDirectories` / CLI `--add-dir`). Persisted as the
   *  normalized absolute list so resume / restart / fork keep the same reach.
   *  Pure spawn-time key — no Settings entry and no control method — so it
   *  re-applies only on re-spawn. claude forwards it to the CLI; native widens
   *  its file-tool containment roots with it. */
  additionalDirectories?: string[]
  /** Monotonic counter of user turns seen; used as a rough "is there
   *  anything to resume?" hint for the UI. */
  messageCount: number
  /** Present once the underlying Query has finished or errored. Terminated
   *  sessions stay in the index (so the user can read the transcript), but
   *  resume() refuses to re-spawn them. */
  terminated: boolean
  terminatedReason?: string
  error?: string
  /** Epoch ms of the last completed turn. Used by the frontend to flag
   *  unread badges when a turn completes while the user is looking at
   *  another session. */
  lastTurnAt?: number
  /** Snapshot of HEAD captured when the session was first spawned.
   *  Survives across process restarts so the session-anchored diff routes
   *  stay anchored even if the server is bounced mid-conversation. */
  gitStartSha?: string
  /** Work-tree top level captured at spawn. See Session.repoRoot. */
  repoRoot?: string
  /** Worktree isolation metadata. Undefined = the session runs in the user's
   *  own checkout. Persisted; survives resume/restart. */
  worktree?: WorktreeInfo
  /** Agent-entered worktree (EnterWorktree until ExitWorktree), last-known.
   *  Re-derived by the provider on resume. */
  activeWorktree?: ActiveWorktreeInfo
  /** When present, this session is a Side Chat forked from the
   *  indicated parent session. Undefined for normal sessions. */
  parentId?: string
  /** For a Side Chat (parentId set): the uuid of the parent's last
   *  renderable message at fork time. The fork copies the parent's
   *  transcript verbatim into this session's on-disk file, then appends
   *  this session's own messages; this uuid is the boundary between them.
   *  History reads (getHistoryPage / resume seed / search) pass it as
   *  `afterUuid` so the inherited parent prefix is never surfaced in the
   *  Side Chat UI (it's reference-only context for the model). Undefined
   *  for non-Side-Chat sessions. */
  forkBoundaryUuid?: string
  /** Names of MCP servers the session was spawned with. Survives
   *  restarts so the client can compute "available" without relying
   *  on the flaky mcp-status SDK control request. */
  mcpServerNames?: string[]
  /** Compound keys (`<plugin>@<marketplace>`) of the plugin subset this
   *  session was spawned with. `undefined` = all enabled (default); `[]` =
   *  none. Persisted so resume/fork re-inject the same subset. */
  enabledPlugins?: string[]
  /** Per-session override for the pinned "current question" header.
   *  Undefined = inherit the global config default. Persisted so the
   *  override survives reload. */
  showPinnedUserMessage?: boolean
  /** Per-session override for idle auto-recap. Undefined = inherit the
   *  global config default. Persisted so the override survives reload. */
  autoRecap?: boolean
  /** Per-session transcript detail override. Undefined = inherit the global
   *  config default. Persisted so the override survives reload. */
  transcriptDetail?: TranscriptDetailMode
  /** User intent: per-session CLI debug logging. undefined = inherit the
   *  global config default. Persisted so resume/fork/restart keep the intent.
   *  Spawn-time only — takes effect on the next spawn. */
  cliDebug?: boolean
  /** Per-session override for the first-party `git-tools` git MCP server.
   *  Undefined = inherit the global config default. Persisted so the
   *  override survives reload. */
  appToolsGit?: boolean
  /** Per-session overrides for first-party tool servers (keyed by server
   *  name). `true`/`false` pin that server; `null` clears the override to
   *  inherit the global default. Persisted so the override survives reload. */
  firstPartyTools?: Record<string, boolean | null>
  /** True when the user explicitly slept this session (dormant) via the
   *  "Sleep" action. Distinguishes deliberate dormancy from a passive
   *  restart/crash dormant state so the client can skip auto-resume paths.
   *  Cleared on resume. Persisted so the intent survives a restart. */
  slept?: boolean
  /** True when the user pinned this session to the top of its sidebar
   *  section. Persisted so the pin survives resume / server restart. */
  pinned?: boolean
  /** Agent Team binding. The lead session has `teamRootId === id`,
   *  `teamName === 'lead'` and `teamMode` as the Team mode switch; a teammate
   *  has `teamRootId` pointing at the lead, a unique `teamName`, and
   *  `teamParentId === teamRootId` (v1 depth 1). Persisted so membership and
   *  mode survive resume/restart. */
  teamRootId?: string
  teamName?: string
  teamParentId?: string
  teamMode?: boolean
}

/** Every persisted key, in one place. `toSessionMeta` copies exactly this
 *  list, and `_allMetaKeysListed` below fails to compile if SessionMeta grows
 *  a key this array does not name — so the write projection cannot silently
 *  drop a new field. */
export const SESSION_META_KEYS = [
  'id',
  'provider',
  'createdAt',
  'lastActivityAt',
  'cwd',
  'model',
  'agent',
  'preset',
  'presetRevision',
  'profileId',
  'permissionMode',
  'title',
  'betas',
  'fastMode',
  'memory',
  'pluginSettings',
  'effortLevel',
  'thinking',
  'taskBudget',
  'autoCompactWindow',
  'hooks',
  'additionalDirectories',
  'messageCount',
  'terminated',
  'terminatedReason',
  'error',
  'lastTurnAt',
  'gitStartSha',
  'repoRoot',
  'worktree',
  'activeWorktree',
  'parentId',
  'forkBoundaryUuid',
  'mcpServerNames',
  'enabledPlugins',
  'showPinnedUserMessage',
  'autoRecap',
  'transcriptDetail',
  'cliDebug',
  'appToolsGit',
  'firstPartyTools',
  'slept',
  'pinned',
  'teamRootId',
  'teamName',
  'teamParentId',
  'teamMode',
] as const satisfies readonly (keyof SessionMeta)[]

type MetaKeyMissingFromList = Exclude<keyof SessionMeta, (typeof SESSION_META_KEYS)[number]>
/** Compile-time guard: resolves to `true` only when every `SessionMeta` key is
 *  named in SESSION_META_KEYS; a field added to the interface without a list
 *  entry makes this `never` (and surfaces at its declaration). */
export type AllMetaKeysListed = [MetaKeyMissingFromList] extends [never] ? true : never

/** Narrow untrusted JSON into the persisted `taskBudget` shape, or undefined.
 *  The ONE validator for the contract — used by parseSessionMeta (disk load),
 *  sessionMetaFromOptions (create intent), and both /sessions routes — so the
 *  rule cannot drift between write and read paths. Whole-token contract
 *  (rounded, matching the UI's parse): fractional token totals are not
 *  meaningful. */
export function coerceTaskBudget(v: unknown): { total: number } | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const total = (v as { total?: unknown }).total
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return undefined
  return { total: Math.round(total) }
}

/** The legacy-plan migration: `permissionMode: 'plan'` was a retired
 *  permission mode. Planning is no longer a session state at all (the model
 *  submits individual plans for review), so a persisted 'plan' only needs
 *  folding to the execution default. Idempotent; used by parseSessionMeta
 *  (disk load) and the create/resume paths that accept a legacy mode value. */
export function normalizeLegacyPlanPermissionMode(meta: {
  permissionMode?: PermissionMode
}): { permissionMode?: SdkAgentPermissionMode } {
  if (meta.permissionMode === 'plan') return { permissionMode: 'default' }
  return { permissionMode: meta.permissionMode }
}

/** Narrow and normalise untrusted JSON into a SessionMeta, or null if it's
 *  unusable. Forward-compatible: unknown extra fields are ignored. */
export function parseSessionMeta(raw: unknown): SessionMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : null
  if (!id) return null
  const createdAt = typeof r.createdAt === 'number' ? r.createdAt : Date.now()
  const lastActivityAt = typeof r.lastActivityAt === 'number' ? r.lastActivityAt : createdAt
  // Phase 4 remap: legacy provider-less metas and stored 'claude' metas
  // resolve to native — the claude provider is gone. adopt-on-resume keys
  // on the DISK FACT (a CLI transcript with no native successor), so a
  // remapped meta still converts its intact CLI JSONL on first resume.
  const provider = typeof r.provider === 'string' && r.provider !== 'claude' ? r.provider : 'native'
  const planState = normalizeLegacyPlanPermissionMode({
    permissionMode: typeof r.permissionMode === 'string' ? (r.permissionMode as PermissionMode) : undefined,
  })
  return {
    id,
    provider,
    createdAt,
    lastActivityAt,
    cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
    model: typeof r.model === 'string' ? r.model : undefined,
    agent: typeof r.agent === 'string' ? r.agent : undefined,
    preset: typeof r.preset === 'string' ? r.preset : undefined,
    presetRevision: typeof r.presetRevision === 'string' ? r.presetRevision : undefined,
    profileId: typeof r.profileId === 'string' ? r.profileId : undefined,
    permissionMode: planState.permissionMode,
    title: typeof r.title === 'string' ? r.title : undefined,
    betas: Array.isArray(r.betas) && r.betas.every((b) => typeof b === 'string')
      ? (r.betas as string[])
      : undefined,
    // Persisted as the normalized absolute list; re-normalized on load for the
    // same reason every other untrusted field is — the file is editable and a
    // relative entry must still resolve the same way it did at create time.
    additionalDirectories: normalizeAdditionalDirectories(
      typeof r.cwd === 'string' ? r.cwd : undefined,
      r.additionalDirectories,
    ),
    fastMode: typeof r.fastMode === 'boolean' ? r.fastMode : undefined,
    memory: coerceMemory(r.memory),
    pluginSettings: coercePluginSettings(r.pluginSettings),
    effortLevel: isValidEffortId(r.effortLevel) ? r.effortLevel : undefined,
    thinking: coerceThinkingSetting(r.thinking),
    taskBudget: coerceTaskBudget(r.taskBudget),
    autoCompactWindow:
      typeof r.autoCompactWindow === 'number' && Number.isFinite(r.autoCompactWindow) && r.autoCompactWindow > 0
        ? Math.round(r.autoCompactWindow)
        : undefined,
    hooks: coerceHooks(r.hooks),
    messageCount: typeof r.messageCount === 'number' ? r.messageCount : 0,
    terminated: typeof r.terminated === 'boolean' ? r.terminated : false,
    terminatedReason: typeof r.terminatedReason === 'string' ? r.terminatedReason : undefined,
    error: typeof r.error === 'string' ? r.error : undefined,
    lastTurnAt: typeof r.lastTurnAt === 'number' ? r.lastTurnAt : undefined,
    gitStartSha: typeof r.gitStartSha === 'string' ? r.gitStartSha : undefined,
    repoRoot: typeof r.repoRoot === 'string' ? r.repoRoot : undefined,
    worktree: coerceWorktree(r.worktree),
    activeWorktree: coerceActiveWorktree(r.activeWorktree),
    parentId: typeof r.parentId === 'string' ? r.parentId : undefined,
    forkBoundaryUuid: typeof r.forkBoundaryUuid === 'string' ? r.forkBoundaryUuid : undefined,
    mcpServerNames: Array.isArray(r.mcpServerNames) && r.mcpServerNames.every((n: unknown) => typeof n === 'string')
      ? (r.mcpServerNames as string[])
      : undefined,
    enabledPlugins: Array.isArray(r.enabledPlugins) && r.enabledPlugins.every((n: unknown) => typeof n === 'string')
      ? (r.enabledPlugins as string[])
      : undefined,
    showPinnedUserMessage: typeof r.showPinnedUserMessage === 'boolean' ? r.showPinnedUserMessage : undefined,
    autoRecap: typeof r.autoRecap === 'boolean' ? r.autoRecap : undefined,
    transcriptDetail: isTranscriptDetailMode(r.transcriptDetail) ? r.transcriptDetail : undefined,
    cliDebug: typeof r.cliDebug === 'boolean' ? r.cliDebug : undefined,
    appToolsGit: typeof r.appToolsGit === 'boolean' ? r.appToolsGit : undefined,
    firstPartyTools: (() => {
      const v = r.firstPartyTools
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
      const out: Record<string, boolean | null> = {}
      for (const [name, val] of Object.entries(v)) {
        if (typeof val === 'boolean' || val === null) out[name] = val
      }
      const migrated = migrateLegacyGitToolsKey(out) ?? out
      return Object.keys(migrated).length > 0 ? migrated : undefined
    })(),
    slept: typeof r.slept === 'boolean' ? r.slept : undefined,
    pinned: typeof r.pinned === 'boolean' ? r.pinned : undefined,
    ...coerceTeamBinding(id, r),
  }
}

/** Normalize the persisted Agent Team binding. An inconsistent member record
 *  (missing/invalid name) drops the whole binding rather than resurrecting a
 *  half-member; a root is always named `lead`. */
function coerceTeamBinding(
  id: string,
  r: Record<string, unknown>,
): Pick<SessionMeta, 'teamRootId' | 'teamName' | 'teamParentId' | 'teamMode'> {
  const rootRaw = typeof r.teamRootId === 'string' && r.teamRootId ? r.teamRootId : undefined
  if (!rootRaw) return { teamRootId: undefined, teamName: undefined, teamParentId: undefined, teamMode: undefined }
  if (rootRaw === id) {
    return {
      teamRootId: id,
      teamName: TEAM_LEAD_NAME,
      teamParentId: undefined,
      teamMode: r.teamMode === true,
    }
  }
  const name = typeof r.teamName === 'string' && isValidTeamMemberName(r.teamName) ? r.teamName : undefined
  if (!name) return { teamRootId: undefined, teamName: undefined, teamParentId: undefined, teamMode: undefined }
  return {
    teamRootId: rootRaw,
    teamName: name,
    teamParentId: typeof r.teamParentId === 'string' && r.teamParentId ? r.teamParentId : rootRaw,
    teamMode: undefined,
  }
}

function coerceHooks(raw: unknown): SessionHooksConfig | undefined {
  if (raw == null) return undefined
  const result = validateSessionHooksConfig(raw)
  return result.ok ? result.value : undefined
}

/** Narrow untrusted JSON into SessionMemorySettings. Returns undefined
 *  when nothing usable remains — "all keys cleared" and "field absent"
 *  are the same state, so the wholesale upsert in writeStore can never
 *  resurrect a stale value. Exported for session-manager's snapshotMeta,
 *  which normalises the create-body `memory` through the same gate. */
export function coerceMemory(raw: unknown): SessionMemorySettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const out: SessionMemorySettings = {}
  if (typeof r.autoMemoryEnabled === 'boolean') out.autoMemoryEnabled = r.autoMemoryEnabled
  if (typeof r.autoDreamEnabled === 'boolean') out.autoDreamEnabled = r.autoDreamEnabled
  if (typeof r.autoMemoryDirectory === 'string' && r.autoMemoryDirectory.trim()) {
    out.autoMemoryDirectory = r.autoMemoryDirectory.trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Narrow untrusted JSON into explicit per-session plugin settings. Only
 *  boolean/string values survive; empty inner/outer maps collapse to
 *  undefined so a wholesale upsert cannot resurrect cleared values. Exported
 *  for session-manager's snapshotMeta. */
export function coercePluginSettings(raw: unknown): PluginSessionSettingsMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: PluginSessionSettingsMap = {}
  for (const [pluginId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!pluginId || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const inner: Record<string, boolean | string> = {}
    for (const [key, setting] of Object.entries(value as Record<string, unknown>)) {
      if (!key) continue
      if (typeof setting === 'boolean') inner[key] = setting
      else if (
        typeof setting === 'string' &&
        setting.length <= SESSION_SETTING_STRING_MAX &&
        !hasControlChars(setting)
      ) {
        inner[key] = setting
      }
    }
    if (Object.keys(inner).length > 0) out[pluginId] = inner
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Narrow untrusted JSON into a WorktreeInfo. Absent/malformed → undefined.
 *  `path` (the recorded worktree dir, added after the field shipped) is
 *  preserved when it's a non-empty string and dropped otherwise — a legacy
 *  meta without it falls back to the session-id-derived path. */
function coerceWorktree(raw: unknown): WorktreeInfo | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const w = raw as Record<string, unknown>
  if (typeof w.mainRepoPath !== 'string' || typeof w.branch !== 'string' || typeof w.baseSha !== 'string') return undefined
  const out: WorktreeInfo = { mainRepoPath: w.mainRepoPath, branch: w.branch, baseSha: w.baseSha }
  if (typeof w.path === 'string' && w.path) out.path = w.path
  return out
}

/** Narrow untrusted JSON into the provider-owned ActiveWorktreeInfo. A
 *  malformed record drops whole rather than keeping a half-truth. */
function coerceActiveWorktree(raw: unknown): ActiveWorktreeInfo | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const w = raw as Record<string, unknown>
  if (typeof w.name !== 'string' || !w.name || typeof w.path !== 'string' || !w.path) return undefined
  if (w.branch !== null && typeof w.branch !== 'string') return undefined
  return { name: w.name, path: w.path, branch: w.branch }
}

/** Everything a persisted Session carries except the derived messageCount.
 *  `Session.meta` satisfies this structurally; passing it keeps the source
 *  explicit. */
export type SessionMetaSource = Omit<SessionMeta, 'messageCount'>

/** Single Session.meta -> persisted-meta projection. Copies exactly
 *  SESSION_META_KEYS (compile-time checked to cover `keyof SessionMeta`), so a
 *  new persisted field cannot be silently dropped on write. `messageCount` is
 *  re-checkpointed by the caller from the live rings (writeStore stamps it on
 *  s.meta first). */
export function toSessionMeta(s: SessionMetaSource, messageCount: number): SessionMeta {
  const out: Record<string, unknown> = { messageCount }
  const source = s as unknown as Record<string, unknown>
  for (const key of SESSION_META_KEYS) {
    if (key === 'messageCount') continue
    out[key] = source[key]
  }
  return out as unknown as SessionMeta
}

/** The persisted subset captured from spawn Options (create / resume / fork /
 *  clear callers carry these fields). All nullable fields are optional. */
export type SessionMetaSnapshot = Pick<
  SessionMeta,
  | 'cwd'
  | 'model'
  | 'agent'
  | 'preset'
  | 'presetRevision'
  | 'profileId'
  | 'permissionMode'
  | 'title'
  | 'betas'
  | 'additionalDirectories'
  | 'memory'
  | 'pluginSettings'
  | 'effortLevel'
  | 'thinking'
  | 'taskBudget'
  | 'autoCompactWindow'
  | 'hooks'
  | 'mcpServerNames'
  | 'enabledPlugins'
  | 'cliDebug'
  | 'worktree'
  | 'teamRootId'
  | 'teamName'
  | 'teamParentId'
  | 'teamMode'
> & { provider: string }

/** The live-session flavour of SessionMeta: provider is resolved at spawn and
 *  never optional once a Session exists. Disk parsing still returns the wider
 *  SessionMeta (legacy rows may omit provider; parseSessionMeta fills it). */
export type SessionMetaLive = SessionMeta & { provider: string }

/** Mutable persisted fields accepted by the meta write gateway. Identity
 *  (id/provider/createdAt) is fixed at spawn and messageCount is checkpointed
 *  from the live rings, so neither belongs to a patch. */
export type SessionMetaPatch = Partial<
  Omit<SessionMeta, 'id' | 'provider' | 'createdAt' | 'messageCount'>
>

/** Apply a field patch to the live meta object. This and updateMeta are the
 *  only mutation points for Session.meta: callers own persist/broadcast
 *  timing (pump/manager collaborators) by passing through here first. */
export function patchSessionMeta(meta: SessionMetaLive, patch: SessionMetaPatch): void {
  Object.assign(meta, patch)
}

/** Stamp live activity on the meta object without persisting (callers keep
 *  their existing persist timing; pin changes deliberately skip this). */
export function touchSessionMeta(meta: SessionMetaLive, now: number = Date.now()): void {
  meta.lastActivityAt = now
}

/** Checkpoint the ring-derived messageCount onto meta and return the fresh
 *  persisted copy handed to SessionStore (never aliases the live meta). */
export function checkpointSessionMeta(meta: SessionMetaLive, messageCount: number): SessionMeta {
  meta.messageCount = messageCount
  return toSessionMeta(meta, messageCount)
}

/** The spawn-time metadata overrides carried by the create / resume / fork /
 *  clear funnel and keyed onto the persisted meta. */
export interface SessionSpawnPrefs {
  showPinnedUserMessage?: boolean
  autoRecap?: boolean
  transcriptDetail?: TranscriptDetailMode
  appToolsGit?: boolean
  firstPartyTools?: Record<string, boolean | null>
  pinned?: boolean
}

export interface SessionSpawnMetaInput {
  id: string
  provider: string
  now: number
  opts: Options
  snapshot: SessionMetaSnapshot
  existingMeta?: SessionMeta
  prefs?: SessionSpawnPrefs
  /** Current seeded ring sizes; writeStore re-checkpoints it later from the
   *  live rings. */
  messageCount?: number
}

/** Build the complete persisted meta for one spawn (create / resume / fork /
 *  clear / teammate). This mirrors the old spawn literal's precedence rules:
 *  same-id resumes carry persisted ownership/UI fields via `existingMeta`,
 *  while fresh spawns take the options snapshot; lifecycle resets to live
 *  (`terminated: false`, `slept: false`, no error). */
export function sessionMetaForSpawn(input: SessionSpawnMetaInput): SessionMetaLive {
  const { id, provider, now, opts, snapshot, existingMeta, prefs } = input
  const record = opts as Record<string, unknown>
  return {
    id,
    provider,
    createdAt: existingMeta?.createdAt ?? now,
    lastActivityAt: now,
    cwd: existingMeta?.cwd ?? snapshot.cwd,
    model: snapshot.model,
    agent: snapshot.agent,
    preset: snapshot.preset,
    presetRevision: snapshot.presetRevision,
    profileId: snapshot.profileId,
    permissionMode: opts.permissionMode === 'plan' ? 'default' : opts.permissionMode,
    title: existingMeta?.title ?? snapshot.title,
    betas: snapshot.betas,
    fastMode: existingMeta?.fastMode,
    memory: existingMeta?.memory ?? snapshot.memory,
    pluginSettings: existingMeta?.pluginSettings ?? snapshot.pluginSettings,
    effortLevel: snapshot.effortLevel,
    thinking: snapshot.thinking,
    taskBudget: snapshot.taskBudget,
    autoCompactWindow: snapshot.autoCompactWindow,
    hooks: existingMeta?.hooks ?? snapshot.hooks,
    additionalDirectories: existingMeta?.additionalDirectories ?? snapshot.additionalDirectories,
    messageCount: input.messageCount ?? 0,
    terminated: false,
    terminatedReason: undefined,
    error: undefined,
    lastTurnAt: existingMeta?.lastTurnAt,
    gitStartSha: existingMeta?.gitStartSha,
    repoRoot: existingMeta?.repoRoot,
    worktree: existingMeta?.worktree ?? snapshot.worktree,
    activeWorktree: existingMeta?.activeWorktree,
    parentId: record.parentId as string | undefined,
    forkBoundaryUuid: record.forkBoundaryUuid as string | undefined,
    mcpServerNames: snapshot.mcpServerNames,
    enabledPlugins: snapshot.enabledPlugins,
    showPinnedUserMessage: prefs?.showPinnedUserMessage ?? existingMeta?.showPinnedUserMessage,
    autoRecap: prefs?.autoRecap ?? existingMeta?.autoRecap,
    transcriptDetail: prefs?.transcriptDetail ?? existingMeta?.transcriptDetail,
    cliDebug: existingMeta?.cliDebug ?? snapshot.cliDebug,
    appToolsGit: prefs?.appToolsGit ?? existingMeta?.appToolsGit,
    firstPartyTools: prefs?.firstPartyTools ?? existingMeta?.firstPartyTools,
    slept: false,
    pinned: (prefs?.pinned ?? existingMeta?.pinned) ? true : undefined,
    teamRootId: existingMeta?.teamRootId ?? snapshot.teamRootId,
    teamName: existingMeta?.teamName ?? snapshot.teamName,
    teamParentId: existingMeta?.teamParentId ?? snapshot.teamParentId,
    teamMode: existingMeta?.teamMode ?? snapshot.teamMode,
  }
}

/** Project spawn Options onto the persisted session-meta subset. */
export function sessionMetaFromOptions(opts: Options, provider: string): SessionMetaSnapshot {
  const settingsHooks = typeof opts.settings === 'object' && opts.settings && !Array.isArray(opts.settings)
    ? (opts.settings as { hooks?: SessionHooksConfig }).hooks
    : undefined
  return {
    provider,
    cwd: opts.cwd,
    model: opts.model,
    // Start-as custom agent name (Options.agent), persisted so resume/fork
    // restart the session in the same persona.
    agent: opts.agent,
    // Preset provenance. Captured from the create/resume Options (the route
    // sets them after resolution; re-spawn builders copy them back from the
    // stored meta). Never re-resolved here — the composition values captured
    // alongside are the session's contract.
    preset: (opts as { preset?: string }).preset,
    presetRevision: (opts as { presetRevision?: string }).presetRevision,
    profileId: (opts as { profileId?: string }).profileId,
    permissionMode: opts.permissionMode === 'plan' ? 'default' : opts.permissionMode,
    title: opts.title,
    // `betas` carries flags like `context-1m-...` that change the
    // model's context window. Must survive restart / resume / fork
    // or the user's 1M session silently downgrades to 200k.
    betas: Array.isArray(opts.betas) ? opts.betas : undefined,
    // Additional working directories (SDK Options.additionalDirectories).
    // Normalized here — the one place every spawn path projects meta from —
    // so the persisted list, the live Session the broker reads, and the SDK
    // payload all agree on absolute paths.
    additionalDirectories: normalizeAdditionalDirectories(
      opts.cwd,
      (opts as { additionalDirectories?: unknown }).additionalDirectories,
    ),
    // Memory passed at create time (app-level `memory` body field) is the
    // session's initial memory intent; coerced through the same gate as
    // persisted metadata.
    memory: coerceMemory((opts as { memory?: unknown }).memory),
    pluginSettings: coercePluginSettings((opts as { pluginSettings?: unknown }).pluginSettings),
    // Effort passed at create time (Options.effort) becomes the session's
    // initial effortLevel so a create-time choice persists like the others.
    effortLevel: opts.effort,
    // Same for thinking: a create-time Options.thinking becomes the
    // session's initial thinking intent.
    thinking: coerceThinkingSetting(opts.thinking),
    // Same for taskBudget: a create-time Options.taskBudget becomes the
    // session's initial budget intent (pure spawn-time key — re-applied on
    // re-spawn only).
    taskBudget: coerceTaskBudget(opts.taskBudget),
    // Auto-compact window — a spawn INTENT (folded into
    // Options.settings.autoCompactWindow on every spawn; the applyFlagSettings
    // channel is inert for this key). Read from the `settings` map — the one
    // place every spawn path carries it (create body, baseSpawnOptions and
    // the side-chat / resume builders fold it there). Normalised to a
    // positive finite token count (undefined = "auto").
    autoCompactWindow: (() => {
      const w = (opts as { settings?: { autoCompactWindow?: unknown } }).settings?.autoCompactWindow
      return typeof w === 'number' && Number.isFinite(w) && w > 0 ? Math.round(w) : undefined
    })(),
    hooks: settingsHooks,
    // Capture the resolved MCP server names so the client can compute
    // "available" without the flaky mcp-status SDK control request.
    // Prefer the explicit user selection (create route / re-spawn carry it;
    // may be [] = deliberate none) over the resolved spawn map — unknown
    // names stay visible and self-heal out on the next applySessionMcpServers.
    mcpServerNames: (opts as { enabledMcpServers?: string[] }).enabledMcpServers
      ?? (opts.mcpServers ? Object.keys(opts.mcpServers as Record<string, unknown>) : undefined),
    enabledPlugins: (opts as { enabledPlugins?: string[] }).enabledPlugins,
    cliDebug: (opts as { cliDebug?: boolean }).cliDebug,
    worktree: (opts as { worktree?: WorktreeInfo }).worktree,
    // Agent Team binding — app-level spawn metadata (not an SDK Option; the
    // spawn funnel strips these keys before reaching the provider).
    teamRootId: (opts as { teamRootId?: string }).teamRootId,
    teamName: (opts as { teamName?: string }).teamName,
    teamParentId: (opts as { teamParentId?: string }).teamParentId,
    teamMode: typeof (opts as { teamMode?: unknown }).teamMode === 'boolean'
      ? (opts as { teamMode: boolean }).teamMode
      : undefined,
  }
}
