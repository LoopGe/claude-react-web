// Public type surface for @claude-react-web/plugin-api (manifest v2).
//
// Curated and self-contained: the published package must not import internal
// host paths. Keep these shapes in sync with `shared/app-plugins/*` and
// `server/app-plugins/runtime-v2/types.ts`.

import type { RpcContract, RpcHandlers, RpcRegistration } from './rpc.js'

export const PLUGIN_API_VERSION = '2.14.0'
export const MANIFEST_VERSION = 2
export const MANIFEST_FILE = 'crw-plugin.json'

export type AppPluginPermission =
  | 'storage'
  | 'network.fetch'
  | 'ai.request'
  | 'sessions.read'
  | 'sessions.send'
  | 'sessions.interrupt'
  | 'sessions.compact'
  | 'sessions.transcript.read'
  | 'sessions.transcript.import'
  | 'memory.files.read'
  | 'memory.provider'
  | 'messages.selectedText'
  | 'git.read'
  | 'git.write'
  | 'git.sync'
  | 'workspace.read'
  | 'workspace.write'
  | 'secrets.read'
  | 'secrets.write'
  | 'ui.notifications'
  | 'ui.popovers'
  | 'ui.dialogs'
  | 'ui.clipboard'
  | 'ui.openExternal'
  | 'process.execute'
  | 'mcp.register'
  | 'skills.upstream'

export interface PermissionParams {
  /** network.fetch: bare hosts or leading `*.` wildcards. */
  hosts?: string[]
  /** git.write / git.sync: exact operations; omitted means the whole tier. */
  operations?: string[]
  /** mcp.register: managed MCP server names; omitted means any accepted name. */
  servers?: string[]
  /** process.execute: vendor CLI program names; omitted means any program. */
  programs?: string[]
  /** skills.upstream: `owner/repo` upstream skill repositories; omitted means any. */
  repositories?: string[]
  purpose?: string
}

export type PermissionSpec =
  | AppPluginPermission
  | { permission: AppPluginPermission; params?: PermissionParams }

/** A user-visible string that may be localized: a plain string or a map keyed
 *  by language tag (`{ en: 'Connect', zh: '连接' }`). */
export type PluginLocalizedText = string | { [locale: string]: string | undefined }

export type PluginHostIconId = string
/** `chat.overlay` (default) or, since 2.2.0, `session.side`: a page of the
 *  session's side panel on wide viewports (overlay fallback when narrow). */
export type PluginPanelLocation = 'chat.overlay' | 'session.side'
export type PluginActionLocation = 'chat.header' | 'chat.composer' | 'sidebar.footer'
export type PluginContextMenuLocation =
  | 'message.contextMenu'
  | 'message.selectionContextMenu'
  | 'message.codeBlockContextMenu'
  | 'session.contextMenu'
  | 'git.fileContextMenu'

export interface PluginCommandContribution {
  id: string
  title: string
  description?: string
  icon?: PluginHostIconId
  category?: 'global' | 'session' | 'message' | 'message.selection' | 'git.file'
  showInPalette?: boolean
  /** Only commands with this flag may be invoked by the client-safe session
   *  RPC route; the handler must return a JSON text result. */
  clientData?: boolean
  when?: string
  order?: number
}

export interface PluginContextMenuContribution {
  id: string
  location: PluginContextMenuLocation
  commandId: string
  title: string
  icon?: PluginHostIconId
  when?: string
  order?: number
}

export interface PluginActionContribution {
  id: string
  location: PluginActionLocation
  commandId: string
  title: string
  icon?: PluginHostIconId
  when?: string
  order?: number
}

export interface PluginPanelContribution {
  /** Local id (`git`), qualified by the host to `<pluginId>.git`. */
  id: string
  title: string
  icon?: PluginHostIconId
  location?: PluginPanelLocation
  when?: string
  order?: number
}

export interface PluginHeaderChipContribution {
  id: string
  title: string
  panelId: string
  icon?: PluginHostIconId
  when?: string
  order?: number
}

export interface PluginToolServerContribution {
  /** Global MCP server name: bundled plugins may use a short name; third-party
   *  plugins must prefix it (`acme-tools`). */
  id: string
  title: string
  description?: string
  defaultEnabled: boolean
  requiresCwd: boolean
}

/** A plugin-provided read-only memory store root. */
export interface PluginMemoryStoreContribution {
  id: string
  title: string
  description?: string
}

/** A plugin that owns the session auto-memory loop (since 2.8.0). Singular per
 *  plugin; the host activates ONE registered provider by priority (lower wins,
 *  tie-break by plugin id) and reports the others as shadowed. */
export interface PluginMemoryProviderContribution {
  /** Local id, qualified by the host to `<pluginId>.<id>`. */
  id: string
  title: PluginLocalizedText
  description?: PluginLocalizedText
  /** Lower wins when several enabled plugins register a provider. Default 1000. */
  priority?: number
}

