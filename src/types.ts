// Frontend-visible types. Kept minimal — we avoid importing the SDK in the
// browser bundle and instead rely on `unknown`-shaped messages that the UI
// renders defensively.

import type { SessionInfoBase } from '../shared/session-info'
import type { SupportedImageMediaType } from '../shared/image-media'
import type { ImageAttachmentRef } from '../shared/image-attachment'
import type { SessionHooksConfig } from '../shared/hooks'
import {
  PERMISSION_PRESETS,
  type SdkAgentPermissionMode,
} from '../shared/permission-modes'

/** Permission modes this host accepts. Derived from the shared list (which
 *  is locked to the SDK at compile time) so the client union cannot drift. */
export type PermissionMode = SdkAgentPermissionMode

// User-selectable permission modes (dropdowns/chip menus) — the three presets.
export const PERMISSION_MODES: readonly PermissionMode[] = PERMISSION_PRESETS.map((p) => p.mode)

// Keyboard cycle follows the same risk order as the picker: Ask → Auto → Bypass.
export const PERMISSION_MODE_CYCLE: PermissionMode[] = [
  'default',
  'auto',
  'bypassPermissions',
]

/** Reasoning effort level — controls how many tokens the model spends.
 *  The SDK default is 'high' (equivalent to omitting the parameter).
 *  Defined in shared/model-info.ts so both server and client use the same
 *  type; re-exported here for backward-compatible client imports. */
export type { EffortLevel } from '../shared/model-info'
export type { ThinkingDisplay, ThinkingSetting } from '../shared/session-info'
import type { EffortLevel } from '../shared/model-info'

/** User-selectable effort levels, ordered low→max. Shown in the effort
 *  chip dropdown. All five are always offered: unsupported levels for the
 *  current model are silently downgraded by the SDK, so there's no harm in
 *  listing them (and no per-model gating needed). */
export const EFFORT_LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** SDK default effort when none is explicitly set. */
export const DEFAULT_EFFORT_LEVEL: EffortLevel = 'high'

/** Field shape is defined once in shared/session-info.ts and instantiated
 *  here with the client's PermissionMode union. Server uses the SDK's
 *  PermissionMode; both project to the same JSON. */
export type SessionInfo = SessionInfoBase<PermissionMode>

// Re-export the per-session skill override union from shared so the UI
// can construct override values without importing into the same module
// where SessionInfo lives. The shape is identical on both ends.
export type { SessionSkillOverride, SkillLoadMode } from '../shared/skills'

/** A session discoverable on disk via the /resume picker. Mirrors the
 *  server's ResumableSession (server/session-types.ts) — manual mirror,
 *  no automated drift check (same convention as ws-types). Spans both
 *  sessions this app tracks (`known`) and CLI-created ones it doesn't. */
export interface ResumableSession {
  provider?: string
  sessionId: string
  title?: string
  firstPrompt?: string
  /** Last user prompt — server tail-reads it from the transcript, condensed
   *  to 120 chars. Display-only preview in the /resume picker. */
  lastPrompt?: string
  cwd?: string
  createdAt?: number
  lastModified: number
  gitBranch?: string
  known: boolean
  running: boolean
  terminated: boolean
  /** True when terminated but only with a transient reason (crash / query
   *  error) — the server still allows a manual resume. Mirrors
   *  SessionInfo.canRetryResume so the /resume picker can offer retry. */
  canRetryResume?: boolean
}

/** A named collection of sessions for quick switching. Each session belongs
 *  to at most one group (exclusive membership). Sessions not in any group are
 *  "ungrouped" and appear in a separate sidebar section. A group has no
 *  capacity limit and the main area shows ONE session at a time; order of
 *  sessionIds is the sidebar / tab order. */
export interface SessionGroup {
  id: string
  name: string
  sessionIds: string[]
  /** The member shown when the group is activated — the one last viewed.
   *  Absent or stale (not a member) means the first live member. */
  activeSessionId?: string
}

/** Discriminated union for sidebar section rendering. */
export type SidebarSection =
  | { kind: 'group'; group: SessionGroup; sessions: SessionInfo[] }
  | { kind: 'ungrouped'; sessions: SessionInfo[] }

