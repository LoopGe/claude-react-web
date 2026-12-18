// Single source of truth for the SessionInfo shape that flows over the
// wire (sessions-snapshot, session-update, session-created frames).
//
// Parameterized over PermissionMode so the server can plug in the SDK's
// PermissionMode union while the client uses its own string-literal
// union — both project to the same JSON. Adding a field here makes
// both ends fail to typecheck until they update, which is the whole
// point: prevents the two `SessionInfo` declarations from drifting.

import type { SessionSkillOverride } from './skills.js'
import type { TranscriptDetailMode } from './transcript-detail.js'
import type { SandboxStatus } from './sandbox.js'
import type { SessionTeamInfo } from './team.js'
import type { EffortOption, ReasoningEffortId } from './model-capability.js'
import type { PluginSessionSettingsMap } from './app-plugins/session-settings.js'
import { GIT_TOOLS_SERVER_NAME, migrateLegacyGitToolsKey } from './first-party.js'

/** Coarse-grained session lifecycle. The server is the single source of
 *  truth for this — derived from `(running, working, queueDepth,
 *  pendingPermission, terminated, dormant)`. The frontend uses it to
 *  gate user-visible behaviour (auto-recap timer, "Refresh recap"
 *  affordance, future idle-only actions) without each consumer having
 *  to re-derive idle-ness from primitive flags.
 *
 *   idle       — session is alive, no work in flight, no queued input
 *   working    — SDK is currently producing a turn (or one is queued)
 *   terminated — Query has ended; resume() will refuse
 *   dormant    — metadata-only, Query was unloaded; needs resume()
 */
export type SessionPhase = 'idle' | 'working' | 'terminated' | 'dormant'

/** AI-generated session recap. Lives on SessionInfo (not in history)
 *  so it travels via WS push and survives the 500-msg history cap. */
export interface SessionRecapStats {
  messageCount: number
  userTurns: number
  assistantTurns: number
  totalCostUsd: number
  durationMs: number
  toolsUsed: string[]
}
export interface SessionRecap {
  /** Lifecycle:
   *    pending — generation in flight (LLM call running)
   *    ready   — summary present and considered fresh
   *    error   — last attempt failed; UI shows the message and a retry
   *  No `absent` state: the field is simply undefined on SessionInfo
   *  when there's nothing to report. */
  status: 'pending' | 'ready' | 'error'
  summary?: string
  stats?: SessionRecapStats
  error?: string
  /** Epoch ms stamped when this generation was DISPATCHED, stable across
   *  its pending → ready/error lifecycle (every frame of one generation
   *  carries the same value). The client keys the recap window's dismissal
   *  on it: closing the card while pending records the stamp, so the card
   *  stays closed when that generation completes, and only a NEW
   *  generation's fresh stamp reopens it. */
  generatedAt?: number
}

/** Per-session auto-memory intent (SDK Settings.autoMemoryEnabled /
 *  autoMemoryDirectory / autoDreamEnabled). Applied via
 *  Query.applyFlagSettings and re-applied on every re-spawn. A key that
 *  is undefined means "not set" (inherit the project/SDK default); the
 *  whole object is undefined when no memory setting has been pinned.
 *  Persisted via SessionMeta so it survives resume / fork / clear. */
export interface SessionMemorySettings {
  autoMemoryEnabled?: boolean
  autoMemoryDirectory?: string
  autoDreamEnabled?: boolean
}

/** Runtime display mode for extended thinking (SDK ThinkingConfig.display /
 *  setMaxThinkingTokens `thinkingDisplay`). `undefined` = default: omit the
 *  field so the SDK/model default applies.
 *
 *  `'highlights'` (SDK 0.3.295: one short title per thinking stretch) is
 *  accepted by the setMaxThinkingTokens LIVE control only — the spawn-time
 *  Options.thinking.display union still narrows to 'summarized' | 'omitted'.
 *  The claude provider therefore strips it from the spawn options and
 *  re-applies it post-spawn via setMaxThinkingTokens (see claude-provider.ts). */