/** One persisted per-session plugin setting value. */
export type PluginSessionSettingValue = boolean | string

export interface PluginSessionSettingsProperty {
  /** Plugin-local key inside the declaring plugin's session-settings map. */
  key: string
  type: 'boolean' | 'string' | 'enum'
  title: PluginLocalizedText
  description?: PluginLocalizedText
  placeholder?: PluginLocalizedText
  default?: boolean | string
  /** Allowed values for type `enum`. */
  enum?: string[]
}

/** A per-session settings section the host renders from a plugin declaration.
 *  Values persist per session under the plugin id. */
export interface PluginSessionSettingsContribution {
  /** Local id, qualified by the host to `<pluginId>.<id>`. */
  id: string
  title: PluginLocalizedText
  description?: PluginLocalizedText
  /** `settings` (default) renders in Session Settings → General; `panel` means
   *  the plugin's own panel renders the rows via `host.ui` settings primitives
   *  and Session Settings omits the section. The schema still drives
   *  validation, defaults and `SessionCommandContext.sessionSettings`. */
  location?: 'settings' | 'panel'
  properties: PluginSessionSettingsProperty[]
}

/** A declared family of session-contribution sources. Registration requires
 *  the `agent.contributions` permission; the host takes trust, priority and
 *  the kind allowlist from this declaration. */
export interface PluginContributionSourceContribution {
  /** Local id (`marketplace`), qualified by the host to `<pluginId>.marketplace`. */
  id: string
  title: string
  description?: string
  kinds: Array<'skill' | 'command' | 'agent' | 'hook' | 'mcpServer'>
  /** Collision priority; lower wins. Defaults to 1000. */
  priority?: number
}

export interface PluginSettingsPageContribution {
  id: string
  title: string
  description?: string
  icon?: PluginHostIconId
  order?: number
}

export interface PluginWidgetContribution {
  id: string
  location: 'global.bottomLeft'
  kind: 'stat-grid'
  title?: string
  when?: string
  order?: number
}

/** Static connector declaration (`contributes.connector`, since 2.5.0): marks
 *  the plugin as a connector in the Plugin Center catalog. The account itself
 *  is registered at activation through `ctx.mcpServers` / `ctx.cliAccounts`. */
export interface PluginConnectorContribution {
  kind: 'mcp' | 'cli'
  title?: PluginLocalizedText
  description?: PluginLocalizedText
  /** Relative asset path under the plugin dir. */
  icon?: string
}

/** A small glyph shown on sidebar session rows while the plugin marks that
 *  session at runtime (`ctx.sessionBadges.set/clear`, since 2.7.0). */
export interface PluginSessionBadgeContribution {
  /** Local id, e.g. `feishu` → qualified as `<pluginId>.<id>`. */
  id: string
  /** Accessible label + hover tooltip (localized). */
  title: PluginLocalizedText
  /** Optional relative asset path under the plugin dir; omitted → dot fallback. */
  icon?: string
  /** Sort order among badges on one session row (lower first; default 1000). */
  order?: number
}

export interface PluginContributions {
  commands?: PluginCommandContribution[]
  contextMenus?: PluginContextMenuContribution[]
  actions?: PluginActionContribution[]
  panels?: PluginPanelContribution[]
  headerChips?: PluginHeaderChipContribution[]
  sessionBadges?: PluginSessionBadgeContribution[]
  toolServers?: PluginToolServerContribution[]
  settingsPages?: PluginSettingsPageContribution[]
  memoryStores?: PluginMemoryStoreContribution[]
  memoryProvider?: PluginMemoryProviderContribution
  sessionSettings?: PluginSessionSettingsContribution[]
  contributionSources?: PluginContributionSourceContribution[]
  widgets?: PluginWidgetContribution[]
  connector?: PluginConnectorContribution
  configuration?: { properties: Array<Record<string, unknown>> }
  [key: string]: unknown
}

export interface PluginManifestV2 {
  $schema?: string
  manifestVersion: 2
  id: string
  name: string
  description?: string
  version: string
  publisher?: string
  license?: string
  engines: {
    claudeReactWeb: string
    /** Required for manifest v2 plugins: the SDK contract they were built for. */
    pluginApi: string
    node: string
  }
  runtime: {
    /** In-process server entry, pre-built ESM `.mjs`. */
    service?: string
    /** Client ESM entry, pre-built `.mjs`; default-exports `activate(hostApi)`. */
    client?: string
  }
  activationEvents?: string[]
  permissions: PermissionSpec[]
  contributes: PluginContributions
}

/** v1 manifests are retired by the host; this alias keeps manifest authoring
 *  on the only accepted shape. */
