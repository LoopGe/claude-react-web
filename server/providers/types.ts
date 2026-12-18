import type { AgentMessage, AgentUserMessage } from '../agent-message.js'
import type { HistoryEntry, HistoryPage, HistoryReadResult } from '../history-reader.js'
import type { SessionMeta } from '../persistence.js'
import type { ResumableSession } from '../session-types.js'
import type { ActiveWorktreeInfo, PluginLoadError, SessionMemorySettings, ThinkingSetting } from '../../shared/session-info.js'
import type { SandboxStatus } from '../../shared/sandbox.js'
import type { MemoryExternalStore, MemoryStoreSnapshot } from '../../shared/memory-store.js'
import type { TaskOutputDelta } from '../../shared/task-output.js'
import type { ProviderProfile } from '../config.js'
import type { StructuredRunRequest, StructuredRunResult } from '../../shared/structured.js'
import type { InProcessHookForward, InProcessSubagentStop, InProcessTaskSnapshot } from './hook-types.js'
import type { SessionToolProfile } from '../../shared/tool-profile.js'
import type { SupplementOutcome } from './steering-format.js'
import type { NativeFileAttachment } from './attachment-types.js'
import type { ImageAttachmentRef } from '../../shared/image-attachment.js'
import type { HookEvent, HookDecision } from '../../shared/hooks.js'
import type { TeamToolPort } from './team-port.js'

export interface ProviderAttachmentOccurrence {
  messageUuid: string
  /** Direct user content is [contentIndex]; a tool_result file is
   * [outerContentIndex, innerContentIndex]. */
  blockPath: readonly number[]
  attachment: NativeFileAttachment
}

export interface ProviderCompactSeed {
  uuid: string
  timestamp: string
  attachments: readonly NativeFileAttachment[]
}

export type { SupplementOutcome } from './steering-format.js'

/** Per-session memory loop seam: the host adapter drives the active memory
 *  provider; the native core only wires the loop at the turn start/end points. */
export interface ProviderMemoryLoopPort {
  ready(): Promise<void>
  roots(): { ownDir: string; external: MemoryExternalStore[] } | null
  section(signal: AbortSignal): Promise<string | null>
  recall(input: {
    queryText: string
    readPaths: readonly string[]
    signal: AbortSignal
  }): Promise<{ text: string; entries: Array<{ path: string }> } | null>
  turnSettled(): Promise<void> | void
}

export interface ProviderBackgroundAgentRequest {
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

export interface ProviderBackgroundAgentHandle {
  runId: string
  settled: Promise<{ isError: boolean; text: string }>
}

export interface CreateSessionOptions {
  id: string
  provider?: string
  cwd?: string
  model?: string
  /** Start-as custom agent name (SDK Options.agent). The provider maps it
   *  explicitly into sdkOptions so it always reaches the SDK even if the
   *  sdkOptions spreading path changes. */
  agent?: string
  permissionMode?: string
  title?: string
  betas?: string[]
  effortLevel?: string
  /** Per-session extended-thinking config (SDK Options.thinking at spawn;
   *  Query.setMaxThinkingTokens for runtime changes). */
  thinking?: ThinkingSetting
  /** Per-session API-side task budget in tokens (SDK Options.taskBudget,
   *  @alpha — the model is made aware of its remaining budget so it can pace
   *  tool use and wrap up before the limit). Pure spawn-time key: not in
   *  Settings (applyFlagSettings cannot carry it) and Query has no control
   *  method, so it reaches a session only here at spawn. */
  taskBudget?: { total: number }
  fastMode?: boolean
  /** Per-session auto-memory intent (SDK Settings keys applied post-spawn
   *  via applyFlagSettings — the SDK has no spawn-time Options.memory). */
  memory?: SessionMemorySettings
  /** Plugin-backed memory loop (per-session host adapter). Absent = the
   *  legacy native memory path (unit fixtures / no active provider). */
  memoryLoop?: ProviderMemoryLoopPort

