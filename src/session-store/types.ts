import type { PermissionRequest, SdkMessage, TaskRecordUi } from '../types'
import type { RebuildBlocker } from '../../shared/ws-protocol'
import type { ContextUsage } from '../types/context-usage'
import type { QuestionAnswerEntry } from '../utils/question-answers'
import { emptyWindow, type WindowState } from './seq-window'
import type { DraftState, ThinkingDraftState, FrozenDraft } from './draft-state'
import type { SessionOutlineSnapshot } from '../../shared/session-outline'
import type { OutlineLiveRow } from './outline'

export interface TranscriptItem {
  id: string
  msg: SdkMessage
  /** Canonical plain-text view of the message — markdown syntax
   *  stripped, block boundaries collapsed to single newlines.  This
   *  is the SSOT for in-session search: both the match counter
   *  (Chat.tsx) and the highlight renderer (rehype-highlight.ts in
   *  src/search/) agree because they derive their views from this
   *  same canonicalisation pipeline.  Null when the message has no
   *  text content (e.g. tool-result-only frames). */
  plainText: string | null
  isCompactSummary: boolean
  hiddenByDefault: boolean
  /** Wall-clock ms when the message was first observed (server-stamped via
   *  SdkMessage.receivedAt, or Date.now() for optimistic local sends).
   *  Disk-restored history carries it too (the CLI JSONL's ISO timestamp,
   *  normalized to epoch ms). Undefined only for drafts, pre-ack optimistic
   *  bubbles, and old/corrupt disk lines without a parseable timestamp — the
   *  card-hover timestamp is disabled in that case. */
  receivedAt?: number
  /** Original optimistic id preserved across the REST ack re-key. */
  optimisticSourceId?: string
  /** True for optimistic placeholders that haven't been replaced by the
   *  server-side broadcast yet — drives the "sending" spinner on the user
   *  bubble. Cleared automatically when the broadcast lands and the
   *  reducer swaps in the real TranscriptItem (which has no `sending`). */
  sending?: boolean
  /** Delivery state of a top-level user turn relative to the SDK input
   *  queue. Undefined for non-user messages, optimistic placeholders, and
   *  disk-restored history (no server timestamps to reason about).
   *   - 'queued'   — server accepted it (receivedAt set) but the SDK hasn't
   *                  read it off the queue yet (no consumedAt). It's waiting
   *                  behind an in-flight turn.
   *   - 'consumed' — the SDK has read it (consumedAt set); the turn is being
   *                  processed.
   *   - 'injecting' — mid-run steering: the message was accepted into the
   *                  supplement queue (steeredAt set, no terminal stamp) and
   *                  is waiting for the next tool-hook boundary.
   *   - 'injected' — a hook boundary delivered it into the current turn
   *                  (injectedAt set).
   *  Derived purely from the message's receivedAt/consumedAt in
   *  toTranscriptItem so it stays correct across replay without extra state. */
  deliveryStatus?: 'queued' | 'consumed' | 'injecting' | 'injected'
  /** Stamped at optimistic insert when a turn was already running: the send
   *  cannot be consumed synchronously, so its `sending` placeholder waits in
   *  the composer dock instead of flashing in the transcript for the POST
   *  round-trip. Idle sends leave it unset (instant bubble). */
  sentMidTurn?: boolean
}

export type SubagentStatus = 'running' | 'background' | 'pending' | 'dismissed' | 'done' | 'rejected' | 'interrupted'

/** Lifecycle status of a single tool call a subagent ran internally. Simpler
 *  than SubagentStatus (a raw tool has no async/pending/dismissed states):
 *  'running' until its tool_result lands, then 'success' / 'error'. Mirrors
 *  the generic `ToolStatus` values so SubagentCard's child rows can reuse the
 *  same status styling. */
export type SubagentChildStatus = 'running' | 'success' | 'error'

/** One tool call executed INSIDE a subagent (Bash / Read / Grep / Edit / …),
 *  indexed per-parent so SubagentCard can select current activity without
 *  re-scanning the transcript. The subagent analogue of a single row in
 *  WorkflowRecord.childAgents, but for the subagent's OWN internal tool
 *  calls rather than nested sub-subagents.
 *
 *  Populated incrementally in the reducer (updateIndexesMirror): the tool_use
 *  block in a child frame (parent_tool_use_id === the subagent id) seeds a
 *  `running` row; the matching tool_result flips it to success/error and
 *  captures the result payload. The turn-end sweep flips any still-`running`
 *  row to `error` (the parent turn ended without a result). */
export interface SubagentChildCall {
  toolUseId: string
  /** Tool name, e.g. 'Bash', 'Read', 'Grep'. Shown mono in the row. */
  toolName: string
  /** Short one-line argument preview (command / file path / pattern),
   *  derived from the tool_use input. Empty when no sensible summary exists. */
  argSummary: string
  status: SubagentChildStatus
  startedAt?: number
  endedAt?: number
  /** Captured tool_result payload retained with the child lifecycle record.
   *  Detail rows render through mirror.toolResults, not the compact card. */
  result?: ToolResultEntry
}

