// Native-defined host-service ports: the injection boundary through which the
// native provider receives the host capabilities it does not own (config,
// auxiliary LLM calls, MCP transports, verified attachment reads, skill
// discovery, plugin contributions, transcript normalization, the CLAUDE.md
// memory chain, the auto-memory store). The interfaces are neutral — only
// shared/* types and SDK types cross this boundary; the real implementations
// live HOST-side (../native-host-adapters.ts) and are injected via
// NativeProvider opts.ports.
// Raw credential fields never cross into native: ConfigPort hands over
// resolved profiles, not the config singleton.

import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { ProviderProfile } from '../../../shared/profile.js'
import type { McpTransportTarget } from '../../../shared/mcp-transport.js'
import type { ResolvedFileAttachment } from '../../../shared/attachment-types.js'
import type { ImageAttachmentRef } from '../../../shared/image-attachment.js'
import type { SupportedImageMediaType } from '../../../shared/image-media.js'
import type { WorkspaceInstructionConfig } from '../../../shared/workspace-instructions.js'
import type { SandboxMode, SandboxStatus } from '../../../shared/sandbox.js'
import type { NativeSandboxExecution, NativeSandboxPolicyInput } from './sandbox-types.js'
import type { SkillRecord, SkillRootInfo } from '../../../shared/skills.js'
import type { SessionHooksConfig } from '../../../shared/hooks.js'
import type {
  SessionContributionSnapshot,
  SourceQuery,
} from '../../../shared/session-contributions/types.js'
import type { HistoryPage, RawLine } from '../../../shared/transcript-format.js'
import type { MemoryExternalStore, MemoryStoreSnapshot } from '../../../shared/memory-store.js'
import type { UsageAuxCaller, UsageAuxReading } from '../../../shared/usage.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { TokenUsage } from './vocabulary/types.js'

/** Getter-backed LIVE view of the host config plus resolved-profile methods.
 *  Getters read the CURRENT config binding, so runtime reload and call-time
 *  closures observe fresh values. Profile resolution policy (active selection
 *  and legacy fallback construction) stays host-side inside the adapter. */
export interface NativeConfigPort {
  readonly nativeAttachmentFidelity: boolean
  readonly nativePdfDocuments: boolean
  /** Master switch for the native auto-compact paths (idle, in-turn pressure,
   *  and context-overflow recovery). */
  readonly nativeAutoCompact: boolean
  readonly nativeAutoCompactRatio: number
  /** Extra headroom (tokens) subtracted from the effective window alongside
   *  the output reserve — see ConfigFile.nativeAutoCompactHeadroomTokens. */
  readonly nativeAutoCompactHeadroomTokens: number
  /** Maximum consecutive context-overflow recoveries per turn — see
   *  ConfigFile.nativeAutoCompactOverflowRetries. */
  readonly nativeAutoCompactOverflowRetries: number
  /** Global default per-request output cap — see ConfigFile.maxOutputTokens.
   *  0 = unset (the resolver falls back to DEFAULT_MAX_TOKENS). A live getter:
   *  a global edit lands on the next request without a respawn. */
  readonly maxOutputTokens: number
  /** Fallback context window for routes with no override and no successful
   *  discovery — see ConfigFile.nativeDefaultContextWindow. */
  readonly nativeDefaultContextWindow: number
  /** Minimum ms since a cwd's last dream consolidation before another may
   *  fire — see ConfigFile.nativeDreamAfterMs. */
  readonly nativeDreamAfterMs: number
  /** Minimum same-cwd native sessions touched since the last dream — see
   *  ConfigFile.nativeDreamSessionCount. */
  readonly nativeDreamSessionCount: number
  /** Resolved workspace-instruction chain configuration — see
   *  ConfigFile.workspaceInstructions. Live getter: a config reloaded mid-
   *  session lands on the next reconcile and triggers a replacement baseline. */
  readonly workspaceInstructions: WorkspaceInstructionConfig
  /** Skill catalog description length cap — see
   *  ConfigFile.skillCatalogDescriptionMaxLength. Live getter. */
  readonly skillCatalogDescriptionMaxLength: number
  readonly modelList: readonly string[]
  readonly hasProfiles: boolean
  /** Small-fast model for the prompt/agent hook evaluators (the CLI's
   *  ANTHROPIC_SMALL_FAST_MODEL override path). EMPTY = unset — the hook
   *  model resolver applies its own default. */
  readonly smallFastModel: string
  /** Opt-in settings-file hooks bridge path (ConfigFile.claudeHooksPath).
   *  EMPTY = unset — the session builds no settings hook source. */
  readonly claudeHooksPath: string
  activeProfile(): ProviderProfile
  fallbackProfile(): ProviderProfile
}

