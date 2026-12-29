// WebSocket wire protocol — canonical generic definitions.
//
// This file defines the frame shapes shared between server and client.
// Payload types are generic parameters so the server can use full
// SDKMessage/PermissionRequestSnapshot/PermissionDecisionSummary typing
// while the browser uses `unknown` / its own stripped types.
//
// Design principles (see server/ws-protocol.ts for the full write-up):
// - ONE WS connection per browser tab, multiplexed by `kind`.
// - Inbound: subscribe / unsubscribe / ping. User turns go through REST.
// - Outbound: self-describing frames with no stream-order dependency.

import type { GitStatusResponse, GitBranch, GitStashEntry } from './git-types.js'
import type { TerminalSnapshot, TerminalState } from './terminal.js'
import type { TaskOutputDelta, TaskOutputStreamUnavailableReason } from './task-output.js'
import type { TeamSnapshot } from './team.js'
import type { WsTurnChanges } from './turn-changes.js'
import type { SettingsStoreKind } from './settings-sync.js'
import type { SessionStats } from './session-stats.js'
import type { WsAppPluginMediaSubscribe, WsAppPluginMediaUnsubscribe } from './app-plugins/ws-protocol.js'

export type { WsAppPluginMediaSubscribe, WsAppPluginMediaUnsubscribe } from './app-plugins/ws-protocol.js'

export type { WsTurnChanges } from './turn-changes.js'

// --- inbound (client → server) -----------------------------------------------

/** Ask the server to start streaming events for `sessionId` on this
 *  connection. The server answers with a `subscribe-result` frame and — on
 *  success — an `attached` seq-space handshake, then live frames as they
 *  arrive. Transcript history is NOT served here: the client pages it over
 *  REST (`GET /sessions/:id/messages`, seq window). Still-outstanding
 *  permission / elicitation / dialog requests ARE re-broadcast on subscribe
 *  (as their ordinary request frames) so a reconnecting tab relearns state
 *  that predates the connection. */
export interface WsSubscribe {
  kind: 'subscribe'
  sessionId: string
  /** Client declares ordered-rebase protocol support (spec §8.3). The server
   *  refuses a transcript rebuild while any subscriber lacks this, so a legacy
   *  tab is never sent a new-generation frame it cannot reset for. */
  orderedRebase?: boolean
}

/** Stop streaming events for `sessionId`. Safe to call even if not
 *  currently subscribed. */
export interface WsUnsubscribe {
  kind: 'unsubscribe'
  sessionId: string
}

/** Heartbeat from the client. Server echoes a `pong`. */
export interface WsPing {
  kind: 'ping'
  /** Opaque correlation value — echoed back in `pong`. */
  nonce?: number
}

/** Ask the server to stream one subagent's on-disk transcript to this
 *  connection. Independent of the per-session channel: the dialog opens
 *  without subscribing to the session's message stream (dormant sessions
 *  work — the hub reads disk only). The server answers with an initial
 *  full snapshot frame (`reset: true`), then incremental frames as the
 *  JSONL grows. */
export interface WsSubagentTranscriptSubscribe {
  kind: 'subagent-transcript-subscribe'
  sessionId: string
  agentId: string
}

/** Stop streaming the subagent transcript. Safe to call when not
 *  subscribed. */
export interface WsSubagentTranscriptUnsubscribe {
  kind: 'subagent-transcript-unsubscribe'
  sessionId: string
  agentId: string
}

/** Ask the server to stream one background shell / monitor run's live
 *  stdout/stderr tail (native provider only). Independent of the session's
 *  message channel and ref-counted per (sessionId, taskId): the first holder
 *  sends one frame, the last release stops it. The server answers with a
 *  `reset: true` snapshot of the retained tail, then coalesced increments. */
export interface WsTaskOutputSubscribe {
  kind: 'task-output-subscribe'
  sessionId: string
  taskId: string
}

/** Stop streaming that run's tail. Safe to call when not subscribed. */
export interface WsTaskOutputUnsubscribe {
  kind: 'task-output-unsubscribe'
  sessionId: string
  taskId: string
}

/** Ask the server to stream this session's terminal channel (output, state,
 *  snapshots) on this connection. Ref-counted like the other per-session
 *  channels, but WITHOUT `subscribe-result` bookkeeping: the seeding
 *  `terminal-snapshot` IS the ack (the hub folds `subscribe-result` into the
 *  message channel's liveness, so a terminal one would pollute it).
 *  Independent of the session's message channel — the terminal overlay
 *  subscribes without attaching the transcript. */
export interface WsTerminalSubscribe {
  kind: 'terminal-subscribe'
  sessionId: string
}

/** Stop streaming the terminal channel. Safe to call when not subscribed.
 *  Does NOT close the terminal — the shell outlives its viewers;
 *  `terminal-close` is the explicit kill. */
export interface WsTerminalUnsubscribe {
  kind: 'terminal-unsubscribe'
  sessionId: string
}

/** Spawn the session's shell at the given size, or attach to the running one
 *  (idempotent — one terminal per session, `create` while running is an
 *  attach, not a second spawn). The server answers with a `terminal-snapshot`. */
export interface WsTerminalCreate {
  kind: 'terminal-create'
  sessionId: string
  cols: number
  rows: number
}

/** Raw keystroke/paste data for the live generation. `terminalId` fences
 *  input addressed to a dead generation; `data` is capped at
 *  TERMINAL_MAX_INPUT_BYTES per frame (oversize rejects loudly). */
export interface WsTerminalInput {
  kind: 'terminal-input'
  sessionId: string
  terminalId: string
  data: string
}

/** Resize the PTY and the headless screen. Bounded by TERMINAL_MAX_COLS /
 *  TERMINAL_MAX_ROWS. */