/** Shape of Options we expose in the "new session" form. */
export interface NewSessionForm {
  /** Carried by New-like-this / Restart to preserve the source session's
   *  provider. The create dialog omits it — native is the only provider, so
   *  the server's effective default governs. */
  provider?: string
  cwd?: string
  model?: string
  /** Name of a custom agent definition to start this session as. Omitted
   *  when no agent is selected ("None"). Injected as `Options.agent`. */
  agent?: string
  systemPrompt?: string
  permissionMode?: PermissionMode
  maxTurns?: number
  allowedTools?: string[]
  disallowedTools?: string[]
  title?: string
  /** Anthropic beta flags forwarded verbatim to the SDK. Use this to opt
   *  into extended windows such as the 1M context beta for Sonnet 4/4.5. */
  betas?: string[]
  // Advanced options
  additionalDirectories?: string[]
  fallbackModel?: string
  maxBudgetUsd?: number
  thinking?: 'adaptive' | 'enabled' | 'disabled' | { type: 'enabled'; budgetTokens: number }
  /** API-side task budget in tokens (SDK Options.taskBudget). Spawn-time
   *  only — the model is made aware of its remaining budget so it can pace
   *  tool use and wrap up before the limit. */
  taskBudget?: { total: number }
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  tools?: string[]
  /** Names of global MCP servers to enable for this session. */
  enabledMcpServers?: string[]
  /** Per-first-party-server overrides chosen at create time. Only servers
   *  diverging from the global default are included (absent = inherit). */
  firstPartyTools?: Record<string, boolean>
  /** Compound keys of globally-enabled plugins to carry into this session.
   *  Omitted when all enabled plugins are selected (default); `[]` when none. */
  enabledPlugins?: string[]
  /** Opt-in: run this session in its own git worktree (server provisions
   *  <stateDir>/worktrees/<sessionId> off the repo HEAD). */
  isolateWorktree?: boolean
  /** Auto-compact policy window (absolute tokens) applied at spawn via
   *  `Options.settings.autoCompactWindow`. Omitted = auto (the model-tuned
   *  window). Native clamps it under the model window and derives its
   *  compaction trigger from that effective window (ratio policy). */
  settings?: { autoCompactWindow?: number }
  // Advanced (JSON blobs — rendered as <textarea> and parsed on submit)
  mcpServers?: unknown
  /** Custom environment variables merged into the subprocess environment. */
  env?: Record<string, string>
  /** Frontend-only: target group for the new session. Required. */
  groupId?: string
  /** Frontend-only: create a NEW group with this name at submit time and put
   *  the session in it. Mutually exclusive with `groupId` — set by the
   *  dialog's inline "Create group …" row; App mints the group once the
   *  create POST lands, so cancelling the dialog leaves nothing behind. */
  newGroupName?: string
}

/** Wire shape of a supported model entry. Defined in shared/model-info.ts
 *  so both server and client use the same type; re-exported here for
 *  backward-compatible client imports. */
export type { ModelInfo } from '../shared/model-info'

/** A slash command exposed by the SDK (e.g. /help, /clear). */
export interface SlashCommand {
  name: string
  description: string
  argumentHint: string
  aliases?: string[]
  /** SDK: true when the command is Claude Code's own; absent for user,
   *  project, plugin or MCP commands. Authoritative built-in marker — prefer
   *  it over parsing the "(plugin)" tag out of the description. */
  builtin?: boolean
}

/** A plugin loaded by the SDK. */
export interface Plugin {
  name: string
  path: string
  source?: string
}

/** An agent exposed by the SDK. */
export interface AgentInfo {
  name: string
  description: string
  model?: string
}

/** Per-skill token usage from context-usage. */
export interface SkillFrontmatter {
  name: string
  /** Opaque SDK source identifier (e.g. 'userSettings', 'plugin',
   *  'syncedSkills') — NOT a skill scope. */
  source: string
  /** Present only for plugin-bundled skills: the owning plugin's manifest
   *  name. Verified against the CLI binary's context-usage producer (its
   *  wire schema parses `skillFrontmatter[].pluginName`; the non-prompt
   *  producer branch also stamps source 'plugin'). NOTE: sdk.d.ts lags the
   *  binary here and omits the field — trust the binary, not the d.ts. */
  pluginName?: string
  tokens: number
}

// Re-export canonical QuestionSpec from shared.
export type { QuestionSpec } from '../shared/question-spec.js'

// Re-export canonical PermissionRequest from shared.
// Client instantiates with unknown[] for suggestions (opaque to the UI).
import type { PermissionRequestBase } from '../shared/permission-request.js'
export type PermissionRequest = PermissionRequestBase<unknown[]>

