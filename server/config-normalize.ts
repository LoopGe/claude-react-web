// Pure configuration normalization: parsed config.json object -> immutable
// ServerConfig + log settings + notices. No global state, logger, or disk I/O.

import { resolve } from 'node:path'
import { homedir } from 'node:os'
import type { SkillLoadMode } from '../shared/skills.js'
import {
  DEFAULT_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH,
  MIN_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH,
} from '../shared/skills.js'
import type { ProviderProfile } from '../shared/profile.js'
import { DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_ANTHROPIC_MODELS } from '../shared/profile.js'
import type { WorkspaceInstructionConfig } from '../shared/workspace-instructions.js'
import { DEFAULT_WORKSPACE_INSTRUCTION_CONFIG, orderedInstructionCandidates, resolveWorkspaceInstructionConfig } from '../shared/workspace-instructions.js'
import type { RowGapPreset } from '../shared/row-gap.js'
import { isRowGapPreset, DEFAULT_ROW_GAP } from '../shared/row-gap.js'
import type { TextSpacingPreset } from '../shared/text-spacing.js'
import { isTextSpacingPreset, DEFAULT_TEXT_SPACING } from '../shared/text-spacing.js'
import type { FontSizePreset } from '../shared/font-size.js'
import { isFontSizePreset, DEFAULT_FONT_SIZE } from '../shared/font-size.js'
import type { AnimationSpeedPreset } from '../shared/animation-speed.js'
import { isAnimationSpeedPreset, DEFAULT_ANIMATION_SPEED } from '../shared/animation-speed.js'
import type { LocalePreference } from '../shared/i18n/locales.js'
import { DEFAULT_LOCALE_PREFERENCE, isLocalePreference } from '../shared/i18n/locales.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import { DEFAULT_TRANSCRIPT_DETAIL, isTranscriptDetailMode } from '../shared/transcript-detail.js'
import type { SandboxMode } from '../shared/sandbox.js'
import { isSandboxMode } from '../shared/sandbox.js'
import { LOG_LEVELS, LOG_LEVEL_FROM_ENV, LOG_SCOPES_FROM_ENV, type LogLevel } from './log.js'
import { DEFAULT_MAX_UNTRACKED_BYTES } from './constants.js'
import { coerceProfiles, profileDefaultModel, resolveActiveProfile } from './profiles.js'
import { GIT_TOOLS_SERVER_NAME, migrateLegacyGitToolsKey } from '../shared/first-party.js'

export interface ConfigNotice {
  level: 'info' | 'warn'
  message: string
}

export interface NormalizedConfig {
  config: ServerConfig
  logUpdate: { level?: LogLevel; scopes?: string[] | null }
  notices: ConfigNotice[]
}

function noticeMessage(args: unknown[]): string {
  return args.map((arg) => typeof arg === 'string' ? arg : arg instanceof Error ? arg.message : String(arg)).join(' ')
}