export interface WsTerminalResize {
  kind: 'terminal-resize'
  sessionId: string
  terminalId: string
  cols: number
  rows: number
}

/** A viewer detected an output seq gap and asks for a fresh
 *  `terminal-snapshot` — the recovery path in place of raw-output replay
 *  (trimming the scrollback would split escape sequences). */
export interface WsTerminalResync {
  kind: 'terminal-resync'
  sessionId: string
  terminalId: string
}

/** Kill the process tree and clear the terminal to idle (the persisted
 *  screen is removed). Distinct from unsubscribe, which keeps the shell
 *  alive for the next attach. */
export interface WsTerminalClose {
  kind: 'terminal-close'
  sessionId: string
}

/** Subscribe this connection to a team's snapshot stream (task board +
 *  message log; members are joined from the session list). `rootId` may be
 *  the lead's session id or any member's id. The server seeds one
 *  `team-snapshot` frame and pushes a fresh complete snapshot on every
 *  mutation. Independent of a per-session message subscribe. */
export interface WsTeamSubscribe {
  kind: 'team-subscribe'
  rootId: string
}

/** Stop streaming that team's snapshot channel. Safe when not subscribed. */
export interface WsTeamUnsubscribe {
  kind: 'team-unsubscribe'
  rootId: string
}

export type WsClientFrame =
  | WsHello
  | WsSubscribe
  | WsUnsubscribe
  | WsPing
  | WsSubagentTranscriptSubscribe
  | WsSubagentTranscriptUnsubscribe
  | WsTaskOutputSubscribe
  | WsTaskOutputUnsubscribe
  | WsTeamSubscribe
  | WsTeamUnsubscribe
  | WsTerminalSubscribe
  | WsTerminalUnsubscribe
  | WsTerminalCreate
  | WsTerminalInput
  | WsTerminalResize
  | WsTerminalResync
  | WsTerminalClose
  | WsAppPluginMediaSubscribe
  | WsAppPluginMediaUnsubscribe

// --- outbound (server → client) ----------------------------------------------

/** Initial session list snapshot + subsequent updates. */
export interface WsSessionsSnapshot<Session> {
  kind: 'sessions-snapshot'
  sessions: Session[]
}
export interface WsSessionUpdate<Session> {
  kind: 'session-update'
  session: Session
}
export interface WsSessionCreated<Session> {
  kind: 'session-created'
  session: Session
  /** Present when this session was spawned to JOIN another session's group
   *  — carries the source (OLD) session id. Set by `/clear`, restart, and
   *  fork: all three spawn a fresh session Y that should land in X's group.
   *  Append semantics: the client appends Y to whatever group contains X,
   *  in the same render batch as Y appearing, so neither X nor Y flashes
   *  under "Ungrouped". X is NOT removed here — for `/clear`/restart the
   *  POST-driven `swapSession` (same tab) or `session-removed(X)` (other
   *  tabs) evicts X afterward; for fork X stays. This append-then-evict
   *  ordering is what avoids the flash: X stays grouped until it's
   *  actually gone from `sessions`. */
  joinGroupOf?: string
  /** Set to `true` by `/clear` and restart: the source session X is being
   *  evicted (swapSession same-tab / session-removed cross-tab), so
   *  appending Y to X's group won't grow it long-term. The client uses this
   *  to bypass its `maxGroupSize` cap — without it, a FULL group (e.g. a
   *  3-up workspace at the default maxGroupSize=3) skips the append and Y
   *  flashes under "Ungrouped" between this frame and the POST-driven
   *  swapSession. Absent for fork (X stays, so the cap stands and
   *  handleAddToGroup can toast on overflow). */
  evictingSource?: boolean
  /** Set to `true` by the crash-recovery "Fork from last completed turn"
   *  button: the source session X is dead and Y is its continuation. The
   *  client should REPLACE X with Y in the sidebar group — put Y in X's exact
   *  slot and drop X from the group (X stays in the sidebar as a dead
   *  artifact) — instead of the ordinary fork's append-that-keeps-X. This is
   *  what lets Y land in a FULL group: X leaves, so the group never exceeds
   *  `maxGroupSize`. Absent for user-initiated forks (X lives on, so the cap
   *  stands). */
  replacesSource?: boolean
}
export interface WsSessionRemoved {
  kind: 'session-removed'
  id: string
}

/** Another host sharing the state root changed a durable settings store.
 *  The client refetches the affected panel; the frame carries no payload. */
export interface WsSettingsChanged {
  kind: 'settings-changed'
  store: SettingsStoreKind
}
/** Global permission-request mirror — fired alongside per-session
 *  `permission-request` so App-level code can notify even when the
 *  session's Chat panel isn't mounted. */
export interface WsGlobalPermissionRequest<Perm> {
  kind: 'global-permission-request'
  sessionId: string
  request: Perm
}

/** A CLI notification frame (SDK `system/notification`) — transient UI
 *  signal ("Claude is waiting for your input", idle nudges, …), NOT
 *  transcript content. Narrowed from SDKNotificationMessage; browser-safe. */
export interface CliNotification {
  /** CLI-side dedup key (suppresses repeat notifications for the same
   *  underlying condition). Absent on some emitters. */
  key?: string
  text: string
  priority: 'low' | 'medium' | 'high' | 'immediate'
  /** Suggested on-screen duration in ms. */
  timeoutMs?: number
}

/** Global CLI-notification mirror — rides the global channel (like
 *  `global-permission-request`) so App-level code can fire a browser/
 *  OS notification even when the session's Chat panel isn't mounted. */
export interface WsCliNotification {
  kind: 'cli-notification'
  sessionId: string
  notification: CliNotification
}