/** The opt-in settings-file hooks bridge (DSH hooks-claude-code contract):
 *  loads an EXPLICIT foreign hooks config once at spawn — command handlers
 *  on native-trigger events only, whole-file refusal on an invalid matcher.
 *  The result is a frozen snapshot; the session never reloads it live. */
export interface NativeSettingsHooksPort {
  load(path: string): { config: SessionHooksConfig; warnings: string[]; error?: string }
}

/** Auxiliary LLM round-trips only (session titles, web-fetch extraction) —
 *  the turn stream is native-owned. Native always passes a `target`
 *  (the session's resolved credentials). */
export interface NativeAuxLlmPort {
  call(req: {
    model: string
    system: string
    userContent?: string | unknown[]
    maxTokens: number
    temperature: number
    signal?: AbortSignal
    messages?: Array<{ role: string; content: string | unknown[] }>
    caller?: string
    target: { model?: string; baseUrl: string; authToken: string }
    /** Observes the response's usage bucket for auxiliary accounting. */
    onUsage?: (usage: UsageAuxReading, model: string) => void
    /** Opt in to the shared transient-failure retry policy (titles enable it;
     *  fail-open/local-fallback aux callers stay single-attempt). */
    retry?: boolean
  }): Promise<string>
}

/** Host-owned auxiliary-call usage accounting. The core records calls that
 *  are NOT the main turn (title, memory recall, web fetch, prompt suggestion,
 *  hooks, dream); the host aggregates per session and serves them from the
 *  /usage route. Optional: fixtures without a host tracker record nothing. */
export interface NativeAuxUsagePort {
  record(input: {
    sessionId: string
    caller: UsageAuxCaller
    usage: TokenUsage
    model: string
    /** Model requests folded into this record (default 1). Multi-round
     *  runners pass their round count. */
    calls?: number
  }): void
}

/** MCP client transport construction + auth-failure classification. OAuth
 *  `authFor` stays separately injected; the caller resolves the per-server
 *  provider and passes it as `opts.authProvider`. */
export interface NativeMcpTransportPort {
  createTransport(target: McpTransportTarget, opts?: { authProvider?: OAuthClientProvider; preferAuthProvider?: boolean }): Transport
  isAuthError(err: unknown): boolean
}

/** Verified attachment byte reads + registry authorization. The host adapter
 *  owns the object store and the upload registry; native never touches either
 *  directly. Errors surface as the neutral AttachmentStoreError. */
export interface NativeAttachmentPort {
  readVerified(input: { path: string; digest: string; size: number; signal?: AbortSignal }): AsyncIterable<Uint8Array>
  resolveAuthorized(occurrence: ResolvedFileAttachment): Promise<ResolvedFileAttachment>
  /** Publish bytes that did not arrive through the upload pipeline (a
   *  working-directory PDF Read) into the same content-addressed store, so
   *  later rounds replay from the store instead of re-opening the file. */
  publish?(input: {
    chunks: AsyncIterable<Uint8Array>
    name?: string
    maxBytes: number
    signal?: AbortSignal
  }): Promise<{ digest: string; objectPath: string; size: number }>
}

/** Caller-declared image facts. The stored byte length is measured by the
 *  host from the bytes, never trusted from this input. */
export interface ImageMeta {
  mediaType: SupportedImageMediaType
  width: number
  height: number
}