  /** Effective per-session CLI debug intent (session override ?? global
   *  default). The provider reads this at spawn to decide whether to pass
   *  debug flags to the CLI. Task 4 wires the actual behavior. */
  cliDebug?: boolean
  env?: Record<string, string>
  mcpServers?: Record<string, unknown>
  enabledMcpServers?: string[]
  /** Compound keys (`<plugin>@<marketplace>`) of the plugin subset to load
   *  for this session. `undefined` = all enabled (default); `[]` = none. */
  enabledPlugins?: string[]
  includePartialMessages?: boolean
  includeHookEvents?: boolean
  /** Forward in-process read+react hook callbacks' structured input into the
   *  session's hook run-log channel (see providers/native/hooks/). */
  inProcessHookForward?: InProcessHookForward
  /** Receive the authoritative in-flight background-task list the runtime attaches
   *  to the Stop hook input, so the host can reconcile its folded task map
   *  (see providers/native/hooks/stop.ts / session-pump.ts reconcileTasksFromStopHook). */
  inProcessTaskSnapshot?: InProcessTaskSnapshot
  /** Receive the CLI's `SubagentStop` edge (agent_id + transcript path) so the
   *  host can settle that subagent's watcher immediately instead of waiting for
   *  a transcript poll (see BackgroundWatcherRegistry.settleByAgentId). */
  inProcessSubagentStop?: InProcessSubagentStop
  /** Forward subagent text/thinking blocks as assistant/user frames with
   *  parent_tool_use_id set (SDK Options.forwardSubagentText). Resolved by
   *  the session-manager from config and passed explicitly on every spawn /
   *  respawn — the provider just forwards it. */
  forwardSubagentText?: boolean
  resume?: string
  forkSession?: boolean
  /** When forking (forkSession + resume), truncate the fork's loaded history
   *  to (and including) this assistant message uuid. Without it the CLI
   *  doesn't know where to cut and the fork subprocess hangs. SDK option. */
  resumeSessionAt?: string
  /** The host consumes this session's terminal `result` frames through the
   *  session pump and resolves the per-turn ack (handle.noteHostTurnSettled)
   *  after processing them. In-process cores use the ack to hold an
   *  injection-only turn until the host has materialized any queued user
   *  prompts — user input always wins the idle window (T23). Providers whose
   *  runtime is a separate process ignore it. */
  hostSettlesTurn?: boolean
  onUserMessageConsumed?: (message: AgentUserMessage) => void
  /** Native raw-user persistence outcome. The host converts an attachment
   * deletion lease to a log reference on append, or releases it for an
   * abandoned prompt. Retryable pre-append failures emit no outcome. */
  onUserMessagePersistence?: (message: AgentUserMessage, outcome: 'appended' | 'failed') => void
  /** Mid-run steering：一条注入消息在钩子边界投递完成（或 aborted）时回调
   *  （spec §4 接口契约）。ok=false 仅出现在 handle 销毁路径（aborted）；
   *  turn 结束的余量由 drainSupplements + 宿主 requeue 处理，不经此回调。 */
  onSupplementDelivered?: (uuid: string, outcome: SupplementOutcome) => void
  canUseTool?: (...args: unknown[]) => Promise<unknown>
  /** Host-bound in-place compaction request (native `/compact` control
   *  action). The native session intercepts a leading `/compact` before
   *  command/skill expansion and calls this instead of running a model turn,
   *  carrying the command's trailing focus instructions (undefined for a bare
   *  `/compact`); the manager records the request and runs its in-place
   *  compaction flow (summarize + compactInPlace + appended client-facing
   *  divider/summary, history retained) once the control turn settles idle —
   *  the SAME session id, never the /handoff
   *  fresh-session continuation. The manager binds it on every spawn path;
   *  the claude provider ignores it (the CLI handles /compact internally). */
  requestCompact?: (instructions?: string) => Promise<void>
  /** Host-bound mid-turn compaction request (native): called from the turn
   *  loop's round boundary when the next request's estimated context crosses
   *  the auto-compact threshold (`pressure`) or after a provider-confirmed
   *  context-overflow error (`context-overflow`). The host summarizes, calls
   *  handle.compactInPlace, appends the client-facing frames, and resolves
   *  true only when the history was actually replaced. Absent in sessions
   *  without a host manager. */
  compactDuringTurn?: (req: {
    trigger: 'pressure' | 'context-overflow'
    signal: AbortSignal
    pressure?: {
      totalTokens: number
      maxTokens: number
      threshold: number
      model: string
    }
  }) => Promise<boolean>
  /** Native plugin-contribution load errors (e.g. an MCPB bundle refusal),
   *  emitted after each plugin discovery commit. The manager folds them into
   *  the session's pluginErrors surface (parity with the claude pump's
   *  init-frame plugin_errors). The claude provider ignores it. */
  onPluginErrors?: (errors: PluginLoadError[]) => void
  /** Provider-owned active worktree (EnterWorktree until ExitWorktree, plus
   *  the resume restore). Fired on real transitions; null = back in the
   *  launch checkout. The manager persists it as last-known and broadcasts a
   *  session-update so the client chip never re-derives it from a trimmed
   *  transcript. */
  onActiveWorktree?: (worktree: ActiveWorktreeInfo | null) => void
  /** MCP elicitation (OAuth auth / server-initiated form) callback.
   *  SDK-agnostic loose signature mirroring canUseTool — the claude provider
   *  casts it to the SDK's OnElicitation when forwarding to query(). */
  onElicitation?: (...args: unknown[]) => Promise<unknown>
  /** User-dialog (blocking CLI prompt, e.g. refusal fallback) callback.
   *  Loose signature mirroring onElicitation — the claude provider casts it
   *  to the SDK's OnUserDialog when forwarding to query(). */
  onUserDialog?: (...args: unknown[]) => Promise<unknown>
  /** Dialog kinds to declare via Options.supportedDialogKinds. Must travel
   *  atomically with onUserDialog: the SDK's spawn-time check rejects
   *  non-empty kinds with no callback. Ignored when onUserDialog is absent. */
  supportedDialogKinds?: string[]
  /** Enable predicted next-user-prompt suggestions (SDK Options.promptSuggestions).
   *  When true, the SDK emits a prompt_suggestion message after each turn. */
  promptSuggestions?: boolean
  providerExtras?: Record<string, unknown>
  /** Extra text appended to the provider's own system prompt (the @-reference
   *  guidance on every session, composed with the Side Chat developer
   *  instructions on a side conversation). Introduced for the native provider,
   *  whose prompt is built in-process; the claude provider gets the same text
   *  via `providerExtras.sdkOptions.systemPrompt.append` and ignores this key. */
  systemPromptAppend?: string
  /** The resolved provider profile for this session. Threaded from the
   *  session-manager so the provider can use profile-scoped credentials
   *  and model lists without re-resolving. */
  profile?: ProviderProfile
  /** Agent Team host port (native only): the neutral boundary behind the
   *  team_* tools and the dynamic Team policy. Providers without Team tools
   *  ignore it. */
  teamPort?: TeamToolPort
}

/** Receipt of a successful interrupt, for providers that can report which
 *  CLI-side queued messages the interrupt withdrew. Providers whose
 *  underlying control call carries no such information simply resolve
 *  without a value (the host independently accounts for the messages it
 *  drained from its own input queue). */
export interface ProviderInterruptReceipt {
  /** Server-minted uuids of user turns the CLI dropped from its own input
   *  queue because the interrupt carried `cancelQueued`. May include
   *  internally-enqueued uuids the host never sent (cron triggers,
   *  auto-resume continuations) — the host ignores unknown uuids rather
   *  than treating them as an error. */
  cancelledQueued?: string[]
}

export interface ProviderResetBaseSettings {
  model: string
  permissionMode: string | undefined
  effortLevel: string | undefined
  skills: string[] | 'all' | undefined
  toolProfile: SessionToolProfile | undefined
}

export interface ProviderSessionHandle {
  readonly provider?: string
  /** False when the provider never replays a top-level user prompt through its
   *  message stream (the native provider persists the app-minted uuid itself).
   *  The manager pairs a sent prompt's uuid at consumption instead of waiting
   *  for an SDK echo, so `promptUuids` stays bounded and `cancelQueued` still
   *  withdraws only turns the provider has not consumed. Undefined = legacy
   *  echo behavior (claude). */
  readonly echoesUserPrompts?: boolean
  readonly messages: AsyncIterable<AgentMessage>
  enqueueUserMessage(message: AgentUserMessage): void
  /** Queue host-supplied model context that leads the next turn WITHOUT
   *  starting one (the task restart reminder a host emits for a provider whose
   *  own process cannot report the restart). Providers whose runtime already
   *  delivers that notice themselves leave it undefined. */
  queueStartupContext?(text: string): void
  /** Enqueue a provider control command without treating it as a visible
   *  user turn in this app's history. Providers that use the same SDK input
   *  queue as normal user messages can implement this as a raw queue push;
   *  SessionManager owns the UI/history bookkeeping. */
  sendControlMessage(message: AgentUserMessage): void
  /** Live tail of a running background shell / monitor (native only). The
   *  iterable yields one `reset` snapshot, then coalesced increments, then a
   *  `closed` item; `null` = unknown run or no byte lane. Providers without a
   *  byte-level process tail leave this undefined. */
  subscribeTaskOutput?(taskId: string): { iterable: AsyncIterable<TaskOutputDelta>; unsubscribe: () => void } | null
  /** Drop queued user turns that have not yet been consumed by the provider. */
  clearQueuedInput(): number
  /** Enqueue a mid-run steering supplement (injected into the CURRENT turn at
   *  the next tool-hook boundary instead of queueing as a next-turn prompt).
   *  Returns false when admission is closed (turn ending/not started) or the
   *  provider lacks steering — the caller falls back to the normal queue
   *  path (spec §4). */
  enqueueSupplement?(entry: { uuid: string; text: string }): boolean
  /** Remove and return undelivered supplement entries (turn-end fallback /
   *  interrupt withdrawal); mirrors drainQueuedInput. */
  drainSupplements?(): Array<{ uuid: string }>
  /** Close steering admission at the turn's end (host `result`). A Stop hook
   *  normally closes it, but a turn that ends WITHOUT one (api_error,
   *  interrupt, max-turns) would leave it open forever — a later message is
   *  then mis-admitted as a mid-turn steer with no live turn to inject into
   *  (stranded supplement, pendingTurns pinned at 1). Optional like the other
   *  steering members — a provider without steering omits it. */
  noteTurnSettled?(): void
  /** In-process cores only: the host processed this turn's terminal `result`
   *  frame. `drain` is the queued-prompt materialization the terminal started
   *  (absent = nothing queued). The core holds an injection-only turn until it
   *  settles, so a prompt that was queued mid-turn reaches the input first. */
  noteHostTurnSettled?(drain?: Promise<unknown>): void
  /** RUNTIME steering state for THIS spawn (distinct from the provider-level
   *  `supportsSteering` capability): true when the spawn's version gate
   *  passed and a supplement session exists; false on an old CLI where
   *  enqueueSupplement would always return false. Undefined = undeclared →
   *  the provider capability decides (spec §5.5: UI 不显示注入态 on old CLIs). */
  readonly steeringActive?: boolean
  /** Remove and return queued user turns that have not yet been consumed by
   *  the provider — used by crash recovery to carry a pending user turn
   *  across a re-resume (otherwise the turn is silently lost: the UI already
   *  painted the bubble, but the SDK never wrote it to disk before crashing,
   *  so --resume loads a transcript without it). Optional: providers whose
   *  input queue can't be drained can omit it, and crash recovery falls back
   *  to losing the pending turn. */
  drainQueuedInput?(): AgentUserMessage[]
  /** Remove ONE queued user turn by uuid and return its host message; null
   *  when it is not queued (already consumed, unknown, or parked behind a
   *  durable-append retry). Fires the same terminal persistence 'failed'
   *  outcome as a withdrawal drain, so the host pair/lease is released for
   *  exactly this message. Optional like drainQueuedInput. */
  withdrawQueuedInput?(uuid: string): AgentUserMessage | null
  readonly queueDepth: number
  /** True when the provider has parked a not-yet-persisted head prompt after a
   * pre-append failure and paused its turn loop: no turn is in flight and NO
   * turn terminal will arrive until a direct `enqueueUserMessage` retries the
   * durable append. `queueDepth` still counts the parked prompt, but the manager
   * must dispatch a new send SYNCHRONOUSLY (not queued-not-published) so the
   * enqueue releases the pause — queueing would wait forever for a terminal the
   * paused loop never emits. Optional: providers without such a pause omit it
   * (undefined = never paused). */
  readonly awaitingDurableRetry?: boolean
  readonly closed: boolean
  readonly abortSignal: AbortSignal
  /** Resolves when the handle's underlying execution has fully closed (for
   *  a process provider, the real subprocess exit — not merely the pump
   *  breaking on the abort signal). Resolves immediately when no real
   *  process ever spawned (the native core). Never rejects. */
  readonly processExited: Promise<unknown>
  abort(): void
  destroy(reason?: string): Promise<void> | void
  /** Interrupt the in-flight turn. With `cancelQueued`, ALSO ask the CLI to
   *  drop every queued (and pending-dispatch) main-thread message instead of
   *  letting it start the next turn — SDK 0.3.219
   *  `interrupt_cancel_queued_v1` ("stop means stop everything" for a remote
   *  UI's Stop button). CLIs older than the field ignore it and behave as a
   *  plain interrupt, so no capability gate is required: the host drains its
   *  own input queue either way. Resolves with a receipt when the provider
   *  can report CLI-side cancellations. */
  interrupt?(opts?: { cancelQueued?: boolean }): Promise<ProviderInterruptReceipt | void>
  /** Background in-flight foreground tasks (Bash commands and subagents) —
   *  the CLI's Ctrl+B semantics. With `toolUseId`, only that task; without,
   *  every foreground task. The model immediately receives a "running in
   *  background" tool_result and the turn continues. Resolves false when
   *  there was nothing to background. */
  backgroundTasks?(toolUseId?: string): Promise<boolean>
  /** Stop a running task by id. The SDK emits a task_notification with
   *  status 'stopped' afterwards. */
  stopTask?(taskId: string): Promise<void>
  /** Runtime extended-thinking change (SDK Query.setMaxThinkingTokens —
   *  deprecated in favour of spawn-time Options.thinking, but still the
   *  ONLY runtime path; the SDK has no Settings key for this). Token
   *  mapping is the caller's job: null = adaptive (model-decides),
   *  0 = disabled, N = enabled with an N-token budget. `display` follows
   *  the SDK's thinkingDisplay param: 'summarized' | 'omitted' | 'highlights'
   *  replaces the session display mode, null clears it back to the API
   *  default, and undefined keeps the session-start mode. ('highlights' is
   *  SDK 0.3.295+; the CLI errors when the API rejects it — non-first-party
   *  providers, experimental betas off, Claude 3.) */
  setMaxThinkingTokens?(tokens: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null): Promise<void>
  setModel?(model?: string): Promise<void>
  setPermissionMode?(mode: string): Promise<void>
  /** Re-point the live session's working directory between turns (native).
   *  Absent = the provider keeps its spawn-time cwd, so the host must sleep
   *  the session before relocating it. */
  setWorkingDirectory?(cwd: string): Promise<void>
  /** Replace the live session's additional working directories between turns
   *  (native). Absent = spawn-time only; the host must sleep the session. */
  setAdditionalDirectories?(dirs: readonly string[]): Promise<void>
  /** Soft planning switch (native). Never changes the permission mode. */
  setPlanMode?(active: boolean): Promise<void>
  applyFlagSettings?(settings: Record<string, unknown>): Promise<void>
  /** Values the NEXT main-thread turn will actually use after any provider-
   *  internal preset overrides. Synchronous because the handle already owns
   *  this state; the manager mirrors it into SessionInfo and its broker. */
  getEffectiveSettings?(): {
    model: string
    permissionMode?: string
    effortLevel?: string
    agent: string | null
  }
  getSandboxStatus?(): SandboxStatus | undefined
  /** Pre-persona values for rebuilding the same base configuration when the
   *  manager resets the conversation. Every field is present, including an
   *  explicit undefined: the manager must not substitute effective values.
   *  Providers without a base/effective split omit this method. */
  getResetBaseSettings?(): ProviderResetBaseSettings
  supportedModels?(): Promise<unknown>
  supportedCommands?(): Promise<unknown>
  supportedAgents?(): Promise<unknown>
  mcpServerStatus?(): Promise<unknown>
  /** Read one MCP Apps (SEP-1865) UI resource — a `ui://` URI a tool's
   *  `_meta.ui.resourceUri` declares — from a connected MCP server the CLI
   *  dialed, via SDK Query.readMcpResource. Read-only, no model turn. The
   *  response is UNTRUSTED third-party content (HTML): the route layer
   *  validates the uri scheme / mimeType and the client must render it in a
   *  sandboxed iframe (no allow-same-origin). Requires `supportsMcp`. */
  readMcpResource?(serverName: string, uri: string): Promise<unknown>
  reconnectMcpServer?(name: string): Promise<void>
  toggleMcpServer?(name: string, enabled: boolean): Promise<void>
  setMcpServers?(servers: Record<string, unknown>): Promise<unknown>
  /** Pin (or clear, mode:null) a per-MCP-server permission-mode override
   *  (SDK Query.setMcpPermissionModeOverride — tighten-only: 'default' |
   *  'auto' | null). Resolves `{ warning? }`; the warning is set when the
   *  server name matches no currently-known server. */
  setMcpPermissionModeOverride?(serverName: string, mode: 'default' | 'auto' | null): Promise<{ warning?: string }>
  reloadPlugins?(): Promise<unknown>
  reloadSkills(): Promise<unknown>
  /** Context-window usage. `detail: 'summary'` (SDK ≥0.3.257) answers from the
   *  last response's usage + local estimates without the per-category
   *  token-count API calls — used by the fire-and-forget auto-compact probe.
   *  The REST breakdown endpoint calls it with no args (`'full'`). */
  getContextUsage?(opts?: { detail?: 'summary' | 'full' }): Promise<unknown>
  /** Wire-order raw context index for the Context tab's Raw inspector. */
  getContextUsageRaw?(opts?: { includePrompt?: boolean }): Promise<unknown>
  /** Resolve one raw context reference to its bounded text/previews. */
  getContextUsagePart?(ref: unknown): Promise<unknown>
  /** The provider's realpath-validated auto-memory roots (native auto-memory;
   *  null until the spawn/settings seed settles). The permission broker's
   *  memory-root exemption engages ONLY when this is non-null, so a directory
   *  override the core's write-isolation guard rejected (symlink/junction aliases
   *  included) never grants a silent write allowance. Providers without a
   *  host-managed memory store omit it (the exemption stays inert). */
  getAutoMemoryRoots?(): { ownDir: string; external: MemoryExternalStore[] } | null
  /** Read-only audit snapshot of the host-managed auto-memory store (native).
   *  Null when the roots never settled (a failed seed / no live session). The
   *  settings panel renders it as a file list; there is no write counterpart. */
  getMemoryStore?(): Promise<MemoryStoreSnapshot | null>
  /** Bounded read of ONE topic file by bare filename under `source`'s root.
   *  Null when the file is absent; a name with separators, an absolute path or
   *  a non-`.md` suffix is a 400, and a realpath outside the root is also
   *  refused before any bytes are returned. `bytes` is the real file size. */
  readMemoryFileAudit?(source: 'own' | string, filename: string): Promise<{ content: string; truncated: boolean; bytes: number } | null>
  /** Launch a plugin-initiated background nested agent in this session. */
  launchBackgroundAgent?(req: ProviderBackgroundAgentRequest): Promise<ProviderBackgroundAgentHandle>
  /** Durable raw-user → skill-instruction pairs for compaction-only history
   *  projection. The manager anchors each canonical body to the original user
   *  UUID without exposing the instruction in UI history or search. */
  getSkillCompactionEntries?(): readonly { afterUserUuid: string; body: string }[]
  /** Authoritative compaction input: the provider's UNCAPPED model history
   *  projected to SDK shape (native). Floored at the last compact, sidechain
   *  internals excluded (subagent RESULTS remain in the main history), the floor
   *  summary marked `isCompactSummary` and the context snapshot dropped (not a
   *  human turn). The manager's in-place compact prefers this over the capped
   *  ring slice, so the summarizer never loses early post-compact content or the
   *  prior summary to ring eviction. Providers without an authoritative model
   *  history omit it (the manager falls back to the ring slice). */
  getCompactionInput?(): AgentMessage[]
  /** Live in-memory model-history input for a mid-turn compaction (native).
   *  Same projection as getCompactionInput but read from the live history, so
   *  live-only context messages the log replay omits are included. */
  getLiveCompactionInput?(): AgentMessage[]
  /** Revision of the live model history for the host's compaction stability
   *  check: compare before/after summarization; a change abandons the compact. */
  getCompactionInputRevision?(): number
  /** Full-log attachment occurrences for compact hydration. Public top-level
   * FileBlocks join by message UUID + blockPath; nested tool-result occurrences
   * use the provider's resolved metadata directly. */
  getAttachmentOccurrences?(): readonly ProviderAttachmentOccurrence[]
  /** Authorization catalog copied once into a manual replacement session. */
  getAttachmentCatalog?(): readonly NativeFileAttachment[]
  /** Durably append catalog (when non-empty) then summary and await their shared
   * flush. The manager publishes the replacement only after this resolves. */
  seedCompactSummary?(summary: string, opts: ProviderCompactSeed): Promise<void>
  /** Compact the conversation in place (P1.1 auto-compact): append the
   *  provider's compact boundary, then restart the model history from the
   *  provider's captured context snapshot plus `summary`. Only legal while the
   *  session is idle — the manager treats a throw as "not now" and skips the
   *  attempt. Emits NO frames: the manager owns the client-facing divider and
   *  summary append (the transcript is retained, not reset). `summaryUuid` is
   *  the identity the manager's live summary frame carries, persisted on the
   *  compact event so disk replay synthesizes the SAME card (no duplicate on
   *  restart). `trigger` ('auto' | 'manual') rides the provider's PostCompact
   *  hook input — both the pressure-gated auto path and the user-invoked
   *  /compact control action splice in place. Providers without an in-place
   *  compaction path omit it, which disables the manager's auto-compact
   *  trigger. */
  compactInPlace?(summary: string, opts: { uuid: string; timestamp: string; summaryUuid?: string; trigger?: 'auto' | 'manual'; recentText?: string }): Promise<void>
  /** Dispatch a host-driven lifecycle hook event (PreCompact / PostCompact)
   *  through the provider's OWN hook engine and return the merged decision.
   *  Only providers that own host-side hooks implement it (native); the claude
   *  provider OMITS it — the CLI fires its own compact hooks internally. The
   *  manager guards on its presence before the pre-summarization PreCompact
   *  dispatch (RS §13.3). The adapter constructs the dispatch context: the
   *  session abort signal and hasContext:false (both compact events are
   *  non-REPL, RS §12.2). */
  dispatchHook?(event: HookEvent, input: Record<string, unknown>): Promise<HookDecision>
  getUsage?(): Promise<unknown>
  getSessionStats?(): Promise<unknown>
  /** Auto-generate a session title through the provider's title control.
   *  `description` is a short text the provider's naming model uses to
   *  synthesize a title; `images` are durable image refs (the first message's
   *  on auto-title, the recent turn's on a manual regenerate), which the
   *  native provider resolves so the naming model can see what the user
   *  attached. The provider persists a validated title in its own session
   *  state, so an auto-titled session recovers with its title. `force` allows
   *  replacing an already-persisted title (the user's explicit regenerate
   *  button); without it the provider keeps the first title. */
  generateTitle?(description: string, images?: readonly ImageAttachmentRef[], opts?: { force?: boolean }): Promise<unknown>
  /** Read a file's content (SDK Query.readFile) — gated by the session's
   *  Read-permission rules inside the SDK. `path` is relative to cwd or
   *  absolute; resolves to `{ contents }` or null (denied / missing). */
  readFile?(path: string, options?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }): Promise<unknown>
  /** Seed the CLI's readFileState cache with a path+mtime entry (SDK
   *  Query.seedReadState). Used after this app surfaces a file read (via the
   *  read-file route) so a later Edit won't fail "file not read yet" once the
   *  model's own Read has been trimmed from context (compact/snip). The SDK
   *  skips the seed if the file changed on disk since the given mtime.
   *  Optional: providers that lack it simply skip seeding. */
  seedReadState?(path: string, mtime: number): Promise<void>
  /** List subagent ids recorded on disk for this session (SDK standalone
   *  listSubagents — scans `subagents/agent-<id>.jsonl` under the session's
   *  project transcript dir). Empty when the session has no subagents. */
  listSubagents?(): Promise<string[]>
}