/** Update-checker snapshot on the GLOBAL channel (always-on, seeded on every
 *  new connection). Published by the update-info hub whenever a meaningful
 *  snapshot field changes (latest / deprecated / error / updateAppliedToDisk /
 *  disabled) — regardless of trigger (scheduled probe, Check now, install
 *  completion, registry-disabled reset). Carries the core checker snapshot
 *  with the installed overlay; the route-level CLI/SDK overlays stay GET-only
 *  and the client merges frames without dropping them. SDK-agnostic payload
 *  (shared/update-info.ts), so no generic parameters. */
export interface WsUpdateInfo {
  kind: 'update-info'
  info: import('./update-info.js').UpdateInfo
}

/** Full automation list snapshot on the GLOBAL channel (always-on, seeded on
 *  every new connection and re-sent after a peer-host sync). Published by
 *  automation-hub. */
export interface WsAutomationsSnapshot {
  kind: 'automations-snapshot'
  automations: import('./automation.js').AutomationView[]
  now: number
}

/** One automation changed (created/updated/paused/resumed/ran/removed). */
export interface WsAutomationChanged {
  kind: 'automation-changed'
  action: 'upsert' | 'removed'
  id: string
  automation?: import('./automation.js').AutomationView
  now: number
}

/** A run-history entry changed for one automation; clients with an open
 *  history view refetch GET /api/automations/:id/runs. */
export interface WsAutomationRunUpdated {
  kind: 'automation-run-updated'
  automationId: string
  run: number
  now: number
}

/** Live SDK message. Durable transcript messages carry `seq` + `generation`
 *  (the seq-window protocol); the server omits both on ephemeral / synthetic
 *  frames (stream events, thinking tokens, pump errors), which the client
 *  appends through the legacy ordered-log path. */
export interface WsMessage<Msg> {
  kind: 'message'
  sessionId: string
  message: Msg
  /** Transcript seq of the message — the server-authoritative position in
   *  the session's seq space (append-stable, tombstone-preserving). */
  seq: number
  /** Seq-space generation the message's seq belongs to. */
  generation: number
  /** Stable occurrence identity (spec §5.2) — lets UUID-less live rows and
   *  plugin anchors re-resolve after an ordered rebuild. Optional for backward
   *  compatibility with pre-rebase servers. */
  occurrenceId?: string
  /** Occurrence frame kind (user/assistant/system subtype/compact). */
  frameKind?: string
}
/** Sent immediately after a successful `subscribe-result` (ok:true): the
 *  current state of the session's transcript seq space. The client (P2)
 *  uses it as the cursor anchor for seq-window paging and hole detection —
 *  everything with seq < headSeq is either on screen, paged, or evicted.
 *  Absent when the session has no seq store yet (never ingested / never
 *  read): a client treats "no attached" as "seq unknown, uuid semantics
 *  only". */
export interface WsAttached {
  kind: 'attached'
  sessionId: string
  /** Seq-space generation (bumped by /clear's reset). */
  generation: number
  /** Next seq the server will allocate — the exclusive upper bound of the
   *  assigned space. */
  headSeq: number
  /** Durable epochs (spec §8.3) — let a reconnecting client invalidate search
   *  / lifecycle state even when generation/headSeq are unchanged. Optional for
   *  backward compatibility. */
  tombstoneEpoch?: number
  lifecycleEpoch?: number
  rebaseEpoch?: number
  clearEpoch?: number
  /** Newest committed clear/compact/recovery generation (spec §8.3). On a
   *  generation-change reconnect, above the client's local floor means a clear
   *  was missed (full reset, wipe intent); at/below it means a pure ordered-
   *  rebuild (rebase, preserve intent). Optional for pre-journal servers. */
  lastFullResetGeneration?: number
  /** Why the client must reset: a missed ordered-rebuild vs a missed clear. */
  reason?: 'ordered-rebuild' | 'clear'
}

/** Ordered-rebuild reset signal (spec §8.3): a control envelope on the PRIMARY
 *  message queue (NOT wrapped as `kind:'message'`), ordered before any
 *  new-generation frame. The client resets its seq window to `generation` and
 *  reconciles pending input against the new projection. `lastFullResetGeneration`
 *  lets the client detect a missed clear/compact that must force a full reset
 *  even if this rebase frame arrives before the independent clear notification. */
export interface WsTranscriptRebased {
  kind: 'transcript-rebased'
  sessionId: string
  reason: 'ordered-rebuild'
  generation: number
  headSeq: number
  lastFullResetGeneration?: number
  rebaseEpoch?: number
  clearEpoch?: number
}
/** Why a pending transcript rebuild cannot quiesce yet (spec §8.1). Mirrors
 *  the manager's `quiesceEligible` predicate: executing turn/tool/send/exec
 *  work (`turn`), active/waiting background tasks (`background-task`), an
 *  accepted plugin invocation (`plugin-invocation`), or an attached browser
 *  subscriber that lacks ordered-rebase capability (`client-upgrade`). */
export type RebuildBlocker = 'background-task' | 'plugin-invocation' | 'turn' | 'client-upgrade'

/** Actionable rebuild-waiting status (spec §8.1): a rebuild-pending operation
 *  is durably admitted but a long-term blocker keeps the session from
 *  quiescing, so the server reports the blockers instead of letting the UI
 *  spin forever. Rides the PRIMARY message queue (like `transcript-rebased`),
 *  never the history ring. Re-emitted on each lifecycle re-evaluation that
 *  still finds the rebuild blocked; an EMPTY `blockers` array clears the
 *  status (the rebuild fired, was deferred/aborted, or its pending payload
 *  entered a committed generation). The client renders task-stop / Retry /
 *  defer actions while `blockers` is non-empty. */