/** Schema for config.json */
export interface ConfigFile {
  modelList?: string[]
  modelContextWindows?: Record<string, number>
  /** Model used for AI session recaps (the "(default)" option in the
   *  profile UI). EMPTY — the default — means "use the session's own model";
   *  set it to a specific id to force a cheaper/stronger model. Stored as a
   *  string (not optional) so callers can do plain `if (config.recapModel)`,
   *  same shape as `updateCheckRegistry` below. */
  recapModel?: string
  maxUploadBytes?: number
  historyCap?: number
  /** Separate FIFO budget for subagent frames (parent_tool_use_id != null)
   *  in the in-memory replay ring. Independent of historyCap so subagent
   *  volume never evicts main-thread frames. Default: 300. */
  subagentHistoryCap?: number
  /** Forward subagent text/thinking blocks into the message stream so the
   *  client's SubagentOverlay can render the full nested transcript.
   *  SDK Options key (spawn-time only — NOT a Settings key, so it cannot
   *  be flipped at runtime). Default: true. */
  forwardSubagentText?: boolean
  /** Max sessions per group / max side-by-side panels when a group is open.
   *  Range 2–5. Renamed from `maxOpenPanels` to reflect that the grid is
   *  group-centric (a group fans out that many panels). */
  maxGroupPanels?: number
  /** Enable the native provider's in-place auto-compact: summarize + reset the
   *  model history in place (same session id, append-only log boundary) when a
   *  session crosses the auto-compact window — idle, between API rounds inside
   *  a running turn, or after a provider-confirmed context-overflow error. Also
   *  gates overflow recovery (see nativeAutoCompactOverflowRetries). Native is
   *  the only provider, so this governs every session. Default: true. */
  nativeAutoCompact?: boolean
  /** Preserve resolved file blocks for the native attachment-fidelity pipeline.
   *  Default: true. Disable only to retain legacy handle input for new sends. */
  nativeAttachmentFidelity?: boolean
  /** Inline verified PDFs as native document blocks for NEW native occurrences.
   * Effective only inside nativeAttachmentFidelity; never rewrites old history.
   * Default: true. */
  nativePdfDocuments?: boolean
  /** Process-sandbox mode for model-initiated commands (Bash / PowerShell /
   *  Monitor). `workspace-write` (default) confines writes to the session cwd,
   *  additional directories and the platform temp area; `off` restores the old
   *  unrestricted behavior. A host without an enforcing backend fails closed.
   *  See docs/superpowers/plans/2026-12-09-native-shell-sandbox.md. */
  sandbox?: {
    mode?: string
  }
  /** Persistent automation scheduler configuration. `enabled: false` stops
   *  the scheduler and refuses create/update/pause/resume/remove/run-now
   *  (existing records are kept and deferred while disabled). */
  automations?: {
    enabled?: boolean
    maxConcurrentRuns?: number
  }
  /** Fraction of the effective window (`min(model window, autoCompactWindow)`)
   *  used by the native auto-compact threshold:
   *  `min(floor(effectiveWindow × ratio), effectiveWindow − outputReserve − headroom)`.
   *  Range (0, 1]. Default: 0.8. */
  nativeAutoCompactRatio?: number
  /** Extra headroom (tokens) the native auto-compact threshold subtracts beyond
   *  the output reserve. Non-negative safe integer. Default: 65536. */
  nativeAutoCompactHeadroomTokens?: number
  /** Maximum consecutive context-overflow recoveries (compact, then retry the
   *  failed round) per turn. Non-negative safe integer; 0 disables overflow
   *  recovery. Default: 1. */
  nativeAutoCompactOverflowRetries?: number
  /** Whole recent messages (tokens) kept verbatim beside a compact summary as
   *  the `<recent-context>` checkpoint block. Non-negative safe integer; 0
   *  disables the retained tail. Default: 15000. */
  nativeAutoCompactKeepTokens?: number
  /** Write a compact summary in the background when a session approaches the
   *  auto-compact threshold, so the eventual compaction swaps it in without a
   *  synchronous summary round-trip. Default: true. */
  nativeAutoCompactBackground?: boolean
  /** How far (tokens) before the auto-compact threshold background precompute
   *  may start, capped at half the threshold. Non-negative safe integer; 0
   *  disables background precompute. Default: 40000. */
  nativeAutoCompactPrecomputeLeadTokens?: number
  /** Context window (tokens) the native provider assumes when a model has
   *  neither a `profile.modelContextWindows` override nor a successful
   *  endpoint discovery (`GET {baseUrl}/v1/models/{model}` → max_input_tokens).
   *  A guess by construction — gateways that serve smaller models correct it
   *  here, and per-model overrides stay the precise escape hatch. Positive
   *  safe integer. Default: 1000000. */
  nativeDefaultContextWindow?: number
  /** LEGACY alias for `maxGroupPanels` — still read so existing config.json
   *  files keep working; `maxGroupPanels` wins when both are present. */
  maxOpenPanels?: number
  /** Milliseconds of SDK silence before the session is considered stuck
   *  and auto-interrupted. Set to 0 to disable. Default: 1 hour. */
  workingStuckMs?: number
  /** Bearer token sent as `Authorization: Bearer <token>` to the API
   *  (works for both the official endpoint and Anthropic-compatible proxies).
   *  Required — server refuses to start without it. */
  authToken?: string
  /** API endpoint. Defaults to the official one. Override to point at a
   *  proxy / relay. No trailing slash expected; trimmed during load. */
  baseUrl?: string
  /** Shared WEB ACCESS token (NOT the Anthropic key above). When set, the
   *  web UI requires this token to access REST + WebSocket. Used as the
   *  startup initial value; the effective auth state lives in auth.ts's
   *  holder, not in the frozen config. Intentionally NOT in
   *  WRITABLE_CONFIG_KEYS — the UI must not be able to rewrite it. */
  accessToken?: string
  /** Write logs to a file in `<stateDir>/logs/`. Default: false. */
  logToFile?: boolean
  /** Persisted runtime log level. Restored on boot UNLESS the LOG_LEVEL env
   *  var (or DEBUG_SESSION) is set, in which case env wins as a per-launch
   *  override. Written by PUT /api/log. */
  logLevel?: string
  /** Persisted runtime scope filter (null / [] = all scopes). Restored on
   *  boot unless the LOG_SCOPES env var is set. Written by PUT /api/log. */
  logScopes?: string[] | null
  /** npm registry URL the update checker probes. Defaults to the public
   *  npm registry (https://registry.npmjs.org). Set to empty string to
   *  disable the update check entirely (banner stays hidden, About tab
   *  shows "disabled"). Override to point at a private registry. */
  updateCheckRegistry?: string
  /** Milliseconds between periodic update probes (the web-host npm scheduler
   *  and the desktop feed check share this one value). Set to 0 to disable
   *  periodic checking — startup and manual checks still run. Default: 12 h. */
  updateCheckIntervalMs?: number
  skillLoadMode: string
  enabledSkills: string[]
  /** Maximum characters of each catalog description rendered for the model
   *  (whitespace collapsed, long descriptions truncated with `...`). Integer
   *  >= 3; invalid values warn and keep the default 500. */
  skillCatalogDescriptionMaxLength?: number
  /** Timeout (ms) for non-interactive vendor CLI commands run by CLI
   *  connector accounts. Positive safe integer; default 30 000. */
  connectorCliTimeoutMs?: number
  /** HTTPS archive prefixes tried in order when downloading pinned upstream
   *  skill sets. Default: ["https://codeload.github.com"]. */
  connectorUpstreamSkillUrls?: string[]
  /** Per-prefix timeout (ms) for a complete upstream skill archive download.
   *  Positive safe integer; default 120 000. */
  connectorUpstreamSkillTimeoutMs?: number
  /** Model for the auto-mode permission classifier. EMPTY = use the
   *  session's own model (the classifier fails closed to the human prompt
   *  when neither is set). Empty is the default — see DEFAULTS. */
  autoClassifierModel: string
  autoClassifierTimeout: number
  /** Small-fast model for the native provider's prompt/agent hook evaluators
   *  (the CLI's ANTHROPIC_SMALL_FAST_MODEL; server/config.ts reads no
   *  process.env, so this config field is the override path). EMPTY = unset:
   *  the hook model resolver falls back to its Haiku-class default (agent on
   *  a gateway falls back to the session model). Never the session main model
   *  by default. */
  smallFastModel?: string
  /** Opt-in settings-file hooks bridge: an EXPLICIT path to a Claude Code
   *  settings.json (its `hooks` key) or a bare hooks.json map. Read once at
   *  native spawn; command hooks on native-trigger events only. EMPTY = unset
   *  (no bridge). No auto-discovery — see native-settings-hooks.ts. */
  claudeHooksPath?: string
  /** Global default for the pinned "current question" header. Per-session
   *  overrides (SessionMeta.showPinnedUserMessage) take priority; sessions
   *  without an override inherit this value. */
  showPinnedUserMessage: boolean
  /** Global default for auto-generating a session recap when idle. Per-session
   *  overrides (SessionMeta.autoRecap) take priority; sessions without an
   *  override inherit this value. Manual recap (Alt+R) is never gated. */
  autoRecap: boolean
  /** Global transcript detail preset. Per-session overrides
   *  (SessionMeta.transcriptDetail) take priority. */
  transcriptDetail?: string
  /** Global transcript spacing (`--chat-row-gap`) density preset. A personal
   *  UI preference — global only, never per-session. */
  rowGap?: string
  /** Global message text density preset. A personal UI preference — global
   *  only, never per-session. */
  textSpacing?: string
  /** Global font-size preset. A personal UI preference — global only, never
   *  per-session. */
  fontSize?: string
  /** Global animation-speed preset. A personal UI preference — global only,
   *  never per-session. */
  animationSpeed?: string
  /** Interface language preference: `'auto'` (follow the browser / OS) or a
   *  locale id. A personal UI preference — global only, never per-session,
   *  and never per-request: the host decides, every client follows. */
  language?: string
  /** Global default for per-session CLI debug logging (Options.debug +
   *  debugFile). SessionMeta.cliDebug overrides when set. Default: false. */
  cliDebug?: boolean
  /** Global default for injecting the first-party `git-tools` in-process MCP
   *  server into sessions. Per-session overrides
   *  (SessionMeta.appToolsGit) take priority; sessions without an override
   *  inherit this value. LEGACY — superseded by `firstPartyTools['git-tools']`,
   *  still read for backward compatibility with old config.json files. */
  appToolsGit: boolean
  /** Per-first-party-server global defaults. Each key is an in-process MCP
   *  server name (e.g. `git-tools`); sessions without an override inherit
   *  these. `firstPartyTools['git-tools'].enabled` supersedes the legacy
   *  `appToolsGit` boolean (which is folded in at load when the structured
   *  key is absent). The pre-rename `apptools` key is migrated on load. */
  firstPartyTools?: Record<string, { enabled?: boolean }>
  /** Global default per-request output cap for the native provider (the
   *  `max_tokens` sent on main-turn requests). Profiles may override it with
   *  their own ceiling or an exact-model cap. 0 = unset = the native hard
   *  fallback (16384). Default: 128000. */
  maxOutputTokens: number
  /** Enable shadow-repo file snapshots. When true the snapshot service
   *  captures tool-mutated files into a lightweight git sidecar so sessions
   *  can preview or rewind individual file states. Default: true. */
  fileSnapshots?: boolean
  /** Desired state for OS-login auto-start (daemon). The OS registration is
   *  the actual state — this field records user intent so /api/daemon/status
   *  can detect drift (config on, task missing). Written ONLY by the daemon
   *  enable/disable routes, never as a side effect of PUT /config. Default:
   *  false. */
  autoStart?: boolean
  /** Maximum bytes per untracked (new) file the snapshot sidecar will
   *  ingest per capture. Files exceeding this limit are skipped.
   *  Default: 2 MiB. */
  fileSnapshotsMaxUntrackedBytes?: number
  /** The mention pipeline's kill switch (`@[Label](claude-session:…)`,
   *  `@url:…`, `@agent:…`, `$skill`, `@plugin:…`). The on-disk key keeps its
   *  original `mentions.payload` shape, but the switch covers action rewriting
   *  too: `enabled: false` means the route does not parse, resolve or rewrite
   *  anything, no `[mention-context …]` frame is added, and a message with
   *  tokens is byte-identical to what the client sent (tokens stay literal
   *  text). Default: true. Written as `mentions.payload.enabled` via
   *  PUT /config (the dotted writable key). */
  mentions?: {
    payload?: {
      enabled?: boolean
    }
  }
  /** Workspace-instruction chain configuration (AGENTS.md / CLAUDE.md), read
   *  live by the host readers/composer and the native instruction controller.
   *  Omitted fields keep their defaults; `maxBytes: 0` disables loading.
   *  Candidate lists filter and order the candidates contributed by memory
   *  sources; they never transfer ownership of another source's files. */
  workspaceInstructions?: Partial<WorkspaceInstructionConfig>
}