export type ThinkingDisplay = 'summarized' | 'omitted' | 'highlights'

/** Per-session extended-thinking setting (mirrors the SDK's ThinkingConfig
 *  shape, JSON-serializable). `display` is only meaningful while thinking is
 *  on, so the `disabled` variant omits it (SDK ThinkingDisabled has none).
 *  `undefined` on a session means "no explicit choice — use the SDK/model
 *  default". Persisted via SessionMeta so it survives resume / fork / clear. */
export type ThinkingSetting =
  | { type: 'adaptive'; display?: ThinkingDisplay }
  | { type: 'disabled' }
  | { type: 'enabled'; budgetTokens?: number; display?: ThinkingDisplay }

/** Defensive runtime validation + narrowing of an unknown value into a
 *  ThinkingSetting. Returns undefined for anything malformed. An invalid
 *  `display` is STRIPPED rather than rejected — this runs on the persistence
 *  load path too, where dropping the whole value would silently respawn the
 *  session with model-default thinking instead of the stored intent. */
export function coerceThinkingSetting(v: unknown): ThinkingSetting | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const t = v as { type?: unknown; budgetTokens?: unknown; display?: unknown }
  // `display` absent → fine; 'summarized' | 'omitted' | 'highlights' → fine;
  // anything else (numbers, booleans, null, unknown strings) → strip the key,
  // keep the setting. Hoisted once so every variant shares the "omit when
  // absent" rule.
  const extra: { display?: ThinkingDisplay } =
    t.display === 'summarized' || t.display === 'omitted' || t.display === 'highlights'
      ? { display: t.display }
      : {}
  if (t.type === 'adaptive') return { type: 'adaptive', ...extra }
  if (t.type === 'disabled') return { type: 'disabled' }
  if (t.type === 'enabled') {
    // Absent budget = bare enabled (valid). A PRESENT but non-positive /
    // non-numeric budget is malformed — returning bare enabled would silently
    // change the user's meaning, so the whole value is dropped instead.
    if (t.budgetTokens === undefined) {
      return { type: 'enabled', ...extra }
    }
    return typeof t.budgetTokens === 'number' && t.budgetTokens > 0
      ? { type: 'enabled', budgetTokens: Math.round(t.budgetTokens), ...extra }
      : undefined
  }
  return undefined
}

/** Parse a free-text task-budget input into the wire shape. Three outcomes,
 *  deliberately distinct so an edit never silently destroys a persisted
 *  value: `undefined` = the field was emptied (a deliberate clear), a
 *  `{ total }` = a valid positive whole number (exponent notation like
 *  "1e4" parses as 10000 — never parseInt), `null` = non-empty garbage the
 *  caller must surface (toast) instead of treating as a clear. */
export function parseTaskBudgetInput(s: string): { total: number } | undefined | null {
  const trimmed = s.trim()
  if (trimmed === '') return undefined
  const n = Math.round(Number(trimmed))
  if (!Number.isFinite(n) || n <= 0) return null
  return { total: n }
}

/** One plugin that failed to load at CLI startup (SDK `system/init`
 *  `plugin_errors` entry, SDK 0.3.295). Shape mirrors the SDK fields; the
 *  client renders `plugin` / `type` / `message` defensively. */
export interface PluginLoadError {
  /** `name@marketplace`, or the positional `inline[N]` / `synced[N]` tag
   *  for a directory entry that failed before it had a name. */
  plugin: string
  /** Failure category from an open set — unknown values render as generic
   *  failures. */
  type: string
  /** CLI-authored display text. */
  message: string
  /** Source path of the entry, present only when it did not load at all
   *  (--plugin-dir / SDK `plugins` / synced directory / .zip). */
  path?: string
}

/** Worktree isolation metadata. Present (and `cwd` = the worktree path)
 *  when the session runs in its own linked git worktree. */