/** Verified image bytes over the host's content-addressed store. Native never
 *  touches the store: `publishImage` lands a new occurrence (Read of a file /
 *  AttachmentRead of an uploaded image), `readImage` verifies one occurrence
 *  against its digest and returns the API-ready base64 payload. Errors surface
 *  as the neutral AttachmentStoreError. */
export interface NativeImagePort {
  publishImage(bytes: Uint8Array, meta: ImageMeta, signal?: AbortSignal): Promise<{ digest: string; bytes: number }>
  readImage(attachment: ImageAttachmentRef, signal?: AbortSignal): Promise<{ mediaType: SupportedImageMediaType; base64: string }>
}

/** Skill discovery over the host's user/project skill roots. `contributed`
 *  carries the already-composed third-party skill records for this session;
 *  the host applies its writable-root dedupe against them. Plugin discovery
 *  itself never happens here — it enters through the contribution port. */
export interface NativeSkillPort {
  /** `incomplete` is true when at least one skill root or skill file could not
   *  be checked (I/O or listing failure); confirmed skills are still returned. */
  listSkills(
    cwd?: string,
    contributed?: readonly SkillRecord[],
  ): Promise<{ roots: SkillRootInfo[]; skills: SkillRecord[]; incomplete?: true }>
}

/** Everything third-party sources contribute to one session, already ordered,
 *  deduped and conflict-checked by the host's contribution composition.
 *  `listSelectionTokens` returns the opaque tokens a session may pin its own
 *  subset with (empty when the host has no keyed sources). */
/** Host-provided connector runtime context (managed MCP guidance + CLI paths).
 *  Read at each round-top drain and reconciled into a durable sourced user
 *  message, so prompt-cache prefixes stay untouched. */
export interface NativeRuntimeContextEntry {
  id: string
  text: string
}
export interface NativeRuntimeContextPort {
  list(): Promise<readonly NativeRuntimeContextEntry[]>
}

export interface NativeContributionPort {
  list(query: SourceQuery): Promise<SessionContributionSnapshot>
  listSelectionTokens(): Promise<readonly string[]>
}

/** Transcript format transforms: raw-line normalization, renderable paging,
 *  and subagent-line projection. The SDK message SHAPE consumed here is not
 *  neutralized by this port (frame vocabulary is a separate effort). */
export interface NativeTranscriptPort {
  normalize(line: RawLine, sessionId: string, trim: boolean): unknown
  paginateRenderable(renderable: RawLine[], sessionId: string, opts: { before?: number; beforeUuid?: string; limit: number }): HistoryPage
  normalizeSubagentLine(line: RawLine, sessionId: string): unknown | undefined
  /** Project one durable neutral event to the SDK RawLine the CLI transcript
   *  uses (the host history-read seam `projectNativeEventToSdkLine`). Returns
   *  null for non-message events. This is the injected projection port for the
   *  hook transcript artifact (T22): the core materializer owns the JSONL
   *  projection/write, but the neutral→SDK-line translation stays host-side, so
   *  the core never imports the host adapter. Both types crossing here are
   *  neutral (vocabulary event + shared RawLine). */
  projectEventToSdkLine(event: NativeSessionEvent, sessionId: string): RawLine | null
}

/** Host-side CLAUDE.md chain reader. Worktree origin resolution and per-file
 *  caching are host concerns; the core receives text only. `files` is ordered
 *  user first, then project ancestors root→cwd; a worktree chain loads the
 *  worktree's own files first, then the origin repo chain. */
export interface NativeMemoryFile {
  path: string
  scope: 'user' | 'project' | 'local'
  content: string
  /** Contributing source id (`builtin` or `<pluginId>.<local>`); tagged by the
   *  host memory port so source-level failures can be mapped back to visible
   *  instruction scopes. */
  source?: string
}

/** A candidate file that exists (or may exist) but could not be read this
 *  pass: non-absent stat/read error or over the per-file source cap. It is not
 *  the same as absent — the controller keeps the last visible state for the
 *  candidate's directory group instead of emitting removals. */