// Re-export canonical MCP elicitation shapes from shared.
// Used by ElicitationDialog and useElicitationChannel; payload types are
// browser-safe (no SDK dependency) so they need no per-client instantiation.
import type { ElicitationDecision, ElicitationRequestUi } from '../shared/elicitation.js'
export type { ElicitationRequestUi, ElicitationDecision }

// Re-export canonical user-dialog shapes from shared. Used by UserDialog and
// useUserDialogChannel; payload types are browser-safe (no SDK dependency).
import type { UserDialogDecision, UserDialogRequestUi } from '../shared/user-dialog.js'
export type { UserDialogRequestUi, UserDialogDecision }

// Re-export the canonical task-record shape from shared. Used by the
// TasksPanel and the session-store mirror; browser-safe (no SDK dependency).
export type { TaskRecordUi } from '../shared/tasks.js'

// Structured /usage data (session cost/token totals + claude.ai plan
// rate-limit windows) — loose shapes shared with the server. EXPERIMENTAL
// SDK API; every field optional, render defensively.
import type { UsageModelEntry } from '../shared/usage'
export type {
  SessionUsageData,
  UsageSessionTotals,
  UsageModelEntry,
  UsageRateLimitWindow,
  UsageRateLimits,
  UsageExtraUsage,
  UsageWindowKey,
} from '../shared/usage'

// Authenticated-account info (SDK accountInfo control request) — the
// server narrows the raw response, so the client shape is clean already.
export type { AccountInfoData } from '../shared/account-info'

// File-snapshot rewind (shadow-repo sidecar) — narrowed server-side.
export type { RewindFilesResult } from '../shared/rewind'

/** Broadcast envelope for a resolved elicitation. */
export interface ElicitationResolved {
  id: string
  decision: ElicitationDecision
}

/** Broadcast envelope for a resolved user dialog. `retractedMessageUuids`
 *  (from the dialog payload) rides on the resolved frame so every tab evicts
 *  the refused leg's already-streamed messages — the CLI's contract is evict
 *  on ANY resolution, never on receipt. */
export interface DialogResolved {
  id: string
  decision: UserDialogDecision
  retractedMessageUuids?: string[]
}

/** Broadcast envelope for a resolved permission. */
export interface PermissionResolved {
  id: string
  behavior: 'allow' | 'deny'
  persisted: boolean
  message?: string
  questionResolution?: 'clarified'
  /** Plan-review outcome (see shared/ws-protocol.ts). */
  planReview?: 'approve' | 'revise' | 'dismiss'
}