export interface ActiveSubagent {
  toolUseId: string
  label: string
  startedAt?: number
  /** Set when the matching tool_result lands. Undefined while running. */
  endedAt?: number
  /** True when endedAt was estimated from a timestampless frame. Stale-frame
   *  ordering checks only compare timestamps supplied by real frames. */
  endedAtEstimated?: boolean
  /** Lifecycle status. Drives the popover-row color and the overlay header.
   *
   *  `background` is exclusive to async/background subagents: their Agent
   *  tool_result is a launch ack (not completion), so instead of flipping to
   *  `done` they enter `background` and stay there — still listed in the
   *  WorkingBubble's subagent pill — until the real completion signal (a
   *  `<task-notification>` user injection or a `system`/`task_notification`
   *  frame carrying this record's tool_use_id) flips them to `done`.
   *
   *  `pending` is the post-turn-end form of `background`: the parent turn's
   *  `result` frame swept a still-`background` record to `pending` (NOT
   *  `interrupted`) because the async subagent is still running and its
   *  completion signal is expected to arrive later — possibly well after the
   *  parent turn ended. `pending` is INCLUDED in `getRunningSubagents` so the
   *  WorkingBubble stays mounted in its `Waiting` state; the completion branch
   *  STILL accepts it (unlike `interrupted`/`dismissed`) so a late
   *  task_notification can flip it to `done`.
   *
   *  `dismissed` is set ONLY by an explicit user action — the × in
   *  SubagentOverlay (`Chat.tsx` → `sessionCommands.dismissSubagent` →
   *  `DISMISS_SUBAGENT`). It is distinct from `interrupted`
   *  (which means the subagent was aborted/errored) so the inline
   *  SubagentCard can render a neutral "tracking dismissed" state instead of
   *  a false error. The completion branch excludes `dismissed` (the user gave
   *  up tracking), and `getRunningSubagents` excludes it (it leaves the
   *  pill). */
  status: SubagentStatus
  /** Pre-computed count of tool_use blocks within this subagent's messages.
   *  Incremented during updateIndexes so SubagentCard doesn't need to scan
   *  the full message list on every render. */
  toolCount: number
  /** The full `prompt` passed to the subagent (Agent/Task/Explore tool_use
   *  input.prompt). The SDK doesn't echo an async subagent's input prompt
   *  back as a child frame on the main stream, so SubagentOverlay — which
   *  filters by parent_tool_use_id — would otherwise have no trace of what
   *  was asked. The overlay injects this as a synthetic leading "subagent"
   *  bubble at the top of the inner conversation (skipped for sync, where
   *  the SDK already echoes the prompt as a child user frame). */
  prompt?: string
  /** Whether this subagent runs async/background (true) or synchronous
   *  (false). Written ONLY by the `TASKS_SNAPSHOT` reducer action, from the
   *  server's `TaskRecordUi.isBackgrounded` (the single authority — the input
   *  `run_in_background` flag and ack/frame-timing no longer seed it).
   *  Undefined until the first snapshot for this task arrives, and lost after
   *  a reload once the terminal task record is evicted (server cap 50).
   *  SubagentCard surfaces it as an async/sync chip. */
  isAsync?: boolean
  /** Captured tool_result payload of the subagent call itself (the Agent/
   *  Task/Explore result that lands on the MAIN thread). Used by the detail
   *  view's terminal result row and by MessageList's orphan-result suppression;
   *  the compact SubagentCard deliberately does not render it. */
  result?: ToolResultEntry
  /** Provenance of `result`. Streamed text, main-thread tool_results, and
   *  task-notification output are renderable in the detail view; 'summary' is
   *  a summary-only notification that a terminal snapshot may enrich. Legacy
   *  async main-thread metadata without an origin is not synthesized. */
  resultOrigin?: 'streamed' | 'notification' | 'summary' | 'tool_result' | 'async_metadata'
  /** The matching TaskRecordUi.taskId, joined in when a tasks-snapshot
   *  arrives carrying this record's tool_use_id. Enables the TasksPanel
   *  stop button to target this subagent. Undefined for sync subagents
   *  with no task record (or before the first snapshot). */
  taskId?: string
  /** Latest present-tense progress summary (agentProgressSummaries —
   *  task_progress.summary, ~every 30s). Refreshed by TASKS_SNAPSHOT. */
  progressSummary?: string
  /** Name of the tool the subagent most recently ran (task_progress.
   *  last_tool_name). Rendered as the secondary line on the subagent's row in
   *  the WorkingBubble pill's popover. */
  lastToolName?: string
  /** Structured list of the tool calls this subagent ran internally, in
   *  arrival order. The compact card reads only the newest active call; the
   *  complete lifecycle records remain available for detail rendering and
   *  replay. Indexed the same way WorkflowRecord.childAgents is, but keyed to
   *  this subagent's own internal tools. Optional so pre-existing
   *  ActiveSubagent literals (tests, older serialized state) stay valid; the
   *  reducer always writes an array and readers default to []. */
  childToolCalls?: SubagentChildCall[]
}

/** Lifecycle status for a Workflow orchestration. Mirrors SubagentStatus —
 *  'running' while its child agents are still spawning, 'done' when its
 *  tool_result lands without error, 'interrupted' on an errored result
 *  (a failed/aborted workflow shouldn't get a green check). 'rejected' is
 *  kept for type-parallelism but unused today (Workflows don't go through
 *  the plan-approval gate). */
export type WorkflowStatus = SubagentStatus

/** A declared phase from a Workflow script (`meta.phases[]`). `title` is the
 *  label shown in the tree; `detail` is the optional supplementary text the
 *  script author attached. Order is preserved from the script so the tree
 *  matches the author's intent. */
export interface WorkflowPhaseMeta {
  title: string
  detail?: string
}

/** A child agent spawned by a Workflow. Mirrors a sliver of ActiveSubagent
 *  (label / status / toolCount) so the phase tree can render each branch the
 *  same way SubagentCard renders a top-level subagent, plus the `phase`
 *  grouping tag (read from the child tool_use's `input.phase` or
 *  `input.opts.phase`) and `toolName` so a chip can distinguish Agent /
 *  Task / Explore / Verify etc. */
export interface WorkflowChildAgent {
  toolUseId: string
  label: string
  toolName: string
  /** Phase this child belongs to. null when the child's agent() call did not
   *  pass an explicit phase — grouped under the synthetic "(ungrouped)"
   *  bucket in the tree. */
  phase: string | null
  status: WorkflowStatus
  startedAt?: number
  endedAt?: number
  toolCount: number
  result?: ToolResultEntry
}

/** Index record for an active Workflow tool call — the Workflow analogue of
 *  ActiveSubagent. Keyed by the Workflow's tool_use_id (which is also the
 *  parent_tool_use_id of every child agent frame it spawns, so the overlay
 *  can filter its inner conversation with the SAME parentToolUseIdFilter
 *  mechanism SubagentOverlay uses).
 *
 *  The phase tree is derived two ways:
 *   - `phases`      : the DECLARED phases from input.meta.phases (title +
 *                     detail only — known up front, before any child runs).
 *                     Drives the tree skeleton.
 *   - `childAgents` : the child Agent/Task/Explore tool_use frames the
 *                     Workflow spawned, each tagged with the phase it was
 *                     assigned. Grouped under their phase to show live
 *                     progress per branch.
 *
 *  Like ActiveSubagent the record is KEPT after completion (so the overlay is
 *  reopenable from the card) and carries `result` so WorkflowCard can merge
 *  the synthesized tool_result inline. */
export interface WorkflowRecord {
  toolUseId: string
  /** Human label — parsed from the script's `meta.name`, falling back to the
   *  input `name` (named workflow), `description`/`prompt` snippet, the
   *  `scriptPath` basename, then 'Workflow'. Shown in the card title and
   *  overlay header. May be rescued from 'Workflow' to the authoritative
   *  `WorkflowOutput.workflowName` once the result lands. */
  label: string
  startedAt?: number
  endedAt?: number
  status: WorkflowStatus
  /** Declared phases parsed from the `meta` literal in `input.script`, in
   *  declaration order. May be empty if the script didn't declare any (or the
   *  literal failed to parse) — the tree then collapses to a flat child list
   *  under a synthetic "(ungrouped)" bucket. The SDK `WorkflowInput` has no
   *  `meta` field; meta lives inside the script string. */
  phases: WorkflowPhaseMeta[]
  /** Child agents spawned by this Workflow, in arrival order. Updated
   *  incrementally as child tool_use frames stream in. */
  childAgents: WorkflowChildAgent[]
  /** The Workflow's own tool_result payload (the synthesized output that
   *  lands on the MAIN thread). Set when the matching tool_result arrives, so
   *  WorkflowCard renders it inline and the orphan bubble is suppressed. */
  result?: ToolResultEntry
  /** Authoritative task type from `WorkflowOutput` (parsed at completion).
   *  `'remote_agent'` means the work dispatched to a CCR cloud session; the
   *  card then offers a `sessionUrl`. Absent until the result lands. */
  taskType?: 'local_workflow' | 'remote_agent'
  /** Cloud session URL when the workflow dispatched to CCR
   *  (`WorkflowOutput.status === 'remote_launched'`). Rendered as an
   *  "Open remote session" link on the card. */
  sessionUrl?: string
  /** Local workflow run id — the `resumeFromRunId` handle for resuming a
   *  prior Workflow invocation. Captured from `WorkflowOutput.runId`. */
  runId?: string
  /** Persisted workflow script path (from `WorkflowOutput.scriptPath`).
   *  Editable via Write/Edit; pass back as `scriptPath` to re-run without
   *  resending the script. UI affordance is a follow-up. */
  scriptPath?: string
  /** True when this workflow runs in a remote CCR session
   *  (`remote_launched` / `taskType === 'remote_agent'`) — no local sidechain
   *  children arrive; the card surfaces the cloud session link instead. */
  remote?: boolean
}