export interface WsRebuildWaiting {
  kind: 'rebuild-waiting'
  sessionId: string
  blockers: RebuildBlocker[]
  /** Number of rebuild-pending operations awaiting their committed generation. */
  pendingOperationCount: number
}

/** Server-authoritative eviction notice: the named seqs were tombstoned in
 *  the session's transcript seq store (refusal-fallback retraction or a
 *  resolved user dialog's retracted uuids). Complements the uuid-based
 *  eviction the client already performs from `model_refusal_fallback` /
 *  `dialog-resolved` frames: a client tracking seq (P2 seq-window store)
 *  evicts by position instead of by uuid. Idempotent — re-tombstoning the
 *  same uuids produces no frame (empty seq lists are never broadcast). */
export interface WsMessagesEvicted {
  kind: 'messages-evicted'
  sessionId: string
  /** The tombstoned seqs (uuids with no seq mapping are silently ignored). */
  seqs: number[]
  /** Seq-space generation the seqs belong to. */
  generation: number
}
/** New tool-permission request. */
export interface WsPermissionRequest<Perm> {
  kind: 'permission-request'
  sessionId: string
  payload: Perm
}
/** Canonical shape for a permission decision summary. Both server
 *  (PermissionDecisionSummary) and client use this as the Decision
 *  type parameter. Defined here to avoid cross-importing between
 *  server/ and src/. */
export interface PermissionDecision {
  behavior: 'allow' | 'deny'
  persisted: boolean
  message?: string
  questionResolution?: 'clarified'
  /** Plan-review outcome, present only for a resolved `plan-review` pending.
   *  The client maps it to the plan card's status (approved / revising /
   *  dismissed) without having to parse the deny message. */
  planReview?: 'approve' | 'revise' | 'dismiss'
}

/** Existing request was resolved (by this tab or another). */
export interface WsPermissionResolved<Decision> {
  kind: 'permission-resolved'
  sessionId: string
  id: string
  decision: Decision
}

/** New MCP elicitation (auth) request — an MCP server needs user input
 *  (OAuth URL authorization or form fields) before its connection can
 *  complete. Mirrors the permission-request frame; payload types come from
 *  shared/elicitation.ts (browser-safe), so these frames take no generic
 *  parameters. */
export interface WsElicitationRequest {
  kind: 'elicitation-request'
  sessionId: string
  payload: ElicitationRequestUi
}

/** An elicitation request was resolved (by this tab or another). The
 *  decision shape is ElicitationDecision, shared verbatim with the SDK. */
export interface WsElicitationResolved {
  kind: 'elicitation-resolved'
  sessionId: string
  id: string
  decision: ElicitationDecision
}

/** New user dialog (blocking CLI prompt, e.g. refusal fallback). Mirrors the
 *  elicitation frames; payload types come from shared/user-dialog.ts
 *  (browser-safe), so these frames take no generic parameters. */
export interface WsDialogRequest {
  kind: 'dialog-request'
  sessionId: string
  payload: UserDialogRequestUi
}

/** A user dialog was resolved (by this tab or another). `decision` mirrors
 *  the SDK's UserDialogResult. `retractedMessageUuids` (from the dialog's
 *  payload) rides along so every tab evicts the refused leg's already-
 *  streamed partial messages on resolution — the CLI's contract is evict on
 *  ANY resolution, never on receipt. */
export interface WsDialogResolved {
  kind: 'dialog-resolved'
  sessionId: string
  id: string
  decision: UserDialogDecision
  retractedMessageUuids?: string[]
  /** Seq-space generation the resolution (and its retractions) belong to.
   *  A client that adopted a different generation drops the whole frame —
   *  a stale resolution must not evict same-uuid new-generation rows
   *  (spec §8.3). Optional for pre-rebase servers. */
  generation?: number
}

/** Whole-log session statistics pushed from the server (seeded on subscribe,
 *  re-pushed whenever a step, tool result, or turn settles). */
export interface WsSessionStats {
  kind: 'session-stats'
  sessionId: string
  stats: SessionStats
}

/** Fresh context-usage snapshot pushed from the server. Shape is
 *  deliberately `unknown` — the frontend treats it as opaque JSON. */
export interface WsContextUsage {
  kind: 'context-usage'
  sessionId: string
  usage: unknown
}

/** Predicted next user prompt pushed after each turn when the SDK's
 *  `promptSuggestions` option is enabled. Ephemeral — not persisted in
 *  the history ring; reconnects do not replay stale suggestions.
 *
 *  `suggestion` is always the first candidate. `suggestions` carries the
 *  whole batch (best first, up to three) only when the fork offered more than
 *  one, so a single answer's frame stays byte-identical. */
export interface WsPromptSuggestion {
  kind: 'prompt-suggestion'
  sessionId: string
  suggestion: string
  suggestions?: string[]
}

/** Full snapshot of a session's background-task list, pushed on the
 *  dedicated `tasks` channel whenever the server's folded task state
 *  changes (task_started / task_updated / task_progress /
 *  task_notification). Full snapshot rather than incremental patches: ordinary
 *  task lists are small, snapshots are idempotent, and the subscribe-time
 *  snapshot doubles as the reconnect seed. Extreme aggregate metadata uses
 *  `tasks-snapshot-chunk` instead of dropping identity or live task state.
 *  Ephemeral like prompt-suggestion — task events never enter the history ring. */
export interface WsHello {
  kind: 'hello'
  capabilities: string[]
}

export interface WsTasksSnapshot {
  kind: 'tasks-snapshot'
  sessionId: string
  tasks: import('./tasks.js').TaskRecordUi[]
}

/** Serialized-json chunks for an unusually large roster. Chunks of one
 *  baseline are joined and parsed only after all pieces arrive, so clients
 *  never apply a partial task list and identity fields need no truncation. */