/** Subset of SDK message shapes we actually render in the Chat panel. */
export interface SdkMessage {
  type: string
  subtype?: string
  uuid?: string
  session_id?: string
  /** Wall-clock ms when the server first observed this message (stamped in
   *  session-pump / pushToSession before it enters the history ring). Travels
   *  with the message over both replay and live WS frames. Disk-restored
   *  history carries the CLI JSONL's ISO timestamp normalized to epoch ms
   *  (history-reader), so it survives restarts; `restoredFromDisk` marks that
   *  provenance. Absent only for drafts / pre-ack optimistic bubbles and old
   *  disk lines without a parseable timestamp — the UI disables the
   *  card-hover timestamp when undefined rather than guessing. */
  receivedAt?: number
  /** Wall-clock ms when the SDK actually read this user message off its input
   *  queue (i.e. started processing the turn), as opposed to `receivedAt`
   *  which is when the server accepted it over HTTP. The gap is how long the
   *  turn sat queued behind an in-flight turn. Stamped server-side onto the
   *  same object in the history ring, so it rides along on replay — a
   *  reconnecting client sees it already set on consumed messages. Only
   *  meaningful on top-level user messages; absent (undefined) means the
   *  message is still queued and hasn't been picked up yet. */
  consumedAt?: number
  /** parent_tool_use_id is null for top-level user/assistant messages,
   *  and non-null for tool results and subagent-internal frames. The SDK
   *  declares this on both SDKUserMessage and SDKAssistantMessage. */
  parent_tool_use_id?: string | null
  /** Server marker for CLI-generated compaction summaries, not human input. */
  isCompactSummary?: boolean
  /** Server marker for frames normalized from the CLI's persisted JSONL. */
  restoredFromDisk?: boolean
  /** Result frames only: the pump's end-of-turn context snapshot, stamped
   *  before publication so live, reconnect replay, and restart replay agree.
   *  Absent on old persisted results and whenever derivation failed
   *  (fail-closed — the ctx pill hides). */
  context_usage_lite?: { percentage: number; totalTokens: number; maxTokens: number }
  /** Client-only marker for the in-place draft card (inline streaming): a
   *  synthetic assistant message born from `liveTurn.draft` (or a frozen
   *  interrupted half-card). Renders through MessageView's draft branch,
   *  is excluded from search/indices, and its row is later adopted by the
   *  real message via `mirror.draftRowKeys`. Never sent to the server. */
  isDraft?: true
  /** SDK `SDKUserMessage.origin` — the true source of a user-role message.
   *  `kind: 'human'` is genuine human input; `'task-notification'` /
   *  `'peer'` / `'channel'` / `'coordinator'` / `'auto-continuation'` are
   *  synthetic injections. Used to keep synthetic messages from rendering
   *  as "you" bubbles. SDK 0.3.x declares but doesn't always populate this
   *  at runtime; absent → fall back to structural/content sniffing. */
  origin?: { kind: string; senderTaskId?: string; from?: string; name?: string; server?: string }
  /** SDK `SDKUserMessage.isSynthetic` — true when the message was injected
   *  (tool result, task notification, …) rather than typed by a human.
   *  Forward-compat guard alongside `origin`; absent → treat as human
   *  unless `origin.kind` or content sniffing says otherwise. */
  isSynthetic?: boolean
  /** The CLI emits a synthetic assistant message with this flag when an
   *  upstream API error breaks the turn mid-response (e.g. "API Error:
   *  Connection closed mid-response"). The text body is the CLI's polished
   *  error string. We render these as a gentle interrupted-style divider
   *  (transient network blip) rather than a normal assistant bubble or a
   *  fatal error card — see MessageList's assistant branch. */
  isApiErrorMessage?: boolean
  // `message` is present on user/assistant. For user: { role: 'user', content: string }.
  // For assistant: { role: 'assistant', content: ContentBlock[] } (Anthropic SDK shape).
  message?: {
    role?: string
    content?: unknown
  }
  // `stream_event` partials have `event`
  event?: unknown
  error?: string
  // `system/local_command_output` carries its text body at the top level
  // (unlike user/assistant, whose text lives under `message.content`).
  content?: unknown
  /** `rate_limit_event` frames: the plan rate-limit state transition that
   *  triggered the event. Loosely typed — the SDK may add/remove fields. */
  rate_limit_info?: {
    status?: 'allowed' | 'allowed_warning' | 'rejected'
    /** Reset time — unit undocumented (epoch seconds or ms; sniffed at
     *  render by RateLimitView's rateLimitResetMs). */
    resetsAt?: number
    rateLimitType?: string
    utilization?: number
    overageStatus?: string
    isUsingOverage?: boolean
    overageInUse?: boolean
    /** SDK 0.3.295: whether the account has extra usage turned on (reported
     *  on usage-limit warnings). */
    overageEnabled?: boolean
    /** The overage window's own reset time — same unit caveat as resetsAt. */
    overageResetsAt?: number
    /** Why extra usage is unavailable (SDK enum, loosely typed here). */
    overageDisabledReason?: string
  }
  /** `system/memory_recall` frames: how memories were surfaced. 'select'
   *  returns full file bodies chosen by a parallel selector; 'synthesize'
   *  returns a distilled paragraph. */
  mode?: 'select' | 'synthesize'
  /** `system/memory_recall` frames: the surfaced memories. `content` is
   *  present only for synthesize-mode / organization-scope entries;
   *  select-mode file-backed entries are path-only (the CLI lazy-loads
   *  bodies — the browser deliberately cannot read memory files). */
  memories?: { path: string; scope: 'personal' | 'team' | 'organization'; content?: string }[]
  // result messages
  total_cost_usd?: number
  num_turns?: number
  duration_ms?: number
  /** Why the turn ended. Optional on both `success` and `error_*` SDK
   *  `result` messages (the SDK declares it on both result variants). The
   *  two `aborted_*` values mean the user interrupted the turn — the UI
   *  renders those as an interrupted (⊘) result instead of a completed
   *  (✓) one. `max_tokens` means the turn hit its per-request output cap:
   *  a completed turn with truncated output (native wire extension; the
   *  transcript renders a truncation notice, not a failure). This rides
   *  along on the message itself, so it survives Virtuoso unmount/remount
   *  (unlike the old transient ref-based flag). */
  terminal_reason?:
    | 'blocking_limit'
    | 'rapid_refill_breaker'
    | 'prompt_too_long'
    | 'image_error'
    | 'model_error'
    | 'aborted_streaming'
    | 'aborted_tools'
    | 'stop_hook_prevented'
    | 'hook_stopped'
    | 'tool_deferred'
    | 'max_turns'
    | 'max_tokens'
    | 'completed'
  stop_reason?: string | null
  /** SDK 0.3.232+ structured twin of a `/context` result, carried on the
   *  synthetic assistant message that delivers the markdown table. Rendered as
   *  a card; the markdown stays available inside the card. Shape is validated
   *  defensively in the renderer. */
  context_usage?: StructuredContextUsage
  /** SDK 0.3.273 structured twin of a `/usage` result, carried on the
   *  synthetic assistant message that delivers its text. */
  usage_report?: StructuredUsageReport
  [k: string]: unknown
}