/** Lifecycle status of a Skill tool call. Mirrors WorkflowStatus (which
 *  mirrors SubagentStatus) so the record can be adapted to an ActiveSubagent
 *  when handed to SubagentOverlay. Only 'running' / 'done' / 'interrupted'
 *  occur in practice — a skill has no async/dismissible lifecycle. */
export type SkillStatus = SubagentStatus

/** Index record for a Skill tool call — keyed by the Skill's tool_use_id.
 *
 *  Exists for ONE reason: a forked skill's inner conversation arrives as
 *  frames whose `parent_tool_use_id` is this id (see SKILL_TOOL_NAME), and the
 *  main transcript renders root frames only. Without a record naming that id
 *  as a sidechain parent, every tool call and nested subagent the fork ran is
 *  dropped from the row model with no way to reach it.
 *
 *  `childCalls` is what distinguishes the two shapes at runtime, and the card
 *  branches on it:
 *   - empty    → an ordinary context-only skill (the common case). No sidechain
 *                exists, so the card renders exactly as it did before this
 *                record type was introduced: no drill-in, no counts.
 *   - non-empty → a fork. The card offers drill-in and SubagentOverlay renders
 *                the sidechain with parentToolUseIdFilter = toolUseId.
 *
 *  Kept after completion (like ActiveSubagent / WorkflowRecord) so the overlay
 *  stays reopenable once the skill's tool_result has landed. */
export interface SkillRecord {
  toolUseId: string
  /** Raw `input.skill`, namespace included (e.g. 'superpowers:brainstorming'). */
  rawName: string
  /** Bare skill name with the namespace stripped — the card's title. */
  name: string
  /** Namespace / plugin prefix, '' when the raw name carries none. */
  namespace: string
  /** Optional `input.args` string, trimmed. Undefined when absent/empty. */
  args?: string
  startedAt?: number
  endedAt?: number
  status: SkillStatus
  /** Tool calls made inside the fork's sidechain, in arrival order. Reuses
   *  SubagentChildCall (identical shape and lifecycle: seeded 'running' by the
   *  child tool_use, flipped by the matching child tool_result) so the row
   *  rendering can be shared with SubagentCard. Nested Agent/Task/Explore
   *  launches appear here too — they additionally get their OWN
   *  ActiveSubagent record, so they stay drillable from inside the overlay. */
  childCalls: SubagentChildCall[]
  /** The skill's own tool_result — lands on the thread that called it. Kept so
   *  the drill-in overlay can show the fork's final report as its closing row
   *  (ToolCard already merges it into the card itself via `toolResults`). */
  result?: ToolResultEntry
}

export type PlanStatus = 'pending' | 'approved' | 'revising' | 'dismissed'

/** Tool execution lifecycle.
 *
 *  - 'running'  — assistant emitted a tool_use block, no matching tool_result yet
 *  - 'success'  — matching tool_result arrived without an is_error flag
 *  - 'error'    — matching tool_result arrived with is_error: true (the SDK
 *                 sets this when canUseTool denies, when the tool throws,
 *                 or when the tool reports failure)
 *
 *  Used by ToolUseBlock to render a status badge in the upper-right of
 *  every tool card. PlanCard / QuestionCard / SubagentCard maintain their
 *  own (more specific) status maps because their lifecycle differs — a
 *  Plan's "approved/rejected" doesn't map cleanly to "success/error" of a
 *  generic tool, and AskUserQuestion doesn't have a meaningful "error". */
export type ToolStatus = 'running' | 'success' | 'error'

/** Captured tool_result payload, keyed by tool_use_id.
 *
 *  Lets the originating tool_use card render its result inline at the
 *  bottom of the same card (instead of as a separate "tool result"
 *  bubble further down the transcript). `content` is the raw
 *  tool_result block content (string or block array) so the shared
 *  preview/truncation logic in ToolResultDetails can format it the same
 *  way the standalone bubble used to. `isError` mirrors the SDK's
 *  is_error flag (also reflected in ToolStatus, but kept here so the
 *  result renderer doesn't need a second lookup). */
export interface ToolResultEntry {
  content: unknown
  isError: boolean
}

export type ActivePhase =
  | 'thinking'
  | 'writing'
  | { type: 'tool_use'; name: string }
  | null

/** One coalesced run of streamed text in the live turn, tagged by origin.
 *  `sidechain: true` marks subagent stream text (parent_tool_use_id set) —
 *  it never lands in the main transcript (MessageList filters on
 *  parent_tool_use_id), so finalize-time pruning must never remove it. */
export interface LiveTurnSegment {
  text: string
  sidechain: boolean
}

export interface LiveTurnState {
  turnId: string
  phase: ActivePhase
  /** Unflushed stream-event text deltas, in arrival order, origin-tagged
   *  (see LiveTurnSegment). Drained into `flushedText` by LIVE_TURN_FLUSH. */
  textChunks: LiveTurnSegment[]
  /** Unflushed stream-event THINKING deltas, origin-tagged like textChunks.
   *  Drained into `mirror.thinkingDraft` by LIVE_TURN_FLUSH (main-thread
   *  only; sidechain chunks are dropped). Never feeds flushedText /
   *  totalChars / token rate — the rate's writingStartedAt gate semantics
   *  are unchanged. See 2026-11-23-streaming-thinking-design.md §5.3. */
  thinkingChunks: LiveTurnSegment[]
  /** Block index of the main-thread thinking block currently streaming
   *  (set at its content_block_start, cleared at the matching
   *  content_block_stop — which also flips thinkingDraft.done). Null when
   *  no thinking block is in flight. */
  thinkingBlockIndex: number | null
  /** The current thinking block's stop has arrived. Carries the done signal
   *  to the flush when the stop lands BEFORE the first thinkingDraft fold
   *  (whole block inside the 80ms window); reset at the next thinking start.
   *  When thinkingDraft already exists at stop, its done flips immediately
   *  and this flag is redundant-but-consistent. */
  thinkingDone: boolean
  /** Flushed streamed text, coalesced into origin-tagged segments and joined
   *  by the store into `streamingContent` (the Side Chat's auto-scroll growth
   *  signal). Main-thread segments are pruned when their finalized assistant
   *  message lands — see pruneFinalizedLiveTurnText — so this stays bounded
   *  to in-flight text. */
  flushedText: LiveTurnSegment[]
  outputTokens?: number
  /** Output token rate in tok/s. A sliding-window rate over the most recent
   *  RATE_WINDOW_MS of samples (real output_tokens or char-estimated total),
   *  so it reflects recent output speed rather than the turn's lifetime
   *  average. Frozen while idle (no samples pushed). Null until the first
   *  real message_delta (or the char-flow fallback) lands. */
  tokenRate: number | null
  startedAt: number
  lastDeltaAt: number
  dirty: boolean
  /** Total characters received in content_block_delta events.
   *  Used to estimate token rate from character flow when message_delta
   *  events arrive too infrequently (e.g., only at turn end). Converted to
   *  tokens at 4 chars/token — see reducer for rationale. */
  totalChars: number
  /** Timestamp of last tokenRate update from character-based estimation.
   *  Throttled to avoid jitter (minimum 500ms between updates). */
  lastRateUpdate: number
  /** Timestamp when the first text content_block_start arrived.
   *  Excludes thinking phase time from rate calculation. */
  writingStartedAt: number | null
  /** Sliding-window samples: (t, cumulative token count). Both the real
   *  output_tokens and the char-estimated total feed this ring; the rate is
   *  (last.tokens - first.tokens) / (last.t - first.t) across samples within
   *  RATE_WINDOW_MS. Pruned on every push; hard cap RATE_SAMPLE_CAP. */
  samples: Array<{ t: number; tokens: number }>
  /** True once a real output_tokens sample has been recorded. Gates the
   *  char-estimate path off, and the FIRST real sample resets the window so
   *  the estimate→real switch cannot produce a level jump. */
  hasRealTokens: boolean
}

