// Runtime v2 — the contract a plugin's server entry sees.
//
// A v2 service module is a plain ESM file with a default export:
//
//   export default { activate(ctx) { ... }, deactivate() { ... } }
//
// Everything the plugin can reach is on `ctx`: no JSON-RPC, no child process.
// The same PermissionChecker / adapters the v1 Host API uses sit behind these
// methods, so permissions still gate each call — but note that in-process
// isolation is NOT a security boundary (the plugin shares the host's memory;
// see the design's trust model B).

import type { PluginCommandContext } from '../../../shared/app-plugins/command-context.js'
import type { PluginCommandResult } from '../../../shared/app-plugins/command-result.js'
import type { PluginEffectHost } from '../../../shared/app-plugins/effect-scope.js'
import type {
  PluginMentionCandidatesResult,
  PluginMentionResolveResult,
} from '../../../shared/app-plugins/mention-sources.js'
import type { MentionsCandidatesParams, MentionsResolveParams } from '../../../shared/app-plugins/rpc-protocol.js'
import type { StatGridPayload } from '../../../shared/app-plugins/widget.js'
import type { SessionGitApi, GitCallOptions } from '../../../shared/git-api.js'
import type { PluginTranscriptImporterHandler } from '../../../shared/transcript-importers.js'
import type { PluginMemorySourceHandler } from '../../../shared/memory-sources.js'
import type { PluginMemoryProviderHandler } from '../../../shared/app-plugins/memory-provider.js'
import type { PluginContributionSource } from '../../../shared/session-contributions/types.js'
import type { PluginDialogsService } from '../../../shared/app-plugins/plugin-approval.js'
import type { PluginPanelMediaFrameInput } from '../../../shared/app-plugins/media.js'
import type { RpcContract, RpcHandlers, RpcRegistration } from '../../../shared/app-plugins/rpc.js'
import type {
  CliAccountHandle,
  CliAccountRegistration,
  ManagedMcpServerEntry,
  ManagedMcpServerHandle,
  UpstreamSkillHandle,
  UpstreamSkillRegistration,
} from '../../../shared/app-plugins/connector.js'
import type { z } from 'zod'
import type {
  PluginToolDefinition,
  PluginToolServerLease,
  PluginToolServerProvider,
} from '../../tool-servers/types.js'

export interface PluginLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug(message: string): void
}

export interface PluginAiRequest {
  purpose: string
  system?: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  model?: string
  maxTokens?: number
  sessionId?: string
}

