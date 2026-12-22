// Server-side configuration defaults.
//
// Configuration is loaded from <stateDir>/config.json (default
// ~/.claude-react-web/config.json), or from the file named by the CLI
// `--config` flag when given. CLI flags (--model) take priority over the
// config file; hardcoded defaults are the final fallback.
//
// After loadConfig() runs the config object is frozen — mutation attempts
// throw at runtime, making the "load once" invariant explicit.

import { promises as fs } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { writeAtomic } from './json-file-store.js'
import { acquireFileWriteLease } from './file-lease.js'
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
import {
  enableFileLogging, disableFileLogging, setLogConfig,
  LOG_LEVELS, LOG_LEVEL_FROM_ENV, LOG_SCOPES_FROM_ENV, type LogLevel,
  createLogger,
} from './log.js'
import { setWebAuth } from './auth.js'
import { HttpError } from './errors.js'
import { DEFAULT_MAX_UNTRACKED_BYTES } from './constants.js'
import { coerceProfiles, findProfile, profileDefaultModel, profileFromLegacyFields, resolveActiveProfile, type LegacyProfileFields } from './profiles.js'
import { GIT_TOOLS_SERVER_NAME, migrateLegacyGitToolsKey } from '../shared/first-party.js'

const log = createLogger('config')

// Profile types live in shared/profile.ts (neutral, host-free); config
// re-exports them so consumers can keep importing from here.
export type { ProviderProfile } from '../shared/profile.js'