export interface WsTasksSnapshotChunk {
  kind: 'tasks-snapshot-chunk'
  sessionId: string
  baselineId: string
  chunk: number
  totalChunks: number
  data: string
}

/** Full git-state snapshot for one work tree, pushed after any
 *  filesystem-mutating event (Claude tool runs, user write routes).
 *  Replaces the old signal-only git-status-changed frame: the payload IS
 *  the fresh state, so clients apply it directly with zero refetch.
 *  `repoRoot` is the fan-out group key (spawn-captured work-tree top
 *  level, falling back to cwd for non-repo sessions); subscribers whose
 *  session shares that key receive the frame. `sessionId` is the
 *  trigger — clients must not route on it. Frames are idempotent and
 *  droppable: losing one self-heals on the next mutation. */
export interface WsGitSnapshot {
  kind: 'git-snapshot'
  sessionId: string
  cwd: string
  repoRoot: string
  status: GitStatusResponse
  branches: GitBranch[]
  stashes: GitStashEntry[]
}

/** Full derived TaskCreate/TaskUpdate checklist snapshot for one session,
 *  pushed when a Task* tool_result lands or a genuine user message moves
 *  the stale boundary. The payload IS the state (transcript-derived) —
 *  idempotent and droppable; a lost frame self-heals on the next trigger.
 *  `rev` counts folded Task* events (monotone per session); clients drop
 *  regressing frames. Seeded to fresh subscribers. */
export interface WsTasklistSnapshot {
  kind: 'tasklist-snapshot'
  sessionId: string
  rev: number
  tasks: import('./task-list.js').TasklistSnapshotTask[]
}

/** Complete Agent Team snapshot for one root (task board + bounded message
 *  log + enabled flag; `failure` when the on-disk store is corrupt). The
 *  payload IS the state — idempotent and droppable; `rev` is monotonic per
 *  team. Seed frame + every mutation push ride the same shape. Members are
 *  joined from the global session list via `SessionInfo.team`. */
export interface WsTeamSnapshot extends TeamSnapshot {
  kind: 'team-snapshot'
}

/** Signal frame: "the SDK just read this user message off the input
 *  queue". Fires the moment a queued turn is actually consumed (begins
 *  processing), as opposed to when it was accepted over HTTP. The client
 *  flips the corresponding message bubble from "queued" to "consumed".
 *
 *  This is a live-only convenience: the durable truth is the `consumedAt`
 *  field stamped onto the ring entry itself, which any fresh transcript read
 *  (seq-window page) already carries. A client that misses this frame (slow
 *  tab, drop) self-heals on the next page read. */
export interface WsMessageConsumed {
  kind: 'message-consumed'
  sessionId: string
  /** UUID of the user message that was consumed. */
  uuid: string
  /** Epoch ms the SDK read it off the queue. */
  consumedAt: number
  /** Seq-space generation the consumed prompt belongs to (spec §8.3):
   *  stale-generation frames are dropped whole. Optional for pre-rebase
   *  servers. */
  generation?: number
}

/** Queued user messages were withdrawn from the input queue — the client
 *  interrupted with `cancelQueued` ("stop means stop everything"), or cancelled
 *  ONE queued prompt via `POST /sessions/:id/messages/:messageUuid/withdraw`.
 *  In the interrupt case the server dropped its host-side input queue and
 *  asked the CLI (SDK interrupt_cancel_queued_v1) to cancel what it had
 *  already taken; a single-message withdrawal removes exactly the named
 *  unconsumed prompt without touching the in-flight turn. The named messages
 *  are removed server-side from the replay ring; live tabs evict the matching
 *  bubbles immediately. May include CLI-internal uuids the tab never sent
 *  (cron triggers, auto-resume continuations) — the client's eviction lookup
 *  simply finds nothing for those.
 *
 *  Unlike `message-consumed` this frame has NO replay mirror — the durable
 *  truth is the ring removal, and replay can never re-send what isn't in it,
 *  so an absent frame could never be healed by comparing against replay. The
 *  server instead remembers the session's withdrawal window (capped) and
 *  seeds every NEW message-status subscriber with one synthetic frame
 *  carrying it, so a tab that was disconnected during the stop evicts its
 *  bubbles on reconnect. Rides the same per-session input-queue-status
 *  channel as `message-consumed`. */
export interface WsMessagesWithdrawn {
  kind: 'messages-withdrawn'
  sessionId: string
  /** Server-minted uuids of the withdrawn user messages (plus any
   *  CLI-internal uuids reported cancelled by the interrupt receipt). */
  uuids: string[]
  /** Seq-space generation the withdrawn prompts belong to (spec §8.3):
   *  stale-generation frames are dropped whole. Optional for pre-rebase
   *  servers. */
  generation?: number
}

/** A steered message's delivery-state transition (spec §7). 'injecting'
 *  needs no frame — the `steeredAt` stamp on the initial broadcast IS it.
 *  The durable half is the ring entry's `injectedAt` / `requeuedAt` stamps,
 *  so a reconnecting tab self-heals via replay; live tabs flip the bubble
 *  chip on this frame. Rides the same per-session input-queue-status channel
 *  as `message-consumed` / `messages-withdrawn`. */
export interface WsMessageSteered {
  kind: 'message-steered'
  sessionId: string
  /** UUID of the steered user message. */
  uuid: string
  /** 'injected' — a tool-hook boundary delivered it into the current turn
   *  (ring entry stamped injectedAt). 'requeued' — the turn ended with it
   *  undelivered and it was re-routed to the SDK input queue as a normal
   *  next-turn prompt (ring entry stamped requeuedAt). */
  state: 'injected' | 'requeued'
  /** Seq-space generation the steered prompt belongs to (spec §8.3):
   *  stale-generation frames are dropped whole. Optional for pre-rebase
   *  servers. */
  generation?: number
}