export interface ProviderCapabilities {
  supportsFineGrainedPermissions: boolean
  supportsMcp: boolean
  supportsModelSwitch: boolean
  supportsInterrupt: boolean
  supportsResume: boolean
  supportsFork: boolean
  supportsPlugins: boolean
  /** Selective plugin-SKILL discovery from `enabledPlugins` (the create-dialog
   *  plugin picker). Distinct from supportsPlugins (plugins as agent
   *  extensions): native has no plugin agent-extension runtime but consumes
   *  enabledPlugins to narrow its plugin-skill catalog, so both providers
   *  support this. */
  supportsPluginSkills: boolean
  supportsFastMode: boolean
  supportsEffortLevel: boolean
  supportsThinkingControl: boolean
  supportsCommands: boolean
  supportsAgents: boolean
  supportsContextUsage: boolean
  supportsUsage: boolean
  supportsSessionStats: boolean
  supportsSessionTitle: boolean
  supportsTaskControl: boolean
  supportsStructuredOutput: boolean
  supportsReadFile: boolean
  supportsSubagentTranscripts: boolean
  /** Native session-log adoption from a foreign CLI transcript. Only the
   *  native provider owns this format; the host gates adoption on this
   *  capability instead of comparing provider names. */
  supportsTranscriptAdoption?: boolean
  /** Live stdout/stderr tail of a running background shell / monitor. False
   *  (claude) — the CLI's own task output is a post-hoc, decimated read, so
   *  the panel shows the terminal result only. */
  supportsTaskOutputStream: boolean
  /** Mid-run steering (inject mid-turn text at tool-hook boundaries). The
   *  claude provider implements it; runtime degradation on old CLIs (< 2.1.110)
   *  is handled inside the handle (supplement session absent → enqueue always
   *  false), so this flag is about the provider's mechanism, not the CLI
   *  version of a particular spawn (spec §5.5). */
  supportsSteering: boolean
  /** Hook engine. Native runs the session-scoped hook config its own engine
   *  executes (flag source = the Settings Hooks tab); file-based / plugin /
   *  agent-frontmatter sources and the layer-2 events without a native trigger
   *  are called out in the panel, not gated out of it. */
  supportsHooks: boolean
  /** Auto-memory settings (the flag-settings memory layer). Both providers
   *  accept the memory keys in applyFlagSettings; native validates the directory
   *  override through its auto-memory port's realpath resolve. */
  supportsMemory: boolean
  /** Background tasks survive a server restart. False for native: its workers
   *  die with the process, so the host owns both halves on hydrate — non-terminal
   *  records become 'stopped', and an equivalent reminder is queued as startup
   *  context (task-restart-notice.ts), which tells the model the work did NOT
   *  resume. */
  tasksSurviveRestart: boolean
  /** The provider's history log interleaves main-thread and subagent frames
   *  in one stream (native), so a resume seed page must budget both rings;
   *  false (claude) pages the main ring only. */
  interleavedSubagentHistory: boolean
  /** The host drives proactive auto-compaction before an idle dispatch
   *  (native). When false (claude), the CLI auto-compacts internally and the
   *  host does not pre-compact sends. */
  hostDrivenAutoCompact: boolean
  /** Attachments are content-addressed references that persist across turns
   *  (native log): leases register per prompt uuid and release on
   *  error/withdrawal. When false (claude), attachments are inline base64 and
   *  leases release immediately after dispatch. */
  persistentAttachmentRefs: boolean
  /** Learned memory lives in the host-managed stateDir store (native): the
   *  manager resolves its containment roots (`Session.memoryRoots`) so the
   *  permission broker can exempt memory writes/reads and the dream's
   *  session-log reads. When false (claude), the CLI manages its own memory in
   *  its config dir and the host resolves no roots (the exemption stays inert). */
  hostAutoMemoryStore: boolean
}