/** The agent is currently isolating work in a worktree opened by
 *  EnterWorktree and not yet closed by ExitWorktree. `name` is the
 *  worktree's name (from input.name, or the input.path basename when the
 *  agent switched to an existing one); `enterMsgId` is the message uuid
 *  that carried the Enter, so callers can anchor on the transition.
 *
 *  Owned by `types.ts` (moved here from `normalize.ts` to break the
 *  type-only `types ↔ normalize` import cycle — `types.ts` no longer
 *  imports from `normalize.ts`). The fold functions that PRODUCE this
 *  value (`getActiveWorktree` / `foldActiveWorktree` /
 *  `recomputeActiveWorktree` / `sameActiveWorktree`) still live in
 *  `normalize.ts`; `normalize.ts` re-exports the type so existing
 *  importers (`selectors.ts`) keep resolving. */
export interface ActiveWorktree {
  name: string
  enterMsgId: string
}

/** Server-authored fields. Everything here is derived purely from WS frames
 *  (replay, message, permission-*, context-usage, message-consumed, error).
 *  The client never originates writes into this layer; the reducer routes
 *  server frames into it.
 *
 *  Architectural invariant: any reducer path that handles a SERVER payload
 *  (REPLAY_REPLACE, MESSAGE, PERMISSION_*, CONTEXT_USAGE, MESSAGE_CONSUMED,
 *  ERROR) may only mutate `state.mirror`. Such paths must NEVER reconstruct
 *  `state.intent` — that's client-only territory and is preserved verbatim
 *  across every server-driven action. The split is enforced by the field
 *  partitioning here: there is no way to express "wipe pendingPlaceholders"
 *  from a `Partial<ServerMirror>`.
 *
 *  The bug this guards against: pre-refactor, REPLAY_REPLACE could fall into
 *  a `createInitialSessionState`-and-rebuild branch that incidentally zeroed
 *  `pendingUserMessageIds` (which lived alongside mirror data in a flat
 *  state). That broke the optimistic-merge for the very next user message,
 *  manifesting as the "first message stuck" symptom under StrictMode's
 *  double-mount. */