/** A mid-turn root prompt was accepted but NOT yet published to the seq space
 *  (spec §8.1 queued-not-published). It is durably committed and will be
 *  materialized — seq allocation + ring append + the normal `message`
 *  broadcast — at the prior turn's terminal, in dispatch order. The sending
 *  tab already shows its optimistic placeholder; this frame tells OTHER
 *  attached tabs a prompt is pending WITHOUT allocating a seq or touching the
 *  ring. NO seq: the prompt enters the seq space only at materialization, so
 *  its assistant reply can never precede it. Rides the same per-session
 *  input-queue-status channel as `message-consumed` / `message-steered`. */
export interface WsMessageQueued {
  kind: 'message-queued'
  sessionId: string
  /** Server-minted uuid of the queued prompt (matches the later `message`). */
  uuid: string
  /** The public wire payload that will be published at materialization. */
  message: unknown
  /** Client-supplied idempotency key, echoed for the sending tab's dedup. */
  clientOperationId?: string
  /** Seq-space generation at queue time (spec §8.3): stale-generation frames
   *  are dropped whole. Optional for pre-rebase servers. */
  generation?: number
}

/** Per-session recap state mutation (pending / ready / error / cleared).
 *  Carries the full SessionRecap shape (or undefined to mean "cleared by
 *  invalidate"). The same shape rides on SessionInfo for full session
 *  updates; this dedicated frame exists so live tabs see the lifecycle
 *  transitions (pending → ready) without the server having to fan out a
 *  whole SessionInfo object on every recap step.
 *
 *  Recap is parameterised because the browser uses an inline copy of the
 *  SessionRecap shape (no SDK dependency); the server pulls it through
 *  shared/session-info. */
export interface WsSessionRecapUpdate<Recap> {
  kind: 'session-recap-update'
  sessionId: string
  /** Undefined means the recap was invalidated (e.g. a new turn arrived). */
  recap?: Recap
}

/** Signal-only frame: "this session's context was cleared (via /clear)
 *  and the server has confirmed it by truncating its history ring".
 *  Fired only after the SDK emits the post-clear `init` message, never
 *  on the bare `/clear` send. The server intentionally packs no payload
 *  beyond the sessionId — the client responds by resetting its transcript
 *  store and dropping its local cache. Because the server already
 *  truncated `history`, any subsequent replay/reconnect is already empty,
 *  so the reset stays consistent across tabs and refreshes. */
export interface WsSessionCleared {
  kind: 'session-cleared'
  sessionId: string
  /** The server's authoritative post-reset generation (spec §8.3). The client
   *  arms its stale-page floor from this rather than guessing local+1, so a
   *  stale local generation cannot accept pre-reset content. Optional for
   *  pre-journal servers. */
  clearedGeneration?: number
}


/** Full slash-command list changed inside a running session. The SDK emits
 *  this after dynamic skill/command discovery or reload; clients should
 *  replace their cached command list for the session with this payload. */
export interface WsCommandsChanged<Command> {
  kind: 'commands-changed'
  sessionId: string
  commands: Command[]
}

export interface WsHookRunEvent<HookEvent> {
  kind: 'hook-run'
  sessionId: string
  event: HookEvent
}

import type { AppPluginClientInfo } from './app-plugins/runtime-state.js'
import type { ResolvedPluginContributions } from './app-plugins/contributions.js'
import type { StatGridPayload } from './app-plugins/widget.js'
import type { ConnectorAccountClientEntry } from './app-plugins/connector-account.js'
import type { SessionBadgeRef } from './app-plugins/session-badges.js'
import type { ElicitationRequestUi, ElicitationDecision } from './elicitation.js'
import type { UserDialogRequestUi, UserDialogDecision } from './user-dialog.js'

/** Heartbeat reply. */
export interface WsPong {
  kind: 'pong'
  nonce?: number
}

/** A server-generated error response for a specific inbound frame
 *  (e.g. subscribed to an unknown session). The client can surface this
 *  without tearing down the connection. */
export interface WsError {
  kind: 'error'
  message: string
  /** Best-effort echo of the sessionId involved, when applicable. */
  sessionId?: string
  /** Echo of the task a task-output error concerns. A pane filters on it so
   *  an unrelated session error never lands in its note slot. */
  taskId?: string
  /** Machine cause of a task-output subscription refusal. The pane maps it to
   *  a localized note and drives its spool/result fallback. */
  reason?: TaskOutputStreamUnavailableReason
}

/** The server's answer to one client `subscribe` frame — the STATE of the
 *  per-session channel, as opposed to the prose `error` frame.
 *
 *  A subscription is per-connection, and only the server knows whether this
 *  connection holds a live channel for a session. Without this frame the
 *  client had to infer it from ambient signals, and every inference was a
 *  guess: the positive ones were indistinguishable from noise while `error`
 *  is emitted for unrelated failures too, and the negative ones
 *  (`session-update` / `session-removed`) are connection-agnostic global
 *  broadcasts. The inference that mattered is the one that stranded a resumed
 *  session: a refused subscribe still counted a holder, so the panel's
 *  `<Chat>` — which mounts only AFTER the resume lands — had its subscribe
 *  suppressed as a duplicate and the server was never asked for the channel.
 *
 *  Exactly one of these is sent per accepted `subscribe` frame on a live
 *  socket, so a client never has to guess whether it will be served (the one
 *  exception is a socket that closes mid-handshake — the client's own close
 *  handling discards its state, so nothing is owed):
 *   • `served`       — the channel was established by this frame (the
 *                      `attached` handshake follows it).
 *   • `already-live` — a channel was already up, and the caller's listener
 *                      was re-attached (pending requests re-broadcast — a
 *                      listener may have attached after the original one).
 *                      Answered with `ok:false` when the manager can no
 *                      longer serve the session, so it never claims what it
 *                      did not deliver.
 *   • `starting`     — an attempt is already in flight; its own outcome
 *                      follows.
 *   • `refused`      — nothing was established (a sleeping / unknown session
 *                      is not woken by a subscribe). Rides with the `error`
 *                      frame the panel's error band renders.
 *   • `closed`       — a channel this connection held has ended, or a
 *                      duplicate subscribe found nothing left to serve (the
 *                      session was unloaded / put to sleep / terminated). */