export interface WorktreeInfo {
  /** The user's MAIN repo checkout — what fork falls back to and what
   *  recreate reads branches from. */
  mainRepoPath: string
  /** Branch created for this session (`crw/<sessionId8>`). Kept after
   *  session deletion. */
  branch: string
  /** Main-repo HEAD at creation time — recreate fallback when the branch
   *  was deleted externally. */
  baseSha: string
  /** Actual worktree directory. Undefined on metas persisted before this
   *  field existed — consumers fall back to the session-id-derived path
   *  (identical for those sessions). Needed because /clear spawns a
   *  replacement session under a NEW id that inherits X's WorktreeInfo
   *  while the directory still lives at the X-named path. */
  path?: string
}

/** The worktree the agent is currently isolated in (EnterWorktree until
 *  ExitWorktree), owned by the provider — every tool call runs in `path`
 *  while it is set. Distinct from `WorktreeInfo` (a session created in its
 *  own worktree at creation time, whose `cwd` IS the worktree). */
export interface ActiveWorktreeInfo {
  /** EnterWorktree name, or the worktree directory basename when entered by
   *  path / hook-provided. */
  name: string
  /** Absolute worktree directory. */
  path: string
  /** Checked-out branch; null when detached or the provider could not name it. */
  branch: string | null
}

/** Structural equality for ActiveWorktreeInfo (null-safe). */
export function sameActiveWorktreeInfo(a: ActiveWorktreeInfo | null, b: ActiveWorktreeInfo | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.name === b.name && a.path === b.path && a.branch === b.branch
}

export interface SessionInfoBase<PM = string> {
  id: string
  provider?: string
  createdAt: number
  lastActivityAt: number
  subscribers: number
  messageCount: number
  cwd?: string
  model?: string
  /** Name of the custom agent definition driving the MAIN thread (the SDK's
   *  `Options.agent` at spawn, `Settings.agent` in the flag layer after a
   *  mid-session switch). Undefined = no agent (plain session).
   *
   *  Not to be confused with delegating work to a SUBagent via the Agent
   *  tool — this is the persona the main conversation itself runs as: its
   *  system prompt, tool restrictions and model. Persisted; survives
   *  resume/restart/fork; runtime-switchable via POST /sessions/:id/agent. */
  agent?: string
  /** YAML preset this session was composed from (label/provenance). The
   *  composition it produced was persisted at create time; resume uses those
   *  stored values rather than re-resolving this name. */
  preset?: string
  /** Preset YAML content hash at create time. Changes only by editing the
   *  preset file afterwards — never by editing this session. */
  presetRevision?: string
  /** Provider profile id this session is pinned to. Undefined = follow the
   *  active (global) profile. Persisted so resume/fork/clear keep the pin. */
  profileId?: string
  /** Display name of the session's effective profile. Server-derived, not
   *  persisted — recomputed from profileId / the active profile at info time. */
  profileName?: string
  permissionMode?: PM
  /** Effective process-sandbox status for this session; undefined = off or
   *  bypassPermissions (the runtime mapping). */
  sandbox?: SandboxStatus
  title?: string
  /** Anthropic beta flags the session was created with — kept around so
   *  restart / resume / fork can re-spawn with the same flags. The
   *  practical case is `context-1m-...` for Sonnet 4's 1M window: without
   *  preservation, restart silently drops back to the default 200k. */
  betas?: string[]
  /** User intent: whether fast mode is requested for this session.
   *  Persisted; survives resume/restart. */
  fastMode?: boolean
  /** Per-session auto-memory settings; see SessionMemorySettings. */
  memory?: SessionMemorySettings
  /** Explicit per-session plugin settings (`contributes.sessionSettings`),
   *  keyed by plugin id then property key. Unset keys fall back to the schema
   *  default. */
  pluginSettings?: PluginSessionSettingsMap