export interface NativeUnavailableInstruction {
  path: string
  scope: 'user' | 'project' | 'local'
}

export interface NativeMemoryReadResult {
  files: NativeMemoryFile[]
  isGitRepo: boolean
  unavailable?: NativeUnavailableInstruction[]
}

export interface NativeMemoryDirReadResult {
  files: NativeMemoryFile[]
  unavailable?: NativeUnavailableInstruction[]
}

export interface NativeMemoryPort {
  read(cwd: string): Promise<NativeMemoryReadResult>
  /** Read built-in instruction candidates from explicit extra directories
   *  (touched/active descendant scopes). Optional: a port without it cannot
   *  discover nested instructions. */
  readDirs?(dirs: readonly string[]): Promise<NativeMemoryDirReadResult>
  /** Ordered, content-deduped instruction candidates for the baseline chain
   *  plus any active/touched descendant directories.
   *  Optional: a port that only implements `read` degrades to the legacy flat
   *  chain (adapted by the core instruction controller). */
  readInstructions?(cwd: string, options?: NativeInstructionReadOptions): Promise<NativeInstructionReadResult>
}

export interface NativeInstructionReadOptions {
  /** Absolute directories already carrying visible nested instructions or
   *  reached by a successful first-party file tool; their candidates are
   *  probed and included. */
  activeDirs?: readonly string[]
}

/** One instruction file after directory ordering and candidate dedupe. */
export interface NativeInstructionFile {
  /** Absolute source path (hook dispatch / host diagnostics). */
  path: string
  /** Model-facing path (project-relative or ~-prefixed for user files). */
  displayPath: string
  scope: 'user' | 'project' | 'local'
  /** Directory scope key: 'user-global', '.' for the project base, or a
   *  POSIX relative directory (may contain '..' for ancestors above base). */
  dirKey: string
  /** Candidate identity within the directory: AGENTS.md, CLAUDE.md,
   *  .claude/CLAUDE.md, AGENTS.local.md, CLAUDE.local.md (or a custom name
   *  contributed by a plugin memory source). */
  candidate: string
  content: string
  /** SHA-1 of the exact content. */
  digest: string
  /** SHA-1 of the trimmed content (per-directory duplicate identity). */
  trimmedDigest: string
  /** Absolute directory holding the candidate (user-global: the file dir). */
  dir: string
  /** Contributing source id (`builtin` / `<pluginId>.<local>`); absent for
   *  legacy flat-port files and direct test fixtures. */
  source?: string
}

export interface NativeInstructionReadResult {
  files: NativeInstructionFile[]
  isGitRepo: boolean
  /** Stable discovery identity (cwd + base + candidate set); content changes
   *  do NOT change it — those surface as per-file digest transitions. */
  identity: string
  /** Candidate scope keys (`<dirKey>\0<candidate>`) that could not be read
   *  this pass. The controller rolls the whole directory group back: it keeps
   *  the last visible state for every scope in that group and emits no change
   *  or removal for it. */
  unavailableScopes?: readonly string[]
  /** Source ids whose read failed as a whole (throw/timeout/denied). The
   *  controller blocks the directory groups of visible scopes owned by those
   *  sources. */
  unavailableSources?: readonly string[]
}

/** One enumerable memory topic file. `dir` is the scanned root as given,
 *  `filename` the root-relative path with POSIX separators, `path` the
 *  absolute fs path. `description` / `memoryType` come from the file's YAML
 *  frontmatter (`description`, `metadata.type`); absent or unrecognized
 *  values are null — the read side tolerates format drift, never guesses. */
export interface MemoryCandidate {
  dir: string
  filename: string
  path: string
  /** File size in bytes (audit display; the recall path ignores it). */
  bytes: number
  mtimeMs: number
  description: string | null
  memoryType: 'user' | 'feedback' | 'project' | 'reference' | null
  /** Bounded body excerpt (≤1024 chars, frontmatter stripped) sliced from the
   *  head read the scan already performs — the lexical recall prefilter's body
   *  signal. Recall itself never injects this; it reads the file. */
  excerpt: string
}