export interface WsSubscribeResult {
  kind: 'subscribe-result'
  sessionId: string
  /** True when a channel for this session is live on THIS connection now. */
  ok: boolean
  reason: WsSubscribeResultReason
}

export type WsSubscribeResultReason =
  | 'served'
  | 'already-live'
  | 'starting'
  | 'refused'
  | 'closed'

/** One ephemeral `stream_event` in a `stream-events` batch (capability
 *  `streamEventsV1`). Carries only the fields the live-turn reducer needs:
 *  scope parent, envelope uuid (turnId seed), timestamp and the raw SSE event
 *  payload — never a durable transcript message. */
export interface WsStreamEventItem {
  parent_tool_use_id?: string | null
  uuid?: string
  receivedAt?: number
  event: unknown
}

/** Batched live-only streaming deltas for one session (server → client).
 *  Ephemeral: no seq/generation, never enters the history ring or replay.
 *  Items preserve arrival order across scopes; a durable frame on the same
 *  session channel is always sent after the pending batch it supersedes. */
export interface WsStreamEvents {
  kind: 'stream-events'
  sessionId: string
  items: WsStreamEventItem[]
}

/** A cached widget payload replayed inside the app-plugin snapshot so a
 *  freshly-connected tab can render widgets that were pushed before it
 *  connected (the `app-plugin-event` frame itself is a one-shot broadcast). */
export interface WsWidgetPayload {
  pluginId: string
  widgetId: string
  payload: StatGridPayload
}

/** Initial App Plugin list snapshot + subsequent updates. Emitted on WS
 *  connect (so a fresh tab hydrates without a separate REST round-trip) and
 *  whenever the full plugin set changes wholesale. Clients replace their
 *  entire plugin map. The payload types are SDK-agnostic (defined in
 *  shared/app-plugins/), so unlike session/permission frames these take no
 *  generic parameters. */
export interface WsAppPluginsSnapshot {
  kind: 'app-plugins-snapshot'
  plugins: AppPluginClientInfo[]
  /** Latest payload per widget, replayed so widgets render on first mount. */
  widgetPayloads: WsWidgetPayload[]
}
export interface WsAppPluginStateChanged {
  kind: 'app-plugin-state-changed'
  plugin: AppPluginClientInfo
}
export interface WsAppPluginContributionsChanged {
  kind: 'app-plugin-contributions-changed'
  pluginId: string
  contributions: ResolvedPluginContributions
}
/** A plugin-pushed widget payload (e.g. stat-grid data from a background
 *  plugin). Narrow by design — carries only pluginId, widgetId, and a
 *  typed payload; no generic message bus. */
export interface WsAppPluginEvent {
  kind: 'app-plugin-event'
  pluginId: string
  widgetId: string
  payload: StatGridPayload
}
/** Latest state snapshot for one declared plugin panel in one session. */
export interface WsAppPluginPanelState {
  kind: 'app-plugin-panel-state'
  pluginId: string
  panelId: string
  sessionId: string
  revision: number
  state: unknown
}
/** One validated, bounded RPC contract event (no history/replay). */
export interface WsAppPluginRpcEvent {
  kind: 'app-plugin-rpc-event'
  pluginId: string
  rpcId: string
  event: string
  sessionId?: string
  data: unknown
}

/** Initial connector-account list snapshot: emitted on WS connect and after
 *  an account removal (clients replace their whole map). */
export interface WsConnectorAccountsSnapshot {
  kind: 'connector-accounts-snapshot'
  accounts: ConnectorAccountClientEntry[]
}

/** One connector account changed (state, buttons, operation progress/result).
 *  Clients upsert the entry by key. */
export interface WsConnectorAccountChanged {
  kind: 'connector-account-changed'
  account: ConnectorAccountClientEntry
}

/** Initial session-badge snapshot: emitted on WS connect so a fresh tab
 *  hydrates without a REST round-trip. Clients replace their whole badge map.
 *  Badge metadata (title/icon/order) resolves from the plugin's contributions. */
export interface WsSessionBadgesSnapshot {
  kind: 'session-badges-snapshot'
  badges: SessionBadgeRef[]
}

/** One (plugin, badge, session) membership change. */
export interface WsSessionBadgeChanged {
  kind: 'session-badge-changed'
  badge: SessionBadgeRef
  present: boolean
}

/** Dev-only `appdebug` client-debug request: the host process asks the
 *  connected browser tabs to run one DOM debug op (see
 *  shared/client-debug.ts). Broadcast to ALL tabs on the global channel;
 *  the first tab to POST /client-debug/:id/answer wins, so a tab must
 *  answer even on failure. Ephemeral — no pending state survives a
 *  disconnect; the host's broker times out unanswered requests. */
export interface WsClientDebugRequest {
  kind: 'client-debug-request'
  /** Server-minted correlation id — the answer route's `:id` parameter. */
  id: string
  op: import('./client-debug.js').ClientDebugOp
  /** Op-specific params; opaque to the transport, validated by the
   *  browser executor. */
  params: Record<string, unknown>
}