export interface PluginNetworkRequest {
  url: string
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  maxBytes?: number
  timeoutMs?: number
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

/** Outbound frame pushed host → plugin by `ctx.session.subscribe`. `message`
 *  is already filtered through the pump's `shouldBroadcastMessage` path, the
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

export interface PluginSessionService {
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

export interface PluginCtx extends PluginEffectHost {
  readonly pluginId: string
  /** Per-plugin data directory (same location v1 used). */
  readonly dataDir: string
  /** Read-only host paths for bundled compatibility migrations. */
  readonly paths: { readonly stateDir: string }
  log: PluginLogger
  ai: { request(params: PluginAiRequest): Promise<unknown> }
  storage: {
    get(scope: 'global' | 'workspace' | 'cache', key: string): Promise<{ value: unknown } | { found: false }>
    set(
      scope: 'global' | 'workspace' | 'cache',
      key: string,
      value: unknown,
    ): Promise<{ ok: true } | { ok: false; error: string; quota?: boolean }>
    delete(scope: 'global' | 'workspace' | 'cache', key: string): Promise<{ ok: true } | { ok: false; error: string }>
  }
  secrets: {
    get(key: string): Promise<{ value: string } | { found: false }>
    set(key: string, value: string): Promise<void>
  }
  config: { get(): Promise<Record<string, unknown>> }
  session: PluginSessionService
  workspace: {
    read(sessionId: string, path: string): Promise<string>
    write(sessionId: string, path: string, content: string): Promise<void>
  }
  git: {
    /** New full Git API, bound to one session. */
    forSession(sessionId: string, opts?: GitCallOptions): SessionGitApi
  }
  tools: {
    /** Host-provided zod so a bundled plugin does not need its own node_modules. */
    z: typeof import('zod')
    defineTool<Schema extends z.ZodRawShape>(def: PluginToolDefinition<Schema>): PluginToolDefinition<Schema>
    /** Only ids declared in manifest.contributes.toolServers are accepted. */
    register(serverId: string, provider: PluginToolServerProvider): PluginToolServerLease
  }
  network: { fetch(params: PluginNetworkRequest): Promise<unknown> }
  /** Ask the user to approve an action through the host approval dialog
   *  (needs `ui.dialogs`). Resolves with the decision; a session without an
   *  interactive answerer returns `unavailable`, never a grant. */
  dialogs: PluginDialogsService
  /** Register the handler for a manifest-declared command
   *  (`contributes.commands[].id`). A second registration of the same id is
   *  rejected so a buggy double-activate cannot silently swap implementations. */
  commands: { register(commandId: string, handler: PluginCommandHandler): void }
  /** Register a typed RPC contract and its method handlers (plugin API 2.13).
   *  The host validates every call input/output and exposes it to this
   *  plugin's client half through `host.rpc(contract, options)`. Registration
   *  is plugin-local; no manifest entry is required. The registration (and
   *  its emitted events) is released automatically on deactivation. */
  rpc: {
    register<C extends RpcContract>(contract: C, handlers: RpcHandlers<C>): RpcRegistration<C>
  }
  /** Register the handlers for one manifest-declared mention source
   *  (`contributes.mentionSources[]`), phase 5.3's v1 contract carried over to
   *  the in-process runtime. The id is the DECLARED qualified form
   *  (`<pluginId>.<local>`) or the bare local form; the host normalises both.
   *  Both handlers are optional — a source that only resolves (no candidate
   *  list) is legal, exactly as in v1. A second registration of the same id is
   *  rejected so a buggy double-activate cannot silently swap implementations. */
  mentions: {
    register(sourceId: string, handlers: PluginMentionSourceHandlers): void
  }
  /** Register a transcript importer declared in
   *  `contributes.transcriptImporters`. The returned lease is also released
   *  automatically when the plugin deactivates. A second registration of the
   *  same local id is rejected. */
  transcripts: {
    register(localId: string, handler: PluginTranscriptImporterHandler): { dispose(): void }
  }
  /** Register a memory source declared in `contributes.memorySources`
   *  (needs `memory.files.read`). Its `read` runs at every turn start under a
   *  host time box; the files it returns join the system prompt. The lease is
   *  released automatically when the plugin deactivates. */
  memory: {
    register(localId: string, handler: PluginMemorySourceHandler): { dispose(): void }
  }
  /** Register a read-only memory store declared in `contributes.memoryStores`
   *  (needs `memory.files.read`). `resolve(cwd)` returns an absolute directory
   *  or null; the host passes it to the active memory provider and keeps only
   *  a read-only exemption. The lease is released when the plugin deactivates. */
  memoryStores: {
    register(localId: string, handler: { resolve(cwd: string): string | null }): { dispose(): void }
  }
  /** Register the memory provider declared in `contributes.memoryProvider`
   *  (needs `memory.provider`). At most one provider per plugin; the host
   *  activates ONE registered provider by priority and calls its callbacks for
   *  live sessions. The lease is released on deactivate. */
  memoryProvider: {
    register(localId: string, handler: PluginMemoryProviderHandler): { dispose(): void }
  }
  /** Register session-contribution sources declared in
   *  `contributes.contributionSources` (needs `agent.contributions`). Source
   *  ids must be prefixed `<pluginId>:<family>:<key>`; trust/priority/kinds
   *  come from the manifest, never from the source. The lease is released
   *  automatically when the plugin deactivates. */
  contributions: {
    register(familyId: string, source: PluginContributionSource): { dispose(): void }
    getSessionSelection(sessionId: string): string[] | undefined
    setSessionSelection(sessionId: string, tokens: string[] | undefined): Promise<void>
    getEnabledTokens(): string[]
    refresh(): void
  }
  /** Mark/unmark sidebar session badges declared in the manifest
   *  (`contributes.sessionBadges`). Presence-only ephemeral UI state. */
  sessionBadges: {
    /** Idempotently mark `sessionId` with the declared badge (local or
     *  qualified id). Throws for an undeclared badge or empty sessionId. */
    set(badgeId: string, sessionId: string): void
    /** Clear one session, or every session when `sessionId` is omitted. */
    clear(badgeId: string, sessionId?: string): void
  }
  /** Push a `stat-grid` payload for a widget this manifest declares
   *  (`contributes.widgets[]`). This replaces v1's `app.event` notification:
   *  same payload shape, but scoped + rate-limited by the host instead of
   *  validated on a JSON-RPC wire. Invalid id / payload / over-budget is
   *  dropped with a warn (v1 dropped silently; a poller must not crash). */
  widgets: { update(widgetId: string, payload: StatGridPayload): void }
  /** Publish the latest state snapshot for one of this plugin's declared
   *  panels and a session. Panel/session-scoped, JSON object, size- and
   *  rate-limited, latest-wins (no history). */
  panelState: { publish(panelId: string, sessionId: string, state: unknown): void }
  /** Publish one encoded media frame (currently `image/jpeg` only) for one of
   *  this plugin's declared panels and a session (plugin API 2.11).
   *  Panel/session-scoped, binary frames, latest-wins (no history), capped at
   *  256 KiB per frame and rate-limited to 12 frames / 4 MiB per second per
   *  panel+session. Returns true when at least one panel viewer is subscribed
   *  (watcher presence — use it to stop capturing when nobody is watching);
   *  false when no viewer is attached or the frame was rejected. A frame
   *  dropped by a slow socket's backpressure still counts as watched. Panels
   *  receive frames through `PluginPanelServices.watchPanelMedia`. */
  panelMedia: {
    publish(panelId: string, sessionId: string, frame: PluginPanelMediaFrameInput): boolean
  }
  /** Register a host-managed global MCP server (needs `mcp.register`). The
   *  returned handle and its account are released automatically when the
   *  plugin deactivates. */
  mcpServers: {
    register(entry: ManagedMcpServerEntry): ManagedMcpServerHandle
  }
  /** Register a vendor CLI and its account (needs `process.execute`). */
  cliAccounts: {
    register<Account, OpKind extends string>(
      entry: CliAccountRegistration<Account, OpKind>,
    ): CliAccountHandle<Account>
  }
  /** Register entry skill + pinned upstream files (needs `skills.upstream`). */
  upstreamSkills: {
    register(entry: UpstreamSkillRegistration): UpstreamSkillHandle
  }
}