/** Host-side auto-memory store access: directory resolution, candidate
 *  enumeration and bounded reads. All fs stays host-side; the core receives
 *  paths and text only. Writes are NOT port operations — the model writes
 *  memory files through the ordinary Write/Edit tools, scoped to the
 *  resolved own root.
 *
 *  Two roots per cwd: the CRW-managed own root (writable) and the claude
 *  CLI's compat root (read-only). `resolve` reports the compat root only
 *  when it exists; an override whose realpath lands inside the claude config
 *  dir is rejected (the host impl throws HttpError 400, which propagates
 *  through applyFlagSettings to the route's onError — the core never imports
 *  HttpError itself).
 *
 *  The dream methods are the consolidation lease surface: `readDreamState`
 *  is the per-cwdKey last-consolidation map, `claimDream` a per-cwdKey
 *  single-flight lease (false when already claimed), `releaseDream` persists
 *  the completion timestamp and frees the lease. */
export interface NativeAutoMemoryPort {
  resolve(cwd: string, override?: string): Promise<{ ownDir: string; external: MemoryExternalStore[] }>
  listCandidates(dirs: readonly string[]): Promise<MemoryCandidate[]>
  readIndex(dir: string): Promise<string | null>
  /** Bounded read for model injection (default 4 KiB / 200 lines) and for the
   *  read-only audit (caller passes its own byte cap and, for the audit, an
   *  unbounded line cap so 64 KiB is the only bound). `bytes` is the file's
   *  REAL size, so a truncated audit read can still report "N B (first
   *  64 KiB shown)". Rejects when the file's realpath escapes its directory
   *  root (symlink/junction aliases) or the file is absent. */
  readMemoryFile(
    path: string,
    limit?: number,
    maxLines?: number,
  ): Promise<{ content: string; truncated: boolean; bytes: number }>
  /** Read-only audit snapshot: MEMORY.md stats for the writable own root plus
   *  one entry per topic file under both roots. Never creates, never writes. */
  readStore(roots: { ownDir: string; external: MemoryExternalStore[] }): Promise<MemoryStoreSnapshot>
  listSessionsTouchedSince(cwd: string, sinceMs: number): Promise<Array<{ id: string; logPath: string }>>
  readDreamState(): Promise<Record<string, { lastDreamAt: number }>>
  claimDream(cwdKey: string): Promise<boolean>
  releaseDream(cwdKey: string, lastDreamAt: number): Promise<void>
}

/** The grouped domain ports injected as one unit through NativeProvider opts
 *  and threaded into NativeSessionOptions. */
/** Git worktree lifecycle for the EnterWorktree / ExitWorktree tools. The
 *  host owns the git process and the repo lock; native only describes what it
 *  wants (a worktree under `.claude/worktrees/<name>` of the repo the session
 *  works in). Errors surface as plain Error with a phrased, user-facing
 *  message — the tools turn them into soft tool results. */
export interface NativeWorktreePort {
  /** Linked worktrees of the repo `cwd` belongs to, primary checkout first;
   *  NULL when `cwd` is not inside a work tree (the tools' "needs a repo"
   *  refusal, not a failure). */
  list(cwd: string): Promise<Array<{ path: string; branch: string | null }> | null>
  /** Create `<toplevel>/.claude/worktrees/<name>` on branch `worktree-<name>`
   *  from the repo's HEAD (no fetch — unpushed commits are present, a
   *  deliberate offline-friendly deviation from the CLI's `fresh` default). */
  create(cwd: string, name: string): Promise<{ path: string; branch: string }>
  /** The branch of an EXISTING linked worktree listed for `cwd`; throws when
   *  the path is not a registered worktree under the repo's managed root. */
  adopt(cwd: string, path: string): Promise<{ path: string; branch: string | null }>
  /** What a `remove` exit would destroy: uncommitted files (porcelain lines,
   *  capped) and commits reachable from the worktree HEAD but not the main
   *  checkout's. */
  inspect(worktreePath: string, mainCwd: string): Promise<{ dirtyFiles: string[]; unmergedCommits: number }>
  /** Remove the worktree (and its branch when given). `force` discards
   *  uncommitted files / unmerged commits — the caller has already confirmed. */
  remove(mainCwd: string, worktreePath: string, branch: string | null, force: boolean): Promise<void>
}