export interface ServerMirror {
  replayReady: boolean
  items: TranscriptItem[]
  messages: SdkMessage[]
  /** The session's "isolated in a worktree" state, folded from the
   *  EnterWorktree / ExitWorktree tool_use blocks in `messages`. Derived
   *  state with one invariant: it always equals
   *  `getActiveWorktree(messages)` (normalize.ts — the reference fold).
   *  Maintained by the reducer instead of being rescanned per read: the
   *  append path folds just the new message (`foldActiveWorktree`), every
   *  other path that rewrites `messages` (prepend, front-trim, evict,
   *  chronology repair, stale-copy replace) rescans with
   *  `recomputeActiveWorktree`, the consumed / steered stamp swaps rescan
   *  only when a worktree block is involved, and every mirror reset starts
   *  from `createInitialServerMirror` (null over empty messages). Both helpers reuse the previous object when the
   *  value is unchanged (a composite action whose intermediate step changed
   *  it may still land on a fresh, equal object — `useSessionActiveWorktree`
   *  dedups by value for its subscribers). The selector is an O(1) read on
   *  every store emit, including every stream_event delta. */
  activeWorktree: ActiveWorktree | null
  eventCount: number
  liveTurn: LiveTurnState | null
  contextUsage: ContextUsage | null
  /** Predicted next-user-prompt from the SDK. Ephemeral — cleared when the
   *  user sends a new message or the transcript is cleared. */
  promptSuggestion: string | null
  /** The whole batch from the same fork, best first (first entry ===
   *  promptSuggestion). One entry when the fork offered a single line; empty
   *  when there is none. Drives the composer's candidate strip. */
  promptSuggestions: string[]
  /** Full task list (background Bash commands, subagents, ambient
   *  skip_transcript tasks), folded server-side from task_* system frames
   * and pushed as whole-array snapshots. Ephemeral — like
   * promptSuggestion it never enters the transcript; reset by
   * CLEAR_TRANSCRIPT. */
  tasks: TaskRecordUi[]
  /** Transient `api_retry` system frame (rate-limit retry indicator). Lives
   *  OUTSIDE items/messages/IDB — it is purely transient (only meaningful
   *  while a retry is in flight, cleared by the next non-retry message), so
   *  routing it to a dedicated slot keeps the transcript append-only (no
   *  in-place replace, no IDB supersession tracking). Null when no retry is
   *  in progress. */
  apiRetry: SdkMessage | null
  /** Transient thinking-token estimate for the CURRENT thinking block
   *  (`system/thinking_tokens` frames — mirrored like `apiRetry`). Lives
   *  outside items/messages/IDB: purely a WorkingBubble progress hint.
   *  Updated per frame while the thinking block streams (the frame carries no
   *  origin — sets are origin-blind); cleared at any main-thread block
   *  boundary (ANY `content_block_start`, or the per-block `assistant`
   *  finalize — the durable one, so replays clear too) and on the `result`
   *  (turn end). Not cleared by `user` frames: steer echoes / task-notification
   *  injections arrive mid-block and would wipe a live estimate. Null when no
   *  estimate is in flight. */
  thinkingTokens: number | null
  /** Latest authoritative CLI session state (`system/session_state_changed`).
   *  Ephemeral — lives outside items/messages/IDB, reset on CLEAR_TRANSCRIPT.
   *  Null until the first frame. */
  sessionState: CliSessionState | null
  /** Actionable rebuild-waiting status (spec §8.1, `rebuild-waiting` frame): a
   *  rebuild-pending operation is admitted but a long-term blocker keeps the
   *  session from quiescing. Non-null while blockers remain; the Composer renders
   *  task-stop / Retry / defer actions. Ephemeral — lives outside items/messages/
   *  IDB; an empty-blockers frame clears it, and every mirror reset (rebase /
   *  clear / bump / resync) drops it via createInitialServerMirror (the
   *  generation guard: a committed rebuild resets the window and the status). */
  rebuildWaiting: RebuildWaitingState | null
  /** Whole-session prompt/answer index for the pinned question dropdown:
   *  the server's fold over EVERY transcript row (not just the loaded page).
   *  `null` means "no outline yet" (fetch failed / not requested) and the
   *  dropdown falls back to the loaded window. */
  outline: SessionOutlineSnapshot | null
  /** Live durable rows that arrived while the outline snapshot was in flight.
   *  Replayed after the snapshot lands (seq > asOfSeq, same generation), so a
   *  new question is never lost to the fetch race. */
  outlinePending: OutlineLiveRow[]
  /** Tombstoned seqs observed in THIS generation. An outline read can race an
   *  eviction (the server folded before the tombstone, the response lands
   *  after `windowEvict`), so both the snapshot and its buffered replay must
   *  drop these — otherwise a withdrawn prompt reappears in the dropdown.
   *  Generation-scoped: every reset path rebuilds the mirror from
   *  `createInitialServerMirror`. */
  outlineEvicted: number[]
  /** message-consumed frames that arrived before the matching message row.
   *  The WS channels are independent, so an idle session can deliver the
   *  consumed signal before the user-message broadcast. Cache it here and
   *  apply it when the row appears instead of leaving the bubble queued. */
  pendingConsumedMessages: ReadonlyMap<string, number>
  /** In-place draft (the growing inline streaming card): the in-flight
   *  response's main-thread text since its first delta, keyed `draft:<n>`
   *  (see draftSeq) for row-identity continuity. Folds at LIVE_TURN_FLUSH
   *  (same cadence as liveTurn.flushedText); cleared on finalize (the
   *  message supersedes the row) or at turn end (the draft freezes).
   *  Survives benign REPLAY_REPLACE like liveTurn — reload builds a fresh
   *  store, which is what "drafts are never persisted" means. */
  draft: DraftState | null
  /** Frozen interrupted half-cards (the "no roll back" ruling): drafts still
   *  live at the turn's result because no finalized message salvaged them.
   *  One ordered list (text + thinking interleaved by interrupt time).
   *  Session-memory only — a fresh store starts empty. */
  frozenDrafts: readonly FrozenDraft[]
  /** message uuid → the draft key its row was born with. The settled row
   *  keeps the draft key so the hand-off updates in place (no remount).
   *  Append-only per session; a fresh store re-keys rows by uuid. */
  draftRowKeys: Readonly<Record<string, string>>
  /** Last draft key sequence used (drives `draft:<n>` keys). */
  draftSeq: number
  /** In-place streaming thinking row (parallel to `draft`, independent key
   *  namespace `thinking:<n>`): the in-flight response's main-thread thinking
   *  text since its first thinking_delta. Folds at LIVE_TURN_FLUSH; `done`
   *  flips at the thinking block's content_block_stop (the row folds closed);
   *  cleared on the thinking-bearing finalized frame (supersede) or frozen at
   *  turn end. Survives benign REPLAY_REPLACE like draft. See
   *  2026-11-23-streaming-thinking-design.md §5.3. */
  thinkingDraft: ThinkingDraftState | null
  /** Last thinking key sequence used (drives `thinking:<n>` keys). */
  thinkingSeq: number
  pidToToolUseId: Map<string, string>
  planStatus: Map<string, PlanStatus>
  /** Plan body text extracted from ExitPlanMode tool_result output.
   *  Keyed by tool_use_id.  The CLI injects plan content from disk into
   *  the tool_result (not the tool_use input), so we capture it here
   *  for the PermissionDialog and inline PlanCard to display. */
  planContent: Map<string, string>
  /** Parsed answers from AskUserQuestion tool_results, keyed by
   *  tool_use_id.  An empty array means the tool_use was seen but the
   *  answers JSON hasn't landed yet (or couldn't be parsed) — the
   *  inline QuestionCard renders that as "pending".  A non-empty array
   *  means the user submitted answers.  See utils/question-answers.ts. */
  questionAnswers: Map<string, QuestionAnswerEntry[]>
  /** Generic tool lifecycle keyed by tool_use_id. Drives the status badge
   *  on every ToolUseBlock card. PlanCard / QuestionCard / SubagentCard
   *  use their own (more semantic) maps because their lifecycle differs —
   *  but for Bash / Read / Grep / Edit / Write / etc. this map is the
   *  single source of truth. */
  toolStatus: Map<string, ToolStatus>
  /** Captured tool_result payloads keyed by tool_use_id. Populated only
   *  for ids already present in `toolStatus` (i.e. generic tool cards —
   *  Plan/Question/Subagent are excluded because they own their result
   *  rendering). Drives the inline result section on each ToolCard. */
  toolResults: Map<string, ToolResultEntry>
  /** Out-of-order completion-signal queue. The index branches in
   *  `updateIndexesMirror` are a fold over ARRIVAL order: a tool_result (or a
   *  task-notification) can only settle a tool_use that was applied before it.
   *  Out-of-order ingress (tail-first replay applies the newest chunk first,
   *  disk paging prepends a page strictly older than the screen, and a replay
   *  merge drops the cache overlap) can land a signal first — it is skipped
   *  and the later tool_use seeds 'running' with nothing left to flip it, so
   *  the card spins forever and its output never merges. We park every
   *  completion-signal message (a tool_result carrier OR a task-notification,
   *  SDK `system` frame or harness XML injection) whose owning tool_use is not
   *  yet known, keyed by message uuid, and `drainPendingResults` re-applies it
   *  through the SAME branches once the tool_use lands. This makes the fold
   *  order-insensitive.
   *
   *  Transient (never persisted): a hydrate / replay rebuild re-derives it by
   *  re-parking the cached orphan signals, so it survives a refresh without a
   *  persisted field. Bounded by `PENDING_RESULTS_CAP`; entries whose signal
   *  message is evicted/trimmed are pruned. */
  pendingResults: Map<string, SdkMessage>
  activeSubagents: Map<string, ActiveSubagent>
  /** Workflow tool_use index, keyed by the Workflow's tool_use_id. The
   *  Workflow analogue of `activeSubagents`: records are kept after
   *  completion (so WorkflowCard + WorkflowOverlay stay reopenable) and
   *  each carries its declared phases + spawned child agents so the
   *  two-column overlay never re-scans the transcript. Like
   *  `activeSubagents`, the Map reference is identity-compared in the store
   *  so snapshots only reallocate when a Workflow record actually changes. */
  activeWorkflows: Map<string, WorkflowRecord>
  /** Skill tool_use index, keyed by the Skill's tool_use_id. Same role as
   *  `activeWorkflows`: it names an id as a sidechain parent so a forked
   *  skill's inner frames have somewhere to belong. Identity-compared in the
   *  store like the other two, so snapshots only reallocate on real change. */
  activeSkills: Map<string, SkillRecord>
  /** Seq window — the seq-keyed transcript view of the seq-paginated
   *  protocol (transcript-seq refactor, Task 7). Purely server-driven:
   *  written ONLY by the WINDOW_* actions through the pure seq-window
   *  operators. The ordered `messages`/`items` arrays above remain the
   *  render log and stay in lockstep with `window.window` by construction:
   *  every WINDOW_* handler applies freshly-windowed messages through the
   *  same applyMessage/prependMessages machinery, and evictions/trims evict
   *  from both. `generation: -1` in the initial mirror means "no server
   *  generation adopted yet" (server generations start at 0) — the first
   *  WINDOW_PAGE on an empty window adopts it. */
  window: WindowState
}

/** Authoritative CLI session state reported by `system/session_state_changed`
 *  frames ('idle' after a turn fully settles — including a held-back result /
 *  exited bg-agent do-while — 'running' mid-turn, 'requires_action' when the
 *  CLI waits on the user). Null until the first frame. */
export type CliSessionState = 'idle' | 'running' | 'requires_action'

/** Actionable rebuild-waiting status mirrored from the `rebuild-waiting` frame
 *  (spec §8.1). `blockers` is non-empty while a pending rebuild cannot quiesce;
 *  the Composer offers task-stop / Retry / defer. An empty-blockers frame clears
 *  the slot (null). */