  /** SDK-reported runtime fast-mode state. 'cooldown' means fast mode is
   *  rate-limited and temporarily inactive. Not persisted (the SDK
   *  re-reports it). NOTE: the CLI reports this field ('off' included) on
   *  every init/result regardless of model — it does NOT indicate model
   *  support; use fastModeSupported for that. */
  fastModeState?: 'off' | 'cooldown' | 'on'
  /** Whether the current model supports fast mode at all (keyword-classified
   *  server-side from the model id — the CLI's fast_mode_state report can't
   *  discriminate, and the SDK's model report is untrustworthy on gateway
   *  deployments). Three-state like thinkingSupported: undefined = unknown →
   *  UI shows the chip; false = hide it. Not persisted. */
  fastModeSupported?: boolean
  /** SDK-reported runtime compaction state — true while the CLI is compacting
   *  the transcript (auto-recap / context-window compression). Surfaced so the
   *  WorkingBubble can show "Recap…" instead of a stale phase while the
   *  context window is being compressed mid-turn. Not persisted; the SDK
   *  re-reports it via `system/status` after respawn. */
  compacting?: boolean
  /** One plugin load failure reported by the CLI on `system/init`
   *  (SDK 0.3.295 `plugin_errors`). `plugin` is `name@marketplace` or the
   *  positional `inline[N]` / `synced[N]` tag for an entry that failed before
   *  it had a name; `type` is a category from an open set (path-not-found,
   *  dependency-unsatisfied, …) — treat unknown values as generic failures;
   *  `message` is CLI-authored display text; `path` is present only when the
   *  entry failed to load at all. A plugin that did not load is ABSENT from
   *  the SDK's `plugins[]`, so this list is the only signal that something
   *  was requested but never arrived. Not persisted — the CLI re-reports it
   *  on every init frame; the server keeps the latest frame's value
   *  (absent key → empty) so a respawn self-heals. */
  pluginErrors?: PluginLoadError[]
  /** User intent: reasoning effort level (an opaque model-declared id).
   *  Undefined means no explicit level was chosen; the model's resolved
   *  `effortDefault` applies when one exists. Persisted. */
  effortLevel?: ReasoningEffortId
  /** Reasoning levels the current model offers, with display names. Empty or
   *  absent hides the effort control. Derived from the spawn profile's
   *  declaration/catalog; not persisted. */
  effortOptions?: EffortOption[]
  /** Model default level applied when no explicit level is stored. */
  effortDefault?: ReasoningEffortId
  /** User intent: extended-thinking configuration for this session.
   *  Undefined means no explicit choice (SDK/model default). Persisted. */
  thinking?: ThinkingSetting
  /** User intent: API-side task budget in tokens (SDK Options.taskBudget).
   *  Pure spawn-time key — a change reaches the subprocess only on the next
   *  spawn (resume / fork / respawn), never mid-run. Persisted. */
  taskBudget?: { total: number }  /** Whether the current model supports thinking at all (keyword-classified
   *  from the model id, like effortOptions — the SDK's report is untrustworthy
   *  on gateway deployments). undefined = unknown → UI shows the chip;
   *  false = hide it. Not persisted. */
  thinkingSupported?: boolean
  /** Whether this session's provider supports backgrounding and stopping
   *  in-flight tasks. Undefined on legacy frames retains the Claude-compatible
   *  UI; explicit false hides mutation controls. Not persisted — re-derived
   *  from the provider registry on every live and dormant projection. */
  taskControlSupported?: boolean
  /** Whether this session's provider can stream a running background
   *  shell/monitor's stdout/stderr to the Tasks panel. Three-state like the
   *  other capability projections: undefined on legacy frames keeps the
   *  Claude-compatible UI (gate with `!== false`), explicit false (claude)
   *  hides the live tail. Not persisted — re-derived from the provider
   *  registry on every projection. */
  taskOutputStreamSupported?: boolean
  /** Locked-feature capability booleans, each mirroring its
   *  ProviderCapabilities flag for this session's provider (plugins, hooks,
   *  auto-memory). Three-state like taskControlSupported:
   *  undefined on legacy frames retains the full surface (gate with
   *  `!== false`); explicit false means the provider lacks the feature and the
   *  surface shows-but-disables with a locked-feature note. Not persisted —
   *  re-derived from the provider registry on every live and dormant
   *  projection. */
  pluginsSupported?: boolean
  hooksSupported?: boolean
  memorySupported?: boolean
  /** Whether this session's provider supports selective plugin-SKILL
   *  discovery from enabledPlugins (the create-dialog plugin picker).
   *  Distinct from pluginsSupported (plugins as agent extensions, locked on
   *  native): native consumes enabledPlugins to narrow its plugin-skill
   *  catalog, so both providers support this. Three-state like the
   *  locked-feature booleans: undefined on legacy frames retains the
   *  Claude-compatible UI (gate with `!== false`). Not persisted — re-derived
   *  from the provider registry on every live and dormant projection. */
  pluginSkillsSupported?: boolean
  /** Whether the embedded terminal is available on this server (the
   *  node-pty capability probe — a host property, not a provider one).
   *  Undefined on legacy frames retains the Claude-compatible UI; explicit
   *  false hides the terminal entry points. Not persisted — re-derived from
   *  the cached probe on every live and dormant projection. */
  terminalSupported?: boolean
  /** Whether this session's terminal slot holds a live PTY shell. The
   *  composer terminal indicator reads this fact directly (no terminal
   *  channel subscription needed — it works before first open, after a
   *  reload, and in bystander tabs). Broadcast on terminal lifecycle
   *  transitions only (spawn / exit / close / dispose), never per chunk.
   *  Not persisted — a shell never outlives its server lifetime. */
  terminalRunning?: boolean
  /** Whether this session's provider implements mid-run steering (runtime
   *  degradation is handled inside the handle, so this is the provider
   *  mechanism flag — spec §9). The queued-message cards hide their steer
   *  action when false; sends themselves never steer implicitly. Not
   *  persisted — re-derived from the provider registry on every snapshot. */
  steeringSupported?: boolean
  running: boolean
  terminated: boolean
  terminatedReason?: string
  /** True when the session is `terminated` but only with a *transient*
   *  reason (process crash / query error / spawn failure) AND the server
   *  would still allow a manual `resume()` — i.e. the SDK transcript is
   *  expected to be recoverable. Lets the client offer a "retry resume"
   *  affordance instead of a hard "session ended" dead-end, without the
   *  client having to mirror the server's reason classification.
   *
   *  Always false for non-terminated sessions and for hard-terminal
   *  reasons (deleted / transcript_missing / crash_recovered_fork /
   *  unknown). A successful resume clears `terminated` (and thus this)
   *  via spawn()'s writeStore. */
  canRetryResume?: boolean
  error?: string
  /** True when the session's transcript holder is degraded (reconcile
   *  failed, spec §10). Carried on the live session-update so a degradation
   *  surfaces without waiting for a transcript page fetch; the client shows
   *  a recovery banner and disables send until a successful rebuild retry. */
  transcriptDegraded?: boolean
  /** True while the SDK is mid-turn. Drives the "thinking" animation. */
  working: boolean
  /** Epoch ms when the current turn started. Only set while `working` is
   *  true; allows the UI to compute an accurate elapsed timer. */
  workingSince?: number
  /** Number of background (async) subagents currently in flight for this
   *  session. The parent turn may have COMPLETED (`working` false, phase
   *  'idle'-ish) while these are still running — the SDK's Agent tool acks
   *  a `run_in_background` launch immediately and the main turn ends, but
   *  the subagent keeps producing until a task_notification lands. Derived
   *  server-side from the active subagent-transcript watchers, so the
   *  sidebar can avoid showing a session as a plain green "live" while it
   *  is actually waiting on background work. Undefined/0 when none. */
  backgroundSubagentCount?: number
  /** Epoch ms of the last completed turn. Used to flag unread. */
  lastTurnAt?: number
  /** One-line excerpt of the last completed turn's final reply — cleaned and
   *  truncated server-side (`shared/turn-summary.ts`). Written on the
   *  `result` frame before the session-update that flips `working` to false,
   *  so the client's turn-complete toast / desktop notification can show it
   *  without fetching history. Runtime-only (never persisted, not in
   *  `SessionMeta`), so `infoFromMeta` leaves it undefined. The
   *  unload()/sleep() transitions broadcast the detached session's live
   *  `info(s)`, which may still carry the last completed turn's value; that is
   *  harmless because no working→false edge is produced there (a turn in
   *  flight cleared it when it started). */
  lastTurnSummary?: string
  /** Snapshot of HEAD at session spawn time. Anchors the session-scoped
   *  diff routes. Undefined when cwd was not a git repo at spawn,
   *  HEAD was detached/unborn, or git was unavailable. Survives
   *  process restarts via persistence.coerceMeta. */
  gitStartSha?: string
  /** Worktree isolation metadata. Undefined = the session runs in the user's
   *  own checkout. Persisted; survives resume/restart. */
  worktree?: WorktreeInfo
  /** Agent-entered worktree (EnterWorktree until ExitWorktree). Owned by the
   *  provider and pushed on session-update; persisted as last-known so dormant
   *  sessions keep the chip truthful, then recomputed by the provider on resume. */
  activeWorktree?: ActiveWorktreeInfo
  /** Directories the session may access beyond its cwd (SDK
   *  `Options.additionalDirectories` / CLI `--add-dir`), normalized to absolute
   *  paths at spawn. Persisted. The permission broker treats edits there as
   *  in-scope, and ranged file mentions resolve against them too (they are
   *  known roots, alongside cwd and a worktree's main checkout). */
  additionalDirectories?: string[]
  /** Number of tool-permission requests / AskUserQuestion prompts
   *  awaiting a user decision. Drives the sidebar badge on
   *  SessionCard so users can see at a glance which background
   *  sessions are blocked waiting on them. Always 0 for dormant
   *  sessions (a torn-down Query has no pending callbacks). */
  pendingPermissionCount?: number
  /** Coarse-grained lifecycle. Server-derived; see SessionPhase. */
  phase: SessionPhase
  /** AI session recap. Undefined when no recap has been generated
   *  for this session yet (or the previous one was invalidated and
   *  not yet regenerated). Updated by the recapManager and pushed
   *  via WS frames. */
  recap?: SessionRecap
  /** When present, this session is a Side Chat — a lightweight,
   *  ephemeral fork of the parent session. The value is the parent's
   *  session ID. Undefined for normal sessions. */
  parentId?: string
  /** Agent Team binding: the lead session carries `role: 'lead'` with its own
   *  id as `rootId`; a teammate is a separate session with its own id and
   *  `role: 'member'` pointing at the lead. `enabled` mirrors the lead's Team
   *  mode. Undefined for ordinary sessions. */
  team?: SessionTeamInfo
  /** Names of MCP servers the session was spawned with. Derived from
   *  the resolved mcpServers config passed to the SDK at create / resume
   *  / fork time. Used by the client as a reliable baseline for the
   *  "connected" set — unlike the flaky mcp-status SDK control request,
   *  this travels via the session snapshot (WS) and survives restarts
   *  via persistence. Undefined only for sessions created before this
   *  field was added (legacy). */
  mcpServerNames?: string[]
  /** Compound keys (`<plugin>@<marketplace>`) of the plugin subset this
   *  session was spawned with. `undefined` = all enabled; `[]` = none.
   *  Persisted via SessionMeta. */
  enabledPlugins?: string[]
  /** Per-session skill policy override. Undefined or `{kind:'inherit'}`
   *  means "follow the global config". Overrides are RAM-only — they
   *  reset to inherit on resume so multi-panel users can pin different
   *  skill policies per chat without losing them on the same Query, but
   *  also without surprising state surviving a server restart. */
  skillOverride?: SessionSkillOverride
  /** Per-session override for the pinned "current question" header.
   *  Undefined = inherit the global default (config.showPinnedUserMessage);
   *  a boolean pins this session to that value. Persisted so it survives
   *  resume / fork / reload. */
  showPinnedUserMessage?: boolean
  /** Per-session override for idle auto-recap. Undefined = inherit the
   *  global default (config.autoRecap); a boolean pins this session to
   *  that value. Manual recap (Alt+R) is never gated by this. Persisted
   *  so it survives resume / fork / reload. */
  autoRecap?: boolean
  /** Per-session transcript detail override. Undefined = inherit the global
   *  default (config.transcriptDetail). Persisted so it survives resume /
   *  fork / reload. */
  transcriptDetail?: TranscriptDetailMode
  /** Per-session override for the first-party `git-tools` git MCP server.
   *  Undefined = inherit the global default (config.appToolsGit); a boolean
   *  pins this session to that value. Persisted so it survives resume /
   *  fork / reload. */
  appToolsGit?: boolean
  /** Per-session overrides for first-party tool servers (keyed by server
   *  name). `true`/`false` pin that server; `null` clears the override to
   *  inherit the global default. `appToolsGit` is the legacy single-entry
   *  form of `firstPartyTools['git-tools']`. */
  firstPartyTools?: Record<string, boolean | null>
  /** Runtime-only token stamped by every first-party injection (and dormant
   *  override change). Clients use it to refresh derived tool-status views
   *  after spawn, resume and live re-injection without inferring those events
   *  from configuration or running-state diffs. */
  firstPartyRevision?: string
  /** True when the user explicitly put this session to sleep (dormant) via
   *  the "Sleep" action — distinct from a passive dormant state caused by a
   *  server restart or crash. The client uses this to skip auto/background
   *  resume paths (group-switch sibling resume, programmatic group open) so
   *  a deliberately-slept session isn't woken behind the user's back. An
   *  explicit click / drop / Resume-button still wakes it (and clears the
   *  flag). Persisted so the intent survives a server restart. */
  slept?: boolean
  /** True when the user pinned this session to the top of its sidebar
   *  section. Persisted so the pin survives resume / server restart / clear. */
  pinned?: boolean
}