export type PluginManifest = PluginManifestV2

// ── Commands ─────────────────────────────────────────────────────────

export interface BaseCommandContext {
  invocationId: string
  commandId: string
  invokedAt: number
  /** Client-supplied arguments for a plugin-owned global command. Only the
   *  plugin's own client half sets this; host gestures never do. */
  params?: unknown
}

export interface GlobalCommandContext extends BaseCommandContext {
  source: 'global'
}
export interface SessionCommandContext extends BaseCommandContext {
  source: 'session'
  sessionId: string
  session: { provider: string; cwd: string; model?: string }
  /** Host-filled effective `contributes.sessionSettings` values for the
   *  invoking plugin (schema defaults + the session's explicit overrides). */
  sessionSettings?: Record<string, PluginSessionSettingValue>
}
export interface MessageCommandContext extends BaseCommandContext {
  source: 'message'
  sessionId: string
  messageId: string
  message: { role: 'user' | 'assistant' | 'system' | 'tool'; contentBlockType: 'text' | 'code' | 'thinking' | 'tool-use' | 'tool-result' }
}
export interface MessageSelectionCommandContext extends BaseCommandContext {
  source: 'message-selection'
  sessionId: string
  messageId: string
  message: { role: 'user' | 'assistant' | 'system' | 'tool'; contentBlockType: 'text' | 'code' | 'thinking' | 'tool-use' | 'tool-result' }
  selection: { text: string; length: number; truncated: boolean }
}
export interface GitFileCommandContext extends BaseCommandContext {
  source: 'git.file'
  sessionId: string
  path: string
  status: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'conflicted'
}

export type PluginCommandContext =
  | GlobalCommandContext
  | SessionCommandContext
  | MessageCommandContext
  | MessageSelectionCommandContext
  | GitFileCommandContext

export type PluginResultContent =
  | { kind: 'text'; text: string }
  | { kind: 'markdown'; markdown: string }
  | { kind: 'key-value'; items: Array<{ key: string; value: string }> }

export type PluginCommandResult =
  | { type: 'none'; invocationId: string }
  | { type: 'notification'; invocationId: string; level: 'info' | 'success' | 'warn' | 'error'; title?: string; content?: PluginResultContent; ttlMs?: number }
  | { type: 'popover'; invocationId: string; title?: string; content: PluginResultContent; dismissible?: boolean }
  | { type: 'dialog'; invocationId: string; title?: string; content: PluginResultContent; actions?: Array<{ id: string; label: string; style?: 'default' | 'primary' | 'danger' }> }

export type PluginCommandHandler = (
  context: PluginCommandContext,
  api: { signal: AbortSignal },
) => PluginCommandResult | Promise<PluginCommandResult>

// ── Tool Providers ────────────────────────────────────────────────────

export interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** Text content block in a tool result. */
export interface CallToolTextContent {
  type: 'text'
  text: string
}

/** Image content block in a tool result (standard MCP image content). The host
 *  validates the bytes (JPEG, PNG, GIF or WebP; at most 5 MiB and 8000 px per
 *  side) and stores them as a durable reference; an invalid or oversized image
 *  fails the tool call with an actionable error. */
export interface CallToolImageContent {
  type: 'image'
  /** Base64-encoded image bytes. */
  data: string
  /** Declared MIME type of the image, e.g. `image/png`. */
  mimeType: string
}

export type CallToolContent = CallToolTextContent | CallToolImageContent

export interface CallToolResult {
  content: CallToolContent[]
  isError?: boolean
}

/** Structural view of the host's session-bound Git API. The host exports the
 *  complete `SessionGitApi`; this package keeps it open so a new operation does
 *  not break the SDK's published types. The host context always supplies a
 *  fully bound implementation. */
export interface PluginGitApi {
  readonly sessionId: string
  [operation: string]: unknown
}

/** Generic approval dialog request (plugin API 2.5, `ui.dialogs` permission).
 *  The host renders localized standard actions (allow for this session /
 *  always allow / deny / always deny); the plugin owns what the decision
 *  grants. Free text and cancelled dialogs never return `approved`. */
export interface PluginApprovalRequest {
  /** Main question shown in the dialog body. */
  title: PluginLocalizedText
  /** Supporting sentence under the title/subject. */
  detail?: PluginLocalizedText
  /** Risk notice shown as a callout. */
  warning?: PluginLocalizedText
  /** Entity being approved (e.g. an application name, path and icon). */
  subject?: {
    name: string
    detail?: string
    /** Optional small raster icon as a `data:image/...;base64,...` URL
     *  (PNG/JPEG/WebP/GIF, at most 96 KiB of encoded characters). */
    icon?: string
  }
  /** Offer the persistent "Always allow" / "Always deny" choices. */
  remember?: boolean
}