export interface ServerConfig {
  readonly modelList: readonly string[]
  readonly defaultModel: string
  /** Derived from the active profile. EMPTY = use the session's own model —
   *  read this with plain truthiness (`config.recapModel || sessionModel`). */
  readonly recapModel: string
  readonly maxUploadBytes: number
  readonly historyCap: number
  /** FIFO budget for subagent frames — see ConfigFile.subagentHistoryCap. */
  readonly subagentHistoryCap: number
  /** Forward subagent text/thinking — see ConfigFile.forwardSubagentText. */
  readonly forwardSubagentText: boolean
  /** Enable the native provider's in-place auto-compact — see
   *  ConfigFile.nativeAutoCompact. Default: true. */
  readonly nativeAutoCompact: boolean
  /** Native structured-attachment pipeline gate. Default: true. */
  readonly nativeAttachmentFidelity: boolean
  /** Native document projection for new PDF occurrences. Default: true. */
  readonly nativePdfDocuments: boolean
  /** Process-sandbox configuration — see ConfigFile.sandbox. Frozen; the
   *  mode defaults to workspace-write. */
  readonly sandbox: { readonly mode: SandboxMode }
  /** Automation scheduler settings — see ConfigFile.automations. Frozen;
   *  defaults to enabled with 4 concurrent runs. */
  readonly automations: { readonly enabled: boolean; readonly maxConcurrentRuns: number }
  /** Resolved workspace-instruction chain configuration — see
   *  ConfigFile.workspaceInstructions. Frozen with per-field defaults. */
  readonly workspaceInstructions: WorkspaceInstructionConfig
  /** Native auto-compact threshold ratio — see
   *  ConfigFile.nativeAutoCompactRatio. Range (0, 1]. Default: 0.8. */
  readonly nativeAutoCompactRatio: number
  /** Native auto-compact extra headroom — see
   *  ConfigFile.nativeAutoCompactHeadroomTokens. Default: 65536. */
  readonly nativeAutoCompactHeadroomTokens: number
  /** Native context-overflow recovery retry cap — see
   *  ConfigFile.nativeAutoCompactOverflowRetries. Default: 1. */
  readonly nativeAutoCompactOverflowRetries: number
  /** Kept verbatim recent-context budget — see
   *  ConfigFile.nativeAutoCompactKeepTokens. Default: 15000. */
  readonly nativeAutoCompactKeepTokens: number
  /** Background precompute toggle — see
   *  ConfigFile.nativeAutoCompactBackground. Default: true. */
  readonly nativeAutoCompactBackground: boolean
  /** Background precompute lead — see
   *  ConfigFile.nativeAutoCompactPrecomputeLeadTokens. Default: 40000. */
  readonly nativeAutoCompactPrecomputeLeadTokens: number
  /** Native fallback context window — see
   *  ConfigFile.nativeDefaultContextWindow. Default: 1000000. */
  readonly nativeDefaultContextWindow: number
  readonly workingStuckMs: number
  readonly maxGroupPanels: number
  /** Undefined until config.json is loaded and `authToken` is populated.
   *  `requireAuthToken()` throws if accessed before that. */
  readonly authToken: string | undefined
  readonly baseUrl: string
  /** Shared web access token loaded from config.json. Empty when unset.
   *  Read once at startup by cli.ts; the live auth state lives in auth.ts. */
  readonly accessToken: string
  readonly logToFile: boolean
  /** npm registry the update checker probes. Defaults to the public npm
   *  registry; empty string means the user explicitly disabled the check.
   *  Stored as a string (not optional) so callers can do plain
   *  `if (config.updateCheckRegistry)` without defending against undefined. */
  readonly updateCheckRegistry: string
  /** Periodic update-probe interval — see ConfigFile.updateCheckIntervalMs.
   *  0 disables periodic checking; default 12 h. */
  readonly updateCheckIntervalMs: number
  readonly skillLoadMode: SkillLoadMode
  readonly enabledSkills: readonly string[]
  /** Catalog description length cap — see
   *  ConfigFile.skillCatalogDescriptionMaxLength. Default: 500. */
  readonly skillCatalogDescriptionMaxLength: number
  /** Non-interactive vendor CLI timeout — see ConfigFile.connectorCliTimeoutMs. */
  readonly connectorCliTimeoutMs: number
  /** Pinned upstream skill download prefixes — see
   *  ConfigFile.connectorUpstreamSkillUrls. */
  readonly connectorUpstreamSkillUrls: readonly string[]
  /** Per-prefix upstream skill download timeout — see
   *  ConfigFile.connectorUpstreamSkillTimeoutMs. */
  readonly connectorUpstreamSkillTimeoutMs: number
  /** Model used by the auto-mode security classifier. EMPTY (the default)
   *  means "use the session's own model"; pin a fast, cheap model here when
   *  the session model is a large/slow one, since the classifier must answer
   *  within autoClassifierTimeout or it fails closed to the human prompt. */
  readonly autoClassifierModel: string
  /** Small-fast model for the native prompt/agent hook evaluators — see
   *  ConfigFile.smallFastModel. EMPTY = unset (resolver default applies). */
  readonly smallFastModel: string
  /** Opt-in settings-file hooks bridge path — see ConfigFile.claudeHooksPath.
   *  EMPTY = unset (no settings hook source). */
  readonly claudeHooksPath: string
  /** Timeout (ms) for classifier API calls. The 15s default is measured
   *  against reasoning models (GLM / DeepSeek on Anthropic-compatible
   *  gateways): their thinking block runs 4–9s per verdict, so the old 5s
   *  default failed closed to the human prompt on most requests. */
  readonly autoClassifierTimeout: number
  /** Global default for the pinned "current question" header. Sessions
   *  without an explicit override inherit this. */
  readonly showPinnedUserMessage: boolean
  /** Global default for idle auto-recap. Sessions without an explicit
   *  override inherit this. */
  readonly autoRecap: boolean
  /** Global transcript detail preset. Sessions without an explicit override
   *  inherit this. */
  readonly transcriptDetail: TranscriptDetailMode
  /** Global transcript spacing (`--chat-row-gap`) density preset. Not a
   *  per-session thing — a personal UI preference applied globally. */
  readonly rowGap: RowGapPreset
  /** Global message text density (`--md-*` / `--msg-pad-*`) preset. Sibling of
   *  rowGap (intra-card vs inter-card rhythm). Applied globally. */
  readonly textSpacing: TextSpacingPreset
  /** Global font-size (`--fs-scale`) preset. Sibling of rowGap/textSpacing
   *  but controls size, not spacing. Applied globally. */
  readonly fontSize: FontSizePreset
  /** Global animation-speed — scales every `--motion-duration-*` token.
   *  Sibling of rowGap/textSpacing/fontSize but controls motion duration, not
   *  rhythm or size. Applied globally. */
  readonly animationSpeed: AnimationSpeedPreset
  /** Interface language preference — `'auto'` or a shipped locale id. Read by
   *  GET /config (both the light and the full surface); the client resolves
   *  `'auto'` against its own environment. Never consumed server-side: the
   *  server's own logs and errors stay English by design. */
  readonly language: LocalePreference
  /** Global default for per-session CLI debug logging (spawn-time only). */
  readonly cliDebug: boolean
  /** Global default for the per-session `git-tools` git MCP server. Sessions
   *  without an explicit override inherit this. LEGACY derived convenience —
   *  equals `firstPartyTools['git-tools']?.enabled ?? true`. */
  readonly appToolsGit: boolean
  /** Per-first-party-server global defaults (see ConfigFile). */
  readonly firstPartyTools: Readonly<Record<string, Readonly<{ enabled: boolean }>>>
  /** Global default per-request output cap; see ConfigFile.maxOutputTokens.
   *  Default: 128000. 0 = the native hard fallback. */
  readonly maxOutputTokens: number
  /** Enable shadow-repo file snapshots. Default: true. */
  readonly fileSnapshots: boolean
  /** Mention pipeline kill switch — see ConfigFile.mentions. When false the
   *  send route parses nothing, resolves nothing and rewrites nothing: tokens
   *  stay literal text, byte-identical to legacy sends. Default: true. */
  readonly mentionsPayloadEnabled: boolean
  /** Desired state for OS-login auto-start — see ConfigFile.autoStart. */
  readonly autoStart: boolean
  /** Maximum bytes per untracked file the sidecar ingests per capture.
   *  Default: 2 MiB. */
  readonly fileSnapshotsMaxUntrackedBytes: number
  readonly profiles: readonly ProviderProfile[]
  readonly activeProfileId: string
}