export interface RebuildWaitingState {
  blockers: RebuildBlocker[]
  pendingOperationCount: number
}

/** Client-only intent. The server has no opinion about this layer; only
 *  user actions originate writes here (with one carve-out: ERROR frames
 *  from the server set `intent.error`, but the lifecycle — cleared by the
 *  user via clearError() — is client-owned, so it conceptually belongs
 *  here too).
 *
 *  Critically: any server frame handler that rebuilds `state.mirror` MUST
 *  preserve `state.intent` verbatim. That's the whole point of the split. */
export interface ClientIntent {
  /** Optimistic user-message placeholders awaiting their server echo.
   *  Keyed by placeholder id (the temp uuid stamped by insertUserMessage),
   *  value is the full TranscriptItem so snapshot-time render-merge has
   *  everything it needs without consulting mirror.items.
   *
   *  Placeholders live HERE, not in mirror.items, so REPLAY_REPLACE
   *  (which rebuilds mirror.items from the server payload) cannot wipe
   *  them. The render path (SessionStore.buildSnapshot) merges them at
   *  the tail of mirror.items, so components see the same flat list
   *  they did pre-refactor. On echo, applyMessage removes the matching
   *  placeholder from intent and appends the real message to mirror.items.
   *
   *  A Map (not a Set) so insertion order is preserved — echoes arrive in
   *  send order, so the oldest pending placeholder matches the next echo. */
  pendingPlaceholders: ReadonlyMap<string, TranscriptItem>
  /** Last error string to surface in the chat header. Written by the
   *  ERROR action (driven by WS error frames) and cleared by the client
   *  via clearError(). The clear path makes this client-owned. */
  error: string | null
  /** toolUseIds the user explicitly dismissed while in-flight
   *  (running/background/pending). Client-owned and NOT derivable from the
   *  message stream — it is the only record that those ids were dismissed.
   *  Survives mirror rebuilds (REPLAY_REPLACE / hydrate re-derive
   *  activeSubagents from messages and would otherwise resurrect the rows).
   *  Re-applied to mirror via reapplyDismissed() after any rebuild. Cleared
   *  by CLEAR_TRANSCRIPT. Persisted in the transcript cache payload. */
  dismissedSubagents: ReadonlySet<string>
}

export interface SessionState {
  sessionId: string
  mirror: ServerMirror
  intent: ClientIntent
}