export type PluginApprovalResult =
  | { outcome: 'approved'; remember: boolean }
  | { outcome: 'denied'; remember: boolean }
  | { outcome: 'cancelled' }
  | { outcome: 'unavailable'; reason: string }

export interface PluginDialogsApi {
  approve(request: PluginApprovalRequest, api?: { signal?: AbortSignal }): Promise<PluginApprovalResult>
}

export interface PluginToolContext {
  pluginId: string
  sessionId: string
  cwd: string | null
  toolCallId: string
  signal: AbortSignal
  log: { info(message: string): void; warn(message: string): void; error(message: string): void; debug(message: string): void }
  /** Already bound to `sessionId`; handlers must not construct their own cwd. */
  git: PluginGitApi
  ai: { request(params: unknown): Promise<unknown> }
  storage: {
    get(scope: string, key: string): Promise<unknown>
    set(scope: string, key: string, value: unknown): Promise<unknown>
    delete(scope: string, key: string): Promise<unknown>
  }
  secrets: { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> }
  config: { get(): Promise<Record<string, unknown>> }
  workspace: { read(path: string): Promise<unknown>; write(path: string, body: string): Promise<unknown> }
  session: {
    read(): Promise<unknown>
    send(text: string): Promise<unknown>
    interrupt(): Promise<unknown>
    list(): Promise<unknown>
    contextUsage(): Promise<unknown>
    compact(): Promise<unknown>
  }
  network: { fetch(params: unknown): Promise<unknown> }
  /** Host approval dialog, already bound to `sessionId` and this call's
   *  abort signal (needs `ui.dialogs`). */
  dialogs: PluginDialogsApi
}

export interface PluginToolDefinition<Input extends Record<string, unknown> = Record<string, unknown>> {
  name: string
  description: string
  /** Zod raw shape, the same contract as the host's in-process MCP server. */
  input: Input
  annotations?: ToolAnnotations
  handler: (args: any, ctx: PluginToolContext) => Promise<CallToolResult> | CallToolResult
}

export interface PluginToolServerProvider {
  tools: PluginToolDefinition<any>[]
}

export interface PluginToolServerLease {
  readonly serverId: string
  readonly leaseId: string
  readonly active: boolean
  dispose(): void
}

// ── Server runtime `ctx` ──────────────────────────────────────────────

export interface PluginLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug(message: string): void
}

/** A cleanup returned by `effect()`. */
export type PluginDisposable = () => void | Promise<void>

/** Host-managed lifetime surface for one plugin activation. */
export interface PluginEffectHost {
  /**
   * Aborted when deactivation begins, before the module's `deactivate()` and
   * before any effect disposer runs. Use it to stop long-running work:
   * `addEventListener(..., { signal })`, `events.on(emitter, name, { signal })`,
   * or check `signal.aborted` between steps.
   */
  readonly signal: AbortSignal

  /**
   * Run `execute` now and register its cleanup. A returned function is the
   * cleanup; `void` holds no resource; a promise is awaited at teardown before
   * its resolved cleanup runs. A synchronous throw propagates and registers
   * nothing. The returned handle reverts the effect early (idempotent).
   */
  effect(
    execute: () => PluginDisposable | void | Promise<PluginDisposable | void>,
    label?: string,
  ): PluginDisposable
}

/** The session view a contribution source resolves against. */
export interface PluginContributionQuery {
  sessionId: string
  cwd: string
  providerId: string
  /** Opaque per-session selection tokens; undefined = every registered source. */
  selection?: readonly string[]
}

/** What one source resolves for one session. The host validates the container
 *  and composes the items with the other sources; keep `namespace` stable. */
export interface PluginContributionPayload {
  namespace: string
  /** Host-model records (`SkillRecord`); the host validates the container. */
  skills?: unknown[]
  commands?: Array<{ name: string; description: string; argumentHint: string; body: string }>
  /** Host-model records (`StoredAgentDefinition`). */
  agents?: unknown[]
  /** Host-model `SessionHooksConfig`. */
  hooks?: unknown
  mcpServers?: Record<string, unknown>
  errors?: Array<{ kind: string; detail: string }>
}

export interface PluginContributionDescriptor {
  name: string
  description?: string
  mcpServers?: string[]
  tags?: string[]
}

/** One session-contribution source. The host fills trust/priority/kinds from
 *  the manifest family; `id` must be prefixed `<pluginId>:<familyId>:`. */
export interface PluginContributionSource {
  id: string
  selectionKey?: string
  list(query: PluginContributionQuery): PluginContributionPayload | Promise<PluginContributionPayload>
  describe?(): PluginContributionDescriptor | null | Promise<PluginContributionDescriptor | null>
}

// ── Connector services (since 2.5.0) ──────────────────────────────────

export interface PluginManagedMcpTransport {
  type: 'http' | 'sse'
  url: string
}