/** Build the create-time `firstPartyTools` override map that carries a
 *  session's per-server first-party state into a fresh session (restart,
 *  and any future fork-style client re-creation). Boolean overrides are
 *  carried; `null` entries — the live-session "inherit" marker, which is
 *  NOT a valid create-body value — are dropped; the legacy `appToolsGit`
 *  boolean folds into the `git-tools` entry (name matching the server's
 *  GIT_TOOLS_SERVER_NAME / config.ts's legacy fold) unless the structured
 *  map already pins that entry. A pre-rename `apptools` key is migrated.
 *  Returns undefined when there is nothing to preserve, so the create body
 *  can simply omit the key (= inherit). */
export function firstPartyOverridesForCreate(
  session: Pick<SessionInfoBase<unknown>, 'firstPartyTools' | 'appToolsGit'>,
): Record<string, boolean> | undefined {
  const out: Record<string, boolean> = {}
  const migrated = migrateLegacyGitToolsKey(session.firstPartyTools) ?? {}
  for (const [name, v] of Object.entries(migrated)) {
    if (typeof v === 'boolean') out[name] = v
  }
  if (!(GIT_TOOLS_SERVER_NAME in out) && typeof session.appToolsGit === 'boolean') {
    out[GIT_TOOLS_SERVER_NAME] = session.appToolsGit
  }
  return Object.keys(out).length > 0 ? out : undefined
}