/** Host-owned process sandbox. The core asks for a per-call execution object
 *  (undefined = off) and the tools rewrite their child argv through it. The
 *  port owns config, backend selection, and the per-session temp lifecycle;
 *  the core never imports server/sandbox. */
export interface NativeSandboxPort {
  /** Configured mode for this process (live config binding). */
  mode(): SandboxMode
  /** Resolve the call's execution policy. `undefined` = the sandbox is off.
   *  When the configured mode is workspace-write the returned object always
   *  exists; its confine() rejects if no backend can enforce it. */
  executionFor(input: NativeSandboxPolicyInput): NativeSandboxExecution | undefined
  /** Session-visible status; undefined when the sandbox is off. */
  status(): SandboxStatus | undefined
  /** Drop per-session state (private temp dir/grant) on session teardown. */
  release(sessionId: string): Promise<void>
}

/** Plugin-backed memory loop seam (per-session, host adapter). The native core
 *  owns only the wiring points; all memory policy lives behind this port. */
export interface NativeMemoryLoopPort {
  /** Resolve the host's initial memory-provider roots (settled before the first turn). */
  ready(): Promise<void>
  /** Live validated roots for main-turn tool containment (null when disabled). */
  roots(): { ownDir: string; external: MemoryExternalStore[] } | null
  section(signal: AbortSignal): Promise<string | null>
  recall(input: {
    queryText: string
    readPaths: readonly string[]
    signal: AbortSignal
  }): Promise<{ text: string; entries: Array<{ path: string }> } | null>
  turnSettled(): Promise<void> | void
}

/** Request for a plugin-initiated background nested agent run. */
export interface NativeBackgroundAgentRequest {
  prompt: string
  systemSection?: string
  tools: readonly string[]
  extraRoots?: { read?: readonly string[]; write?: readonly string[] }
  model?: 'session' | 'aux'
  label: string
  subagentType?: string
  silentCompletion?: boolean
  usageCaller?: 'dream' | 'pluginAi'
}

export interface NativeBackgroundAgentHandle {
  runId: string
  settled: Promise<{ isError: boolean; text: string }>
}

export interface NativeHostPorts {
  config: NativeConfigPort
  /** Absent = no process sandbox (unit fixtures): tools spawn raw. A host
   *  that configures workspace-write always supplies this port. */
  sandbox?: NativeSandboxPort
  /** Absent = no settings-file bridge (the session builds no settings source). */
  settingsHooks?: NativeSettingsHooksPort
  auxLlm: NativeAuxLlmPort
  /** Absent = the host keeps no auxiliary usage (unit fixtures). */
  auxUsage?: NativeAuxUsagePort
  mcpTransport: NativeMcpTransportPort
  attachment: NativeAttachmentPort
  /** Absent only on hosts without a content-addressed store; a session that
   *  needs image projection then fails loudly instead of silently dropping. */
  image?: NativeImagePort
  skill: NativeSkillPort
  /** Absent when the host has no contribution sources (handle-only unit
   *  sessions): the session then runs on its own skills/commands only. */
  contribution?: NativeContributionPort
  /** Absent = no connector runtime context (unit fixtures). */
  runtimeContext?: NativeRuntimeContextPort
  transcript: NativeTranscriptPort
  memory: NativeMemoryPort
  autoMemory: NativeAutoMemoryPort
  /** Absent on a host without git access (or a handle-only unit session):
   *  EnterWorktree / ExitWorktree are then not registered at all, exactly as
   *  the media tools stay absent without their ports. */
  worktree?: NativeWorktreePort
}