export type SessionAction =
  | { type: 'REPLAY_REPLACE'; messages: SdkMessage[]; permissions: PermissionRequest[] }
  | { type: 'MESSAGE'; message: SdkMessage }
  | { type: 'OPTIMISTIC_USER_MESSAGE'; message: SdkMessage; midTurn?: boolean }
  /** The REST send endpoint accepted an optimistic user message and returned
   *  the server-side uuid. Clears the local sending spinner immediately while
   *  keeping the id in pendingUserMessageIds until the WS echo/replay/result
   *  reconciles the turn. */
  | { type: 'ACK_USER_MESSAGE'; pendingId: string; serverUuid: string; receivedAt?: number }
  /** Roll back the most recent optimistic user message (POST failed
   *  before the server could broadcast it). Identified by pendingId
   *  so concurrent unrelated dispatches don't drop the wrong row. */
  | { type: 'ROLLBACK_OPTIMISTIC_USER_MESSAGE'; pendingId: string }
  | { type: 'PERMISSION_REQUEST'; request: PermissionRequest }
  | {
      type: 'PERMISSION_RESOLVED'
      id: string
      decision: { behavior: 'allow' | 'deny'; persisted: boolean; message?: string; questionResolution?: 'clarified' }
    }
  | { type: 'CONTEXT_USAGE'; usage: ContextUsage }
  /** Predicted next-user-prompt from the SDK, or null to clear. `suggestions`
   *  carries the batch (first entry === `suggestion`); omit it for the
   *  older single-value shape. */
  | { type: 'PROMPT_SUGGESTION'; suggestion: string | null; suggestions?: readonly string[] }
  /** Full task-list snapshot from the dedicated `tasks` WS channel
   *  (server folds task_started/updated/progress/notification frames into
   *  TaskRecordUi state and always pushes the whole array). Also enriches
   *  matching activeSubagents (taskId / progressSummary / lastToolName,
   *  and the running→background flip when the SDK backgrounds a task). */
  | { type: 'TASKS_SNAPSHOT'; tasks: TaskRecordUi[] }
  /** Latest authoritative CLI session state (`system/session_state_changed`
   *  frame). Ephemeral — never transcript content; drives derived status. */
  | { type: 'SESSION_STATE'; state: CliSessionState }
  /** Actionable rebuild-waiting status (spec §8.1, `rebuild-waiting` frame).
   *  Non-empty `blockers` sets the mirror slot (Composer banner); an empty array
   *  clears it (the rebuild fired / was deferred / its payload committed). */
  | { type: 'REBUILD_WAITING'; blockers: RebuildBlocker[]; pendingOperationCount: number }
  /** The session reached `terminated` — no further frame of ANY kind will
   *  arrive for it. Runs the same turn-end sweep as the `result` frame, which
   *  a dead session never delivers: without it a stranded SYNC (foreground)
   *  subagent record keeps `status: 'running'` forever, so its card spins on a
   *  dead session with nothing left that can settle it. TASKS_SNAPSHOT
   *  deliberately leaves that record running (a `running` record is what the
   *  result-frame merge needs to attach the subagent's output to), so this is
   *  the terminal-state counterpart it assumes exists. */
  | { type: 'SESSION_TERMINATED' }
  /** The SDK read a queued user turn off its input queue. Flips the
   *  matching message's deliveryStatus from 'queued' to 'consumed'. */
  | { type: 'MESSAGE_CONSUMED'; uuid: string; consumedAt: number }
  /** A mid-turn root prompt the server accepted but has NOT yet published to
   *  the seq space (spec §8.1 queued-not-published, server `message-queued`
   *  frame). Renders a queued bubble on tabs that did not send it (the sending
   *  tab already holds its optimistic placeholder). NO seq — the bubble lives
   *  in intent.pendingPlaceholders keyed by uuid; the materialization `message`
   *  frame (seq-carrying) replaces it by exact uuid. */
  | { type: 'MESSAGE_QUEUED'; uuid: string; message: SdkMessage; clientOperationId?: string }
  /** A steered message's delivery transition (server `message-steered`
   *  frame): 'injected' — a tool-hook boundary delivered it into the current
   *  turn; 'requeued' — the turn ended undelivered and it was re-routed to
   *  the SDK input queue (deliveryStatus falls back to the normal
   *  queued→consumed flow from there). */
  | { type: 'MESSAGE_STEERED'; uuid: string; state: 'injected' | 'requeued' }
  | { type: 'ERROR'; message: string | null }
  | { type: 'LIVE_TURN_FLUSH' }
  /** User dismissed an in-flight subagent (running/background/pending) from
   *  the SubagentOverlay's × button. Flips it to `dismissed` so it leaves
   *  the running set (the bubble clears) and the inline SubagentCard shows a
   *  neutral settled state. For sync (running) the tool_result merge later
   *  overwrites to done/interrupted; for async (background/pending) the
   *  completion branch excludes `dismissed`, so a late task_notification is
   *  ignored — the user explicitly gave up on tracking it. */
  | { type: 'DISMISS_SUBAGENT'; toolUseId: string }
  /** Wipe BOTH layers (mirror + intent) and leave `replayReady=true`. Used
   *  by the /clear flow: the post-wipe state is "live and empty" with no
   *  pending replay, so the MessageList shows the empty-state, not the
   *  skeleton. This is the ONLY wipe semantic — the WS subscription persists
   *  across the wipe, the server doesn't re-replay, and the new Query's
   *  `system/init` isn't broadcast to clients, so nothing else flips
   *  replayReady back to true. The initial pre-subscribe state
   *  (replayReady=false) is set by createInitialServerMirror at construction,
   *  not by an action. */
  | { type: 'CLEAR_TRANSCRIPT' }
  /** Evict specific messages from the transcript by uuid — used when a
   *  refusal-fallback dialog resolves: the CLI reports the wire uuids of the
   *  refused leg's already-streamed partial messages (`retractedMessageUuids`)
   *  and they must disappear from the transcript on ANY resolution (retry,
   *  edit-prompt, or cancel). Mirrors trimFront's index pruning: after the
   *  items/messages arrays shrink, every tool-status/result/plan/question
   *  index keyed by tool_use_ids that lived only in the evicted frames is
   *  dropped so no orphan card lingers. */
  | { type: 'EVICT_MESSAGES'; uuids: string[] }
  // ── Seq window (transcript-seq refactor, Task 7) ────────────────────
  // The four server-driven writes of the seq-paginated protocol. All route
  // through the pure seq-window operators (seq-window.ts) and then apply
  // freshly-windowed messages to the ordered render log via the existing
  // applyMessage / prependMessages machinery, so every UI reducer branch
  // (subagent pairing, task folding, plan cards, …) keeps working unchanged.
  /** A REST page from GET /sessions/:id/messages landed. `at: 'tail'` is
   *  the newest page (or a hole-filling page in between) — fresh messages
   *  apply in seq order, and any that precede the on-screen front are
   *  prepended instead of appended; also flips replayReady. `at: 'head'` is
   *  a strictly-older page below oldestSeq — messages prepend.
   *  `hasMore` becomes the window's hasOlder. An empty window adopts the
   *  page's generation; a non-empty window with a mismatched generation
   *  ignores the page (dead universe — dispatch WINDOW_BUMP first). */
  | {
      type: 'WINDOW_PAGE'
      at: 'tail' | 'head'
      generation: number
      headSeq: number
      messages: Array<{ seq: number; msg: unknown }>
      hasMore: boolean
      /** Evicted seqs inside the page's covered span (the response's
       *  `tombstones`) — frames that will never arrive. Recorded into the
       *  window BEFORE the messages insert, so the contiguity check skips
       *  them instead of parking behind an unfillable hole. */
      tombstones: number[]
    }
  /** A live `message` WS frame carrying seq/generation. Contiguous seqs
   *  append at the tail (full applyMessage path); gapped seqs park in the
   *  window's pending buffer (hole exposed via the snapshot) and are
   *  applied when the hole fills; old/duplicate seqs are dropped. */
  | { type: 'WINDOW_LIVE'; seq: number; generation: number; message: SdkMessage }
  /** Server tombstones (`messages-evicted` WS frame): remove the named
   *  seqs from the window AND the ordered render log (by uuid mapping),
   *  pruning the toolUseId-keyed lifecycle maps like EVICT_MESSAGES. */
  | { type: 'WINDOW_EVICT'; seqs: number[] }
  /** The server's seq space reset (/clear, or an attach revealed a new
   *  generation): whole-window invalidation. Resets the transcript to the
   *  empty live state (same semantics as CLEAR_TRANSCRIPT) with the new
   *  generation/headSeq cursor. */
  | { type: 'WINDOW_BUMP'; generation: number; headSeq: number }
  /** Ordered-rebuild reset (spec §8.3): the server rebuilt the transcript in
   *  provider order and bumped generation. Unlike WINDOW_BUMP this PRESERVES
   *  ClientIntent (error, dismissedSubagents, pendingPlaceholders) so pending
   *  input survives for reconciliation against the new projection; the
   *  transcript window resets to the new generation/headSeq and re-fetches.
   *  `fullReset` (computed by the caller from missed generationHistory) wipes
   *  intent too — a missed clear/compact must not keep pre-clear intent. */
  | {
      type: 'REBASE_TRANSCRIPT'
      generation: number
      headSeq: number
      fullReset?: boolean
      lastFullResetGeneration?: number
      rebaseEpoch?: number
      clearEpoch?: number
    }
  /** Same-generation transcript resync (spec §8.3): a durable tombstoneEpoch
   *  change (e.g. a missed eviction while disconnected) invalidates the window
   *  without a generation bump. Resets the transcript window and re-runs
   *  projection reconciliation, PRESERVING ClientIntent. */
  | { type: 'TRANSCRIPT_RESYNC'; generation: number; headSeq: number; tombstoneEpoch?: number }
  // ── Session outline (server-authoritative prompt index) ─────────────
  /** The whole-value REST snapshot. Mismatched generation vs an already
   *  adopted window is dropped; buffered live rows replay after it. */
  | { type: 'OUTLINE_SNAPSHOT'; snapshot: SessionOutlineSnapshot }
  /** One durable `message` frame applied through the shared outline fold.
   *  Ephemeral frames (no seq) never dispatch this. */
  | { type: 'OUTLINE_LIVE_ROW'; generation: number; seq: number; uuid: string | null; msg: unknown }