/** One batch of a subagent's on-disk transcript frames (server → client).
 *  `reset: true` is a FULL snapshot — the client must replace its store
 *  contents (`REPLAY_REPLACE`); `reset: false` is an append-only
 *  increment (apply each frame via `MESSAGE`). Emitted once on subscribe
 *  (snapshot) and then on fs.watch-detected growth of the underlying
 *  `subagents/agent-<id>.jsonl`. */
export interface WsSubagentTranscript {
  kind: 'subagent-transcript'
  sessionId: string
  agentId: string
  reset: boolean
  /** Normalized wire frames (`history-reader.normalize()` shape), ready
   *  for the client reducer. */
  frames: unknown[]
}

/** One item of a background run's live tail (server → client). The item carries
 *  the subscription's `sessionId`/`taskId` (shared/TaskOutputDelta omits them).
 *  `reset: true` replaces the client's tail; `closed: true` is the final item
 *  (the run ended — the text stays, the live indicator stops). `chunks` are
 *  absolute-offset spans on one run-level byte axis shared by both channels. */
export interface WsTaskOutput extends TaskOutputDelta {
  kind: 'task-output'
  sessionId: string
  taskId: string
}

/** Full terminal seed, sent on subscribe, as the direct answer to
 *  `terminal-create`, and on resync: the serialized headless screen plus the
 *  generation, seq, and state it reflects. `snapshot.terminalId` is a fresh
 *  uuid per spawn — clients drop frames from a dead generation. */
export interface WsTerminalSnapshot {
  kind: 'terminal-snapshot'
  sessionId: string
  snapshot: TerminalSnapshot
}

/** One raw PTY output chunk. `seq` is monotonic per generation; a viewer
 *  that detects a gap requests a `terminal-resync` rather than guessing.
 *  Ephemeral — never enters the history ring or the message channel. */
export interface WsTerminalOutput {
  kind: 'terminal-output'
  sessionId: string
  terminalId: string
  seq: number
  data: string
}

/** Terminal lifecycle transition (spawn / exit / close / server-side
 *  dispose), carrying the full post-transition state. */
export interface WsTerminalState {
  kind: 'terminal-state'
  sessionId: string
  terminalId: string
  state: TerminalState
}

/** A terminal control failure (stale generation, unsupported host, unknown
 *  session, channel teardown) — scoped to the terminal overlay, NOT the
 *  transcript. Deliberately a distinct kind from the prose `error` frame:
 *  the session synchronizer owns `error` (it renders the persistent chat
 *  error bar), while terminal control errors are transient terminal-local
 *  notices that the synchronizer ignores. */
export interface WsTerminalError {
  kind: 'terminal-error'
  sessionId: string
  message: string
}

export type WsServerFrame<Session, Msg, Perm, Decision, Recap, Command = never, HookEvent = never> =
  | WsSessionsSnapshot<Session>
  | WsSessionUpdate<Session>
  | WsSessionCreated<Session>
  | WsSessionRemoved
  | WsSettingsChanged
  | WsGlobalPermissionRequest<Perm>
  | WsCliNotification
  | WsUpdateInfo
  | WsAutomationsSnapshot
  | WsAutomationChanged
  | WsAutomationRunUpdated
  | WsSubscribeResult
  | WsMessage<Msg>
  | WsStreamEvents
  | WsPermissionRequest<Perm>
  | WsPermissionResolved<Decision>
  | WsElicitationRequest
  | WsElicitationResolved
  | WsDialogRequest
  | WsDialogResolved
  | WsContextUsage
  | WsSessionStats
  | WsPromptSuggestion
  | WsTasksSnapshot
  | WsTasksSnapshotChunk
  | WsGitSnapshot
  | WsTasklistSnapshot
  | WsTeamSnapshot
  | WsMessageConsumed
  | WsTurnChanges
  | WsMessagesWithdrawn
  | WsAttached
  | WsTranscriptRebased
  | WsRebuildWaiting
  | WsMessageSteered
  | WsMessageQueued
  | WsMessagesEvicted
  | WsSessionRecapUpdate<Recap>
  | WsSessionCleared
  | WsCommandsChanged<Command>
  | WsHookRunEvent<HookEvent>
  | WsAppPluginsSnapshot
  | WsAppPluginStateChanged
  | WsAppPluginContributionsChanged
  | WsAppPluginEvent
  | WsAppPluginPanelState
  | WsAppPluginRpcEvent
  | WsConnectorAccountsSnapshot
  | WsConnectorAccountChanged
  | WsSessionBadgesSnapshot
  | WsSessionBadgeChanged
  | WsSubagentTranscript
  | WsTaskOutput
  | WsTerminalSnapshot
  | WsTerminalOutput
  | WsTerminalState
  | WsTerminalError
  | WsClientDebugRequest
  | WsPong
  | WsError

/** WebSocket endpoint mounted on the Hono HTTP server. Kept as a
 *  constant so tests and tools all refer to the same path. */
export const WS_PATH = '/api/ws'

/** Client capability advertisement (hello.capabilities): the tab consumes
 *  `stream-events` batch frames. Absent = server keeps the legacy per-event
 *  `message` framing for that connection. */
export const WS_CAPABILITY_STREAM_EVENTS = 'streamEventsV1'

/** Transcript-mutation admission refusal (spec §8.1): a rebuild-pending
 *  operation is durably persisted but has not entered a committed generation
 *  yet, so send / scheduled-send fire / fork / discard
 *  answer HttpError(409, REBUILD_REQUIRED). NOT a persistence failure — the
 *  scheduled-send ticker defers due sends (retried in order once admission
 *  restores) instead of failing them, and Retry must not re-execute the
 *  handed-off operation in a loop. Shared by the manager (throws it), the
 *  ticker (matches it) and the client's recovery UX. */
export const REBUILD_REQUIRED = 'REBUILD_REQUIRED'