/** Defensive mirror of the SDK's `SDKContextUsage` (only what we render). */
export interface StructuredContextUsage {
  model?: string
  total_tokens?: number
  raw_max_tokens?: number
  percentage?: number
  over_limit?: { tokens_over?: number; kind?: string }
  categories?: Array<{
    name?: string
    tokens?: number
    kind?: 'used' | 'free' | 'buffer' | 'deferred'
  }>
}

/** Defensive mirror of the SDK's `SDKUsageReport` (only what we render). */
export interface StructuredUsageReport {
  session?: {
    total_cost_usd?: number
    total_duration_ms?: number
    total_lines_added?: number
    total_lines_removed?: number
    // Single source: shared/usage.ts's defensive mirror of the SDK's
    // ModelUsage — re-declaring the entry inline here drifted the moment a
    // field landed in one copy and not the other.
    model_usage?: Record<string, UsageModelEntry>
  }
  rate_limits?: {
    limits?:
      | Array<{
          kind?: string
          group?: string
          percent?: number
          resets_at?: string | null
          severity?: string
          is_active?: boolean
          scope?: { model?: { display_name?: string } | null; surface?: { display_name?: string } | null } | null
        }>
      | null
    extra_usage?: {
      is_enabled?: boolean
      monthly_limit?: number | null
      used_credits?: number | null
      utilization?: number | null
      currency?: string | null
    } | null
  } | null
}

// ── Content Block ────────────────────────────────────────────────

/** A single content block within an SDK message's content array.
 *  Used by MessageList, ToolUseBlock, and the session-store normalisers
 *  for rendering and tool/plan/subagent extraction. */
export interface Block {
  type: string
  text?: string
  thinking?: string
  name?: string
  id?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
  [k: string]: unknown
}

// ── Image Paste ──────────────────────────────────────────────────

/** Facts about the source image before client-side normalization. */
export interface PastedImageOriginal {
  mediaType: SupportedImageMediaType
  width: number
  height: number
  size: number
}

export interface PastedImage {
  id: string
  /** Legacy base64 payload (restored pre-ref drafts). EMPTY for ref-backed
   *  images — the durable payload is `attachment`, not inline bytes. */
  data: string
  mediaType: SupportedImageMediaType
  width: number
  height: number
  /** Normalized encoded byte length, before base64 (the wire carries ~4/3). */
  size: number
  previewUrl: string
  /** Source facts, present when the image was normalized on intake. */
  original?: PastedImageOriginal
  /** Durable store reference, present once the normalized blob has uploaded.
   *  buildOutgoingBody emits the ref block when this is set; the legacy
   *  base64 block only when it is absent (old restored drafts). */
  attachment?: ImageAttachmentRef
}

// ── MCP Server Status ─────────────────────────────────────────────

export interface McpServerTool {
  name: string
  description?: string
  annotations?: { readOnly?: boolean; destructive?: boolean; openWorld?: boolean }
  /** MCP Apps (SEP-1865) members of the tool's `_meta`, as validated and
   *  size-bounded by the CLI (SDK 0.3.295): `ui` (an object with
   *  `resourceUri`, a `ui://` string) and/or the deprecated flat
   *  `ui/resourceUri`. Only present on tools that declare one. Treated as
   *  opaque here — extractMcpAppResourceUri does the narrowing. */
  _meta?: Record<string, unknown>
}

export interface McpServerStatus {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  serverInfo?: { name?: string; version?: string }
  error?: string
  scope?: string
  /** Definition provenance. `sdk` = an in-process server this host registered
   *  (the first-party tool servers); absent for a spawned/remote server. Native
   *  emits no other value — there is no CLI config-scope provenance. */
  source?: 'sdk'
  config?: unknown
  tools?: McpServerTool[]
}

// ── Global MCP Config ─────────────────────────────────────────────