/** Hardcoded defaults. Captured as its own constant so applyParsedConfig
 *  can rebuild from defaults each load — that way removing a key from
 *  config.json (or PUT /api/config sending {key: ''}) actually reverts
 *  to the default instead of silently retaining the previously-loaded
 *  value in memory. */
export const DEFAULTS: ServerConfig = Object.freeze<ServerConfig>({
  modelList: Object.freeze([...DEFAULT_ANTHROPIC_MODELS]),
  defaultModel: DEFAULT_ANTHROPIC_MODELS[0] ?? '',
  // Deliberately EMPTY: empty = "use the session's own model". A hardcoded
  // default (previously 'claude-haiku-4-5-20251001') is a model id that a
  // third-party gateway may not serve at all, and the failure surfaces as a
  // 401 at request time rather than as an obvious config error.
  recapModel: '',
  maxUploadBytes: 500 * 1024 * 1024,
  historyCap: 500,
  subagentHistoryCap: 300,
  forwardSubagentText: true,
  nativeAutoCompact: true,
  nativeAttachmentFidelity: true,
  nativePdfDocuments: true,
  sandbox: Object.freeze({ mode: 'workspace-write' as const }),
  automations: Object.freeze({ enabled: true, maxConcurrentRuns: 4 }),
  workspaceInstructions: DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
  nativeAutoCompactRatio: 0.8,
  nativeAutoCompactHeadroomTokens: 65536,
  nativeAutoCompactOverflowRetries: 1,
  nativeAutoCompactKeepTokens: 15_000,
  nativeAutoCompactBackground: true,
  nativeAutoCompactPrecomputeLeadTokens: 40_000,
  nativeDefaultContextWindow: 1_000_000,
  workingStuckMs: 60 * 60 * 1000,
  maxGroupPanels: 3,
  authToken: undefined,
  baseUrl: DEFAULT_ANTHROPIC_BASE_URL,
  accessToken: '',
  logToFile: false,
  updateCheckRegistry: 'https://registry.npmjs.org',
  updateCheckIntervalMs: 12 * 60 * 60 * 1000,
  skillLoadMode: 'default',
  enabledSkills: Object.freeze([]),
  skillCatalogDescriptionMaxLength: DEFAULT_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH,
  connectorCliTimeoutMs: 30_000,
  connectorUpstreamSkillUrls: Object.freeze(['https://codeload.github.com']),
  connectorUpstreamSkillTimeoutMs: 120_000,
  autoClassifierModel: '',
  smallFastModel: '',
  claudeHooksPath: '',
  autoClassifierTimeout: 15_000,
  showPinnedUserMessage: true,
  autoRecap: true,
  transcriptDetail: DEFAULT_TRANSCRIPT_DETAIL,
  rowGap: DEFAULT_ROW_GAP,
  textSpacing: DEFAULT_TEXT_SPACING,
  fontSize: DEFAULT_FONT_SIZE,
  animationSpeed: DEFAULT_ANIMATION_SPEED,
  language: DEFAULT_LOCALE_PREFERENCE,
  cliDebug: false,
  appToolsGit: true,
  firstPartyTools: Object.freeze({ [GIT_TOOLS_SERVER_NAME]: Object.freeze({ enabled: true }) }),
  maxOutputTokens: 128000,
  fileSnapshots: true,
  mentionsPayloadEnabled: true,
  autoStart: false,
  fileSnapshotsMaxUntrackedBytes: DEFAULT_MAX_UNTRACKED_BYTES,
  profiles: Object.freeze([]),
  activeProfileId: 'default',
})