export interface PluginManagedMcpOAuth {
  /** Stable credential key; defaults to `mcp-client/<server>`. */
  credentialKey?: string
  scopes?: string[]
  clientId?: string
}

export interface PluginManagedMcpServerEntry {
  server: string
  transport: PluginManagedMcpTransport
  oauth?: PluginManagedMcpOAuth
  /** Static request headers (never long-lived tokens — those go through OAuth). */
  headers?: Record<string, string>
  title?: PluginLocalizedText
}

export type PluginManagedMcpServerStatus = 'pending' | 'connected' | 'needs-auth' | 'failed' | 'disabled'

export interface PluginManagedMcpServerHandle {
  readonly serverName: string
  snapshot(): { status: PluginManagedMcpServerStatus; error?: string }
  observe(listener: () => void): () => void
  check(): Promise<void>
  retry(): Promise<void>
  dispose(): void
}

export type PluginConnectorAccountPhase =
  | 'checking'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'unavailable'

export type PluginConnectorButtonAction =
  | { kind: 'start'; operation: string }
  | { kind: 'cancel' }
  | { kind: 'open-auth' }

export interface PluginConnectorAccountButton {
  id: string
  action: PluginConnectorButtonAction
  /** Overrides the shared default label for the action/phase. */
  label?: PluginLocalizedText
  /** Ask for confirmation with this message before starting. */
  confirm?: PluginLocalizedText
  disabled?: boolean
}

export interface PluginConnectorAccountDisplay {
  phase: PluginConnectorAccountPhase
  detail?: PluginLocalizedText
  /** Phase refinement for shared client copy (e.g. 'expired' | 'failed'). */
  reason?: string
  buttons: PluginConnectorAccountButton[]
  /** Operation the activation banner's connect button starts. */
  activation?: { operation: string }
}

export interface PluginConnectorActivationCopy {
  title?: PluginLocalizedText
  body?: PluginLocalizedText
  connect?: PluginLocalizedText
}

/** Service-naming copy for an account section (shared lifecycle words come
 *  from the client dictionary). */
export interface PluginConnectorAccountCopy {
  title: PluginLocalizedText
  hint?: PluginLocalizedText
  connect?: PluginLocalizedText
  connected?: PluginLocalizedText
  disconnected?: PluginLocalizedText
  activation?: PluginConnectorActivationCopy
  [key: string]: PluginLocalizedText | PluginConnectorActivationCopy | undefined
}

export interface PluginCliCommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface PluginCliRunOptions {
  awaitsUser?: boolean
  /** Lines from stdout/stderr as they arrive (LF, CRLF and lone CR end a line). */
  onLine?: (line: string) => void
}

export interface PluginCliAccountControl<Account> {
  run(command: string, args?: readonly string[], options?: PluginCliRunOptions): Promise<PluginCliCommandResult>
  stage(phase: string): void
  offer(url: string): boolean
  publish(account: Account): void
}

export interface PluginCliPrepareStep<Account> {
  phase: string
  unprepared: Account
  ready(): boolean | Promise<boolean>
  run(signal: AbortSignal): Promise<void>
}

export interface PluginCliAccountRegistration<Account = unknown, OpKind extends string = string> {
  name: string
  cli: {
    product: string
    program: string
    /** Absolute executable path; may resolve lazily once `prepare` is ready. */
    executable: string | (() => string)
    /** Skill scripts call `program` by name (adds the PATH hint line). */
    scripts?: boolean
  }
  prepare?: PluginCliPrepareStep<Account>
  account: Account
  check: OpKind
  cancellable: readonly OpKind[]
  /** Lowercase ASCII / punycode hosts allowed for authorization URLs. */
  authorizationHosts: readonly string[]
  perform(kind: OpKind, control: PluginCliAccountControl<Account>, signal: AbortSignal): Promise<void>
  operations(): readonly OpKind[]
  copy: PluginConnectorAccountCopy
  present(account: Account): PluginConnectorAccountDisplay
}

export interface PluginCliAccountHandle<Account = unknown> {
  snapshot(): Account
  publish(account: Account): void
  refresh(): Promise<void>
  dispose(): void
}

export interface PluginUpstreamSkillSet {
  repository: string
  commit: string
  directory: string
  exclude?: string[]
  license: string
  bytes: number
  sha256: string
}

export interface PluginUpstreamSkillRegistration {
  name: string
  entry: string
  set: PluginUpstreamSkillSet
  skillsDir?: string
}

/** Entry-skill record shape returned by `entrySkill()` (host-model subset). */
export interface PluginContributionSkillRecord {
  scope: 'plugin'
  name: string
  description: string
  path: string
  relativePath: string
  readOnly: true
  valid: boolean
  errors: string[]
  content?: string
  baseDir?: string
  updatedAt?: number
  size?: number
}