/** Schema for config.json */
interface ConfigFile {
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
  /** Minimum milliseconds since a cwd's last dream consolidation before the
   *  native provider's auto-dream may fire again (per-cwd, checked at turn
   *  end). Finite and >= 0; 0 lets every qualifying turn-end dream. Default:
   *  86400000 (24 h). */
  nativeDreamAfterMs?: number
  /** Minimum number of same-cwd native sessions touched since the last dream
   *  before auto-dream fires. Positive safe integer. Default: 5. */
  nativeDreamSessionCount?: number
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
  /** Native auto-dream elapsed-time threshold — see
   *  ConfigFile.nativeDreamAfterMs. Default: 86400000. */
  readonly nativeDreamAfterMs: number
  /** Native auto-dream touched-session threshold — see
   *  ConfigFile.nativeDreamSessionCount. Default: 5. */
  readonly nativeDreamSessionCount: number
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
const DEFAULTS: ServerConfig = Object.freeze<ServerConfig>({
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
  nativeDreamAfterMs: 86400000,
  nativeDreamSessionCount: 5,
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

/** Hard cap on the total size of pasted images in one message. NOT a user
 *  setting: those bytes ride the buffered JSON message body (base64, ~1.33x),
 *  so this is a memory-safety limit, not a preference. Shared with the
 *  composer fallback and the wire cap in `shared/upload-limits.ts`; the
 *  user-facing file upload knob is `maxUploadBytes`. */
export { MAX_PASTED_IMAGE_BYTES } from '../shared/upload-limits.js'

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

/** Current server config. Frozen after loadConfig() — reads are safe,
 *  writes throw at runtime. */
export let config: ServerConfig = DEFAULTS

/** Return the configured auth token or throw. Use at request time so a
 *  missing token surfaces as an HTTP 401 rather than a silent fallback. */
export function requireAuthToken(): string {
  const token = config.authToken
  if (!token) {
    throw new HttpError(
      401,
      'authToken is not configured. Set `authToken` in config.json (and optionally `baseUrl`).',
    )
  }
  return token
}

/** Test-only: merge overrides into the current frozen config and re-freeze.
 *  Production code loads config via loadConfig(); tests call this to set
 *  authToken/baseUrl without writing a temp file. */
export function __setConfigForTest(overrides: Partial<ServerConfig>): void {
  config = Object.freeze({ ...config, ...overrides })
}

/** The effective default provider. Native is the only provider (Phase 4 of
 *  the native-only removal); the function stays as the single source so
 *  callers need no change. An explicit SessionManager `defaultProvider`
 *  override still wins over this. */
export function effectiveDefaultProvider(): 'native' {
  return 'native'
}

/** The profile a session should use: its pinned profile when present, else the
 *  active profile. A dangling pin self-heals to the active profile. Lives with
 *  the config it reads (formerly exported from session-manager). */
export function effectiveProfileFor(profileId: string | undefined): ProviderProfile {
  if (profileId) {
    const found = findProfile(config.profiles, profileId)
    if (found) return found
    log.warn(`[profile] ${profileId} no longer exists — falling back to active profile`)
  }
  return resolveActiveProfile(config.profiles, config.activeProfileId, DEFAULT_PROFILE)
}

/** Explicit config.json path set by the CLI `--config` flag. Module-level so
 *  every reader/writer of the config file — loadConfig, readConfigFile, the
 *  write queue, clearCredentials — follows one path without threading it
 *  through each signature. Unset = derive `<stateDir>/config.json`. */
let configPathOverride: string | null = null

/** Point config.json at an explicit file for the life of the process. A
 *  leading `~` is expanded here so `--config ~/.claude-react-web/config.json`
 *  works even where the shell does not expand it. Pass undefined to reset. */
export function setConfigPath(filePath?: string): void {
  if (!filePath) {
    configPathOverride = null
    return
  }
  configPathOverride = resolve(filePath.replace(/^~(?=$|[\\/])/, homedir()))
}

/** The config file this process reads and writes: the `--config` override when
 *  set, else `<stateDir>/config.json`. */
export function getConfigPath(stateDir: string): string {
  return configPathOverride ?? join(stateDir, 'config.json')
}

/**
 * Load config from `<stateDir>/config.json`, replacing the config object
 * with a frozen merge of defaults + file values. If the file is missing a
 * starter config is scaffolded; if it is malformed, defaults are used
 * silently.
 */
export async function loadConfig(stateDir: string): Promise<void> {
  const file = getConfigPath(stateDir)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    // Only a MISSING file may be scaffolded. Any other read failure means the
    // file exists but cannot be read, and writeAtomic's tmp+rename needs only
    // DIRECTORY permission — so scaffolding here would atomically replace the
    // real config (credentials included) with defaults. Leave it alone; the
    // setup wizard's write path backs it up and heals it instead.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`could not read ${file} (${(err as Error).message}); leaving it untouched`)
      return
    }
    // File doesn't exist — scaffold a starter config so the user has a
    // concrete file to edit (fill in authToken, adjust models, etc.).
    try {
      const scaffold = {
        profiles: [{
          id: 'default',
          name: 'Default',
          authToken: '',
          baseUrl: DEFAULTS.baseUrl,
          modelList: [...config.modelList],
          // recapModel is deliberately NOT scaffolded: writing a concrete
          // model id here would bake in a model the user's provider may not
          // serve (and it is what made a fresh install's recaps 401 on
          // third-party gateways). Absent = use the session's own model.
        }],
        activeProfileId: 'default',
        maxUploadBytes: config.maxUploadBytes,
        historyCap: config.historyCap,
        maxGroupPanels: config.maxGroupPanels,
      }
      // writeAtomic mkdir -p'd its own dir; plain writeFile does not, so the
      // target directory has to exist first (a --config override pointing into
      // a missing dir must still scaffold).
      await fs.mkdir(dirname(file), { recursive: true })
      // Plain writeFile, NOT writeAtomic: the ENOENT guard above means there is no
      // existing file to clobber, and rename-over-the-path would REPLACE a
      // dangling symlink instead of healing the target it points at — writeFile
      // follows it, which is what a dotfiles setup that symlinks this file needs.
      // mode 0600 because the file holds credentials.
      await fs.writeFile(file, JSON.stringify(scaffold, null, 2), { encoding: 'utf8', mode: 0o600 })
      log.info(`created ${file} - fill in authToken to get started`)
    } catch (err) {
      log.warn(`could not scaffold ${file}:`, (err as Error).message)
    }
    return
  }

  const parsed = tryParseConfigObject(raw)
  if (!parsed.ok) {
    log.warn(`${file} is unusable (${parsed.why}); using defaults`)
    return
  }

  const migrated = await migrateLegacyProfiles(parsed.value, file)
  applyParsedConfig(migrated as unknown as ConfigFile, stateDir, file)
}

/** The pre-`profiles` top-level credential/model keys. Exported because writers
 *  that materialize a profile also have to retire them in the same pass —
 *  leaving one behind lets a later empty `profiles` resurrect a stale value. */
export const LEGACY_PROFILE_KEYS = ['authToken', 'baseUrl', 'modelList', 'modelContextWindows', 'recapModel'] as const

/** Hard-migrate the five legacy top-level credential/model fields into a
 *  `profiles[0]` + `activeProfileId` on first load. Runs once: when `profiles`
 *  is already present it is a no-op. Never throws — a write failure is logged
 *  and the in-memory migration still proceeds. */
async function migrateLegacyProfiles(
  parsed: Record<string, unknown>,
  file: string,
): Promise<Record<string, unknown>> {
  if (Array.isArray(parsed.profiles)) return parsed
  const hasLegacy = LEGACY_PROFILE_KEYS.some((k) => k in parsed)
  if (!hasLegacy) return parsed
  const profile = profileFromLegacyFields(parsed as unknown as LegacyProfileFields, DEFAULT_PROFILE)
  const migrated: Record<string, unknown> = { ...parsed, profiles: [profile], activeProfileId: 'default' }
  for (const k of LEGACY_PROFILE_KEYS) delete migrated[k]
  try {
    await writeAtomic(dirname(file), file, migrated)
    log.info(`migrated legacy authToken/model fields into profiles[0] (${file})`)
  } catch (err) {
    log.warn(`could not write back migrated config:`, (err as Error).message)
  }
  return migrated
}

/** Merge a parsed config.json object into the in-memory config.
 *  Extracted from loadConfig() so doUpdateConfigFile() can skip the
 *  second disk read after writing an update.
 *
 *  Crucially we rebuild from `DEFAULTS`, not the current `config`. If
 *  the user removes a key from config.json (or PUT /api/config sends
 *  `{key: null}` / `{key: ''}` to clear it), `existing` will lack that
 *  key and the merged result must fall back to the hardcoded default.
 *  Building from `config` would carry the stale loaded value forward,
 *  making cleared keys behave like "no change".
 *
 *  For recapModel / autoClassifierModel that
 *  "hardcoded default" is the EMPTY STRING, which the call sites read as
 *  "use the session's own model" — so a cleared key is a working
 *  configuration, not a missing one. Do not put a concrete model id
 *  back into DEFAULTS: it is unroutable on other providers and the
 *  failure only shows up as a 401 at request time. */
function applyParsedConfig(file_: ConfigFile, stateDir: string, _file: string): void {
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

  // Dream elapsed-time threshold: finite non-negative milliseconds only —
  // anything else keeps the default (same revert-to-default semantics as the
  // ratio/window keys above). 0 is valid: dream on every qualifying turn-end.
  if (
    typeof file_.nativeDreamAfterMs === 'number'
    && Number.isFinite(file_.nativeDreamAfterMs)
    && file_.nativeDreamAfterMs >= 0
  ) {
    ;(merged as { nativeDreamAfterMs: number }).nativeDreamAfterMs = Math.round(file_.nativeDreamAfterMs)
    log.info(`nativeDreamAfterMs: ${merged.nativeDreamAfterMs}`)
  }

  // Dream touched-session threshold: a positive safe integer only — anything
  // else keeps the default.
  if (
    typeof file_.nativeDreamSessionCount === 'number'
    && Number.isSafeInteger(file_.nativeDreamSessionCount)
    && file_.nativeDreamSessionCount > 0
  ) {
    ;(merged as { nativeDreamSessionCount: number }).nativeDreamSessionCount = file_.nativeDreamSessionCount
    log.info(`nativeDreamSessionCount: ${merged.nativeDreamSessionCount}`)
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

  config = Object.freeze(merged)

  // Enable or disable file logging based on the loaded config.
  if (config.logToFile) {
    enableFileLogging(stateDir)
  } else {
    disableFileLogging()
  }

  // Restore persisted log level / scopes. Env vars are a per-launch override
  // and win over the persisted value, so only restore the dimensions that
  // weren't set via env. setLogConfig only touches the fields we pass.
  const logUpdate: { level?: LogLevel; scopes?: string[] | null } = {}
  if (!LOG_LEVEL_FROM_ENV
    && typeof file_.logLevel === 'string'
    && LOG_LEVELS.includes(file_.logLevel as LogLevel)) {
    logUpdate.level = file_.logLevel as LogLevel
  }
  if (!LOG_SCOPES_FROM_ENV && file_.logScopes !== undefined) {
    if (file_.logScopes === null
      || (Array.isArray(file_.logScopes) && file_.logScopes.every((s) => typeof s === 'string'))) {
      logUpdate.scopes = file_.logScopes
    }
  }
  if (logUpdate.level !== undefined || logUpdate.scopes !== undefined) {
    setLogConfig(logUpdate)
  }
}

/** Mutable fields the client is allowed to update via PUT /api/config. */
export const WRITABLE_CONFIG_KEYS = [
  'profiles',
  'activeProfileId',
  'maxUploadBytes',
  'historyCap',
  'maxGroupPanels',
  // Legacy alias — still writable so an app-settings reset can clear it from
  // an old config.json alongside the canonical key.
  'maxOpenPanels',
  'workingStuckMs',
  'logToFile',
  'logLevel',
  'logScopes',
  'updateCheckRegistry',
  'updateCheckIntervalMs',
  'skillLoadMode',
  'enabledSkills',
  'autoClassifierModel',
  'autoClassifierTimeout',
  'smallFastModel',
  'claudeHooksPath',
  'showPinnedUserMessage',
  'autoRecap',
  'transcriptDetail',
  'rowGap',
  'textSpacing',
  'fontSize',
  'animationSpeed',
  'language',
  'cliDebug',
  'appToolsGit',
  'firstPartyTools',
  'maxOutputTokens',
  'fileSnapshots',
  // Nested kill switch, written as config.json's `mentions.payload.enabled`.
  // A dotted key keeps PUT /config and `cli config set` flat while the file
  // keeps the spec's shape; see NESTED_WRITABLE_PATHS.
  'mentions.payload.enabled',
  'autoStart',
  'fileSnapshotsMaxUntrackedBytes',
  // Nested process-sandbox mode, written as config.json's `sandbox.mode`.
  'sandbox.mode',
  // Nested automation scheduler switches, written as config.json's
  // `automations.enabled` / `automations.maxConcurrentRuns`.
  'automations.enabled',
  'automations.maxConcurrentRuns',
] as const

/** Dotted writable keys that live in a nested config.json object. */
const NESTED_WRITABLE_PATHS: Readonly<Record<string, readonly string[]>> = {
  'mentions.payload.enabled': ['mentions', 'payload', 'enabled'],
  'sandbox.mode': ['sandbox', 'mode'],
  'automations.enabled': ['automations', 'enabled'],
  'automations.maxConcurrentRuns': ['automations', 'maxConcurrentRuns'],
}

/** Set a nested value, creating only the objects on the path. */
function setNestedConfigValue(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let node = target
  for (const segment of path.slice(0, -1)) {
    const next = node[segment]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      const fresh: Record<string, unknown> = {}
      node[segment] = fresh
      node = fresh
    } else {
      node = next as Record<string, unknown>
    }
  }
  node[path[path.length - 1]!] = value
}

/** Remove a nested value, pruning the now-empty parent objects so a reverted
 *  override does not leave `{ "mentions": { "payload": {} } }` behind. */
function deleteNestedConfigValue(
  target: Record<string, unknown>,
  path: readonly string[],
): void {
  const parents: Record<string, unknown>[] = [target]
  let node = target
  for (const segment of path.slice(0, -1)) {
    const next = node[segment]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return
    node = next as Record<string, unknown>
    parents.push(node)
  }
  delete node[path[path.length - 1]!]
  for (let i = parents.length - 1; i > 0; i--) {
    if (Object.keys(parents[i]!).length > 0) break
    delete parents[i - 1]![path[i - 1]!]
  }
}

/** Parse raw config.json text. Shared by BOTH readers so they cannot disagree
 *  about what a valid config is — one shape rule, defined once. */
function tryParseConfigObject(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; why: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return { ok: false, why: (err as Error).message }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, why: 'valid JSON but not an object' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

/**
 * Read the raw config.json from disk and return it. Returns an empty object
 * if the file doesn't exist or is malformed.
 */
export async function readConfigFile(stateDir: string): Promise<Record<string, unknown>> {
  try {
    const parsed = tryParseConfigObject(await fs.readFile(getConfigPath(stateDir), 'utf8'))
    if (parsed.ok) return parsed.value
  } catch { /* ignore — missing or unreadable both read as no config */ }
  return {}
}

/** Copy a config.json we could not use beside itself, so the caller can start
 *  clean WITHOUT destroying it. If even the backup fails there is nothing safe
 *  left to do: refuse the write with an actionable message rather than let a
 *  writer run over a file we could not preserve. */
async function backUpUnreadable(file: string, why: string): Promise<Record<string, unknown>> {
  // At most ONE backup: a persistently broken config plus repeatedly rejected
  // writes would otherwise stamp a fresh timestamped copy per attempt. The
  // first copy already preserves the original damage.
  const prefix = `${basename(file)}.unreadable-`
  let names: string[] = []
  try { names = await fs.readdir(dirname(file)) } catch { /* let copyFile surface it */ }
  if (names.some((n) => n.startsWith(prefix))) {
    log.warn(`config.json is unreadable (${why}); keeping the existing backup`)
    return {}
  }
  const backup = `${file}.unreadable-${Date.now()}`
  try {
    await fs.copyFile(file, backup)
  } catch {
    throw new HttpError(400, `${file} is unreadable (${why}) and could not be backed up — fix or remove it, then retry`)
  }
  log.warn(`config.json was unreadable (${why}); backed up to ${backup} and continuing`)
  return {}
}

/** The read half of a read-modify-write, for writers.
 *
 *  `readConfigFile` collapses "no file" and "file is unusable" into the same
 *  `{}` — harmless for a read, which just reports unconfigured — but a WRITER
 *  that then stores its own fields over that `{}` would silently discard
 *  everything the damaged file still contained. So anything short of "the file
 *  does not exist" gets backed up first: a read failure (EACCES, a Windows lock,
 *  EIO) or a parse/shape failure alike. This lives HERE so no writer has to
 *  reimplement (or forget) it. */
async function readConfigForWrite(stateDir: string): Promise<Record<string, unknown>> {
  const file = getConfigPath(stateDir)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    // Only "no file yet" is a clean slate. Any other error means the file
    // EXISTS but cannot be read — treat it like an unusable one, or the writer
    // would clobber the real config with no backup.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    return backUpUnreadable(file, (err as Error).message)
  }
  const parsed = tryParseConfigObject(raw)
  if (!parsed.ok) return backUpUnreadable(file, parsed.why)
  return parsed.value
}

/**
 * Merge partial updates into config.json on disk, then hot-reload the
 * in-memory config via loadConfig(). Only fields listed in
 * WRITABLE_CONFIG_KEYS are accepted.
 *
 * Writes are serialized via a promise chain so that concurrent callers
 * (e.g. two browser tabs hitting PUT /config) cannot read-modify-write
 * the same snapshot and silently overwrite each other's changes.
 */
let configWriteQueue: Promise<void> = Promise.resolve()

export function updateConfigFile(
  stateDir: string,
  updates: Record<string, unknown>,
): Promise<void> {
  // Two concerns to balance:
  //   1. The caller MUST see the real outcome of THIS write (resolve or
  //      reject) — otherwise we'd hide write failures from the HTTP layer.
  //   2. The queue MUST NOT be poisoned by a prior failure. If a previous
  //      `doUpdateConfigFile` rejected, a naive `queue.then(thisWrite)`
  //      would skip the handler and propagate the old rejection to every
  //      subsequent caller forever — one transient ENOSPC / EPERM and
  //      every later config write silently no-ops.
  //
  // Solution: the queue swallows errors so it stays fulfilled, but we
  // return a separate promise that exposes the current write's outcome.
  const thisWrite = configWriteQueue.then(() => doUpdateConfigFile(stateDir, updates))
  configWriteQueue = thisWrite.catch(() => {
    // Don't propagate — the next caller's chained .then() must still run.
  })
  return thisWrite
}

/** Cross-process contention on a config read-modify-write. The per-process
 *  `configWriteQueue` serializes callers in one host; this gate serializes the
 *  two hosts sharing the state root. */
class ConfigFileLockedError extends Error {
  constructor() {
    super('config.json is locked by another process')
    this.name = 'ConfigFileLockedError'
  }
}

/** Run one config read-modify-write under the shared config lock. The critical
 *  section is a small read + atomic write; a short retry budget covers it. If
 *  it is still held (a wedged writer), fail with 409 instead of silently
 *  overwriting the other host's fields. */
async function withConfigLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${getConfigPath(stateDir)}.lock`
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let lease
    try {
      lease = acquireFileWriteLease(lockPath, () => new ConfigFileLockedError())
    } catch (err) {
      if (!(err instanceof ConfigFileLockedError)) throw err
      await new Promise((resolve) => setTimeout(resolve, 10))
      continue
    }
    try {
      return await fn()
    } finally {
      lease.release()
    }
  }
  throw new HttpError(409, 'config.json is being updated by another running instance; retry')
}

async function doUpdateConfigFile(
  stateDir: string,
  updates: Record<string, unknown>,
): Promise<void> {
  return withConfigLock(stateDir, () => doUpdateConfigFileLocked(stateDir, updates))
}

async function doUpdateConfigFileLocked(
  stateDir: string,
  updates: Record<string, unknown>,
): Promise<void> {
  const existing = await readConfigForWrite(stateDir)
  for (const key of WRITABLE_CONFIG_KEYS) {
    if (key in updates) {
      const val = updates[key]
      const nestedPath = NESTED_WRITABLE_PATHS[key]
      // Treat null / empty-string as "remove the override" (revert to default).
      // For a model field whose default is itself '' (unset = "use the
      // session's model"), deleting the key and storing '' are equivalent —
      // both reload as ''. See DEFAULTS.
      if (nestedPath) {
        if (val === null || val === '') deleteNestedConfigValue(existing, nestedPath)
        else setNestedConfigValue(existing, nestedPath, val)
      } else if (val === null || val === '') {
        delete existing[key]
      } else {
        existing[key] = val
      }
      // Writing the canonical key retires the legacy `maxOpenPanels` alias in
      // the same pass — both when setting a value and when clearing it. Without
      // this, a stale legacy value left in the file would be resurrected by the
      // `??` fallback on a later partial clear instead of reverting to default.
      if (key === 'maxGroupPanels') delete existing.maxOpenPanels
    }
  }
  const file = getConfigPath(stateDir)
  // Atomic (tmp + rename): a torn config.json is unrecoverable — the next load
  // falls back to defaults and the write after that persists them, wiping every
  // credential and setting. The queue below serializes writers; this makes each
  // individual write crash-safe.
  await writeAtomic(dirname(file), file, existing)
  // Apply the merged result directly instead of re-reading from disk.
  applyParsedConfig(existing as unknown as ConfigFile, stateDir, file)
}

/** Enqueue an arbitrary read-modify-write on the same serialized
 *  `configWriteQueue` as `updateConfigFile`, for fields that aren't in
 *  `WRITABLE_CONFIG_KEYS` (e.g. `accessToken`). The mutate fn operates on the
 *  raw parsed config object in place; the helper persists + re-applies it.
 *  This MUST be used for any direct config.json edit so a concurrent
 *  `updateConfigFile` can't interleave and clobber (or be clobbered by) it. */
export function queueConfigWrite(
  stateDir: string,
  mutate: (existing: Record<string, unknown>) => Promise<void> | void,
): Promise<void> {
  const thisWrite = configWriteQueue.then(() => doRawConfigUpdate(stateDir, mutate))
  configWriteQueue = thisWrite.catch(() => {
    // Don't poison the queue — same rationale as updateConfigFile.
  })
  return thisWrite
}

async function doRawConfigUpdate(
  stateDir: string,
  mutate: (existing: Record<string, unknown>) => Promise<void> | void,
): Promise<void> {
  return withConfigLock(stateDir, () => doRawConfigUpdateLocked(stateDir, mutate))
}

async function doRawConfigUpdateLocked(
  stateDir: string,
  mutate: (existing: Record<string, unknown>) => Promise<void> | void,
): Promise<void> {
  const existing = await readConfigForWrite(stateDir)
  await mutate(existing)
  const file = getConfigPath(stateDir)
  await writeAtomic(dirname(file), file, existing)
  applyParsedConfig(existing as unknown as ConfigFile, stateDir, file)
}

/** Clear connection credentials: authToken + baseUrl (→ defaults) and the web
 *  access token (accessToken, which bypasses WRITABLE_CONFIG_KEYS). Reloads
 *  config and clears live web-auth state. All three deletes run as one
 *  atomic read-modify-write on the config write queue, so a concurrent
 *  PUT /config cannot interleave and silently undo the clear or be clobbered. */
export async function clearCredentials(stateDir: string): Promise<void> {
  await queueConfigWrite(stateDir, (existing) => {
    delete existing.accessToken
    const profiles = Array.isArray(existing.profiles) ? existing.profiles : []
    existing.profiles = profiles.map((p) => {
      if (typeof p !== 'object' || p === null || Array.isArray(p)) return p
      const next = { ...p, authToken: '', baseUrl: DEFAULTS.baseUrl }
      // Capacities belong to the old route, not the official-endpoint default.
      delete next.modelContextWindows
      return next
    })
  })
  await loadConfig(stateDir)
  setWebAuth('', false)
}