/** Synthetic fallback profile derived from DEFAULTS. Used as the migration
 *  source, the coerce fallback, and resolveActiveProfile's last resort. */
export const DEFAULT_PROFILE: ProviderProfile = Object.freeze({
  id: 'default',
  name: 'Default',
  authToken: '',
  baseUrl: DEFAULTS.baseUrl,
  protocol: 'anthropic',
  modelList: Object.freeze([...DEFAULTS.modelList]),
  recapModel: DEFAULTS.recapModel,
})

export function normalizeConfigFile(
  file_: Partial<ConfigFile>,
  env: { logLevelFromEnv?: boolean; logScopesFromEnv?: boolean } = {},
): NormalizedConfig {
  const notices: ConfigNotice[] = []
  const log = {
    info: (...args: unknown[]) => notices.push({ level: 'info' as const, message: noticeMessage(args) }),
    warn: (...args: unknown[]) => notices.push({ level: 'warn' as const, message: noticeMessage(args) }),
  }
  const merged: ServerConfig = { ...DEFAULTS }

  // Derive credential/model fields from the active profile.
  const raw_ = file_ as unknown as Record<string, unknown>
  const profiles = coerceProfiles(raw_.profiles, DEFAULT_PROFILE)
  const rawActiveId = typeof raw_.activeProfileId === 'string' ? raw_.activeProfileId.trim() : ''
  const activeProfileId = rawActiveId || 'default'
  const active = resolveActiveProfile(profiles, activeProfileId, DEFAULT_PROFILE)
  ;(merged as { profiles: readonly ProviderProfile[] }).profiles = Object.freeze(profiles)
  // Report the profile the reader RESOLVED, not the raw string. A dangling
  // activeProfileId survives otherwise, and then every profile reports
  // `isActive: false` (GET /profiles) while DELETE /profiles/:id's "cannot delete
  // the active profile" guard matches nothing — so the profile actually in use
  // could be deleted out from under the server. Writers normalize too; doing it
  // in the reader covers every writer (PUT /config, activate, hand edits) at once.
  ;(merged as { activeProfileId: string }).activeProfileId = active.id
  ;(merged as { modelList: readonly string[] }).modelList = Object.freeze([...active.modelList])
  ;(merged as { defaultModel: string }).defaultModel = profileDefaultModel(active)
  ;(merged as { recapModel: string }).recapModel = active.recapModel
  ;(merged as { authToken?: string }).authToken = active.authToken.trim() || undefined
  ;(merged as { baseUrl: string }).baseUrl = active.baseUrl
  if (profiles.length > 0) {
    log.info(`loaded ${profiles.length} profile(s); active=${active.id} (${active.name}), modelList[0]=${profileDefaultModel(active) || '(empty)'}`)
  }
  if (active.authToken) log.info('authToken: configured')

  if (typeof file_.maxUploadBytes === 'number' && file_.maxUploadBytes > 0) {
    ;(merged as { maxUploadBytes: number }).maxUploadBytes = Math.round(file_.maxUploadBytes)
    log.info(`maxUploadBytes: ${merged.maxUploadBytes}`)
  }

  if (typeof file_.historyCap === 'number' && file_.historyCap > 0) {
    ;(merged as { historyCap: number }).historyCap = Math.round(file_.historyCap)
    log.info(`historyCap: ${merged.historyCap}`)
  }

  if (typeof file_.subagentHistoryCap === 'number' && file_.subagentHistoryCap > 0) {
    ;(merged as { subagentHistoryCap: number }).subagentHistoryCap = Math.round(file_.subagentHistoryCap)
    log.info(`subagentHistoryCap: ${merged.subagentHistoryCap}`)
  }

  if (typeof file_.forwardSubagentText === 'boolean') {
    ;(merged as { forwardSubagentText: boolean }).forwardSubagentText = file_.forwardSubagentText
    log.info(`forwardSubagentText: ${merged.forwardSubagentText}`)
  }

  if (typeof file_.nativeAutoCompact === 'boolean') {
    ;(merged as { nativeAutoCompact: boolean }).nativeAutoCompact = file_.nativeAutoCompact
    log.info(`nativeAutoCompact: ${merged.nativeAutoCompact}`)
  }

  if (typeof file_.nativeAttachmentFidelity === 'boolean') {
    ;(merged as { nativeAttachmentFidelity: boolean }).nativeAttachmentFidelity = file_.nativeAttachmentFidelity
    log.info(`nativeAttachmentFidelity: ${merged.nativeAttachmentFidelity}`)
  }

  if (typeof file_.nativePdfDocuments === 'boolean') {
    ;(merged as { nativePdfDocuments: boolean }).nativePdfDocuments = file_.nativePdfDocuments
    log.info(`nativePdfDocuments: ${merged.nativePdfDocuments}`)
  }

  // Process sandbox: only the closed mode vocabulary is accepted. An invalid
  // value is ignored (keeping the built-in default workspace-write, i.e.
  // fail-closed) and warned, so a typo cannot silently disable confinement.
  const sandboxMode = file_.sandbox?.mode
  if (sandboxMode !== undefined) {
    if (isSandboxMode(sandboxMode)) {
      ;(merged as { sandbox: { readonly mode: SandboxMode } }).sandbox = Object.freeze({ mode: sandboxMode })
      log.info(`sandbox.mode: ${sandboxMode}`)
    } else {
      log.warn(`ignoring invalid sandbox.mode ${JSON.stringify(sandboxMode)}; expected "off" or "workspace-write"`)
    }
  }

  // Automations: both fields are optional; invalid values warn and keep the
  // default (enabled, 4 concurrent runs).
  const automationsRaw = file_.automations
  if (automationsRaw !== undefined) {
    if (automationsRaw && typeof automationsRaw === 'object' && !Array.isArray(automationsRaw)) {
      const enabled = typeof automationsRaw.enabled === 'boolean'
        ? automationsRaw.enabled
        : DEFAULTS.automations.enabled
      if (automationsRaw.enabled !== undefined && typeof automationsRaw.enabled !== 'boolean') {
        log.warn(`ignoring invalid automations.enabled ${JSON.stringify(automationsRaw.enabled)}; expected a boolean`)
      }
      const rawMax = automationsRaw.maxConcurrentRuns
      let maxConcurrentRuns = DEFAULTS.automations.maxConcurrentRuns
      if (rawMax !== undefined) {
        if (typeof rawMax === 'number' && Number.isSafeInteger(rawMax) && rawMax >= 1 && rawMax <= 32) {
          maxConcurrentRuns = rawMax
        } else {
          log.warn(`ignoring invalid automations.maxConcurrentRuns ${JSON.stringify(rawMax)}; expected an integer in 1..32`)
        }
      }
      ;(merged as { automations: { readonly enabled: boolean; readonly maxConcurrentRuns: number } }).automations =
        Object.freeze({ enabled, maxConcurrentRuns })
      log.info(`automations: enabled=${enabled}, maxConcurrentRuns=${maxConcurrentRuns}`)
    } else {
      log.warn('ignoring invalid automations config; expected an object')
    }
  }

  // Workspace instructions: field-by-field validation with default fallback;
  // an explicit empty candidate array is valid, invalid entries warn.
  const workspaceInstructions = resolveWorkspaceInstructionConfig(file_.workspaceInstructions)
  for (const warning of workspaceInstructions.warnings) log.warn(warning)
  ;(merged as { workspaceInstructions: WorkspaceInstructionConfig }).workspaceInstructions = workspaceInstructions.config
  if (file_.workspaceInstructions !== undefined) {
    const resolved = workspaceInstructions.config
    log.info(
      `workspaceInstructions: maxBytes=${resolved.maxBytes} maxSourceBytes=${resolved.maxSourceBytes}`
      + ` markers=${resolved.projectRootMarkers.join(',')}`
      + ` candidates=${orderedInstructionCandidates(resolved).join(',')}`,
    )
  }

  // Ratio is a fraction of the context window; values above 1 are clamped to
  // 1, non-positive/non-finite values fall back to the default.
  if (
    typeof file_.nativeAutoCompactRatio === 'number'
    && Number.isFinite(file_.nativeAutoCompactRatio)
    && file_.nativeAutoCompactRatio > 0
  ) {
    ;(merged as { nativeAutoCompactRatio: number }).nativeAutoCompactRatio =
      Math.min(1, file_.nativeAutoCompactRatio)
    log.info(`nativeAutoCompactRatio: ${merged.nativeAutoCompactRatio}`)
  }

  // Extra threshold headroom: a non-negative safe integer only; 0 is valid
  // (disables the extra headroom beyond the output reserve).
  if (
    typeof file_.nativeAutoCompactHeadroomTokens === 'number'
    && Number.isSafeInteger(file_.nativeAutoCompactHeadroomTokens)
    && file_.nativeAutoCompactHeadroomTokens >= 0
  ) {
    ;(merged as { nativeAutoCompactHeadroomTokens: number }).nativeAutoCompactHeadroomTokens =
      file_.nativeAutoCompactHeadroomTokens
    log.info(`nativeAutoCompactHeadroomTokens: ${merged.nativeAutoCompactHeadroomTokens}`)
  }

  // Overflow recovery retry cap: a non-negative safe integer only; 0 disables
  // overflow recovery while leaving idle/turn pressure compaction untouched.
  if (
    typeof file_.nativeAutoCompactOverflowRetries === 'number'
    && Number.isSafeInteger(file_.nativeAutoCompactOverflowRetries)
    && file_.nativeAutoCompactOverflowRetries >= 0
  ) {
    ;(merged as { nativeAutoCompactOverflowRetries: number }).nativeAutoCompactOverflowRetries =
      file_.nativeAutoCompactOverflowRetries
    log.info(`nativeAutoCompactOverflowRetries: ${merged.nativeAutoCompactOverflowRetries}`)
  }

  // Kept recent-context budget: 0 disables the retained tail.
  if (
    typeof file_.nativeAutoCompactKeepTokens === 'number'
    && Number.isSafeInteger(file_.nativeAutoCompactKeepTokens)
    && file_.nativeAutoCompactKeepTokens >= 0
  ) {
    ;(merged as { nativeAutoCompactKeepTokens: number }).nativeAutoCompactKeepTokens =
      file_.nativeAutoCompactKeepTokens
    log.info(`nativeAutoCompactKeepTokens: ${merged.nativeAutoCompactKeepTokens}`)
  }

  if (typeof file_.nativeAutoCompactBackground === 'boolean') {
    ;(merged as { nativeAutoCompactBackground: boolean }).nativeAutoCompactBackground =
      file_.nativeAutoCompactBackground
    log.info(`nativeAutoCompactBackground: ${merged.nativeAutoCompactBackground}`)
  }

  // Background precompute lead: 0 disables the background path.
  if (
    typeof file_.nativeAutoCompactPrecomputeLeadTokens === 'number'
    && Number.isSafeInteger(file_.nativeAutoCompactPrecomputeLeadTokens)
    && file_.nativeAutoCompactPrecomputeLeadTokens >= 0
  ) {
    ;(merged as { nativeAutoCompactPrecomputeLeadTokens: number }).nativeAutoCompactPrecomputeLeadTokens =
      file_.nativeAutoCompactPrecomputeLeadTokens
    log.info(`nativeAutoCompactPrecomputeLeadTokens: ${merged.nativeAutoCompactPrecomputeLeadTokens}`)
  }

  // Fallback context window: a positive safe integer only — anything else
  // keeps the default (a bad guess must not shrink the window to garbage).
  if (
    typeof file_.nativeDefaultContextWindow === 'number'
    && Number.isSafeInteger(file_.nativeDefaultContextWindow)
    && file_.nativeDefaultContextWindow > 0
  ) {
    ;(merged as { nativeDefaultContextWindow: number }).nativeDefaultContextWindow =
      file_.nativeDefaultContextWindow
    log.info(`nativeDefaultContextWindow: ${merged.nativeDefaultContextWindow}`)
  }

  // maxGroupPanels (canonical) wins over the legacy `maxOpenPanels` alias.
  // Reading both keeps pre-rename config.json files working unchanged.
  const maxGroupValue = file_.maxGroupPanels ?? file_.maxOpenPanels
  if (typeof maxGroupValue === 'number' && maxGroupValue !== 0) {
    ;(merged as { maxGroupPanels: number }).maxGroupPanels = Math.max(2, Math.min(5, Math.round(maxGroupValue)))
    log.info(`maxGroupPanels: ${merged.maxGroupPanels}`)
  }

  if (typeof file_.workingStuckMs === 'number' && file_.workingStuckMs >= 0) {
    ;(merged as { workingStuckMs: number }).workingStuckMs = Math.round(file_.workingStuckMs)
    log.info(`workingStuckMs: ${merged.workingStuckMs}`)
  }

  if (typeof file_.accessToken === 'string' && file_.accessToken.trim()) {
    ;(merged as { accessToken: string }).accessToken = file_.accessToken.trim()
    // Never log the token value — just confirm a web access token is set.
    log.info('accessToken (web access): configured')
  }

  if (typeof file_.logToFile === 'boolean') {
    ;(merged as { logToFile: boolean }).logToFile = file_.logToFile
    log.info(`logToFile: ${file_.logToFile}`)
  }

  if (file_.skillLoadMode === 'default' || file_.skillLoadMode === 'all' || file_.skillLoadMode === 'allowlist') {
    ;(merged as { skillLoadMode: SkillLoadMode }).skillLoadMode = file_.skillLoadMode
  }

  if (Array.isArray(file_.enabledSkills)) {
    const enabledSkills = file_.enabledSkills.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    ;(merged as { enabledSkills: readonly string[] }).enabledSkills = Object.freeze([...new Set(enabledSkills)])
  }

  if (file_.skillCatalogDescriptionMaxLength !== undefined) {
    const value = file_.skillCatalogDescriptionMaxLength
    if (
      typeof value === 'number'
      && Number.isSafeInteger(value)
      && value >= MIN_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH
    ) {
      ;(merged as { skillCatalogDescriptionMaxLength: number }).skillCatalogDescriptionMaxLength = value
      log.info(`skillCatalogDescriptionMaxLength: ${value}`)
    } else {
      log.warn(
        `ignoring invalid skillCatalogDescriptionMaxLength ${JSON.stringify(value)};`
        + ` expected an integer >= ${MIN_SKILL_CATALOG_DESCRIPTION_MAX_LENGTH}`,
      )
    }
  }

  if (file_.connectorCliTimeoutMs !== undefined) {
    const value = file_.connectorCliTimeoutMs
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647) {
      ;(merged as { connectorCliTimeoutMs: number }).connectorCliTimeoutMs = value
      log.info(`connectorCliTimeoutMs: ${value}`)
    } else {
      log.warn(`ignoring invalid connectorCliTimeoutMs ${JSON.stringify(value)}; expected an integer in 1..2147483647`)
    }
  }

  if (file_.connectorUpstreamSkillUrls !== undefined) {
    const raw = file_.connectorUpstreamSkillUrls
    const urls: string[] = []
    let invalid = !Array.isArray(raw)
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item !== 'string' || !item.trim()) { invalid = true; continue }
        try {
          const url = new URL(item.trim())
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
            invalid = true
            continue
          }
          urls.push(url.toString().replace(/\/+$/, ''))
        } catch {
          invalid = true
        }
      }
      if (urls.length === 0) invalid = true
    }
    if (!invalid) {
      ;(merged as { connectorUpstreamSkillUrls: readonly string[] }).connectorUpstreamSkillUrls = Object.freeze([...new Set(urls)])
      log.info(`connectorUpstreamSkillUrls: ${urls.join(', ')}`)
    } else {
      log.warn('ignoring invalid connectorUpstreamSkillUrls; expected a non-empty array of plain HTTPS URL prefixes')
    }
  }

  if (file_.connectorUpstreamSkillTimeoutMs !== undefined) {
    const value = file_.connectorUpstreamSkillTimeoutMs
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647) {
      ;(merged as { connectorUpstreamSkillTimeoutMs: number }).connectorUpstreamSkillTimeoutMs = value
      log.info(`connectorUpstreamSkillTimeoutMs: ${value}`)
    } else {
      log.warn(`ignoring invalid connectorUpstreamSkillTimeoutMs ${JSON.stringify(value)}; expected an integer in 1..2147483647`)
    }
  }

  if (typeof file_.updateCheckRegistry === 'string') {
    // Don't normalize trailing slashes here — the user may have a server
    // with a quirky path component (e.g. an artifactory path that ends
    // in `/api/npm/mi-npm`). We pass the value through to the fetcher
    // verbatim and let it concatenate `/<package>/latest`.
    const trimmed = file_.updateCheckRegistry.trim()
    ;(merged as { updateCheckRegistry: string }).updateCheckRegistry = trimmed
    if (trimmed) {
      log.info(`updateCheckRegistry: ${trimmed}`)
    }
  }

  // Number.isFinite matters here (unlike workingStuckMs): an Infinity interval
  // turns the scheduler's jitter math into NaN, and setTimeout(NaN) fires
  // immediately — a probe storm from one config typo (JSON `1e999`).
  if (typeof file_.updateCheckIntervalMs === 'number' && Number.isFinite(file_.updateCheckIntervalMs) && file_.updateCheckIntervalMs >= 0) {
    ;(merged as { updateCheckIntervalMs: number }).updateCheckIntervalMs = Math.round(file_.updateCheckIntervalMs)
    log.info(`updateCheckIntervalMs: ${merged.updateCheckIntervalMs}`)
  }

  // Blank/unset falls through to DEFAULTS.autoClassifierModel, which is ''
  // — i.e. "use the session's own model". The truthiness gate is what makes
  // an explicit '' indistinguishable from a removed key, and that is fine:
  // both mean "unset". Do NOT reintroduce a concrete model id here.
  if (typeof file_.autoClassifierModel === 'string' && file_.autoClassifierModel.trim()) {
    ;(merged as { autoClassifierModel: string }).autoClassifierModel = file_.autoClassifierModel.trim()
  }

  // Blank/unset falls through to DEFAULTS.smallFastModel ('' = unset): the
  // hook model resolver then applies its own default (Haiku-class, or the
  // session model for an agent hook on a gateway). Same truthiness gate as
  // autoClassifierModel — an explicit '' is indistinguishable from a removed
  // key, and both mean "unset".
  if (typeof file_.smallFastModel === 'string' && file_.smallFastModel.trim()) {
    ;(merged as { smallFastModel: string }).smallFastModel = file_.smallFastModel.trim()
  }

  if (typeof file_.claudeHooksPath === 'string' && file_.claudeHooksPath.trim()) {
    // The natural value is ~/.claude/settings.json — expand a leading ~ and
    // normalize (the --config-path idiom above); relative paths resolve
    // against the server process cwd, as any config-relative path does.
    ;(merged as { claudeHooksPath: string }).claudeHooksPath =
      resolve(file_.claudeHooksPath.trim().replace(/^~(?=$|[\\/])/, homedir()))
  }

  if (typeof file_.autoClassifierTimeout === 'number' && file_.autoClassifierTimeout > 0) {
    ;(merged as { autoClassifierTimeout: number }).autoClassifierTimeout = Math.round(file_.autoClassifierTimeout)
  }

  if (typeof file_.showPinnedUserMessage === 'boolean') {
    ;(merged as { showPinnedUserMessage: boolean }).showPinnedUserMessage = file_.showPinnedUserMessage
  }

  if (typeof file_.autoRecap === 'boolean') {
    ;(merged as { autoRecap: boolean }).autoRecap = file_.autoRecap
  }

  if (typeof file_.transcriptDetail === 'string' && isTranscriptDetailMode(file_.transcriptDetail)) {
    ;(merged as { transcriptDetail: TranscriptDetailMode }).transcriptDetail = file_.transcriptDetail
  }

  if (typeof file_.rowGap === 'string' && isRowGapPreset(file_.rowGap)) {
    ;(merged as { rowGap: RowGapPreset }).rowGap = file_.rowGap
  }

  if (typeof file_.textSpacing === 'string' && isTextSpacingPreset(file_.textSpacing)) {
    ;(merged as { textSpacing: TextSpacingPreset }).textSpacing = file_.textSpacing
  }

  if (typeof file_.fontSize === 'string' && isFontSizePreset(file_.fontSize)) {
    ;(merged as { fontSize: FontSizePreset }).fontSize = file_.fontSize
  }

  if (typeof file_.animationSpeed === 'string' && isAnimationSpeedPreset(file_.animationSpeed)) {
    ;(merged as { animationSpeed: AnimationSpeedPreset }).animationSpeed = file_.animationSpeed
  }

  // Whitelist, not a cast: a hand-edited `"language": "fr"` (or an old build
  // that wrote something else) must fall back to `auto` instead of reaching the
  // client as a preference no dictionary serves.
  if (isLocalePreference(file_.language)) {
    ;(merged as { language: LocalePreference }).language = file_.language
  }

  if (typeof file_.cliDebug === 'boolean') {
    ;(merged as { cliDebug: boolean }).cliDebug = file_.cliDebug
    log.info(`cliDebug: ${file_.cliDebug}`)
  }

  if (typeof file_.appToolsGit === 'boolean') {
    ;(merged as { appToolsGit: boolean }).appToolsGit = file_.appToolsGit
  }

  // Structured per-first-party-server defaults. The legacy `appToolsGit`
  // boolean is folded into the `git-tools` entry when the file did not itself
  // provide one, so old config.json files keep working. The pre-rename
  // `apptools` key is migrated to `git-tools` on load.
  let fileFirstParty: Record<string, { enabled: boolean }> | undefined
  if (file_.firstPartyTools && typeof file_.firstPartyTools === 'object' && !Array.isArray(file_.firstPartyTools)) {
    const structured: Record<string, { enabled: boolean }> = {}
    for (const [name, raw] of Object.entries(file_.firstPartyTools)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      if (typeof raw.enabled === 'boolean') structured[name] = { enabled: raw.enabled }
    }
    const migrated = migrateLegacyGitToolsKey(structured) ?? structured
    if (Object.keys(migrated).length > 0) {
      fileFirstParty = migrated
      ;(merged as { firstPartyTools: Record<string, { enabled: boolean }> }).firstPartyTools = Object.freeze(
        Object.fromEntries(Object.entries(migrated).map(([k, v]) => [k, Object.freeze(v)])),
      )
    }
  }
  // Fold the legacy flat boolean INTO the structured `git-tools` entry when
  // the file did not itself provide one. The structured map is the single
  // authoritative view of the global defaults (firstPartyEnabled and the
  // global-settings UI both read it structured-first) — without this fold a
  // legacy-only `{ appToolsGit: false }` file would leave the structured map
  // at its default `enabled: true` and the user's setting would be silently
  // dead behind it.
  if (typeof file_.appToolsGit === 'boolean' && fileFirstParty?.[GIT_TOOLS_SERVER_NAME] === undefined) {
    ;(merged as { firstPartyTools: Record<string, { enabled: boolean }> }).firstPartyTools = Object.freeze({
      ...merged.firstPartyTools,
      [GIT_TOOLS_SERVER_NAME]: Object.freeze({ enabled: file_.appToolsGit }),
    })
  }
  // Derive the legacy appToolsGit convenience field from the structured map
  // ONLY when the file itself provided firstPartyTools — structured wins over
  // the flat legacy boolean. A file with just the flat boolean keeps both
  // views at the value the boolean block set above (via the fold).
  if (fileFirstParty?.[GIT_TOOLS_SERVER_NAME]?.enabled !== undefined) {
    ;(merged as { appToolsGit: boolean }).appToolsGit = fileFirstParty[GIT_TOOLS_SERVER_NAME]!.enabled
  }

  if (typeof file_.maxOutputTokens === 'number' && Number.isSafeInteger(file_.maxOutputTokens) && file_.maxOutputTokens >= 0) {
    ;(merged as { maxOutputTokens: number }).maxOutputTokens = file_.maxOutputTokens
  }

  if (typeof file_.fileSnapshots === 'boolean') {
    ;(merged as { fileSnapshots: boolean }).fileSnapshots = file_.fileSnapshots
    log.info(`fileSnapshots: ${merged.fileSnapshots}`)
  }

  if (typeof file_.autoStart === 'boolean') {
    ;(merged as { autoStart: boolean }).autoStart = file_.autoStart
  }

  // Mention payload kill switch. Absent / malformed = ON (the safe read: a
  // typo must not silently disable a shipped feature). `false` is the only
  // value that turns resolution off.
  const mentionsPayload = file_.mentions?.payload?.enabled
  if (typeof mentionsPayload === 'boolean') {
    ;(merged as { mentionsPayloadEnabled: boolean }).mentionsPayloadEnabled = mentionsPayload
    log.info(`mentions.payload.enabled: ${mentionsPayload}`)
  }

  if (typeof file_.fileSnapshotsMaxUntrackedBytes === 'number' && file_.fileSnapshotsMaxUntrackedBytes > 0) {
    ;(merged as { fileSnapshotsMaxUntrackedBytes: number }).fileSnapshotsMaxUntrackedBytes = Math.round(file_.fileSnapshotsMaxUntrackedBytes)
    log.info(`fileSnapshotsMaxUntrackedBytes: ${merged.fileSnapshotsMaxUntrackedBytes}`)
  }

  const logLevelFromEnv = env.logLevelFromEnv ?? LOG_LEVEL_FROM_ENV
  const logScopesFromEnv = env.logScopesFromEnv ?? LOG_SCOPES_FROM_ENV
  const logUpdate: { level?: LogLevel; scopes?: string[] | null } = {}
  if (!logLevelFromEnv
    && typeof file_.logLevel === 'string'
    && LOG_LEVELS.includes(file_.logLevel as LogLevel)) {
    logUpdate.level = file_.logLevel as LogLevel
  }
  if (!logScopesFromEnv && file_.logScopes !== undefined) {
    if (file_.logScopes === null
      || (Array.isArray(file_.logScopes) && file_.logScopes.every((s) => typeof s === 'string'))) {
      logUpdate.scopes = file_.logScopes
    }
  }
  return { config: Object.freeze(merged), logUpdate, notices }
}