/** A command handler runs inside the host process. `api.signal` aborts when
 *  the invocation is cancelled (disable / session cleared / HTTP timeout). */
export type PluginCommandHandler = (
  context: PluginCommandContext,
  api: { signal: AbortSignal },
) => PluginCommandResult | Promise<PluginCommandResult>

export interface PluginServiceModule {
  activate(ctx: PluginCtx): void | Promise<void>
  deactivate?(): void | Promise<void>
}

/** What a mention handler gets besides its params. `signal` aborts when the
 *  composer's request is dropped or the host-side timeout fires. */
export interface PluginMentionCallApi {
  signal: AbortSignal
}

export type PluginMentionCandidatesHandler = (
  params: MentionsCandidatesParams,
  api: PluginMentionCallApi,
) => PluginMentionCandidatesResult | Promise<PluginMentionCandidatesResult>

/** `null` means "nothing usable for this token": the draft keeps it literal. */
export type PluginMentionResolveHandler = (
  params: MentionsResolveParams,
  api: PluginMentionCallApi,
) => PluginMentionResolveResult | null | Promise<PluginMentionResolveResult | null>

export interface PluginMentionSourceHandlers {
  candidates?: PluginMentionCandidatesHandler
  resolve?: PluginMentionResolveHandler
}

export class PluginRuntimeError extends Error {
  constructor(
    readonly code:
      | 'activate-failed'
      | 'no-activate'
      | 'command-not-found'
      | 'command-failed'
      | 'timeout'
      | 'not-active'
      | 'mention-not-found'
      | 'mention-failed',
    message: string,
  ) {
    super(message)
    this.name = 'PluginRuntimeError'
  }
}