export interface SessionSnapshot {
  replayReady: boolean
  /** Mirror of `mirror.outline` (the pinned dropdown reads the snapshot, not
   *  the state). */
  outline: SessionOutlineSnapshot | null
  /** Mirror of `mirror.outlinePending`. */
  outlinePending: OutlineLiveRow[]
  /** Render pair (index-aligned): the chronological placeholder merge MINUS
   *  queued-not-published intent placeholders — those render above the
   *  composer (QueuedMessages), not in the transcript. Pre-ack `sending`
   *  placeholders, consumed placeholders awaiting their echo, and ALL mirror
   *  items (including requeued steered messages deriving 'queued') stay in. */
  items: TranscriptItem[]
  messages: SdkMessage[]
  /** Queued-not-published user prompts excluded from the render pair, in Map
   *  send order — the composer dock's data source. A stable empty array when
   *  nothing is queued. */
  queuedItems: TranscriptItem[]
  /** The FULL chronological merge including queued placeholders — the export
   *  and queue-count source (countQueuedUserTurns). Rendering reads the
   *  filtered items/messages pair; only these two consumers read the full
   *  merge, so the render/export split forks at a single point. */
  fullMessages: SdkMessage[]
  /** Joined in-flight streamed text (main + sidechain). Sole consumer: the
   *  Side Chat's SideChatAutoScroll, which uses its growth as a scroll signal.
   *  The main transcript's live text renders through `draft` instead. */
  streamingContent: string | null
  /** The in-place draft (growing inline card) and its row-identity state.
   *  `draft` changes identity once per flush — the draft body leaf
   *  subscribes to it; `draftRowKeys` is consulted by computeItemKey. */
  draft: DraftState | null
  /** Stable-string projection of `draft.key` for row-layer subscribers: the
   *  draft object's identity changes every flush (its text grows), so the row
   *  layer must key its presence off this string, not off `draft`. */
  draftKey: string | null
  frozenDrafts: readonly FrozenDraft[]
  draftRowKeys: Readonly<Record<string, string>>
  /** In-place streaming thinking row (parallel to draft/draftKey). The row
   *  layer subscribes to the STABLE thinkingDraftKey projection; the body
   *  leaf owns the thinkingDraft object's flush-rate churn. */
  thinkingDraft: ThinkingDraftState | null
  thinkingDraftKey: string | null
  activePhase: ActivePhase
  tokenRate: number | null
  contextUsage: ContextUsage | null
  promptSuggestion: string | null
  /** The batch behind `promptSuggestion` (first entry === that string). */
  promptSuggestions: string[]
  /** Full task list — drives the TasksPanel and the header task-count chip. */
  tasks: TaskRecordUi[]
  error: string | null
  planStatus: ReadonlyMap<string, PlanStatus>
  planContent: ReadonlyMap<string, string>
  /** Parsed AskUserQuestion answers keyed by tool_use_id.  Empty array
   *  for pending (no answers submitted yet); non-empty for answered. */
  questionAnswers: ReadonlyMap<string, QuestionAnswerEntry[]>
  /** Generic tool lifecycle by tool_use_id (running/success/error). */
  toolStatus: ReadonlyMap<string, ToolStatus>
  /** Captured tool_result payloads by tool_use_id — drives the inline
   *  result section rendered at the bottom of each generic ToolCard. */
  toolResults: ReadonlyMap<string, ToolResultEntry>
  /** Currently-running subagents only — drives the WorkingBubble's subagent
   *  pill and its popover list. */
  activeSubagents: ActiveSubagent[]
  /** Full index (running + completed) keyed by toolUseId. Used by the
   *  SubagentCard placeholder and the SubagentOverlay so completed
   *  subagents are still inspectable after their tool_result lands. */
  subagentIndex: ReadonlyMap<string, ActiveSubagent>
  /** Full Workflow index (running + completed) keyed by the Workflow's
   *  tool_use_id. Used by WorkflowCard and WorkflowOverlay so a completed
   *  Workflow stays inspectable after its tool_result lands. Mirrors
   *  subagentIndex. The single read path — the running-only projection
   *  was removed (Task 1 cleanup). */
  workflowIndex: ReadonlyMap<string, WorkflowRecord>
  /** Full Skill index (running + completed) keyed by the Skill's tool_use_id.
   *  Read by the Skill card for its status / child counts / drill-in gate, and
   *  by Chat to adapt a forked skill into the record SubagentOverlay expects.
   *  No running-only sibling: skills feed no subagent pill. */
  skillIndex: ReadonlyMap<string, SkillRecord>
  /** Transient `api_retry` frame mirrored from ServerMirror (see there). */
  apiRetry: SdkMessage | null
  /** Transient thinking-token estimate mirrored from ServerMirror
   *  (see there) — drives the WorkingBubble's token hint. */
  thinkingTokens: number | null
  /** Latest authoritative CLI session state mirrored from ServerMirror
   *  (see there). Null until the first frame. */
  sessionState: CliSessionState | null
  /** Actionable rebuild-waiting status mirrored from ServerMirror (see there).
   *  Null when no rebuild is waiting on a blocker. */
  rebuildWaiting: RebuildWaitingState | null
  // ── Seq window view (transcript-seq refactor, Task 7) ───────────────
  // Mirrors of ServerMirror.window for the loadOlder / render-anchor
  // consumers (Tasks 8/9). Task 9 anchors MessageList rows on `oldestSeq`
  // (exact name); Task 8's loadOlder pages `before=oldestSeq` gated on
  // `hasOlder`, and reconnect/hole detection compares these snapshots.
  /** Seq of the oldest message that reached the ordered log; null when the
   *  window is empty. Slot-routed frames (api_retry slot, empty results)
   *  occupying seqs at the window top are skipped — this is the RENDER
   *  ANCHOR (MessageList's firstItemIndex), not the numeric window minimum
   *  (see seq-window.ts isSlotRouted). */
  oldestSeq: number | null
  /** Seq of the newest message in the window; null when empty. */
  newestSeq: number | null
  /** Older non-tombstoned messages exist below the window (from the last
   *  page's hasMore). */
  hasOlder: boolean
  /** Newer messages exist beyond the window (a live hole is parked). */
  hasNewer: boolean
  /** Server seq-space generation the window belongs to (-1 = none adopted). */
  generation: number
  /** Next seq the server will allocate (exclusive upper bound). */
  headSeq: number
  /** Inclusive live-hole range [newestSeq + 1, lowestPendingSeq - 1] while
   *  out-of-order live frames sit in the pending buffer; null otherwise.
   *  Task 8's hook fetches the REST page over this range to fill it. */
  hole: [number, number] | null
}

/** Build a fresh ServerMirror. Used by createInitialSessionState and by any
 *  reducer path that needs to rebuild the mirror from scratch (e.g.
 *  REPLAY_REPLACE over an empty cache). NEVER touches `intent`. */
export function createInitialServerMirror(): ServerMirror {
  return {
    replayReady: false,
    items: [],
    messages: [],
    activeWorktree: null,
    eventCount: 0,
    liveTurn: null,
    contextUsage: null,
    promptSuggestion: null,
    promptSuggestions: [],
    tasks: [],
    apiRetry: null,
    thinkingTokens: null,
    sessionState: null,
    rebuildWaiting: null,
    outline: null,
    outlinePending: [],
    outlineEvicted: [],
    pendingConsumedMessages: new Map<string, number>(),
    draft: null,
    frozenDrafts: [],
    draftRowKeys: {},
    draftSeq: 0,
    thinkingDraft: null,
    thinkingSeq: 0,
    pidToToolUseId: new Map(),
    planStatus: new Map(),
    planContent: new Map(),
    questionAnswers: new Map(),
    toolStatus: new Map(),
    toolResults: new Map(),
    pendingResults: new Map(),
    activeSubagents: new Map(),
    activeWorkflows: new Map(),
    activeSkills: new Map(),
    // generation -1 = "no server generation adopted yet" (server generations
    // start at 0) — the first WINDOW_PAGE on this empty window adopts the
    // page's generation (see seq-window.ts pageLoaded).
    window: emptyWindow(-1, 0),
  }
}

/** Build a fresh ClientIntent. Used by createInitialSessionState and by
 *  CLEAR_TRANSCRIPT (which intentionally wipes both layers). NEVER called
 *  from any server-frame handler. */
export function createInitialClientIntent(): ClientIntent {
  return {
    pendingPlaceholders: new Map<string, TranscriptItem>(),
    error: null,
    dismissedSubagents: new Set<string>(),
  }
}

export function createInitialSessionState(sessionId: string): SessionState {
  return {
    sessionId,
    mirror: createInitialServerMirror(),
    intent: createInitialClientIntent(),
  }
}

/** Helper for the architectural invariant: produce a new SessionState whose
 *  ONLY change is a new ServerMirror. Use this in every server-frame handler
 *  in the reducer so the intent layer's preservation is visible at every
 *  call site. */
export function withMirror(state: SessionState, mirror: ServerMirror): SessionState {
  if (mirror === state.mirror) return state
  return { sessionId: state.sessionId, mirror, intent: state.intent }
}

/** Helper symmetrical to withMirror, for actions that only change the client
 *  intent layer (OPTIMISTIC_USER_MESSAGE, ROLLBACK, clearError). */
export function withIntent(state: SessionState, intent: ClientIntent): SessionState {
  if (intent === state.intent) return state
  return { sessionId: state.sessionId, mirror: state.mirror, intent }
}