export interface PluginUpstreamSkillHandle {
  readonly directory: string | undefined
  installed(): boolean
  install(signal?: AbortSignal): Promise<void>
  entrySkill(): PluginContributionSkillRecord | null
  dispose(): void
}

/** One live SDK-shaped session frame delivered by `ctx.session.subscribe`.
 *  `type` names the frame (`assistant` / `user` / `result` / `system` /
 *  `stream_event`, …); other fields are the host wire shape and should be read
 *  structurally. */
export interface PluginSessionMessage {
  type: string
  subtype?: string
  uuid?: string
  session_id?: string
  [key: string]: unknown
}

/** Outbound frame pushed to a plugin's `ctx.session.subscribe` handler.
 *  `message` is already filtered through the pump's broadcast filter — the
 *  same frame browser subscribers see. `transcript-rebased` is the
 *  ordered-rebuild reset envelope: discard buffered turn state before the next
 *  generation's frames. `session-ended` reports that session teardown ended
 *  the subscription (not an explicit `unsubscribe()`): drop the handle and
 *  re-subscribe if the session becomes live again. */
export type PluginSessionEvent =
  | { kind: 'message'; sessionId: string; message: PluginSessionMessage }
  | {
      kind: 'transcript-rebased'
      sessionId: string
      reason: 'ordered-rebuild'
      generation: number
      headSeq: number
      lastFullResetGeneration?: number
      rebaseEpoch?: number
      clearEpoch?: number
    }
  | { kind: 'session-ended'; sessionId: string }

/** Result of `ctx.session.subscribe`. `{ ok: false }` means the session is
 *  unknown or not live (dormant); the plugin may retry later. An empty
 *  sessionId or non-function handler throws, and permission denial throws,
 *  like every other `ctx.session` method. The subscription is released
 *  automatically when the plugin deactivates; `unsubscribe()` ends it earlier
 *  (idempotent). */
export type PluginSessionSubscribeResult =
  | { ok: true; unsubscribe(): void }
  | { ok: false; error: string }

// ── Memory provider service (since 2.8.0) ────────────────────────────

export interface PluginMemoryProviderExternalStore {
  id: string
  title: PluginLocalizedText
  dir: string
}

export interface PluginMemoryProviderResolveInput {
  sessionId: string
  cwd: string
  /** Effective per-session settings (schema defaults merged with overrides). */
  settings: Record<string, unknown>
  externalStores: PluginMemoryProviderExternalStore[]
  sessionLogsDir: string
}

export interface PluginMemoryProviderRoots {
  ownDir: string
  readRoots?: string[]
}

export interface PluginMemoryProviderRootsView {
  ownDir: string
  externalStores: PluginMemoryProviderExternalStore[]
  readRoots: string[]
}

export interface PluginMemoryProviderSessionContext {
  sessionId: string
  cwd: string
  settings: Record<string, unknown>
  roots: PluginMemoryProviderRootsView
  state: Record<string, unknown>
}

export interface PluginMemoryProviderAuxRequest {
  purpose: string
  system: string
  userContent: string
  maxTokens?: number
  signal?: AbortSignal
}

export interface PluginMemoryProviderAux {
  request(req: PluginMemoryProviderAuxRequest): Promise<string>
}

export interface PluginMemoryProviderSectionInput extends PluginMemoryProviderSessionContext {
  signal: AbortSignal
}

export interface PluginMemoryProviderRecallInput extends PluginMemoryProviderSessionContext {
  queryText: string
  readPaths: readonly string[]
  aux: PluginMemoryProviderAux
  signal: AbortSignal
}

export interface PluginMemoryProviderRecallResult {
  text: string
  entries: Array<{ path: string }>
}

export interface PluginMemoryProviderSubagentRequest {
  prompt: string
  systemSection?: string
  tools: string[]
  extraRoots?: { read?: string[]; write?: string[] }
  model?: 'session' | 'aux'
  label: string
  subagentType?: string
  silentCompletion?: boolean
}

export interface PluginMemoryProviderSubagentHandle {
  runId: string
  settled: Promise<{ isError: boolean; text: string }>
}

export interface PluginMemoryProviderTurnEndInput extends PluginMemoryProviderSessionContext {
  config: Record<string, unknown>
  launchSubagent(req: PluginMemoryProviderSubagentRequest): Promise<PluginMemoryProviderSubagentHandle>
}

export interface PluginMemoryProviderHandler {
  resolve(
    input: PluginMemoryProviderResolveInput,
  ): PluginMemoryProviderRoots | null | Promise<PluginMemoryProviderRoots | null>
  section(input: PluginMemoryProviderSectionInput): string | null | Promise<string | null>
  recall(
    input: PluginMemoryProviderRecallInput,
  ): PluginMemoryProviderRecallResult | null | Promise<PluginMemoryProviderRecallResult | null>
  turnEnd(input: PluginMemoryProviderTurnEndInput): void | Promise<void>
}