/** API-safe representation of a stored global MCP server (secrets masked). */
export interface McpServerConfigMeta {
  name: string
  type: 'stdio' | 'sse' | 'http'
  command?: string
  args?: string[]
  url?: string
  alwaysLoad?: boolean
  enabled?: boolean
  createdAt: number
  updatedAt: number
  envKeys?: string[]
  headerKeys?: string[]
  oauthAuthorized?: boolean
  oauthLastAuthorizedAt?: number
}

export interface McpConnectionTestResult {
  success: boolean
  status: 'connected' | 'failed' | 'needs-auth'
  serverInfo?: { name?: string; version?: string }
  toolCount?: number
  tools?: McpServerTool[]
  authRequired?: boolean
  error?: string
}

export type { McpServerInput } from '../shared/mcp-types'
export type {
  McpExportFile,
  McpExportServer,
  McpImportPreviewServer,
  McpImportResult,
} from '../shared/mcp-types'

// ── Session Recap ─────────────────────────────────────────────────

export interface RecapStats {
  messageCount: number
  userTurns: number
  assistantTurns: number
  totalCostUsd: number
  durationMs: number
  toolsUsed: string[]
}

export interface RecapResponse {
  summary: string
  stats: RecapStats
  cached: boolean
  generatedAt: number
  fallback?: boolean
}

// ── Marketplace (homegrown /api/mp) ───────────────────────────────
//
// UI mirror of the server-side types. Intentionally NOT imported from
// the server module — the browser bundle stays free of node-specific
// imports. Drift is bounded because both sides project to the same JSON
// shape; the wire layer is the source of truth.

export interface MpSource {
  type: 'https'
  url: string
  /** Explicit ref the user chose at add time, if any. */
  ref?: string
  /** The branch the marketplace's clone is actually checked out on (resolved
   *  by the server). Set even when no explicit `ref` was given — e.g. a
   *  default-branch clone. */
  branch?: string
}

/** Marketplace summary returned by GET /mp/marketplaces. The cached
 *  manifest is intentionally omitted to keep the list response small;
 *  per-plugin data lives behind GET /mp/marketplaces/:id/plugins. */
export interface MpListItem {
  id: string
  displayName: string
  source: MpSource
  addedAt: number
  lastRefreshedAt: number
  lastSha: string
  pluginCount: number
  /** How many of this marketplace's plugins are enabled (= installed, since
   *  enabling clones/installs). Shown next to the total in the UI. */
  enabledCount: number
  manifestVersion?: string
  ownerName?: string
}

/** Plugin entry as surfaced by the marketplace plugins endpoint. */
export interface MpPluginInfo {
  name: string
  description?: string
  version?: string
  author?: string
  category?: string
  tags?: string[]
  enabled: boolean
}

/** Per-marketplace update status returned by POST /mp/marketplaces/check-updates.
 *  `hasUpdate` is true when the upstream HEAD SHA differs from the locally
 *  stored `lastSha` (i.e. a Refresh would pull new commits). `error` is set
 *  when the ls-remote failed for this one marketplace; the rest still
 *  resolve. `remoteSha` is surfaced for debugging but not currently rendered. */
export interface MpUpdateStatus {
  id: string
  hasUpdate: boolean
  remoteSha?: string
  error?: string
}

/** Non-fatal warning surfaced by the manifest parser. The UI displays
 *  these next to the marketplace so the user knows when a plugin was
 *  silently dropped. */
export interface MpParseWarning {
  kind: 'plugin-missing-name' | 'plugin-dir-not-found' | 'plugin-invalid-name' | 'plugin-bad-shape'
  detail: string
}

/** A custom agent definition, as persisted by the server. Mirrors the
 *  server-side `StoredAgentDefinition` (SDK `AgentDefinition` plus app
 *  bookkeeping). Optional SDK fields are typed permissively since the list
 *  view only consumes name/enabled/description. */
export interface StoredAgentDefinition {
  name: string
  enabled: boolean
  description: string
  prompt: string
  createdAt: number
  updatedAt: number
  model?: string
  permissionMode?: string
  effort?: string | number
  maxTurns?: number
  background?: boolean
  omitClaudeMd?: boolean
  memory?: 'user' | 'project' | 'local'
  initialPrompt?: string
  tools?: string[]
  disallowedTools?: string[]
  mcpServers?: string[]
  skills?: string[]
  observer?: string
  observerMessage?: string
  criticalSystemReminder_EXPERIMENTAL?: string
  /** Session-scoped hook config executed by the native provider's engine. */
  hooks?: SessionHooksConfig
}