export interface ListResumableOptions {
  dir?: string
}

export interface ProviderSessionRef {
  id: string
  cwd: string
}

/** A provider-owned durable transcript source for the host's tasklist
 *  derive (server/tasklist-state.ts reads the neutral v3 event log under
 *  `stateDir`). Returned by providers whose sessions persist such a log. */
export interface TasklistSource {
  /** App state dir holding the provider's per-session logs. */
  stateDir: string
}

export interface AgentProvider {
  readonly name: string
  readonly capabilities: ProviderCapabilities
  createSession(opts: CreateSessionOptions): ProviderSessionHandle
  /** One-shot headless structured-output run (SDK Options.outputFormat /
   *  JSON-schema): spawn a fresh non-persisted query with a single user
   *  message, run to a terminal `result` frame, and return the parsed output
   *  or a narrowed error. Providers that lack the target binary / contract
   *  simply omit it — the manager answers 501. The optional signal aborts the
   *  subprocess (client cancel / server timeout). */
  runStructured?(req: StructuredRunRequest, signal?: AbortSignal): Promise<StructuredRunResult>
  getSessionInfo?(id: string, opts?: { dir?: string }): Promise<ResumableSession | undefined>
  listResumable?(opts?: ListResumableOptions): Promise<ResumableSession[]>
  readHistoryPage?(id: string, opts: { before?: number; beforeUuid?: string; limit: number; afterUuid?: string }): Promise<HistoryPage>
  readHistoryEntries?(id: string, opts: { afterUuid?: string }): Promise<HistoryEntry[]>
  /** Ordered-reconcile history snapshot (spec §7.1): sourceOrdinal-bearing
   *  entries plus an explicit read status (missing/boundary-not-found/tornTail).
   *  Unlike readHistoryEntries (tolerant search recall), mid-file corruption
   *  throws and IO errors are not swallowed into an empty history. */
  readHistoryForReconcile?(id: string, opts: { afterUuid?: string }): Promise<HistoryReadResult>
  /** Durably close any turn a dead owning process left open, BEFORE the host
   *  reads the resume history seed / reconciles the transcript, so the
   *  history read seam can project the interrupted turn's terminal result.
   *  Idempotent; called only for dormant sessions. Providers without a
   *  durable turn log omit it. */
  prepareResume?(id: string): Promise<void>
  /** Provider-owned standalone subagent catalog/transcript reads. Unlike the
   *  compatibility handle method, these need no live Query and resolve the
   *  on-disk location from the session reference. */
  subagentTranscripts?: {
    listSubagents(ref: ProviderSessionRef): Promise<string[]>
    readTranscript(ref: ProviderSessionRef, agentId: string): Promise<unknown[]>
  }
  hasTranscript?(meta: SessionMeta): Promise<boolean>
  /** Read-only cross-host ownership probe: true when another live host or
   *  process currently holds this session's writer lease. Hosts sharing a
   *  state dir refuse operations (team delivery, auto-resume) that would
   *  steal or duplicate a session owned elsewhere. Omit when the provider has
   *  no cross-process session ownership gate. */
  isSessionHeldElsewhere?(id: string): boolean
  /** Delete this provider's on-disk transcript for `id`. Returns whether a
   *  transcript was removed. Providers that manage their own storage
   *  implement this so SessionManager can stay provider-agnostic; when
   *  absent the manager falls back to the claude JSONL helpers. */
  deleteTranscript?(id: string): Promise<boolean>
  /** Rename a session by appending a custom-title entry to its provider-side
   *  (on-disk) transcript (SDK renameSession), so the title survives a resume
   *  performed outside this app — the CLI transcript title takes precedence
   *  on such a resume. `dir` scopes the project-dir scan; omit to search all
   *  projects. Optional: providers that can't retitle transcripts omit it and
   *  the host keeps its own metadata title as the source of truth. */
  renameSession?(sessionId: string, title: string, opts?: { dir?: string }): Promise<unknown>
  /** The durable transcript source for the host tasklist derive, or
   *  undefined when this provider has none for `id`. Needs no live session —
   *  dormant sessions derive from disk. Optional: a provider without such a
   *  log omits it and the host derives an empty snapshot. */
  tasklistSource?(id: string): TasklistSource | undefined
}