/** MIME types accepted by `ctx.panelMedia.publish` (plugin API 2.11). */
export type PluginPanelMediaMimeType = 'image/jpeg'

/** One encoded media frame handed to `ctx.panelMedia.publish`. Limits
 *  (enforced by the host): `streamId` 1..128 chars, `seq` integer >= 0,
 *  `width`/`height` integers 1..16384, `bytes` a non-empty `Uint8Array` of at
 *  most 256 KiB; at most 12 frames / 4 MiB per second per panel+session. */
export interface PluginPanelMediaFrameInput {
  streamId: string
  seq: number
  mimeType: PluginPanelMediaMimeType
  width: number
  height: number
  /** Epoch milliseconds when the frame was captured. */
  capturedAt: number
  bytes: Uint8Array
}

export interface PluginCtx extends PluginEffectHost {
  readonly pluginId: string
  readonly dataDir: string
  /** Host paths a bundled plugin may need for compatibility migration (e.g.
   *  reading an existing store file). Read-only. */
  readonly paths: { readonly stateDir: string }
  log: PluginLogger
  ai: { request(params: unknown): Promise<unknown> }
  storage: {
    get(scope: 'global' | 'workspace' | 'cache', key: string): Promise<{ value: unknown } | { found: false }>
    set(scope: 'global' | 'workspace' | 'cache', key: string, value: unknown): Promise<{ ok: true } | { ok: false; error: string; quota?: boolean }>
    delete(scope: 'global' | 'workspace' | 'cache', key: string): Promise<{ ok: true } | { ok: false; error: string }>
  }
  secrets: {
    get(key: string): Promise<{ value: string } | { found: false }>
    set(key: string, value: string): Promise<void>
  }
  config: { get(): Promise<Record<string, unknown>> }
  session: {
    read(sessionId: string): Promise<{ provider: string; cwd: string; model?: string } | null>
    send(sessionId: string, text: string): Promise<void>
    interrupt(sessionId: string): Promise<void>
    list(): Promise<unknown[]>
    contextUsage(sessionId: string): Promise<unknown>
    compact(sessionId: string): Promise<{ ok: true; sessionId: string }>
    /** Subscribe to a live session's outbound event stream (needs
     *  `sessions.read`). */
    subscribe(
      sessionId: string,
      onEvent: (event: PluginSessionEvent) => void,
    ): PluginSessionSubscribeResult
  }
  workspace: {
    read(sessionId: string, path: string): Promise<string>
    write(sessionId: string, path: string, content: string): Promise<void>
  }
  git: {
    forSession(sessionId: string, opts?: { signal?: AbortSignal }): PluginGitApi
  }
  tools: {
    /** Host-provided zod so a bundled plugin needs no node_modules. */
    z: typeof import('zod')
    defineTool<Input extends Record<string, unknown>>(def: PluginToolDefinition<Input>): PluginToolDefinition<Input>
    /** Only ids declared in `contributes.toolServers` are accepted. */
    register(serverId: string, provider: PluginToolServerProvider): PluginToolServerLease
  }
  network: { fetch(params: unknown): Promise<unknown> }
  /** Ask the user to approve an action through the host's approval dialog
   *  (needs `ui.dialogs`). Resolves with the decision; a session without an
   *  interactive answerer returns `unavailable`, never a grant. */
  dialogs: {
    approve(sessionId: string, request: PluginApprovalRequest, api?: { signal?: AbortSignal }): Promise<PluginApprovalResult>
  }
  commands: { register(commandId: string, handler: PluginCommandHandler): void }
  /** Register a typed RPC contract and its method handlers (plugin API 2.13).
   *  The host validates calls/output and exposes it to the client half through
   *  `host.rpc(contract, options)`. Released automatically on deactivation. */
  rpc: {
    register<C extends RpcContract>(contract: C, handlers: RpcHandlers<C>): RpcRegistration<C>
  }
  mentions: { register(sourceId: string, handlers: unknown): void }
  transcripts: { register(localId: string, handler: unknown): { dispose(): void } }
  /** Memory source declared in `contributes.memorySources` (needs
   *  `memory.files.read`). `read({ cwd, dirs?, candidates?, maxSourceBytes? },
   *  { signal })` returns `{ files: [{ path, scope, content }], isGitRepo?,
   *  unavailable? }`; `dirs` asks for nested descendant scopes, `candidates`
   *  is the configured per-directory project candidate order (sources may
   *  skip unlisted candidates), `maxSourceBytes` is the configured per-file
   *  UTF-8 byte cap, and `unavailable` reports existing-but-unreadable or
   *  over-cap candidates (the host keeps their last visible instructions
   *  instead of removing them). */
  memory: {
    register(
      localId: string,
      handler: {
        read(
          params: {
            cwd: string
            dirs?: readonly string[]
            candidates?: readonly string[]
            maxSourceBytes?: number
          },
          api: { signal: AbortSignal },
        ):
          | {
              files: Array<{ path: string; scope: 'user' | 'project' | 'local'; content: string }>
              isGitRepo?: boolean
              unavailable?: ReadonlyArray<{ path: string; scope: 'user' | 'project' | 'local' }>
            }
          | Promise<{
              files: Array<{ path: string; scope: 'user' | 'project' | 'local'; content: string }>
              isGitRepo?: boolean
              unavailable?: ReadonlyArray<{ path: string; scope: 'user' | 'project' | 'local' }>
            }>
      },
    ): { dispose(): void }
  }
  /** Read-only memory stores declared in `contributes.memoryStores` (needs
   *  `memory.files.read`). `resolve(cwd)` returns an absolute directory or
   *  null; the host passes it to the active memory provider and keeps only a
   *  read-only exemption. */
  memoryStores: {
    register(localId: string, handler: { resolve(cwd: string): string | null }): { dispose(): void }
  }
  /** Register the memory provider declared in `contributes.memoryProvider`
   *  (needs `memory.provider`). At most one provider per plugin; the host
   *  activates one registered provider by priority and calls its callbacks for
   *  live sessions. The lease is released on deactivate. */
  memoryProvider: {
    register(localId: string, handler: PluginMemoryProviderHandler): { dispose(): void }
  }
  /** Register session-contribution sources declared in
   *  `contributes.contributionSources` (needs `agent.contributions`). The
   *  source id must be prefixed `<pluginId>:<familyId>:`. */
  contributions: {
    register(familyId: string, source: PluginContributionSource): { dispose(): void }
    getSessionSelection(sessionId: string): string[] | undefined
    setSessionSelection(sessionId: string, tokens: string[] | undefined): Promise<void>
    getEnabledTokens(): string[]
    refresh(): void
  }
  widgets: { update(widgetId: string, payload: unknown): void }
  /** Publish the latest state snapshot for one of this plugin's declared
   *  panels and a session. Narrow by design: panel/session-scoped, JSON
   *  object, size- and rate-limited, latest-wins (no history). Panels receive
   *  it via `PluginPanelServices.watchPanelState`. */
  panelState: {
    publish(panelId: string, sessionId: string, state: unknown): void
  }
  /** Publish one encoded media frame (plugin API 2.11; currently
   *  `image/jpeg` only) to one of this plugin's declared panels for a session.
   *  Panel-scoped and session-scoped: only a panel declared in this manifest
   *  (local or `<pluginId>.`-qualified id) is accepted. Binary frames are
   *  latest-wins with no history; the host caps each frame at 256 KiB and
   *  rate-limits to 12 fps and 4 MiB/s per panel+session (over-budget or
   *  invalid frames are dropped with a warning). Returns true when at least
   *  one panel viewer is subscribed — use it to stop capturing when nobody is
   *  watching; false when no viewer is attached or the frame was rejected. A
   *  frame dropped by a slow socket's backpressure still counts as watched.
   *  Panels receive frames through `PluginPanelServices.watchPanelMedia`. */
  panelMedia: {
    publish(panelId: string, sessionId: string, frame: PluginPanelMediaFrameInput): boolean
  }
  /** Mark/unmark sidebar session badges declared in `contributes.sessionBadges`
   *  (presence-only ephemeral UI state; cleared when the plugin deactivates). */
  sessionBadges: {
    /** Mark `sessionId` with the declared badge (local or qualified id).
     *  Throws for an undeclared badge or an empty sessionId. */
    set(badgeId: string, sessionId: string): void
    /** Clear one session, or every session when `sessionId` is omitted. */
    clear(badgeId: string, sessionId?: string): void
  }
  /** Register a host-managed global MCP server (needs `mcp.register`). */
  mcpServers: {
    register(entry: PluginManagedMcpServerEntry): PluginManagedMcpServerHandle
  }
  /** Register a vendor CLI and its account (needs `process.execute`). */
  cliAccounts: {
    register<Account, OpKind extends string>(
      entry: PluginCliAccountRegistration<Account, OpKind>,
    ): PluginCliAccountHandle<Account>
  }
  /** Register an entry skill + pinned upstream files (needs `skills.upstream`). */
  upstreamSkills: {
    register(entry: PluginUpstreamSkillRegistration): PluginUpstreamSkillHandle
  }
}

export interface PluginServiceModule {
  activate(ctx: PluginCtx): void | Promise<void>
  deactivate?(): void | Promise<void>
}
