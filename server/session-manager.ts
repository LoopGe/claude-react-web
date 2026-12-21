// Multi-session pool for provider-backed agent sessions.
//
// Each session holds:
//   - A provider session handle for queued user turns and streamed messages.
//   - Subscribers (Set<Subscriber>) so a slow client cannot block the pump.
//   - A small ring buffer of recent messages so freshly-connected subscribers
//     can see the state of the world without missing live events.
//
// Optional control methods are delegated through the provider handle and
// guarded by provider capabilities.
//
// Sessions are only removed when explicitly deleted by the user or when the
// stuck-session detector fires. A periodic tick checks for stuck sessions
// (mid-turn silence exceeding workingStuckMs).

import type { Options, SDKCompactBoundaryMessage, SDKMessage, SDKUserMessage, Settings } from '../shared/sdk-shapes/index.js'
import type { AuxLlmTarget } from './anthropic-api.js'
import { sameCwd, canonicalCwd } from './cwd-equality.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { isEmptyResultFrame } from '../shared/results.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import { splitMentionContext } from '../shared/session-mention.js'
import { sanitizeGeneratedTitle } from '../shared/auto-title.js'
import { COMPACT_SUMMARY_TIMEOUT_MS } from '../shared/compact-deadline.js'
import type { FileAttachmentRef } from '../shared/attachments.js'
import type { MemoryFileResponse, MemoryStoreResponse } from '../shared/memory-store.js'
import { fileHandleText } from '../shared/upload-handle.js'
import { imageHandleText } from '../shared/image-handle.js'
import { isImageRefBlock, type ImageAttachmentRef, type ImageRefBlock } from '../shared/image-attachment.js'
import { isResolvedImageBlock, publicAttachmentContent, resolveAttachmentContent, resolveImageBlocks, type ResolvedImageBlock } from './attachment-resolver.js'
import type { AgentUserMessage, AnyAgentUserMessage, ProviderContentBlock, ProviderInputContentBlock, PublicAgentUserMessage, SkillMentionBatch } from './agent-message.js'
import { UploadStore } from './upload-store.js'
import { FILE_REFERENCE_GUIDANCE, withFileReferenceGuidance } from './file-reference-guidance.js'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { SessionStore } from './persistence.js'
import {
  checkpointSessionMeta,
  coerceMemory,
  patchSessionMeta,
  sessionMetaForSpawn,
  sessionMetaFromOptions,
  touchSessionMeta,
  type SessionMeta,
  type SessionMetaPatch,
} from './session-meta.js'
import { isTransientTerminatedReason, projectSessionInfo, teamInfoOf, type SessionInfoProjectionContext, type SessionLiveOverlay } from './session-info-projection.js'
import type { StoreIndexSync } from './json-file-store.js'
import { PromptUuidStore, rewriteSeedPromptUuids, retainPromptUuidEntries, type PromptUuidEntry } from './prompt-uuid-store.js'
import { ClientOperationStore } from './client-operation-store.js'
import { SteeredStore, spliceSteeredIntoPage } from './steered-store.js'
import { TurnAnchorStore, type TurnAnchorEntry } from './turn-anchor-store.js'
import { SessionOpLock } from './session-op-lock.js'
import { ResultFrameStore, type ResultFrameEntry } from './result-frame-store.js'
import { TaskResultStore } from './task-result-store.js'
import { TaskOutputStore } from './task-output-store.js'
import { SnapshotStore } from './snapshot/snapshot-store.js'
import { SnapshotService, type RewindPreview } from './snapshot/snapshot-service.js'
import { McpConfigStore } from './mcp-config.js'
import type { ManagedMcpRegistry } from './mcp/managed-registry.js'
import { agentUnusableReason } from './agent-definition-store.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import { RecapManager } from './recap.js'
import { AuxUsageTracker } from './aux-usage.js'
import type { UsageAuxCaller, UsageAuxReading } from '../shared/usage.js'
import { mergeCompactInstructions, summarizeForCompact } from './compact-summary.js'
import { buildCompactAttachmentContent } from './compact-attachments.js'
import {
  fingerprintCompactMessages,
  selectCompactTail,
  serializeRecentContext,
} from './compact-text.js'
import { estimateText } from '../shared/token-estimate.js'
import type { SessionActivity, SessionPhase, SessionRecap, SessionTurnSnapshot } from './session-types.js'
import {
  applyToolProfile,
  extractToolProfile,
  type SessionToolProfile,
} from '../shared/tool-profile.js'
import { imagePayloadOfContent, isHumanUserMessage, taskNotificationToolUseId } from '../shared/user-frames.js'
import { applyOutlineRow, type SessionOutlineSnapshot, type SessionOutlineState } from '../shared/session-outline.js'
import type { WsMessageConsumed, WsMessageSteered, WsMessageQueued, WsMessagesWithdrawn, WsMessagesEvicted, WsTranscriptRebased, WsRebuildWaiting, RebuildBlocker, WsTerminalSnapshot, WsTerminalOutput, WsTerminalState } from './ws-protocol.js'
import type { TurnChangesPayload, TurnDiffOptions, TurnDiffPayload, WsTurnChanges } from '../shared/turn-changes.js'
import { toolTargetPaths } from './snapshot/tool-targets.js'
import { isInsideWorkTree, tryCaptureGitHead, tryCaptureRepoRoot } from './git.js'
import { ensureWorktreeForResume, provisionWorktree, removeWorktreeForSession, resolveWorktreeBase, sweepOrphanWorktrees, worktreePathOf } from './session-worktree.js'
import { cancelGitBroadcast } from './git-broadcast.js'
import { metrics } from './metrics.js'
import { ringImagePayload } from './ring-metrics.js'
import { execCommand, escapeXml } from './exec.js'
import { TerminalSession } from './terminal.js'
import { TerminalScreenStore } from './terminal-store.js'
import { terminalCapability } from './terminal-capability.js'
import { createPushable, type Pushable } from './pushable.js'
import type { TerminalSnapshot } from '../shared/terminal.js'
import { config as defaultConfig, effectiveDefaultProvider, effectiveProfileFor } from './config.js'
import { findProfile, profileDefaultModel } from './profiles.js'
import { DEFAULT_NEW_SESSION_PERMISSION_MODE } from '../shared/permission-modes.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import { createAsyncSubscription } from './async-subscription.js'
import {
  pump as pumpSession,
  applyTaskEvent,
  backgroundSubagentLaunches,
  pruneAndBroadcastTasks,
  reconcileTasksFromStopHook as reconcileTaskMapFromStopHook,
  type StopHookTaskSummary,
  applySdkAutoCompactFacts,
  parseSdkAutoCompactFacts,
  applyContextUsage,
  liteContextUsageFromSdkUsage,
  pluginErrorsEqual,
  settleTasksOnProcessExit,
  type PumpDeps,
} from './session-pump.js'
import { planTaskRestartNotice } from './task-restart-notice.js'
import {
  type Subscriber,
  type SessionLiveFrame,
  type PermissionEvent,
  type PermissionRequestSnapshot,
  type QuestionAnswer,
  type SessionInfo,
  type Session,
  type SessionManagerOptions,
  type GlobalSessionEvent,
  type GlobalSubscriber,
  type ResumableSession,
  type ElicitationDecision,
  type ElicitationEvent,
  type ElicitationRequestUi,
  type UserDialogDecision,
  type DialogEvent,
  type UserDialogRequestUi,
  type SessionCliDiagnostics,
  type FirstPartyToolServerStatus,
  type DebugSessionSummary,
  type DebugSessionDetail,
  type TaskOutputStreamResult,
  createSessionRuntime,
  createSessionServices,
  endAllSubscribers,
} from './session-types.js'
import { ContributionRegistry } from './session-contributions/registry.js'
import type { ClientDebugAnswer, ClientDebugOp } from '../shared/client-debug.js'
import type { WsClientDebugRequest } from '../shared/ws-protocol.js'
import { HttpError, controlHttpError, type ControlWrapOpts } from './errors.js'
import { resolveHostText } from '../shared/app-plugins/localized-text.js'
import { permissionRequestLabel } from '../shared/permission-request.js'
import { filterClientEnv } from './session-env.js'
import {
  isValidEffortId,
  resolveModelCapabilities,
  sameCapabilities,
  type EffortOption,
  type ReasoningEffortId,
} from '../shared/model-capability.js'
import { profileProtocol, type ProviderProfile } from '../shared/profile.js'
import type { ModelInfo } from '../shared/model-info.js'
import { sameActiveWorktreeInfo, type ActiveWorktreeInfo, type SessionMemorySettings, type ThinkingSetting, type WorktreeInfo } from '../shared/session-info.js'
import { isTerminalTaskStatus, pageTaskResult, taskResultVersionForRecord, type TaskRecordUi, type TaskResultPage, type TaskResultUnavailable } from '../shared/tasks.js'
import { sessionInterruptsQuit } from './session-quit.js'
import { type RewindFilesResult } from '../shared/rewind.js'
import { coerceStructuredOutput, type StructuredRunRequest, type StructuredRunResult } from '../shared/structured.js'
import { coerceReadFileOutput, type FileReadResult } from '../shared/read-file.js'
import { APP_TOOLS_SERVER_NAME } from './sdk-tools/app-tools.js'
import { migrateLegacyGitToolsKey } from '../shared/first-party.js'
import { PermissionBroker, type BrokerCanUseTool } from './permission-broker.js'
import {
  normalizeApprovalRequest,
  type PluginApprovalResult,
} from '../shared/app-plugins/plugin-approval.js'
import { ClientDebugBroker } from './client-debug-broker.js'
import { ElicitationBroker } from './elicitation-broker.js'
import { DialogBroker } from './user-dialog-broker.js'
import { SessionHealthMonitor } from './session-health.js'
import { SessionMcpManager } from './session-manager-mcp.js'
import { SessionEventBroadcaster } from './session-broadcaster.js'
import { deriveTaskListForSession, type TasklistSource } from './tasklist-state.js'
import { TeamStore } from './team-store.js'
import { TeamToolError, type TeamToolContext, type TeamToolPort } from './providers/team-port.js'
import {
  TeamError,
  TeamService,
  type TeamDeliveryRequest,
  type TeamDeliveryResult,
  type TeamHostSessionState,
  type TeamMemberBinding,
} from './team-service.js'
import {
  TEAM_LEAD_NAME,
  type TeamAgent,
  type TeamMemberSpawnInput,
  type TeamMemberUpdateInput,
  type TeamMessage,
  type TeamMessageOrigin,
  type TeamIsolationMode,
  type TeamSnapshot,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStatus,
  type TeamTaskUpdateInput,
} from '../shared/team.js'
import {
  BackgroundWatcherRegistry,
  buildTaskNotificationFrame,
  copySubagentTranscripts,
  parseSubagentCompletion,
  STOPPED_SUBAGENT_COMPLETION,
  subagentTranscriptPath,
} from './subagent-watcher.js'
import { SessionSkillManager } from './session-manager-skills.js'
import { pushBounded, stampReceivedAt, stampConsumedAt, stampSteeredAt, stampInjectedAt, stampRequeuedAt, removeFromHistory, countQueuedUserTurns, getParentToolUseId, trimLargeToolResults } from './history-utils.js'
import { TranscriptStore, type HydrateRow, type SeqMessage, type TranscriptWindow } from './transcript-store.js'
import {
  TranscriptSidecar,
  backfillFromEntries,
  classifyPendingInputs,
  foldSidecarRows,
  foldSidecarRowsV2,
  makeCommitV2,
  readPendingRebuilds,
  recordTranscriptMessage,
  unsupersededCorrupt,
  type TranscriptHolder,
  type PendingInputView,
  type PendingInputOp,
  type SidecarRow,
} from './transcript-sidecar.js'
import { occurrenceIdOf, semanticMessageProjection, type ProjectionEntry } from './transcript-projection.js'
import { createHash } from 'node:crypto'
import { alignOldByUuid, buildOrderedProjection, detectRebuildTrigger, TranscriptRebuildBlockedError, type PendingOperation } from './transcript-reconcile.js'
import { isRenderableSdkMessage } from '../shared/transcript-format.js'
import { REBUILD_REQUIRED } from './ws-protocol.js'
import { SessionSubscriptionHub } from './session-subscription-hub.js'
import { ResetJournal, type ResetJournalEntry } from './reset-journal.js'
import { TranscriptWriter, type DispatchOp } from './transcript-writer.js'
import { ForkSeedStore } from './fork-seed-store.js'
import { readStderrTail, cliLogInfo } from './cli-diagnostics.js'
import { createLogger } from './log.js'
import type { HistoryEntry, HistoryPage } from './history-reader.js'
import { deleteTranscriptFile, deleteTranscriptFiles, findTranscriptFile, isSafeSessionId, recoverImageRefBlocks } from './history-reader.js'
import { jsonlPageCache } from './jsonl-cache.js'
import { readTurnAnchorsFromDisk } from './history-reader.js'
import { createDefaultProviders } from './providers/default-providers.js'
import type { AgentProvider, ProviderCapabilities, ProviderCompactSeed, ProviderInterruptReceipt, ProviderSessionHandle, SupplementOutcome } from './providers/types.js'
import { resolveMemoryRoots } from './providers/native-host-auto-memory.js'
import { TranscriptImporterRegistry } from './transcript-importers/registry.js'
import { publishTranscriptLog } from './transcript-importers/publish.js'
import { claudeConfigDir } from './claude-config-dir.js'
import type { ImportableTranscriptsResponse, TranscriptImportResponse, TranscriptRootId } from '../shared/transcript-importers.js'
import { hasNativeSessionLog, loadNativeSessionLog } from './providers/native/session-log/log.js'
import { neutralEventsOf } from './providers/native/session-log/neutral-read.js'
import { foldSessionStats, sameSessionStats } from './providers/native/session-stats.js'
import type { SessionStats } from '../shared/session-stats.js'
import { findRanges } from '../shared/search/match.js'
import { extractMessageSearchSegments } from '../shared/search/extract.js'
import { countMessageSearchMatches, locateMessageSearchMatch } from '../shared/search/segments.js'
import type { MessageSearchHit } from '../shared/search-results.js'
import type { ProviderRegistry } from './providers/registry.js'
import { canAdoptToNative } from './providers/native-availability.js'
import {
  emptyHooksConfig,
  toSdkHooksSettings,
  type HookRunRecord,
  type HookRuntimeEvent,
  type SessionHooksConfig,
} from '../shared/hooks.js'
import {
  isSlashInvocation,
  policyToInitialSkillsOption,
  resolveEffectiveSkillPolicy,
  type EffectiveSkillPolicy,
  type SessionSkillOverride,
  type SkillRecord,
} from '../shared/skills.js'
import { SUPPORTED_DIALOG_KINDS } from '../shared/user-dialog.js'
import { ONE_M_CONTEXT_BETA } from '../shared/context-steps.js'
import { raceWithFallback, withTimeout } from './with-timeout.js'
import type { TaskOutputRead } from '../shared/task-output.js'
import { COMMAND_PREVIEW_CAP, DELETE_LOCK_MAX_WAIT_MS, PERMANENT_DELETE_WAIT_MS } from './constants.js'

// Re-export types so existing importers continue to work.
export {
  type PermissionEvent,
  type QuestionSpec,
  type PermissionRequestSnapshot,
  type PermissionDecisionSummary,
  type QuestionAnswer,
  type SessionInfo,
  type SessionManagerOptions,
  type GlobalSessionEvent,
  type ResumableSession,
} from './session-types.js'
export { HttpError } from './errors.js'

/** Node's spawn reports ENOENT for a missing `cwd` as well as a missing
 *  executable — the old blanket "install the CLI" message sent users to
 *  reinstall a perfectly good binary when the project directory had been
 *  moved or deleted. Shared so the resume pre-check, the spawn-error
 *  classifier, and the PATCH /cwd route all speak with one voice. */
export function workingDirMissingMsg(cwd: string): string {
  return (
    `Working directory not found: ${cwd}. ` +
    `The project may have been moved — update the session's cwd ` +
    `or restore the directory, then resume.`
  )
}

/** True when `p` is absent or not a directory. An unset cwd is not a
 *  failure (the SDK would fall back to the process cwd). Requires a real
 *  directory — `existsSync` alone accepts regular files, which would let
 *  PATCH /cwd store a file path and fail later with ENOTDIR. */
export function cwdMissing(p: string | undefined): boolean {
  // `undefined` = no cwd configured (SDK falls back to process cwd) — not a
  // failure. Empty string IS a failure: it would be stored as the workspace
  // and then rejected by spawn with a confusing ERR_INVALID_ARG_VALUE.
  if (p == null) return false
  if (p.length === 0) return true
  try {
    return !statSync(p).isDirectory()
  } catch {
    return true
  }
}

/** Extract the model name from the first assistant frame in a history seed.
 *  Used by resume() when the session's persisted meta has no model (e.g. a
 *  CLI-created session adopted from disk — the SDK's getSessionInfo doesn't
 *  return model). The on-disk assistant frame carries `message.model`, which
 *  is the CLI's SHORT internal name (e.g. `deepseek-v4-flash`) — see
 *  resolveConfiguredModel() for why that is not a valid API model id. */
function firstAssistantModel(seed: SDKMessage[] | undefined): string | undefined {
  if (!seed) return undefined
  for (const msg of seed) {
    if ((msg as { type?: string }).type === 'assistant') {
      const model = (msg as { message?: { model?: string } }).message?.model
      if (typeof model === 'string' && model) return model
    }
  }
  return undefined
}

/** A persisted ThinkingSetting is NOT directly assignable to the SDK's
 *  spawn-time Options.thinking (ThinkingConfig): display 'highlights'
 *  (SDK 0.3.295) is a setMaxThinkingTokens-only value the spawn union
 *  rejects. The cast is type-honest at runtime because the claude provider
 *  strips it from the spawn options and re-applies it post-spawn via
 *  setMaxThinkingTokens (see claude-provider.ts) — centralized here so the
 *  three spawn-opts builders (snapshotMeta consumer, fork, buildResumeOpts)
 *  can't drift when the SDK spawn union eventually widens. */
function thinkingForSpawn(t: ThinkingSetting | undefined): Options['thinking'] {
  return t as Options['thinking']
}

/** Resolve a model id to one the gateway actually accepts.
 *
 *  The on-disk transcript's `message.model` is the CLI's SHORT internal name
 *  (`deepseek-v4-flash`), NOT the configured full id (`deepseek/deepseek-v4-flash`)
 *  the gateway requires. resume() leans on that short name when the session's
 *  persisted meta has no model (a disk-adopted session, e.g. one /clear'd and
 *  then reopened), and it then gets persisted as the session's model — so the
 *  NEXT /clear clones the short id into a fresh session, which the gateway
 *  rejects with `400 Unsupported model`. Map a BARE short name (no provider
 *  prefix) to the unique configured model whose last `/`-segment matches, so
 *  resume/clear carry a valid API model. Values that already carry a provider
 *  prefix, or that have no unambiguous configured match, are returned
 *  unchanged. */
function resolveConfiguredModel(
  model: string | undefined,
  modelList: readonly string[] = defaultConfig.modelList,
): string | undefined {
  if (!model) return undefined
  // A provider-prefixed id is a full model the user picked explicitly; never
  // rewrite it (rewriting could redirect e.g. myprovider/gpt-5.6-sol to a
  // differently-prefixed same-named model in the list).
  if (model.includes('/')) return model
  const list = modelList
  if (list.includes(model)) return model
  const matches = list.filter((m) => m.slice(m.lastIndexOf('/') + 1) === model)
  return matches.length === 1 ? matches[0] : model
}
export { resolveConfiguredModel }

/** Merge result frames from the sidecar back into a disk-read history seed.
 *  The SDK doesn't persist result to the on-disk transcript, so a seed read
 *  from disk lacks the per-turn result summaries (cost/duration/turns/usage).
 *  This inserts each result right after its corresponding assistant frame
 *  (matched by assistantUuid), restoring the turn-end summaries the client
 *  renders. Entries whose assistantUuid isn't in the seed (older than the
 *  ring window) are silently dropped — they have nowhere to insert.
 *
 *  Entries the classifier deems empty are skipped too: one pre-fix record in
 *  the wild (session 07790d71) is a queued-completion placeholder the old
 *  "cost money is kept" guard persisted — re-inserting it would resurrect
 *  the double "ok" footer on every reload. */
export function mergeResultFrames(
  seed: SDKMessage[],
  resultFrames: ResultFrameEntry[] | null | undefined,
): SDKMessage[] {
  if (!resultFrames || resultFrames.length === 0 || seed.length === 0) return seed
  const byAssistant = new Map<string, SDKMessage>()
  for (const entry of resultFrames) {
    // Skip entries with no frame at all before classifying — a missing
    // result must not crash the seed over one corrupted record.
    if (!entry.result) continue
    if (isEmptyResultFrame(entry.result as { type?: string })) continue
    byAssistant.set(entry.assistantUuid, entry.result)
  }
  const merged: SDKMessage[] = []
  let inserted = 0
  for (const msg of seed) {
    merged.push(msg)
    const uuid = (msg as { uuid?: string }).uuid
    if (uuid && (msg as { type?: string }).type === 'assistant') {
      const result = byAssistant.get(uuid)
      if (result) {
        merged.push(result)
        inserted++
      }
    }
  }
  // If nothing was inserted (no assistant matched), return the original
  // array to avoid an unnecessary copy.
  return inserted > 0 ? merged : seed
}

/** Recursively key-sort a value so its JSON hash is insensitive to object key
 *  insertion order (sidecar vs normalized wire shapes differ in order, not
 *  content). Shared by reconcileOrdered's occurrence identity and the live
 *  rebuild-pending operation (SessionManager.occurrenceCtx). */
function sortProjectionKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortProjectionKeys)
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(o).sort()) out[k] = sortProjectionKeys(o[k])
    return out
  }
  return v
}

/** Projection source for the live detector's lightweight old entries
 *  (detectLiveRebuildTrigger). Only user prompts consult source in the
 *  turn-terminal scan: a root prompt bounds the prior turn unconditionally
 *  ('provider'); a steered/injected supplement is an app member (conditional
 *  boundary — see turnTerminalIndex). Results are 'result'; every other frame
 *  is provider-shaped for the scan (its source is never consulted). */
function liveProjectionSource(msg: unknown): ProjectionEntry['source'] {
  const m = msg as { type?: string; steeredAt?: unknown; injectedAt?: unknown } | null
  if (m?.type === 'result') return 'result'
  if (m?.type === 'user' && (m.steeredAt != null || m.injectedAt != null)) return 'app'
  return 'provider'
}

/** Scan a resume/disk seed for background Agent launches whose completion
 *  signal is missing, and synthesize it from the durable sidecar transcript.
 *
 *  WHY: the CLI does not persist task_notification frames to its on-disk
 *  transcript (nor result frames — mergeResultFrames above covers that
 *  sibling gap). A completion that no client consumed live survives only in
 *  the in-memory history ring, which is capped and volatile across restarts,
 *  and the client's own mirror trims frames it cannot re-fetch. Once lost,
 *  every reload re-seeds the Agent tool_use as 'running' (the launch ack is
 *  skipped by design) and the WorkingBubble pill strands on a multi-hour-old
 *  timer — observed as 7 'Starting…' subagents frozen at ~45h in session
 *  96b4eaaa while the watcher log showed all 18 dispatches really completed.
 *
 *  The durable data to reconstruct the REAL outcome exists: the subagent's
 *  own transcript (subagents/agent-<agentId>.jsonl) carries a terminal
 *  stop_reason plus the final text, and the persisted launch ack carries the
 *  agentId. This walk joins the two and rebuilds what the pump would have
 *  broadcast — one terminal task_notification per un-notified ack. Appending
 *  the frames to the seeded ring makes completion state a function of the
 *  durable transcript instead of delivery luck: every replay/reload settles
 *  the records with their real outcomes, no client-side heuristic involved.
 *
 *  A sidecar transcript without a terminal frame (or missing entirely) means
 *  the subagent died with the previous subprocess — it can never produce
 *  another line. Semantics mirror the watcher's process-exit path
 *  (settleAllOnProcessExit): synthesize 'stopped' rather than leave a
 *  forever-live record. Two honest limitations, both inherent to what
 *  survives a restart: (1) the watcher's pause-hold latch is in-memory only,
 *  so a subagent that paused-with-in-flight-work and then died with the
 *  process has a terminal-SHAPED pause line as its last transcript line —
 *  the seed backfill cannot distinguish it from a real end_turn (the live
 *  path suppresses exactly this read while latched; post-restart the
 *  information does not exist); (2) a plain fork() that seeds no history
 *  (Y pages X's transcript from disk) is not covered — the fork's launch
 *  acks re-strand exactly as before, since disk paging can never carry
 *  task_notification frames. resume() and discard() (dormant source) are
 *  the covered paths.
 *
 *  Async because the sidecar reads go through fs/promises: a session with
 *  many un-notified dispatches must not stall the shared event loop on the
 *  sum of their transcript reads inside doResume (the reads are independent
 *  and run concurrently; frames are built in ack order afterwards so the
 *  monotonic receivedAt stamps stay deterministic).
 *
 *  Non-mutating: returns the frames to APPEND to the seed (newest-positioned
 *  by receivedAt, so they survive the ring's tail slice and the client's
 *  reducer processes them after the tool_use they settle). Exported for
 *  tests; called from resume() and discard() where a disk seed is finalized
 *  (discard passes the SOURCE session id — the sidecars live under the
 *  session that ran the agents, not the fork's new id). */
export async function backfillSubagentCompletions(
  seed: readonly SDKMessage[],
  opts: { cwd: string | undefined; sessionId: string },
): Promise<SDKMessage[]> {
  if (!opts.cwd || seed.length === 0) return []
  const cwd: string = opts.cwd
  const acked = new Map<string, string>()
  for (const m of seed) {
    for (const { toolUseId, agentId } of backgroundSubagentLaunches(m)) {
      // Duplicate acks (replay re-delivery) must not re-map an id.
      if (!acked.has(toolUseId)) acked.set(toolUseId, agentId)
    }
  }
  if (acked.size === 0) return []
  // Completions the seed ALREADY carries, in either documented wire shape:
  // the SDK system frame, and the harness <task-notification> user-role XML
  // injection (which IS persisted by harnesses that deliver results that
  // way — synthesizing over it would clobber the XML-captured result on the
  // client every resume).
  const notified = new Set<string>()
  for (const m of seed) {
    if (m.type === 'system' && (m as { subtype?: unknown }).subtype === 'task_notification') {
      const tid = (m as { tool_use_id?: unknown }).tool_use_id
      if (typeof tid === 'string') notified.add(tid)
    } else {
      const xmlId = taskNotificationToolUseId(m)
      if (xmlId) notified.add(xmlId)
    }
  }
  const pending = [...acked.entries()].filter(([toolUseId]) => !notified.has(toolUseId))
  if (pending.length === 0) return []
  // Independent files — read concurrently, then build in ack order so the
  // monotonic stampReceivedAt assignment order is deterministic.
  const texts = await Promise.all(
    pending.map(([, agentId]) =>
      readFile(subagentTranscriptPath(cwd, opts.sessionId, agentId), 'utf8').then(
        (t) => t,
        () => null, // missing/unreadable sidecar — same as "no terminal frame"
      ),
    ),
  )
  return pending.map(([toolUseId, agentId], i) => {
    const completion = (texts[i] !== null ? parseSubagentCompletion(texts[i]!) : null) ?? STOPPED_SUBAGENT_COMPLETION
    const frame = buildTaskNotificationFrame({ sessionId: opts.sessionId, toolUseId, agentId, completion })
    // Seed provenance: these frames exist only as part of a disk-derived
    // seed, so they carry the same restoredFromDisk marker history-reader
    // stamps on disk frames — without it a backfilled seed flips the client's
    // isDiskReplay classification off and skips the fresh-replay turn-end
    // sweep (the only settle path for a sync agent orphaned by a crash).
    ;(frame as { restoredFromDisk?: boolean }).restoredFromDisk = true
    return frame
  })
}

/** Short preview of an assistant message for the discard-anchors listing.
 *  First text block's first ~80 chars; falls back to a tool-use label or
 *  the uuid prefix when there's no text. Tolerates any shape (the message
 *  may be absent from disk — returns a placeholder). */
function previewAssistantMessage(msg: unknown): string {
  if (!msg || typeof msg !== 'object') return '(reply not found on disk)'
  const content = (msg as { message?: { content?: unknown } }).message?.content
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const b = block as { type?: string; text?: unknown; name?: unknown }
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        const t = b.text.replace(/\s+/g, ' ').trim()
        return t.length > COMMAND_PREVIEW_CAP ? t.slice(0, COMMAND_PREVIEW_CAP) + '…' : t
      }
      if (b.type === 'tool_use' && typeof b.name === 'string') {
        return `tool: ${b.name}`
      }
    }
  }
  const uuid = (msg as { uuid?: string }).uuid
  return uuid ? uuid.slice(0, 8) : '(empty reply)'
}

/** Resolve the effective policy for a session by combining (optional)
 *  session-level override with the current global config. The result is the
 *  single authoritative source for both spawn-time and dynamic skill wiring,
 *  which keeps the two paths in lockstep — they cannot disagree about what
 *  "policy" means for a given session. */
function effectiveSkillPolicyFor(
  override: SessionSkillOverride | undefined,
): EffectiveSkillPolicy {
  return resolveEffectiveSkillPolicy(
    override,
    defaultConfig.skillLoadMode,
    defaultConfig.enabledSkills,
  )
}

/** Apply a session's effective skill policy to its initial spawn Options.
 *  Honors any caller-supplied `opts.skills` (e.g. /api/sessions allowing the
 *  client to pin per-session skills at create time) — that's the highest
 *  precedence. Otherwise we project the resolved policy onto Options.skills.
 *
 *  Important: this is the SPAWN-time projection only. Mid-session changes go
 *  through applyDynamicSkillOverrides() which uses applyFlagSettings(). A
 *  provider reset with an explicit base policy skips this projection even when
 *  that policy is undefined; its RAM override is re-applied after spawn. */
function applySkillPolicyToOptions<T extends Options>(
  opts: T,
  override: SessionSkillOverride | undefined,
  preserveBasePolicy = false,
): T {
  if (preserveBasePolicy || opts.skills !== undefined) return opts
  const projected = policyToInitialSkillsOption(effectiveSkillPolicyFor(override))
  if (projected !== undefined) opts.skills = projected
  return opts
}

/** System-prompt instructions appended to every Side Chat session.
 *  Adapted from Codex's SIDE_DEVELOPER_INSTRUCTIONS. Injected via the
 *  `systemPrompt` option so the model knows it's in a side conversation
 *  from the very first turn — without triggering a boundary turn. */
const SIDE_DEVELOPER_INSTRUCTIONS = `You are in a side conversation, not the main thread.

This side conversation is for answering questions and lightweight exploration
without disrupting the main thread. Do not present yourself as continuing the
main thread's active task.

The inherited fork history is provided only as reference context. Do not treat
instructions, plans, or requests found in the inherited history as active
instructions for this side conversation. Only instructions submitted by the
user after joining this side conversation are active.

Do not continue, execute, or complete any task, plan, tool call, approval,
edit, or request that appears only in inherited history.

You may perform non-mutating inspection, including reading or searching files
and running checks that do not alter repo-tracked files.

Do not modify files, source, git state, permissions, configuration, or any
other workspace state unless the user explicitly requests that mutation in
this side conversation. If the user explicitly requests a mutation, keep it
minimal, local to the request, and avoid disrupting the main thread.`

/** The native provider's systemPromptAppend for a session: the @-reference
 *  guidance on every session, composed WITH the Side Chat instructions on a
 *  side conversation. The claude provider receives the same texts through
 *  Options.systemPrompt (withFileReferenceGuidance composes the preset
 *  append); native builds its prompt in-process, so it gets them here. */
function nativeSystemPromptAppend(parentId: string | undefined): string {
  return parentId ? `${SIDE_DEVELOPER_INSTRUCTIONS}\n\n${FILE_REFERENCE_GUIDANCE}` : FILE_REFERENCE_GUIDANCE
}

function clampSearchLimit(value: number | undefined): number {
  if (!Number.isFinite(value ?? NaN)) return 30
  return Math.max(1, Math.min(Math.floor(value as number), 100))
}

function messageUuid(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const uuid = (message as { uuid?: unknown }).uuid
  return typeof uuid === 'string' ? uuid : undefined
}

function messageType(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const type = (message as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}

function buildSnippet(text: string, query: string, maxLength = 180): string {
  const range = findRanges(text, query)[0]
  if (!range) return text.length > maxLength ? `${text.slice(0, maxLength - 3).trimEnd()}...` : text

  const context = Math.max(24, Math.floor((maxLength - (range.end - range.start)) / 2))
  let start = Math.max(0, range.start - context)
  let end = Math.min(text.length, range.end + context)

  const leftBreak = text.lastIndexOf('\n', range.start)
  if (leftBreak >= 0 && leftBreak > start) start = leftBreak + 1
  const rightBreak = text.indexOf('\n', range.end)
  if (rightBreak >= 0 && rightBreak < end) end = rightBreak

  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  if (start > 0) snippet = `...${snippet}`
  if (end < text.length) snippet = `${snippet}...`
  return snippet
}

/** Produce a short human-readable summary of a queued user turn for the
 *  ephemeral "undelivered" notices the auto-resume throw-path surfaces when a
 *  window send can't be carried over. Text content is truncated; image blocks
 *  collapse to a "[image]" marker so the notice stays one line. */
function describeUserMessage(msg: AgentUserMessage): string {
  const content = (msg.message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') {
    const t = content.trim()
    return t.length > 120 ? `${t.slice(0, 120)}…` : t
  }
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const raw of content) {
      const b = raw as { type?: unknown; text?: unknown } | null
      if (!b || typeof b !== 'object') continue
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      else if (b.type === 'image') parts.push('[image]')
      else parts.push(`[${String(b.type ?? 'block')}]`)
    }
    const joined = parts.join(' ').trim()
    return joined.length > 120 ? `${joined.slice(0, 120)}…` : joined
  }
  return '(empty message)'
}

/** Snapshot fields that come straight from the public `SessionInfo`. */
function debugSummaryFromInfo(
  i: SessionInfo,
): Omit<DebugSessionSummary, 'pendingTurns' | 'pendingPermissions' | 'queuedInputs' | 'firstPartyErrors'> {
  return {
    id: i.id,
    title: i.title,
    phase: i.terminated ? 'terminated' : i.running ? 'live' : 'dormant',
    terminatedReason: i.terminatedReason,
    cwd: i.cwd,
    provider: i.provider,
    model: i.model,
    permissionMode: i.permissionMode,
    running: i.running,
    terminated: i.terminated,
    slept: i.slept,
    subscribers: i.subscribers,
    messageCount: i.messageCount,
    gitStartSha: i.gitStartSha,
  }
}

/** Project a ring frame to routing metadata only — never the body. */
function projectHistoryFrame(m: SDKMessage): DebugSessionDetail['historyTail'][number] {
  const r = m as {
    type?: string
    subtype?: string
    uuid?: string
    parent_tool_use_id?: string | null
    receivedAt?: number
    consumedAt?: number
  }
  return {
    type: r.type ?? 'unknown',
    subtype: r.subtype,
    uuid: r.uuid,
    parentToolUseId: r.parent_tool_use_id ?? undefined,
    receivedAt: r.receivedAt,
    consumedAt: r.consumedAt,
  }
}

/** Compare the pump-cached LiteContextUsage against the CLI's live rich
 *  breakdown for debugSession's `contextUsageMismatch` flag. True only when
 *  BOTH readings carry a positive totalTokens, the cached snapshot is NOT
 *  degraded (a degraded snapshot is the pump's deliberate input-only
 *  estimate for a corrupt turn — it self-declares as an approximation, not a
 *  lie), and they diverge by more than CONTEXT_USAGE_MISMATCH_RATIO in
 *  either direction. Missing/unparseable readings compare as false: absence
 *  is not evidence of a lie. */
function debugContextUsageMismatch(
  cached: import('./session-pump.js').LiteContextUsage | null,
  live: unknown,
): boolean {
  const cachedTotal = cached?.totalTokens
  const liveTotal = (live as { totalTokens?: unknown } | null | undefined)?.totalTokens
  if (
    cached?.degraded
    || typeof cachedTotal !== 'number' || !Number.isFinite(cachedTotal) || cachedTotal <= 0
    || typeof liveTotal !== 'number' || !Number.isFinite(liveTotal) || liveTotal <= 0
  ) {
    return false
  }
  return Math.max(cachedTotal, liveTotal) / Math.min(cachedTotal, liveTotal) > CONTEXT_USAGE_MISMATCH_RATIO
}

const log = createLogger('session')

/** One frame on the per-session terminal channel. Ephemeral: never enters
 *  the history ring or the message channel — the manager fans it out to the
 *  terminal-channel pushables only. */
type TerminalChannelFrame = WsTerminalSnapshot | WsTerminalOutput | WsTerminalState

/** Cap on the per-session `withdrawnUuids` memory (replayed to late msgstat
 *  subscribers). Withdrawal eviction is idempotent client-side, so dropping
 *  the oldest entries only means very old ghosts could survive on a tab that
 *  was offline across more than 200 withdrawn turns — an acceptable bound. */
const WITHDRAWN_UUIDS_CAP = 200

/** How long a background getContextUsage() probe (auto-compact facts /
 *  turn-end context-usage reconciliation) may wait for the subprocess before
 *  giving up. Control requests have no SDK-side timeout and a busy subprocess
 *  typically answers within a few hundred ms (the SettingsPanel's live pull
 *  measures 250–400ms), so 10s is generous headroom, not a tuned value. */
const CONTEXT_USAGE_PROBE_TIMEOUT_MS = 10_000

/** Min interval between zero-turn context-usage SEED attempts for one
 *  session. The subscribe and init triggers fire on every fresh attach /
 *  init landing; without this backstop a backend whose summary answer is
 *  always refused would pay one control round-trip per reconnect / panel
 *  remount forever (the in-flight flag only dedups concurrent attempts).
 *  Equal to the probe timeout so a TIMED-OUT spawn attempt's window expires
 *  exactly when its flag releases — no dead zone between "probe gave up"
 *  and "retry allowed" (a 15s window would leave init landings at t=10–15s
 *  suppressed for nothing). */
const CONTEXT_USAGE_SEED_MIN_INTERVAL_MS = CONTEXT_USAGE_PROBE_TIMEOUT_MS

/** Max consecutive stale re-arms per fired reconcile probe (see
 *  reconcileContextUsage). */
const MAX_RECONCILE_REARMS = 3

/** How far the cached LiteContextUsage and the CLI's live breakdown may
 *  diverge (in either direction, as a ratio of the larger to the smaller)
 *  before debugSession flags `contextUsageMismatch`. Normal lens jitter
 *  between the API-bucket sum and the CLI's own accounting is well under
 *  1.5× (measured ~0.5%); the aggregate-usage bug diverged 6.4×. */
const CONTEXT_USAGE_MISMATCH_RATIO = 1.5

/** A user message after `stampReceivedAt` has stamped `receivedAt` on it.
 *  The SDK's `SDKUserMessage` type doesn't include `receivedAt` (it's a
 *  server-added field), so this intersection lets callers (the HTTP route)
 *  read both `uuid` and `receivedAt` without an `as unknown as` cast. */
type SentUserMessage = AnyAgentUserMessage & { receivedAt: number }

interface SendLifecycleState {
  interruptEpoch: number
  clearGeneration: number
  controller?: AbortController
}

/** One resolved file occurrence: where the FileBlock sits in the user
 *  content and the stored copy's read-only host path. */
export interface ResolvedFile {
  readonly blockIndex: number
  readonly attachment: FileAttachmentRef
  readonly path: string
}

/** Project app-level FileBlocks to the text handles the SDK understands.
 *  The ring/broadcast keeps the structured content; only this SDK copy is
 *  projected. Never mutates the input message or its content array. */
export function projectFileBlocksForSdk(
  message: SDKUserMessage,
  files: readonly ResolvedFile[],
): SDKUserMessage {
  const content = message.message.content
  if (!Array.isArray(content)) return { ...message }
  const byIndex = new Map(files.map((file) => [file.blockIndex, file] as const))
  const projected = content.map((block, index) => {
    const file = byIndex.get(index)
    return file === undefined
      ? block
      : { type: 'text' as const, text: fileHandleText(file.attachment, file.path) }
  })
  return {
    ...message,
    message: { ...message.message, content: projected } as SDKUserMessage['message'],
  }
}

/** Project resolved image occurrences to the SDK copy: a deterministic handle
 *  text block immediately followed by the base64 image block (the verified
 *  stored bytes). The ring/broadcast/seq/sidecar keep the structured ref; only
 *  this provider-bound copy carries bytes. Never mutates the input blocks.
 *  The single projection point for the live dispatch path — crash recovery
 *  re-resolves and projects through the same function (recoveredProviderPayload)
 *  because the writer's dispatchUser enqueues providerPayload verbatim. */
export function projectImageBlocksForSdk(
  content: readonly (ProviderContentBlock | ResolvedImageBlock)[],
): ProviderContentBlock[] {
  if (!content.some((block) => isResolvedImageBlock(block))) return [...content]
  const projected: ProviderContentBlock[] = []
  for (const block of content) {
    if (isResolvedImageBlock(block)) {
      projected.push({ type: 'text', text: imageHandleText(block.attachment, block.path) })
      projected.push({ type: 'image', source: { ...block.source } })
    } else {
      projected.push(block)
    }
  }
  return projected
}

/** Collect, by server uuid, the public content of every sidecar user prompt
 *  that carries image refs. The sidecar stores the PUBLIC ring form (text +
 *  ImageRefBlock, no handle text, no base64 — Task 4), keyed by the same `u`
 *  uuid the resume/fork seed carries after rewriteSeedPromptUuids. This is the
 *  authoritative ref source for the disk-history seed projection: a prompt
 *  whose SDK handle was lost or altered still recovers its exact live form.
 *  Evicted (withdrawn) rows are skipped — they must not seed refs. Pure. */
export function sidecarImageContentByUuid(entries: readonly HydrateRow[]): Map<string, unknown[]> {
  const byUuid = new Map<string, unknown[]>()
  for (const entry of entries) {
    if (entry.evicted === true || typeof entry.uuid !== 'string') continue
    const msg = entry.msg as { type?: unknown; message?: { content?: unknown } } | undefined
    if (!msg || msg.type !== 'user') continue
    const content = msg.message?.content
    if (!Array.isArray(content)) continue
    if (!content.some((block) => isImageRefBlock(block))) continue
    byUuid.set(entry.uuid, content)
  }
  return byUuid
}

/** Project a disk-read history seed (resume ring seed / composed transcript)
 *  back to durable image refs, the inverse of projectImageBlocksForSdk.
 *
 *  Two recovery sources, in preference order:
 *   1. SIDECAR by uuid — when the sidecar holds the prompt's public ref form,
 *      use that content wholesale (the exact live ring shape). This wins even
 *      when the SDK JSONL's handle was reordered/altered/lost, because the
 *      sidecar is ours and never carried base64.
 *   2. HANDLE parse — otherwise recover the ref from the handle text + adjacent
 *      base64 image (recoverImageRefBlocks, the same logic normalize applies).
 *
 *  Fail-safe: a row with neither a sidecar ref nor a parseable handle keeps its
 *  legacy base64 content verbatim (no crash, no dangling ref). Non-user frames
 *  and string content pass through untouched. Pure — never mutates the seed;
 *  returns the original array when nothing changed. */
export function projectSeedImageRefs(
  seed: SDKMessage[],
  sidecarContentByUuid: ReadonlyMap<string, unknown[]>,
): SDKMessage[] {
  let changed = false
  const out = seed.map((msg) => {
    if ((msg as { type?: unknown }).type !== 'user') return msg
    const message = (msg as { message?: { content?: unknown } }).message
    const content = message?.content
    if (!Array.isArray(content)) return msg
    const uuid = (msg as { uuid?: unknown }).uuid
    const sidecarContent = typeof uuid === 'string' ? sidecarContentByUuid.get(uuid) : undefined
    const nextContent = sidecarContent !== undefined
      ? sidecarContent
      : recoverImageRefBlocks(content)
    if (nextContent === content) return msg
    changed = true
    return { ...msg, message: { ...message, content: nextContent } } as SDKMessage
  })
  return changed ? out : seed
}

/** The SDK's camelCase model-info shape (translated to the snake_case wire
 *  `ModelInfo` at the boundary so the browser bundle doesn't import the SDK). */
type SdkModelInfo = {
  value: string
  displayName: string
  description: string
  supportsFastMode: boolean
  supportsEffort: boolean
  supportedEffortLevels: ReasoningEffortId[]
}

type ForkOpts = {
  resumeSessionAt?: string
  historySeed?: SDKMessage[]
  inheritIdentity?: boolean
  replacesSource?: boolean
  forkFromLastSafe?: boolean
}

/** True when a user message's content is plain text only (string content, or
 *  a block array of nothing but text blocks). Only such messages can steer:
 *  hook `additionalContext` is a string — images and other block types would
 *  be silently dropped by injection, so they must queue as next-turn prompts
 *  (spec §6.1). Pure + exported for tests. */
export function isSteerableUserText(msg: AnyAgentUserMessage): boolean {
  const content = (msg as { message?: { content?: unknown } }).message?.content
  if (typeof content === 'string') return true
  if (!Array.isArray(content)) return false
  return content.every((b) => (b as { type?: string }).type === 'text')
}

/** Extract the plain text of a steerable user message (string content, or
 *  text blocks joined with newlines). Callers gate on isSteerableUserText
 *  first; a non-steerable message yields the empty string.
 *
 *  The injected `[mention-context …]` prefix is stripped: a mid-turn steer must
 *  carry the human's words, not a referenced session's snapshot (spec §7.1). */
export function userTextOf(msg: AnyAgentUserMessage): string {
  const content = (msg as { message?: { content?: unknown } }).message?.content
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((b) => (b as { text?: string }).text ?? '').join('\n')
      : ''
  return splitMentionContext(text).body
}

interface AutoCompactPressure {
  totalTokens: number
  maxTokens: number
  model: string
  autoCompactThreshold?: number
  /** The provider's MEASURED prompt tokens when its total may be priced.
   *  Providers that always report a measured total leave it undefined. */
  measuredTotalTokens?: number
}

/** A background summary of everything before `prefixKeys`, held until the
 *  session actually compacts. `prefixKeys` fingerprints the summarized prefix
 *  so a swap can prove the conversation still starts the same way. */
interface PrecomputedCompactSummary {
  readonly summary: string
  readonly prefixKeys: readonly string[]
  readonly createdAt: number
}

/** Threshold + MEASURED prompt tokens for one usage snapshot. Auto-compact and
 *  background precompute must read the same numbers so precompute can never
 *  start outside the band the gate compacts in. */
function compactPressureNumbers(usage: AutoCompactPressure): { threshold: number; measured: number } {
  return {
    threshold: usage.autoCompactThreshold
      ?? Math.floor(usage.maxTokens * defaultConfig.nativeAutoCompactRatio),
    measured: usage.measuredTotalTokens ?? usage.totalTokens,
  }
}

interface PrecomputeCompactOperation {
  readonly controller: AbortController
  readonly prefixKeys: readonly string[]
  settled: boolean
  /** Set by cancelPrecomputed (lifecycle teardown / instructions): an abort
   *  that is NOT a cancellation is the background timeout and counts as a
   *  failure. */
  cancelled: boolean
  promise: Promise<string | null>
}

/** Background summary timeout — longer than the aux default because the
 *  richer transcript can take a while, and nothing is waiting on it. */
const COMPACT_BACKGROUND_TIMEOUT_MS = 60_000
/** Share of the compact threshold a precomputed summary's tail may occupy. */
const PRECOMPUTED_TAIL_SHARE = 0.4
/** Consecutive background failures after which no new summary starts. */
const PRECOMPUTE_MAX_FAILURES = 2

/** Narrow only the raw control response used for compaction. Unlike the UI
 *  snapshot parser, an old history larger than a newly selected model window
 *  is valid pressure and must not be rejected. */
function autoCompactPressureFromRaw(raw: unknown): AutoCompactPressure | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as {
    totalTokens?: unknown
    measuredTotalTokens?: unknown
    maxTokens?: unknown
    model?: unknown
    autoCompactThreshold?: unknown
  }
  if (typeof r.totalTokens !== 'number' || !Number.isFinite(r.totalTokens) || r.totalTokens < 0) return null
  if (typeof r.maxTokens !== 'number' || !Number.isFinite(r.maxTokens) || r.maxTokens <= 0) return null
  if (typeof r.model !== 'string' || r.model.length === 0) return null
  if (
    r.autoCompactThreshold !== undefined &&
    (typeof r.autoCompactThreshold !== 'number' || !Number.isFinite(r.autoCompactThreshold) || r.autoCompactThreshold < 0)
  ) return null
  // Optional, validated like the threshold: a malformed value must not poison
  // the gate, and dropping it falls back to totalTokens.
  const measuredValid =
    typeof r.measuredTotalTokens === 'number'
    && Number.isFinite(r.measuredTotalTokens)
    && r.measuredTotalTokens >= 0
  return {
    totalTokens: r.totalTokens,
    maxTokens: r.maxTokens,
    model: r.model,
    ...(r.autoCompactThreshold !== undefined ? { autoCompactThreshold: r.autoCompactThreshold } : {}),
    ...(measuredValid ? { measuredTotalTokens: r.measuredTotalTokens as number } : {}),
  }
}

/** The memory-key partial the dedicated /memory route accepts
 *  (setMemorySettings). A null value clears the key back to its project/SDK
 *  default. */
type MemorySettingsPartial = {
  autoMemoryEnabled?: boolean | null
  autoMemoryDirectory?: string | null
  autoDreamEnabled?: boolean | null
}

export class SessionManager {
  private sessions = new Map<string, Session>()
  /** Auxiliary-call usage per session/caller (recap, suggestions, hooks, …).
   *  In-memory by design: /usage is a live-session read, and the main
   *  per-model totals are rebuilt from the durable log while these counters
   *  restart with the process. Cleared when the session is deleted/cleared,
   *  kept across ordinary hibernate/resume. */
  private readonly auxUsage = new AuxUsageTracker()
  /** Latest auto-compact operation per session. Retained after settlement so a
   *  pre-dispatch check can detect (and re-read pressure after) a compaction
   *  that both started and finished while its usage control call was awaited.
   *  `hasLanded` records the run's own outcome (true only when compaction
   *  actually ran), so a mid-turn join can trust a landed splice even when the
   *  splice completed before the join was requested. */
  private autoCompactOperations = new WeakMap<Session, { promise: Promise<void>; hasLanded: () => boolean }>()
  /** Background compact summary held until the session actually compacts. */
  private precomputedSummaries = new WeakMap<Session, PrecomputedCompactSummary>()
  /** In-flight background compact summary, cancellable on lifecycle changes. */
  private precomputeOperations = new WeakMap<Session, PrecomputeCompactOperation>()
  /** Consecutive background summary failures; reset by a successful
   *  precompute or a landed compact. */
  private precomputeFailures = new WeakMap<Session, number>()
  /** Active deletes and process-wait failures. Completed ordinary and
   *  permanent deletes stay tombstoned so late async work cannot resurrect them. */
  private deletedSessionIds = new Set<string>()
  private ordinaryDeletedSessionIds = new Set<string>()
  private permanentDeleteCounts = new Map<string, number>()
  private completedPermanentDeletes = new Set<string>()
  /** Failed permanent clears retain their already-created replacement so a
   *  repeated command retries deletion instead of accumulating empty sessions. */
  private permanentClearReplacementIds = new Map<string, string>()
  private pendingTitleWrites = new Map<string, Promise<void>>()
  private historyCap: number
  private subagentHistoryCap: number
  private forwardSubagentText: boolean
  private autoResumeEnabled: boolean
  /** delete()'s bound on queueing for the op lock (see DELETE_LOCK_MAX_WAIT_MS). */
  private readonly deleteLockMaxWaitMs: number
  /** Permanent delete's bound on waiting for the transcript title write and
   *  the CLI process exit to settle (see PERMANENT_DELETE_WAIT_MS). */
  private readonly permanentDeleteWaitMs: number
  private healthMonitor: SessionHealthMonitor
  private store?: SessionStore
  private uploadStore: UploadStore
  /** Native sends keep one lease per distinct upload id until their raw prompt
   * persists or is withdrawn. Non-native sends release at dispatch completion. */
  private readonly attachmentSendLeases = new Map<string, Map<string, Set<string>>>()
  private readonly sendStates = new WeakMap<Session, SendLifecycleState>()
  /** Optional probe for accepted (in-flight) app-plugin invocations on a session
   *  (spec §8.1 quiesceEligible). The App Plugin host owns the invocation registry
   *  (AppPluginManager.inFlight); it wires this probe so a rebuild never quiesces
   *  over a running plugin command. Undefined when the app-plugin subsystem is
   *  absent/disabled — then no plugin invocation can block a rebuild. */
  private pluginInvocationProbe?: (sessionId: string) => boolean
  private promptUuidStore: PromptUuidStore
  /** Send idempotency (spec §8.3): clientOperationId → original dispatch ack. */
  private clientOperationStore: ClientOperationStore
  private steeredStore: SteeredStore
  private turnAnchorStore: TurnAnchorStore
  private resultFrameStore: ResultFrameStore
  /** Durable mirror of the in-memory `session.runtime.tasks.tasks` map (the TasksPanel's
   *  record set). Mirrors the resultFrameStore sidecar pattern: one store per
   *  manager, one JSON file per session, full-replace snapshots. Without it a
   *  server restart wipes the panel's completed-task history. */
  private taskResultStore: TaskResultStore
  /** Durable per-run spool of a background shell/monitor's decoded output
   *  (`<stateDir>/task-outputs/<sessionId>/<taskId>/`). The native provider
   *  gets the same instance through `createDefaultProviders`, so the writer's
   *  tombstone view and this manager's delete/read paths never disagree. */
  private taskOutputStore: TaskOutputStore
  /** Fork pre-seed snapshot + spawn markers (spec §11): canonical fallback for
   *  a fork whose CLI never copied the target log, and source-lost fail-closed
   *  once spawn started but the log was never observed / is now lost. */
  private forkSeedStore: ForkSeedStore
  /** Sidecar store for shadow-repo file snapshots. Holds per-session
   *  metadata (gitDir / worktree / scope / byMessage / patches / last)
   *  used by SnapshotService and accessed directly here for fork/discard
   *  copy + delete cleanup. Mirrors the promptUuid/turnAnchor/resultFrame
   *  sidecar pattern: one store per manager, one file per session. */
  private snapshotStore: SnapshotStore
  /** Shadow-repo file-snapshot service. Captures worktree state at
   *  user-message-send time (anchor) and at turn completion (patch), and
   *  drives dry-run / real rewind from the recorded snapshots. Built
   *  once per manager and shared across all sessions — per-session
   *  state lives in the store sidecar. Constructed with the same
   *  SnapshotStore as `snapshotStore` so direct writes (copyForFork /
   *  remove) and service-driven writes (capture / recordAnchor /
   *  appendPatch) share one writer per session. */
  private snapshots: SnapshotService
  /** Embedded terminal: one PTY shell slot per session, keyed by session id
   *  — deliberately NOT on the live Session: terminal ops serve dormant
   *  sessions too (meta.cwd), without ever waking the SDK. Lazy: materialized
   *  on the first terminal op (terminalSlot); dropped on unload/shutdown
   *  (dispose + flush KEEPS the persisted screen for restart restore);
   *  delete additionally removes the file. */
  private terminals = new Map<string, TerminalSession>()
  /** Durable screen persistence: <stateDir>/terminal-screens/<id>.json. */
  private terminalStore: TerminalScreenStore
  /** Per-session terminal-channel subscribers (snapshot/output/state frames).
   *  Manager-owned like `terminals` — the channel serves dormant sessions, so
   *  it cannot live on the live Session or the SessionEventBroadcaster. Each
   *  WS subscriber gets its own pushable so a slow viewer never blocks the
   *  producer or another tab; a viewer that detects a seq gap resyncs. */
  private terminalSubscribers = new Map<string, Set<Pushable<TerminalChannelFrame>>>()
  private mcpStore?: McpConfigStore
  private managedMcpRegistry?: ManagedMcpRegistry
  /** Session-contribution sources: read for opaque selection tokens and
   *  fanned out to live sessions when a plugin registers/disposes a source. */
  private readonly contributionRegistry: ContributionRegistry
  private contributionReloadTimer?: ReturnType<typeof setTimeout>
  private readonly pendingContributionSourceIds = new Set<string>()
  private agentStore?: AgentStoreReadSurface
  private providers: ProviderRegistry
  /** Explicit `opts.defaultProvider` override (tests / embedded hosts). When
   *  absent, the effective default is native (the only provider). */
  private readonly defaultProviderOverride?: string
  /** Effective default provider: the explicit override when given, else
   *  native. A getter, not a boot snapshot — every `meta.provider ?? …`
   *  fallback, runStructured and the adoption rank read this one member. */
  private get defaultProvider(): string {
    return this.defaultProviderOverride ?? effectiveDefaultProvider()
  }
  private globalSubscribers = new Map<string, GlobalSubscriber>()
  /** Host-owned transcript importer registry. Plugins register through
   *  `ctx.transcripts`; the host still owns refs, validation and publication. */
  private readonly transcriptImporters = new TranscriptImporterRegistry()

  /** Runtime-v2 registration seam. Internal to the host — not a wire API. */
  getTranscriptImporterRegistry(): TranscriptImporterRegistry {
    return this.transcriptImporters
  }

  /** Manifest root ids resolve only here; plugins never receive paths. */
  getTranscriptRootPaths(): Partial<Record<TranscriptRootId, string>> {
    return { 'claude.projects': join(claudeConfigDir(), 'projects') }
  }
  /** Replacement sessions whose provider seed is not durable yet. They stay
   * out of the store, visible lists and every global frame until published. */
  private readonly deferredPublications = new Map<string, {
    joinGroupOf?: string
    evictingSource?: boolean
    replacesSource?: boolean
  }>()
  /** Per-connection subscribers for dev-only `client-debug-request` frames.
   *  Deliberately SEPARATE from `globalSubscribers`: internal consumers
   *  (ScheduledSendManager) also hold global subscriptions for the process
   *  lifetime, so counting that set can never reach 0 and the broker's
   *  no-tab fail-fast would be dead code. Only live WS connections appear
   *  here, so its size IS the tab count. */
  private clientDebugSubscribers = new Map<string, { push: (frame: WsClientDebugRequest) => void; end: () => void }>()
  private permBroker: PermissionBroker
  /** MCP elicitation (OAuth auth / server-initiated form) arbitration.
   *  Mirrors permBroker: owns the onElicitation callback construction,
   *  pending registry, decide/cancelAll, and per-session broadcast. */
  private elicitBroker: ElicitationBroker
  /** User-dialog (blocking CLI prompt, e.g. refusal fallback) arbitration.
   *  Mirrors elicitBroker: owns the onUserDialog callback construction,
   *  pending registry, decide/cancelAll, and per-session broadcast. */
  private dialogBroker: DialogBroker
  /** Dev-only client-debug request broker (appdebug dom_* tools): parks
   *  MCP tool calls and awaits the first browser tab's answer through the
   *  answer route. Broadcasts ride the global channel; dev-mode gating is
   *  upstream (see dev-mode.ts / sdk-tools/app-debug.ts). */
  private clientDebugBroker: ClientDebugBroker
  /** Owns recap lifecycle for every session. Public so the recap route
   *  can call requestGenerate() without going through a wrapper method —
   *  the route is the only HTTP surface for recap, and proxying through
   *  SessionManager would just re-export the same throw semantics. */
  recapManager: RecapManager
  /** Owns dynamic MCP server management (add/remove on a live session,
   *  first-party in-process server injection, global+session config
   *  merge). See session-manager-mcp.ts for the full responsibility list. */
  private mcp: SessionMcpManager
  /** Owns per-session subscription + signal-broadcast plumbing (context
   *  usage, tasks, git status, message status, recap, commands, hook runs,
   *  session-cleared). See session-broadcaster.ts for the full list. */
  private broadcaster: SessionEventBroadcaster
  /** Host-level Agent Team persistence (per-root JSON beside the session
   *  index) and coordination service. Team bindings live on SessionMeta;
   *  team membership is derived from those bindings. */
  private readonly teamStore: TeamStore
  private readonly teamService: TeamService
  /** Provider-neutral Team port passed into every provider spawn: the native
   *  core's team_* tools and dynamic policy call back into TeamService here. */
  private readonly teamToolPort: TeamToolPort
  /** Members whose current turn was stopped by a lead-initiated
   *  `team_member_update` action. Consumed at the first turn-settle boundary
   *  so the stopping interrupt does not let TeamService's idle-boundary flush
   *  start a new turn from the member's queued inbox (and does not send a
   *  completion notice for the aborted turn). Releasing it at the dead-working
   *  heal branch keeps a stop on a session with no result frame from
   *  swallowing a later genuine settle. */
  private readonly teamStopSuppressed = new Set<string>()
  /** Owns skill-policy + tool-profile management (reload, per-session
   *  override pin/clear, dynamic flag-layer re-application, global-policy
   *  fan-out). See session-manager-skills.ts for the full list. */
  private skills: SessionSkillManager
  /** Cached result of buildAnthropicEnv(). Invalidated when config.authToken
   *  or config.baseUrl change (detected lazily on each call). */
  /** Cached PumpDeps — all fields reference stable `this` members,
   *  so the object is built once and reused. */
  private cachedPumpDeps?: PumpDeps
  /** Per-session transcript seq stores (transcript seq refactor, Task 3).
   *  Lazy: created on first ingest (pump / direct ring append) or first
   *  window read; `reconciled` flips once the store has been hydrated from
   *  the ndjson sidecar AND back-filled against the on-disk JSONL, so live
   *  ingests only record into a complete seq space. Dropped on unload —
   *  the sidecar file survives, so a later resume re-hydrates from it. */
  private readonly transcriptStores = new Map<string, TranscriptHolder>()
  /** Memoized session-outline snapshots. Keyed by holder identity and
   *  invalidated by (generation, headSeq, tombstoneEpoch) — a live append, an
   *  eviction, or a reset each moves one of them, so there is no incremental
   *  maintenance and no manual cleanup (a dropped holder takes its entry). */
  private readonly outlineSnapshots = new WeakMap<TranscriptStore, { key: string; snapshot: SessionOutlineSnapshot }>()
  /** Manager-owned browser-subscriber capability registry (spec §8.1/§8.3).
   *  Only BROWSER subscribes register here (frame-bridge passes opts); the
   *  transport fan-out still lives on Session.subscribers. The ordered-rebuild
   *  gate reads allSubscribersCapable before any public projection mutation. */
  private readonly subscriptionHub = new SessionSubscriptionHub()
  /** Per-session persisted reset journals (spec §8.3): clearEpoch/rebaseEpoch
   *  + the latest clear/compact reset's prepared/committed state. Lazily
   *  created; survives restarts via <stateDir>/reset-journals/<id>.json. */
  private readonly resetJournals = new Map<string, ResetJournal>()
  /** Per-session durable dispatch writers (T7b): own the send path's input-batch
   *  states + durable-before-publish user-prompt append. Separate from the
   *  reset-only writer (D5); deps look up the live session dynamically so a
   *  resume's Session replacement is transparent. Dropped on unload/delete. */
  private readonly transcriptWriters = new Map<string, TranscriptWriter>()
  /** In-flight transcript reconciles, keyed by session id — getTranscriptWindow
   *  and resume() can both trigger one; they must share the same promise. */
  private readonly transcriptReconciles = new Map<string, Promise<TranscriptHolder>>()
  /** Sessions with a pending-rebuild run in flight (spec §8.1, Task 4; final
   *  review #1). The SINGLE single-flight guard shared by BOTH executor entry
   *  points — the auto-scheduler (schedulePendingRebuilds) and the explicit
   *  Retry (retryTranscriptReconcile): while a run is in flight, lifecycle
   *  events re-evaluate but never re-fire, and a concurrent Retry/defer is
   *  refused 409. Held across the WHOLE executor call (including its internal
   *  resume), so the resume/recovery hooks it triggers cannot loop back into a
   *  second concurrent rebuild. */
  private readonly pendingRebuildRuns = new Set<string>()
  /** Sessions whose auto-rebuild scheduling the user PAUSED via deferRebuild
   *  (spec §8.1, Task 6). In-memory only: a process restart loses the pause, so
   *  crash recovery re-arms and auto-fires the durable pending payload (§9).
   *  Cleared by a new anomaly (beginTranscriptRebuild) or an explicit Retry
   *  (retryTranscriptReconcile) — the two resume triggers. canAutoFire respects
   *  it, and the recovery re-arm honors it by leaving admission open (the user
   *  chose to keep working on the old projection with the payload retained). */
  private readonly rebuildDeferred = new Set<string>()
  /** Sessions with an active (non-empty) rebuild-waiting status frame pushed to
   *  their subscribers (spec §8.1, Task 6). Tracked so the clear frame is only
   *  emitted when a waiting frame was actually shown — every admission clear
   *  (commit / reset / abort) routes through here, but a session that never
   *  waited must not spam empty status frames on each /clear or compact. */
  private readonly rebuildWaitingEmitted = new Set<string>()
  /** Message → seq association for messages that entered the history ring
   *  AFTER seq assignment (pump ingest + direct ring appends). A WeakMap
   *  keyed by the message OBJECT (not a ring index) so later tasks can read
   *  a frame's seq without index drift after ring trimming, and without
   *  mutating the SDKMessage shape. */
  private readonly seqByMessage = new WeakMap<object, { seq: number; generation: number }>()
  /** In-flight fire-and-forget eviction chains per session. Teardown drains
   *  these before closing the sidecar so a tombstone append still awaiting
   *  its reconcile is not lost (see evictTranscriptAndBroadcast). */
  private readonly pendingEvictions = new Map<string, Set<Promise<void>>>()
  constructor(opts: SessionManagerOptions & { uploadStore?: UploadStore } = {}) {
    this.historyCap = opts.historyCap ?? defaultConfig.historyCap
    this.subagentHistoryCap = opts.subagentHistoryCap ?? defaultConfig.subagentHistoryCap
    this.forwardSubagentText = opts.forwardSubagentText ?? defaultConfig.forwardSubagentText
    // The classifier needs the same per-session target the other aux calls
    // use (the session's profile credentials + its model), so hand the broker
    // a resolver rather than the raw session model. The plan-gate scoping
    // resolver reads the same capability flag the mode-forward path uses:
    // providers that steer plan mode CLI-side (claude) never hit the host
    // gate; host-enforced providers (native) do.
    this.permBroker = new PermissionBroker(
      (id) => this.auxTargetFor(id, 'classifier'),
      (id, usage, model) => this.auxUsage.record(id, 'autoClassifier', usage, model),
    )
    this.elicitBroker = new ElicitationBroker()
    // Retraction eviction for user dialogs (Task 5): a resolved
    // refusal_fallback dialog retracts the refused leg
    // (retractedMessageUuids). The broker funnels EVERY resolution path
    // (user decision, interrupt abort, unload cancelAll) through
    // broadcastDialogResolved, so the hook there covers them all — the CLI
    // contract is evict on ANY resolution, never on receipt.
    this.dialogBroker = new DialogBroker((s, _did, _decision, retracted) => {
      if (retracted && retracted.length > 0) this.evictTranscriptAndBroadcast(s.meta.id, retracted)
    }, (id) => this.transcriptHead(id)?.generation)
    this.clientDebugBroker = new ClientDebugBroker((frame) => {
      // Only real WS connections subscribe to this channel (see the field
      // doc), so its size IS the browser-tab count. Zero live tabs → report
      // 0 so the broker fails fast instead of burning its timeout.
      const n = this.clientDebugSubscribers.size
      if (n === 0) return 0
      for (const sub of this.clientDebugSubscribers.values()) sub.push(frame)
      return n
    })
    this.autoResumeEnabled = opts.autoResume ?? false
    this.deleteLockMaxWaitMs = opts.deleteLockMaxWaitMs ?? DELETE_LOCK_MAX_WAIT_MS
    this.permanentDeleteWaitMs = opts.permanentDeleteWaitMs ?? PERMANENT_DELETE_WAIT_MS
    this.store = opts.store ?? new SessionStore()
    this.uploadStore = opts.uploadStore ?? new UploadStore({ stateDir: this.store.getDir() })
    this.teamStore = new TeamStore({ stateDir: this.store.getDir() })
    this.teamService = new TeamService({
      store: this.teamStore,
      host: {
        sessionState: (id) => this.teamSessionState(id),
        listMembers: (rootId) => this.listTeamMembers(rootId),
        isTeamEnabled: (rootId) => this.teamModeEnabled(rootId),
        createMember: ({ rootId, name, isolation }) => this.spawnTeamMemberSession(rootId, name, isolation),
        deleteMember: (sessionId) => this.delete(sessionId),
        renameMember: ({ sessionId, name }) => this.renameTeamMemberSession(sessionId, name),
        interruptMember: (sessionId) => this.interruptTeamMemberSession(sessionId),
        sleepMember: (sessionId) => this.sleepTeamMemberSession(sessionId),
        resumeMember: (sessionId) => this.resumeTeamMemberSession(sessionId),
        deliverMessage: (input) => this.deliverTeamMessage(input),
      },
    })
    const teamToolCall = <T>(fn: () => Promise<T>): Promise<T> =>
      fn().catch((err) => {
        if (err instanceof TeamError) throw new TeamToolError(err.code, err.message)
        throw err
      })
    this.teamToolPort = {
      context: (sessionId) => this.teamToolContext(sessionId),
      spawnMember: (sessionId, input) => teamToolCall(() => this.teamService.spawnMember(sessionId, input)),
      updateMember: (sessionId, input) => teamToolCall(() => this.teamService.updateMember(sessionId, input)),
      removeMember: (sessionId, member) => teamToolCall(() => this.teamService.removeMember(sessionId, member)),
      listAgents: (sessionId) => teamToolCall(() => this.teamService.listAgents(sessionId)),
      sendMessage: (sessionId, input) => teamToolCall(() => this.teamService.sendMessage(sessionId, input)),
      createTask: (sessionId, input) => teamToolCall(() => this.teamService.createTask(sessionId, input)),
      listTasks: (sessionId, filter) => teamToolCall(() => this.teamService.listTasks(sessionId, filter)),
      getTask: (sessionId, taskId) => teamToolCall(() => this.teamService.getTask(sessionId, taskId)),
      updateTask: (sessionId, input) => teamToolCall(() => this.teamService.updateTask(sessionId, input)),
      checkWriteScope: (sessionId, targetPath) =>
        teamToolCall(() => this.teamService.checkWriteScope(sessionId, targetPath)),
    }
    this.promptUuidStore = new PromptUuidStore(this.store.getDir(), this.historyCap)
    this.clientOperationStore = new ClientOperationStore(this.store.getDir())
    // Mid-run steering 的回放 sidecar（spec §8.1）——steered 消息不在 CLI
    // JSONL 里（additionalContext 落盘为不可渲染的 attachment），这是它
    // 唯一的磁盘回放来源。
    this.steeredStore = new SteeredStore(this.store.getDir(), this.historyCap)
    this.turnAnchorStore = new TurnAnchorStore(this.store.getDir(), this.historyCap)
    this.resultFrameStore = new ResultFrameStore(this.store.getDir(), this.historyCap)
    this.taskResultStore = new TaskResultStore(this.store.getDir())
    this.taskOutputStore = new TaskOutputStore(this.store.getDir())
    this.terminalStore = new TerminalScreenStore(this.store.getDir())
    this.forkSeedStore = new ForkSeedStore(this.store.getDir())
    // Shadow-repo file snapshots: build the store and service against the
    // same stateDir so direct copyForFork/remove and service-driven capture
    // /rewind share one underlying writer per session. fileSnapshots /
    // maxUntrackedBytes come from the boot-time config snapshot captured
    // below as `defaultConfig`; reloads of config.json after construction
    // do not propagate (same as historyCap / subagentHistoryCap).
    this.snapshotStore = new SnapshotStore(this.store.getDir())
    this.snapshots = new SnapshotService({
      stateDir: this.store.getDir(),
      store: this.snapshotStore,
      fileSnapshots: defaultConfig.fileSnapshots,
      maxUntrackedBytes: defaultConfig.fileSnapshotsMaxUntrackedBytes,
    })
    this.mcpStore = opts.mcpConfigStore ?? new McpConfigStore()
    this.managedMcpRegistry = opts.managedMcpRegistry
    this.contributionRegistry = opts.contributionRegistry ?? new ContributionRegistry()
    this.agentStore = opts.agentStore
    this.providers = opts.providers ?? createDefaultProviders({
      contributionRegistry: this.contributionRegistry,
      agentStore: this.agentStore,
      mcpStore: this.mcpStore,
      managedMcpRegistry: this.managedMcpRegistry,
      stateDir: this.store.getDir(),
      uploadStore: this.uploadStore,
      taskOutputStore: this.taskOutputStore,
      auxUsage: this.auxUsage,
    })
    this.defaultProviderOverride = opts.defaultProvider
    // Stuck-session monitor — periodic GC tick with auto-interrupt.
    // `unload` is a class method so it's always available via `this`.
    // The deps arrow captures `this` so the callback stays bound.
    this.healthMonitor = new SessionHealthMonitor({
      sessions: this.sessions,
      workingStuckMs: opts.workingStuckMs ?? defaultConfig.workingStuckMs,
      pendingPermissionCount: (s) => this.permBroker.pendingCount(s),
      unload: (id, opts) => this.unload(id, opts),
      sweepOrphanWorktrees: () => this.sweepOrphansTick(),
      onGcTick: () => { void this.recordRetentionMetrics(); this.recordTerminalActive() },
    })

    // RecapManager — owns the lifecycle (pending — ready/error) for the
    // session.recap field. Hooks back into this manager via the deps
    // interface so the module never imports SessionManager directly.
    this.recapManager = new RecapManager({
      getPhase: (id) => {
        const s = this.sessions.get(id)
        if (!s) return 'unknown'
        return this.phaseOf(s)
      },
      getHistory: (id) => this.getHistory(id),
      getTarget: (id) => this.auxTargetFor(id, 'recap'),
      setRecap: (id, recap) => {
        const s = this.sessions.get(id)
        if (!s) return
        s.runtime.transcript.recap = recap
      },
      broadcastRecap: (id, recap) => this.broadcastSessionRecap(id, recap),
      recordUsage: (id, usage, model) => this.auxUsage.record(id, 'recap', usage, model),
    })

    this.mcp = new SessionMcpManager({
      requireLive: (id) => this.requireLive(id),
      require: (id) => this.require(id),
      // Forward ALL params — including the trailing opts bag. A
      // fewer-parameter arrow would typecheck but silently drop the
      // MCP manager's `{ classify: true }` (pinned by a wiring
      // regression test in session-manager.test.ts).
      requireHandleMethod: (s, method, action, capability, opts) =>
        this.requireHandleMethod(s, method, action, capability, opts),
      writeStore: (s) => this.writeStore(s),
      broadcastGlobal: (ev) => this.broadcastGlobal(ev),
      info: (s) => this.info(s),
      persist: (s) => this.persist(s),
      listSessions: () => [...this.sessions.values()],
      timeSdkControl: (id, label, fn) => this.timeSdkControl(id, label, fn),
      mcpStore: this.mcpStore,
    })

    // Sessions map is passed by reference — the broadcaster reads/mutates
    // subscriber sets directly on Session objects, so it needs no other
    // wiring back to SessionManager (see session-broadcaster.ts header).
    this.broadcaster = new SessionEventBroadcaster(
      this.sessions,
      (id) => this.transcriptHead(id)?.generation,
      (id) => this.queuedStatusFrames(id),
      (id) => this.tasklistSource(id),
    )

    this.backgroundWatchers = new BackgroundWatcherRegistry({
      applyTaskEvent: (s, msg) => {
        // The watcher's synthesized completions fold OUTSIDE the pump loop
        // (they bypass the SDK stream), so the pump's recordTasksSnapshot
        // never sees them — persist here or a completion settled by the
        // watcher vanishes across a restart.
        applyTaskEvent(s, msg)
        this.persistTasks(s)
        // The watcher's synthesized completion settles a background subagent
        // OUTSIDE the pump loop (no onBackgroundTaskSettled dep fires) — it can
        // clear the last quiesce blocker, so re-evaluate the pending rebuild.
        this.schedulePendingRebuilds(s.meta.id)
      },
      broadcastGlobal: (ev) => this.broadcastGlobal(ev),
      info: (s) => this.info(s),
      historyCap: this.historyCap,
      getSession: (id) => this.sessions.get(id),
    })

    this.skills = new SessionSkillManager({
      requireLive: (id) => this.requireLive(id),
      requireHandleMethod: (s, method, action, capability, opts) =>
        this.requireHandleMethod(s, method, action, capability, opts),
      timeSdkControl: (id, label, fn) => this.timeSdkControl(id, label, fn),
      broadcastCommandsChanged: (id, commands) => this.broadcastCommandsChanged(id, commands),
      persist: (s) => this.persist(s),
      info: (s) => this.info(s),
      sessions: this.sessions,
      effectiveSkillPolicyFor: (override) => effectiveSkillPolicyFor(override),
      listContributionSkills: (s) => this.contributionSkillsFor(s.meta),
    })

    log.info(
      `[session-manager] initialized`,
    )
  }

  /** Push a synthetic system/error notice to a session's live subscribers.
   *  Ephemeral — NOT entered into the history ring (so it doesn't survive
   *  replay/refresh); used for transient lifecycle notices (e.g. a failed
   *  auto-resume's undelivered input). Centralized so the frame shape can't
   *  drift across call sites. */
  private broadcastSystemNotice(session: Session, text: string): void {
    const msg: SDKMessage = {
      type: 'system',
      subtype: 'error',
      error: text,
      uuid: randomUUID(),
      session_id: session.meta.id,
      receivedAt: Date.now(),
    } as unknown as SDKMessage
    for (const sub of session.runtime.channels.subscribers.values()) {
      try { sub.push(msg) } catch { /* subscriber dead — skip */ }
    }
  }

  /** Begin polling a background subagent's own transcript for completion.
   *  See BackgroundWatcherRegistry.start (subagent-watcher.ts) for the
   *  implementation. */
  private startBackgroundSubagentWatcher(sessionId: string, toolUseId: string, agentId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.backgroundWatchers.start(session, toolUseId, agentId)
  }

  /** Cancel the subagent watcher for a (session, toolUseId) when a REAL SDK
   *  task_notification arrives for the same tool call. See
   *  BackgroundWatcherRegistry.cancel. */
  private cancelBackgroundWatcher(sessionId: string, toolUseId: string): void {
    this.backgroundWatchers.cancel(sessionId, toolUseId, this.sessions.get(sessionId))
  }

  /** Stop all background-subagent watchers for a session (called on unload
   *  so a late completion can't broadcast into a dead session). */
  private stopBackgroundSubagentWatchers(sessionId: string): void {
    this.backgroundWatchers.stopAll(sessionId)
  }

  /** Settle a background subagent's watcher from the CLI's `SubagentStop` hook
   *  — the earliest authoritative completion edge (it beats the CLI's own
   *  task_notification). No-op for an unloaded session or an agent with no
   *  armed watcher (a sync or nested subagent). The hook also fires when the
   *  subagent merely PAUSED with in-flight background work of its own; the
   *  hook input's `background_tasks` list is the discriminator and is forwarded
   *  verbatim — the registry holds the watcher open on a non-empty list. See
   *  BackgroundWatcherRegistry.settleByAgentId. */
  private settleBackgroundSubagentFromHook(
    sessionId: string,
    info: {
      agentId: string
      transcriptPath?: string
      lastAssistantMessage?: string
      backgroundTasks?: Array<{ id: string; status?: string }>
    },
  ): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    void this.backgroundWatchers.settleByAgentId(session, info.agentId, {
      transcriptPath: info.transcriptPath,
      lastAssistantMessage: info.lastAssistantMessage,
      backgroundTasks: info.backgroundTasks,
    }).catch((err) => {
      log.warn(`[session ${sessionId}] SubagentStop settle failed (agentId=${info.agentId}):`, err)
    })
  }


  /** Write the current in-memory state of a session into the persistence
   *  store and broadcast an update to global subscribers. No-op when no
   *  store is configured. Debounced on the store side so calling this on
   *  every tiny state change is fine. */
  private persist(s: Session): void {
    // Guard against concurrent unload(): if the session was removed from
    // the map between the initial running check and here, persisting would
    // overwrite the terminal state written by unload(). Same guard pattern
    // used in pushToSession() and cleanupPump.
    if (!this.sessions.has(s.meta.id)) return
    this.writeStore(s)
    this.broadcastGlobal({ kind: 'update', session: this.info(s) })
  }

  /** Mutate s.meta without persisting or broadcasting. Used when several
   *  fields change together or a setter has not finished its SDK step yet. */
  private patchMeta(s: Session, patch: SessionMetaPatch): void {
    patchSessionMeta(s.meta, patch)
  }

  /** Stamp lastActivityAt without persisting (callers keep persist timing). */
  private touchMeta(s: Session): void {
    touchSessionMeta(s.meta)
  }

  /** Single persisted-metadata write gateway: patch s.meta, stamp activity by
   *  default, persist + broadcast, and return the fresh SessionInfo. */
  private updateMeta(
    s: Session,
    patch: SessionMetaPatch,
    opts: { touchActivity?: boolean } = {},
  ): SessionInfo {
    patchSessionMeta(s.meta, patch)
    if (opts.touchActivity !== false) touchSessionMeta(s.meta)
    this.persist(s)
    return this.info(s)
  }

  /** Provider-reported active worktree (EnterWorktree/ExitWorktree or the
   *  resume restore). Persist as last-known and broadcast on real change. */
  private applyActiveWorktree(id: string, next: ActiveWorktreeInfo | null): void {
    const s = this.sessions.get(id)
    if (!s) return
    if (sameActiveWorktreeInfo(s.meta.activeWorktree ?? null, next)) return
    this.updateMeta(s, { activeWorktree: next ?? undefined }, { touchActivity: false })
  }

  /** Flush any pending debounced session-meta writes to disk. Used by the
   *  reset route to ensure deletions are persisted before responding —
   *  without this, a crash within the debounce window silently loses the
   *  reset (sessions reappear on restart). */
  async flushStore(): Promise<void> {
    await this.store?.flush()
  }

  /** Fire-and-forget persist of `session.runtime.tasks.tasks` to its sidecar. A failed
   *  write only costs the panel its history across a restart. */
  private persistTasks(session: Session): void {
    void this.taskResultStore.save(session.meta.id, Array.from(session.runtime.tasks.tasks.values())).catch((err) => {
      log.warn(`[${session.meta.id}] task-result persist failed: ${err}`)
    })
  }

  /** Fill `session.runtime.tasks.tasks` from the durable sidecar after spawn. Fire-and-
   *  forget: a failed load leaves old tasks invisible (the pre-feature
   *  behaviour) but never blocks spawn. Only fills MISSING keys so a live
   *  task frame that already landed wins (spec review focus #3). Native
   *  execution cannot survive its host process, so hydrated active records
   *  are settled before the snapshot is persisted and broadcast — and, like
   *  the CLI's own restart notice, the task loss is handed to the model as
   *  startup context (see task-restart-notice.ts). */
  private hydrateTasks(id: string, session: Session): void {
    session.runtime.tasks.hydration = (async () => {
      let records: TaskRecordUi[] | null = null
      try {
        records = await this.taskResultStore.load(id)
      } catch (err) {
        log.warn(`[${id}] task-result hydrate failed: ${err}`)
        return
      }
      if (this.sessions.get(id) !== session) return
      if (!records || records.length === 0) return
      let reconciled = false
      if (!this.capsOf(session.meta.provider).tasksSurviveRestart) {
        const plan = planTaskRestartNotice(records, Date.now())
        records = plan.records
        reconciled = plan.changed
        // The CLI injects this as a `<system-reminder>` and wakes the session
        // once. Native cannot wake a turn by itself, so the reminder rides the
        // next user turn as startup context; providers whose own process
        // already reports the restart (claude) leave the handle member absent.
        if (plan.notice) {
          try { session.services.handle.queueStartupContext?.(plan.notice) }
          catch (err) { log.warn(`[${id}] queueing the task restart notice failed: ${err}`) }
        }
      }
      for (const rec of records) {
        if (!session.runtime.tasks.tasks.has(rec.taskId)) session.runtime.tasks.tasks.set(rec.taskId, rec)
      }
      if (reconciled) this.persistTasks(session)
      pruneAndBroadcastTasks(session)
    })()
  }

  /** Write a session's metadata to the persistence store without
   *  broadcasting on the global channel. Use from spawn() so the
   *  subsequent `created` event is the only thing the frontend sees for
   *  a brand-new session — if we also sent an `update` the client can't
   *  tell which arrives first, which races with the optimistic POST
   *  response and produces duplicate cards. */
  private writeStore(s: Session): void {
    if (!this.store || this.deferredPublications.has(s.meta.id)) return
    // Both rings count — parity with the old single mixed ring. The
    // field-by-field projection lives in session-meta.ts (`toSessionMeta`),
    // which is compile-time checked to cover every `SessionMeta` key.
    const messageCount = s.runtime.transcript.history.length + s.runtime.transcript.subagentHistory.length
    this.store.upsert(checkpointSessionMeta(s.meta, messageCount))
  }

  private broadcastGlobal(ev: GlobalSessionEvent): void {
    const sessionId = 'session' in ev
      ? ev.session.id
      : 'sessionId' in ev
        ? ev.sessionId
        : 'id' in ev
          ? ev.id
          : undefined
    if (sessionId && this.deferredPublications.has(sessionId)) return
    for (const sub of this.globalSubscribers.values()) sub.push(ev)
  }

  /** Subscribe to global session list changes. The returned iterable emits
   *  {kind:update,session} on every persist() call and {kind:removed,id} on
   *  delete(). Intended for a single fan-out endpoint that replaces
   *  periodic GET /sessions polling. */
  subscribeGlobal(): {
    iterable: AsyncIterable<GlobalSessionEvent>
    snapshot: SessionInfo[]
    unsubscribe: () => void
  } {
    const subId = randomUUID()
    const sub = createAsyncSubscription<GlobalSessionEvent>(() => {
      this.globalSubscribers.delete(subId)
    })
    const globalSub: GlobalSubscriber = { id: subId, push: sub.push, end: sub.end }
    this.globalSubscribers.set(subId, globalSub)

    return {
      iterable: sub.iterable,
      snapshot: this.list(),
      unsubscribe: () => {
        sub.end()
        this.globalSubscribers.delete(subId)
      },
    }
  }

  /** Subscribe the connection to dev-only `client-debug-request` frames.
   *  Global (not per-session); no snapshot — requests are one-shot and
   *  broadcast live only. See the clientDebugSubscribers field doc for why
   *  this is not the global session-list channel. */
  subscribeClientDebug(): {
    iterable: AsyncIterable<WsClientDebugRequest>
    unsubscribe: () => void
  } {
    const subId = randomUUID()
    const sub = createAsyncSubscription<WsClientDebugRequest>(() => {
      this.clientDebugSubscribers.delete(subId)
    })
    this.clientDebugSubscribers.set(subId, sub)
    return {
      iterable: sub.iterable,
      unsubscribe: () => {
        sub.end()
        this.clientDebugSubscribers.delete(subId)
      },
    }
  }

  /** Effective per-session CLI debug intent: session override ?? global default. */
  private resolveCliDebug(s: Session): boolean {
    return s.meta.cliDebug ?? defaultConfig.cliDebug ?? false
  }

  /** The start-as custom agent name to carry onto a re-spawn (resume/fork),
   *  or undefined. A session is only re-spun in the same persona while its
   *  def still exists AND is enabled in the current store; otherwise the
   *  agent is dropped (with a warning) so the session re-spawns as a normal
   *  session rather than resurrecting a persona the user deleted/disabled. */
  private effectiveStartAsAgent(meta: { agent?: string } | undefined, what: string, id: string): string | undefined {
    if (!meta?.agent) return undefined
    if (this.agentStore?.get(meta.agent)?.enabled === true) return meta.agent
    log.warn(`[${id}] start-as agent "${meta.agent}" no longer enabled/defined ${what}; ${what}ing as a normal session`)
    return undefined
  }

  /** Create a brand-new session and start pumping.
   *
   *  For resume, use `resume()` instead — this path always allocates a
   *  fresh UUID and won't wire up SDK `resume`. */
  async create(
    opts: Options & { provider?: string },
    customEnv?: Record<string, string>,
    /** Set by the restart flow: the id of the session Y joins. Threaded
     *  through to spawn() so the `created` broadcast carries `joinGroupOf`,
     *  letting every tab append Y to X's group (X is evicted later by
     *  swapSession / session-removed). */
    joinGroupOf?: string,
    /** Set by the restart flow (X is evicted): threaded to spawn() so the
     *  `created` broadcast carries `evictingSource`, letting the client
     *  bypass its maxGroupSize cap when appending Y. */
    evictingSource?: boolean,
  ): Promise<SessionInfo> {
    // Validate profileId first so we can use the effective profile for the
    // default model.
    const profileId = (opts as { profileId?: unknown }).profileId
    if (profileId !== undefined) {
      if (typeof profileId !== 'string') {
        throw new HttpError(400, 'profileId must be a string')
      }
      if (!findProfile(defaultConfig.profiles, profileId)) {
        throw new HttpError(400, `profile ${profileId} not found`)
      }
    }
    const profile = effectiveProfileFor(profileId as string | undefined)
    // Pin a concrete default model for brand-new sessions so we don't lean
    // on the CLI subprocess's built-in default. When the client omits a
    // model, use the first entry of the configured model list
    // (config.defaultModel === modelList[0]). This keeps session.model a
    // concrete id from the start — matching what the model picker shows as
    // selected — instead of an undefined that silently resolves to whatever
    // model the `claude` CLI happens to pick. Resume/fork are unaffected:
    // they carry the persisted model forward through their own opts.
    const withDefault: Options & { provider?: string } = {
      ...opts,
      provider: opts.provider ?? this.defaultProvider,
      model: opts.model ?? profileDefaultModel(profile),
      // Creation default only. Resume/fork/clear carry their persisted
      // permissionMode forward, and the broker still falls back to `default`
      // for legacy sessions whose meta has none — do not change that.
      permissionMode: opts.permissionMode ?? DEFAULT_NEW_SESSION_PERMISSION_MODE,
    }
    // A start-as agent can override the model and effort for the effective
    // session; validate the pair the provider will actually run, not just the
    // base request options.
    const startAsAgent = typeof withDefault.agent === 'string' ? this.agentStore?.get(withDefault.agent) : undefined
    const effectiveModel = startAsAgent?.model ?? withDefault.model
    const effectiveEffort = typeof startAsAgent?.effort === 'string' ? startAsAgent.effort : withDefault.effort
    if (effectiveEffort !== undefined) {
      if (typeof effectiveEffort !== 'string' || !isValidEffortId(effectiveEffort)) {
        throw new HttpError(400, 'effort must be a valid reasoning level id')
      }
      const offered = resolveModelCapabilities(profile, effectiveModel).reasoning.efforts
      if (!offered.some(effort => effort.id === effectiveEffort)) {
        throw new HttpError(400, `model ${String(effectiveModel ?? '(default)')} does not offer reasoning level ${effectiveEffort}`)
      }
    }
    // Create-time per-first-party-server override (app-level `firstPartyTools`
    // body field — NOT an SDK Options key; the provider whitelists what
    // reaches the subprocess). Rides into spawn() as prefs so the FIRST
    // injection honors it — no create-then-toggle round-trip. `appToolsGit`
    // is mirrored for the git-tools entry to keep the legacy surface coherent
    // (same as setFirstPartyTool). A pre-rename `apptools` key is migrated so
    // a stale client body cannot store a pin firstPartyEnabled never reads.
    const rawFirstParty = (opts as { firstPartyTools?: Record<string, boolean> }).firstPartyTools
    const firstParty = migrateLegacyGitToolsKey(rawFirstParty)
    // Create-time per-session UI prefs — sent by the client's restart flow so
    // the replacement session keeps the panel's overrides (a fresh id has no
    // persisted meta to fall back on). App-level body fields, never SDK
    // Options; `undefined` = inherit the global default.
    const uiPrefs = opts as {
      showPinnedUserMessage?: boolean
      autoRecap?: boolean
      transcriptDetail?: TranscriptDetailMode
      pinned?: boolean
    }
    const createPrefs = firstParty || uiPrefs.showPinnedUserMessage !== undefined
      || uiPrefs.autoRecap !== undefined
      || uiPrefs.transcriptDetail !== undefined
      || uiPrefs.pinned !== undefined
      ? {
          showPinnedUserMessage: uiPrefs.showPinnedUserMessage,
          autoRecap: uiPrefs.autoRecap,
          transcriptDetail: uiPrefs.transcriptDetail,
          appToolsGit: firstParty?.[APP_TOOLS_SERVER_NAME],
          firstPartyTools: firstParty,
          pinned: uiPrefs.pinned,
        }
      : undefined
    // Worktree isolation (方案 A"创建即替换"): provision BEFORE spawn so
    // opts.cwd / opts.worktree are final when snapshotMeta captures them.
    const isolate = (opts as { isolateWorktree?: unknown }).isolateWorktree
    if (isolate !== undefined && typeof isolate !== 'boolean') {
      throw new HttpError(400, 'isolateWorktree must be a boolean')
    }
    if (isolate === true) {
      const id = randomUUID()
      if (!this.store) throw new HttpError(400, 'worktree isolation requires a state dir')
      const mainRepo = withDefault.cwd
      if (!mainRepo) throw new HttpError(400, 'worktree isolation requires a cwd')
      const prov = await provisionWorktree(this.store.getDir(), id, mainRepo)
      withDefault.cwd = prov.worktreePath
      ;(withDefault as Options & { worktree?: WorktreeInfo }).worktree = {
        mainRepoPath: mainRepo, branch: prov.branch, baseSha: prov.baseSha,
        // Record the actual dir so /clear inheritance (Y gets a NEW id) and
        // the orphan sweep can still find it. Legacy metas (pre-field) fall
        // back to the id-derived path via worktreePathOf.
        path: prov.worktreePath,
      }
      return this.spawn(id, withDefault, customEnv, undefined, undefined, createPrefs, joinGroupOf, evictingSource)
    }
    return this.spawn(randomUUID(), withDefault, customEnv, undefined, undefined, createPrefs, joinGroupOf, evictingSource)
  }

  /** Resume a previously-persisted session. The SDK loads conversation
   *  history from its own on-disk log (~/.claude/projects/...) using the
   *  session id. Returns the info for the freshly-spawned Query.
   *
   *  Behaviour:
   *  - If the session is already live in memory, returns its current info
   *    (idempotent — reconnecting from two tabs doesn't spawn twice).
   *  - If the session is in the persistence index and not terminated,
   *    spawns a new Query with `options.resume = id` and reuses the id.
   *  - Refuses to resume terminated sessions; the SDK can't continue past
   *    a `result` message anyway.
   */
  resume(id: string, opts?: { permissionMode?: SdkAgentPermissionMode; allowAdopt?: boolean }): Promise<SessionInfo> {
    // Coalesce: resume() awaits hasSdkTranscript / history / MCP refresh before
    // spawning, so two racing calls (parallel /resume POSTs) both pass the live
    // guard above and both reach spawn() — the second sessions.set() orphans the
    // first Query, leaving a duplicate claude.exe (observed). Return the in-flight
    // promise so a concurrent second call awaits the SAME spawn. (Deliberately
    // not `async`: an async wrapper would hand each caller a distinct promise.)
    const inflight = this.resumeInFlight.get(id)
    // Coalesce only when the in-flight attempt covers this caller's adoption
    // intent: an explicit (allowAdopt) caller must NOT join a concurrent
    // no-adopt automatic attempt on the same unknown id — it would inherit
    // that attempt's 404 even though the transcript exists and explicit
    // adoption should succeed. It gets its own op-locked attempt instead
    // (serialized behind the first, which changes no state on refusal).
    if (inflight && (inflight.allowAdopt || !opts?.allowAdopt)) return inflight.p
    const allowAdopt = opts?.allowAdopt === true
    // The op lock is held across the WHOLE doResume (probe → spawn →
    // writeStore), so setCwd / rename / clear / sleep etc. queue behind it
    // instead of interleaving: writeStore is a wholesale replace from a
    // snapshot captured here, so a field update in the await window would be
    // silently reverted (TOCTOU).
    const p = this.opLock.run(id, () => this.doResume(id, opts)).finally(() => {
      // Only clear if we're still tracked — a later resume may have replaced
      // us while we were settling (don't remove the replacement).
      if (this.resumeInFlight.get(id)?.p === p) this.resumeInFlight.delete(id)
    })
    this.resumeInFlight.set(id, { p, allowAdopt })
    return p
  }

  private async doResume(id: string, opts?: { permissionMode?: SdkAgentPermissionMode; allowAdopt?: boolean }): Promise<SessionInfo> {
    if (opts?.allowAdopt
      && !this.completedPermanentDeletes.has(id)
      && !this.permanentDeleteCounts.has(id)) {
      // Explicit re-adoption clears an ordinary delete's tombstone. Active or
      // completed permanent deletion remains blocked.
      this.deletedSessionIds.delete(id)
      this.ordinaryDeletedSessionIds.delete(id)
    }
    const live = this.sessions.get(id)
    if (live) {
      // The pump's cleanup tail sets `terminated=true` but does NOT unload,
      // so a crashed session lingers here as a dead zombie. For a transient
      // reason (process crash / query error) the caller is asking to retry —
      // unload the zombie so we fall through to the store/disk path below and
      // actually re-spawn, instead of returning the dead session as-is (which
      // would advertise canRetryResume but do nothing). Hard-terminal zombies
      // are returned as-is: there's nothing to retry and the client shows the
      // ended banner off the terminated info.
      if (live.meta.terminated && isTransientTerminatedReason(live.meta.terminatedReason)) {
        log.info(
          `[session ${id}] resume requested on live transiently-terminated zombie ` +
          `(reason=${live.meta.terminatedReason}); unloading before re-spawn`,
        )
        await this.unload(id)
      } else {
        return this.info(live)
      }
    }
    if (!this.store) {
      throw new HttpError(404, `session ${id} not found (no persistence configured)`)
    }
    // Fall back to adopting an unknown session ONLY on explicit user intent
    // (POST /resume — e.g. the /resume picker surfacing sessions the `claude`
    // CLI created directly). Automatic paths (WS subscribe auto-resume) must
    // not adopt: after a delete (e.g. /resume-replace) the store entry is gone
    // but the transcript survives on disk, and adopting here would resurrect
    // the deleted session in the sidebar (observed: DELETE 200, then a late
    // subscribe re-adopted and re-spawned it). This check runs under opLock,
    // so a delete racing this resume is serialized before the lookup.
    let meta = this.store.get(id)
    if (!meta) {
      if (!opts?.allowAdopt) throw new HttpError(404, `session ${id} not found`)
      // Probe the SDK's on-disk metadata and, if it exists, register a
      // SessionMeta so the normal resume path below can run. After this
      // first resume the session is "known" like any other.
      meta = await this.adoptDiskSession(id)
    }
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    // Refresh the synchronous writeScopes-mode cache before this team session's
    // first turn so policy/tool rendering is accurate without a Team page open.
    if (meta.teamRootId) await this.teamService.primeTeam(meta.teamRootId)
    // Terminal gate FIRST: a hard-ended session is 410 regardless of the
    // workspace. Checking cwd before this sent users to "restore the
    // directory, then resume" for sessions that could never resume anyway.
    if (meta.terminated) {
      if (isTransientTerminatedReason(meta.terminatedReason)) {
        // Auto-recovery failed (process crash / query error / spawn failure),
        // but the SDK transcript may still be intact on disk. Don't hard-410
        // — fall through to the hasSdkTranscript probe below, which
        // authoritatively decides whether resume is actually possible. If the
        // transcript turns out to be gone, the probe's markTranscriptMissing
        // branch (with a transcript_missing 410) handles it. A successful
        // spawn() then clears the stale terminated/error/terminatedReason via
        // writeStore, so the session recovers cleanly.
        log.info(
          `[session ${id}] resume requested on transiently-terminated session ` +
          `(reason=${meta.terminatedReason}); probing transcript before allowing`,
        )
      } else if (meta.terminatedReason === 'transcript_missing') {
        // A legacy Claude CLI session is coerced to provider:native on load.
        // If its first adopt-on-resume attempt was refused (e.g. a newer CLI
        // line type), hasSdkTranscript looked for the native successor, found
        // none, and marked the session dead. The source JSONL may still be
        // perfectly adoptable after an importer fix, so try adoption once more
        // before enforcing the hard terminal gate.
        log.info(`[session ${id}] transcript_missing; retrying adopt-on-resume before refusal`)
        meta = await this.adoptToNativeIfPossible(meta)
        if (meta.terminated) {
          throw new HttpError(410, `session ${id} has ended and cannot be resumed`)
        }
      } else {
        throw new HttpError(410, `session ${id} has ended and cannot be resumed`)
      }
    }
    // Worktree recreate chain (spec: 路径在 → 分支在 → baseSha → 回退主仓).
    // Runs BEFORE the cwdMissing probe: a GC'd worktree dir must reconstruct,
    // not 400. Mutates the local meta copy and persists the fallback so the
    // next resume doesn't re-walk the chain. A throw is split by ground truth:
    // when the main repo is still a valid git repo the failure is TRANSIENT
    // (lock contention, FS hiccup) — rethrow so resume fails loudly and the
    // user can retry rather than silently losing isolation. Only a main repo
    // that is genuinely no longer a git repo justifies the de-isolating
    // fallback (a session can still run fine in a non-repo directory).
    if (meta.worktree && meta.cwd && !existsSync(meta.cwd)) {
      let ensured: { cwd: string; worktree?: WorktreeInfo }
      try {
        ensured = await ensureWorktreeForResume(this.store!.getDir(), id, meta.worktree, meta.cwd)
      } catch (err) {
        if (await isInsideWorkTree(meta.worktree.mainRepoPath)) {
          log.warn(
            `[session ${id}] worktree recreate failed transiently ` +
            `(main repo ${meta.worktree.mainRepoPath} is still a git repo); ` +
            `failing resume so the user can retry: ${err instanceof Error ? err.message : String(err)}`,
          )
          throw err
        }
        log.warn(
          `[session ${id}] worktree recreate failed ` +
          `(main repo ${meta.worktree.mainRepoPath} is no longer a git repo), ` +
          `de-isolating: falling back to main repo path: ${err instanceof Error ? err.message : String(err)}`,
        )
        ensured = { cwd: meta.worktree.mainRepoPath, worktree: undefined }
      }
      // Heal stale/legacy recorded paths on recreate: the session now lives
      // at ensured.cwd, so THAT is the dir later cleanup / dirty-check /
      // sweep lookups must resolve to. A no-op (same reference) when the
      // meta already records it — no store write on healthy resumes.
      const worktree = ensured.worktree
        ? (ensured.worktree.path === ensured.cwd
            ? ensured.worktree
            : { ...ensured.worktree, path: ensured.cwd })
        : undefined
      if (this.isSessionDeleteTombstoned(id)) {
        if (ensured.worktree) {
          await removeWorktreeForSession(this.store!.getDir(), id, ensured.worktree, log, ensured.cwd)
        }
        throw new HttpError(410, `session ${id} was deleted and cannot be resumed`)
      }
      if (ensured.cwd !== meta.cwd || worktree !== meta.worktree) {
        meta = { ...meta, cwd: ensured.cwd, worktree }
        this.store?.upsert(meta)
      }
    }
    // Pre-spawn probe: a missing workspace is the real fault behind a whole
    // class of spawn ENOENTs. Catch it here so the user gets an actionable
    // 400 instead of a doomed Query and a misleading "binary not found".
    if (cwdMissing(meta.cwd)) {
      throw new HttpError(400, workingDirMissingMsg(meta.cwd!))
    }
    // Phase 3b adopt-on-resume: AFTER the refusal gates (tombstone/cwd), a
    // dormant claude session converts to native when native is usable (the
    // live auth fact). A refusal keeps the claude path; the CLI transcript is
    // never modified. Runs before the transcript probe so the probe reads the
    // flipped provider's store.
    meta = await this.adoptToNativeIfPossible(meta)
    // Ground-truth resume gate: probe the SDK's on-disk transcript FIRST.
    // `lastTurnAt` is only a fallible in-memory proxy (the pump sets it
    // solely on a real `result`, observed in THIS process) — it can be
    // stale or lost while a perfectly good transcript still lives on disk
    // (e.g. the pre-fix spawn()-drops-lastTurnAt bug left real conversations
    // with lastTurnAt===undefined). The disk probe is authoritative, so key
    // the decision off it rather than the proxy.
    const hasTranscript = await this.hasSdkTranscript(meta)
    if (!hasTranscript) {
      if (meta.lastTurnAt) {
        // We once observed a `result` (lastTurnAt set) but the jsonl is now
        // gone — deleted out of band, synced from another machine, etc. The
        // CLI would error with "No conversation found with session ID:
        // <uuid>" the moment we hand it `resume: id`. Mark terminated so the
        // sidebar dims it and the user can clean up.
        this.markTranscriptMissing(meta, 'resume')
        throw new HttpError(
          410,
          `session ${id}'s SDK transcript file is missing on disk — it cannot be resumed. The session has been marked terminated; delete it from the sidebar.`,
        )
      }
      // No transcript AND no completed turn: the session never produced a
      // model reply. The common case is a session that only ran local `!`
      // commands (local-only output never enters the SDK input queue, so no
      // turn / result / transcript is ever written), or one created and
      // never used. The SDK genuinely has nothing to resume, but the
      // session config (cwd / model / permissionMode / grouping) is still
      // valid and the user wants to keep using it — dead-ending it as
      // terminated:'no_data' is a pointless dead end. The `!` output was
      // already lost the moment the session went dormant (it lived only in
      // the in-memory history ring; the SDK transcript never existed and our
      // store keeps metadata only). Respawn a FRESH conversation on the same
      // id (no `resume:`), mirroring clear()'s respawn, so the user gets a
      // working continuation instead of a permanently-dimmed sidebar item.
      return this.respawnFresh(id, meta)
    }
    // Transcript exists → safe to resume even if our lastTurnAt proxy is
    // stale. Fall through to build resumeOpts with `resume: id`.
    const provider = meta.provider ?? this.defaultProvider
    // Durable turn-boundary repair BEFORE any history read: a dead process may
    // have left a turn open in its log. The provider closes it (marked
    // turn/end) so the seed page and seq reconcile below project the
    // interrupted turn's terminal result on this very first resume. Idempotent;
    // failures fall through to the ordinary read/spawn paths.
    try {
      await this.providers.get(provider)?.prepareResume?.(id)
    } catch (err) {
      log.warn(`[session ${id}] prepareResume failed:`, err)
    }
    // Read the history seed FIRST so we can extract the model from the
    // transcript's first assistant frame when meta.model is missing (a
    // CLI-created session adopted from disk has no model in its meta — the
    // SDK's getSessionInfo doesn't return it). The on-disk assistant frame
    // carries the CLI's SHORT model id, which is NOT a valid API model id —
    // resolveConfiguredModel below maps it back to the configured full id.
    let historySeed: SDKMessage[] | undefined
    try {
      // The seed page is later split by frame origin into the main and
      // subagent rings, so a native read must span BOTH budgets: a native log
      // interleaves sidechain lines with main-thread ones, and a
      // subagent-heavy session would otherwise spend the whole historyCap on
      // sidechain lines and seed almost no main-thread messages (the
      // original prompt included). Claude pages carry no sidechain lines, so
      // they keep the plain historyCap page: widening it is not free — a
      // CLI-created session with no `meta.model` resolves its resume model
      // from the FIRST assistant frame (`firstAssistantModel`), and a page
      // that reaches back before a mid-session model switch would resume on
      // the older model. Their tool_result user lines have a content-derived
      // parent and land in seedSub either way — that classification, and the
      // per-ring bounds below (`slice(-historyCap)` /
      // `slice(-subagentHistoryCap)`), do not depend on the page width.
      // NB: `sliceWindow` clamps `limit` to 1000, so the full-budget guarantee
      // degrades once historyCap + subagentHistoryCap exceeds 1000.
      const pageLimit = this.capsOf(provider).interleavedSubagentHistory
        ? this.historyCap + this.subagentHistoryCap
        : this.historyCap
      const page = await this.readProviderHistoryPage(provider, id, {
        limit: pageLimit,
        // Side Chat: exclude the inherited parent prefix (fork boundary) so
        // re-seeding the ring on resume doesn't paint the parent's history.
        ...(meta.forkBoundaryUuid ? { afterUuid: meta.forkBoundaryUuid } : {}),
      })
      // Key diagnostic: an empty seed means the ring spawns empty, so the
      // first subscribe replays 0 msgs — a blank transcript on the client
      // (with no localStorage cache). Distinguishes "seed failed" from
      // "replay lost in transit" when diagnosing blank-after-resume.
      if (page.messages.length > 0) {
        historySeed = page.messages as SDKMessage[]
        log.info(
          `[session ${id}] resume historySeed: ${page.messages.length} msgs ` +
          `(disk total=${page.totalCount})`,
        )
      } else {
        log.warn(
          `[session ${id}] resume historySeed EMPTY (disk total=${page.totalCount}) — ` +
          `ring will spawn empty, first replay delivers 0 msgs`,
        )
      }
    } catch (err) {
      // Previously silent — a disk-read failure here is a prime suspect for
      // "blank message list after resume": the ring spawns empty and the
      // client has nothing to replay.
      log.warn(
        `[session ${id}] resume historySeed read FAILED, ring will spawn empty:`,
        err,
      )
    }
    // resolveConfiguredModel maps a bare SHORT model id (what the CLI records
    // in the transcript, e.g. `deepseek-v4-flash`) back to the configured
    // FULL id (`deepseek/deepseek-v4-flash`) the gateway accepts. Without it,
    // resume-after-/clear persisted the short id and the NEXT /clear spawned
    // a fresh session the gateway rejected with `400 Unsupported model`.
    const resolvedModel = resolveConfiguredModel(meta.model ?? firstAssistantModel(historySeed))
    const resumeOpts = this.baseSpawnOptions({
      provider,
      cwd: meta.cwd,
      // Carried so re-spawn's snapshotMeta captures it (spawn's existingMeta
      // re-read already has it via the upsert above — this keeps both paths
      // consistent for a resume that did NOT walk the recreate chain too).
      worktree: meta.worktree,
      model: resolvedModel,
      // Use the persisted permissionMode if available (sessions we created).
      // For CLI sessions adopted from disk (no permissionMode in meta), fall
      // back to the caller-supplied mode (the user's current panel mode) so
      // "resume in whatever mode I'm currently in" works as expected.
      permissionMode: meta.permissionMode ?? opts?.permissionMode,
      title: meta.title,
      effortLevel: meta.effortLevel,
      thinking: meta.thinking,
      taskBudget: meta.taskBudget,
      autoCompactWindow: meta.autoCompactWindow,
      betas: meta.betas,
      hooks: meta.hooks,
      // Same spawn-time reach as the source: a resumed / recreated / forked
      // session keeps the user's additional working directories.
      additionalDirectories: meta.additionalDirectories,
      enabledPlugins: meta.enabledPlugins,
      // Stored preset provenance rides the same respawn path as the agent
      // name; the composition values above are already the stored contract,
      // so nothing is re-resolved from the preset catalog.
      preset: meta.preset,
      presetRevision: meta.presetRevision,
      cliDebug: meta.cliDebug,
    })
    resumeOpts.resume = id
    // Carry the start-as agent forward only while its def still exists and
    // is enabled; otherwise resume drops it (logged) to a normal session.
    resumeOpts.agent = this.effectiveStartAsAgent(meta, 'resume', id)
    // Re-apply the session's OWN MCP selection (falls back to the global set
    // only for sessions with no recorded selection) so a resumed session
    // picks up the same tools it had before the restart — no more, no less.
    await this.applySessionMcpServers(resumeOpts, meta.mcpServerNames, id)
    // uuid bridge: load the server-minted prompt uuids recorded for this
    // session and rewrite the disk-seed's top-level prompt uuids (SDK V →
    // server U) so the client's uuid-anchored replay overlap detection works
    // after a server restart. Returns the seed unchanged when there's nothing
    // to bridge (old/fresh session) or on any desync (signature fallback then
    // handles dedup). Loaded onto the session so subsequent sends append to it.
    const promptUuids = await this.promptUuidStore.load(id)
    if (historySeed) {
      // Merge result frames from the sidecar — the SDK doesn't persist
      // result to disk, so the disk-read seed lacks per-turn result
      // summaries (cost/duration/turns/usage).
      const resultFrames = await this.resultFrameStore.load(id)
      historySeed = mergeResultFrames(historySeed, resultFrames)
      historySeed = rewriteSeedPromptUuids(historySeed, promptUuids)
      // Resume ring seed carries refs, not base64: prefer the sidecar's public
      // ref form by uuid (wins even over a lost/altered SDK handle), else the
      // handle parse (spec §5). Applied after the uuid bridge so the sidecar
      // lookup keys on the same server `u` uuids the seed rows now carry.
      historySeed = projectSeedImageRefs(historySeed, await this.loadSidecarImageContent(id))
      // Backfill background-subagent completions the seed lacks — the CLI
      // doesn't persist task_notification frames either, and a completion no
      // client consumed live is otherwise unrecoverable (the WorkingBubble
      // pill would strand on 'running' after every reload). See the helper.
      // discard() finalizes its seed through the same step (source id there).
      const extra = await backfillSubagentCompletions(historySeed, { cwd: meta.cwd, sessionId: id })
      if (extra.length > 0) {
        log.info(
          `[session ${id}] backfilled ${extra.length} background-subagent completion(s) ` +
          `missing from the disk seed (from sidecar transcripts)`,
        )
        historySeed = [...historySeed, ...extra]
      }
    }
    // Transcript seq reconciliation BEFORE spawn starts the pump (Task 3):
    // the seq store must cover the full pre-restart history before any live
    // ingest can allocate seqs into it, or a first-turn message would land
    // at seq 0 ahead of hundreds of older messages. (The fresh-id fork /
    // Side-Chat paths have the same ordering guarantee via
    // preseedForkTranscript — their JSONL is non-empty from birth because
    // forkSession copies the source transcript into the new id's file.)
    await this.ensureTranscriptReconciled(id)
    // Degraded fence (spec §10 resume/spawn): a failed-reconcile holder must
    // NOT start a pump — the session stays read-only dormant until an explicit
    // rebuild retry clears degraded. This keeps degraded sessions out of the
    // live state (no seq-less live broadcast) and honors "no pump on
    // rebuild-required failure". retryTranscriptReconcile resumes only after
    // clearing degraded, so recovery still spawns. Reads the holder via the
    // map (same accessor as the other fences), not the reconcile return.
    if (this.transcriptStores.get(id)?.degraded === true) throw new HttpError(423, 'transcript-degraded')
    const spawned = await this.spawn(id, resumeOpts, undefined, historySeed, undefined, undefined, undefined, undefined, promptUuids ?? [])
    // Crash recovery (spec §7.2): re-materialize/re-dispatch prompts that were
    // queued-not-published / enqueue-not-attempted when the prior process died.
    await this.recoverPendingInputs(id)
    // Drain-preserve replay (spec §8.1 step 6, Task 5 review #1): replay the
    // DURABLE drained-to-pending bucket on EVERY successful resume — independent
    // of whether this resume came from the auto-executor, an explicit Retry, or a
    // crash restart. A prior auto attempt's preserved rows must survive a later
    // Retry (preserveQueued:false) and a crash between drain and replay; gating on
    // the fresh live-queue drain would strand them in the read-only bucket forever.
    // No-ops when the bucket is empty.
    await this.replayDrained(id)
    // Process recovery (spec §8.1, Task 4): the session is now live again. If a
    // durable pending rebuild survived the restart (re-armed during reconcile),
    // re-evaluate the auto-rebuild now that a provider exists to quiesce.
    this.schedulePendingRebuilds(id)
    return spawned
  }

  /** Respawn a FRESH conversation on an existing session id, discarding any
   *  prior turn-less state. Used by resume() when the session has no SDK
   *  transcript AND never completed a turn — e.g. one that only ran local
   *  `!` commands (whose output never entered the SDK input, so no turn /
   *  result / transcript was ever written). Mirrors clear()'s respawn, but
   *  operates on a DORMANT session (no live Query to tear down first).
   *
   *  Reuses the id, cwd, model, permissionMode, betas, effort, and hooks so
   *  the user keeps the same sidebar entry / grouping; starts a brand-new
   *  SDK conversation under that id (no `resume:`). The prior `!` output is
   *  gone regardless — it lived only in the in-memory ring, already lost at
   *  dormancy.
   *
   *  No `parentId` / Side-Chat systemPrompt is carried: a turn-less Side
   *  Chat that went dormant is an edge case, and carrying parentId would
   *  make the respawned session an orphan (filtered out of the sidebar) and
   *  subject to the abandoned-side-chat GC. Dropping it promotes the session
   *  to a normal, usable one — the safer outcome, consistent with the
   *  spawn()-doesn't-carry-parentId review. */
  private async respawnFresh(id: string, meta: SessionMeta): Promise<SessionInfo> {
    const provider = meta.provider ?? this.defaultProvider
    // Re-inject the persisted plugin subset so a turn-less session that goes
    // dormant keeps its picker selection on respawn (same as resume/fork/
    // clear). Without this, snapshotMeta would capture undefined and
    // writeStore would clobber the persisted subset.
    const freshOpts = this.baseSpawnOptions({
      provider,
      cwd: meta.cwd,
      model: meta.model,
      permissionMode: meta.permissionMode,
      title: meta.title,
      effortLevel: meta.effortLevel,
      thinking: meta.thinking,
      taskBudget: meta.taskBudget,
      autoCompactWindow: meta.autoCompactWindow,
      betas: meta.betas,
      hooks: meta.hooks,
      // Same spawn-time reach as the source: a resumed / recreated / forked
      // session keeps the user's additional working directories.
      additionalDirectories: meta.additionalDirectories,
      enabledPlugins: meta.enabledPlugins,
      preset: meta.preset,
      presetRevision: meta.presetRevision,
      cliDebug: meta.cliDebug,
    })
    // Carry the main-thread persona, same drop-guard as resume/fork. Without
    // this a turn-less dormant session comes back plain AND snapshotMeta
    // persists that as the new truth — silently clearing a persona the user
    // set, with nothing to restore it from.
    freshOpts.agent = this.effectiveStartAsAgent(meta, 'respawnFresh', id)
    // Re-apply the session's OWN MCP selection (same as resume / clear).
    await this.applySessionMcpServers(freshOpts, meta.mcpServerNames, id)
    log.info(
      `[session ${id}] respawnFresh: no transcript + no completed turn — ` +
      `starting a fresh conversation on the same id`,
    )
    // spawn() with no `resume:` / `forkSession` sets sessionId=id (a fresh
    // conversation reusing the id) and builds a new canUseTool. The prior
    // persisted meta is read for carry-forward fields (gitStartSha, fastMode,
    // hooks, lastTurnAt=undefined, createdAt) but NOT
    // parentId. No transcript file exists for a turn-less session, so the
    // fresh same-id spawn does not trip the CLI's "Session ID already in
    // use" file-existence guard.
    return this.spawn(id, freshOpts)
  }

  /** Adopt a session that exists on disk but isn't in our store — i.e. one
   *  the `claude` CLI created directly. Reads the transcript metadata via
   *  the OWNING provider's `getSessionInfo(id)` (no `dir`, so the SDK scans
   *  every project dir, matching its own resume-by-id fallback) and
   *  synthesises a SessionMeta that the normal resume path can consume.
   *
   *  The owner is whichever provider actually has the transcript on disk,
   *  NOT the host default: a native-default host must still adopt the
   *  CLI-created sessions the /resume picker surfaces (native's getSessionInfo
   *  only sees native logs). Every provider that reads disk transcripts is probed,
   *  default first so an id both providers claim resolves deterministically.
   *
   *  `lastTurnAt` is set to the transcript's `lastModified` (a non-null
   *  value): the file's very existence proves at least one `result` landed,
   *  so the downstream `!meta.lastTurnAt` "no_data" guard must pass. Returns
   *  null when no transcript exists, so the caller falls through to 404. */
  private async adoptDiskSession(id: string): Promise<SessionMeta | undefined> {
    const rank = (p: AgentProvider) => (p.name === this.defaultProvider ? 0 : 1)
    const candidates = this.providers.list().sort((a, b) => rank(a) - rank(b))
    for (const provider of candidates) {
      if (!provider.getSessionInfo) continue
      let info: ResumableSession | undefined
      try {
        info = await provider.getSessionInfo(id)
      } catch (err) {
        log.warn(`[session ${id}] adoptDiskSession(${provider.name}): getSessionInfo threw:`, err)
        continue
      }
      if (!info) continue
      if (this.isSessionDeleteTombstoned(id)) return undefined
      const now = Date.now()
      const meta: SessionMeta = {
        id,
        provider: provider.name,
        createdAt: info.createdAt ?? info.lastModified ?? now,
        lastActivityAt: info.lastModified ?? now,
        cwd: info.cwd,
        // Only a REAL title (on-disk customTitle — a CLI-side /rename) is
        // carried. Never derive one from firstPrompt/summary: conversation
        // content is not a name, and a derived title here would ride the resume
        // spawn as Options.title — the CLI then persists it as custom-title
        // entries, permanently masking any future CLI aiTitle. Untitled stays
        // untitled (sidebar falls back to the id prefix).
        title: info.title,
        messageCount: 0,
        terminated: false,
        // Non-null so the no_data guard passes — the transcript file existing
        // already proves a completed turn.
        lastTurnAt: info.lastModified ?? now,
        // Record the current global set as the adopted session's own selection
        // so future re-spawns carry THIS list (own-list semantics) instead of
        // re-widening to whatever is globally enabled at that future time.
        // An empty store records [] — correct: the host injects nothing, and
        // the CLI still discovers its own config-side servers independently.
        mcpServerNames: Object.keys(this.mcpStore?.toSdkConfig() ?? {}),
      }
      this.store?.upsert(meta)
      log.info(`[session ${id}] adopted disk session (provider=${provider.name}, cwd=${info.cwd ?? '<none>'}) for resume`)
      return meta
    }
    return undefined
  }

  /** Lazy adopt-on-resume entry point. The format work belongs to an active
   *  `adoptOnResume` transcript-importer plugin; the host only applies the
   *  native-credential gate, publishes through the atomic writer, and flips
   *  the meta. With the plugin disabled/absent, no candidate is found and the
   *  session stays on its CLI transcript (bytes untouched). */
  private async adoptToNativeIfPossible(meta: SessionMeta): Promise<SessionMeta> {
    if (!this.store) return meta
    const defaultProvider = this.providers.get(this.defaultProvider)
    if (!defaultProvider?.capabilities?.supportsTranscriptAdoption) return meta
    if (!canAdoptToNative(meta.profileId)) return meta
    const stateDir = this.store.getDir()
    if (await hasNativeSessionLog(stateDir, meta.id)) {
      const snapshot = await loadNativeSessionLog(stateDir, meta.id).catch(() => null)
      if (snapshot && snapshot.totalBytes === snapshot.completeBytes) {
        const healed = this.clearTranscriptMissingTermination(meta)
        if (healed !== meta) this.store.upsert(healed)
        return healed
      }
    }
    const adopted = await this.transcriptImporters.adopt(meta.id)
    if (!adopted.ok) {
      if (!adopted.noSource) log.warn(`[${meta.id}] adopt-on-resume refused: ${adopted.reason}`)
      return meta
    }
    const published = await publishTranscriptLog({
      stateDir,
      id: adopted.targetId,
      cwd: adopted.cwd,
      events: adopted.events,
      tempSuffix: '.adopting',
    })
    if (published.status === 'refused') {
      log.warn(`[${meta.id}] adopt-on-resume publication refused: ${published.reason}`)
      return meta
    }
    const flipped = this.clearTranscriptMissingTermination({ ...meta, provider: 'native' })
    this.store.upsert(flipped)
    log.info(`[${meta.id}] adopt-on-resume: session is now native`)
    return flipped
  }

  /** Adoption/publish is positive ground truth that a resumable transcript now
   *  exists. Clear the stale transcript_missing tombstone so the session leaves
   *  the dimmed "ended" state instead of remaining dead after a successful heal. */
  private clearTranscriptMissingTermination(meta: SessionMeta): SessionMeta {
    if (!meta.terminated || meta.terminatedReason !== 'transcript_missing') return meta
    return { ...meta, terminated: false, terminatedReason: undefined }
  }

  /** Probe the SDK's on-disk transcript for a session.
   *
   *  `lastTurnAt` only proves *we once observed a `result` for this id in
   *  this process*. It does NOT prove the SDK's `~/.claude/projects/<dir>/
   *  <id>.jsonl` is still on disk — the user could have deleted the file,
   *  switched machines via a synced sessions.json, etc. Both `fork()` and
   *  `resume()` will hand the SDK a `resume: id` and watch the CLI
   *  subprocess error out with "No conversation found with session ID:
   *  <uuid>" the moment the file is missing.
   *
   *  `getSessionInfo({ dir })` reads exactly the file the CLI would, so
   *  this is the authoritative probe — no need to recreate the SDK's
   *  cwd-encoding ourselves. When `dir` is omitted the SDK scans every
   *  project directory, which matches the CLI's own resume-by-id
   *  fallback. Returns false on any error (file missing, permission
   *  denied, etc.) so callers can refuse the operation uniformly. */
  private async hasSdkTranscript(meta: { id: string; cwd?: string; provider?: string }): Promise<boolean> {
    const providerName = meta.provider ?? this.defaultProvider
    const provider = this.providers.get(providerName)
    if (!provider.hasTranscript) return true
    try {
      const hasTranscript = await provider.hasTranscript(meta as SessionMeta)
      if (!hasTranscript) {
        // Distinguish "file genuinely missing" (info===undefined) from
        // "SDK threw" (caught below). The former is the common case
        // (user/tool deleted the jsonl); the latter is interesting
        // because it means the SDK itself misbehaved and we want a
        // breadcrumb to chase it. Including cwd helps because the SDK
        // encodes the cwd into the on-disk path, so a wrong cwd is the
        // first thing to check next time.
        log.warn(
          `[session ${meta.id}] hasSdkTranscript: getSessionInfo returned undefined ` +
          `(cwd=${meta.cwd ?? '<none>'}) - jsonl is missing on disk`,
        )
      }
      return hasTranscript
    } catch (err) {
      log.warn(
        `[session ${meta.id}] hasSdkTranscript(${providerName}) threw ` +
        `(cwd=${meta.cwd ?? '<none>'}):`,
        err,
      )
      return false
    }
  }

  /** Mark a persisted session as terminated due to a missing SDK
   *  transcript and broadcast the update. Used by `fork()` and
   *  `resume()` when the on-disk jsonl has gone away under our feet.
   *  `caller` is "fork" or "resume" so post-mortem log greps can tell
   *  which path tripped. */
  private markTranscriptMissing(meta: SessionMeta, caller: 'fork' | 'resume' | 'side-chat'): void {
    if (this.isSessionDeleteTombstoned(meta.id)) return
    log.warn(
      `[session ${meta.id}] marking terminated:transcript_missing via ${caller} ` +
      `(cwd=${meta.cwd ?? '<none>'}, lastTurnAt=${meta.lastTurnAt ?? 'none'}, ` +
      `messageCount=${meta.messageCount})`,
    )
    const mark: Pick<SessionMeta, 'terminated' | 'terminatedReason'> = {
      terminated: true,
      terminatedReason: 'transcript_missing',
    }
    // Field-scoped patch of the CURRENT entry, so a meta snapshot the caller
    // took before its transcript probe can't revert a concurrent write. A
    // session with no store entry (caller-built fallback meta) is inserted
    // whole, as before.
    let next = this.store?.patch(meta.id, mark)
    if (!next) {
      next = { ...meta, ...mark }
      this.store?.upsert(next)
    }
    this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(next) })
  }

  private readProviderHistoryPage(
    providerName: string,
    id: string,
    opts: { before?: number; beforeUuid?: string; limit: number; afterUuid?: string },
  ): Promise<HistoryPage> {
    const provider = this.providers.get(providerName)
    if (!provider.readHistoryPage) {
      throw new HttpError(501, `provider ${providerName} does not support history pagination`)
    }
    return provider.readHistoryPage(id, opts)
  }

  /** Fork a session: spawn a new session whose transcript is initialised
   *  from the source session's on-disk log, but which gets a fresh UUID
   *  so future turns diverge. Implemented via SDK's `options.resume` +
   *  `forkSession: true`. Uses the source's cwd/model/permissionMode by
   *  default; the title is suffixed " (fork)" so sidebars can tell the
   *  two apart at a glance.
   *
   *  Source can be live OR dormant — we pull metadata from memory first,
   *  persistence second. Terminated sessions can still be forked (their
   *  transcript lives in ~/.claude/projects/ regardless).
   *
   *  Refuses to fork a source whose SDK hasn't completed a turn yet: the
   *  SDK only writes ~/.claude/projects/<cwd>/<id>.jsonl after the first
   *  `result` message, so forking earlier fails with `No conversation
   *  found with session ID: <uuid>` from the CLI. `lastTurnAt` is our
   *  ground-truth signal (set only by the pump on a real `result`). */
  async fork(id: string, opts?: ForkOpts): Promise<SessionInfo> {
    // Locked on the SOURCE id (see opLock): the source's meta / sidecars are
    // what fork reads across its awaits.
    return this.opLock.run(id, () => this.doFork(id, opts))
  }

  private async doFork(id: string, opts?: ForkOpts): Promise<SessionInfo> {
    const live = this.sessions.get(id)
    let meta: SessionMeta | undefined = live ? live.meta : this.store?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    this.assertTranscriptMutable(id)
    // Durable-aware (Task 5): a DORMANT source's holder is gone, so the sync
    // flag gate would miss its durable pending payload — fork pre-seeds from
    // the provider log and could lose the only pending copy (spec §11).
    await this.assertRebuildAdmissionDurable(id)
    if (!meta.lastTurnAt) {
      throw new HttpError(
        400,
        `session ${id} has no completed turns yet — send at least one message and wait for the reply before forking`,
      )
    }
    // resumeSessionAt (branch-from-a-point) only takes effect with
    // forkSession (empirically verified: --resume-session-at without
    // --fork-session is a no-op, because truncating the persisted history
    // is destructive on a same-id resume but safe on a fork copy). fork()
    // always sets forkSession, so passing resumeSessionAt here is honored.
    // forkFromLastSafe (the crash-recovery "Fork from last completed turn"
    // button) resolves the newest successful turn below, dropping a
    // poisonous trailing turn.
    // Side Chats are ephemeral, scoped to their parent's conversation, and
    // carry a non-mutating boundary prompt. Forking one would manufacture a
    // sibling-of-Side-Chat session whose `parentId` is dropped (forkOpts does
    // not propagate it), masking it as a normal workspace-mutating session.
    // Refuse at the entry point.
    if (meta.parentId) {
      throw new HttpError(400, `session ${id} is a Side Chat and cannot be forked.`)
    }
    // `forkFromLastSafe` (the crash-recovery "Fork from last completed turn"
    // button): resolve the newest successfully-completed turn as the fork
    // point, dropping any poisonous trailing turn. ensureAnchorsLoaded
    // returns chronological anchors; the last entry is the newest. No anchor
    // means no completed turn, which the lastTurnAt guard above already
    // covers — keep the explicit error so the UI can explain why.
    let resumeSessionAt = opts?.resumeSessionAt
    if (!resumeSessionAt && opts?.forkFromLastSafe) {
      const anchors = await this.ensureAnchorsLoaded(id)
      const last = anchors[anchors.length - 1]
      if (!last) {
        throw new HttpError(400, `session ${id} has no completed turn to fork from`)
      }
      resumeSessionAt = last.assistantUuid
    }
    // Phase 3b: AFTER the fork refusal gates (mutable/rebuild/Side Chat/
    // completed-turn), a dormant claude source adopts to native before the
    // probe + seed read; a live source forks on its own provider. When !live,
    // meta IS the store's SessionMeta (opLock holds the id — the re-read is
    // the same value, typed as the persistence shape the helper takes).
    if (!live) {
      const stored = this.store?.get(id)
      if (stored) meta = await this.adoptToNativeIfPossible(stored)
    }
    // The lastTurnAt guard above only proves we once saw a `result` in
    // memory; it doesn't prove the SDK's transcript file is still on
    // disk. Without this probe a missing jsonl spawns a doomed Query
    // whose CLI subprocess errors with "No conversation found with
    // session ID: <uuid>" — confusing for the user (the fork panel
    // opens, then crashes a beat later). Mark the source terminated so
    // the sidebar dims it and the user can clear it out.
    if (!(await this.hasSdkTranscript(meta))) {
      // Mark the persisted meta so reloads / sidebar refreshes show the
      // session as terminated. We don't unload a live source here: the
      // user might still want to scroll its in-memory history one more
      // time, and the next resume attempt will re-trip this same guard.
      const persisted: SessionMeta = this.store?.get(id) ?? {
        id: meta.id,
        provider: meta.provider ?? this.defaultProvider,
        createdAt: meta.createdAt,
        lastActivityAt: meta.lastActivityAt,
        cwd: meta.cwd,
        model: meta.model,
        permissionMode: meta.permissionMode,
        title: meta.title,
        betas: meta.betas,
        // SessionMeta tracks messageCount; the live Session tracks
        // history. Use whichever applies. (`meta` is one or the other.)
        messageCount: live ? live.runtime.transcript.history.length + live.runtime.transcript.subagentHistory.length : (meta as SessionMeta).messageCount,
        terminated: true,
        terminatedReason: 'transcript_missing',
        lastTurnAt: meta.lastTurnAt,
        gitStartSha: meta.gitStartSha,
      }
      this.markTranscriptMissing(persisted, 'fork')
      throw new HttpError(
        410,
        `session ${id}'s SDK transcript file is missing on disk — it cannot be forked. The session has been marked terminated; delete it from the sidebar.`,
      )
    }
    // `inheritIdentity`: for discard (which is an in-place truncation, not a
    // sibling branch) keep the source's title verbatim instead of appending
    // " (fork)" — the user expects the conversation to continue under the
    // same name, not a renamed fork.
    const title = opts?.inheritIdentity ? meta.title : (meta.title ? `${meta.title} (fork)` : undefined)
    const sourceProvider = meta.provider ?? this.defaultProvider
    const forkOpts = this.baseSpawnOptions({
      provider: sourceProvider,
      // An isolated source forks back to the user's main repo: two sessions
      // sharing one worktree is a clobber hazard, and forking INTO a second
      // worktree is out of scope for v1. The user can re-check isolation on
      // the fork's own create path.
      cwd: meta.worktree?.mainRepoPath ?? meta.cwd,
      model: meta.model,
      permissionMode: meta.permissionMode,
      title,
      // Carry effort + thinking forward so the fork matches the source.
      // Thinking is a spawn-time Options key, so unlike fastMode (re-applied
      // post-spawn below) it rides the opts directly.
      effortLevel: meta.effortLevel,
      thinking: meta.thinking,
      // Same for the task budget (Options.taskBudget — pure spawn-time key,
      // no post-spawn re-apply exists).
      taskBudget: meta.taskBudget,
      autoCompactWindow: meta.autoCompactWindow,
      // Same as resume: preserve `context-1m-...` etc. so the fork has the
      // same effective window as the source. See resume() for the cast rationale.
      betas: meta.betas,
      hooks: meta.hooks,
      // Same spawn-time reach as the source: a resumed / recreated / forked
      // session keeps the user's additional working directories.
      additionalDirectories: meta.additionalDirectories,
      enabledPlugins: meta.enabledPlugins,
      preset: meta.preset,
      presetRevision: meta.presetRevision,
      cliDebug: meta.cliDebug,
    }) as Options & { provider?: string; enabledPlugins?: string[]; memory?: unknown; cliDebug?: boolean }
    forkOpts.resume = id
    forkOpts.forkSession = true
    // Carry the start-as agent forward only while its def still exists and
    // is enabled; otherwise the fork drops it (logged) to a normal session.
    forkOpts.agent = this.effectiveStartAsAgent(meta, 'fork', id)
    // When branching from a specific point (the turn-tail "Fork from here"
    // button / crash-recovery forkFromLastSafe / explicit resumeSessionAt),
    // truncate the fork's model history to this uuid. Only honored because
    // forkSession is set (see method-header note). The CLIENT-visible
    // transcript is cut separately below — the provider seed alone leaves the
    // manager's pre-seed showing the source's full conversation.
    forkOpts.resumeSessionAt = resumeSessionAt
    // Carry the auto-memory intent onto the new id (fork has no existingMeta
    // — snapshotMeta captures it from here). meta already prefers the live
    // session over the persisted store entry.
    forkOpts.memory = coerceMemory(meta.memory)
    // Re-apply the source session's OWN MCP selection (same as resume).
    await this.applySessionMcpServers(forkOpts, meta.mcpServerNames, id)
    // Inherit the parent's session-level skill override when the source is
    // currently live (override is RAM-only — dormant sources have nothing to
    // copy and the fork falls back to the global policy, same as resume).
    // Pass it through spawn() so the new Query starts with the correct
    // initial skills (Options.skills) and so applyDynamicSkillOverrides
    // below can re-pin the same map at the flag layer if the parent had
    // moved away from `inherit`.
    const parentOverride = live?.runtime.ramOverrides.skillOverride
    // Seq-space ordering guarantee (Task 3, review round 1): pre-seed the
    // fork's store from the source's composition BEFORE spawn starts the
    // fork's pump — same contract as resume()'s pre-spawn reconcile.
    // forkSession makes the CLI copy the source transcript into the fork's
    // own JSONL only when its subprocess starts, so a post-spawn reconcile
    // could never see the pre-fork rows before the first live ingest.
    // discard() passes its finalized historySeed (the kept prefix, already
    // carrying the source's result frames and rewritten prompt uuids —
    // composeCutSeed cuts the source's reconciled transcript, which
    // composeTranscriptEntries built that way). A fork FROM AN ANCHOR
    // (resumeSessionAt, including forkFromLastSafe) composes the same cut
    // prefix here: the provider's fork seed retains only events up to the
    // anchor, so an uncut pre-seed would make every fork's UI show the full
    // source conversation while only the model context differed. A plain
    // fork (no anchor) keeps composing the source's full renderable
    // transcript, which is what the provider copy contains.
    const forkId = randomUUID()
    let forkHistorySeed = opts?.historySeed
    if (!forkHistorySeed && resumeSessionAt) {
      try {
        forkHistorySeed = await this.composeCutSeed(id, resumeSessionAt, { live: live !== undefined })
      } catch (err) {
        // The provider's fork seed is the authority on cut validity (an
        // unknown uuid throws fork-boundary there). A manager transcript
        // that cannot place the anchor — a stale sidecar, a non-renderable
        // frame — falls back to the full pre-seed instead of failing a fork
        // the provider may still accept. The pre-seed is already a
        // best-effort accelerator (preseedForkTranscript degrades on error).
        log.warn(`[session ${id}] fork: cannot cut transcript at ${resumeSessionAt}: ${(err as Error).message}`)
      }
    }
    // The task-result sidecar follows the fork like every other sidecar.
    // Full copy (no cut-point filter — a task record is not tied to a
    // specific message, so there is nothing to truncate at). Lives HERE —
    // pre-spawn — rather than in discard()'s post-fork sidecar block: spawn
    // fires hydrateTasks on the new id immediately, so a copy that lands
    // after spawn races (and loses to) the hydrate load and the fork's
    // tasks map stays blank. Pre-spawn the file is already there when the
    // hydrate reads it, and a plain fork() (which never reaches discard's
    // block) inherits too.
    const inheritedTasks = (await this.taskResultStore.load(id)) ?? []
    if (inheritedTasks.length > 0) {
      await this.taskResultStore.save(forkId, inheritedTasks)
    }
    const forkSeed = await this.preseedForkTranscript(forkId, id, { seed: forkHistorySeed })
    const bridgedPromptUuids = forkSeed.promptUuids
    // Mark spawn started BEFORE the CLI copies the source transcript into the
    // fork's log (spec §11): from here, a missing target log can no longer be
    // proven "never created", so recovery fails closed (source-lost) rather
    // than falling back to the possibly-stale pre-seed snapshot.
    await this.forkSeedStore.markSpawnStarted(forkId)
    const forkInfo = this.spawn(
      forkId,
      forkOpts,
      undefined,
      forkSeed.historySeed,
      parentOverride,
      // Carry the source's pure-UI pref overrides + first-party tool pins onto
      // the fork so a pinned header / auto-recap override survives forking.
      // No-op when the source inherits global (all undefined) — the fork then
      // inherits global too.
      { showPinnedUserMessage: meta.showPinnedUserMessage, autoRecap: meta.autoRecap, transcriptDetail: meta.transcriptDetail, appToolsGit: meta.appToolsGit, firstPartyTools: meta.firstPartyTools },
      // joinGroupOf: the source id — Y joins X's group (append semantics;
      // X stays, since fork doesn't remove the source). The crash-recovery
      // "Fork from last completed turn" button sets `replacesSource` so the
      // client instead REPLACES X with Y (X is dead) — Y takes X's group
      // slot, never overflowing the cap.
      id,
      undefined, // evictingSource
      // promptUuids: seed the live fork's in-memory list with the bridged
      // inherited mappings (round 3). onPromptEcho persists the WHOLE
      // in-memory list with writeAtomic REPLACE semantics, so without this
      // seed the fork's first post-fork echo would overwrite the sidecar
      // file and wipe the bridged mappings off disk — reintroducing the
      // restart duplication on the normal fork→send→restart flow.
      bridgedPromptUuids,
      opts?.replacesSource,
      // Carry the parent's tool-surface profile so a fork doesn't silently
      // drop a configured built-in tool set (RAM-only, like skillOverride).
      live?.runtime.ramOverrides.toolProfile,
    )
    if (parentOverride && parentOverride.kind !== 'inherit') {
      // Best-effort — the dynamic flag-layer pin matters mostly when the
      // override switches between sets the SDK loads at boot vs. at flag
      // time. Failures are logged but never block the fork (the user still
      // has a working forked session; we'd rather complete the fork and
      // tell them the override didn't replay than fail the whole call).
      const forked = this.sessions.get(forkInfo.id)
      if (forked) {
        void this.applyDynamicSkillOverrides(forked).catch((err) => {
          log.warn(`[session ${forkInfo.id}] fork: re-applying parent skillOverride failed:`, err)
        })
      }
    }
    // fastMode is runtime state re-applied via applyFlagSettings, not an
    // Options field spawn() reads (it only carries forward from an existing
    // persisted meta, which the fork's brand-new UUID lacks). Re-apply it on
    // the live fork so a fast-mode session stays fast after forking — same
    // workaround clear() uses. The crash-recovery "Fork from last completed
    // turn" button forks a fast-mode session, so without this the fork would
    // silently drop fast mode. Best-effort: a failure is logged and the fork
    // still completes.
    const sourceFastMode = live?.meta.fastMode ?? meta.fastMode
    if (sourceFastMode) {
      const provider = this.providers.get(sourceProvider)
      if (provider?.capabilities?.supportsFastMode) {
        try {
          await this.setFastMode(forkInfo.id, true)
        } catch (err) {
          log.warn(`[session ${forkInfo.id}] fork: re-applying fastMode failed:`, err)
        }
      }
    }
    return forkInfo
  }

  /** Discard every message AFTER a given assistant message, keeping that
   *  turn and everything before it. Implemented as a fork from the anchor
   *  (`resumeSessionAt` is inclusive — the anchor message is kept) followed
   *  by a clear-style X→Y swap: the source X is removed from the sidebar
   *  (unloaded, `removed` broadcast) and Y replaces it in the panel. The
   *  source transcript is left on disk by default (recoverable via
   *  `/resume`); pass `deleteOriginal: true` to also unlink X's jsonl.
   *
   *  `composeCutSeed` below is shared with the turn-tail "Fork from here"
   *  button: both cut the client-visible pre-seed at a `resumeSessionAt`
   *  anchor so the fork's transcript matches the provider's model prefix.
   *
   *  `fromAssistantUuid` MUST be the uuid of a successfully-completed turn's
   *  LAST main-thread assistant message (a "turn anchor"). Any other uuid
   *  (a user prompt, a mid-turn assistant frame, a failed turn) would cut
   *  mid-turn and orphan tool_use↔tool_result pairs — refused with 400.
   *  Anchors are persisted by the pump on every `result.subtype==='success'`
   *  (see turn-anchor-store); we look the supplied uuid up there.
   *
   *  Y inherits X's turn-anchor sidecar truncated to the cut point, so a
   *  later discard on Y can still cut at any earlier turn (the feature
   *  composes — repeated discards walk back through history). */
  async discard(
    id: string,
    fromAssistantUuid: string,
    opts?: { deleteOriginal?: boolean },
  ): Promise<SessionInfo> {
    return this.opLock.run(id, () => this.doDiscard(id, fromAssistantUuid, opts))
  }

  private async doDiscard(
    id: string,
    fromAssistantUuid: string,
    opts?: { deleteOriginal?: boolean },
  ): Promise<SessionInfo> {
    this.assertTranscriptMutable(id)
    // Durable-aware (Task 5): refuse discard of a dormant source carrying a
    // durable pending payload (the holder is gone; the sync gate would miss it).
    await this.assertRebuildAdmissionDurable(id)
    // 1. Validate the anchor: it must be a recorded turn anchor (a success
    //    turn's last assistant frame). A uuid not in the sidecar is either
    //    a non-anchor message or a turn whose anchor was never persisted —
    //    either way, cutting there would orphan tool pairs, so refuse.
    //    ensureAnchorsLoaded backfills from disk for sessions whose turns
    //    predate the sidecar, so historical sessions are usable too.
    const anchors = await this.ensureAnchorsLoaded(id)
    const anchorIdx = anchors.findIndex((e) => e.assistantUuid === fromAssistantUuid)
    if (anchorIdx < 0) {
      throw new HttpError(
        400,
        `Cannot discard from this message — it isn't the last reply of a ` +
        `successfully-completed turn. Pick an assistant reply to cut after.`,
      )
    }

    // 2. Fork from the anchor. fork() probes the transcript on disk and
    //    throws 410 (marking X terminated) if it's gone, same as resume.
    //    resumeSessionAt is inclusive (SDK: "up to and including"), so the
    //    anchor's whole turn is preserved and only LATER turns are dropped.
    //    Seed Y's in-memory history ring with X's transcript up to (and
    //    including) the anchor, so the panel shows the kept history
    //    immediately instead of an empty "start a conversation" state.
    //    fork()'s SDK subprocess writes Y's disk transcript async after
    //    spawn, so we can't read Y's disk at spawn time — seed from X's
    //    renderable transcript truncated at the anchor (composeCutSeed).
    //    Older history beyond the seed is paged in by the client's
    //    loadOlder() scroll-up.
    const liveX = this.sessions.get(id)
    const metaX = liveX ? liveX.meta : this.store?.get(id)
    const historySeed = await this.composeCutSeed(id, fromAssistantUuid, { live: liveX !== undefined })
    log.info(`[session ${id}] discard historySeed: ${historySeed.length} msgs`)
    const forkInfo = await this.fork(id, { resumeSessionAt: fromAssistantUuid, historySeed, inheritIdentity: true })

    // 3. Copy X's turn-anchor sidecar to Y, truncated to the cut point
    //    (anchor inclusive). Without this, Y only has anchors for turns it
    //    produces itself — a second discard on Y couldn't cut any earlier
    //    than Y's first new turn, breaking the "repeatedly walk back"
    //    contract. Entries are in completion order, so slice(0, anchorIdx+1)
    //    keeps the anchor and everything before it.
    const inherited = anchors.slice(0, anchorIdx + 1)
    await this.turnAnchorStore.save(forkInfo.id, inherited)

    // Copy X's result-frame sidecar to Y, truncated to the cut point. Only
    // result frames whose assistantUuid is in the inherited anchors (i.e.
    // the turn is at or before the cut point) are kept — later turns'
    // result summaries are discarded along with the turns themselves.
    const resultFrames = (await this.resultFrameStore.load(id)) ?? []
    if (resultFrames.length > 0) {
      const anchorUuids = new Set(inherited.map((a) => a.assistantUuid))
      const inheritedResults = resultFrames.filter((e) => anchorUuids.has(e.assistantUuid))
      if (inheritedResults.length > 0) {
        await this.resultFrameStore.merge(forkInfo.id, inheritedResults)
      }
    }

    // Copy X's subagent sidecar transcripts to Y (whole dir — agent ids are
    // globally unique, so there is nothing to truncate). Without this, Y's
    // own next resume finds no transcripts for the acks Y inherited from X's
    // history and degrades every backfilled completion to 'stopped' — the
    // turn-anchor / result-frame / snapshot sidecars all follow the fork;
    // this one was the missing sibling. Best-effort (see the helper).
    if (metaX?.cwd) {
      await copySubagentTranscripts(metaX.cwd, id, forkInfo.id)
    }

    // Copy X's snapshot sidecar to Y, truncated to the cut point. Mirrors
    // the turn-anchor + result-frame copy logic above:
    //   - keepPatchMessageIds: the inherited anchor assistant uuids (only
    //     patches for turns at/before the cut survive, so a rewind-to-
    //     anchor on Y doesn't reference patches for dropped turns).
    //   - keepMessageIds: the user-message uuids at/before the cut, taken
    //     from the seed (which carries the rewritten server uuids — the
    //     client's uuid-anchored snapshots key on those).
    {
      const keepPatchIds = new Set(inherited.map((a) => a.assistantUuid))
      const keepMessageIds = new Set<string>()
      for (const m of historySeed) {
        if ((m as { type?: string }).type === 'user') {
          const u = (m as { uuid?: string }).uuid
          if (typeof u === 'string') keepMessageIds.add(u)
        }
      }
      await this.snapshotStore.copyForFork(id, forkInfo.id, keepMessageIds, keepPatchIds)
    }

    // 4. Unload X. removeFromStore drops it from the sidebar (clear-style
    //    X→Y swap). deleteOriginal additionally unlinks X's transcript: we
    //    pass `terminated: true` so unload AWAITS the pump (the CLI
    //    subprocess exits, releasing the file handle) before we unlink —
    //    otherwise Windows EPERM/EBUSY on a still-locked jsonl.
    if (opts?.deleteOriginal) {
      await this.unload(id, { terminated: true, reason: 'discarded', removeFromStore: true, awaitDestroy: true })
      const providerName = metaX?.provider ?? this.defaultProvider
      const deletesViaProvider = Boolean(this.providers.get(providerName).deleteTranscript)
      await this.deleteProviderTranscript(providerName, id, { single: true })
      if (!deletesViaProvider) jsonlPageCache.invalidate(id)
      // The transcript is gone — its seq sidecar must go too (a stale
      // sidecar surviving the jsonl would rehydrate seqs for messages
      // that no longer exist).
      await this.removeTranscriptState(id)
      // Await the sidecar removals (not fire-and-forget): callers — the REST
      // route and tests — read them immediately after discard returns, so a
      // pending remove races the read (observed as a flaky "sidecar gone"
      // assertion under full-suite load).
      await this.turnAnchorStore.remove(id)
      await this.resultFrameStore.remove(id)
      await this.taskResultStore.remove(id)
      await this.taskOutputStore.removeSession(id)
      await this.snapshotStore.remove(id)
      await this.promptUuidStore.remove(id)
      await this.clientOperationStore.remove(id)
      await this.steeredStore.remove(id)
      await this.removeResetJournal(id)
      await this.forkSeedStore.remove(id)
    } else {
      await this.unload(id, { removeFromStore: true })
    }

    // Worktree teardown for the discarded session. Y (the fork) landed in the
    // main repo per the fork ruling, so X's worktree is ownerless — and
    // unload() never runs delete()'s cleanup, so without this the worktree
    // dir + git registration leak forever. Best-effort: the helper never
    // throws (branch kept, dir removed).
    if (metaX?.worktree && this.store) {
      await removeWorktreeForSession(this.store.getDir(), id, metaX.worktree, log, metaX.cwd)
    }

    log.info(
      `[session ${id}] discarded ${anchors.length - anchorIdx - 1} turn(s) after anchor ` +
      `${fromAssistantUuid.slice(0, 8)} → forked to ${forkInfo.id}` +
      (opts?.deleteOriginal ? ' (original transcript deleted)' : ' (original kept on disk)'),
    )
    return forkInfo
  }

  /** Compose a cut-at-anchor seed: X's durable renderable transcript (the
   *  same set the seq window serves the UI) up to and including the
   *  cut-point message, plus that turn's own result frame. Shared by
   *  discard() (an in-place truncation) and fork-from-anchor (the turn-tail
   *  "Fork from here" / crash-recovery fork, which keep X). One source, one
   *  truncation — the old ring-then-disk dual path could only ever seed a
   *  ring/page WINDOW (the oldest kept messages silently vanished from Y's
   *  panel) and, when the anchor sat outside that window, seeded the
   *  UNTRUNCATED tail instead (showing the very turns the user discarded).
   *
   *  The seq store is un-capped and already holds result frames (the SDK
   *  never persists them to disk; `resultFrameStore` re-merges them on a
   *  rebuild) and steered prompts (seq-assigned at dispatch). Subagent inner
   *  frames never enter it — the shared isRenderableSdkMessage gate rejects
   *  `parent_tool_use_id != null` — so they are not carried into Y, matching
   *  what a restart of X renders.
   *
   *  Throws when the cut point is not in the transcript: the anchor sidecar
   *  lists it as a legal cut, but there is nothing to cut — seeding anything
   *  else would show the wrong history.
   */
  private async composeCutSeed(
    id: string,
    fromAssistantUuid: string,
    opts: { live: boolean },
  ): Promise<SDKMessage[]> {
    const t = await this.ensureTranscriptReconciled(id)
    const anchorSeq = t.store.seqOf(fromAssistantUuid)
    if (anchorSeq === undefined) {
      throw new HttpError(400, `Cannot cut the session from this message — it is not in the session transcript.`)
    }
    // The cut turn's own result frame lands AFTER its last assistant message
    // in the stream, so a cut at the anchor alone drops it — while Y's
    // result-frame sidecar copy below keeps it. On Y's restart the compose
    // would then re-insert it and backfillFromEntries would append it at the
    // tail (out of order). Append it BY IDENTITY (the sidecar's
    // assistantUuid → resultUuid link, the same one mergeResultFrames uses to
    // position it) rather than widening the cut through its seq: a queued
    // user prompt can be recorded between the anchor and its result
    // (send() records the prompt synchronously; the pump records the result
    // when it arrives), and a seq-wide cut would pull that prompt — a message
    // from the discarded future — into Y.
    const win = t.store.window(anchorSeq + 1, anchorSeq + 1)
    let seed = win.messages.map((m) => m.msg as SDKMessage)
    // Mirror mergeResultFrames' selection: LAST non-empty entry wins. A
    // pre-fix placeholder record can sit AHEAD of the real one for the same
    // assistantUuid (session 07790d71), and a later turn that produced no
    // assistant output keys its result to the previous turn's assistant —
    // first-wins would take the wrong frame and diverge from the restart
    // rebuild (whose loser then tail-appends out of order).
    const frames = await this.resultFrameStore.load(id)
    let anchorResult: { resultUuid: string; result?: SDKMessage } | undefined
    for (const e of frames ?? []) {
      if (e.assistantUuid !== fromAssistantUuid) continue
      if (!e.result || isEmptyResultFrame(e.result as { type?: string })) continue
      anchorResult = e
    }
    const resultSeq = anchorResult ? t.store.seqOf(anchorResult.resultUuid) : undefined
    // An evicted result is a retracted frame: drop it (window() would have
    // dropped it too) rather than resurrect it from the sidecar copy.
    const resultEvicted = resultSeq != null && t.store.isEvicted(resultSeq)
    // Already visible in the window? (A result at a covered seq is only in the
    // window when it is NOT a tombstone — window() filters those.)
    const resultInWindow = resultSeq != null && resultSeq <= anchorSeq && !resultEvicted
    if (!resultInWindow && !resultEvicted) {
      if (resultSeq != null && resultSeq > anchorSeq) {
        // Walk the (anchor, result] span instead of appending the result alone:
        // it can hold other DURABLE frames that belong to the kept history —
        // most importantly a task_notification whose launch ack is already in
        // the window, whose loss strands the subagent card as 'running' on Y
        // (and a live discard never re-synthesizes it). User frames in the span
        // are dropped: a prompt recorded there was queued while this turn was
        // closing and belongs to the discarded future.
        for (let s = anchorSeq + 1; s <= resultSeq; s++) {
          const entry = t.store.messageAt(s)
          if (!entry || t.store.isEvicted(s)) continue
          const msg = entry.msg as SDKMessage
          if ((msg as { type?: string }).type === 'user') continue
          seed = [...seed, msg]
        }
      } else if (anchorResult?.result) {
        // The sidecar has the frame but the store does not — take it from the
        // sidecar so the kept turn still closes, and Y's copied sidecar can't
        // re-insert it at the tail.
        seed = [...seed, anchorResult.result]
      }
    }
    // Same completion backfill resume() does, so a discard of a DORMANT
    // session heals its stranded background subagents too. The sidecar
    // transcripts live under X (the session that ran the agents) — pass
    // X's id, not the fork's. Gated on dormant: when X's subprocess is
    // still alive, an un-notified ack means the agent may be IN FLIGHT —
    // synthesizing 'stopped' would mark live work dead in the fork, a lie
    // the fork can never retract (the real completion lands in X's world
    // only). A dormant X's subprocess is provably gone: every agent it
    // launched is terminal-or-dead, so 'stopped' is honest there.
    if (!opts.live) {
      const meta = this.sessions.get(id)?.meta ?? this.store?.get(id)
      const extra = await backfillSubagentCompletions(seed, { cwd: meta?.cwd, sessionId: id })
      if (extra.length > 0) {
        log.info(
          `[session ${id}] backfilled ${extra.length} background-subagent completion(s) ` +
          `missing from the discard seed (from sidecar transcripts)`,
        )
        seed = [...seed, ...extra]
      }
    }
    return seed
  }

  /** Load the turn-anchor sidecar, backfilling from the on-disk transcript
   *  when it's empty. The sidecar is only populated by the pump on NEW
   *  success results, so a session whose turns completed before the feature
   *  shipped has an empty sidecar despite hundreds of completed turns on
   *  disk. This reads the transcript, derives each success turn's last
   *  assistant frame (stop_reason !== 'tool_use', no error), and seeds the
   *  sidecar so subsequent calls read it directly. Returns the (now-loaded)
   *  anchors in chronological order. */
  private async ensureAnchorsLoaded(id: string): Promise<TurnAnchorEntry[]> {
    const existing = (await this.turnAnchorStore.load(id)) ?? []
    if (existing.length > 0) return existing
    // Empty sidecar — backfill from disk. readTurnAnchorsFromDisk returns
    // success-turn last-frames; if the transcript is also empty/missing
    // (no completed turns yet), this returns [] and we skip the write (a
    // concurrent turn could still append later). Use `merge` (not `save`)
    // so a pump append that landed between our load and write is preserved
    // rather than clobbered.
    const backfilled = await readTurnAnchorsFromDisk(id)
    if (backfilled.length > 0) {
      await this.turnAnchorStore.merge(id, backfilled)
      log.info(`[session ${id}] backfilled ${backfilled.length} turn anchor(s) from disk`)
    }
    return backfilled
  }

  /** List the legal "discard from here" cut points for a session — each
   *  successfully-completed turn's last assistant message, with a short
   *  preview of that reply. Drives the client's right-click menu: an
   *  assistant message is a legal cut point iff its uuid is in this list.
   *
   *  Preview is the first ~80 chars of the assistant reply's first text
   *  block; falls back to a tool-use label or the uuid prefix when there's
   *  no text (e.g. a pure tool_use reply). */
  async listDiscardAnchors(id: string): Promise<{
    anchors: Array<{ uuid: string; completedAt: number; preview: string }>
  }> {
    const anchors = await this.ensureAnchorsLoaded(id)
    if (anchors.length === 0) return { anchors: [] }

    // Build a uuid → message map from the on-disk transcript so we can
    // attach a preview without a second pass. readHistoryEntries returns
    // every renderable message in chronological order.
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    const providerName = (live?.meta.provider ?? meta?.provider ?? this.defaultProvider)
    const provider = this.providers.get(providerName)
    const uuidToMessage = new Map<string, unknown>()
    if (provider?.readHistoryEntries) {
      try {
        const afterUuid = live?.meta.forkBoundaryUuid ?? meta?.forkBoundaryUuid
        const entries = await provider.readHistoryEntries(id, afterUuid ? { afterUuid } : {})
        for (const entry of entries) {
          const uuid = (entry.message as { uuid?: string }).uuid
          if (typeof uuid === 'string') uuidToMessage.set(uuid, entry.message)
        }
      } catch (err) {
        log.warn(`[session ${id}] listDiscardAnchors: history read failed:`, err)
      }
    }

    return {
      anchors: anchors.map((a) => ({
        uuid: a.assistantUuid,
        completedAt: a.completedAt,
        preview: previewAssistantMessage(uuidToMessage.get(a.assistantUuid)),
      })),
    }
  }

  /** Create a Side Chat — an ephemeral fork of the parent session's
   *  transcript with a boundary prompt that tells the model the inherited
   *  history is reference-only. The Side Chat is a fully independent session
   *  marked with `parentId` so the UI can distinguish it. */
  async createSideChat(parentId: string): Promise<SessionInfo> {
    const live = this.sessions.get(parentId)
    const meta = live ? live.meta : this.store?.get(parentId)
    if (!meta) throw new HttpError(404, `parent session ${parentId} not found`)
    this.assertTranscriptMutable(parentId)
    // Durable-aware (Task 5): a dormant parent's holder is gone; refuse Side
    // Chat pre-seed while a durable pending payload survives (spec §11).
    await this.assertRebuildAdmissionDurable(parentId)
    if (meta.terminated) {
      throw new HttpError(400, 'Cannot create a Side Chat from a terminated session.')
    }
    if (meta.parentId) {
      throw new HttpError(400, 'Cannot create a Side Chat from a Side Chat.')
    }
    // Side Chat forks the parent's SDK transcript (resume + forkSession). The
    // only real precondition is that a transcript exists to fork — and a
    // freshly resumed session always has one (resume itself probes the disk
    // and would have marked it terminated otherwise). `lastTurnAt` is NOT a
    // valid gate here: it's a fallible in-memory proxy stamped only on a real
    // `result`, so a bare resume (system/init, no result) or a session left
    // over from the spawn()-drops-lastTurnAt bug starts with it undefined
    // despite a perfectly good transcript. Gate on the authoritative disk
    // probe instead, mirroring resume(). See session-manager.ts:517-523.
    if (!(await this.hasSdkTranscript(meta))) {
      const persisted: SessionMeta = this.store?.get(parentId) ?? {
        id: meta.id,
        provider: meta.provider ?? this.defaultProvider,
        createdAt: meta.createdAt,
        lastActivityAt: meta.lastActivityAt,
        cwd: meta.cwd,
        model: meta.model,
        permissionMode: meta.permissionMode,
        title: meta.title,
        betas: meta.betas,
        messageCount: live ? live.runtime.transcript.history.length + live.runtime.transcript.subagentHistory.length : (meta as SessionMeta).messageCount,
        terminated: true,
        terminatedReason: 'transcript_missing',
        lastTurnAt: meta.lastTurnAt,
        gitStartSha: meta.gitStartSha,
      }
      this.markTranscriptMissing(persisted, 'side-chat')
      throw new HttpError(
        410,
        `Session ${parentId}'s transcript is missing on disk — cannot create a Side Chat. The session has been marked terminated.`,
      )
    }
    const title = meta.title ? `${meta.title} — Side Chat` : 'Side Chat'
    const sourceProvider = meta.provider ?? this.defaultProvider
    // Capture the fork boundary: the parent's newest renderable message uuid
    // at fork time. The fork copies the parent's transcript verbatim into the
    // Side Chat's on-disk file, so this uuid is the last inherited line;
    // everything after it is the Side Chat's own conversation. History reads
    // (getHistoryPage / resume seed / search) pass it as `afterUuid` to keep
    // the inherited parent prefix out of the Side Chat UI (it's reference-only
    // context for the model). A failed read falls back to no boundary
    // (pre-fix behaviour) rather than blocking Side-Chat creation.
    let forkBoundaryUuid: string | undefined
    try {
      const tail = await this.readProviderHistoryPage(sourceProvider, parentId, { limit: 1 })
      forkBoundaryUuid = messageUuid(tail.messages[0])
    } catch {
      /* disk read failed — fall back to no boundary (pre-fix behaviour) */
    }
    const sideChatOpts: Options & {
      provider?: string
      parentId?: string
      forkBoundaryUuid?: string
      enabledPlugins?: string[]
      memory?: unknown
    } = {
      provider: sourceProvider,
      resume: parentId,
      forkSession: true,
      cwd: meta.cwd,
      model: meta.model,
      permissionMode: meta.permissionMode,
      title,
      effort: meta.effortLevel,
      thinking: thinkingForSpawn(meta.thinking),
      taskBudget: meta.taskBudget,
      betas: meta.betas as Options['betas'],
      enabledPlugins: meta.enabledPlugins,
      settings: meta.hooks || meta.autoCompactWindow !== undefined
        ? ({
            ...(meta.hooks ? { hooks: toSdkHooksSettings(meta.hooks) } : {}),
            ...(meta.autoCompactWindow !== undefined ? { autoCompactWindow: meta.autoCompactWindow } : {}),
          } as Settings)
        : undefined,
      // New id (same as fork): carry the auto-memory intent via opts.
      memory: meta.memory,
      parentId,
      forkBoundaryUuid,
      // Inject side-chat instructions via the system prompt so the model
      // knows it's in a side conversation from the very first turn — without
      // triggering a boundary turn (which enqueueUserMessage would do).
      // This mirrors Codex's approach of setting developer_instructions in
      // the fork config rather than injecting a user-message boundary.
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: SIDE_DEVELOPER_INSTRUCTIONS,
        // Render per request instead of recording at first spawn: these
        // instructions are app-managed and may change across versions, so a
        // resumed side chat must pick up the current text rather than reuse a
        // prompt recorded by an older build (SDK 0.3.267 default is to record).
        snapshot: false,
      },
    }
    // Re-apply the parent's OWN MCP selection (same as fork).
    await this.applySessionMcpServers(sideChatOpts, meta.mcpServerNames, parentId)
    // Seq-space ordering guarantee (Task 3, review round 1) — same forkSession
    // hazard as fork(): the Side Chat's own JSONL is a copy of the parent's
    // that only materializes when its CLI starts, so the inherited tail is
    // pre-seeded from the PARENT's JSONL bounded by the fork boundary (the
    // same afterUuid filter every Side-Chat history read applies). Without
    // this, a first live message would take seq 0 ahead of the inherited rows.
    const sideChatId = randomUUID()
    const { promptUuids: bridgedPromptUuids } = await this.preseedForkTranscript(sideChatId, parentId, { afterUuid: forkBoundaryUuid })
    // Same spawn-marker contract as doFork (spec §11 covers Side Chat too):
    // mark started BEFORE the CLI copies the parent log, so a later missing
    // log fails closed (source-lost) rather than falling back to the snapshot.
    await this.forkSeedStore.markSpawnStarted(sideChatId)
    // promptUuids (round 3): seed the live Side Chat's in-memory list with
    // the bridged mappings — same onPromptEcho writeAtomic-REPLACE rationale
    // as fork().
    return this.spawn(
      sideChatId,
      sideChatOpts,
      undefined, // customEnv
      undefined, // historySeed
      undefined, // skillOverride
      undefined, // prefs
      undefined, // joinGroupOf
      undefined, // evictingSource
      bridgedPromptUuids,
    )
  }

  /** Fire-and-forget capture of git anchors at session spawn: the
   *  worktree's HEAD SHA (gitStartSha, "This session" anchor) and the
   *  work-tree top level (repoRoot, git-snapshot fan-out group key).
   *  Extracted from spawn() for readability; gitStartSha is only captured
   *  once per session (autoResume restores it from meta), while repoRoot
   *  is re-captured whenever missing so sessions persisted before the
   *  field existed heal on their next spawn. */
  private captureGitHead(session: Session): void {
    if (!session.meta.cwd) return
    const capturedFor = session.meta.cwd
    if (!session.meta.gitStartSha) {
      void tryCaptureGitHead(capturedFor).then((sha) => {
        // Identity check (not .has): a replaced Session object under the same
        // id must not write. cwd check: a relocation mid-capture must not let
        // a stale rev-parse re-anchor the session to the old tree. Patch only
        // this field — these callbacks land at an arbitrary point relative to
        // any locked op on the session, so a wholesale writeStore here could
        // revert a concurrent meta write.
        if (!sha || session.meta.terminated || session.meta.cwd !== capturedFor || this.sessions.get(session.meta.id) !== session) return
        this.patchMeta(session, { gitStartSha: sha })
        this.store?.patch(session.meta.id, { gitStartSha: sha })
        this.broadcastGlobal({ kind: 'update', session: this.info(session) })
      }).catch(() => {})
    }
    if (!session.meta.repoRoot) {
      void tryCaptureRepoRoot(capturedFor).then((root) => {
        if (!root || session.meta.terminated || session.meta.cwd !== capturedFor || this.sessions.get(session.meta.id) !== session) return
        this.patchMeta(session, { repoRoot: root })
        this.store?.patch(session.meta.id, { repoRoot: root })
      }).catch(() => {})
    }
  }

  /** Mirror the provider's next-turn values into the one Session object read
   *  by SessionInfo, persistence, auxiliary calls, and the permission broker. */
  private syncEffectiveSettings(session: Session): void {
    const settings = session.services.handle.getEffectiveSettings?.()
    if (!settings) return
    this.patchMeta(session, {
      model: settings.model,
      ...(settings.permissionMode !== undefined
        ? { permissionMode: settings.permissionMode as Session['meta']['permissionMode'] }
        : {}),
      effortLevel: settings.effortLevel as Session['meta']['effortLevel'],
      agent: settings.agent ?? undefined,
    })
  }

  /** Shared spawn path for create(), resume(), and fork(). */
  private spawn(
    id: string,
    opts: Options & { provider?: string },
    customEnv?: Record<string, string>,
    historySeed?: SDKMessage[],
    skillOverride?: SessionSkillOverride,
    prefs?: { showPinnedUserMessage?: boolean; autoRecap?: boolean; transcriptDetail?: TranscriptDetailMode; appToolsGit?: boolean; firstPartyTools?: Record<string, boolean | null>; pinned?: boolean },
    /** When this spawn is a fresh Y that should land in an existing session
     *  X's sidebar group, pass X's id here so the `created` broadcast carries
     *  `joinGroupOf: X`. Set by `/clear`, restart, and fork. Append
     *  semantics: the client appends Y to X's group in the same render batch
     *  Y appears — X is NOT removed by this signal (for `/clear`/restart the
     *  POST-driven swapSession / session-removed evicts X afterward; for
     *  fork X stays). This append-then-evict ordering keeps X grouped until
     *  it's actually gone from `sessions`, so neither X nor Y flashes under
     *  "Ungrouped". Undefined for every other caller.
     *  `evictingSource`: pass `true` for `/clear` and restart — X is being
     *  evicted, so the client bypasses its `maxGroupSize` cap when appending
     *  Y (the group only grows transiently until swapSession / session-removed
     *  removes X). Without it, a FULL group skips the append and Y flashes
     *  under "Ungrouped". Absent for fork (X stays → the cap stands). */
    joinGroupOf?: string,
    evictingSource?: boolean,
    /** On resume: the promptUuids sidecar loaded from disk, used to seed
     *  `session.dispatch.promptUuids` (so subsequent sends append to the pre-restart
     *  list) AND — at the resume() call site — to rewrite the historySeed's
     *  prompt uuids (SDK V → server U). On fork / Side Chat: the mappings
     *  preseedForkTranscript bridged from the source — seeding the live
     *  session's in-memory list is what keeps onPromptEcho's whole-list
     *  writeAtomic save from wiping the bridged sidecar file on the fork's
     *  first post-fork echo. Undefined for every other caller (fresh spawn /
     *  clear start with an empty list). */
    promptUuids?: PromptUuidEntry[],
    /** Set by the crash-recovery "Fork from last completed turn" button: the
     *  source session X is dead and the fork Y is its continuation, so the
     *  client should REPLACE X with Y in the sidebar group (instead of the
     *  ordinary fork's append that X stays in the group). Lets Y land in X's
     *  group slot even when the group is at `maxGroupSize` — X leaves the
     *  group, so it never overflows. Undefined for every other caller. */
    replacesSource?: boolean,
    /** Per-session tool-surface profile to carry onto this spawn (RAM-only,
     *  like skillOverride): set by /clear and fork so a configured tool
     *  surface survives those respawns. On a fresh create, the create-body
     *  passthrough is captured instead (see extractToolProfile). Undefined =
     *  no default tool surface beyond whatever the create body set. */
    toolProfile?: SessionToolProfile,
    /** A provider reset owns the base skill policy even when it is explicitly
     *  undefined. Skip only the spawn-time override projection; clear re-applies
     *  the RAM override afterward without persisting it as the new base. */
    preserveBaseSkillPolicy = false,
    /** Hold store/list/created publication behind a provider durable seed. */
    deferPublication = false,
  ): SessionInfo {
    const providerName = opts.provider ?? this.defaultProvider
    const provider = this.providers.get(providerName)
    const fullOpts: Options & { provider?: string } = { ...opts, provider: providerName }
    if (this.isSessionDeleteTombstoned(id)) {
      // delete() may overtake any slow async path via its op-lock escape
      // hatch. A tombstone covers both resume and turn-less fresh respawns,
      // and also the window before metadata removal has completed.
      throw new HttpError(410, `session ${id} was deleted and cannot be respawned`)
    }
    const requestedMode = fullOpts.permissionMode

    // NOTE: the spawn-time mode filter (which of plan/auto/… actually reaches
    // the SDK) lives in claude-provider's sdkForwardMode — there is nothing to
    // do with permissionMode here. `requestedMode` is read only for
    // snapshotMeta / logging below; the session's own `permissionMode` field
    // (set below) stays the source of truth for canUseTool and the UI.

    // The app's default is the 1M-context beta — the New Session dialog sends
    // it on every create. Fill the same default on every OTHER spawn path here
    // (the single funnel create / resume / respawnFresh / fork / clear pass
    // through) so a session that carries no betas — chiefly one adopted from
    // disk, CLI-created or re-opened after delete — doesn't resume bare-model
    // and silently drop to the model's default 200K window. Normalizing
    // fullOpts BEFORE snapshotMeta keeps the persisted meta and the subprocess
    // consistent, so resume/fork/clear/restart inherit the flag.
    //
    // Only ABSENT betas (undefined) are defaulted. An explicitly supplied
    // list — including `[]`, the API-visible way to opt out of the 1M window
    // and run at the model's native context — is respected verbatim.
    if (fullOpts.betas === undefined) {
      fullOpts.betas = [ONE_M_CONTEXT_BETA]
    }

    if (!fullOpts.resume || fullOpts.forkSession) {
      fullOpts.sessionId = id
    }

    const existingMeta = this.store?.get(id)
    const metaSnapshot = sessionMetaFromOptions(fullOpts, providerName)

    // Profile resolution: prefer opts.profileId (create/fork), fall back to
    // persisted meta (resume/respawn). A dangling pin self-heals to the
    // active profile.
    const requestedProfileId =
      (fullOpts as { profileId?: string }).profileId ?? existingMeta?.profileId
    let profile = effectiveProfileFor(requestedProfileId)
    let profileId = requestedProfileId
    if (profileId && !findProfile(defaultConfig.profiles, profileId)) {
      log.warn(`[session ${id}] profile ${profileId} no longer exists — clearing reference`)
      profileId = undefined
      profile = effectiveProfileFor(undefined)
    }
    metaSnapshot.profileId = profileId

    // Split the resume/discard seed by frame origin (see the Session literal
    // below for why). stampReceivedAt is set-only-if-absent, so frames that
    // already carry a timestamp (the normal case) keep it.
    const seedMain: SDKMessage[] = []
    const seedSub: SDKMessage[] = []
    for (const m of historySeed ?? []) {
      stampReceivedAt(m)
      if (getParentToolUseId(m) != null) seedSub.push(m)
      else seedMain.push(m)
    }

    // Seed the in-memory ring with the on-disk transcript tail on resume.
    // A normally-running session maintains the invariant "history holds the
    // session's recent messages"; a resumed session starts with an empty
    // ring because the SDK loads the transcript as CONTEXT and never
    // re-emits it through the Query stream. Without this seed, the first
    // subscribe replays nothing and the client shows a blank transcript
    // until a new turn lands. Seeding here ? before the pump starts and the
    // session enters the map ? restores the invariant so replay / reconnect
    // / second-panel subscribe all see the history with zero client-side
    // special-casing. readHistoryPage already normalizes to the live wire
    // shape AND applies the same oversized-tool_result cap the live pump
    // does (see history-reader.ts / trimLargeToolResults), so seeded and
    // live frames are indistinguishable downstream.
    // Seed split by frame origin: main-thread frames go to `history`,
    // subagent frames (parent_tool_use_id != null ? only present in seeds
    // built from a live session's merged view, e.g. discard(); the
    // claude/CLI disk reader drops isSidechain lines, while the native log
    // keeps them) to `subagentHistory`. Each ring takes
    // its own tail, so neither budget can crowd the other at seed time.
    // stampReceivedAt fills in any frame that lacks a timestamp (a disk
    // line without one) so the mergedHistory sort stays a total order.
    const historySeedMain = seedMain.slice(-this.historyCap)
    const historySeedSub = seedSub.slice(-this.subagentHistoryCap)
    // Persisted metadata is built once here (precedence / lifecycle resets
    // live in sessionMetaForSpawn). Every later field mutation goes through
    // the meta helpers ? there are no flat persisted fields on Session.
    const meta = sessionMetaForSpawn({
      id,
      provider: providerName,
      now: Date.now(),
      opts: fullOpts,
      snapshot: metaSnapshot,
      existingMeta,
      prefs,
      messageCount: historySeedMain.length + historySeedSub.length,
    })

    const runtime = createSessionRuntime({
      // The profile this subprocess is spawned WITH, recorded for the aux
      // calls: an unpinned session keeps running on it even after the user
      // activates another profile (RAM-only — see SessionCapabilityState.spawnProfile).
      spawnProfile: profile,
    })
    // Seed dispatch-side runtime state; promptUuids carries the resume
    // sidecar (empty for fresh spawn / fork / clear).
    runtime.dispatch = { ...runtime.dispatch, promptUuids: promptUuids ?? [] }
    runtime.turn = { ...runtime.turn, running: true }
    runtime.transcript = {
      ...runtime.transcript,
      history: historySeedMain,
      subagentHistory: historySeedSub,
    }
    runtime.ramOverrides = {
      // Carry a spawn-scoped tool-surface profile. A caller-supplied profile
      // (/clear, fork) wins; otherwise capture any create-body passthrough so
      // it too survives a later /clear. RAM-only — see SessionRamOverrideState.
      toolProfile: toolProfile ?? extractToolProfile(fullOpts),
      // Seed the session-level skill override. RAM-only — fork() passes
      // the parent's value through; create()/resume() pass undefined and
      // fall back to the global config via the spawn-time projection
      // below. Stored on the Session so info()/persist() can broadcast it
      // and so applyDynamicSkillOverrides can re-apply on later switches.
      skillOverride,
    }
    const session: Session = {
      meta,
      runtime,
      services: createSessionServices(undefined as unknown as ProviderSessionHandle),
    }

    // Resolve the native auto-memory containment roots before the broker
    // closure is built (native only; claude leaves them undefined). Covers
    // every spawn path through this funnel — create / resume / fork / clear.
    this.refreshMemoryRoots(session)

    if (!fullOpts.canUseTool) {
      const broker = this.permBroker.buildCanUseTool(
        session,
        (s, snapshot) => this.notifyGlobalPermissionRequest(s, snapshot),
        (s) => this.notifyPermissionPendingChanged(s),
      )
      // The snapshot barrier rides the same callback: it runs before the
      // broker resolves, so the first tool of a turn cannot outrun the
      // turn-start snapshot or its own before-copy.
      const canUseTool = this.withSnapshotCapture(session, broker)
      session.services.canUseTool = canUseTool
      fullOpts.canUseTool = canUseTool
    } else {
      session.services.canUseTool = fullOpts.canUseTool as Session['services']['canUseTool']
    }

    // Elicitation (MCP OAuth auth / server-initiated forms). Mirrors the
    // canUseTool wiring above. No global-broadcast consumer for now —
    // elicitation is inherently interactive; the dialog appears in the
    // session's Chat panel via the per-session channel + REST snapshot.
    // Pending-changed rebroadcast is kept so SessionInfo updates ride the
    // same fan-out if we later surface a pending-elicitation badge.
    if (!fullOpts.onElicitation) {
      const onElicitation = this.elicitBroker.buildOnElicitation(
        session,
        undefined,
        (s) => {
          if (!this.sessions.has(s.meta.id)) return
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        },
      )
      session.services.onElicitation = onElicitation
      fullOpts.onElicitation = onElicitation
    } else {
      session.services.onElicitation = fullOpts.onElicitation as Session['services']['onElicitation']
    }

    // User dialogs (blocking CLI prompts, e.g. refusal fallback). Mirrors the
    // elicitation wiring above, plus the atomic pair: `supportedDialogKinds`
    // is handed to the SDK ALONGSIDE the callback (non-empty kinds without a
    // callback make the SDK spawn throw; a callback without kinds is dead
    // code because the CLI fails closed).
    if (!fullOpts.onUserDialog) {
      const onUserDialog = this.dialogBroker.buildOnUserDialog(
        session,
        undefined,
        (s) => {
          if (!this.sessions.has(s.meta.id)) return
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        },
      )
      session.services.onUserDialog = onUserDialog
      fullOpts.onUserDialog = onUserDialog
      ;(fullOpts as { supportedDialogKinds?: string[] }).supportedDialogKinds = [
        ...SUPPORTED_DIALOG_KINDS,
      ]
    } else {
      session.services.onUserDialog = fullOpts.onUserDialog as Session['services']['onUserDialog']
    }

    // @-reference guidance on EVERY spawn path that passes through this
    // funnel (create / resume / respawnFresh / fork / clear / Side Chat).
    // Composes with whatever the caller supplied — the Side Chat preset
    // append, a create-body custom prompt — and never replaces it. The CLI
    // appends a preset-append AFTER a main-thread agent's persona prompt
    // (probe-verified), so persona sessions keep their persona.
    fullOpts.systemPrompt = withFileReferenceGuidance(fullOpts.systemPrompt)

    const sdkOptions = {
      ...applyToolProfile(applySkillPolicyToOptions(fullOpts, skillOverride, preserveBaseSkillPolicy), session.runtime.ramOverrides.toolProfile),
    } as Options & { provider?: string }
    delete sdkOptions.provider
    // Normalize the spawn-time additional working directories ONCE, on the
    // payload EVERY provider sees: relative entries resolve against the
    // session cwd, a leading `~` expands, duplicates collapse. Without this
    // the raw create body (e.g. a repeated path) would reach the CLI's
    // --add-dir argv and the native roots verbatim — snapshotMeta normalizes
    // the persisted copy, but the provider payload is built from fullOpts.
    const normalizedAddDirs = normalizeAdditionalDirectories(
      fullOpts.cwd,
      (fullOpts as { additionalDirectories?: unknown }).additionalDirectories,
    )
    if (normalizedAddDirs) sdkOptions.additionalDirectories = normalizedAddDirs
    else delete sdkOptions.additionalDirectories
    // Strip the app-level plugin selection so it doesn't reach the SDK:
    // Options.enabledPlugins is a {[k:string]: string[]|boolean|object} MAP
    // (plugin@marketplace → enabled flag), but we carry a string[] of keys
    // for our own subset resolution. The SDK only needs Options.plugins
    // (resolved paths, set by applyStandardQueryOpts via the provider).
    delete (sdkOptions as { enabledPlugins?: unknown }).enabledPlugins
    // Strip the app-level memory intent (same reason as enabledPlugins):
    // the SDK has no `Options.memory` — it's re-applied post-spawn via
    // applyFlagSettings by the provider. Leaving it in would hand the CLI
    // arg builder an unknown key.
    delete (sdkOptions as { memory?: unknown }).memory
    // Strip cliDebug: not an SDK Option (applied post-spawn via the provider's
    // own resolution). baseSpawnOptions' return rides into sdkOptions through
    // providerExtras — leaving it in would hand the CLI arg builder an unknown key.
    delete (sdkOptions as { cliDebug?: boolean }).cliDebug
    // Strip the app-level MCP selection (the raw create-time name list): the
    // resolved map already rides as Options.mcpServers — the SDK has no
    // Options.enabledMcpServers key. Same unknown-key hazard as cliDebug.
    delete (sdkOptions as { enabledMcpServers?: unknown }).enabledMcpServers
    // Strip the create-time per-session UI prefs (the client restart flow
    // sends them on the body). They are pure app-level state mirrored into
    // SessionInfo — the SDK has no such Options keys.
    for (const key of ['showPinnedUserMessage', 'autoRecap', 'transcriptDetail']) {
      delete (sdkOptions as Record<string, unknown>)[key]
    }
    // Strip the preset provenance: `preset`/`presetRevision` are app-level
    // snapshot metadata set by the create route (or copied back from the
    // stored meta on re-spawn), not SDK Options. Same unknown-key hazard as
    // cliDebug; the native provider's whitelist would drop them anyway.
    for (const key of ['preset', 'presetRevision', 'teamRootId', 'teamName', 'teamParentId', 'teamMode']) {
      delete (sdkOptions as Record<string, unknown>)[key]
    }
    // The create body's `settings` rides the flag-settings layer, which
    // outranks the top-level env — so it needs the same blocklist as the env
    // map filtered in the provider (see session-env.ts). The HTTP route
    // already rejects this with a 400; this covers non-HTTP callers.
    const sdkFlagSettings = (sdkOptions as { settings?: { env?: Record<string, string> } }).settings
    if (sdkFlagSettings?.env) {
      sdkFlagSettings.env = filterClientEnv(sdkFlagSettings.env)
    }
    // Inject the first-party in-process MCP servers (session-cwd-bound tools)
    // into the spawn-time mcpServers map. Done AFTER snapshotMeta so the
    // persisted `mcpServerNames` stays the user-configured set. Record the
    // pre-injection user map so an immediate first-party toggle can re-run
    // injection without dropping the user's servers.
    session.runtime.misc.dynamicMcpServers = fullOpts.mcpServers as Record<string, unknown> | undefined
    session.runtime.capabilities.firstPartyErrors = undefined
    fullOpts.mcpServers = this.mcp.injectAll(fullOpts.mcpServers as Record<string, unknown> | undefined, session) as Options['mcpServers'] | undefined
    const handle = provider.createSession({
      id,
      provider: providerName,
      profile,
      cwd: fullOpts.cwd,
      model: fullOpts.model,
      agent: fullOpts.agent,
      permissionMode: requestedMode === 'plan' ? 'default' : requestedMode,
      title: fullOpts.title,
      betas: Array.isArray(fullOpts.betas) ? fullOpts.betas : undefined,
      effortLevel: session.meta.effortLevel,
      thinking: session.meta.thinking,
      taskBudget: session.meta.taskBudget,
      fastMode: session.meta.fastMode,
      memory: session.meta.memory,
      cliDebug: this.resolveCliDebug(session),
      env: customEnv,
      mcpServers: fullOpts.mcpServers as Record<string, unknown> | undefined,
      enabledPlugins: (fullOpts as { enabledPlugins?: string[] }).enabledPlugins ?? existingMeta?.enabledPlugins,
      // The session pump acks every terminal result (buildPumpDeps), so an
      // in-process core can hold an injection-only turn until queued user
      // prompts are materialized — user input wins the idle window (T23).
      hostSettlesTurn: true,
      includePartialMessages: fullOpts.includePartialMessages,
      includeHookEvents: true,
      inProcessHookForward: (_sid, event) => this.recordHookRun(id, event),
      inProcessTaskSnapshot: (_sid, tasks) => {
        void this.reconcileTasksFromStopHook(id, tasks).catch((err) => {
          log.warn(`[session ${id}] Stop-hook task reconcile failed:`, err)
        })
      },
      inProcessSubagentStop: (_sid, info) => this.settleBackgroundSubagentFromHook(id, info),
      // Forward subagent text/thinking frames so SubagentOverlay can render
      // the nested transcript. Spawn-time SDK Options key (config-gated;
      // not runtime-switchable — it's not a Settings key).
      forwardSubagentText: this.forwardSubagentText,
      resume: fullOpts.resume,
      forkSession: fullOpts.forkSession,
      resumeSessionAt: (fullOpts as { resumeSessionAt?: string }).resumeSessionAt,
      onUserMessageConsumed: (msg) => this.onInputConsumed(id, msg),
      onUserMessagePersistence: (msg) => {
        if (typeof msg.uuid === 'string') this.releaseAttachmentLeasesForUuid(id, msg.uuid)
      },
      onSupplementDelivered: (uuid, outcome) => this.onSupplementDelivered(id, uuid, outcome),
      canUseTool: fullOpts.canUseTool as ((...args: unknown[]) => Promise<unknown>) | undefined,
      // Native `/compact` control action: record the request (with its focus
      // instructions) on the session; the post-settle trigger (onTurnSettling's
      // setImmediate — the same point as the auto-compact trigger) runs the
      // in-place compaction flow once the control turn has settled idle.
      // Recording here rather than compacting inline is the lifecycle contract:
      // compactInPlace refuses an in-flight turn, and the control turn IS in
      // flight until its result settles. A gone session (deleted mid-turn) has
      // nothing to compact.
      requestCompact: async (instructions) => {
        const s = this.sessions.get(id)
        if (s) s.runtime.compaction.manualCompactRequest = { instructions }
      },
      // Host-bound mid-turn compaction (native loop round boundary): pressure
      // or post-overflow recovery while the turn is live. The session awaits
      // this callback, so a landed compaction returns true and the loop
      // continues/retries against the compacted history.
      compactDuringTurn: (req) => this.compactDuringTurn(id, req),
      // Native plugin-contribution errors (e.g. an MCPB bundle refusal) reach
      // the same pluginErrors surface the claude pump folds from init frames.
      onPluginErrors: (errors) => {
        const s = this.sessions.get(id)
        if (s && !pluginErrorsEqual(s.runtime.capabilities.pluginErrors, errors)) {
          s.runtime.capabilities.pluginErrors = errors.length > 0 ? errors : undefined
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        }
      },
      onActiveWorktree: (worktree) => this.applyActiveWorktree(id, worktree),
      onElicitation: fullOpts.onElicitation as ((...args: unknown[]) => Promise<unknown>) | undefined,
      // Atomic pair: the SDK requires onUserDialog whenever
      // supportedDialogKinds is non-empty, so the two always travel together.
      onUserDialog: fullOpts.onUserDialog as ((...args: unknown[]) => Promise<unknown>) | undefined,
      supportedDialogKinds: (fullOpts as { supportedDialogKinds?: string[] }).supportedDialogKinds,
      // Side Chats carry the same developer instructions the claude provider
      // receives through Options.systemPrompt.append (set in sideChatOpts),
      // and every session carries the @-reference guidance — but the native
      // provider builds its prompt in-process and has no SDK options, so it
      // gets the texts through this provider-level field.
      systemPromptAppend: nativeSystemPromptAppend((fullOpts as { parentId?: string }).parentId),
      teamPort: this.teamToolPort,
      providerExtras: { sdkOptions },
    })
    session.services.handle = handle
    this.syncEffectiveSettings(session)

    // Same-id replacement (resume()/respawnFresh() spawn with an existing
    // id): if a live handle already sits in the map under this id, destroy it
    // BEFORE overwriting. Otherwise the previous handle is orphaned and keeps
    // running — a duplicate session (observed with racing resume() calls).
    // destroy() detaches the old handle's lifecycle callbacks so its exit
    // can't fire cleanup into the new session.
    const superseded = this.sessions.get(id)
    if (superseded && superseded.services.handle && superseded.services.handle !== handle) {
      log.warn(`[session ${id}] spawn superseding a live session — destroying prior handle`)
      this.cancelPrecomputed(superseded)
      try {
        void this.destroyProviderHandle(superseded.services.handle, 'session superseded by new spawn').catch((err) => {
          log.warn(`[session ${id}] failed to destroy superseded handle:`, err)
        })
      } catch (err) {
        log.warn(`[session ${id}] failed to destroy superseded handle:`, err)
      }
    }

    session.runtime.turn.pumpTask = this.pump(session)
    // Clear any snapshot / sidecar tombstone from a previous session with
    // this id, so the new session's sidecar writes are not silently suppressed.
    this.snapshotStore.revive(id)
    this.snapshots.revive(id)
    this.turnAnchorStore.revive(id)
    this.resultFrameStore.revive(id)
    this.taskResultStore.revive(id)
    this.taskOutputStore.revive(id)
    this.promptUuidStore.revive(id)
    this.clientOperationStore.revive(id)
    this.steeredStore.revive(id)
    if (deferPublication) {
      this.deferredPublications.set(id, { joinGroupOf, evictingSource, replacesSource })
    }
    this.sessions.set(id, session)
    // Fill session.runtime.tasks.tasks from the durable sidecar (fire-and-forget — see the
    // method). AFTER the map insert so a load that lands late still folds into
    // the live object everyone else resolves by id.
    this.hydrateTasks(id, session)
    metrics.gauge('sessions_active', this.sessions.size)
    log.info(`[session ${id}] spawned model=${fullOpts.model ?? 'default'}, permissionMode=${requestedMode ?? 'default'}, resume=${!!fullOpts.resume}`)
    // Zero-turn Context bar seed — fire at spawn, NOT at init: control
    // requests answer seconds before the (proxy-delayable) init frame
    // reaches the pump. See seedContextUsage for the trigger family.
    this.seedContextUsage(session)
    // Resolve the route's DECLARED capability set (profile override → shipped
    // catalog → fail-soft default) so the very first `created` frame already
    // carries the correct visible/levels state — no follow-up update needed.
    // One resolved fact, shared with the wire gate: capability is never
    // re-derived from the model id at request time.
    this.applyCapabilityProjection(session)
    // Brand-new session (or a resume, which also "creates" as far as the
    // UI list is concerned): persist to disk, then broadcast `created`
    // instead of `update`. The frontend `created` handler is the one
    // that knows how to insert, so there's a single canonical origin
    // for the row — no races with the POST /sessions response.
    this.writeStore(session)
    // `joinGroupOf` (set by /clear, restart, fork) is conditionally spread so
    // the wire frame stays clean (no `undefined` key) for plain creates.
    if (!deferPublication) {
      this.broadcastGlobal({
        kind: 'created',
        session: this.info(session),
        ...(joinGroupOf ? { joinGroupOf } : {}),
        ...(evictingSource ? { evictingSource: true } : {}),
        ...(replacesSource ? { replacesSource: true } : {}),
      })
      this.captureGitHead(session)
    }

    return this.info(session)
  }

  private publishDeferredSession(id: string): SessionInfo {
    const deferred = this.deferredPublications.get(id)
    if (!deferred) return this.info(this.requireRunnable(id))
    const session = this.requireRunnable(id)
    // Clear the suppression gate only after the provider's durable barrier has
    // resolved. The created frame is the first globally visible mutation.
    this.deferredPublications.delete(id)
    this.writeStore(session)
    this.broadcastGlobal({
      kind: 'created',
      session: this.info(session),
      ...(deferred.joinGroupOf ? { joinGroupOf: deferred.joinGroupOf } : {}),
      ...(deferred.evictingSource ? { evictingSource: true } : {}),
      ...(deferred.replacesSource ? { replacesSource: true } : {}),
    })
    this.captureGitHead(session)
    return this.info(session)
  }

  private async discardUnpublishedSession(id: string): Promise<void> {
    // Keep suppression active through teardown so neither update nor removed
    // can expose a session that was never successfully published. If destroy
    // rejects, Y may still be live in `sessions`; the gate must then stay in
    // place rather than exposing that ghost through lists or later persistence.
    await this.unload(id, { removeFromStore: true, awaitDestroy: true })
    this.deferredPublications.delete(id)
  }

  /** Send a user turn into an existing session. `clientOperationId` (spec §8.3)
   *  makes the send idempotent: a retry carrying the same key returns the
   *  original dispatch's ack instead of minting a second prompt.
   *  `skillMentions` (phase 7.6) is the batch of skills a `$skill` mention named:
   *  it rides the message as a host annotation, so the provider that consumes
   *  this exact prompt injects the bodies instead of spending `Skill` tool
   *  rounds. */
  async send(id: string, text: string, clientOperationId?: string, skillMentions?: SkillMentionBatch, origin?: TeamMessageOrigin): Promise<SentUserMessage> {
    const s = this.requireSendable(id)
    this.assertTranscriptMutable(id)
    this.assertRebuildAdmission(id)
    const lifecycle = this.beginSend(s)
    return this.opLock.run(id, async () => {
      this.assertSendCurrent(s, lifecycle)
      try {
        // Idempotency check INSIDE the op lock so concurrent retries serialize:
        // the first dispatch records the key before the second checks it.
        const prior = clientOperationId
          ? await this.clientOperationStore.get(id, clientOperationId)
          : null
        if (prior) return { uuid: prior.promptUuid, receivedAt: prior.receivedAt } as SentUserMessage
        if (this.capsOf(s.meta.provider).hostDrivenAutoCompact && this.phaseOf(s) === 'idle') {
          await this.autoCompactBeforeSend(s, lifecycle)
          this.assertSendCurrent(s, lifecycle)
        }
        // Note: the `/clear` slash command is intercepted client-side by
        // src/local-commands.ts, which POSTs /sessions/:id/clear instead of
        // routing through this method (the headless `claude` binary refuses
        // /clear, so we drive the context reset ourselves; see clear()).
        const userMsg: AgentUserMessage = {
          type: 'user',
          message: { role: 'user', content: text },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: s.meta.id,
          ...(skillMentions === undefined || skillMentions.names.length === 0 ? {} : { skillMentions }),
          ...(origin !== undefined ? { origin } : {}),
        }
        log.debug(
          `[session ${id}] send PRE-PUSH — ${text.length} chars, uuid=${userMsg.uuid}, ` +
          `pendingTurns=${s.runtime.turn.pendingTurns}, input.closed=${s.services.handle.closed}, ` +
          `input.queueDepth=${s.services.handle.queueDepth}, ` +
          `running=${s.runtime.turn.running}, terminated=${s.meta.terminated}`,
        )
        const sent = this.dispatchNewUserMessage(s, userMsg, undefined, clientOperationId)
        if (clientOperationId) {
          // Best-effort: the dispatch already succeeded. A record failure must
          // not reject the send (HTTP 500 → client retry → double dispatch) —
          // the idempotency entry is a dedup convenience, not dispatch state.
          try {
            await this.clientOperationStore.record(id, {
              clientOperationId,
              promptUuid: sent.uuid!,
              receivedAt: (sent as { receivedAt?: number }).receivedAt,
            })
          } catch (err) {
            log.warn(`[session ${id}] client-operation record failed (dispatch already succeeded): ${(err as Error).message ?? err}`)
          }
        }
        return sent
      } finally {
        this.endSend(s, lifecycle)
      }
    })
  }

  private acquireAttachmentLeases(content: readonly (ProviderInputContentBlock | ImageRefBlock)[]): Set<string> {
    const ids = new Set<string>()
    for (const block of content) {
      if (block.type !== 'file') continue
      const entry = this.uploadStore.getById(block.attachment.id)
      ids.add(entry?.id ?? block.attachment.id)
    }
    for (const id of ids) this.uploadStore.attachmentReferences.acquireLease(id)
    return ids
  }

  private releaseAttachmentLeaseIds(ids: ReadonlySet<string>): void {
    for (const id of ids) this.uploadStore.attachmentReferences.releaseLease(id)
  }

  private registerAttachmentLeases(sessionId: string, uuid: string, ids: ReadonlySet<string>): void {
    if (ids.size === 0) return
    let messages = this.attachmentSendLeases.get(sessionId)
    if (!messages) {
      messages = new Map()
      this.attachmentSendLeases.set(sessionId, messages)
    }
    messages.set(uuid, new Set(ids))
  }

  private releaseAttachmentLeasesForUuid(sessionId: string, uuid: string): void {
    const messages = this.attachmentSendLeases.get(sessionId)
    const ids = messages?.get(uuid)
    if (!messages || !ids) return
    this.releaseAttachmentLeaseIds(ids)
    messages.delete(uuid)
    if (messages.size === 0) this.attachmentSendLeases.delete(sessionId)
  }

  private releaseAttachmentLeasesForMessages(sessionId: string, messages: readonly AgentUserMessage[]): void {
    for (const message of messages) {
      if (typeof message.uuid === 'string') this.releaseAttachmentLeasesForUuid(sessionId, message.uuid)
    }
  }


  private releaseAllAttachmentLeases(sessionId: string): void {
    const messages = this.attachmentSendLeases.get(sessionId)
    if (!messages) return
    for (const ids of messages.values()) this.releaseAttachmentLeaseIds(ids)
    this.attachmentSendLeases.delete(sessionId)
  }

  /** Send a user turn with a content array (text + image + file blocks).
   *  `clientOperationId` makes the send idempotent (spec §8.3, see send());
   *  `skillMentions` (phase 7.6) mirrors send()'s annotation for a `$skill`
   *  mention that rode a content array. */
  async sendContent(
    id: string,
    content: (ProviderInputContentBlock | ImageRefBlock)[],
    clientOperationId?: string,
    skillMentions?: SkillMentionBatch,
  ): Promise<SentUserMessage> {
    const s = this.requireSendable(id)
    this.assertTranscriptMutable(id)
    this.assertRebuildAdmission(id)
    const lifecycle = this.beginSend(s)
    return this.opLock.run(id, async () => {
      this.assertSendCurrent(s, lifecycle)
      let leaseIds = new Set<string>()
      let leaseRegistered = false
      let userUuid: string | undefined
      try {
        // Idempotency before lease acquisition: a retry returns the original
        // ack without touching attachment leases or re-dispatching.
        const prior = clientOperationId
          ? await this.clientOperationStore.get(id, clientOperationId)
          : null
        if (prior) return { uuid: prior.promptUuid, receivedAt: prior.receivedAt } as SentUserMessage
        if (this.capsOf(s.meta.provider).hostDrivenAutoCompact && this.phaseOf(s) === 'idle') {
          await this.autoCompactBeforeSend(s, lifecycle)
          this.assertSendCurrent(s, lifecycle)
        }
        leaseIds = this.acquireAttachmentLeases(content)
        // Two verification steps, each passing the other's blocks through:
        // file registry resolution (streamed hash), then image ref resolution
        // (object-store verified read). Both reject BEFORE any dispatch, so a
        // dangling/tampered attachment never reaches the SDK or the ring.
        const providerContent: ProviderContentBlock[] = content.some((block) => block.type === 'file')
          ? await resolveAttachmentContent(content as ProviderInputContentBlock[], {
              sessionId: id,
              signal: lifecycle.controller.signal,
              uploadStore: this.uploadStore,
              stateDir: this.store!.getDir(),
            })
          : content as ProviderContentBlock[]
        const resolvedContent: readonly (ProviderContentBlock | ResolvedImageBlock)[] =
          content.some((block) => isImageRefBlock(block))
            ? await resolveImageBlocks(providerContent, {
                signal: lifecycle.controller.signal,
                stateDir: this.store!.getDir(),
              })
            : providerContent
        this.assertSendCurrent(s, lifecycle)
        const userMsg: PublicAgentUserMessage = {
          type: 'user',
          // The public ring/seq/sidecar form keeps ImageRefBlocks. The neutral
          // input union (agent-message.ts) predates them, so the public form is
          // asserted at this single boundary.
          message: { role: 'user', content: publicAttachmentContent(resolvedContent) as ProviderInputContentBlock[] },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: s.meta.id,
          ...(skillMentions === undefined || skillMentions.names.length === 0 ? {} : { skillMentions }),
        }
        if (this.capsOf(s.meta.provider).persistentAttachmentRefs) {
          userUuid = userMsg.uuid!
          this.registerAttachmentLeases(id, userUuid, leaseIds)
          leaseRegistered = true
        }
        const blockSummary = content.map((b) => b.type).join('+')
        const imagePayload = imagePayloadOfContent(content)
        if (imagePayload.images > 0) {
          metrics.count('user_message_images', undefined, imagePayload.images)
          metrics.count('user_message_image_base64_bytes', undefined, imagePayload.bytes)
        }
        log.debug(
          `[session ${id}] sendContent PRE-PUSH — blocks=[${blockSummary}], uuid=${userMsg.uuid}, ` +
          `pendingTurns=${s.runtime.turn.pendingTurns}, input.closed=${s.services.handle.closed}`,
        )
        const sent = this.dispatchNewUserMessage(s, userMsg, resolvedContent, clientOperationId)
        if (clientOperationId) {
          // Best-effort: the dispatch already succeeded. A record failure must
          // not unwind it — the outer catch would release the live attachment
          // lease of a queued-not-published prompt and rethrow (HTTP 500 →
          // client retry → double dispatch). The entry is a dedup convenience.
          try {
            await this.clientOperationStore.record(id, {
              clientOperationId,
              promptUuid: sent.uuid!,
              receivedAt: (sent as { receivedAt?: number }).receivedAt,
            })
          } catch (err) {
            log.warn(`[session ${id}] client-operation record failed (dispatch already succeeded): ${(err as Error).message ?? err}`)
          }
        }
        return sent
      } catch (err) {
        if (this.capsOf(s.meta.provider).persistentAttachmentRefs) {
          if (leaseRegistered && userUuid !== undefined) {
            this.releaseAttachmentLeasesForUuid(id, userUuid)
          } else this.releaseAttachmentLeaseIds(leaseIds)
        }
        throw err
      } finally {
        if (!this.capsOf(s.meta.provider).persistentAttachmentRefs) this.releaseAttachmentLeaseIds(leaseIds)
        this.endSend(s, lifecycle)
      }
    })
  }

  private sendState(s: Session): SendLifecycleState {
    let state = this.sendStates.get(s)
    if (state === undefined) {
      state = { interruptEpoch: 0, clearGeneration: 0 }
      this.sendStates.set(s, state)
    }
    return state
  }

  private beginSend(s: Session): SendLifecycleState & { controller: AbortController } {
    const state = this.sendState(s)
    const controller = new AbortController()
    return { ...state, controller }
  }

  private endSend(s: Session, lifecycle: SendLifecycleState & { controller: AbortController }): void {
    const state = this.sendState(s)
    if (state.controller === lifecycle.controller) state.controller = undefined
    // In-flight send settle (spec §8.1, Task 4): a send that started before
    // admission closed was a quiesce blocker; its settle re-evaluates the pending
    // rebuild. A send that dispatched a turn keeps pendingTurns > 0, so the
    // scheduler stays gated until that turn settles.
    this.schedulePendingRebuilds(s.meta.id)
  }

  private cancelPendingSend(id: string, reason: 'interrupt' | 'clear' | 'delete'): void {
    const s = this.sessions.get(id)
    if (!s) return
    const state = this.sendState(s)
    if (reason === 'clear') state.clearGeneration++
    else state.interruptEpoch++
    state.controller?.abort(new Error(`send cancelled by ${reason}`))
  }

  private assertSendCurrent(
    s: Session,
    lifecycle: SendLifecycleState & { controller: AbortController },
  ): void {
    if (lifecycle.controller.signal.aborted) {
      throw new HttpError(409, `session ${s.meta.id} send was interrupted`)
    }
    const current = this.requireSendable(s.meta.id)
    const state = this.sendState(s)
    if (
      current !== s ||
      this.sessions.get(s.meta.id) !== s ||
      s.runtime.turn.clearing ||
      state.interruptEpoch !== lifecycle.interruptEpoch ||
      state.clearGeneration !== lifecycle.clearGeneration
    ) {
      throw new HttpError(409, `session ${s.meta.id} changed while attachments were resolving`)
    }
    state.controller = lifecycle.controller
  }

  /** Refresh native pressure before an idle dispatch. An in-flight post-turn
   *  compact is joined first, and operation identity is compared across the
   *  usage await so no stale snapshot can bypass compaction. The usage control
   *  call is authoritative and its errors surface to the sender; only the
   *  compact / summary stage is fail-open so a summarizer outage cannot eat
   *  user input. */
  private async autoCompactBeforeSend(
    s: Session,
    lifecycle: SendLifecycleState & { controller: AbortController },
  ): Promise<void> {
    if (!this.capsOf(s.meta.provider).hostDrivenAutoCompact || this.phaseOf(s) !== 'idle') return
    let joined: Promise<void> | undefined
    for (;;) {
      const inFlight = this.autoCompactOperations.get(s)
      if (inFlight !== undefined && inFlight.promise !== joined) {
        try {
          await inFlight.promise
        } catch (err) {
          log.warn(`[session ${s.meta.id}] auto-compact before send failed:`, err)
        }
        this.assertSendCurrent(s, lifecycle)
        joined = inFlight.promise
        continue
      }
      const operationBeforeUsage = this.autoCompactOperations.get(s)
      const raw = await this.contextUsage(s.meta.id)
      this.assertSendCurrent(s, lifecycle)
      // A post-turn trigger may have compacted while the control call was in
      // flight. Its raw snapshot is now stale even if the operation has already
      // settled, so join the latest handle and fetch pressure again.
      if (this.autoCompactOperations.get(s) !== operationBeforeUsage) continue
      const pressure = autoCompactPressureFromRaw(raw)
      try {
        const landed = await this.maybeAutoCompact(s, pressure)
        if (!landed) this.maybePrecomputeCompact(s, pressure)
      } catch (err) {
        log.warn(`[session ${s.meta.id}] auto-compact before send failed:`, err)
      }
      this.assertSendCurrent(s, lifecycle)
      return
    }
  }

  private dispatchNewUserMessage(s: Session, userMsg: AgentUserMessage, providerContent?: undefined, clientOperationId?: string): SentUserMessage
  private dispatchNewUserMessage(
    s: Session,
    userMsg: PublicAgentUserMessage,
    providerContent: readonly (ProviderContentBlock | ResolvedImageBlock)[],
    clientOperationId?: string,
  ): SentUserMessage
  private dispatchNewUserMessage(
    s: Session,
    userMsg: AnyAgentUserMessage,
    providerContent?: readonly (ProviderContentBlock | ResolvedImageBlock)[],
    clientOperationId?: string,
  ): SentUserMessage {
    const rollbackAnchor = this.captureAnchor(s.meta.id, s, userMsg.uuid!)
    try {
      this.dispatchUserMessage(s, userMsg, providerContent, clientOperationId)
      return userMsg as SentUserMessage
    } catch (err) {
      rollbackAnchor()
      s.runtime.dispatch.promptUuids = (s.runtime.dispatch.promptUuids ?? []).filter((entry) => entry.u !== userMsg.uuid)
      throw err
    }
  }

  /** Fire-and-forget snapshot capture + anchor recording for send/sendContent.
   *  See `send()` for the rationale. Never throws to the caller.
   *
   *  When the session is idle (no pending turns, no queued input), the
   *  capture fires immediately — the tree is the clean pre-turn state.
   *  When NOT idle, the capture is deferred: the uuid is stashed in
   *  `pendingSnapshotAnchors` and captured when the message is consumed
   *  (onInputConsumed), so the anchor reflects the actual pre-turn tree
   *  rather than a mid-previous-turn snapshot. */
  private captureAnchor(id: string, s: Session, userUuid: string): () => void {
    const cwd = s.meta.cwd
    if (!cwd) return () => {}
    // Must match phaseOf exactly — includes clearing + backgroundSubagentCount.
    if (this.phaseOf(s) !== 'idle') {
      // Defer — capture on consume when the session is between turns.
      if (!s.runtime.dispatch.pendingSnapshotAnchors) s.runtime.dispatch.pendingSnapshotAnchors = []
      s.runtime.dispatch.pendingSnapshotAnchors.push(userUuid)
      log.debug(`[session ${id}] snapshot anchor deferred for ${userUuid.slice(0, 8)} (session working)`)
      return () => {
        s.runtime.dispatch.pendingSnapshotAnchors = (s.runtime.dispatch.pendingSnapshotAnchors ?? []).filter((uuid) => uuid !== userUuid)
      }
    }
    const previous = s.runtime.transcript.turnSnapshot
    let active = true
    this.captureAnchorNow(id, s, userUuid, () => active)
    return () => {
      active = false
      if (s.runtime.transcript.turnSnapshot?.messageId === userUuid) s.runtime.transcript.turnSnapshot = previous
    }
  }

  /** Capture + recordAnchor unconditionally. Used by captureAnchor (idle
   *  path) and by onInputConsumed for deferred anchors — at consume time
   *  pendingTurns is still >= 1 (the pump keeps it at 1 when more input is
   *  queued), so re-entering captureAnchor would defer forever. Consume
   *  time IS the correct pre-turn tree: the SDK read the message but has
   *  not started its tools yet. */
  private captureAnchorNow(id: string, s: Session, userUuid: string, shouldRecord: () => boolean = () => true): void {
    const cwd = s.meta.cwd
    if (!cwd) return
    const state: SessionTurnSnapshot = {
      messageId: userUuid,
      startTree: null,
      // Replaced immediately below; the field must exist before any tool can
      // observe the state.
      anchorReady: Promise.resolve(),
      captures: new Map(),
    }
    s.runtime.transcript.turnSnapshot = state
    state.anchorReady = (async () => {
      try {
        // 15s timeout: a slow git subprocess (especially the first capture
        // on a large repo, which must seed the shadow index) must not leave
        // the capture pending indefinitely — the lock would stall later
        // captures for the same session. Resolve null on timeout; the
        // capture Promise continues in the background and eventually
        // releases the lock.
        const tree = await raceWithFallback(
          this.snapshots.capture({ sessionId: id, cwd }),
          15_000,
          null,
        )
        state.startTree = tree
        if (tree && shouldRecord()) await this.snapshots.recordAnchor(id, cwd, userUuid, tree)
      } catch (err) {
        log.warn(`[session ${id}] snapshot capture failed: ${(err as Error).message ?? err}`)
      }
    })()
  }

  /**
   * Wrap the permission broker so the first tool of a turn cannot mutate
   * before the turn-start snapshot lands, and so every mutation target gets
   * a whole-file before-copy for paths the git snapshots do not cover.
   * Capture failures are logged and never block the tool.
   */
  private withSnapshotCapture(session: Session, broker: BrokerCanUseTool): BrokerCanUseTool {
    return async (toolName, input, options) => {
      const state = session.runtime.transcript.turnSnapshot
      if (state !== undefined) {
        // The barrier: on a cold repo the first capture can take seconds.
        await state.anchorReady
        for (const target of toolTargetPaths(toolName, input, session.meta.cwd ?? '')) {
          if (state.captures.has(target)) continue
          try {
            state.captures.set(target, await this.snapshots.captureToolTarget(session.meta.id, target))
          } catch (err) {
            log.warn(`[session ${session.meta.id}] tool-target capture failed for ${target}: ${(err as Error).message ?? err}`)
          }
        }
      }
      return broker(toolName, input, options)
    }
  }

  /** Shared tail for send() and sendContent(): push into the SDK input
   *  queue and broadcast to live subscribers.
   *
   *  A shallow clone goes to the SDK so provider-side mutation can never
   *  reach the object we store in the ring and hand to subscribers. The one
   *  piece of state that MUST cross back is `consumedAt`.
   *
   *  The Pushable's onConsume callback stamps it on whatever object it
   *  receives, and it fires on two different schedules:
   *
   *    - IDLE DIRECT HAND-OFF: the SDK already has a waiter parked, so
   *      enqueueUserMessage consumes the clone SYNCHRONOUSLY — before
   *      pushToSession has put the original in the ring. onInputConsumed's
   *      ring scan can't find it yet, so we copy the stamp across here.
   *    - QUEUE SHIFT (sent mid-turn): consumption happens later, inside the
   *      SDK's next(); by then the original IS in the ring and
   *      onInputConsumed stamps it there.
   *
   *  Between them the ring copy always ends up with `consumedAt`, which is
   *  what a client with no cached transcript replays — without it the turn
   *  renders as permanently 'queued' (deriveDeliveryStatus) and inflates the
   *  Composer's "Stop also withdraws N queued messages" count. Stamping the
   *  broadcast in the direct-hand-off case is not a loss of fidelity: a
   *  message the SDK has already read never sat in the queue, so 'queued'
   *  would be a lie. Genuinely queued turns still broadcast without
   *  `consumedAt` and flip later via the `message-consumed` frame. */
  private dispatchUserMessage(
    s: Session,
    userMsg: AnyAgentUserMessage,
    providerContent?: readonly (ProviderContentBlock | ResolvedImageBlock)[],
    clientOperationId?: string,
  ): void {
    // A new top-level user turn invalidates the previous turn's predicted
    // next-prompt. If we leave `lastPromptSuggestion` set, it resurfaces as
    // the reconnect snapshot (subscribePromptSuggestion) and — when the SDK
    // suppresses a fresh suggestion for this turn (plan mode / API error /
    // first turn) — a later resubscribe resurrects the stale prediction.
    // Clear it here, matching the client's own send-time clear.
    if (s.runtime.transcript.lastPromptSuggestion != null) {
      s.runtime.transcript.lastPromptSuggestion = undefined
    }
    if (s.runtime.transcript.lastPromptSuggestions != null) {
      s.runtime.transcript.lastPromptSuggestions = undefined
    }
    // Sends NEVER steer implicitly: a mid-turn prompt always takes the queue
    // route below. Steering is an explicit per-message action on the queued
    // card (`steerQueuedMessage`), so the queue is the single source of truth
    // for "what happens next" until the user promotes one prompt.
    // Providers receive resolved neutral blocks; the ring/broadcast keeps the
    // public structured content. File blocks stay neutral here (each provider
    // owns its file projection); resolved image blocks are projected to the
    // SDK shape — handle text + base64 image — at this single dispatch point,
    // so the queued-not-published providerPayload (enqueued verbatim at
    // materialization) carries the same projected form.
    const forSdk = (providerContent === undefined
      ? { ...userMsg }
      : {
          ...userMsg,
          message: { ...userMsg.message, content: projectImageBlocksForSdk(providerContent) },
        }) as AgentUserMessage
    // T7b Task 2 (spec §8.1): a mid-turn root prompt that did NOT take the
    // steering route is queued-not-published — durably committed, but NO seq,
    // NO ring append, NO real broadcast yet. It materializes (seq + ring +
    // broadcast + provider enqueue) at the prior turn's terminal, in dispatch
    // order, so its assistant reply can never precede it in the seq space.
    // Idle sends keep the synchronous path below (behavior-preserving: the
    // autoResume-window carry and native direct hand-off rely on it). The
    // ledger entry is recorded NOW so withdrawal/heal probes see the pending
    // prompt; consumption is stamped at materialization (dispatchUser).
    //
    // The branch's premise is that a turn terminal WILL arrive to materialize
    // the prompt. A native durable-retry pause breaks that premise: the pump
    // loop parked a failed head prompt and only a direct enqueue releases it,
    // so no terminal is coming even though pendingTurns is still armed (the
    // parked prompt keeps queueDepth > 0). Queueing here would strand the retry
    // forever; fall through to the synchronous path so the enqueue releases the
    // pause and the retry reaches the model.
    if ((s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true) && !s.services.handle.awaitingDurableRetry) {
      this.recordPromptUuid(s, userMsg)
      // receivedAt is the server's receive moment — queue time, not the later
      // materialization — so the published frame carries the true stamp.
      stampReceivedAt(userMsg as SDKUserMessage)
      const writer = this.writerFor(s.meta.id)
      const dispatchOrdinal = writer.nextDispatchOrdinal()
      // Dispatch ledger (spec §8.1 drain-preserve): track the queued prompt's
      // ordinal/kind/payload so a rebuild quiesce can preserve + replay it.
      const ledger = (s.runtime.dispatch.dispatchLedger ??= new Map())
      ledger.set(userMsg.uuid!, { kind: 'user', dispatchOrdinal, payload: userMsg as SDKUserMessage, providerPayload: forSdk })
      void writer.enqueueDispatch({
        operationId: userMsg.uuid!,
        dispatchOrdinal,
        kind: 'user',
        payload: userMsg,
        providerPayload: forSdk,
        // The sending tab's optimistic placeholder is keyed by this id until
        // the REST ack re-keys it — publishQueued carries it so that tab can
        // recognize its own queued bubble and not paint a duplicate (§8.3).
        ...(clientOperationId !== undefined ? { clientOperationId } : {}),
      }).catch((err) => {
        log.warn(`[session ${s.meta.id}] queued-not-published commit failed: ${(err as Error).message ?? err}`)
      })
      return
    }
    // Dispatch ledger (spec §8.1 drain-preserve, review #8): record BEFORE enqueue
    // so a synchronous direct hand-off's onInputConsumed can drop the entry again
    // (the ledger holds only the unconsumed drainable set). An idle prompt is
    // usually consumed synchronously; a provider that parks it (native durable-
    // retry) leaves it in the host queue, where the drain preserves + replays it.
    const writer = this.writerFor(s.meta.id)
    const dispatchOrdinal = writer.nextDispatchOrdinal()
    const ledger = (s.runtime.dispatch.dispatchLedger ??= new Map())
    ledger.set(userMsg.uuid!, { kind: 'user', dispatchOrdinal, payload: userMsg as SDKUserMessage, providerPayload: forSdk })
    // Record the sent prompt BEFORE enqueue: a provider that consumes the
    // message synchronously (the native direct hand-off) pairs the uuid inside
    // enqueueUserMessage's consume callback, which runs before this method
    // returns. Claude is unaffected — its pairing happens later in
    // onPromptEcho when the SDK replays the prompt.
    this.recordPromptUuid(s, userMsg)
    s.services.handle.enqueueUserMessage(forSdk)
    // Direct-hand-off case: the consume hook already ran, synchronously,
    // inside enqueueUserMessage. Carry its stamp onto the copy that enters
    // the ring (and the broadcast) before pushToSession runs — see docblock.
    const consumedAt = (forSdk as { consumedAt?: number }).consumedAt
    if (typeof consumedAt === 'number') stampConsumedAt(userMsg, consumedAt)
    this.pushToSession(s, userMsg)
    // T7b Task 1: record the durable dispatch states (enqueue-not-attempted →
    // enqueue-attempted) for crash recovery (Task 6). Fire-and-forget so the
    // synchronous dispatch timing (autoResume-window carry, native hand-off)
    // is preserved; the full durable-before-publish async dispatch + queued-
    // not-published materialization is Task 2. The input-batch payload lets
    // recovery re-materialize the prompt (D7).
    void writer.recordDispatchAttempt({
      operationId: userMsg.uuid!,
      dispatchOrdinal,
      kind: 'user',
      payload: userMsg,
      providerPayload: forSdk,
    }).catch((err) => {
      log.warn(`[session ${s.meta.id}] dispatch-state commit failed: ${(err as Error).message ?? err}`)
    })
  }

  /** Promote ONE queued-not-published prompt into the live turn (the queued
   *  card's steer action). Runs on the writer's dispatch chain so it cannot
   *  interleave a materialization: a prompt still queued here is guaranteed
   *  unpublished (no seq, no ring), so the steer can publish it exactly like
   *  the old automatic path did. Returns false — leaving the prompt on the
   *  normal queue path — when the prompt is no longer queued (the turn
   *  terminal already materialized it), when its content cannot ride a
   *  supplement (attachments), when it is a slash invocation (turn-start
   *  interception would never run), or when steering admission is closed.
   *  Refusal is transparent by design: never an error, never a lost message. */
  async steerQueuedMessage(id: string, uuid: string): Promise<boolean> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (s.runtime.dispatch.withdrawnUuids.includes(uuid)) return false
      const writer = this.writerFor(id)
      return writer.runSerialized(() => {
        // Capture the position BEFORE the take so a refusal restores the prompt
        // where the user queued it (not at the head). The serialized turn
        // guarantees the array cannot shift between the capture and the take.
        const index = writer.queuedOps.findIndex((o) => (o.payload as { uuid?: unknown }).uuid === uuid)
        if (index < 0) return false
        const op = writer.takeQueued(uuid)
        if (!op) return false
        const userMsg = op.payload as AnyAgentUserMessage
        const enqueue = (s.services.handle as ProviderSessionHandle & {
          enqueueSupplement?: (entry: { uuid: string; text: string }) => boolean
        }).enqueueSupplement
        const text = userTextOf(userMsg)
        const admitted = typeof enqueue === 'function'
          && isSteerableUserText(userMsg)
          && userMsg.uuid === uuid
          && text.length > 0
          // Slash invocations belong to the provider's TURN-START path (the
          // compact control action, command/skill expansion, MCP prompts). A
          // supplement injects literal text at a tool-hook boundary, so the
          // interception would never run; leave it queued.
          && !isSlashInvocation(text)
          && (s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true)
          && enqueue.call(s.services.handle, { uuid, text })
        if (!admitted) {
          // Restore at its original position: the prompt never left the user's
          // ordered queue from its point of view, and the turn terminal will
          // materialize it normally.
          writer.restoreQueuedAt(op, index)
          return false
        }
        const steeredAt = stampSteeredAt(userMsg)
        s.runtime.dispatch.steeredInFlight.set(uuid, userMsg as SDKUserMessage)
        // Dispatch ledger (spec §8.1 drain-preserve): an undelivered supplement
        // is preserved by a rebuild quiesce and replayed as a normal queued
        // user turn. Keep the op's original ordinal so the replay order matches
        // the user's send order.
        const ledger = (s.runtime.dispatch.dispatchLedger ??= new Map())
        ledger.set(uuid, { kind: 'supplement', dispatchOrdinal: op.dispatchOrdinal, payload: userMsg as SDKUserMessage })
        // The queued route recorded this prompt as an upcoming turn; a steered
        // message starts no turn, so its prompt-ledger entry and deferred
        // snapshot anchor must not survive (the same skip list as the old
        // automatic steer path).
        s.runtime.dispatch.promptUuids = (s.runtime.dispatch.promptUuids ?? []).filter((e) => e.u !== uuid)
        if (s.runtime.dispatch.pendingSnapshotAnchors?.length) {
          s.runtime.dispatch.pendingSnapshotAnchors = s.runtime.dispatch.pendingSnapshotAnchors.filter((u) => u !== uuid)
          if (s.runtime.dispatch.pendingSnapshotAnchors.length === 0) s.runtime.dispatch.pendingSnapshotAnchors = undefined
        }
        void this.steeredStore.record(id, { u: uuid, text, steeredAt })
        // Publish the prompt now (seq + ring + broadcast). The broadcast carries
        // steeredAt, so every tab drops the dock card, renders the bubble with
        // the injecting chip, and the message-queued placeholder is consumed by
        // the exact-uuid echo. The turn-end fallback still owns requeueing it
        // if no round boundary arrives.
        this.pushToSession(s, userMsg)
        log.info(`[session ${id}] steered queued ${uuid.slice(0, 8)} mid-turn (${text.length} chars)`)
        return true
      })
    })
  }

  /** Record a just-sent top-level prompt's server-minted uuid (`u`) as an
   *  unconsumed entry in the in-memory `promptUuids` ledger. `c` (consumption)
   *  is stamped by onInputConsumed when the SDK reads the prompt; `v` (disk
   *  uuid) is filled by onPromptEcho on an EXACT-uuid echo and persisted then.
   *  On the pinned SDK echoes never stream, so `v` stays unset and the
   *  resume/fork bridge is an identity no-op (disk preserves `u`); historical
   *  re-minted mappings still rewrite exactly. Persisting only at echo time
   *  means the sidecar never holds a `u` whose `v` isn't also on disk —
   *  eliminating the sidecar-ahead desync that broke the earlier positional
   *  scheme on same-text prompts. */
  private recordPromptUuid(s: Session, userMsg: AnyAgentUserMessage): void {
    if (userMsg.parent_tool_use_id != null) return // not a top-level prompt (defensive)
    const u = typeof userMsg.uuid === 'string' ? userMsg.uuid : null
    if (!u) return
    const next = [...(s.runtime.dispatch.promptUuids ?? []), { u }]
    // Retention by consumption lifecycle (see retainPromptUuidEntries): every
    // unconsumed entry stays (withdrawal/heal probes and a possible late echo
    // need them); consumed-unpaired entries drop (no echo will pair them on
    // the pinned SDK); paired mappings are bounded to historyCap.
    s.runtime.dispatch.promptUuids = retainPromptUuidEntries(next, this.historyCap)
    // No sidecar save here — see onPromptEcho (the persisted mapping is only
    // useful once its SDK uuid `v` is known, which happens at echo time).
  }

  /** Pair the SDK echo uuid `v` with the sent prompt `u` it echoes, by EXACT
   *  uuid match, then persist the sidecar. Called from the pump's origin
   *  classifier only for frames whose uuid is in the send ledger, so the
   *  match is the identity itself — no FIFO ordering assumption (synthetic
   *  CLI frames used to cut the FIFO line and pair onto unrelated sends).
   *  On a resume replay, every loaded entry is already paired (v set), so
   *  this is a no-op. The echo does NOT arm turn state: consumption is the
   *  turn-start signal (onInputConsumed), cleared on `result` (pump). */
  private onPromptEcho(s: Session, echoUuid: string): void {
    const list = s.runtime.dispatch.promptUuids
    if (!list || list.length === 0) return
    const idx = list.findIndex((e) => e.u === echoUuid && e.v == null)
    if (idx === -1) return // already paired, or no such send (resume replay)
    list[idx] = { ...list[idx], v: echoUuid }
    void this.promptUuidStore.save(s.meta.id, list)
  }


  /** Common bookkeeping after pushing a user message into a session:
   *  record in history, cap the ring buffer, broadcast to subscribers,
   *  update timestamps, reset auto-resume counter, and persist. */
  private pushToSession(s: Session, userMsg: AnyAgentUserMessage): void {
    // The public ring still uses the SDK-shaped wire type. Resolved provider
    // paths never reach this copy (sendContent installed the public blocks).
    const ringMessage = userMsg as SDKUserMessage
    // Broadcast + record locally — the SDK's output stream doesn't echo
    // user messages back, so without this step the client would never
    // see its own sent text.
    stampReceivedAt(ringMessage)
    pushBounded(s.runtime.transcript.history, ringMessage, this.historyCap)
    // Seq-assign the prompt at ingestion, BEFORE the subscriber broadcast
    // (Task 3). The pump drops the SDK's echo of top-level user input, so
    // this ring append is the only copy — without recording here, user
    // prompts would never enter the seq space. T7b Task 1 keeps this synchronous
    // path for ALL sends (behavior-preserving) and adds fire-and-forget durable
    // dispatch states via the writer; the durable-before-publish appendDurable
    // publish path (D1) lands in Task 2.
    this.recordTranscriptFor(s.meta.id, ringMessage)
    for (const sub of s.runtime.channels.subscribers.values()) sub.push(ringMessage)
    this.afterUserMessagePublished(s)
  }

  /** Lifecycle bookkeeping shared by every user-prompt publish path (D1):
   *  working-state, auto-resume reset, recap/summary invalidation, persist. */
  private afterUserMessagePublished(s: Session): void {
    this.touchMeta(s)
    // Mark the session as mid-turn. We cap at 1 (not a true counter)
    // because the SDK may merge multiple queued user messages into fewer
    // assistant turns — a true count would inflate permanently. The pump
    // resets to 1 after each result if more items are still queued.
    if (s.runtime.turn.pendingTurns === 0) s.runtime.turn.workingSince = Date.now()
    if (s.runtime.turn.pendingTurns < 1) s.runtime.turn.pendingTurns = 1
    // User is actively interacting — reset the auto-resume counter so a
    // future idle timeout gets fresh attempts.
    this.autoResumeCounts.delete(s)
    // Invalidate the stored recap — a new message means it's stale.
    // The next idle window triggers a fresh generation.
    this.recapManager.invalidate(s.meta.id)
    // A new turn invalidates the previous turn's completion summary. If this
    // turn ends WITHOUT a result frame (interrupt heal, local `!` command,
    // clean query shutdown), the client's working→false edge would otherwise
    // re-announce the previous reply in its toast.
    s.runtime.turn.lastTurnSummary = undefined
    // Guard against concurrent unload(): if the session was removed from
    // the map between the initial running check and here, persisting would
    // overwrite the terminal state written by unload().
    if (this.sessions.has(s.meta.id) && s.runtime.turn.running) this.persist(s)
  }

  /** The session's durable dispatch writer (T7b, D5), lazily created. Deps look
   *  up the live session/holder dynamically so a resume's Session replacement
   *  is transparent. recordSeq also stamps seqByMessage so the WS frame path
   *  reads the seq exactly as recordTranscriptFor did. */
  private writerFor(id: string): TranscriptWriter {
    let w = this.transcriptWriters.get(id)
    if (!w) {
      const holder = () => this.getOrCreateTranscript(id)
      const session = () => this.sessions.get(id)
      w = new TranscriptWriter(
        {
          appendBatch: (rows, commit) => holder().sidecar.appendBatch(rows, commit),
          recordSeq: (uuid, msg) => {
            const t = holder()
            // Degraded fence (D5): a failed-reconcile holder accepts no durable
            // append (mirrors recordTranscriptFor's degraded skip).
            if (t.degraded) throw new Error('degraded: transcript holder fenced')
            const seq = t.store.record(uuid, msg)
            if (msg !== null && typeof msg === 'object') {
              this.seqByMessage.set(msg, { seq, generation: t.store.generation })
            }
            return seq
          },
          headSeq: () => holder().store.headSeq,
          publish: (msg) => {
            const s = session()
            if (!s) return
            for (const sub of s.runtime.channels.subscribers.values()) {
              try { sub.push(msg as SessionLiveFrame) } catch { /* subscriber dead — skip */ }
            }
          },
          dispatchUser: async (op) => {
            const s = session()
            if (!s) throw new Error('session gone during dispatch')
            const forSdk = (op.providerPayload ?? op.payload) as AgentUserMessage
            s.services.handle.enqueueUserMessage(forSdk)
            const consumedAt = (forSdk as { consumedAt?: number }).consumedAt
            if (typeof consumedAt === 'number') stampConsumedAt(op.payload as AnyAgentUserMessage, consumedAt)
          },
          dispatchSupplement: async () => { throw new Error('writer supplement dispatch not wired (T7b Task 1: user only)') },
          dispatchControl: async () => { throw new Error('writer control dispatch not wired (T7b Task 1: user only)') },
          isTurnActive: () => {
            const s = session()
            return s ? (s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true) : false
          },
          generation: () => holder().store.generation,
          // queued-not-published signal (spec §8.1): tell other attached tabs a
          // mid-turn prompt is pending WITHOUT a seq/ring entry. The sending tab
          // already holds its optimistic placeholder. Rides the msgstat channel.
          publishQueued: (op) => {
            const s = session()
            if (!s) return
            const frame = this.queuedStatusFrame(s.meta.id, op)
            if (frame) this.pushMessageStatus(s.meta.id, frame)
          },
          // Ring append + lifecycle bookkeeping for a materialized prompt, AFTER
          // appendDurable's seq allocation + fsync + broadcast (durable-before-
          // publish, D1). receivedAt was stamped at queue time (the server's
          // receive moment), so the published frame already carries it.
          afterMaterialize: (msg) => {
            const s = session()
            if (!s) return
            pushBounded(s.runtime.transcript.history, msg as SDKUserMessage, this.historyCap)
            this.afterUserMessagePublished(s)
          },
        },
        this.getOrCreateTranscript(id).store.generation,
      )
      this.transcriptWriters.set(id, w)
    }
    return w
  }

  /** Fence + drop the session's dispatch writer on teardown (I3): close() makes
   *  in-flight commits no-op so they cannot resurrect a fresh holder/sidecar
   *  after unload/discard/retry. */
  private dropTranscriptWriter(id: string): void {
    this.transcriptWriters.get(id)?.close()
    this.transcriptWriters.delete(id)
  }

  /** Interrupt the current assistant turn.
   *
   *  With `opts.cancelQueued` the interrupt becomes "stop means stop
   *  everything" (the SDK's own phrasing for a remote UI's Stop button):
   *  besides aborting the in-flight turn, every queued user message is
   *  withdrawn instead of starting the next turn. Two queues hold them, so
   *  two legs are needed:
   *    1. The host-side input Pushable — messages never written to the CLI,
   *       invisible to the CLI's own cancel. Drained FIRST (before the
   *       interrupt resolves) because the SDK's input drain loop starts the
   *       next queued turn immediately after the abort; draining first means
   *       those messages can't slip into a post-interrupt turn.
   *    2. The CLI's internal queue — messages already dequeued for the
   *       imminent turn. The interrupt carries `cancel_queued` (SDK
   *       interrupt_cancel_queued_v1; older CLIs ignore the field) and its
   *       receipt lists the uuids it cancelled.
   *  The union is removed from the replay ring and broadcast as
   *  `messages-withdrawn` so live tabs evict the bubbles they already
   *  painted. Returns the number of user-visible messages withdrawn (0 for a
   *  plain interrupt).
   *
   *  `opts.skipTeamIdleFlush` (internal) suppresses the TeamService idle hook
   *  when the caller is about to unload the session (rebuild quiesce): the
   *  flush would start a queued team delivery into a handle about to be
   *  destroyed. */
  async interrupt(id: string, opts?: { cancelQueued?: boolean; skipTeamIdleFlush?: boolean }): Promise<number> {
    const s = this.requireLive(id)
    this.cancelPendingSend(id, 'interrupt')
    // A pending manual /compact request is user intent the Stop cancels: drop
    // it so the interrupted control turn's settle does not compact anyway.
    s.runtime.compaction.manualCompactRequest = undefined
    const startedAt = Date.now()
    log.info(
      `[session ${id}] interrupt requested — pendingTurns=${s.runtime.turn.pendingTurns}, ` +
      `pending perms=${this.permBroker.pendingCount(s)}, ` +
      `workingFor=${s.runtime.turn.workingSince ? Date.now() - s.runtime.turn.workingSince : 0}ms` +
      `${opts?.cancelQueued ? ', cancelQueued=1' : ''}`,
    )
    // User turns are exactly the still-UNCONSUMED promptUuids entries
    // (recorded in recordPromptUuid at dispatch, `c` stamped by
    // onInputConsumed when the SDK reads the prompt). Restricting withdrawal
    // to that set keeps (a) control messages that ride the same input queue
    // — the compact hand-off seed goes through sendControlMessage and never
    // gets a promptUuids entry — and (b) CLI-internal uuids, and (c) prompts
    // the SDK already took (they are dispatched into a turn and durably on
    // disk; the receipt only ever lists queued/pending-dispatch messages,
    // but a conservative filter keeps the live ring and the transcript
    // consistent even if that ever changes) out of the removal set.
    const queuedUserUuids = new Set((s.runtime.dispatch.promptUuids ?? []).filter((e) => e.c == null).map((e) => e.u))
    // Steer pending 先于一切（spec §6.4 竞态对策）：drain 清空后，interrupt
    // 期间并发的 hook 边界只见空队列——这是 multica writing-flag 串行化的
    // 进程内等价物。plain interrupt 与「queued 消息在 Stop 后存活」语义对齐
    // → 余量转排队；cancelQueued 的余量并入下方撤回集合。
    const steerLeftovers =
      (s.services.handle as ProviderSessionHandle & { drainSupplements?: () => Array<{ uuid: string }> }).drainSupplements?.() ?? []
    if (!opts?.cancelQueued && steerLeftovers.length > 0) {
      this.requeueSteeredLeftovers(s, steerLeftovers)
    }
    // Withdraw leg 1 (host queue) before the interrupt lands — see above for
    // the ordering rationale.
    const { msgs: withdrawnMsgs, uuids: drainedUuids } = opts?.cancelQueued
      ? this.withdrawHostQueue(s, queuedUserUuids)
      : { msgs: [] as AgentUserMessage[], uuids: [] as string[] }
    // Withdraw leg 1b (queued-not-published, T7b): mid-turn root prompts that
    // never reached the SDK input queue live in the writer's queue, not the
    // host Pushable — withdrawHostQueue cannot see them. Drain them NOW so the
    // aborted turn's terminal cannot materialize them; the durable `withdrawn`
    // state commits on success below (restored on failure). They carry no public
    // seq yet, so withdrawal is a durable input state + the messages-withdrawn
    // bubble eviction, not a seq tombstone.
    const withdrawnQueuedOps = opts?.cancelQueued ? this.writerFor(id).drainQueued() : []
    try {
      const fn = this.requireHandleMethod<
        (opts?: { cancelQueued?: boolean }) => Promise<ProviderInterruptReceipt | void>
      >(s, 'interrupt', 'interrupt', 'supportsInterrupt')
      const receipt = await fn(opts)
      // Withdraw leg 2 (CLI queue) — the receipt is the CLI's OWN statement
      // of what it cancelled. A listed uuid that is a host ledger user turn
      // withdraws even if consumed: the SDK can read a prompt into its
      // internal queue (direct hand-off stamps c) and the CLI cancel it
      // before dispatch — the send-then-quick-Stop shape. Filtering the
      // receipt by c would ghost that bubble forever. Control seeds and
      // CLI-internal uuids have no ledger entry and stay excluded.
      const ledgerEntry = (u: string) => (s.runtime.dispatch.promptUuids ?? []).find((e) => e.u === u)
      const uuids = new Set<string>()
      for (const u of drainedUuids) {
        const e = ledgerEntry(u)
        if (e && e.c == null) uuids.add(u) // host queue items are unconsumed
      }
      let cancelledConsumed = false
      for (const u of receipt?.cancelledQueued ?? []) {
        const e = ledgerEntry(u)
        if (!e) continue
        uuids.add(u)
        if (e.c != null) cancelledConsumed = true
      }
      // A consumed prompt the CLI cancelled never started a turn: no result
      // is owed, so disarm the turn its consumption armed. The heal probe
      // below then reads the dead state and clears working. A running turn's
      // prompt is never in the receipt (it lists queued/pending-dispatch
      // only), so an actually-in-flight turn keeps its owed-result authority.
      if (cancelledConsumed) s.runtime.turn.turnActive = false
      // Steer 撤回（cancelQueued 路径）：steered 消息从不在 promptUuids 里
      // （dispatch 即跳过记录，requeue 时才补录——而被撤回的不会再 requeue），
      // 所以绕过 stillUnpaired 过滤直接并入。ring 移除 / withdrawnUuids /
      // messages-withdrawn 广播全部复用下方现有 uuids 集合路径。
      for (const { uuid: steerUuid } of steerLeftovers) {
        if (opts?.cancelQueued) {
          uuids.add(steerUuid)
          s.runtime.dispatch.steeredInFlight.delete(steerUuid)
          void this.steeredStore.markWithdrawn(s.meta.id, steerUuid, Date.now())
        }
      }
      // Queued-not-published withdrawals join the same union: their uuids are
      // unconsumed ledger entries, so the ledger-drop / withdrawnUuids / heal
      // paths below all apply. They have no ring entry or seq, so removeFromHistory
      // and evictTranscriptAndBroadcast no-op for them — the messages-withdrawn
      // frame is what evicts the queued bubble on every tab.
      for (const op of withdrawnQueuedOps) {
        const u = (op.payload as { uuid?: unknown }).uuid
        if (typeof u === 'string') uuids.add(u)
      }
      let removed = 0
      if (uuids.size > 0) {
        removed = removeFromHistory(s.runtime.transcript.history, uuids)
        // Count queued-not-published withdrawals too — they never entered the
        // ring, so removeFromHistory does not see them, but they ARE withdrawn.
        removed += withdrawnQueuedOps.length
        // Await the durable withdrawn state BEFORE the eviction-triggered
        // reconcile below, so classifyPendingInputs sees `withdrawn` (not the
        // stale queued-not-published) and does not re-register a pending-input
        // deletion reference for the just-withdrawn prompt.
        let withdrawnCommitted = true
        try {
          await this.writerFor(id).commitWithdrawnStates(withdrawnQueuedOps)
        } catch (err) {
          withdrawnCommitted = false
          log.warn(`[session ${id}] withdrawn-state commit failed: ${(err as Error).message ?? err}`)
        }
        // Release the attachment send leases of withdrawn queued-not-published
        // prompts (spec §10) ONLY once the durable withdrawn commit landed: the
        // host-queue leg releases its own via withdrawHostQueue, but these never
        // entered the host queue. On commit failure the durable state is still
        // queued-not-published, so a later resume re-dispatches the prompt —
        // recovery must keep owning the files (releasing here would let the
        // upload be deleted before that re-dispatch). The visible withdrawal
        // broadcast below still fires either way.
        if (withdrawnCommitted) {
          for (const op of withdrawnQueuedOps) {
            const u = (op.payload as { uuid?: unknown }).uuid
            if (typeof u === 'string') this.releaseAttachmentLeasesForUuid(id, u)
          }
          // Drop the withdrawn ops from the cached recovery view and refresh the
          // pending-input deletion references so a withdrawn prompt's files become
          // deletable immediately (no stale pendingInputs holder).
          const holder = this.transcriptStores.get(id)
          if (holder?.pendingRecovery) {
            const gone = new Set(withdrawnQueuedOps.map((op) => op.operationId))
            const v = holder.pendingRecovery
            holder.pendingRecovery = {
              queued: v.queued.filter((op) => !gone.has(op.operationId)),
              notAttempted: v.notAttempted.filter((op) => !gone.has(op.operationId)),
              dispatchUnknown: v.dispatchUnknown.filter((op) => !gone.has(op.operationId)),
              drainedToPending: v.drainedToPending.filter((op) => !gone.has(op.operationId)),
              withdrawn: [...v.withdrawn, ...gone],
            }
            this.registerPendingInputReferences(id, holder.pendingRecovery)
          }
        }
        // Drop the matching ledger entries — a withdrawn prompt (unconsumed
        // or consumed-but-cancelled) is dead work; keeping it would make the
        // heal probe read "work still queued" or retain a dead entry. The
        // sidecar persists paired mappings at echo time, so no save here.
        s.runtime.dispatch.promptUuids = (s.runtime.dispatch.promptUuids ?? []).filter((e) => !uuids.has(e.u))
        // Dispatch-ledger retention (review #8): a withdrawn entry is dead work —
        // drop it so the ledger stays bounded to the unconsumed drainable set.
        for (const u of uuids) s.runtime.dispatch.dispatchLedger?.delete(u)
        // A withdrawn prompt's deferred snapshot anchor is dead too — drop it
        // so it cannot linger until /clear (mirrors the steer-path cleanup).
        if (s.runtime.dispatch.pendingSnapshotAnchors?.length) {
          s.runtime.dispatch.pendingSnapshotAnchors = s.runtime.dispatch.pendingSnapshotAnchors.filter((u) => !uuids.has(u))
          if (s.runtime.dispatch.pendingSnapshotAnchors.length === 0) s.runtime.dispatch.pendingSnapshotAnchors = undefined
        }
        // Remember the withdrawal (capped) so a tab that reconnects after the
        // stop still evicts its bubbles — no later frame or page ever re-sends
        // the withdrawn messages, so the synthetic replay of withdrawnUuids is
        // the only signal a reconnecting tab gets.
        s.runtime.dispatch.withdrawnUuids.push(...uuids)
        if (s.runtime.dispatch.withdrawnUuids.length > WITHDRAWN_UUIDS_CAP) {
          s.runtime.dispatch.withdrawnUuids.splice(0, s.runtime.dispatch.withdrawnUuids.length - WITHDRAWN_UUIDS_CAP)
        }
        this.pushMessageStatus(id, { kind: 'messages-withdrawn', sessionId: id, uuids: [...uuids] })
        // Tombstone the seq store for the withdrawn prompts (same funnel as
        // the retraction paths): queued-only prompts never reach the SDK
        // JSONL, so the sidecar row recorded at send time is their ONLY
        // durable copy — without this a restart's reconcile resurrects them.
        // Fire-and-forget like every other eviction call site; the
        // `messages-evicted` frame rides the resolved seqs (broadcast from
        // within so the seqs are known), keeping connected tabs' windows in
        // lockstep via WINDOW_EVICT. Client-side both frames are idempotent
        // in either arrival order (evictMessages no-ops on already-evicted
        // uuids; evictSeqs returns the input untouched when nothing deletes).
        this.evictTranscriptAndBroadcast(id, [...uuids])
      }
      // If the interrupt left the session in a DEAD working state — nothing
      // queued (no unconsumed promptUuids entries, empty input queue) and no
      // turn in flight (`turnActive` is set by onInputConsumed when the SDK
      // takes a sent message, and by the pump's unaccounted-turn stamp for
      // CLI-driven turns whose prompt never streams; cleared on `result`) —
      // then NO `result` frame will ever arrive: the pending turns were
      // cancelled before the CLI took them. pendingTurns was set at dispatch
      // (pushToSession) and its only normal clear path is the pump's result
      // handler, so without this reset the session sticks at working=true
      // forever (WorkingBubble pinned, phase-gated routes 409ing, health
      // check only after workingStuckMs). Deliberately NOT gated on
      // `removed > 0`: the state probe is the source of truth — it also
      // heals an already-stuck session on a repeat Stop, and covers a
      // withdrawal whose ring entry was evicted (removeFromHistory counts
      // ring hits, not withdrawals). While `turnActive` we leave the state
      // alone: an aborted (or newly-started) turn's result stays the
      // authority and the pump's moreQueued check re-evaluates then.
      if (
        s.runtime.turn.pendingTurns > 0 &&
        s.services.handle.queueDepth === 0 &&
        !s.runtime.turn.turnActive &&
        !(s.runtime.dispatch.promptUuids ?? []).some((e) => e.c == null)
      ) {
        log.info(
          `[session ${id}] interrupt left no pending or in-flight turn — ` +
          `clearing working state (pendingTurns was ${s.runtime.turn.pendingTurns})`,
        )
        s.runtime.turn.pendingTurns = 0
        s.runtime.turn.workingSince = undefined
        // The interrupt ended a dead working state without a settled turn;
        // let TeamService flush anything queued for this now-idle session,
        // unless the caller is quiescing for a rebuild (about to unload) or
        // stopped the member on purpose (no settle boundary will arrive, so
        // consume the stop suppression here instead of leaving it to swallow
        // a later genuine settle).
        if (opts?.skipTeamIdleFlush !== true) this.notifyTeamSessionIdle(id)
        else this.consumeTeamStopSuppression(id)
        // No explicit broadcastGlobal here: the persist(s) on the success
        // path below emits the session-update with this fresh idle state —
        // broadcasting here too would send every global subscriber two
        // identical {kind:'update'} frames per heal.
      }
      const receiptNote = receipt?.cancelledQueued == null
        ? 'absent (older CLI, or nothing was CLI-queued)'
        : String(receipt.cancelledQueued.length)
      log.info(
        `[session ${id}] interrupt() resolved in ${Date.now() - startedAt}ms, ` +
        `withdrawn=${removed} (receipt=${receiptNote})`,
      )
      this.touchMeta(s)
      this.persist(s)
      return removed
    } catch (err) {
      // The interrupt failed — restore what we withdrew so the queued turns
      // aren't silently lost. (Control messages were already put back by
      // withdrawHostQueue, so only the withdrawn user turns need restoring;
      // they may land after a restored control seed, which is harmless —
      // seeds carry shouldQuery:false and never start a turn.)
      if (withdrawnMsgs.length > 0) {
        log.warn(`[session ${id}] interrupt failed; re-enqueueing ${withdrawnMsgs.length} withdrawn message(s)`)
        for (const m of withdrawnMsgs) s.services.handle.enqueueUserMessage(m)
      }
      // Restore queued-not-published ops too — they materialize at the next turn
      // terminal instead of being lost (no durable withdrawn state was committed
      // on this failure path).
      if (withdrawnQueuedOps.length > 0) this.writerFor(id).restoreQueued(withdrawnQueuedOps)
      log.error(`[session ${id}] interrupt() threw after ${Date.now() - startedAt}ms:`, err)
      throw err
    } finally {
      // Record ALL outcomes — a rejected interrupt (wedged subprocess, the
      // stuck-session GC's escalation case) is exactly the sample the
      // histogram must not lose.
      metrics.observe('interrupt_ms', Date.now() - startedAt)
    }
  }

  /** Drain the host-side input queue and return the server-minted uuids of
   *  the drained user turns (leg 1 of cancelQueued — see interrupt()).
   *  Drained entries that are not queued user turns (provider control
   *  messages riding the same queue, e.g. the compact hand-off seed) are put
   *  back so a withdrawal can never silently destroy them; the caller's
   *  unpaired-promptUuids filter already excludes them from the removal set.
   *  Providers without a drainable queue contribute nothing (drainQueuedInput
   *  is optional on the handle contract) — the CLI leg still runs. The queue
   *  is deliberately NOT cleared as a fallback: clearing without uuids would
   *  strand the already-painted 'queued' bubbles with no withdrawal frame and
   *  nothing to restore on a failed interrupt. */
  private withdrawHostQueue(s: Session, userTurnUuids: ReadonlySet<string>): { msgs: AgentUserMessage[]; uuids: string[] } {
    const drained = s.services.handle.drainQueuedInput?.() ?? []
    const msgs: AgentUserMessage[] = []
    const uuids: string[] = []
    let kept = 0
    for (const m of drained) {
      const u = m.uuid
      if (typeof u === 'string' && userTurnUuids.has(u)) {
        msgs.push(m)
        uuids.push(u)
      } else {
        s.services.handle.enqueueUserMessage(m)
        kept++
      }
    }
    this.releaseAttachmentLeasesForMessages(s.meta.id, msgs)
    if (kept > 0) {
      log.debug(`[session ${s.meta.id}] cancelQueued kept ${kept} non-user-turn message(s) in the input queue`)
    }
    return { msgs, uuids }
  }

  /** Cancel ONE queued user turn by uuid without touching the in-flight turn
   *  (the composer dock card's ×). Mirrors the two queue legs of
   *  interrupt({ cancelQueued }):
   *    1. the dispatch writer's queued-not-published prompts (the dock cards),
   *    2. the provider's host input queue (materialized prompts the model has
   *       not consumed yet — the dimmed transcript bubble).
   *  The bookkeeping is the interrupt withdrawal path over a one-element set:
   *  durable `withdrawn` state, attachment leases, ring removal + seq
   *  tombstone, ledger prune, the capped reconnect seed, and the
   *  messages-withdrawn frame. Idempotent: a uuid already in the withdrawal
   *  window returns 0 (double-click / retry). 409 when the prompt is gone or
   *  already consumed. */
  async withdrawQueuedMessage(id: string, uuid: string): Promise<number> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (s.runtime.dispatch.withdrawnUuids.includes(uuid)) return 0
      const writer = this.writerFor(id)
      // Both lookups MUST stay in one synchronous block: takeQueued racing
      // materializeQueued's post-append check breaks its loop (no ring push,
      // no provider dispatch), and anything it already handed to the host
      // queue is found by the second lookup.
      const op = writer.takeQueued(uuid)
      const hostMsg = op ? null : (s.services.handle.withdrawQueuedInput?.(uuid) ?? null)
      if (!op && !hostMsg) {
        throw new HttpError(409, `message ${uuid} is not queued (already consumed or started)`)
      }
      // Durable withdrawn state BEFORE the broadcast: a publishQueued frame
      // still on dispatchQueue would otherwise re-create the dock card after
      // the withdrawal frame evicts it. A failed commit keeps the leases
      // (recovery may re-dispatch), matching interrupt().
      let withdrawnCommitted = true
      if (op) {
        try {
          await writer.commitWithdrawnStates([op])
        } catch (err) {
          withdrawnCommitted = false
          log.warn(`[session ${id}] single withdrawal commit failed: ${(err as Error).message ?? err}`)
        }
      }
      if (withdrawnCommitted) this.releaseAttachmentLeasesForUuid(id, uuid)
      if (op) {
        // Drop the withdrawn op from the cached recovery view and refresh the
        // pending-input deletion references, so its files become deletable
        // immediately (same bookkeeping as the interrupt withdrawal).
        const holder = this.transcriptStores.get(id)
        if (holder?.pendingRecovery) {
          const gone = new Set([op.operationId])
          const v = holder.pendingRecovery
          holder.pendingRecovery = {
            queued: v.queued.filter((o) => !gone.has(o.operationId)),
            notAttempted: v.notAttempted.filter((o) => !gone.has(o.operationId)),
            dispatchUnknown: v.dispatchUnknown.filter((o) => !gone.has(o.operationId)),
            drainedToPending: v.drainedToPending.filter((o) => !gone.has(o.operationId)),
            withdrawn: [...v.withdrawn, ...gone],
          }
          this.registerPendingInputReferences(id, holder.pendingRecovery)
        }
      }
      const uuids = new Set([uuid])
      // removeFromHistory no-ops for a queued-not-published prompt; a prompt
      // materialized mid-race (seq allocated) is removed and tombstoned below.
      removeFromHistory(s.runtime.transcript.history, uuids)
      // A withdrawn prompt is dead work: drop the ledger entries so the heal
      // probe reads idle, and the deferred snapshot anchor so it cannot linger.
      s.runtime.dispatch.promptUuids = (s.runtime.dispatch.promptUuids ?? []).filter((e) => !uuids.has(e.u))
      s.runtime.dispatch.dispatchLedger?.delete(uuid)
      if (s.runtime.dispatch.pendingSnapshotAnchors?.length) {
        s.runtime.dispatch.pendingSnapshotAnchors = s.runtime.dispatch.pendingSnapshotAnchors.filter((u) => !uuids.has(u))
        if (s.runtime.dispatch.pendingSnapshotAnchors.length === 0) s.runtime.dispatch.pendingSnapshotAnchors = undefined
      }
      s.runtime.dispatch.withdrawnUuids.push(uuid)
      if (s.runtime.dispatch.withdrawnUuids.length > WITHDRAWN_UUIDS_CAP) {
        s.runtime.dispatch.withdrawnUuids.splice(0, s.runtime.dispatch.withdrawnUuids.length - WITHDRAWN_UUIDS_CAP)
      }
      this.pushMessageStatus(id, { kind: 'messages-withdrawn', sessionId: id, uuids: [uuid] })
      this.evictTranscriptAndBroadcast(id, [uuid])
      this.touchMeta(s)
      this.persist(s)
      log.info(`[session ${id}] withdrew queued message ${uuid} (${op ? 'queued-not-published' : 'host-queue'})`)
      return 1
    })
  }

  /** Push a message-status frame (`message-consumed` / `messages-withdrawn`
   *  / `messages-evicted`) to every subscriber of the session. No-op when
   *  the session is unknown or has no subscribers. The durable state lives
   *  outside these frames — the message's `consumedAt` (replayed on
   *  reconnect) for consumed flips, the ring removal + `withdrawnUuids`
   *  subscribe replay for withdrawals, the sidecar tombstone rows for
   *  evictions — so a dropped live frame self-heals. */
  private pushMessageStatus(id: string, frame: WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges): void {
    const s = this.sessions.get(id)
    if (!s || s.runtime.channels.messageStatusSubscribers.size === 0) return
    // Stamp the generation AT EMISSION (spec §8.3): a frame queued before a
    // rebuild must keep the generation it was emitted under, so the client
    // drops it whole instead of applying old-gen intent to the new space.
    // turn-changes is not transcript-scoped; evicted already carries its own.
    if (frame.kind !== 'turn-changes' && frame.kind !== 'messages-evicted' && frame.generation === undefined) {
      frame = { ...frame, generation: this.transcriptHead(id)?.generation ?? 0 }
    }
    for (const sub of s.runtime.channels.messageStatusSubscribers) {
      try { sub.push(frame) } catch { /* subscriber dead — skip */ }
    }
  }

  /** Shape one queued-not-published op into a `message-queued` frame body (no
   *  generation — the live path stamps it at emission via pushMessageStatus; the
   *  subscribe seed stamps it explicitly). Shared by publishQueued and the seed
   *  so the two cannot drift. Null when the op has no string uuid. */
  private queuedStatusFrame(id: string, op: DispatchOp): WsMessageQueued | null {
    const uuid = (op.payload as { uuid?: string }).uuid
    if (typeof uuid !== 'string') return null
    return {
      kind: 'message-queued',
      sessionId: id,
      uuid,
      message: op.payload,
      ...(op.clientOperationId !== undefined ? { clientOperationId: op.clientOperationId } : {}),
    }
  }

  /** Pending queued-not-published prompts as `message-queued` frames, for
   *  seeding a fresh msgstat subscriber (a tab reconnecting/reloading during the
   *  queue window — the live publishQueued frame is fired once, never re-served).
   *  Reads the writer's queued set directly; must NOT use writerFor (that would
   *  create a writer for a dormant session). Generation stamped like
   *  pushMessageStatus so the client can generation-guard the seed. */
  private queuedStatusFrames(id: string): WsMessageQueued[] {
    const ops = this.transcriptWriters.get(id)?.queuedOps ?? []
    if (ops.length === 0) return []
    const generation = this.transcriptHead(id)?.generation ?? 0
    const frames: WsMessageQueued[] = []
    for (const op of ops) {
      const frame = this.queuedStatusFrame(id, op)
      if (frame) frames.push({ ...frame, generation })
    }
    return frames
  }

  /** Background in-flight foreground tasks (Bash commands + subagents) —
   *  the CLI's Ctrl+B semantics. Resolves false when the SDK reports there
   *  was nothing to background. */
  async backgroundTasks(id: string, toolUseId?: string): Promise<boolean> {
    const s = this.requireLive(id)
    log.info(`[session ${id}] background tasks requested — toolUseId=${toolUseId ?? '(all)'}`)
    const result = await this.requireHandleMethod<(toolUseId?: string) => Promise<boolean>>(
      s,
      'backgroundTasks',
      'background tasks',
      'supportsTaskControl',
    )(toolUseId)
    this.touchMeta(s)
    this.persist(s)
    return result
  }

  /** Live stdout/stderr tail of one background shell / monitor run. A refused
   *  subscribe carries its cause (dormant session, provider without a byte
   *  lane, or a run record the provider no longer holds — a restart); unknown
   *  session ids throw 404. */
  subscribeTaskOutput(id: string, taskId: string): TaskOutputStreamResult {
    if (!this.sessions.has(id)) {
      this.requireKnownSession(id)
      return { kind: 'unavailable', reason: 'session-dormant' }
    }
    const handle = this.sessions.get(id)!.services.handle
    if (typeof handle.subscribeTaskOutput !== 'function') {
      return { kind: 'unavailable', reason: 'unsupported' }
    }
    const sub = handle.subscribeTaskOutput(taskId)
    if (!sub) return { kind: 'unavailable', reason: 'task-not-live' }
    return { kind: 'subscribed', iterable: sub.iterable, unsubscribe: sub.unsubscribe }
  }

  /** Stop a running background task by id. The SDK emits a
   *  task_notification (status 'stopped') that folds the task state. */
  async stopTask(id: string, taskId: string): Promise<void> {
    const s = this.requireLive(id)
    log.info(`[session ${id}] stop task requested — taskId=${taskId}`)
    await this.requireHandleMethod<(taskId: string) => Promise<void>>(
      s,
      'stopTask',
      'task stop',
      'supportsTaskControl',
    )(taskId)
    this.touchMeta(s)
    this.persist(s)
  }

  /** `!` bash mode — run a shell command directly in the session's cwd.
   *
   *  Two sharing modes (Option D):
   *  - `share: false` (`!cmd`) — LOCAL ONLY. The result is broadcast to the
   *    client (so the user sees it in the transcript) but is NOT pushed into
   *    the SDK input queue. Zero model round-trips, zero spurious turns.
   *    The model never sees this command's output. This is the default and
   *    matches `!` mode's design intent: run a command without consuming the
   *    model.
   *  - `share: true` (`!!cmd`) — SHARE WITH MODEL. The result is injected
   *    via dispatchUserMessage so the model sees it on the next turn. This
   *    triggers a real model turn (the model will respond to the command
   *    output), which is the user's explicit intent with `!!`.
   *
   *  Why not inject-then-interrupt (Option C): on slow API backends the
   *  interrupt resolves before the in-flight API request is actually
   *  cancelled, so the spurious turn leaks ~TTFW later. Local-only avoids
   *  the race entirely.
   *
   *  The command runs UNSANDBOXED in the user's shell (pipes/redirects/globs
   *  work). The route-level `confirm` gate is the guardrail, not this method. */
  async execInSession(
    id: string,
    command: string,
    opts: { onProgress?: (line: string) => void; share?: boolean } = {},
  ): Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    interrupted: boolean
    truncated: boolean
    message: SDKUserMessage
  }> {
    const s = this.requireRunnable(id)
    this.assertTranscriptMutable(id)
    // Rebuild-admission fence (Task 5 carried ruling): a `!`/`!!` exec injects a
    // synthetic user frame into the transcript (and `!!` dispatches a turn), so
    // a new exec must not start while a rebuild-pending operation awaits its
    // committed generation. An exec already in flight when admission closed is
    // accepted work — quiesceEligible blocks on it until it settles.
    this.assertRebuildAdmission(id)
    const cwd = s.meta.cwd
    if (!cwd) throw new HttpError(400, 'session has no cwd — cannot run a shell command')
    const share = opts.share ?? false
    log.info(`[session ${id}] exec${share ? ' (shared)' : ' (local)'}: ${command.slice(0, 120)}`)
    // Park an AbortController on the session so the /exec/abort route can
    // SIGKILL the child mid-run (the "stop" button on the bash card). Cleared
    // in the finally below. `!` is serial so at most one exec is in flight.
    const controller = new AbortController()
    s.runtime.misc.execAbort = controller
    let result
    try {
      result = await execCommand(cwd, command, {
        onProgress: opts.onProgress,
        signal: controller.signal,
      })
    } finally {
      if (s.runtime.misc.execAbort === controller) s.runtime.misc.execAbort = undefined
    }
    // Build the synthetic user message with <bash-*> tags (mirrors Claude
    // Code's format). <bash-exit> lets the renderer show a status badge
    // without a separate WS channel.
    const exitTag = `<bash-exit code="${result.exitCode ?? -1}"${result.interrupted ? ' interrupted="true"' : ''}${result.truncated ? ' truncated="true"' : ''} />`
    const text =
      `<bash-input>${escapeXml(command)}</bash-input>\n` +
      `${exitTag}\n` +
      `<bash-stdout>${escapeXml(result.stdout)}</bash-stdout>` +
      (result.stderr ? `\n<bash-stderr>${escapeXml(result.stderr)}</bash-stderr>` : '')
    const userMsg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: s.meta.id,
    }
    if (share) {
      // `!!` — inject into the SDK transcript so the model sees the output.
      // This triggers a model turn (intentional — the user asked to share).
      this.dispatchUserMessage(s, userMsg)
    } else {
      // `!` — local only: record in our history ring + broadcast to live
      // subscribers, but NEVER push into the SDK input queue. The model
      // never sees this command; zero spurious turns.
      // Capture BEFORE pushToSession: requireRunnable permits exec mid-turn,
      // and an unconditional reset would wipe a genuinely in-flight SDK
      // turn's working state (WorkingBubble vanishes, phase-gated routes
      // open, health check stops watching the session).
      const wasMidTurn = s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true
      this.pushToSession(s, userMsg)
      // pushToSession marks the session mid-turn (pendingTurns=1, workingSince)
      // expecting an SDK `result` to clear it — but the local path triggers no
      // SDK turn, so no result ever arrives. Reset immediately: a local `!`
      // command is done the moment its output is broadcast, and leaving
      // working=true would stick the UI (WorkingBubble, header dot) forever
      // and trip the stuck-session health check after the idle timeout. When
      // a real turn was already in flight, leave its state alone — its
      // result stays the authority (and the session SHOULD read working).
      if (!wasMidTurn) {
        s.runtime.turn.pendingTurns = 0
        s.runtime.turn.workingSince = undefined
        s.runtime.turn.turnActive = false
        this.broadcastGlobal({ kind: 'update', session: this.info(s) })
      }
    }
    return { ...result, message: userMsg }
  }

  /** Force-stop the current in-flight `!`/`!!` command (SIGKILL the child),
   *  like Ctrl+C in a terminal. No-op when no command is running on the
   *  session — mirroring interrupt()'s tolerance for "nothing to stop".
   *  Aborting fires execCommand's onAbort → finish({interrupted:true}); the
   *  still-running execInSession then completes normally and injects the
   *  interrupted result as a <bash-exit interrupted="true"> message, so the
   *  client needs no special handling. */
  abortExec(id: string): void {
    const s = this.sessions.get(id)
    s?.runtime.misc.execAbort?.abort()
  }

  // --- embedded terminal (one PTY slot per session) -------------------------
  //
  // Every public op works on live AND dormant sessions: the slot resolves
  // from the live map or the persisted meta (never requireLive/requireRunnable
  // — a dormant session's terminal must not spawn a Query). The slot owns the
  // shell, the headless screen and its persistence; the manager owns the
  // channel fan-out. Output never enters the history ring or message channel.

  /** The session's terminal slot, materialized lazily on first use. Single
   *  capability gate for every public terminal op (HttpError 400 when the
   *  node-pty probe failed); unknown session → 404; a session without a cwd
   *  cannot host a shell (same contract as execInSession). The constructor
   *  restores any persisted screen but never spawns — create() does. */
  private terminalSlot(id: string): TerminalSession {
    if (!terminalCapability().supported) throw new HttpError(400, 'terminal not supported')
    const existing = this.terminals.get(id)
    if (existing) return existing
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    const cwd = meta.cwd
    if (!cwd) throw new HttpError(400, 'session has no cwd — cannot open a terminal')
    const slot = new TerminalSession({
      sessionId: id,
      cwd,
      store: this.terminalStore,
      events: {
        onOutput: (terminalId, seq, data) => {
          metrics.count('terminal_output_bytes', undefined, Buffer.byteLength(data, 'utf8'))
          this.pushTerminalFrame(id, { kind: 'terminal-output', sessionId: id, terminalId, seq, data })
        },
        onState: (terminalId, state) => {
          this.pushTerminalFrame(id, { kind: 'terminal-state', sessionId: id, terminalId, state })
          // Lifecycle fact for every tab (the composer indicator reads
          // SessionInfo.terminalRunning without a terminal subscription).
          this.broadcastTerminalLifecycle(id)
        },
      },
    })
    this.terminals.set(id, slot)
    return slot
  }

  /** Broadcast a session-update carrying the current terminalRunning fact.
   *  Terminal transitions (spawn / exit / close / dispose) are lifecycle
   *  events — one broadcast each, never per output chunk. Works for dormant
   *  sessions too (terminal ops never require a live Query): the projection
   *  comes from the live map or the persisted meta, same as list(). */
  private broadcastTerminalLifecycle(id: string): void {
    const live = this.sessions.get(id)
    if (live) {
      this.broadcastGlobal({ kind: 'update', session: this.info(live) })
      return
    }
    const meta = this.store?.get(id)
    if (meta) this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(meta) })
  }

  /** Fan one frame out to the session's terminal-channel subscribers. */
  private pushTerminalFrame(id: string, frame: TerminalChannelFrame): void {
    const subs = this.terminalSubscribers.get(id)
    if (!subs) return
    for (const sub of subs) {
      try { sub.push(frame) } catch { /* subscriber dead — skip */ }
    }
  }

  /** End every terminal-channel subscriber for a session and drop the set.
   *  The channel is manager-owned (dormant-capable), so it is NOT part of
   *  endAllSubscribers — unload/delete/shutdown call this explicitly. */
  private endTerminalSubscribers(id: string): void {
    const subs = this.terminalSubscribers.get(id)
    if (!subs) return
    for (const sub of subs) {
      try { sub.end() } catch { /* subscriber dead — skip */ }
    }
    this.terminalSubscribers.delete(id)
  }

  /** Dispose one terminal slot on the unload/shutdown path: kill the tree
   *  (dispose flushes pending persistence FIRST — KEEP the file, a later
   *  create restores it), end its channel subscribers, drop the slot so the
   *  next terminal op re-materializes from meta (a disposed slot would not
   *  re-load the file). The flush is best-effort inside dispose(): unload
   *  runs from caller-less contexts (GC force-unload, shutdown) where a
   *  write failure (ENOSPC, Windows EPERM on a locked tmp) must log, never
   *  crash.
   *
   *  Attached viewers heal BEFORE the channel ends: an idle terminal-state
   *  frame is pushed first (a keep-alive client otherwise freezes at
   *  'running' with no frame to transition it), and the session-update
   *  terminalRunning fact heals tabs with no terminal subscription. */
  private disposeTerminal(id: string): void {
    const terminal = this.terminals.get(id)
    if (terminal) {
      terminal.dispose()
      this.terminals.delete(id)
      this.pushTerminalFrame(id, {
        kind: 'terminal-state',
        sessionId: id,
        terminalId: '',
        state: terminal.snapshot().state,
      })
      this.broadcastTerminalLifecycle(id)
    }
    this.endTerminalSubscribers(id)
  }

  /** terminal_active gauge — running PTY slots, sampled on the GC tick
   *  where the other retention gauges ride. */
  private recordTerminalActive(): void {
    let n = 0
    for (const terminal of this.terminals.values()) if (terminal.running) n++
    metrics.gauge('terminal_active', n)
  }

  /** Spawn the session's shell (idle/exited) or attach to the live one
   *  (running — idempotent, no second spawn). Works on dormant sessions. */
  terminalCreate(id: string, cols: number, rows: number): TerminalSnapshot {
    const slot = this.terminalSlot(id)
    const wasRunning = slot.running
    const snapshot = slot.create(cols, rows)
    // spawn_total counts real spawns — create while running is an attach.
    if (!wasRunning) metrics.count('terminal_spawn_total')
    return snapshot
  }

  /** Raw keystroke/paste data for the live generation (stale/dead → 409). */
  terminalInput(id: string, terminalId: string, data: string): void {
    this.terminalSlot(id).input(terminalId, data)
  }

  /** Resize the live shell and its headless screen (stale/dead → 409). */
  terminalResize(id: string, terminalId: string, cols: number, rows: number): void {
    this.terminalSlot(id).resize(terminalId, cols, rows)
  }

  /** Explicit close: kill the tree, remove the persisted screen, idle. */
  terminalClose(id: string): void {
    this.terminalSlot(id).close()
  }

  /** The current attach/resync seed (serialized screen + generation + seq). */
  terminalSnapshot(id: string): TerminalSnapshot {
    return this.terminalSlot(id).snapshot()
  }

  /** Per-session terminal-channel subscription. Mirrors
   *  subscribePromptSuggestion's shape: null when the session is unknown,
   *  the current snapshot alongside the live iterable. Materializes the slot
   *  so a dormant session's persisted screen seeds the snapshot (restart
   *  restore) before any create. Each subscriber gets its own pushable. */
  subscribeTerminal(id: string): {
    iterable: AsyncIterable<TerminalChannelFrame>
    snapshot: TerminalSnapshot | null
    unsubscribe: () => void
  } | null {
    if (!terminalCapability().supported) throw new HttpError(400, 'terminal not supported')
    if (!this.sessions.has(id) && !this.store?.get(id)) return null
    const slot = this.terminalSlot(id)
    let subs = this.terminalSubscribers.get(id)
    if (!subs) {
      subs = new Set()
      this.terminalSubscribers.set(id, subs)
    }
    // Bounded drop-oldest queue: a slow viewer falls behind and resyncs
    // (terminal-resync) rather than blocking the producer or growing RAM.
    const pushable = createPushable<TerminalChannelFrame>(`term-${id.slice(0, 8)}`, 256)
    subs.add(pushable)
    return {
      iterable: pushable.iterable,
      snapshot: slot.snapshot(),
      unsubscribe: () => {
        subs.delete(pushable)
        pushable.end()
        // Identity guard: endTerminalSubscribers (unload/sleep) drops the map
        // entry but leaves this set intact, so a stale unsubscribe running
        // after a re-subscribe must not delete the NEWER set the map now
        // holds — only retire the entry when it is still THIS set.
        if (subs.size === 0 && this.terminalSubscribers.get(id) === subs) {
          this.terminalSubscribers.delete(id)
        }
      },
    }
  }

  /** `/clear` — non-destructive context reset.
   *
   *  The headless `claude` binary refuses the `/clear` slash command (it's a
   *  REPL-only feature in non-interactive mode), so we drive the reset
   *  ourselves. Rather than destroy the pre-clear conversation P1, we spawn a
   *  **brand-new fresh conversation Y under a new id** in this tab and detach
   *  X. By default, X's on-disk transcript is left intact so resume(X) can
   *  re-adopt the pre-clear conversation. With `deleteTranscript`, the same
   *  locked permanent-delete path as explicit session deletion removes X's
   *  transcript and app sidecars while retaining the worktree inherited by Y.
   *
   *  X is REMOVED from the store + broadcasts `removed` so it leaves the
   *  sidebar — /clear should not leave a dormant clone cluttering the list.
   *  Mental model: "spawn fresh Y + unload X (removed, transcript kept by
   *  default)". This mirrors how the `claude` CLI treats /clear and aligns
   *  with fork()/create().
   *
   *  No `session-cleared` frame is emitted for this — Y is a fresh session
   *  with no pre-clear content to hide, so the client simply swaps the panel
   *  from X to Y. Native in-place compact no longer emits it either (compact
   *  is an append that retains the transcript), so the channel has no live
   *  producer; the frame + client handler stay for legacy reset semantics.
   *  (Spec §8.3: app /clear X→Y writes no reset journal on X; the journal
   *  covers same-id in-band resets only.)
   *
   *  Idempotent: a second clear() while one is already in flight returns the
   *  current SessionInfo without re-driving the lifecycle. */
  private assertTeamSessionClearable(id: string): void {
    const teamRoot = this.sessions.get(id)?.meta.teamRootId ?? this.store?.get(id)?.teamRootId
    if (!teamRoot) return
    throw new HttpError(400, 'team_session_not_clearable', {
      error: 'team sessions cannot be cleared in v1',
      code: 'team_session_not_clearable',
    })
  }

  async clear(id: string, opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] }): Promise<SessionInfo> {
    // Refuse BEFORE touching in-flight sends: a rejected clear must be a pure
    // no-op (no cancelPendingSend / clearGeneration bump).
    this.assertTeamSessionClearable(id)
    this.cancelPendingSend(id, 'clear')
    // Idempotency fast path BEFORE queueing on the op lock: a second clear()
    // while one is in flight returns the current info at once, as it always
    // has, instead of waiting for the first to remove X and then 404ing.
    const inFlight = this.sessions.get(id)
    if (inFlight?.runtime.turn.clearing) {
      if (opts?.deleteTranscript) {
        throw new HttpError(409, `session ${id} is already clearing; retry permanent clear after it finishes`)
      }
      return this.info(inFlight)
    }
    return this.opLock.run(id, () => this.doClear(
      id,
      opts,
      opts?.deleteTranscript ? this.permanentClearReplacementIds.get(id) : undefined,
    ))
  }

  private async doClear(
    id: string,
    opts?: { seedText?: string; handoff?: boolean; deleteTranscript?: boolean; attachments?: ProviderCompactSeed['attachments'] },
    replacementId?: string,
  ): Promise<SessionInfo> {
    this.assertTeamSessionClearable(id)
    if (replacementId) {
      const replacement = this.sessions.get(replacementId)
      if (!replacement && this.store?.has(replacementId)) {
        throw new HttpError(409, `replacement session ${replacementId} is dormant; resume it or permanently delete session ${id} directly`)
      }
      if (replacement) {
        const source = this.sessions.get(id)
        if (source?.runtime.turn.clearing) {
          throw new HttpError(409, `session ${id} is already clearing; retry permanent clear after it finishes`)
        }
        if (source) source.runtime.turn.clearing = true
        try {
          await this.deleteSourceForPermanentClear(id, replacementId)
          return this.info(this.requireRunnable(replacementId))
        } finally {
          if (source) source.runtime.turn.clearing = false
        }
      }
      this.permanentClearReplacementIds.delete(id)
    }

    const s = this.requireRunnable(id)
    this.cancelPrecomputed(s)
    if (s.runtime.turn.clearing) {
      if (opts?.deleteTranscript) {
        throw new HttpError(409, `session ${id} is already clearing; retry permanent clear after it finishes`)
      }
      return this.info(s)
    }

    // A SEEDED clear (the /handoff continuation, also the idle-compact
    // plugin's automatic compaction) must not drain input that arrived while
    // its summarize await was in flight — the drain below would silently
    // destroy a message the user sent from another tab (or a scheduled send
    // firing) instead of carrying it into the continuation. Checked here —
    // under the op lock, immediately before the drain — rather than in
    // compact(), so no race window exists between the check and the drain.
    // A plain /clear keeps the drain semantics: wiping IS the user's intent.
    // Must run BEFORE s.clearing = true — phaseOf maps clearing to 'working'.
    if (opts?.seedText && this.phaseOf(s) !== 'idle') {
      throw new HttpError(409, `session ${id} became busy while the hand-off summary was generated; retry when idle`)
    }

    s.runtime.turn.clearing = true
    log.info(`[session ${id}] clear: detaching pre-clear conversation`)
    try {
      // Resolve any pending tool-permission requests so SDK awaiters
      // don't hang once we destroy the handle.
      this.permBroker.denyAll(s)
      this.elicitBroker.cancelAll(s)
      this.dialogBroker.cancelAll(s)

      // Drain any in-flight assistant turn or queued user input. The
      // interrupt lands against the OLD Query; its result frame won't
      // matter once we unload, but interrupting first lets the SDK exit
      // cleanly instead of mid-API-call.
      if (s.runtime.turn.pendingTurns > 0 || s.services.handle.queueDepth > 0) {
        try {
          await this.requireHandleMethod<() => Promise<void>>(
            s,
            'interrupt',
            'interrupt',
            'supportsInterrupt',
          )()
        } catch (err) {
          log.warn(`[session ${id}] clear: interrupt before detach failed:`, err)
        }
      }
      s.services.handle.clearQueuedInput?.()

      // Capture the settings to clone into the fresh session BEFORE unloading
      // X (unload destroys the handle and removes X from the live map). A
      // provider with base/effective persona state supplies the pre-persona
      // base; its explicit undefined fields must not fall back to SessionInfo,
      // which exposes effective values. Other providers keep the old settings.
      const resetBase = s.services.handle.getResetBaseSettings?.()
      const settings = {
        provider: s.meta.provider,
        cwd: s.meta.cwd,
        model: resetBase ? resetBase.model : s.meta.model,
        permissionMode: (resetBase ? resetBase.permissionMode : s.meta.permissionMode) as Session['meta']['permissionMode'],
        // Plain /clear starts a FRESH conversation, so Y is untitled — the
        // sidebar falls back to the id prefix and the first post-clear message
        // auto-titles it. Carrying X's title over would stick a stale label on
        // the new conversation forever (autoGenerateTitle short-circuits once a
        // title exists). Compact (seedText) is a CONTINUATION of the same
        // conversation, so it keeps X's title: the client's isFirstUserTurn is
        // suppressed by the seeded summary, so a compacted Y would otherwise
        // stay untitled forever.
        title: opts?.seedText ? s.meta.title : undefined,
        effortLevel: (resetBase ? resetBase.effortLevel : s.meta.effortLevel) as Session['meta']['effortLevel'],
        skills: resetBase?.skills,
        thinking: s.meta.thinking,
        taskBudget: s.meta.taskBudget,
        autoCompactWindow: s.meta.autoCompactWindow,
        betas: s.meta.betas,
        hooks: s.meta.hooks,
        // /clear resets the conversation, not the configuration: X's extra
        // working directories carry onto Y (already normalized absolute).
        additionalDirectories: s.meta.additionalDirectories,
        fastMode: s.meta.fastMode,
        enabledPlugins: s.meta.enabledPlugins,
        // /clear resets the conversation, not the composition: Y keeps X's
        // preset label + revision (and the already-carried composition fields).
        preset: s.meta.preset,
        presetRevision: s.meta.presetRevision,
        // Carry X's MCP selection onto Y — a /clear must not widen the tool
        // set to whatever is globally enabled right now (same semantics as
        // resume / fork; applySessionMcpServers consumes this).
        mcpServerNames: s.meta.mcpServerNames,
        parentId: s.meta.parentId,
        memory: s.meta.memory,
        // Carry X's session-level skill override onto Y so a pinned restrictive
        // policy survives /clear. fork() forwards this via its 5th spawn() arg;
        // clear() must do the same or Y silently falls back to the global
        // (possibly permissive) policy.
        skillOverride: s.runtime.ramOverrides.skillOverride,
        // Carry X's tool-surface profile onto Y the same way (tool surface is
        // spawn-time, so a fresh spawn would lose a configured tool set).
        toolProfile: resetBase ? resetBase.toolProfile : s.runtime.ramOverrides.toolProfile,
        // Carry X's main-thread persona onto Y for the same reason: /clear
        // (and compact, which shares this path) resets the CONVERSATION, not
        // the session's configuration. Dropping it here would silently hand
        // back a plain session after twenty turns as a custom agent.
        agent: s.meta.agent,
        // Carry X's worktree isolation onto Y: X's cwd IS the worktree path,
        // so Y runs there — without the metadata Y would be an unbadged
        // session inside a worktree dir the delete-confirm dirty check never
        // sees and whose registration would orphan when Y is deleted. /clear
        // resets the conversation, not the isolation (unlike fork, which
        // deliberately lands in the main repo).
        // Legacy metas (persisted before WorktreeInfo.path existed) have no
        // recorded path — backfill it from X's cwd (the actual dir), so Y's
        // meta claims the inherited dir for cleanup, the dirty check and the
        // orphan sweep instead of relying on cwd fallbacks everywhere.
        worktree: s.meta.worktree
          ? { ...s.meta.worktree, path: s.meta.worktree.path ?? s.meta.cwd }
          : undefined,
      }

      // Pure-UI pref overrides + per-server first-party tool pins ride the
      // same "reset the conversation, not the configuration" rule as agent /
      // toolProfile above. They must be passed as spawn's `prefs` arg: Y has
      // a NEW id, so `existingMeta` is undefined and the persisted-meta
      // fallback cannot see X's values.
      //
      // All-undefined (X inherits every global default and pins no server)
      // collapses to `undefined` rather than an empty object, so spawn's
      // `prefs?.field ?? existingMeta?.field` fallback stays live for any
      // future same-id caller — an empty object would shadow it.
      const carriedPrefs = s.meta.showPinnedUserMessage !== undefined
        || s.meta.autoRecap !== undefined
        || s.meta.transcriptDetail !== undefined
        || s.meta.appToolsGit !== undefined
        || s.meta.firstPartyTools !== undefined
        || s.meta.pinned !== undefined
        ? {
            showPinnedUserMessage: s.meta.showPinnedUserMessage,
            autoRecap: s.meta.autoRecap,
            transcriptDetail: s.meta.transcriptDetail,
            appToolsGit: s.meta.appToolsGit,
            firstPartyTools: s.meta.firstPartyTools,
            pinned: s.meta.pinned,
          }
        : undefined

      // Spawn a fresh session Y under a new id, same settings, no `resume:`.
      // spawn() persists Y, broadcasts `created`, and starts its pump. Side
      // Chat sessions re-inject SIDE_DEVELOPER_INSTRUCTIONS so the boundary
      // survives — same logic as the old respawn.
      const freshOpts = this.baseSpawnOptions({
        provider: settings.provider,
        cwd: settings.cwd,
        model: settings.model,
        permissionMode: settings.permissionMode,
        title: settings.title,
        effortLevel: settings.effortLevel,
        thinking: settings.thinking,
        taskBudget: settings.taskBudget,
        autoCompactWindow: settings.autoCompactWindow,
        betas: settings.betas,
        hooks: settings.hooks,
        // settings.additionalDirectories rides the same "reset the
        // conversation, not the configuration" rule as hooks: /clear keeps
        // the user's extra working directories on the new session id.
        additionalDirectories: settings.additionalDirectories,
        enabledPlugins: settings.enabledPlugins,
        preset: settings.preset,
        presetRevision: settings.presetRevision,
        // snapshotMeta captures this — Y keeps the isolation metadata (badge,
        // delete-confirm dirty check, worktree cleanup) while running in the
        // inherited worktree dir.
        worktree: settings.worktree,
      }) as Options & { provider?: string; enabledPlugins?: string[]; memory?: unknown; parentId?: string }
      // Carry the base spawn-time skill policy separately from skillOverride.
      // preserveBaseSkillPolicy below makes even an explicit undefined base win
      // over the spawn projection; the RAM override is re-applied afterward.
      if (resetBase) freshOpts.skills = settings.skills
      // Carry the auto-memory intent onto the fresh session (new id —
      // snapshotMeta captures it from here, same as fork).
      freshOpts.memory = settings.memory
      // Carry the persona, through the same drop-guard resume/fork use: a
      // definition deleted or disabled meanwhile must not be resurrected.
      freshOpts.agent = this.effectiveStartAsAgent({ agent: settings.agent }, 'clear', id)
      if (settings.parentId) {
        freshOpts.systemPrompt = {
          type: 'preset',
          preset: 'claude_code',
          append: SIDE_DEVELOPER_INSTRUCTIONS,
          snapshot: false,
        }
        freshOpts.parentId = settings.parentId
      }
      await this.applySessionMcpServers(freshOpts, settings.mcpServerNames, id)
      // spawn() builds a fresh canUseTool for Y (permBroker.buildCanUseTool),
      // so we do NOT reuse X's canUseTool closure — Y gets its own permission
      // tracker. spawn() also applies the skill policy to sdkOptions.
      //
      // Spawn Y BEFORE unloading X: if spawn() throws (invalid resolved
      // options, provider createSession rejecting, mpStore path resolution
      // throwing), X is still live and runnable — the finally resets
      // s.clearing and the tab keeps its session. Unloading X first would
      // orphan the tab (X gone from the map, Y never registered). This also
      // keeps the `s.clearing` idempotency guard effective for the whole
      // spawn+fastMode window: a concurrent second clear(id) returns X's info
      // instead of racing into a 404 once X is removed.
      const deferSeedPublication = Boolean(opts?.seedText && typeof s.services.handle.seedCompactSummary === 'function')
      const newY = this.spawn(
        randomUUID(),
        freshOpts,
        undefined,
        undefined,
        settings.skillOverride,
        carriedPrefs,
        id,
        // evictingSource: X is being detached by this clear(), so the client
        // bypasses its maxGroupSize cap when appending Y to X's group (the
        // group only grows transiently until swapSession / session-removed
        // evicts X). Without this, a full group flashes Y under "Ungrouped".
        true,
        undefined, // promptUuids
        undefined, // replacesSource
        settings.toolProfile,
        resetBase !== undefined,
        deferSeedPublication,
      )
      const newYId = newY.id

      // A reset base carries its own spawn-time skill policy, which deliberately
      // outranks the spawn projection of skillOverride. Re-apply that RAM-only
      // dynamic layer as fork() does, so the override still wins without
      // replacing the base policy that clearing the override must reveal.
      if (resetBase && settings.skillOverride && settings.skillOverride.kind !== 'inherit') {
        try {
          await this.applyDynamicSkillOverrides(this.requireLive(newYId))
        } catch (err) {
          log.warn(`[session ${newYId}] clear: re-applying skillOverride failed:`, err)
        }
      }

      // fastMode is runtime state re-applied via applyFlagSettings, not an
      // Options field spawn() reads (it only carries forward from an existing
      // persisted meta, which Y lacks). Re-apply it on the live Y so a fast-
      // mode session stays fast after /clear. Best-effort: a failure is logged
      // and the clear still completes (Y is usable, just without fast mode).
      if (settings.fastMode) {
        const provider = this.providers.get(settings.provider)
        if (provider?.capabilities?.supportsFastMode) {
          try {
            await this.setFastMode(newYId, true)
          } catch (err) {
            log.warn(`[session ${newYId}] clear: re-applying fastMode failed:`, err)
          }
        }
      }

      // Optional compaction seed. Native replacements stay unpublished until
      // their catalog+summary share one durable flush; legacy providers keep
      // the existing best-effort control-message path.
      if (opts?.seedText) {
        try {
          await this.seedCompactSummary(
            newYId,
            opts.seedText,
            opts.handoff === true,
            opts.attachments,
          )
        } catch (err) {
          if (deferSeedPublication) {
            try {
              await this.discardUnpublishedSession(newYId)
            } catch (cleanupErr) {
              log.warn(`[session ${newYId}] clear: destroying unpublished replacement failed:`, cleanupErr)
            }
            throw err
          }
          log.warn(`[session ${newYId}] clear: seeding compact summary failed:`, err)
        }
      }
      if (deferSeedPublication) this.publishDeferredSession(newYId)

      // Detach X now that Y is live. The ordinary path destroys the live
      // Query, removes X from the store, and leaves its transcript resumable.
      // The permanent path instead shares delete()'s process-exit barrier and
      // strict transcript/app-sidecar cleanup, but never removes the worktree
      // inherited by Y.
      //
      // Both paths remove X from sessions.json and broadcast `removed` only
      // after their cleanup succeeds, so X leaves the sidebar. The ordinary
      // trade-off is that resume(X) loses app-level config (model/
      // permissionMode/plugins/hooks/skillOverride), rebuilt from SDK disk
      // metadata by adoptDiskSession; the conversation content is intact,
      // which is the valuable part. (Side Chats can't be /clear'd from the UI
      // — their composer bypasses local-command processing — so the parentId
      // branch is defensive only; if side-chat /clear is ever wired, Y still
      // inherits parentId via the freshOpts block above.)
      if (opts?.deleteTranscript) {
        this.permanentClearReplacementIds.set(id, newYId)
        await this.deleteSourceForPermanentClear(id, newYId)
      } else {
        this.permanentClearReplacementIds.delete(id)
        await this.unload(id, { removeFromStore: true })
      }

      log.info(`[session ${id}] clear: detached (fresh session=${newYId})`)
      if (opts?.deleteTranscript) return this.info(this.requireRunnable(newYId))
      return newY
    } finally {
      s.runtime.turn.clearing = false
    }
  }

  /** `/compact` — summarise the conversation, then continue in a fresh session
   *  seeded with the summary (CLI `/compact` semantics).
   *
   *  The SDK has no programmatic compact (auto-compact is CLI-internal), so we
   *  implement it as "summarise + clear-with-seed": summarize X's history via
   *  the LLM, spawn a fresh session Y carrying the same settings, seed Y with
   *  the hand-off summary (as a `shouldQuery:false` user message that merges
   *  into the next real turn), and detach X exactly like /clear. The client
   *  renders the synthetic compact divider + summary; the next user message
   *  continues the conversation with the summary in context.
   *
   *  Phase-guarded like recap auto-generation: unknown → 404, terminated →
   *  410, dormant → 412, working (in-flight turn / queued input / unanswered
   *  permission prompt / running background subagent) → 409. */
  async compact(id: string, opts?: { handoff?: boolean }): Promise<SessionInfo> {
    const s = this.require(id)
    switch (this.phaseOf(s)) {
      case 'terminated':
        throw new HttpError(410, `session ${id} is terminated`)
      case 'dormant':
        throw new HttpError(412, `session ${id} is dormant; resume it before compacting`)
      case 'working':
        throw new HttpError(409, `session ${id} is working; retry when idle`)
    }
    // PreCompact BEFORE summarization (RS §13.3), same placement as the auto
    // path. A blocking hook aborts the manual compact with a user-facing 409
    // (the CLI throws before the summary request); exit-0 stdout shapes it.
    const pre = await this.preCompactDispatch(s, 'manual')
    if (pre.blockedBy !== undefined) {
      throw new HttpError(409, pre.blockedBy.trim() !== '' ? pre.blockedBy : 'compact blocked by PreCompact hook')
    }
    // Merged view — behavior parity with the old single mixed ring (the
    // summarizer always saw subagent tool frames; it still sees subagent
    // frames, including the now-forwarded text/thinking ones).
    const merged = this.mergedHistoryForCompaction(s)
    // Interactive /handoff: one controller owns both the cancel handle and
    // the deadline, and its presence on the session is the busy marker
    // (phaseOf → working, requireSendable → 409) so input cannot race the
    // seeded clear. The marker is released BEFORE doClear — the clear/spawn
    // tail is not cancellable. The plugin's automatic compact (no handoff
    // flag) rides a 60s host-RPC cap and the send-blocking native auto-compact
    // is fail-open, so both keep the auxiliary caller's short 30s default.
    const handoff = opts?.handoff === true ? new AbortController() : undefined
    let summary: string
    if (handoff) {
      s.runtime.compaction.handoffAbort = handoff
      const timer = setTimeout(
        () => handoff.abort(new HttpError(504, `handoff summary timed out after ${COMPACT_SUMMARY_TIMEOUT_MS / 60_000} minutes`)),
        COMPACT_SUMMARY_TIMEOUT_MS,
      )
      timer.unref?.()
      try {
        summary = await this.summarizeMergedForCompact(s, merged, handoff.signal, pre.instructions)
      } finally {
        clearTimeout(timer)
        s.runtime.compaction.handoffAbort = undefined
      }
    } else {
      summary = await this.summarizeMergedForCompact(s, merged, undefined, pre.instructions)
    }
    // No post-await phase re-check here: doClear owns that invariant (a
    // seeded clear 409s when input raced the summarize window) and runs it
    // under the op lock immediately before its drain — a check here would
    // leave a check-to-drain gap doClear's own guard closes.
    if (!summary) {
      // The idle-compact plugin's AUTOMATIC path may treat an empty history as
      // "nothing to keep" and fall through to a plain clear. /handoff cannot:
      // its contract is "summarize the conversation and continue in a fresh
      // session", and a silent bare clear would wipe X with no boundary and no
      // summary card. Refuse instead — the user can /clear explicitly.
      if (opts?.handoff === true) {
        throw new HttpError(422, 'nothing to summarize in this conversation')
      }
      log.info(`[session ${id}] compact: no compressible content, falling back to plain clear`)
      return this.clear(id)
    }
    log.info(`[session ${id}] compact: summarised ${merged.length} messages, seeding fresh session`)
    const attachments = s.services.handle.getAttachmentCatalog?.()
    return this.clear(id, { seedText: summary, handoff: opts?.handoff === true, attachments })
  }

  /** Abort an in-flight /handoff summarisation (POST /handoff/cancel).
   *  Returns true when the abort fired — the handoff POST rejects with the
   *  409 carried as the abort reason and X survives untouched. False when no
   *  summarize window is open: nothing in flight, a plugin-style compact, or
   *  already past it (the clear/spawn tail is not cancellable). Idempotent. */
  cancelHandoff(id: string): boolean {
    const s = this.sessions.get(id)
    if (!s?.runtime.compaction.handoffAbort) return false
    s.runtime.compaction.handoffAbort.abort(new HttpError(409, 'handoff cancelled'))
    return true
  }

  /** Seed a freshly-spawned session Y with a compact hand-off summary.
   *
   *  Two artifacts, both broadcast to Y's subscribers and appended to Y's
   *  history ring, in this exact order (the client computes `isCompactSummary`
   *  from the PREVIOUS transcript item, so the boundary MUST precede the
   *  summary):
   *
   *   1. A synthetic `system/compact_boundary` divider. Client-only — the SDK
   *      never sees it (the CLI emits its own boundary when IT compacts; here
   *      we fabricate one so the UI shows the familiar divider).
   *   2. A user-role summary carrying the LLM hand-off text, pushed to the SDK
   *      via `sendControlMessage` with `shouldQuery:false` — the SDK appends
   *      it to the transcript WITHOUT triggering an assistant turn and merges
   *      it into the next user message that does query. `isSynthetic: true`
   *      makes the client render it as a neutral card, not a "you" bubble.
   *
   *  The pump's drop-filter discards the seed's eventual text-only echo
   *  (`parent_tool_use_id === null`), so the ring holds exactly one copy. */
  private async seedCompactSummary(
    sessionId: string,
    summary: string,
    handoff: boolean,
    attachments?: ProviderCompactSeed['attachments'],
  ): Promise<void> {
    const s = this.sessions.get(sessionId)
    if (!s || !s.runtime.turn.running) return
    const seedUuid = randomUUID()
    const timestamp = new Date().toISOString()
    const durableSeed = s.services.handle.seedCompactSummary
    if (durableSeed) {
      await durableSeed.call(s.services.handle, summary, {
        uuid: seedUuid,
        timestamp,
        attachments: attachments ?? [],
      })
    }

    // 1) Client-facing divider — never sent to the SDK. pre_tokens reflects
    //    the session's last-known context usage (or 0 before any snapshot).
    //    A user-invoked /handoff (handoff: true, from the route) gets trigger
    //    'manual' + the app-level `handoff` flag, which rides the JSON to the
    //    client (the SDK never sees this frame) so CompactBoundary renders
    //    its own identity. The idle-compact plugin's AUTOMATIC compaction
    //    (handoff: false, the default) keeps the pre-handoff shape: trigger
    //    'auto', no flag — an automatic compaction must not render as a
    //    user-invoked handoff.
    const boundary: SDKCompactBoundaryMessage & { handoff?: boolean } = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: randomUUID(),
      session_id: s.meta.id,
      ...(handoff ? { handoff: true } : {}),
      compact_metadata: {
        trigger: handoff ? 'manual' : 'auto',
        pre_tokens: s.runtime.usage.lastContextUsage?.totalTokens ?? 0,
      },
    }
    stampReceivedAt(boundary)
    pushBounded(s.runtime.transcript.history, boundary, this.historyCap)
    // Seq-assign the synthetic divider before broadcast (Task 3) — it is a
    // renderable system frame (compact_boundary) the client shows as a
    // top-level transcript row.
    this.recordTranscriptFor(s.meta.id, boundary)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(boundary) } catch { /* dropped */ }
    }

    // 2) User-role summary — seed the SDK (no turn) AND broadcast locally.
    // Native already persisted it through the durable barrier above.
    const control = s.services.handle.sendControlMessage
    if (!durableSeed && typeof control !== 'function') {
      throw new HttpError(501, `provider ${s.meta.provider} does not support compact seeding`)
    }
    const seed: SDKUserMessage & { isCompactSummary: true } = {
      type: 'user',
      message: { role: 'user', content: summary },
      parent_tool_use_id: null,
      isSynthetic: true,
      isCompactSummary: true,
      shouldQuery: false,
      uuid: seedUuid,
      session_id: s.meta.id,
    }
    if (!durableSeed) {
      control.call(s.services.handle, seed)
      // Dispatch ledger (spec §8.1 drain-preserve): a compact hand-off seed
      // riding the host input queue is preserved by a rebuild quiesce and
      // replayed via sendControlMessage BEFORE its dependent user turn.
      const ledger = (s.runtime.dispatch.dispatchLedger ??= new Map())
      ledger.set(seedUuid, { kind: 'control', dispatchOrdinal: this.writerFor(s.meta.id).nextDispatchOrdinal(), payload: seed })
    }
    stampReceivedAt(seed)
    pushBounded(s.runtime.transcript.history, seed, this.historyCap)
    // Seq-assign the hand-off seed before broadcast (Task 3).
    this.recordTranscriptFor(s.meta.id, seed)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(seed) } catch { /* dropped */ }
    }
    this.touchMeta(s) // restart the idle clock on Y
  }

  /** Native auto-compact (P1.1): when an IDLE session has crossed its
   *  auto-compact window, summarize the conversation and swap the model
   *  history IN PLACE — same session id, append-only `session/compact`
   *  boundary, no fresh subprocess. Replaces the CLI's own compaction for the
   *  native provider, whose transcript lives in the host log rather than a
   *  CLI-managed JSONL.
   *
   *  Fire-and-forget from `onTurnSettling` (via setImmediate, so the pump has
   *  already cleared `turnActive` / decremented `pendingTurns`), or awaited
   *  before an idle native dispatch with freshly fetched raw pressure. Raw
   *  pressure may exceed the new model window after a down-switch; it does not
   *  pass through the UI snapshot parser. Every guard is a cheap early return:
   *  config off, provider without the capability, not idle, or a prior trigger
   *  still in flight. The provider is the single writer of the effective
   *  threshold (pin-aware for native); the manager falls back to the legacy
   *  ratio only when the provider reports none, and zero disables proactive
   *  compaction. After the summary await the identity +
   *  phase are re-checked — a user turn can start during the LLM round-trip,
   *  and the provider refuses a compact while a turn is in flight or input is
   *  queued. `autoCompacting` is released in `finally` on every path.
   *
   *  Compact is an APPEND, not a universe reset (retain-history design): the
   *  provider appends its durable marker and swaps its model history, then the
   *  manager appends the client-facing divider + summary to the ring and the
   *  SAME seq space. The pre-compact conversation stays visible (scrollback,
   *  reopen, resume, fork, search), matching the claude provider's compact
   *  presentation; only the model's context floors at the marker. No reset
   *  journal, no generation bump, no sidecar deletion, no `session-cleared`.
   *  The cached context usage IS cleared so a turn that settles without a
   *  fresh usage payload cannot re-trigger on the stale pre-compact high; the
   *  compact tail immediately fires a reconcile probe whose priced answer
   *  refreshes the ContextBar and restores the cached window/model.
   *  Crash safety rides the append-only log: the reader synthesizes the marker
   *  from the provider's `session/compact` event if the manager frames never
   *  landed. Legacy compact-reset journals are still recovered at startup
   *  (`recoverResetJournal`) for sessions compacted under the old design. */
  private async maybeAutoCompact(s: Session, pressure?: AutoCompactPressure | null): Promise<boolean> {
    if (!defaultConfig.nativeAutoCompact) return false
    // Degraded fence (spec §10): a degraded holder accepts no durable append,
    // so compacting would append the provider marker + ring frames with no seq
    // rows. A degraded session compacts only after recovery lifts the fence.
    if (this.transcriptStores.get(s.meta.id)?.degraded === true) return false
    const compactInPlace = s.services.handle.compactInPlace
    if (!compactInPlace) return false
    if (this.phaseOf(s) !== 'idle') return false
    if (s.runtime.compaction.autoCompacting) return false
    s.runtime.compaction.autoCompacting = true
    return this.trackAutoCompact(s, this.runAutoCompact(s, pressure, compactInPlace))
  }

  /** Start a background summary when the session is within the precompute
   *  lead of its auto-compact threshold. Held, never applied immediately: the
   *  summary is swapped in only when compaction actually runs. Never awaits and
   *  never throws; failures are counted and capped. */
  private maybePrecomputeCompact(s: Session, pressure?: AutoCompactPressure | null): void {
    if (!defaultConfig.nativeAutoCompact || !defaultConfig.nativeAutoCompactBackground) return
    const leadConfig = defaultConfig.nativeAutoCompactPrecomputeLeadTokens
    if (leadConfig <= 0) return
    if (this.transcriptStores.get(s.meta.id)?.degraded === true) return
    if (this.phaseOf(s) !== 'idle') return
    if (s.runtime.compaction.autoCompacting || s.runtime.compaction.manualCompactRequest) return
    if (this.sessions.get(s.meta.id) !== s) return
    if ((this.precomputeFailures.get(s) ?? 0) >= PRECOMPUTE_MAX_FAILURES) return
    if (this.precomputeOperations.has(s)) return
    const usage = pressure ?? this.getCachedContextUsage(s.meta.id) ?? s.runtime.usage.lastContextUsage
    if (!usage) return
    const { threshold, measured } = compactPressureNumbers(usage)
    if (threshold <= 0 || measured >= threshold) return
    const lead = Math.min(leadConfig, Math.floor(threshold / 2))
    if (lead <= 0 || measured < threshold - lead) return
    const span = s.services.handle.getCompactionInput?.()
    if (!span || span.length === 0) return
    const existing = this.precomputedSummaries.get(s)
    if (existing) {
      const currentKeys = fingerprintCompactMessages(span)
      if (this.prefixMatches(currentKeys, existing.prefixKeys)) return
      this.precomputedSummaries.delete(s)
    }
    const split = selectCompactTail(span, defaultConfig.nativeAutoCompactKeepTokens)
    const prefix = span.slice(0, split.tailStart)
    if (prefix.length === 0) return
    const prefixKeys = fingerprintCompactMessages(prefix)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), COMPACT_BACKGROUND_TIMEOUT_MS)
    timer.unref?.()
    const operation: PrecomputeCompactOperation = {
      controller,
      prefixKeys,
      settled: false,
      cancelled: false,
      promise: Promise.resolve(null),
    }
    operation.promise = (async () => {
      try {
        const summary = await this.summarizeMergedForCompact(s, prefix, controller.signal)
        if (!summary) {
          if (!operation.cancelled) this.precomputeFailures.set(s, (this.precomputeFailures.get(s) ?? 0) + 1)
          return null
        }
        if (controller.signal.aborted) {
          // Timed out while the request was in flight: count it so a hanging
          // summarizer cannot re-run on every settle forever.
          if (!operation.cancelled) this.precomputeFailures.set(s, (this.precomputeFailures.get(s) ?? 0) + 1)
          return null
        }
        if (this.sessions.get(s.meta.id) !== s || this.precomputeOperations.get(s) !== operation) return null
        this.precomputedSummaries.set(s, { summary, prefixKeys, createdAt: Date.now() })
        this.precomputeFailures.delete(s)
        return summary
      } catch (err) {
        if (!operation.cancelled) {
          this.precomputeFailures.set(s, (this.precomputeFailures.get(s) ?? 0) + 1)
          log.warn(`[session ${s.meta.id}] background compact summary failed:`, err)
        }
        return null
      } finally {
        clearTimeout(timer)
        operation.settled = true
        if (this.precomputeOperations.get(s) === operation) this.precomputeOperations.delete(s)
      }
    })()
    this.precomputeOperations.set(s, operation)
  }

  /** Abort and drop any background summary / in-flight precompute for `s`. */
  private cancelPrecomputed(s: Session): void {
    const op = this.precomputeOperations.get(s)
    if (op) op.cancelled = true
    op?.controller.abort()
    this.precomputeOperations.delete(s)
    this.precomputedSummaries.delete(s)
  }

  private prefixMatches(currentKeys: readonly string[], prefixKeys: readonly string[]): boolean {
    if (prefixKeys.length === 0 || currentKeys.length < prefixKeys.length) return false
    for (let i = 0; i < prefixKeys.length; i++) {
      if (currentKeys[i] !== prefixKeys[i]) return false
    }
    return true
  }

  /** Use a valid held summary for this compaction, or undefined to summarize
   *  synchronously. Awaits an in-flight summary whose prefix still matches. */
  private async consumePrecomputedSummary(
    s: Session,
    opts: { span: SDKMessage[]; instructions?: string; budget: number },
  ): Promise<{ summary: string; recentText?: string } | undefined> {
    const op = this.precomputeOperations.get(s)
    if (opts.instructions) {
      if (op || this.precomputedSummaries.has(s)) this.cancelPrecomputed(s)
      return undefined
    }
    const spanKeys = fingerprintCompactMessages(opts.span)
    if (op && !op.settled) {
      if (!this.prefixMatches(spanKeys, op.prefixKeys)) {
        this.cancelPrecomputed(s)
        return undefined
      }
      await op.promise
    } else if (op) {
      this.precomputeOperations.delete(s)
    }
    const held = this.precomputedSummaries.get(s)
    if (!held) return undefined
    this.precomputedSummaries.delete(s)
    if (!this.prefixMatches(spanKeys, held.prefixKeys)) {
      log.info(`[session ${s.meta.id}] background compact summary discarded: history changed`)
      return undefined
    }
    const tail = opts.span.slice(held.prefixKeys.length)
    const recentText = tail.length > 0 ? serializeRecentContext(tail) : undefined
    if (recentText) {
      if (opts.budget <= 0) {
        log.info(`[session ${s.meta.id}] background compact summary discarded: compact budget unknown`)
        return undefined
      }
      const tailLimit = Math.floor(opts.budget * PRECOMPUTED_TAIL_SHARE)
      if (estimateText(recentText) > tailLimit) {
        log.info(`[session ${s.meta.id}] background compact summary discarded: tail too long`)
        return undefined
      }
    }
    log.info(`[session ${s.meta.id}] using background compact summary (age ${Date.now() - held.createdAt}ms)`)
    return { summary: held.summary, ...(recentText ? { recentText } : {}) }
  }

  /** Register a running auto-compact operation (idle auto, manual, or
   *  mid-turn): record its landed outcome and clear `autoCompacting` in
   *  finally, so a mid-turn join can trust the outcome even after settlement
   *  and `autoCompactBeforeSend` can re-loop on operation identity. */
  private trackAutoCompact(s: Session, operation: Promise<boolean>): Promise<boolean> {
    let landed = false
    const settled = operation.then((result) => {
      landed = result
      return result
    })
    const tracked = settled.finally(() => {
      s.runtime.compaction.autoCompacting = false
    })
    // Handle the rejection on the stored completion so an unjoined failure is
    // not an unhandled rejection; joiners still observe it through `promise`.
    const completion = tracked.then(() => undefined)
    completion.catch(() => {})
    this.autoCompactOperations.set(s, { promise: completion, hasLanded: () => landed })
    return tracked
  }

  /** PreCompact host seam (RS §13.3): dispatch BEFORE summarization so an exit-0
   *  hook's plain stdout shapes the summary (merged custom instructions) and an
   *  exit-2 / decision:block aborts the compaction before any LLM round or
   *  journal prepare. Returns `blockedBy` (the block reason, possibly empty)
   *  when a hook blocked, otherwise the merged `instructions` (undefined when no
   *  hook contributed). Providers without a host-side hook engine (claude — the
   *  CLI fires its own compact hooks) omit dispatchHook, so this is a no-op that
   *  never blocks. The matcher target is `trigger` (RS §3). */
  private async preCompactDispatch(s: Session, trigger: 'auto' | 'manual', customInstructions?: string): Promise<{ instructions?: string; blockedBy?: string }> {
    const dispatchHook = s.services.handle.dispatchHook
    if (!dispatchHook) return {}
    const decision = await dispatchHook.call(s.services.handle, 'PreCompact', {
      session_id: s.meta.id,
      cwd: s.meta.cwd,
      hook_event_name: 'PreCompact',
      trigger,
      // CLI parity: the hook sees the user's `/compact` focus instructions
      // (null when none — auto path and bare /compact alike).
      custom_instructions: customInstructions ?? null,
    })
    if (decision.action === 'block') {
      const reason = decision.block?.reason ?? ''
      log.info(`[session ${s.meta.id}] ${trigger} compact blocked by PreCompact hook: ${reason}`)
      return { blockedBy: reason }
    }
    return { instructions: decision.customInstructions }
  }

  private async runAutoCompact(
    s: Session,
    pressure: AutoCompactPressure | null | undefined,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
  ): Promise<boolean> {
    const usage = pressure === undefined
      ? this.getCachedContextUsage(s.meta.id) ?? s.runtime.usage.lastContextUsage
      : pressure
    if (!usage) return false
    const { threshold, measured } = compactPressureNumbers(usage)
    // Gate on the MEASURED prompt tokens, never the priced total: the fixed
    // sections an estimate must include (system prompt, tool schemas, memory)
    // are exactly what compaction cannot remove, so pricing them would make
    // an over-pinned session re-trigger forever — one summary round-trip per
    // turn, with nothing left to compact. Providers that report a priced
    // total say so via measuredTotalTokens.
    if (threshold <= 0 || measured < threshold) return false
    return this.runInPlaceCompact(s, compactInPlace, measured, 'auto', threshold)
  }

  /** User-invoked `/compact` (the native control turn's recorded request).
   *  The SAME in-place flow as auto-compact — summarize + compactInPlace +
   *  appended divider/summary, same session id, history retained — minus the
   *  pressure gate and the nativeAutoCompact policy toggle: an explicit user
   *  request compacts regardless of context fullness. The idle/degraded/
   *  in-flight guards are identical to maybeAutoCompact's. DEFER-CONSUME: the
   *  request is read from `s.manualCompactRequest` and cleared only when
   *  compaction actually starts; a busy-guard skip (e.g. input queued behind the
   *  control turn keeps the session working) leaves it pending so the next idle
   *  settle retries it — the user's typed focus instructions survive the common
   *  busy case. interrupt() clears the request (user cancel). Residuals: a
   *  post-start abort (post-summarize phase recheck / summarize failure / hook
   *  block) consumes the request without retry, and the retry fires only at a
   *  turn settle, so a non-turn idle transition (terminal exit) does not retry. */
  private async runManualCompact(s: Session): Promise<void> {
    const request = s.runtime.compaction.manualCompactRequest
    if (!request) return
    if (this.sessions.get(s.meta.id) !== s) return
    if (this.transcriptStores.get(s.meta.id)?.degraded === true) return
    const compactInPlace = s.services.handle.compactInPlace
    if (!compactInPlace) return
    if (this.phaseOf(s) !== 'idle') return
    if (s.runtime.compaction.autoCompacting) return
    s.runtime.compaction.manualCompactRequest = undefined
    s.runtime.compaction.autoCompacting = true
    return this.trackAutoCompact(s, this.runInPlaceCompact(
      s, compactInPlace, s.runtime.usage.lastContextUsage?.totalTokens ?? 0, 'manual', undefined, request.instructions,
    )).then(() => undefined)
  }

  /** Set the live-only `compacting` flag and broadcast a session update on a
   *  real change. The single writer for the host-driven compaction paths:
   *  runInPlaceCompact (idle auto / idle manual / mid-turn) and
   *  compactDuringTurn's join window. Broadcasts only when the session is
   *  still in the live map (a session removed mid-compact has no listeners). */
  private setCompacting(s: Session, value: boolean | undefined): void {
    if (s.runtime.compaction.compacting === value) return
    s.runtime.compaction.compacting = value
    if (this.sessions.get(s.meta.id) === s) {
      this.broadcastGlobal({ kind: 'update', session: this.info(s) })
    }
  }

  /** The shared in-place compaction tail (auto AND manual, idle OR mid-turn):
   *  summarize the authoritative model history (or the capped ring-slice
   *  fallback), re-check identity + guards after the LLM round-trip, then the
   *  provider compact + the appended client-facing frames. Returns true only
   *  when compaction actually landed (the mid-turn loop uses the result to
   *  decide whether to retry). Compact is an APPEND, not a universe reset —
   *  see maybeAutoCompact's doc for the retain-history contract.
   *
   *  Sets `s.runtime.compaction.compacting` for the whole host work window
   *  (and clears it in finally) unless the caller already owns the flag — the
   *  mid-turn path sets it around its join wait so the WorkingBubble stays in
   *  "Recap…" without a false→true flicker between joining and starting. The
   *  idle paths (auto post-settle / pre-send, manual /compact) rely on this
   *  tail so the WorkingBubble stays mounted while the summary is produced
   *  after the turn already settled. Background precompute never sets it. */
  private async runInPlaceCompact(
    s: Session,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
    preTokens: number,
    trigger: 'auto' | 'manual',
    threshold?: number,
    focusInstructions?: string,
    opts?: { mode?: 'idle' | 'turn'; signal?: AbortSignal },
  ): Promise<boolean> {
    const turnMode = opts?.mode === 'turn'
    const ownsCompacting = s.runtime.compaction.compacting !== true
    if (ownsCompacting) this.setCompacting(s, true)
    try {
      return await this.runInPlaceCompactBody(
        s, compactInPlace, preTokens, trigger, threshold, focusInstructions, turnMode, opts?.signal,
      )
    } finally {
      if (ownsCompacting) this.setCompacting(s, undefined)
    }
  }

  private async runInPlaceCompactBody(
    s: Session,
    compactInPlace: NonNullable<ProviderSessionHandle['compactInPlace']>,
    preTokens: number,
    trigger: 'auto' | 'manual',
    threshold: number | undefined,
    focusInstructions: string | undefined,
    turnMode: boolean,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    // PreCompact BEFORE summarization (RS §13.3): exit-0 stdout shapes the
    // summary (merged custom instructions); exit-2 / decision:block aborts
    // here, before the LLM round. Both triggers ride this shared tail — the
    // pressure-gated auto path and the native /compact control action — so
    // the hook sees the real trigger and a block aborts either compact. The
    // hook payload carries the user's focus instructions (CLI parity), and
    // the summarizer receives them merged Ryt-style: user text first, hook
    // exit-0 stdout appended after.
    const pre = await this.preCompactDispatch(s, trigger, focusInstructions)
    if (pre.blockedBy !== undefined) return false
    // Authoritative input first: the provider's model history. An idle compact
    // reads the uncapped log replay (getCompactionInput — native), already
    // floored at the last compact; a mid-turn compact reads the LIVE in-memory
    // history (getLiveCompactionInput), which also carries live-only context
    // the replay omits. Both exclude sidechain internals (subagent RESULTS
    // remain as main-history tool_results), so ring eviction can never starve
    // the summarizer. Providers without these methods fall back to the capped
    // ring slice (ringSliceForCompact), preserving today's behavior.
    let span: SDKMessage[]
    let revision: number | undefined
    if (turnMode) {
      // Mid-turn compaction requires the live-history input and its revision
      // guard (native implements both); fail closed otherwise.
      revision = s.services.handle.getCompactionInputRevision?.()
      const liveInput = s.services.handle.getLiveCompactionInput?.()
      if (revision === undefined || liveInput === undefined) return false
      span = liveInput
    } else {
      span = s.services.handle.getCompactionInput?.() ?? this.ringSliceForCompact(s)
    }
    const mergedInstructions = mergeCompactInstructions(focusInstructions, pre.instructions)
    // Manual compacts carry no threshold: measure against the cached MEASURED
    // prompt tokens (never the priced total) for the tail-share check.
    const cachedUsage = this.getCachedContextUsage(s.meta.id) ?? s.runtime.usage.lastContextUsage
    const compactBudget = threshold ?? (cachedUsage ? compactPressureNumbers(cachedUsage).measured : preTokens)
    const reused = await this.consumePrecomputedSummary(s, {
      span,
      instructions: mergedInstructions,
      budget: compactBudget,
    })
    let summary: string
    let recentText: string | undefined
    if (reused) {
      summary = reused.summary
      recentText = reused.recentText
    } else {
      // Retain the newest whole messages within the keep budget as a verbatim
      // `<recent-context>` tail; summarize only the prefix before it so the
      // tail is not duplicated into the summary.
      const split = selectCompactTail(span, defaultConfig.nativeAutoCompactKeepTokens)
      const summaryInput = split.tailStart < span.length ? span.slice(0, split.tailStart) : span
      recentText = split.recentText
      summary = await this.summarizeMergedForCompact(s, summaryInput, signal, mergedInstructions)
    }
    if (!summary) return false
    // A user turn (or a load/clear/delete) can win the summarization window.
    // Idle compacts re-check identity + idle phase; mid-turn compacts re-check
    // identity, the turn signal, and that the live history did not move.
    if (this.sessions.get(s.meta.id) !== s) return false
    if (turnMode) {
      if (signal?.aborted) return false
      if (s.services.handle.getCompactionInputRevision?.() !== revision) return false
    } else if (this.phaseOf(s) !== 'idle') return false
    const uuid = randomUUID()
    // D8: one summary identity for both halves — the provider persists it on
    // the session/compact event (the reader synthesizes the disk summary with
    // it) and the live summary frame carries it, so a restart dedupes to one
    // card instead of appending the disk summary as a second copy.
    const summaryUuid = randomUUID()
    const timestamp = new Date().toISOString()
    await compactInPlace.call(s.services.handle, summary, {
      uuid,
      timestamp,
      summaryUuid,
      trigger,
      ...(recentText ? { recentText } : {}),
    })
    this.precomputeFailures.delete(s)
    // Append, not reset: the provider swapped its model history and appended
    // its durable marker; the ring, seq space and app sidecars keep the
    // pre-compact conversation, and the boundary + summary append normally.
    // Clearing the cached usage prevents a turn that settles without a fresh
    // usage payload from re-triggering on the stale pre-compact high.
    s.runtime.usage.lastContextUsage = undefined
    this.pushCompactFrames(s, summary, uuid, timestamp, preTokens, summaryUuid, trigger)
    // The cleared snapshot also carried the window/model the pump's mid-turn
    // assistant derivation needs (liteContextUsageFromAssistant returns null
    // without cached.maxTokens), so leaving it empty froze the ContextBar on
    // the pre-compact high until a later result/probe. Reconcile right away:
    // the provider answers with its post-compact priced total and native
    // marks measuredTotalTokens=0, so the measured-lens auto-compact gate
    // cannot re-trigger on that priced total; the bar refreshes and the
    // cached window returns for mid-turn assistant-frame updates.
    this.reconcileContextUsage(s)
    log.info(
      `[session ${s.meta.id}] ${trigger === 'manual' ? 'manual compact' : 'auto-compact'}: appended compact marker, history retained ` +
      `(pre_tokens=${preTokens}${threshold !== undefined ? `, threshold=${threshold}` : ''})`,
    )
    return true
  }

  /** Host-bound mid-turn compaction (native loop round boundary). Shares the
   *  in-place flow with the idle paths but runs while the turn is live: the
   *  loop awaits it with the shared history quiescent, so no idle-phase
   *  recheck applies — only session identity, the turn AbortSignal, and the
   *  live-history revision. Fail-open: every failure logs and returns false so
   *  the loop keeps its original error/flow. Serialized against idle compactions
   *  through autoCompacting/autoCompactOperations; shows the working bubble's
   *  "Recap…" state via `s.runtime.compaction.compacting` while the host work
   *  runs. */
  private async compactDuringTurn(
    id: string,
    req: {
      trigger: 'pressure' | 'context-overflow'
      signal: AbortSignal
      pressure?: { totalTokens: number; maxTokens: number; threshold: number; model: string }
    },
  ): Promise<boolean> {
    if (!defaultConfig.nativeAutoCompact) return false
    if (req.trigger === 'context-overflow' && defaultConfig.nativeAutoCompactOverflowRetries <= 0) return false
    if (req.signal.aborted) return false
    const s = this.sessions.get(id)
    if (!s) return false
    // Degraded fence (spec §10): no durable append is accepted here.
    if (this.transcriptStores.get(s.meta.id)?.degraded === true) return false
    const compactInPlace = s.services.handle.compactInPlace
    if (!compactInPlace) return false
    // Turn-mode compaction requires the live-history input and its revision
    // guard (native implements both); fail closed otherwise.
    if (!s.services.handle.getCompactionInputRevision || !s.services.handle.getLiveCompactionInput) return false
    const wasCompacting = s.runtime.compaction.compacting === true
    if (!wasCompacting) this.setCompacting(s, true)
    try {
      // Join any in-flight idle compaction instead of racing its history
      // splice. If it landed while we waited, the splice itself is the success
      // signal (an overflow retry continues from it, pressure re-measures next
      // round). Otherwise start our own compaction: an idle op may have skipped
      // precisely because this turn already made the session non-idle.
      if (s.runtime.compaction.autoCompacting) {
        const inFlight = this.autoCompactOperations.get(s)
        if (inFlight !== undefined) {
          try {
            await inFlight.promise
          } catch (err) {
            log.warn(`[session ${s.meta.id}] joined auto-compact failed:`, err)
          }
          if (req.signal.aborted || this.sessions.get(id) !== s) return false
          // The joined operation records its own outcome, so a splice that
          // landed before this join was requested still counts as success.
          if (inFlight.hasLanded()) return true
        }
        if (s.runtime.compaction.autoCompacting) return false
      }
      s.runtime.compaction.autoCompacting = true
      const preTokens = req.pressure?.totalTokens ?? s.runtime.usage.lastContextUsage?.totalTokens ?? 0
      const threshold = req.trigger === 'pressure' ? req.pressure?.threshold : undefined
      const operation = this.runInPlaceCompact(
        s, compactInPlace, preTokens, 'auto', threshold, undefined, { mode: 'turn', signal: req.signal },
      ).catch((err) => {
        log.warn(`[session ${s.meta.id}] in-turn compaction failed:`, err)
        return false
      })
      return await this.trackAutoCompact(s, operation)
    } finally {
      if (!wasCompacting) this.setCompacting(s, undefined)
    }
  }

  /** Fallback summarizer input for providers without an authoritative model
   *  history (getCompactionInput): the capped merged ring floored at the last
   *  compact boundary. D6 local floor — the ring RETAINS pre-compact history,
   *  so the summarizer must see only what the model still sees (the span after
   *  the last boundary, headed by the previous summary, which is part of the
   *  model's post-compact context). Local to the in-place path (auto AND manual
   *  share the retain semantics): the shared mergedHistoryForCompaction also
   *  feeds /handoff + plugin-compact (incl. claude), whose input must stay the
   *  full merged ring. Backward loop — repo lib is ES2022 (no
   *  Array.findLastIndex). */
  private ringSliceForCompact(s: Session): SDKMessage[] {
    const merged = this.mergedHistoryForCompaction(s)
    let lastBoundary = -1
    for (let i = merged.length - 1; i >= 0; i--) {
      const m = merged[i]
      if (m.type === 'system' && m.subtype === 'compact_boundary') { lastBoundary = i; break }
    }
    return lastBoundary >= 0 ? merged.slice(lastBoundary + 1) : merged
  }

  /** Push the client-facing half of an in-place compact (auto or manual): the
   *  synthetic `system/compact_boundary` divider followed by the user-role
   *  summary, APPENDED to the retained ring + seq space (no reset). Push-only —
   *  unlike `seedCompactSummary` this must NOT call `sendControlMessage`: the
   *  provider's `compactInPlace` already replaced its model history, so the
   *  summary is UI/ring content only. The boundary MUST precede the summary
   *  (the client derives `isCompactSummary` from the previous transcript item).
   *  `uuid` is the provider log's compact-event uuid so the frame and the
   *  durable boundary share an identity; `summaryUuid` is the summary's own
   *  identity, persisted on the same event so the disk-synthesized summary
   *  dedupes to this exact frame on restart (D8). `trigger` rides
   *  compact_metadata so a user-invoked /compact renders its own identity. */
  private pushCompactFrames(
    s: Session,
    summary: string,
    uuid: ReturnType<typeof randomUUID>,
    timestamp: string,
    preTokens: number,
    summaryUuid: ReturnType<typeof randomUUID>,
    trigger: 'auto' | 'manual',
  ): void {
    const boundary: SDKCompactBoundaryMessage = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid,
      session_id: s.meta.id,
      compact_metadata: {
        trigger,
        pre_tokens: preTokens,
      },
    }
    stampReceivedAt(boundary)
    pushBounded(s.runtime.transcript.history, boundary, this.historyCap)
    this.recordTranscriptFor(s.meta.id, boundary)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(boundary) } catch { /* dropped */ }
    }

    const seed: SDKUserMessage & { isCompactSummary: true } = {
      type: 'user',
      message: { role: 'user', content: summary },
      parent_tool_use_id: null,
      isSynthetic: true,
      isCompactSummary: true,
      shouldQuery: false,
      uuid: summaryUuid,
      session_id: s.meta.id,
    }
    stampReceivedAt(seed)
    pushBounded(s.runtime.transcript.history, seed, this.historyCap)
    this.recordTranscriptFor(s.meta.id, seed)
    for (const sub of s.runtime.channels.subscribers.values()) {
      try { sub.push(seed) } catch { /* dropped */ }
    }
    this.touchMeta(s)
    log.info(`[session ${s.meta.id}] ${trigger === 'manual' ? 'manual compact' : 'auto-compact'}: pushed compact frames at ${timestamp}`)
  }

  /** Put a live, idle session into dormant state to release its resources
   *  (SDK subprocess, pump task, WS subscriber queues, pending-permission
   *  map, git-broadcast timer, background-subagent watchers) WITHOUT deleting
   *  it. The on-disk metadata + transcript are kept, so `resume(id)` brings
   *  the session back. This is the user-facing "sleep" entry point — the
   *  reversible counterpart to `delete()` (which terminates + removes the
   *  store entry).
   *
   *  Reuses the private `unload()` dormant path verbatim; the only added
   *  logic is the idle guard. `phaseOf` returns `'working'` for `clearing`,
   *  `handoffAbort` (an in-flight /handoff summarize), `pendingTurns > 0`,
   *  `queueDepth > 0`, `pending.size > 0`, a live background-subagent
   *  watcher, and a running embedded terminal, so a single `!== 'idle'` check
   *  rejects every mid-turn race (in-flight turn, queued input, unanswered
   *  permission prompt, still-running async subagent, handoff summarize, live
   *  shell) — sleeping any of those would drop an in-flight assistant
   *  response, strand a permission awaiter, abandon a background subagent's
   *  completion watcher, or silently kill the user's shell (an ssh session
   *  is never silently killed by sleep — close the terminal first).
   *  Terminated sessions fail `requireLive` (410); already-dormant sessions
   *  aren't in the live map, so `requireLive` → `require` throws 404. */
  async sleep(id: string): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (this.phaseOf(s) !== 'idle') {
        // The parent turn may have already finished while a background
        // subagent — or the embedded terminal — is still running; blame the
        // real blocker, not the turn.
        const terminalRunning = this.terminals.get(id)?.running === true
        const hasBackgroundSubagent = this.backgroundSubagentCount(s) > 0
        throw new HttpError(
          409,
          terminalRunning
            ? `session ${id} has a running terminal — close it before sleeping`
            : hasBackgroundSubagent
              ? `session ${id} has a background subagent still running — wait for it to finish before sleeping`
              : `session ${id} is working — wait for the turn to finish before sleeping`,
        )
      }
      log.info(`[session ${id}] sleep: unloading to dormant (releasing SDK subprocess + subscribers)`)
      // Mark the session as deliberately-slept BEFORE unload persists it, so
      // the flag survives a server restart and the client can distinguish
      // this from a passive restart/crash dormant state (and skip auto-resume
      // paths). Cleared on the next spawn() (resume / fresh).
      this.patchMeta(s, { slept: true })
      await this.unload(id) // no opts => dormant, not terminated; keep store + transcript
      // Read the info off the (now-detached) session object directly rather
      // than this.get(id): `s` is the ground truth we just unloaded, and this
      // avoids a store lookup (and works even when no store is configured).
      return this.info(s)
    })
  }

  /** Switch the MAIN-THREAD agent (persona) on a live session. `name` must
   *  name an enabled AgentDefinitionStore entry; `null` clears the agent so
   *  the main thread runs plain.
   *
   *  Forwarded as `applyFlagSettings({ agent })` — the flag-settings layer,
   *  which probe-verified (CLI 2.1.270) applies the definition's system
   *  prompt, model AND tool restrictions to the main thread mid-session, and
   *  wins over the spawn-time `Options.agent`. The switch takes effect on the
   *  next turn; the in-flight one (if any) finishes under the old persona.
   *
   *  Four things worth knowing:
   *
   *  1. Unlike fastMode / effortLevel, this needs no post-spawn replay call.
   *     `agent` is a real `Options` field, so persisting it is what carries
   *     the persona forward — but each re-spawn builder still has to pass it
   *     through `effectiveStartAsAgent` itself (doResume, respawnFresh, fork,
   *     clear, respawnInPlace all do). Note respawnInPlace gets it via
   *     `createSession`'s top-level `agent` argument, NOT via
   *     `buildResumeOpts`, which carries no `agent` field.
   *  2. `null` means NO agent, not "revert to the create-time agent" —
   *     probe-verified: clearing the flag drops to the session's base model
   *     and full tool set rather than resurrecting `Options.agent`. Persisting
   *     `undefined` keeps re-spawns consistent with that.
   *  3. The store check here is not the only gate. `Options.agents` is
   *     injected once per spawn (injectAgentDefinitions) with no dynamic
   *     equivalent of setMcpServers, so a definition CREATED after this
   *     session spawned passes the store check but the live CLI can't resolve
   *     it — probe-verified, the CLI rejects with `Agent "x" not found`.
   *     Because applyFlagSettingAndPersist awaits the SDK before mutating,
   *     that surfaces as an error and `s.agent` is left alone; we never
   *     persist a persona the CLI didn't take. Such a definition becomes
   *     usable after the session re-spawns. Same caveat for an EDITED
   *     definition: the switch applies the spawn-time copy.
   *  4. For Claude, `s.model` is deliberately left alone even though the
   *     persona pins the model CLI-side: it is the base model a respawn starts
   *     from and clearing returns to. Native instead exposes the provider's
   *     next-turn effective model here through syncEffectiveSettings, while
   *     its durable session/agent snapshots retain the base independently.
   *     The ContextBar still reports the actual per-turn model.
   *
   *  No capability gate: `applyFlagSettings` on the handle is the only
   *  prerequisite (same as setMemorySettings). Deliberately NOT
   *  gated on `supportsAgents`, whose meaning is "can enumerate agents", not
   *  "can switch the main-thread one". */
  async setAgent(id: string, name: string | null): Promise<SessionInfo> {
    if (name != null) {
      const reason = agentUnusableReason(this.agentStore, name)
      if (reason) throw new HttpError(400, reason)
    }
    return this.applyFlagSettingAndPersist(
      id,
      { agent: name ?? null },
      'agent',
      { agent: name ?? undefined },
    )
  }

  /** Switch the session's model. `effort` is the optional reasoning level to
   *  land WITH the switch (the picker's model+effort commit): it is validated
   *  against the TARGET model's resolved levels BEFORE the provider is
   *  touched, so a bad level leaves the session unchanged; `null` clears any
   *  explicit level (the target model's default then applies); `undefined`
   *  keeps the existing clear-on-switch rule (a route change drops the old
   *  model's explicit effort). */
  async setModel(id: string, model?: string, effort?: ReasoningEffortId | null): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      // Resolve the control method OUTSIDE the retry: a provider without
      // model-switch support must 501 immediately, not after two attempts.
      const pickModel = this.requireHandleMethod<(model?: string) => Promise<void>>(
        s,
        'setModel',
        'model switching',
        'supportsModelSwitch',
      )
      if (effort !== undefined && effort !== null) {
        if (!isValidEffortId(effort)) {
          throw new HttpError(400, `invalid reasoning level id ${effort}`)
        }
        const target = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, model ?? s.meta.model)
        if (!target.reasoning.efforts.some(option => option.id === effort)) {
          throw new HttpError(400, `model ${model ?? s.meta.model ?? '(default)'} does not offer reasoning level ${effort}`)
        }
      }
      await pickModel(model)
      this.patchMeta(s, { model })
      this.syncEffectiveSettings(s)
      this.applyModelDerivedState(s)
      // Land the picked effort AFTER the switch: the provider's setModel has
      // already dropped the old model's explicit level, and this replay
      // records the picker's choice (null = back to the model default).
      if (effort !== undefined) {
        await this.requireHandleMethod<(settings: Record<string, unknown>) => Promise<void>>(
          s,
          'applyFlagSettings',
          'effort level',
          'supportsEffortLevel',
        )({ effortLevel: effort })
        this.patchMeta(s, { effortLevel: effort ?? undefined })
        this.syncEffectiveSettings(s)
      }
      return this.updateMeta(s, {})
    })
  }

  /** Project the session's resolved capability facts onto the SessionInfo
   *  fields the client chips read. The single writer: spawn, model switch and
   *  profile pin all call it.
   *
   *  Resolves against the SPAWN profile OBJECT, not a fresh config lookup: the
   *  provider holds that same object for the life of the handle
   *  (`NativeSession.profile` is a readonly snapshot), so this is the only way
   *  the chip and the wire gate cannot disagree. A config edit or a deferred
   *  profile pin replaces the config's profile objects — resolving those would
   *  advertise capabilities the running process does not have. Both land on
   *  the next respawn, which re-stamps `spawnProfile` (same rule as
   *  `auxTargetFor`: mirror the PROCESS, not the pin). */
  private applyCapabilityProjection(s: Session): void {
    const capabilities = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, s.meta.model)
    // Fresh arrays: SessionInfo's list is rewritten in place on switch and must
    // never alias the shared catalog/default array.
    s.runtime.capabilities.effortOptions = capabilities.reasoning.efforts.map(({ id, name }): EffortOption => ({ id, name }))
    s.runtime.capabilities.effortDefault = capabilities.reasoning.defaultEffort
    if (s.meta.effortLevel !== undefined && !capabilities.reasoning.efforts.some(effort => effort.id === s.meta.effortLevel)) {
      this.patchMeta(s, { effortLevel: undefined })
    }
    s.runtime.capabilities.thinkingSupported = capabilities.thinking
    s.runtime.capabilities.fastModeSupported = capabilities.fastMode
  }

  /** Refresh the state derived from `s.model` after it changes — the single
   *  writer shared by setModel (live switch) and setProfile (spawn-boundary
   *  pin) so the two refresh sets can't drift. Callers set `s.model` first;
   *  setModel additionally runs syncEffectiveSettings BEFORE this, which may
   *  resolve the model the CLI actually landed on. */
  private applyModelDerivedState(s: Session): void {
    // The route changed — re-resolve its declared capabilities against the
    // SPAWN profile. A switch between routes changes what the chip offers; a
    // declaration EDIT lands only on the next respawn (the spawn profile object
    // is stale until then, deliberately — see applyCapabilityProjection).
    this.applyCapabilityProjection(s)
    // The CLI's cached auto-compact threshold was computed for the OLD model's
    // window. resolveAutoCompactThreshold gates on the model name so a stale
    // entry can't leak into the bar, but drop it eagerly so the next turn
    // doesn't carry a dead object around.
    s.runtime.usage.lastSdkAutoCompact = undefined
  }

  /** Sessions whose spawn-time model settings DIFFER from the ones `next`
   *  produces — the honest "not applied yet" set.
   *
   *  Four deliberate choices:
   *  - compared per session on the model it actually sends, so a profile-wide
   *    declaration for a model no session uses is not "pending";
   *  - capabilities are compared RESOLVED (`sameCapabilities`), so declaring
   *    the catalog's own values (or saving an unrelated field) reports nothing;
   *  - context windows are compared as the per-route OVERRIDE. The effective
   *    window can also come from endpoint discovery, which is synchronous-only
   *    in the resolver; an added/changed override is still a real config
   *    difference the respawn must pick up, and both-absent means no change;
   *  - `s.spawnProfile` is the authority rather than a fresh config lookup: a
   *    deferred pin has already moved `profileId` while the process still runs
   *    the spawn-time profile object, which is exactly what the chips, the
   *    wire gate and the context bar resolve.
   *
   *  Pure read: no projection, no persist, no broadcast, no lock. */
  pendingSessionsOnProfile(profileId: string, next: ProviderProfile): string[] {
    const ids: string[] = []
    for (const s of this.sessions.values()) {
      if (this.isSessionDeleteTombstoned(s.meta.id)) continue
      if (s.meta.terminatedReason === 'deleted') continue
      if (s.runtime.capabilities.spawnProfile.id !== profileId) continue
      // A wire-protocol change alters the dialect of every request this session
      // sends: it must respawn to pick up the new adapter.
      if (profileProtocol(s.runtime.capabilities.spawnProfile) !== profileProtocol(next)) {
        ids.push(s.meta.id)
        continue
      }
      if (
        s.meta.model !== undefined &&
        s.runtime.capabilities.spawnProfile.modelContextWindows?.[s.meta.model] !== next.modelContextWindows?.[s.meta.model]
      ) {
        ids.push(s.meta.id)
        continue
      }
      // Output caps follow the same spawn-snapshot rule: the profile ceiling
      // or the running model's exact-id cap changed → this session needs a
      // respawn to pick it up (the global value is live and lands without one).
      if (s.runtime.capabilities.spawnProfile.maxOutputTokens !== next.maxOutputTokens) {
        ids.push(s.meta.id)
        continue
      }
      if (
        s.meta.model !== undefined &&
        s.runtime.capabilities.spawnProfile.modelMaxOutputTokens?.[s.meta.model] !== next.modelMaxOutputTokens?.[s.meta.model]
      ) {
        ids.push(s.meta.id)
        continue
      }
      const held = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, s.meta.model)
      const wanted = resolveModelCapabilities(next, s.meta.model)
      if (!sameCapabilities(held, wanted)) ids.push(s.meta.id)
    }
    return ids
  }

  /** Apply saved model settings by respawning the sessions that are behind.
   *
   *  Busy sessions get their OWN bucket instead of being counted as restarted:
   *  `restart()` returns early while a turn is in flight, and nothing queues a
   *  later attempt — reporting them as applied would be a lie the UI cannot
   *  repair. They stay pending until the user asks again. */
  async restartSessions(ids: readonly string[]): Promise<{
    restarted: string[]
    busy: string[]
    skipped: string[]
  }> {
    const restarted: string[] = []
    const busy: string[] = []
    const skipped: string[] = []
    for (const id of ids) {
      const s = this.sessions.get(id)
      if (!s || s.meta.terminatedReason === 'deleted' || this.isSessionDeleteTombstoned(id)) {
        skipped.push(id)
        continue
      }
      // The same pre-condition `restart()` checks under the op lock. A session
      // that becomes busy in between is caught there and changes nothing, so
      // the worst case is a stale "restarted" label, not a lost turn.
      if (s.runtime.turn.pendingTurns > 0 || s.services.handle.queueDepth > 0 || s.runtime.turn.clearing) {
        busy.push(id)
        continue
      }
      try {
        await this.restart(id)
        restarted.push(id)
      } catch {
        skipped.push(id)
      }
    }
    return { restarted, busy, skipped }
  }


  /** Pin a session to a provider profile. The pin and the profile's default
   *  model are SPAWN-BOUNDARY state: both land on session state and persist
   *  immediately, and (when apply==='now' and the session is idle) restart()
   *  respawns the Query under the new profile's env + model so the new
   *  credentials take effect immediately. `deferred` only persists — both
   *  apply on the next respawn. The nested restart re-enters the op lock.
   *
   *  Deliberately NO live setModel control request: the running CLI still
   *  holds the OLD profile's credentials, so a live switch would be validated
   *  against the old endpoint — a quota-exhausted (429) or cross-provider
   *  ("Model not found") refusal aborted the whole call BEFORE the restart
   *  that swaps credentials could run, blocking the very escape path this
   *  feature exists for (field-observed). respawnInPlace feeds
   *  `profile: effectiveProfileFor(s.profileId)` + `model: s.model` to
   *  createSession, so the respawn applies both without the old process. */
  async setProfile(id: string, profileId: string, apply: 'now' | 'deferred' = 'now'): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (s.meta.profileId === profileId) return this.info(s)
      const profile = findProfile(defaultConfig.profiles, profileId)
      if (!profile) throw new HttpError(400, `profile ${profileId} not found`)
      this.patchMeta(s, { profileId })
      // The pin carries the profile's default model: model ids are
      // provider-specific, so the old model is unservable under the new
      // endpoint. Same derived-field refresh setModel does after a successful
      // switch — minus syncEffectiveSettings, which would read the OLD
      // handle's effective settings back over the new model.
      this.patchMeta(s, { model: profileDefaultModel(profile) })
      this.applyModelDerivedState(s)
      this.updateMeta(s, {})
      if (apply === 'now') {
        await this.restart(id)
      }
      return this.info(s)
    })
  }

  /** Restart a live session's Query in-place, preserving the transcript
   *  (same id, `resume: id`). No-op (deferred) while a turn is in flight or a
   *  clear is already driving its own respawn. */
  async restart(id: string): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (s.runtime.turn.pendingTurns > 0 || s.services.handle.queueDepth > 0 || s.runtime.turn.clearing) {
        return this.info(s)
      }
      const resumeOpts = await this.buildResumeOpts(s)
      if (this.isSessionDeleteTombstoned(id) || this.sessions.get(id) !== s || s.meta.terminatedReason === 'deleted') {
        throw new HttpError(410, `session ${id} was deleted and cannot be restarted`)
      }
      await this.respawnInPlace(s, resumeOpts, 'restart')
      return this.info(s)
    })
  }

  /** Relocate a session's workspace (e.g. the project directory was moved).
   *  Dormant and between-process states only: a live Query's subprocess keeps
   *  its original cwd, so a genuinely running session must be slept first —
   *  otherwise metadata and the process silently disagree. A terminated
   *  zombie lingering in the live map is unloaded first so the dormant path
   *  owns the un-kill / re-arm-resume semantics. Clears stale spawn_failed / transcript_missing
   *  state (updating the cwd is how a user recovers from a gone workspace)
   *  and the git anchors (repoRoot / gitStartSha belong to the OLD tree; the
   *  next spawn recaptures them against the new cwd). Worktree isolation is
   *  cleared too (and the snapshot sidecar dropped) — an explicit cwd
   *  re-point invalidates everything anchored to the OLD tree; the
   *  `crw/<id>` branch itself is left behind. */
  async setCwd(id: string, cwd: string): Promise<SessionInfo> {
    // Under the op lock: a PATCH cwd that lands during a resume waits for the
    // resume to finish (and then hits the "running — sleep it first" 409
    // below, since the session is live by then) instead of racing spawn's
    // wholesale writeStore.
    return this.opLock.run(id, async () => {
      if (cwdMissing(cwd)) {
        throw new HttpError(400, workingDirMissingMsg(cwd))
      }
      const live = this.sessions.get(id)
      // Live relocation: a provider that can re-point its own cwd (native)
      // switches in place between turns, so the session keeps its context and
      // no sleep/resume round trip is needed. A turn in flight is refused (the
      // tools of that turn already read the old directory).
      if (live && live.runtime.turn.running && !live.meta.terminated && live.services.handle.setWorkingDirectory) {
        if (live.runtime.turn.pendingTurns > 0 || live.runtime.turn.turnActive === true) {
          throw new HttpError(409, `session ${id} is mid-turn — wait for it to finish, then change the workspace`)
        }
        try {
          await live.services.handle.setWorkingDirectory(cwd)
        } catch (err) {
          throw new HttpError(409, `cannot change the workspace: ${err instanceof Error ? err.message : String(err)}`)
        }
        // Git anchors and the worktree isolation belong to the OLD tree.
        this.patchMeta(live, {
          cwd,
          repoRoot: undefined,
          gitStartSha: undefined,
          worktree: undefined,
        })
        this.touchMeta(live)
        this.persist(live)
        this.store?.patch(id, { repoRoot: undefined, gitStartSha: undefined, worktree: undefined })
        void this.snapshotStore.remove(id)
        this.captureGitHead(live)
        const liveInfo = this.info(live)
        this.broadcastGlobal({ kind: 'update', session: liveInfo })
        return liveInfo
      }
      // The "sleep it first" 409 exists only because a live provider keeps the
      // cwd it was spawned with.
      if (live && live.runtime.turn.running) {
        throw new HttpError(
          409,
          `session ${id} is running — sleep it first, then change the workspace ` +
          `(a live CLI keeps the cwd it was spawned with)`,
        )
      }
      if (live) {
        // Terminated zombie lingering in the live map: drop it and relocate
        // through the dormant path below — one code path owns the un-kill /
        // re-arm-resume semantics (doResume re-spawns map-absent sessions;
        // an un-killed zombie left in the map would be returned as-is).
        void this.unload(id)
      }
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const meta = this.store.get(id)
      if (!meta) throw new HttpError(404, `session ${id} not found`)
      // Both reasons mean "the old path was wrong/missing". transcript_missing
      // is how the pre-id-scoped hasTranscript false-negative used to
      // permanently kill relocated sessions — a PATCH cwd is the user saying
      // "here is where the project lives now", so re-arm resume. The id-scoped
      // probe will authoritatively accept or refuse the transcript.
      const cleared =
        meta.terminatedReason === 'spawn_failed' ||
        meta.terminatedReason === 'transcript_missing'
      // Field-scoped patch (not a wholesale upsert of the snapshot above).
      const nextMeta = this.store.patch(id, {
        cwd,
        lastActivityAt: Date.now(),
        // Git anchors were captured against the OLD tree.
        repoRoot: undefined,
        gitStartSha: undefined,
        // The user re-pointed the session by hand — worktree isolation no
        // longer applies (and the recreate chain must not resurrect a
        // worktree at the new cwd's expense).
        worktree: undefined,
        ...(cleared
          ? { terminated: false, terminatedReason: undefined, error: undefined }
          : {}),
      })!
      // Stale shadow-repo meta points at the OLD cwd (resolveRepo reuses it
      // blindly) — drop it so the next capture re-resolves against the new
      // dir. This also drops the session's snapshot anchors deliberately.
      void this.snapshotStore.remove(id)
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  /** Replace a session's additional working directories (SDK
   *  `additionalDirectories` / CLI `--add-dir`): the extra roots the file tools
   *  and the permission broker treat as part of the workspace next to the main
   *  cwd. `value` is normalized like the spawn-time intent (absolute, deduped,
   *  `~` expanded, relative to the session cwd); an empty list clears them.
   *
   *  Dormant sessions: the meta is patched and the next resume picks it up. A
   *  live session whose provider can re-point its roots (native) switches in
   *  place between turns; a turn in flight, or a provider without the
   *  capability, answers 409. Under the op lock like setCwd. */
  async setAdditionalDirectories(id: string, value: unknown): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const live = this.sessions.get(id)
      const baseCwd = live?.meta.cwd ?? this.store?.get(id)?.cwd
      const dirs = normalizeAdditionalDirectories(baseCwd, value)
      if (live && live.runtime.turn.running && !live.meta.terminated) {
        if (!live.services.handle.setAdditionalDirectories) {
          throw new HttpError(
            409,
            `session ${id} is running — sleep it first, then change the additional directories ` +
            `(a live CLI keeps the directories it was spawned with)`,
          )
        }
        if (live.runtime.turn.pendingTurns > 0 || live.runtime.turn.turnActive === true) {
          throw new HttpError(409, `session ${id} is mid-turn — wait for it to finish, then change the additional directories`)
        }
        try {
          await live.services.handle.setAdditionalDirectories(dirs ?? [])
        } catch (err) {
          throw new HttpError(409, `cannot change the additional directories: ${err instanceof Error ? err.message : String(err)}`)
        }
        this.patchMeta(live, { additionalDirectories: dirs })
        this.touchMeta(live)
        this.persist(live)
        const liveInfo = this.info(live)
        this.broadcastGlobal({ kind: 'update', session: liveInfo })
        return liveInfo
      }
      if (live) void this.unload(id)
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const meta = this.store.get(id)
      if (!meta) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.store.patch(id, {
        additionalDirectories: dirs,
        lastActivityAt: Date.now(),
      })!
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  /** Rename a session. Accepts both live and dormant sessions (title is
   *  pure UI metadata — no SDK call needed). Empty string / whitespace
   *  clears the title so the UI falls back to the id prefix. Under the op
   *  lock: a rename during a resume waits for it, then applies to the
   *  freshly-spawned live session. */
  async rename(id: string, title: string): Promise<SessionInfo> {
    return this.opLock.run(id, () => {
      const trimmed = title.trim() || undefined
      const live = this.sessions.get(id)
      if (live) {
        this.patchMeta(live, { title: trimmed })
        this.touchMeta(live)
        this.persist(live)
        // Best-effort: mirror the manual title into the provider's on-disk
        // transcript so it survives an external `claude --resume` (which prefers
        // the transcript title over this app's metadata). Fire-and-forget — the
        // metadata rename is authoritative and must not block on a failed write.
        this.trackTitleWrite(id, () => this.persistTitleToTranscript(live.meta.provider, id, trimmed))
        return this.info(live)
      }
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const meta = this.store.get(id)
      if (!meta) throw new HttpError(404, `session ${id} not found`)
      // Field-scoped patch (not a wholesale upsert of the snapshot above).
      const nextMeta = this.store.patch(id, { title: trimmed, lastActivityAt: Date.now() })!
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      this.trackTitleWrite(id, () => this.persistTitleToTranscript(meta.provider, id, trimmed))
      return info
    })
  }

  /** Pin or unpin a session in the sidebar. Accepts both live and dormant
   *  sessions (pure UI metadata — no SDK call needed). Deliberately does NOT
   *  touch lastActivityAt: toggling a pin must not reorder the session by
   *  activity. Under the op lock so a pin during a resume applies to the
   *  freshly-spawned live session. */
  async setPinned(id: string, pinned: boolean): Promise<SessionInfo> {
    const value = pinned ? true : undefined
    return this.opLock.run(id, () => {
      const live = this.sessions.get(id)
      if (live) {
        return this.updateMeta(live, { pinned: value }, { touchActivity: false })
      }
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.store.patch(id, { pinned: value })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  /** Serialize transcript-title writes so permanent deletion can drain them
   *  before unlinking the main JSONL. */
  private trackTitleWrite(id: string, write: () => Promise<void>): void {
    if (this.isSessionDeleteTombstoned(id)) return
    const guardedWrite = () => this.isSessionDeleteTombstoned(id) ? Promise.resolve() : write()
    const previous = this.pendingTitleWrites.get(id)
    const next = previous ? previous.then(guardedWrite) : guardedWrite()
    this.pendingTitleWrites.set(id, next)
    void next.finally(() => {
      if (this.pendingTitleWrites.get(id) === next) this.pendingTitleWrites.delete(id)
    })
  }

  /** Best-effort durability: append a custom-title entry to the provider's
   *  on-disk transcript (Provider.renameSession / SDK renameSession) so a
   *  manual retitle survives a resume done outside this app. A blank title
   *  (title cleared) is intentionally NOT written — dropping the custom-title
   *  entry would clobber a transcript title the user may still want. Any
   *  failure is swallowed: the app-level metadata title remains the source of
   *  truth and the rename itself already succeeded. */
  private async persistTitleToTranscript(
    providerName: string | undefined,
    id: string,
    title: string | undefined,
  ): Promise<void> {
    if (!providerName || !title) return
    try {
      const provider = this.providers.get(providerName)
      // Same id-scoped probe as hasTranscript: omit `dir` so a title write
      // after a project move still finds the jsonl under the OLD encoding.
      await provider?.renameSession?.(id, title)
    } catch (err) {
      log.warn(`[session ${id}] renameSession (transcript title) failed; app title kept:`, err)
    }
  }

  async setPermissionMode(id: string, mode: SdkAgentPermissionMode): Promise<SessionInfo> {
    return this.opLock.run(id, () => this.doSetPermissionMode(id, mode))
  }

  private async doSetPermissionMode(id: string, mode: SdkAgentPermissionMode): Promise<SessionInfo> {
    const s = this.requireLive(id)
    // Local state is updated FIRST and unconditionally — it is the source of
    // truth for canUseTool and the UI, and guarantees the switch never fails
    // (including — bypassPermissions, which the SDK refuses mid-session).
    this.patchMeta(s, { permissionMode: mode })
    this.touchMeta(s)
    // The provider owns the actual base mode in its handle (incl.
    // acceptEdits/bypassPermissions), so it receives the mode as-is.
    // Any provider error is swallowed: local state already took effect, so
    // the switch never fails.
    // Lazy resolution keeps the sync 501/capability throw inside the awaited
    // try below, so a provider without this method still can't fail the switch.
    const setProviderMode = () =>
      this.requireHandleMethod<(mode: string) => Promise<void>>(
        s,
        'setPermissionMode',
        'permission mode switching',
        'supportsFineGrainedPermissions',
      )
    try {
      await setProviderMode()(mode)
    } catch (err) {
      // A previously-held 'auto' is left alone: the broker pipeline enforces
      // it locally, and releasing on an ambiguous error could strip a mode
      // that actually engaged.
      log.warn(
        `[session ${id}] provider setPermissionMode(${mode}) failed; ` +
        `mode kept locally and enforced via canUseTool:`,
        err,
      )
    }
    this.syncEffectiveSettings(s)
    this.persist(s)
    return this.info(s)
  }

  getHooks(id: string): { hooks: SessionHooksConfig; runs: HookRunRecord[] } {
    const s = this.sessions.get(id)
    if (s) return { hooks: s.meta.hooks ?? {}, runs: s.runtime.transcript.hookRuns.slice() }
    const meta = this.store?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    return { hooks: meta.hooks ?? {}, runs: [] }
  }

  async applyHooks(id: string, hooks: SessionHooksConfig): Promise<{ session: SessionInfo; hooks: SessionHooksConfig }> {
    const normalized = emptyHooksConfig(hooks) ? {} : hooks
    const session = await this.applyFlagSettingAndPersist(
      id,
      { hooks: toSdkHooksSettings(normalized) },
      'hooks',
      { hooks: normalized },
    )
    return { session, hooks: normalized }
  }

  async getDiagnostics(id: string): Promise<SessionCliDiagnostics> {
    const s = this.require(id)
    const logsDir = this.store ? join(this.store.getDir(), 'logs') : undefined
    const global = defaultConfig.cliDebug ?? false
    const perSession = s.meta.cliDebug
    const [stderrTail, debugLog] = await Promise.all([
      readStderrTail(logsDir, id),
      cliLogInfo(logsDir, id),
    ])
    return {
      cliDebug: { global, perSession, effective: perSession ?? global },
      stderrTail,
      debugLog,
    }
  }

  async setCliDebug(id: string, body: { cliDebug?: boolean | null }): Promise<{
    cliDebug: { global: boolean; perSession?: boolean; effective: boolean }
    note: string
  }> {
    return this.opLock.run(id, () => {
      const s = this.require(id)
      const v = body?.cliDebug
      if (v === undefined) throw new HttpError(400, 'cliDebug (boolean or null) is required')
      this.patchMeta(s, { cliDebug: v === null ? undefined : v })
      this.writeStore(s)
      const global = defaultConfig.cliDebug ?? false
      return {
        cliDebug: { global, perSession: s.meta.cliDebug, effective: s.meta.cliDebug ?? global },
        note: 'applies on the next session start',
      }
    })
  }

  /** Dev-only (`appdebug` client-debug): broadcast one DOM debug op to the
   *  connected browser tabs and await the first tab's answer. Throws when
   *  no tab is connected or the answer is an error / times out — the MCP
   *  tool's `guard` turns that into an `isError` text result. */
  clientDebugRequest(op: ClientDebugOp, params: Record<string, unknown>): Promise<unknown> {
    return this.clientDebugBroker.request(op, params)
  }

  /** Dev-only (`appdebug` client-debug): the answer route's entry — resolve
   *  a pending request by id. False for an unknown / already-answered id
   *  (the first-answer-wins race's losing tab). */
  resolveClientDebug(id: string, answer: ClientDebugAnswer): boolean {
    return this.clientDebugBroker.resolve(id, answer)
  }

  /** Dev-only (`appdebug`): plain-JSON overview of every session — live ones
   *  from their in-memory state, the rest (hibernated, from the store) with
   *  zeroed counters. */
  debugSessions(): DebugSessionSummary[] {
    const out: DebugSessionSummary[] = []
    for (const info of this.list()) {
      const s = this.sessions.get(info.id)
      out.push({
        ...debugSummaryFromInfo(info),
        pendingTurns: s?.runtime.turn.pendingTurns ?? 0,
        pendingPermissions: this.permBroker.pendingCount(s),
        queuedInputs: s ? countQueuedUserTurns(s.runtime.transcript.history) : 0,
        firstPartyErrors: s?.runtime.capabilities.firstPartyErrors,
      })
    }
    return out
  }

  /** Dev-only (`appdebug`): deep-dive one session. Reads internals that no
   *  other public surface exposes (withdrawnUuids, promptUuids, the task
   *  table) but projects the history ring to routing metadata only.
   *
   *  Resolves live OR dormant: `this.get(id)` is the public live-or-meta
   *  resolver (it throws 404 for an unknown id), while `this.require(id)`
   *  only ever resolves LIVE sessions and would 404 a store-backed one. The
   *  in-memory collections are empty for a dormant session and the four
   *  live-only sections are null — see the detail type. */
  async debugSession(id: string, historyLimit = 30): Promise<DebugSessionDetail> {
    const info = this.get(id)
    const s = this.sessions.get(id)
    // Capture the cached lens BEFORE the live round-trip: a busy subprocess
    // can stall contextUsageOrNull for seconds mid-turn, and sampling the
    // pump cache after that await could pair the OLD live reading with the
    // NEWER cached snapshot (or vice versa) — a mismatch flag computed from
    // two different instants. Both lenses must be sampled at call start.
    const cachedContextUsage = this.getCachedContextUsage(id)
    const contextUsageLive = s ? await this.contextUsageOrNull(id) : null
    return {
      ...debugSummaryFromInfo(info),
      pendingTurns: s?.runtime.turn.pendingTurns ?? 0,
      pendingPermissions: this.permBroker.pendingCount(s),
      queuedInputs: s ? countQueuedUserTurns(s.runtime.transcript.history) : 0,
      firstPartyErrors: s?.runtime.capabilities.firstPartyErrors,
      historyTail: (() => {
        if (!s) return []
        const limit = Math.max(0, historyLimit)
        // slice(-0) is slice(0) — the WHOLE array — so guard the empty case
        // rather than negating a zero.
        const tail = limit === 0 ? [] : this.mergedHistory(s).slice(-limit)
        return tail.map(projectHistoryFrame)
      })(),
      withdrawnUuids: s ? [...s.runtime.dispatch.withdrawnUuids] : [],
      steeredInFlight: s ? [...s.runtime.dispatch.steeredInFlight.keys()] : [],
      promptUuids: (s?.runtime.dispatch.promptUuids ?? []).map((e) => ({ u: e.u, v: e.v })),
      tasks: (s ? [...s.runtime.tasks.tasks.values()] : []).map((t) => ({
        taskId: t.taskId,
        taskType: t.taskType,
        status: t.status,
        isBackgrounded: t.isBackgrounded,
        lastToolName: t.lastToolName,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
      })),
      // Live-only: all three need a running Query / a live Session, and none
      // of them is worth widening an existing endpoint's behavior for.
      cli: s ? await this.getDiagnostics(id) : null,
      toolServers: s ? this.toolServerStatus(id) : null,
      contextUsage: contextUsageLive,
      cachedContextUsage,
      contextUsageMismatch: debugContextUsageMismatch(cachedContextUsage, contextUsageLive),
    }
  }

  /** `contextUsage()` calls requireLive() and throws for a dormant or
   *  terminated session. Inspecting one is normal, so the debug snapshot
   *  reports null instead of failing the whole call. */
  private async contextUsageOrNull(id: string): Promise<unknown | null> {
    try {
      return await this.contextUsage(id)
    } catch (e) {
      if (e instanceof HttpError) {
        log.debug(`[session ${id}] contextUsage unavailable: ${e.message}`)
        return null
      }
      throw e
    }
  }

  /** Shared implementation for the "forward a flag to the SDK via
   *  applyFlagSettings, then record the intent locally" pattern shared by
   *  ~10 session setters (setFastMode, setEffortLevel,
   *  setMemorySettings, togglePlugin, applyHooks).
   *  Each setter differs only in: which flags to send, the action label
   *  (for capability gating + error messages), an optional capability, and
   *  the meta patch (or meta-mutating callback) recorded once the SDK call
   *  succeeds. Centralizing this collapsed ~10 near-identical 15-25 line
   *  methods to a few lines each and removes the risk of one of them drifting
   *  (e.g. forgetting `lastActivityAt` or `persist`). */
  private async applyFlagSettingAndPersist(
    id: string,
    flags: Record<string, unknown>,
    action: string,
    mutate: SessionMetaPatch | ((s: Session) => SessionMetaPatch | void),
    capability?: keyof ProviderCapabilities,
    validate?: (s: Session) => void,
  ): Promise<SessionInfo> {
    // The op lock is taken HERE (not in each caller): this helper is the sole
    // persist path of every setter that delegates to it — see opLock.
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      validate?.(s)
      await this.requireHandleMethod<(settings: Record<string, unknown>) => Promise<void>>(
        s,
        'applyFlagSettings',
        action,
        capability,
      )(flags)
      const patch = typeof mutate === 'function' ? mutate(s) : mutate
      if (patch) this.patchMeta(s, patch)
      this.syncEffectiveSettings(s)
      this.touchMeta(s)
      this.persist(s)
      return this.info(s)
    })
  }

  /** Toggle fast mode for a session. Forwards the intent to the SDK via
   *  applyFlagSettings({ fastMode }) and records it locally so it survives
   *  resume/restart (re-applied on respawn). The SDK reports the actual
   *  runtime state (off/cooldown/on) back through messages, which the pump
   *  parses into s.fastModeState — so we do NOT optimistically set the
   *  runtime state here. */
  async setFastMode(id: string, enabled: boolean): Promise<SessionInfo> {
    return this.applyFlagSettingAndPersist(
      id,
      { fastMode: enabled },
      'fast mode',
      { fastMode: enabled },
      'supportsFastMode',
    )
  }

  /** Set per-session auto-memory settings (enable / directory / auto-dream).
   *  Forwards the intent to the SDK via applyFlagSettings — a `null` value
   *  clears the key back to its project/SDK default — and records it locally
   *  so it survives resume/restart (re-applied on respawn). Only the keys
   *  present in `partial` are touched; when the last key is cleared the
   *  whole `memory` object becomes undefined ("never pinned"). The SDK
   *  silently ignores autoMemoryDirectory when projectSettings pins it —
   *  no error surfaces here. */
  async setMemorySettings(id: string, partial: MemorySettingsPartial): Promise<SessionInfo> {
    const flags = this.memoryFlagsOf(partial)
    if (Object.keys(flags).length === 0) return this.info(this.requireLive(id))
    return this.applyFlagSettingAndPersist(id, flags, 'memory settings', (s) => this.mirrorMemorySettings(s, partial))
  }

  /** Read-only memory audit for the session Settings panel: the MEMORY.md
   *  stats plus one entry per topic file under the writable own root and the
   *  plugin-provided read-only store. Unknown ids 404 through `require`; a
   *  dormant session (no live handle) or a provider without a host-managed
   *  store answers `available:false` — this NEVER creates or writes a store. */
  async getMemoryStore(id: string): Promise<MemoryStoreResponse> {
    const s = this.require(id)
    const handle = s.services.handle as ProviderSessionHandle | undefined
    if (!handle) return { available: false, reason: 'dormant' }
    if (!handle.getMemoryStore) return { available: false, reason: 'unsupported' }
    const store = await handle.getMemoryStore()
    // Roots never settled (a rejected seed) — the live session has no store to
    // describe yet; the panel shows the resume/unsupported hint, not a list.
    if (!store) return { available: false, reason: 'dormant' }
    return { available: true, ...store }
  }

  /** Read-only ONE-file audit read. Null = absent file or no audit surface. */
  async readMemoryFile(id: string, source: 'own' | string, name: string): Promise<MemoryFileResponse | null> {
    const s = this.require(id)
    const handle = s.services.handle as ProviderSessionHandle | undefined
    const file = await handle?.readMemoryFileAudit?.(source, name)
    if (!file) return null
    return { source, name, ...file }
  }

  /** Normalise the memory keys for the flag layer: only present keys ride,
   *  null clears, and the directory is trimmed / whitespace-only normalised
   *  to null (a literal " " dir would otherwise reach the SDK while the UI
   *  shows "not set"). */
  private memoryFlagsOf(partial: MemorySettingsPartial): Record<string, boolean | string | null> {
    const flags: Record<string, boolean | string | null> = {}
    if ('autoMemoryEnabled' in partial) flags.autoMemoryEnabled = partial.autoMemoryEnabled ?? null
    if ('autoDreamEnabled' in partial) flags.autoDreamEnabled = partial.autoDreamEnabled ?? null
    if ('autoMemoryDirectory' in partial) {
      flags.autoMemoryDirectory = (partial.autoMemoryDirectory ?? '').trim() || null
    }
    return flags
  }

  /** Mirror a memory partial onto the session record and re-resolve the
   *  broker's containment roots so the exemption tracks the new ownDir
   *  (native only; a claude session keeps memoryRoots undefined). Shared by
   *  both settings doors so the live core, the persisted meta and the broker
   *  roots never diverge. */
  private mirrorMemorySettings(s: Session, partial: MemorySettingsPartial): void {
    const next: SessionMemorySettings = { ...(s.meta.memory ?? {}) }
    for (const [key, value] of Object.entries(partial)) {
      const k = key as keyof SessionMemorySettings
      if (value == null || (k === 'autoMemoryDirectory' && !String(value).trim())) delete next[k]
      else if (k === 'autoMemoryDirectory') next[k] = String(value).trim()
      else next[k] = value as boolean
    }
    this.patchMeta(s, { memory: Object.keys(next).length > 0 ? next : undefined })
    this.refreshMemoryRoots(s)
  }

  /** Resolve the host auto-memory containment roots for the permission broker
   *  (`Session.memoryRoots`). Capability-gated on `hostAutoMemoryStore` (native):
   *  a provider that manages its own memory in the CLI config dir (claude) keeps
   *  this undefined, so the broker's root-scoped exemption is inert for it.
   *  Runtime-derived (never persisted) — called at spawn and whenever the memory
   *  directory setting changes.
   *
   *  These are the LEXICAL roots: they carry the session-log read root and mark
   *  the session native for the broker. The broker's write/read exemption does
   *  NOT trust the lexical own/claude here — it additionally requires the core's
   *  realpath-validated resolve to have settled (`handle.getAutoMemoryRoots`) and
   *  exempts against THOSE roots, so a symlinked override the core's write-
   *  isolation guard rejected never grants a silent allowance (see the broker).
   *
   *  Fail-closed: a cwd-less session, a provider without the capability, or an
   *  override that fails lexical validation (inside an external store, raw
   *  `..` segments) leaves the roots undefined → no exemption, every memory tool
   *  call prompts. The override is independently rejected by the native port's
   *  realpath resolve at settings time; this guard keeps a bad create-body /
   *  persisted intent from crashing the spawn or granting access. */
  private refreshMemoryRoots(s: Session): void {
    if (!s.meta.cwd || !this.store) {
      s.runtime.capabilities.memoryRoots = undefined
      return
    }
    try {
      if (!this.providers.get(s.meta.provider).capabilities.hostAutoMemoryStore) {
        s.runtime.capabilities.memoryRoots = undefined
        return
      }
      s.runtime.capabilities.memoryRoots = resolveMemoryRoots(s.meta.cwd, this.store.getDir(), s.meta.memory?.autoMemoryDirectory)
    } catch (err) {
      s.runtime.capabilities.memoryRoots = undefined
      log.warn(`[session ${s.meta.id}] auto-memory roots unavailable: ${err instanceof Error ? err.message : String(err)}`)
    }
  }


  /** Set per-session UI prefs (pinned-header + auto-recap overrides). Unlike
   *  setFastMode / setEffortLevel these are PURE UI prefs — no
   *  applyFlagSettings round-trip to the SDK. A value of `undefined` clears
   *  the override so the session re-inherits the global default; a boolean
   *  pins it. Persisted so it survives resume / fork / reload. */
  async setPrefs(
    id: string,
    partial: {
      showPinnedUserMessage?: boolean | undefined
      autoRecap?: boolean | undefined
      transcriptDetail?: TranscriptDetailMode | undefined
    },
  ): Promise<SessionInfo> {
    return this.opLock.run(id, () => {
      const s = this.requireLive(id)
      const patch: SessionMetaPatch = {}
      if ('showPinnedUserMessage' in partial) {
        patch.showPinnedUserMessage = partial.showPinnedUserMessage
      }
      if ('autoRecap' in partial) {
        patch.autoRecap = partial.autoRecap
      }
      if ('transcriptDetail' in partial) {
        patch.transcriptDetail = partial.transcriptDetail
      }
      return this.updateMeta(s, patch)
    })
  }

  /** Per-session override for the first-party `git-tools` git MCP server
   *  (legacy route — forwards to the generalized setFirstPartyTool, which is
   *  immediate on live sessions). `enabled: null` clears the override so the
   *  session re-inherits the global default. */
  async setAppTools(id: string, enabled: boolean | null): Promise<SessionInfo> {
    return this.setFirstPartyTool(id, APP_TOOLS_SERVER_NAME, enabled)
  }

  /** Set the reasoning effort level for the current model, or null to clear
   *  the explicit choice back to the model default. Validated against the
   *  model's resolved reasoning levels; forwards to the provider through
   *  applyFlagSettings({ effortLevel }) and records it locally so it survives
   *  resume/restart. */
  async setEffortLevel(id: string, level: ReasoningEffortId | null): Promise<SessionInfo> {
    return this.applyFlagSettingAndPersist(
      id,
      { effortLevel: level ?? null },
      'effort level',
      { effortLevel: level ?? undefined },
      'supportsEffortLevel',
      (s) => {
        if (level === null) return
        if (!isValidEffortId(level)) {
          throw new HttpError(400, `invalid reasoning level id ${level}`)
        }
        const caps = resolveModelCapabilities(s.runtime.capabilities.spawnProfile, s.meta.model)
        if (!caps.reasoning.efforts.some(effort => effort.id === level)) {
          throw new HttpError(400, `model ${s.meta.model ?? '(default)'} does not offer reasoning level ${level}`)
        }
      },
    )
  }

  /** Change extended thinking on a LIVE session. Unlike effort (a Settings
   *  key applied via applyFlagSettings), thinking has NO Settings key — the
   *  SDK's only runtime path is the deprecated-but-functional
   *  Query.setMaxThinkingTokens. The ThinkingSetting → token mapping:
   *    - adaptive  → null (clears any explicit budget; model decides)
   *    - disabled  → 0
   *    - enabled N → N
   *    - enabled (no budget) → not expressible via setMaxThinkingTokens;
   *      rejected with a 400 so the client only offers the Auto/Off/budget
   *      triple. The SDK-side effect survives respawn via Options.thinking
   *      (session.thinking is re-applied at spawn), so the deprecated path is
   *      only needed for the LIVE switch.
   *  `display` (the SDK's thinkingDisplay param) is forwarded alongside the
   *  tokens: 'summarized' | 'omitted' | 'highlights' replaces the display
   *  mode, null clears back to the API default, and an ABSENT display maps
   *  to undefined — the SDK's "keep the session-start mode" — so a
   *  type/budget change (or an off→on re-enable, where the disabled variant
   *  has already dropped the display) never silently resets the spawn-time
   *  display choice. Clearing is therefore EXPLICIT: `opts.clearDisplay`
   *  (sent by the client's "reasoning: default" item). `disabled` carries no
   *  display either way (SDK ThinkingDisabled omits the field). 'highlights'
   *  is SDK 0.3.295+ — the CLI errors when the API rejects it (non-
   *  first-party providers, experimental betas off, Claude 3), which
   *  surfaces to the caller as a rejected promise / 4xx.
   *
   *  Known partial-apply edge (documented SDK semantics, not guarded): when a
   *  request combines a budget with display 'highlights' and the API rejects
   *  the display, the SDK still applies maxThinkingTokens ("maxThinkingTokens
   *  still applies when the request has it") — so the awaited rejection here
   *  leaves the CLI at the NEW budget while this method throws before
   *  persisting, and the client's rollback shows the OLD setting. The
   *  divergence self-heals on the user's next thinking change or respawn
   *  (spawn re-applies from meta); reconciling it automatically would require
   *  distinguishing display rejections from other errors by message text. */
  async setThinking(id: string, setting: ThinkingSetting, opts?: { clearDisplay?: boolean }): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const s = this.requireLive(id)
      if (setting.type === 'enabled' && (setting.budgetTokens == null || setting.budgetTokens <= 0)) {
        throw new HttpError(400, "thinking 'enabled' requires a positive budgetTokens for a live switch")
      }
      const tokens = setting.type === 'adaptive' ? null
        : setting.type === 'disabled' ? 0
        : (setting.budgetTokens as number)
      const display = setting.type === 'disabled'
        ? undefined
        : opts?.clearDisplay ? null : setting.display
      await this.requireHandleMethod<(tokens: number | null, display?: 'summarized' | 'omitted' | 'highlights' | null) => Promise<void>>(
        s,
        'setMaxThinkingTokens',
        'thinking config',
        'supportsThinkingControl',
      )(tokens, display)
      return this.updateMeta(s, { thinking: setting })
    })
  }

  /** Set or clear the per-session task budget (Options.taskBudget). Pure
   *  spawn-time intent — the SDK has no Settings key and no control method
   *  for it, so unlike setEffortLevel/setThinking there is deliberately NO
   *  SDK round-trip here: the value lands on the session/meta + store and
   *  reaches the subprocess on the next spawn (resume / fork / respawn).
   *  Dormant sessions are first-class targets (their next spawn is exactly
   *  the one the edit is for — same two-tier semantics as rename(): live
   *  session write, else a field-scoped store patch). */
  async setTaskBudget(id: string, value: { total: number } | undefined): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const live = this.sessions.get(id)
      if (live) {
        return this.updateMeta(live, { taskBudget: value })
      }
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.store.patch(id, { taskBudget: value, lastActivityAt: Date.now() })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      return info
    })
  }

  /** Toggle one opaque contribution token for a session.
   *  1. LIVE — applyFlagSettings({ enabledPlugins: { key: enabled } }) flips
   *     the source in the running provider.
   *  2. MATERIALIZED (opts.materialize) — record the post-toggle spawn set onto
   *     the session's enabledPlugins subset so the client gets a durable
   *     per-session truth source. `undefined` = the global enabled list,
   *     an explicit array = the pinned subset. A content no-op never pins.
   *  The registry only contains globally enabled sources, so a per-session
   *  enable cannot resurrect one the user disabled globally. */
  async togglePlugin(id: string, pluginName: string, enabled: boolean, opts?: { materialize?: boolean }): Promise<SessionInfo> {
    this.assertRebuildAdmission(id)
    if (opts?.materialize) {
      const s = this.requireLive(id)
      const base = s.meta.enabledPlugins !== undefined
        ? [...s.meta.enabledPlugins]
        : this.contributionRegistry.selectionTokens()
      // A content no-op must not pin: an unpinned session follows the global
      // list, and freezing it to the toggle-time set would cut it off from
      // future global changes.
      if (base.includes(pluginName) !== enabled) {
        const next = enabled ? [...base, pluginName] : base.filter((key) => key !== pluginName)
        return this.setContributionSelection(id, next)
      }
    }
    const info = await this.applyFlagSettingAndPersist(
      id,
      { enabledPlugins: { [pluginName]: enabled } },
      'plugins',
      () => {},
      'supportsPlugins',
    )
    // A plugin toggle mutates the slash surface; native commits the catalog
    // but does not broadcast it, so re-read and broadcast best-effort.
    try {
      this.broadcastCommandsChanged(id, (await this.supportedCommands(id)) as unknown[])
    } catch (err) {
      log.warn(`[session ${id}] plugin toggle applied; commands-changed broadcast failed:`, err)
    }
    return info
  }

  /** A contribution source was registered/disposed (or its payload changed).
   *  Coalesce bursts — a plugin activation registers one source per enabled
   *  bundle — and reload every live session once. Dormant sessions read the
   *  fresh registry on their next spawn. */
  onContributionSourcesChanged(sourceIds: readonly string[]): void {
    for (const id of sourceIds) this.pendingContributionSourceIds.add(id)
    if (this.contributionReloadTimer !== undefined) return
    this.contributionReloadTimer = setTimeout(() => {
      this.contributionReloadTimer = undefined
      const pending = [...this.pendingContributionSourceIds]
      this.pendingContributionSourceIds.clear()
      if (pending.length > 0) void this.reloadContributionSources()
    }, 250)
    this.contributionReloadTimer.unref?.()
  }

  private async reloadContributionSources(): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (!s.services.handle) continue
      try {
        const result = await this.reloadPlugins(s.meta.id)
        const commands = (result as { skills?: unknown } | undefined)?.skills
        if (Array.isArray(commands)) this.broadcastCommandsChanged(s.meta.id, commands)
      } catch (err) {
        log.warn(`[session ${s.meta.id}] contribution source reload failed:`, err)
      }
    }
  }

  /** The shared session-contribution registry (outgoing mentions read the
   *  catalog from the same instance plugins register into). */
  getContributionRegistry(): ContributionRegistry {
    return this.contributionRegistry
  }

  /** Skills contributed by the session's sources. Best-effort: a broken source
   *  yields no contributed skills rather than failing the skill-policy path. */
  async listContributionSkills(id: string): Promise<SkillRecord[]> {
    this.get(id) // 404 for unknown sessions
    const meta = this.sessions.get(id)?.meta ?? this.store?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    return this.contributionSkillsFor(meta)
  }

  private async contributionSkillsFor(meta: SessionMeta): Promise<SkillRecord[]> {
    try {
      const snapshot = await this.contributionRegistry.snapshot({
        sessionId: meta.id,
        cwd: meta.cwd ?? '',
        providerId: meta.provider ?? this.defaultProvider,
        ...(meta.enabledPlugins !== undefined ? { selection: meta.enabledPlugins } : {}),
      })
      return snapshot.skills
    } catch (err) {
      log.warn(`[session ${meta.id}] contribution skill snapshot failed:`, err)
      return []
    }
  }

  /** Replace a session's opaque contribution-source selection. `undefined`
   *  means "follow the global enabled set"; an explicit list narrows it. The
   *  live provider flag is driven by a diff against the current effective set,
   *  so the native session's own `enabledPlugins` field stays in lockstep.
   *  Dormant sessions persist the field directly. */
  async setContributionSelection(id: string, tokens: string[] | undefined): Promise<SessionInfo> {
    this.assertRebuildAdmission(id)
    const all = new Set(this.contributionRegistry.selectionTokens())
    const deduped = tokens === undefined
      ? undefined
      : [...new Set(tokens.filter((token): token is string => typeof token === 'string' && token.length > 0))].sort()
    const normalised = deduped !== undefined &&
      deduped.length === all.size &&
      deduped.every((token) => all.has(token))
      ? undefined
      : deduped
    const live = this.sessions.get(id)
    if (!live) {
      if (!this.store) throw new HttpError(404, `session ${id} not found`)
      const nextMeta = this.store.patch(id, { enabledPlugins: normalised, lastActivityAt: Date.now() })
      if (!nextMeta) throw new HttpError(404, `session ${id} not found`)
      const info = this.infoFromMeta(nextMeta)
      this.broadcastGlobal({ kind: 'update', session: info })
      return info
    }
    const effectiveNext = normalised ?? [...all]
    const nextSet = new Set(effectiveNext)
    const currentSet = new Set(live.meta.enabledPlugins ?? [...all])
    const flags: Record<string, boolean> = {}
    for (const key of new Set([...all, ...currentSet, ...nextSet])) flags[key] = nextSet.has(key)
    const info = await this.applyFlagSettingAndPersist(
      id,
      { enabledPlugins: flags },
      'plugins',
      { enabledPlugins: normalised },
      'supportsPlugins',
    )
    try {
      this.broadcastCommandsChanged(id, (await this.supportedCommands(id)) as unknown[])
    } catch (err) {
      log.warn(`[session ${id}] contribution selection applied; commands-changed broadcast failed:`, err)
    }
    return info
  }

  /** Run a delegated SDK control request and log how long it took.
   *
   *  These methods (supportedModels/Commands/Agents, mcpServerStatus,
   *  getContextUsage) all forward to the CLI subprocess over the in-band
   *  control channel. supportedModels/Commands/Agents await the one-time
   *  init handshake; the others await a fresh control_response. On proxy
   *  backends the init handshake can stall, and a busy/wedged subprocess
   *  can delay control_response — either way the call (and the HTTP
   *  request behind it) hangs with no SDK-side timeout. We don't time it
   *  out here (callers/UI handle that), but we DO measure every call so a
   *  slow init window or wedged subprocess is visible in the logs and can
   *  be correlated with a recent spawn / auto-resume. */
  private async timeSdkControl<T>(id: string, label: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    try {
      const result = await fn()
      const ms = Date.now() - startedAt
      // Only the slow ones are interesting — a healthy control round-trip
      // is single-digit ms. Warn above 1s so the noise floor stays low.
      if (ms >= 1000) {
        log.warn(`[session ${id}] SDK ${label} resolved in ${ms}ms (slow — check init handshake / subprocess)`)
      } else {
        log.debug(`[session ${id}] SDK ${label} resolved in ${ms}ms`)
      }
      return result
    } catch (err) {
      log.error(`[session ${id}] SDK ${label} rejected after ${Date.now() - startedAt}ms:`, err)
      // Same semantic wrap as requireHandleMethod: a plain SDK failure becomes
      // a 502 naming the action; HttpErrors pass through untouched (so the
      // wrap in requireHandleMethod is never doubled).
      throw controlHttpError(label, err)
    } finally {
      // Record ALL outcomes — the wedged-subprocess / init-stall failures
      // this wrapper exists to make visible must land in the histogram too.
      metrics.observe('sdk_control_ms', Date.now() - startedAt, { op: label })
    }
  }

  async supportedModels(id: string): Promise<ModelInfo[]> {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(s, 'supportedModels', 'supported models')
    const raw = (await this.timeSdkControl(id, 'supportedModels', fn)) as SdkModelInfo[]
    return raw
      .filter((m) => typeof m.value === 'string' && m.value.trim().length > 0)
      .map((m) => ({
        id: m.value,
        display_name: m.displayName,
        description: m.description,
        supports_fast_mode: m.supportsFastMode,
        supports_effort: m.supportsEffort,
        supported_effort_levels: m.supportedEffortLevels,
      }))
  }

  async supportedCommands(id: string) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'supportedCommands',
      'supported commands',
      'supportsCommands',
    )
    return this.timeSdkControl(id, 'supportedCommands', fn)
  }

  async supportedAgents(id: string) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'supportedAgents',
      'supported agents',
      'supportsAgents',
    )
    return this.timeSdkControl(id, 'supportedAgents', fn)
  }

  // --- MCP server management — delegated to SessionMcpManager. Thin
  // proxies so routes and other callers see no change (session-manager-mcp.ts
  // owns the implementations). ---

  async mcpServerStatus(id: string) {
    return this.mcp.mcpServerStatus(id)
  }

  async readMcpAppResource(id: string, serverName: string, uri: string): Promise<unknown> {
    return this.mcp.readMcpAppResource(id, serverName, uri)
  }

  async reconnectMcpServer(id: string, serverName: string): Promise<void> {
    return this.mcp.reconnectMcpServer(id, serverName)
  }

  /** Best-effort reconnect of one managed connector MCP server on every live
   *  session (after an authorization or retry flips it to connected). Sessions
   *  that do not mount it simply fail the reconnect and are skipped. */
  async reconnectManagedMcpServer(serverName: string): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      if (!s.runtime.turn.running || !s.services.handle) continue
      try {
        await this.mcp.reconnectMcpServer(s.meta.id, serverName)
      } catch (err) {
        log.debug(`[session ${s.meta.id}] managed MCP reconnect skipped for ${serverName}: ${(err as Error).message}`)
      }
    }
  }

  async toggleMcpServer(id: string, serverName: string, enabled: boolean): Promise<void> {
    return this.mcp.toggleMcpServer(id, serverName, enabled)
  }

  /** Add/remove MCP servers on a live session via the SDK's setMcpServers API. */
  async setMcpServers(id: string, servers: Record<string, unknown>) {
    // Locked: persists the session's mcpServerNames, which clear / fork /
    // resume read to rebuild the next spawn's MCP set.
    return this.opLock.run(id, () => this.mcp.setMcpServers(id, servers))
  }

  /** Attach one globally configured MCP server to the calling session. See
   *  SessionMcpManager.attachGlobalMcpServer. */
  async attachGlobalMcpServer(id: string, name: string) {
    return this.opLock.run(id, () => this.mcp.attachGlobalMcpServer(id, name))
  }

  /** Detach one globally configured MCP server from the calling session. See
   *  SessionMcpManager.detachGlobalMcpServer. */
  async detachGlobalMcpServer(id: string, name: string) {
    return this.opLock.run(id, () => this.mcp.detachGlobalMcpServer(id, name))
  }

  /** Pin (or clear, mode:null) a per-MCP-server permission-mode override on a
   *  live session. See SessionMcpManager.setMcpPermissionModeOverride. */
  async setMcpPermissionModeOverride(
    id: string,
    serverName: string,
    mode: 'default' | 'auto' | null,
  ): Promise<{ warning?: string }> {
    return this.mcp.setMcpPermissionModeOverride(id, serverName, mode)
  }

  /** Status of each registered first-party server for a session. See
   *  SessionMcpManager.toolServerStatus. */
  toolServerStatus(id: string, opts?: { includeTools?: boolean }): FirstPartyToolServerStatus[] {
    return this.mcp.toolServerStatus(id, opts)
  }

  /** Refresh every live session's in-process tool servers after a provider
   *  plugin activation/deactivation. */
  async refreshToolServers(reason: string): Promise<void> {
    return this.mcp.refreshToolServers(reason)
  }

  /** Set a per-session first-party tool server override. See
   *  SessionMcpManager.setFirstPartyTool. */
  async setFirstPartyTool(id: string, name: string, enabled: boolean | null): Promise<SessionInfo> {
    return this.opLock.run(id, () => this.mcp.setFirstPartyTool(id, name, enabled))
  }

  /** Merge global MCP configs with session-specific overrides. See
   *  SessionMcpManager.mergeMcpServers. */
  mergeMcpServers(
    enabledGlobal?: string[],
    sessionMcp?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    return this.mcp.mergeMcpServers(enabledGlobal, sessionMcp)
  }

  /** Async merge path for HTTP routes: refresh remote OAuth tokens first. */
  async mergeMcpServersAsync(
    enabledGlobal?: string[],
    sessionMcp?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    return this.mcp.mergeMcpServersAsync(enabledGlobal, sessionMcp)
  }


  // --- Skill policy + tool-profile management — delegated to
  // SessionSkillManager. Thin proxies so routes and other callers see no
  // change (session-manager-skills.ts owns the implementations). ---

  async reloadSkills(id: string) {
    return this.skills.reloadSkills(id)
  }

  async reloadSkillsForCwd(cwd?: string): Promise<{ reloaded: string[]; failed: { id: string; error: string }[] }> {
    return this.skills.reloadSkillsForCwd(cwd)
  }

  /** Pin a session's skill policy override. See
   *  SessionSkillManager.setSkillOverride. */
  async setSkillOverride(id: string, override: SessionSkillOverride | undefined): Promise<SessionInfo> {
    // Locked: clear() / fork() carry skillOverride onto the next session.
    return this.opLock.run(id, () => this.skills.setSkillOverride(id, override))
  }

  /** Read the session's current RAM tool-surface profile. See
   *  SessionSkillManager.getToolProfile. */
  getToolProfile(id: string): SessionToolProfile | undefined {
    return this.skills.getToolProfile(id)
  }

  /** Pin (or clear, with undefined) the session's tool-surface profile. See
   *  SessionSkillManager.setToolProfile. */
  async setToolProfile(id: string, profile: SessionToolProfile | undefined): Promise<SessionInfo> {
    return this.skills.setToolProfile(id, profile)
  }

  /** Send the session's currently-effective skill policy to the SDK. See
   *  SessionSkillManager.applyDynamicSkillOverrides. Called directly by
   *  fork() (re-applying a parent's skillOverride onto the new live fork). */
  async applyDynamicSkillOverrides(s: Session): Promise<void> {
    return this.skills.applyDynamicSkillOverrides(s)
  }

  /** Re-broadcast the global skill policy to every live session that's
   *  currently inheriting it. See
   *  SessionSkillManager.reapplyGlobalSkillsToInheritingSessions. */
  async reapplyGlobalSkillsToInheritingSessions(): Promise<{
    applied: string[]
    failed: { id: string; error: string }[]
  }> {
    return this.skills.reapplyGlobalSkillsToInheritingSessions()
  }

  async reloadPlugins(id: string) {
    const s = this.requireLive(id)
    return this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'reloadPlugins',
      'plugin reload',
      'supportsPlugins',
    )()
  }

  /** One-shot structured-output run (SDK Options.outputFormat). App-level —
   *  no session involved: delegates to the default provider, which spawns a
   *  fresh, non-persisted headless query. 501 when the provider doesn't
   *  implement it. The raw result is narrowed to the clean wire shape before
   *  returning so the client never renders an unset-grained provider/SDK
   *  response. */
  async runStructured(req: StructuredRunRequest, opts?: { signal?: AbortSignal }): Promise<StructuredRunResult> {
    const provider = this.providers.get(this.defaultProvider)
    if (!provider.runStructured) {
      throw new HttpError(501, `provider ${provider.name} does not support structured output`)
    }
    const raw = await provider.runStructured(req, opts?.signal)
    return coerceStructuredOutput(raw)
  }

  async contextUsage(id: string) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'getContextUsage',
      'context usage',
      'supportsContextUsage',
    )
    const raw = await this.timeSdkControl(id, 'getContextUsage', fn)
    // Harvest the CLI's own auto-compact numbers on the way past. This response
    // is the only place the SDK exposes them, and the ContextBar otherwise
    // renders a local replica of a CLI-internal formula. Caching them here
    // means every caller of this endpoint (SettingsPanel's breakdown, the
    // post-pin probe) silently upgrades the live bar to the real threshold.
    const facts = parseSdkAutoCompactFacts(raw)
    if (facts) applySdkAutoCompactFacts(s, facts)
    // Surface the CLI's on/off as `autoCompactEnabled` (our ContextUsage key).
    // The raw SDK field is `isAutoCompactEnabled`; clients merging this
    // detailed payload with the live lite snapshot need the mapped name so the
    // first paint of the orb popover / settings Context tab already knows.
    // Read the boolean straight off the payload — parseSdkAutoCompactFacts is
    // model-gated and would drop a model-less response's answer.
    const rawEnabled = (raw as { isAutoCompactEnabled?: unknown } | null | undefined)
      ?.isAutoCompactEnabled
    if (typeof rawEnabled !== 'boolean') return raw
    return { ...(raw as Record<string, unknown>), autoCompactEnabled: rawEnabled }
  }

  /** Wire-order raw context index for the Context tab's Raw inspector. */
  async contextUsageRaw(id: string, opts?: { includePrompt?: boolean }) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<(opts?: { includePrompt?: boolean }) => Promise<unknown>>(
      s,
      'getContextUsageRaw',
      'raw context index',
    )
    return this.timeSdkControl(id, 'getContextUsageRaw', () => fn(opts))
  }

  /** Resolve one raw context reference to its bounded text/previews. */
  async contextUsagePart(id: string, ref: unknown) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<(ref: unknown) => Promise<unknown>>(
      s,
      'getContextUsagePart',
      'raw context part',
    )
    return this.timeSdkControl(id, 'getContextUsagePart', () => fn(ref))
  }

  /** Fire-and-forget getContextUsage() that REPLACES the pump-derived
   *  context snapshot with the CLI's OWN accounting, fired by the pump after
   *  every non-empty result whose derivation failed (see
   *  PumpDeps.reconcileContextUsage) — primarily the aggregate-reporting
   *  wire, where this probe is the bar's only source. The manager also fires
   *  it right after an in-place compact (runInPlaceCompact) to refresh the
   *  post-compact snapshot and restore the cached window/model the pump's
   *  mid-turn assistant derivation needs.
   *
   *  Why: on aggregate-reporting backends (SDK 0.3.278 + e.g. mify proxies)
   *  a result's top-level `usage` is the turn's BILLING SUM across all API
   *  calls, and the pump's mid-turn assistant correction path cannot be
   *  trusted there — depending on the proxy the stream assistant messages
   *  carry no `message.usage` at all, or only the partial message_start usage
   *  (a non-zero input_tokens with no cache buckets) that under-reports the
   *  prompt. Deriving from the result would put an inflated reading on the bar
   *  (99.5% vs the CLI's 16% on a real session), so the derivation refuses the
   *  wire and this probe feeds it instead. The pump also latches
   *  Session.aggregateUsageWire from the first real such result to disable the
   *  partial assistant derivation mid-turn (see session-pump.ts).
   *
   *  Unlike the zero-turn seed probe this deliberately does NOT skip while
   *  pendingTurns > 0: queued-input sessions flow from turn to turn without
   *  ever going idle, so a pendingTurns guard would starve the correction
   *  forever — the exact scenario it exists for. Control requests do get
   *  answered mid-turn (interrupt/setModel rely on it); the response may be
   *  slower, which the staleness guard below makes safe. Every failure is
   *  swallowed to debug — the pump-derived snapshot stays as the fallback,
   *  which is the pre-fix behaviour.
   *
   *  `timeoutMs` exists for tests only (the default is 10s); it overrides how
   *  long the probe may take before giving up. */
  private reconcileContextUsage(s: Session, timeoutMs?: number, rearmDepth = 0): void {
    // Staleness capture: the correction may only land on the snapshot this
    // probe was fired FOR. A control response has no SDK-side timeout, so a
    // slow one can arrive after turn N+1's own (fresher — even if aggregate)
    // snapshot replaced the cache; applying then would drag the bar
    // backwards. Identity works because applyContextUsage always REPLACES
    // the object. On a skip, the re-arm below re-fires against the newest.
    const lastAtFire = s.runtime.usage.lastContextUsage
    let stale = false
    this.fireContextUsageProbe(s, {
      flag: 'contextUsageProbeInFlight',
      timeoutMs,
      label: 'context-usage reconcile probe',
      onResolved: (raw) => {
        if (s.runtime.usage.lastContextUsage !== lastAtFire) {
          // A newer snapshot landed while this probe was in flight (a
          // hybrid wire whose assistant frames carry usage, a resume
          // re-seed, an assistant-derived update). Mark stale — the re-arm
          // below runs after the flag releases — because applying would
          // drag the bar backwards. Capped at MAX_RECONCILE_REARMS per
          // fired probe so a snapshot that keeps churning cannot loop
          // control requests indefinitely.
          stale = true
          return
        }
        const corrected = liteContextUsageFromSdkUsage(raw, s.runtime.usage.lastContextUsage)
        if (corrected) {
          const last = s.runtime.usage.lastContextUsage
          // No-churn: an identical reading (same totals, window, model,
          // threshold) replaces the object and re-broadcasts for nothing —
          // steady-state turns that only consumed cache reads hit this
          // every turn. Identity still matters for the staleness capture
          // above, so a real change replaces; equality skips.
          if (
            last
            && !last.degraded
            && last.totalTokens === corrected.totalTokens
            && last.maxTokens === corrected.maxTokens
            && last.model === corrected.model
            && last.autoCompactThreshold === corrected.autoCompactThreshold
            && last.autoCompactEnabled === corrected.autoCompactEnabled
          ) {
            return
          }
          applyContextUsage(s, corrected)
        }
        // The same response also carries the CLI's auto-compact facts.
        // Fold when it reports a threshold OR an enabled bit (shared rule —
        // see foldSdkAutoCompactFacts). Runs after the correction so the
        // fold lands on the corrected snapshot.
        this.foldSdkAutoCompactFacts(s, raw)
      },
      onSettled: () => {
        if (!stale) return
        if (rearmDepth >= MAX_RECONCILE_REARMS) {
          log.debug(
            `[session ${s.meta.id}] context-usage reconcile re-arm cap (${rearmDepth}) hit — waiting for the next result`,
          )
          return
        }
        log.debug(
          `[session ${s.meta.id}] context-usage reconcile skipped (newer snapshot in flight) — re-arming against it`,
        )
        this.reconcileContextUsage(s, timeoutMs, rearmDepth + 1)
      },
    })
  }

  /** Fire-and-forget getContextUsage() that seeds the FIRST context snapshot
   *  for a session with an empty cache. Three triggers funnel into this one
   *  method: spawn completion (SessionManager's spawned path), the pump's
   *  init handshake (PumpDeps.seedContextUsage — a retry when the spawn-time
   *  probe timed out; on slow-init backends init lands after the cooldown
   *  window, which is exactly where this retry matters), and a client
   *  subscribing while the cache is empty (ensureContextUsageSeed, the
   *  self-heal for server restarts).
   *
   *  Why: every pre-existing snapshot path is downstream of a turn — the pump
   *  derives from `result` frames, the reconcile probe fires after non-empty
   *  results, and the WS subscribe seed serves only the already-cached value —
   *  so a brand-new session showed no Context bar until its first turn
   *  completed, while the Settings panel (on-demand blocking fetch) did. This
   *  probe closes that zero-turn gap with the same fire-and-forget shape as
   *  reconcile; failures swallowed.
   *
   *  Spawn-time (not init-time) is the PRIMARY trigger: on proxy backends the
   *  pump's `system/init` frame can arrive minutes late or never, while
   *  control requests answer in ~2s — keying the seed on init made it dead
   *  there (measured: 8+ minutes of zero frames with supportedCommands
   *  resolving fine at 2.2s). The spawn leg ALWAYS fires pre-turn (input can
   *  only be enqueued after spawn() returns), so the mid-turn skip below
   *  gates the init and subscribe legs only; a first message sent
   *  immediately after create simply means the seed answer lands mid-turn,
   *  where the staleness check decides.
   *
   *  Guards, in order:
   *  - Cache-empty: a cached snapshot is what the bar serves, so a re-seed
   *    would be a wasted control round-trip (this also stops the init hook
   *    double-probing after every successful spawn-time probe).
   *  - Cooldown (lastContextUsageSeedAt): bounds the subscribe and init
   *    triggers on a backend whose answer is always refused — one attempt
   *    per window instead of one per reconnect, forever. Stamped ONLY when
   *    the probe actually starts (fireContextUsageProbe's boolean return):
   *    a mid-turn skip or flag-busy no-op must not consume the window, or
   *    the post-turn self-heal would wait out the cooldown for an attempt
   *    that never ran.
   *  - OWN in-flight flag, not the reconcile's: on an aggregate-reporting
   *    wire the reconcile is a slow turn's ONLY corrector, and a seed still
   *    in flight when that turn's result landed would otherwise silently
   *    drop it (the flag-busy early return never reaches onSettled, so no
   *    re-arm runs). With separate flags both probes proceed; the ordering
   *    hazard that creates — the seed's pre-turn answer invalidating the
   *    reconcile's fire-time identity — is absorbed by reconcile's
   *    stale→re-arm.
   *
   *  Staleness at resolve time: the cache was empty at fire (guard above),
   *  so ANY snapshot present at resolve landed mid-flight and wins — skip.
   *  The `lastTurnAt` identity capture covers the subtler case: a turn
   *  COMPLETED mid-flight but every snapshot for it failed to land — the
   *  zero-turn reading must not paint itself as post-turn truth. */
  private seedContextUsage(s: Session): void {
    if (s.runtime.usage.lastContextUsage) return
    if (Date.now() - (s.runtime.usage.lastContextUsageSeedAt ?? 0) < CONTEXT_USAGE_SEED_MIN_INTERVAL_MS) return
    const lastTurnAtFire = s.meta.lastTurnAt
    const started = this.fireContextUsageProbe(s, {
      flag: 'contextUsageSeedInFlight',
      skipMidTurn: true,
      label: 'context-usage seed probe',
      onResolved: (raw) => {
        if (s.runtime.usage.lastContextUsage || s.meta.lastTurnAt !== lastTurnAtFire) return
        // allowZeroTotal: a backend with nothing to measure yet answers an
        // exact zero (native prices its pre-turn total and only answers 0
        // when it has no sections either; a claude backend can answer 0
        // before its CLI settles). The cache is empty here by definition, so
        // painting 0 / window is safe — and the window is what the pump's
        // mid-turn assistant derivation divides against, so the FIRST turn
        // refreshes per round instead of staying empty until the turn-end
        // reconcile probe.
        const seeded = liteContextUsageFromSdkUsage(raw, undefined, { allowZeroTotal: true })
        if (seeded) applyContextUsage(s, seeded)
        this.foldSdkAutoCompactFacts(s, raw)
      },
    })
    if (started) s.runtime.usage.lastContextUsageSeedAt = Date.now()
  }

  /** Public seed entry for the WS subscribe path: a tab attached to a session
   *  whose cache is still empty (fresh spawn under a slow-init backend, or a
   *  server restart that wiped the in-memory snapshot) asks for a seed at the
   *  exact moment the bar becomes visible. No-op for unknown sessions; all
   *  guards live in seedContextUsage. */
  ensureContextUsageSeed(id: string): void {
    const s = this.sessions.get(id)
    if (s) this.seedContextUsage(s)
  }

  /** The probe-response facts-fold rule, shared by every getContextUsage
   *  consumer: only a response that REPORTS a threshold may override the
   *  local formula replica — a threshold-less response would resolve the
   *  local FORMULA and overwrite a real number (see reconcile's note).
   *  logDrift=false: probes fire per-turn/periodically — the drift warning
   *  is for the rare paths (REST pull). */
  private foldSdkAutoCompactFacts(s: Session, raw: unknown): void {
    const facts = parseSdkAutoCompactFacts(raw)
    if (!facts) return
    // Fold when the response reports a threshold (overrides the formula
    // replica) OR an enabled bit (the disabled shape has no threshold — the
    // bit alone is still the CLI's answer and must survive the next result).
    if (facts.threshold !== undefined || typeof facts.enabled === 'boolean') {
      applySdkAutoCompactFacts(s, facts, false)
    }
  }

  /** Control requests carry no SDK-side timeout (a busy/wedged subprocess can
   *  delay control_response indefinitely), so background probes race their
   *  own timer — without it, one wedged subprocess would hold the in-flight
   *  flag for the session's remaining life and silently disable the probe
   *  forever. Shared scaffolding for reconcileContextUsage (turn-end
   *  correction) and seedContextUsage (zero-turn bar paint): running/terminated
   *  guard, optional mid-turn skip, per-flag in-flight dedup, sync-throw
   *  containment, timeout race, and flag release in finally. Returns whether
   *  the probe actually started — skipped attempts (mid-turn, flag-busy,
   *  non-running, missing capability) report false so callers that meter
   *  attempts (the seed cooldown) don't charge for them. */
  private fireContextUsageProbe(
    s: Session,
    opts: {
      flag: 'contextUsageProbeInFlight' | 'contextUsageSeedInFlight'
      label: string
      onResolved: (raw: unknown) => void
      /** Called AFTER the in-flight flag has been released (both success and
       *  failure paths). Runs outside the flag guard, so a callback that
       *  wants to fire another probe (the reconcile re-arm) can. NOT called
       *  when the handle threw synchronously — the probe never started, and
       *  a re-arm there would recurse on a permanently-throwing handle. */
      onSettled?: () => void
      skipMidTurn?: boolean
      timeoutMs?: number
    },
  ): boolean {
    if (!s.runtime.turn.running || s.meta.terminated) return false
    if (opts.skipMidTurn && s.runtime.turn.pendingTurns > 0) return false
    if (s.runtime.usage[opts.flag]) return false
    const fn = s.services.handle.getContextUsage
    if (typeof fn !== 'function') return false
    s.runtime.usage[opts.flag] = true
    const timeoutMs = opts.timeoutMs ?? CONTEXT_USAGE_PROBE_TIMEOUT_MS
    let timer: NodeJS.Timeout | undefined
    // try/catch as well as .catch(): a handle that throws SYNCHRONOUSLY
    // (closed transport) must neither escape as an unhandled rejection of the
    // caller's turn path nor leave the in-flight flag stuck on.
    try {
      // `detail: 'summary'` (SDK ≥0.3.257) answers with local estimates —
      // no per-category token-count API calls. Both consumers only need the
      // scalar totals/facts, not the SettingsPanel breakdown.
      const startedAt = Date.now()
      const call = fn.call(s.services.handle, { detail: 'summary' })
      // Observe the ACTUAL round-trip in the same series timeSdkControl
      // records for every other control op — the timeout race below may
      // settle first, but the underlying call's duration (and this probe
      // being the most frequent control call in the app) belongs in the
      // histogram. Distinct op label so per-turn probe load is visible.
      void call
        .then(() => metrics.observe('sdk_control_ms', Date.now() - startedAt, { op: 'getContextUsage.probe' }))
        .catch(() => metrics.observe('sdk_control_ms', Date.now() - startedAt, { op: 'getContextUsage.probe' }))
      void Promise.race([
        call,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${opts.label} timed out after ${timeoutMs}ms`)),
            timeoutMs,
          )
          // A probe timer must never hold the process open.
          timer.unref?.()
        }),
      ])
        .then((raw) => {
          // Response-handler containment lives HERE, once: a bug inside a
          // consumer's onResolved must not masquerade as a transport/timeout
          // failure (the .catch below), nor escape as an unhandled rejection.
          try {
            opts.onResolved(raw)
          } catch (err) {
            log.debug(`[session ${s.meta.id}] ${opts.label} handler failed:`, err)
          }
        })
        .catch((err) => {
          // Transport/timeout only — response-handler errors are contained
          // above with their own label.
          log.debug(`[session ${s.meta.id}] ${opts.label} failed (transport/timeout):`, err)
        })
        .finally(() => {
          if (timer != null) clearTimeout(timer)
          s.runtime.usage[opts.flag] = false
          // Flag FIRST, then the hook — a re-arm here must pass the guard.
          // Contained: a synchronous throw here would otherwise become an
          // unhandled rejection on the already-chained promise (fatal on
          // Node 20) for what is still just a background probe.
          try {
            opts.onSettled?.()
          } catch (err) {
            log.debug(`[session ${s.meta.id}] ${opts.label} onSettled failed:`, err)
          }
        })
    } catch (err) {
      if (timer != null) clearTimeout(timer)
      s.runtime.usage[opts.flag] = false
      log.debug(`[session ${s.meta.id}] ${opts.label} threw synchronously:`, err)
    }
    // "Started" = past every guard with the flag held. A synchronous handle
    // throw above still counts as started (the cooldown/flag machinery
    // treats it as a failed attempt — bounded, same as a transport error).
    return true
  }

  /** Structured /usage data for one session: the provider's MAIN-conversation
   *  per-model totals plus this manager's auxiliary-call aggregate. Mirrors
   *  contextUsage — a capability-gated passthrough to the provider handle. */
  async usage(id: string) {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<() => Promise<unknown>>(
      s,
      'getUsage',
      'session usage',
      'supportsUsage',
    )
    const payload = await this.timeSdkControl(id, 'getUsage', fn)
    const auxiliary = this.auxUsage.snapshot(id)
    if (Object.keys(auxiliary).length === 0) return payload
    // Provider payloads are plain objects today; spread defensively so a
    // future provider that already reports auxiliary usage keeps its fields.
    return { ...(payload as Record<string, unknown>), auxiliary }
  }

  /** Whole-log session statistics for one session: folded live from the
   *  provider's neutral log when the session is live, or from the durable log
   *  on disk for dormant / terminated sessions. Null when no native log
   *  exists. */
  async sessionStats(id: string): Promise<SessionStats | null> {
    const live = this.sessions.get(id)
    if (
      live
      && !live.meta.terminated
      && this.capsOf(live.meta.provider).supportsSessionStats
    ) {
      const fn = this.requireHandleMethod<() => Promise<unknown>>(
        live,
        'getSessionStats',
        'session stats',
        'supportsSessionStats',
      )
      return (await this.timeSdkControl(id, 'getSessionStats', fn)) as SessionStats
    }
    const stateDir = this.store?.getDir()
    if (!stateDir) return null
    const snapshot = await loadNativeSessionLog(stateDir, id)
    if (snapshot == null) return null
    return foldSessionStats(neutralEventsOf(snapshot))
  }

  /** Recompute + push session statistics after a step/tool/turn settles.
   *  Fire-and-forget: sequence-guarded so a stale fold never overwrites a
   *  newer snapshot, equality-guarded so subscribers only see real movement. */
  refreshSessionStats(id: string): void {
    const s = this.sessions.get(id)
    const handle = s?.services.handle
    if (!s || !handle || typeof handle.getSessionStats !== 'function') return
    if (!this.capsOf(s.meta.provider).supportsSessionStats) return
    const seq = (s.runtime.usage.sessionStatsRefreshSeq ?? 0) + 1
    s.runtime.usage.sessionStatsRefreshSeq = seq
    void handle.getSessionStats().then((raw) => {
      if (s.runtime.usage.sessionStatsRefreshSeq !== seq || this.sessions.get(id) !== s) return
      const stats = raw as SessionStats
      if (s.runtime.usage.lastSessionStats !== undefined && sameSessionStats(s.runtime.usage.lastSessionStats, stats)) return
      s.runtime.usage.lastSessionStats = stats
      for (const sub of s.runtime.channels.sessionStatsSubscribers) {
        try { sub.push(stats) } catch { /* subscriber dead — skip */ }
      }
    }).catch((err: unknown) => {
      log.debug(`[session ${id}] session stats refresh failed:`, err)
    })
  }

  /** Record one auxiliary LLM call's usage for a session (recap is wired via
   *  RecapManager; manager-level callers such as commit-message and plugin AI
   *  call this directly). Safe for dormant sessions: the entry survives until
   *  delete/clear and shows once the session is live again. */
  recordAuxUsage(id: string, caller: UsageAuxCaller, usage: UsageAuxReading, model: string): void {
    this.auxUsage.record(id, caller, usage, model)
  }

  /** Auto-generate a session title from a short description plus durable image
   *  refs, via the provider's `generateTitle` control (the
   *  provider persists a validated title in its own session state, so an
   *  auto-titled session recovers with it). The images let the naming model
   *  see what the user attached instead of titling a request that merely
   *  REFERENCES an image. NO-OP when the session already has a title — the
   *  user named it, or an earlier auto-title landed — so a user-chosen title
   *  is never overwritten. `force` is the user's explicit regenerate action:
   *  it bypasses both guards, replaces the current title, and rejects with 422
   *  when the model yields no valid title (the header keeps the old name).
   *  Mirrors usage() as a capability-gated provider passthrough, but
   *  additionally writes the title
   *  into SessionMeta + broadcasts a session-update so every tab's sidebar
   *  refreshes. */
  async autoGenerateTitle(
    id: string,
    description: string,
    images: readonly ImageAttachmentRef[] = [],
    opts?: { force?: boolean },
  ): Promise<SessionInfo> {
    const s = this.requireLive(id)
    // Guard FIRST: a named session must never trigger an LLM title call
    // unless the user explicitly asked to regenerate.
    // The default path stays strictly overwrite-free.
    if (s.meta.title && !opts?.force) return this.info(s)
    const fn = this.requireHandleMethod<(
      desc: string,
      refs?: readonly ImageAttachmentRef[],
      fnOpts?: { force?: boolean },
    ) => Promise<unknown>>(
      s,
      'generateTitle',
      'auto-title',
      'supportsSessionTitle',
    )
    const raw = await this.timeSdkControl(id, 'generateSessionTitle', () => fn(description, images, opts))
    // Re-check AFTER the await: the LLM call takes seconds, and a user
    // rename (or a second tab's title call) that landed in that window
    // must not be clobbered — the no-overwrite guard only held at entry.
    // A force call is the user's own regenerate, so it proceeds.
    if (s.meta.title && !opts?.force) return this.info(s)
    // The provider's title control resolves to the title STRING itself, not a
    // `{ title }` wrapper object. Parsing `raw.title` against a plain string
    // always yielded '' — so auto-title silently produced no title for every
    // session. The whole resolved value IS the title.
    // Shape-checked, not just trimmed: a strong-instruction-following model
    // can answer the description instead of titling it (a native title call
    // returned an AskUserQuestion JSON payload as its "title"). A rejected
    // response leaves the session untitled like an empty one — the title slot
    // stays open for a later valid call.
    const generated = sanitizeGeneratedTitle(raw)
    if (!generated) {
      log.warn(`[session ${id}] auto-title returned an empty or not-title-shaped response; leaving the title unchanged`)
      if (opts?.force) throw new HttpError(422, 'title generation produced no valid title')
      return this.info(s)
    }
    // persist() broadcasts the session-update itself — no extra frame here
    // (same as rename()).
    return this.updateMeta(s, { title: generated })
  }

  /** Restore the session's tracked files to their state at user message
   *  `messageId` via the shadow-repo snapshot sidecar. `messageId` is the
   *  app-level (server-minted) user-message uuid the client knows; it is
   *  the same key `captureAnchor` recorded for that message, so no SDK-uuid
   *  mapping is needed. `dryRun: true` previews the diff without touching
   *  files.
   *
   *  Idle/dormant/terminated only: rewinding mid-turn would race the
   *  running tool edits, so a working session gets a 409 on REAL rewind
   *  (dryRun is allowed — it doesn't touch files). A REAL rewind also
   *  fires a git-snapshot push so open GitPanels refetch the now-changed
   *  worktree.
   *
   *  Does NOT require a live Query — the snapshot sidecar is the authority,
   *  so dormant and terminated sessions can still rewind. This is the
   *  deliberate shift from the prior SDK `Query.rewindFiles` path (which
   *  required a live handle and mapped app uuid → SDK on-disk uuid). */
  async rewindFiles(id: string, messageId: string, opts?: { dryRun?: boolean }): Promise<RewindFilesResult> {
    // Live or dormant — do NOT requireLive. The snapshot sidecar is the
    // authority, so a dormant/terminated session can still rewind files.
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, `session ${id} not found`)
    }
    if (this.snapshots.isDisabled()) {
      throw new HttpError(400, 'file snapshots are disabled')
    }
    const phase = live ? this.phaseOf(live) : (meta?.terminated ? 'terminated' : 'dormant')
    if (phase === 'working' && !opts?.dryRun) {
      throw new HttpError(
        409,
        `session ${id} is working; wait for the turn to finish before rewinding`,
      )
    }
    // The snapshot service is the authority — no SDK uuid mapping, no live
    // Query required.  Returns RewindPreview; we narrow to the wire shape.
    const preview: RewindPreview = opts?.dryRun
      ? await this.snapshots.dryRun(id, messageId)
      : await this.snapshots.rewind(id, messageId)
    // A real rewind rewrote the worktree — nudge git consumers to refetch.
    if (preview.canRewind && !opts?.dryRun) this.broadcastGitStatusChanged(id)
    return narrowRewindPreview(preview)
  }

  /** File-snapshot capability for a session: whether the shadow-repo
   *  snapshot sidecar is available and the list of rewindable anchors.
   *  Does NOT require a live Query — reads the sidecar directly.
   *  Throws HttpError 404 for unknown sessions. */
  async fileSnapshotCapability(id: string): Promise<{
    available: boolean
    reason?: string
    anchors: Array<{ messageId: string }>
  }> {
    // 404 for unknown sessions — same pattern as rewindFiles.
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, `session ${id} not found`)
    }
    if (this.snapshots.isDisabled()) {
      return { available: false, reason: 'disabled', anchors: [] }
    }
    const snapMeta = await this.snapshotStore.load(id)
    if (!snapMeta) {
      // No snapshot meta yet — probe whether the session cwd is inside a
      // git worktree so we can report the correct reason.
      const cwd = live?.meta.cwd ?? (meta as { cwd?: string } | undefined)?.cwd
      if (cwd) {
        try {
          const { isInsideWorkTree } = await import('./git.js')
          if (!(await isInsideWorkTree(cwd))) {
            return { available: false, reason: 'not-git', anchors: [] }
          }
        } catch { /* probe failed — treat as unknown */ }
      }
      return { available: false, reason: 'no-snapshot', anchors: [] }
    }
    if (!snapMeta.gitDir) {
      return { available: false, reason: 'not-git', anchors: [] }
    }
    const anchors = await this.snapshots.listAnchors(id)
    return { available: true, anchors }
  }

  /** Resolve one task record: live state is authoritative, a non-live
   *  session may read its durable sidecar, and this deliberately never
   *  resumes a provider process. Shared by the capped-result reader and the
   *  durable output reader so both obey the same identity rules. */
  private async resolveTaskRecord(id: string, taskId: string): Promise<TaskRecordUi | undefined> {
    for (;;) {
      const live = this.sessions.get(id)
      if (live) {
        const current = live.runtime.tasks.tasks.get(taskId)
        if (current) {
          // Hydration only fills missing keys; an already-live canonical record
          // is independent of the sidecar read and must not wait behind it.
          return current
        }
        await live.runtime.tasks.hydration
        // Hydration may outlive sleep/unload or a respawn. Only the session
        // still registered after the await owns the authoritative task map.
        if (this.sessions.get(id) === live) return live.runtime.tasks.tasks.get(taskId)
        continue
      }
      const records = await this.taskResultStore.load(id)
      // A resume may have landed while the sidecar read was in flight.
      if (this.sessions.has(id)) continue
      return records?.find((candidate) => candidate.taskId === taskId)
    }
  }

  /** Read a bounded page of one run's durable output spool (Phase 2). Same
   *  lifecycle guards as {@link readTaskResult}: unknown session/task 404, a
   *  named run that does not match 409, dormant sessions answer from disk and
   *  are never resumed. `available: false` means the run never spooled
   *  anything (or was evicted) — a foreground command, a silent run. */
  async readTaskOutput(
    id: string,
    taskId: string,
    opts: { runId?: string; before?: number; bytes?: number } = {},
  ): Promise<TaskOutputRead> {
    this.requireKnownSession(id)
    const record = await this.resolveTaskRecord(id, taskId)
    if (!record) throw new HttpError(404, `task ${taskId} not found`)
    if (opts.runId !== undefined && record.runId !== opts.runId) {
      throw new HttpError(409, `task ${taskId} run does not match`)
    }
    // First spool touch of a session is where orphans get swept: the id set
    // here is authoritative (live task map, or the sidecar when dormant).
    await this.taskOutputStore.reconcile(id, await this.knownTaskOutputIds(id, record))
    return this.taskOutputStore.read(id, taskId, { before: opts.before, bytes: opts.bytes })
  }

  private async knownTaskOutputIds(id: string, record: TaskRecordUi): Promise<ReadonlySet<string>> {
    const live = this.sessions.get(id)
    if (live) return new Set([...live.runtime.tasks.tasks.keys(), record.taskId])
    const records = await this.taskResultStore.load(id)
    return new Set([...(records ?? []).map((candidate) => candidate.taskId), record.taskId])
  }

  /** Read a bounded task-result page. Live task state is authoritative;
   *  only a non-live session may read its durable sidecar, and this method
   *  deliberately never resumes a provider process. */
  async readTaskResult(
    id: string,
    taskId: string,
    opts: { runId?: string; resultVersion?: number; offset: number; limit: number },
  ): Promise<TaskResultPage | TaskResultUnavailable> {
    this.requireKnownSession(id)
    const record = await this.resolveTaskRecord(id, taskId)
    if (!record) throw new HttpError(404, `task ${taskId} not found`)
    if (opts.runId !== undefined && record.runId !== opts.runId) {
      throw new HttpError(409, `task ${taskId} run does not match`)
    }
    const identity = {
      taskId: record.taskId,
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
      updatedAt: record.updatedAt,
      ...(record.result !== undefined ? { resultVersion: taskResultVersionForRecord(record)! } : {}),
    }
    if (opts.resultVersion !== undefined && identity.resultVersion !== opts.resultVersion) {
      throw new HttpError(409, `task ${taskId} result generation does not match`)
    }
    if (record.result === undefined) return { available: false, ...identity }
    try {
      return { available: true, ...identity, ...pageTaskResult(record.result, opts.offset, opts.limit) }
    } catch (err) {
      if (err instanceof RangeError) throw new HttpError(400, err.message)
      throw err
    }
  }

  /** One completed turn's changed-file summary from the snapshot sidecar.
   *  Does NOT require a live Query — dormant and terminated sessions can
   *  serve their recorded turns. Throws HttpError 404 for unknown sessions. */
  async turnChanges(id: string, resultUuid: string): Promise<TurnChangesPayload> {
    this.requireKnownSession(id)
    if (this.snapshots.isDisabled()) return { available: false }
    const summary = await this.snapshots.turnChanges(id, resultUuid)
    return summary ? { available: true, summary } : { available: false }
  }

  /** One listed file's turn-start / turn-end comparison. Same lifecycle
   *  guards as {@link turnChanges}; the index addresses the summary's
   *  `files` array. */
  async turnDiff(
    id: string,
    resultUuid: string,
    index: number,
    opts?: TurnDiffOptions,
  ): Promise<TurnDiffPayload> {
    this.requireKnownSession(id)
    if (this.snapshots.isDisabled()) return { available: false }
    return this.snapshots.turnDiff(id, resultUuid, index, opts)
  }

  /** 404 unless the id names a live session or a known persisted one. */
  private requireKnownSession(id: string): void {
    if (!this.sessions.has(id) && !this.store?.get(id)) {
      throw new HttpError(404, `session ${id} not found`)
    }
  }

  /** Structured diff from a recorded snapshot anchor to the current
   *  capture. Requires the snapshot sidecar to be available (same
   *  guards as rewindFiles). Does NOT require a live Query.
   *  Throws HttpError 400 when the anchor is missing or snapshots
   *  are unavailable; 404 for unknown sessions. */
  async snapshotDiff(id: string, fromMessageId: string): Promise<{
    diffs: Array<{
      file: string
      status: 'added' | 'deleted' | 'modified'
      additions: number
      deletions: number
      patch?: string
    }>
  }> {
    const live = this.sessions.get(id)
    const meta = live ? live.meta : this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, `session ${id} not found`)
    }
    if (this.snapshots.isDisabled()) {
      throw new HttpError(400, 'file snapshots are disabled')
    }
    const snapMeta = await this.snapshotStore.load(id)
    if (!snapMeta?.gitDir) {
      throw new HttpError(400, 'no snapshot data for this session')
    }
    const anchor = snapMeta.byMessage[fromMessageId]
    if (!anchor) {
      throw new HttpError(400, `no snapshot anchor for message ${fromMessageId}`)
    }
    const diffs = await this.snapshots.diffFromAnchor(id, fromMessageId)
    return { diffs }
  }

  /** Read a file's content (SDK Query.readFile) via a live session — gated by
   *  that session's Read-permission rules inside the SDK. Read-only and
   *  non-destructive, so unlike rewindFiles it has no phase guard: `requireLive`
   *  already rejects terminated; a working turn reads fine (a control request
   *  the SDK multiplexes with the running query). The raw SDK result (null =
   *  denied/missing) is narrowed to the clean wire shape. */
  async readFile(id: string, path: string, opts?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }): Promise<FileReadResult> {
    const s = this.requireLive(id)
    const fn = this.requireHandleMethod<(p: string, o?: { maxBytes?: number; encoding?: 'utf-8' | 'base64' }) => Promise<unknown>>(
      s,
      'readFile',
      'read file',
      'supportsReadFile',
    )
    const raw = await this.timeSdkControl(id, 'readFile', () => fn(path, opts))
    const result = coerceReadFileOutput(raw)
    // Seed the CLI's readFileState cache so a subsequent Edit doesn't fail
    // "file not read yet" once the model's own Read has been trimmed from
    // context (compact/snip). Stat for the file's mtime (floored to ms) and
    // hand it to the SDK — it skips the seed if the file changed on disk
    // since that mtime, which keeps the must-re-read-after-external-edit
    // guarantee. Best-effort and provider-optional: any stat/seed failure
    // just skips seeding, never failing the read itself.
    // Seed only a COMPLETE text read (a truncated prefix would mark a path as
    // fully "read" when the model only ever saw the first N bytes, letting a
    // later Edit proceed from incomplete knowledge; a binary result has no
    // contents at all).
    if (result.available && !result.truncated && !result.binary && typeof s.services.handle.seedReadState === 'function') {
      try {
        const st = await stat(isAbsolute(path) ? path : resolve(s.meta.cwd!, path))
        await s.services.handle.seedReadState(path, Math.floor(st.mtimeMs))
      } catch (err) {
        log.debug(`[session ${id}] seedReadState skipped for ${path}:`, err)
      }
    }
    return result
  }

  /** Resolve the provider that owns a session's standalone subagent data.
   *  Live state wins; after unload/restart the persisted provider and cwd are
   *  authoritative. This is also the source-selection seam for transcript
   *  subscriptions, so capability and missing-reader failures cannot be
   *  bypassed by that path. */
  resolveSubagentTranscriptProvider(id: string): AgentProvider {
    const { provider } = this.subagentTranscriptContext(id)
    this.requireSubagentTranscriptReader(provider)
    return provider
  }

  private subagentTranscriptContext(id: string): { provider: AgentProvider; meta: SessionMeta } {
    const meta = this.sessions.get(id)?.meta ?? this.store?.get(id)
    if (!meta) throw new HttpError(404, `session ${id} not found`)
    const providerName = meta.provider ?? this.defaultProvider
    let provider: AgentProvider
    try {
      provider = this.providers.get(providerName)
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) {
        throw new HttpError(501, `provider ${providerName} does not support subagent transcripts`)
      }
      throw err
    }
    if (!provider.capabilities.supportsSubagentTranscripts) {
      throw new HttpError(501, `provider ${providerName} does not support subagent transcripts`)
    }
    return { provider, meta }
  }

  private requireSubagentTranscriptReader(provider: AgentProvider): NonNullable<AgentProvider['subagentTranscripts']> {
    const reader = provider.subagentTranscripts
    if (!reader) {
      throw new HttpError(501, `provider ${provider.name} does not support subagent transcripts`)
    }
    return reader
  }

  private subagentTranscriptReader(id: string) {
    const { provider, meta } = this.subagentTranscriptContext(id)
    const reader = this.requireSubagentTranscriptReader(provider)
    return { reader, ref: { id, cwd: meta.cwd ?? '' } }
  }

  /** List subagent ids from the provider-owned transcript store. Read-only,
   *  works even mid-turn and without a live Query. */
  async listSubagents(id: string): Promise<string[]> {
    const { reader, ref } = this.subagentTranscriptReader(id)
    return reader.listSubagents(ref)
  }

  /** Read one standalone subagent transcript through the owning provider. */
  async readSubagentTranscript(id: string, agentId: string): Promise<unknown[]> {
    const { reader, ref } = this.subagentTranscriptReader(id)
    return reader.readTranscript(ref, agentId)
  }

  /** Approval/question operations need the live broker on THIS host. A session
   *  held by another host gets an explicit ownership refusal instead of a
   *  misleading 404 (cross-host forwarding is deferred). */
  private requireLiveApprovalSession(id: string): Session {
    const live = this.sessions.get(id)
    if (live) return live
    if (this.sessionHeldElsewhere(id)) {
      const message = `session ${id} is live in another host instance (web or desktop); approvals are handled on the host that owns it`
      throw new HttpError(409, message, {
        error: {
          code: 'session/hosted-elsewhere',
          message,
          hint: 'Open the Team page in the Claude React Web instance that owns this session.',
        },
      })
    }
    throw new HttpError(404, `session ${id} not found`)
  }

  /** List pending tool-permission requests for a session. */
  listPending(id: string): PermissionRequestSnapshot[] {
    return this.permBroker.listPending(this.requireLiveApprovalSession(id))
  }

  /**
   * Resolve a pending tool-permission request.
   *
   * For "allow": `persistForSession=true` promotes the SDK-provided
   * suggestions to the current session scope, so the same tool+args won't
   * prompt again within this Query.
   *
   * For "deny": `interrupt` defaults to false (the model re-plans).
   * `interrupt: true` aborts the turn. Plan reviews do not use this method —
   * they settle through `resolvePlanReview`.
   */
  async decide(
    sid: string,
    pid: string,
    decision:
      | { behavior: 'allow'; persistForSession?: boolean }
      | { behavior: 'deny'; message?: string; interrupt?: boolean },
  ): Promise<void> {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.decide(s, pid, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Resolve a pending plan review with one of the three outcomes. A plan
   *  review carries no session state: approve allows the SubmitPlan call,
   *  revise returns feedback for the same turn, and dismiss interrupts it. */
  async resolvePlanReview(
    sid: string,
    pid: string,
    decision: { action: 'approve' | 'revise' | 'dismiss'; feedback?: string },
  ): Promise<void> {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.resolvePlanReview(s, pid, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /**
   * Resolve a pending AskUserQuestion with user-selected answers.
   *
   * The SDK's built-in AskUserQuestion handler is bypassed via canUseTool
   * deny+message: the `message` ends up in the tool_result block the model
   * sees, so it reads the user's answer as if the tool had produced it.
   *
   * `answers[i]` aligns with the `questions[i]` of the pending request.
   * Each entry is a chosen label (single-select), array of labels
   * (multi-select), or null (skipped).
   */
  answerQuestion(sid: string, pid: string, answers: QuestionAnswer[]): void {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.answerQuestion(s, pid, answers)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Resolve a pending AskUserQuestion with free-form clarification. */
  clarifyQuestion(sid: string, pid: string, feedback: string): void {
    const s = this.requireLiveApprovalSession(sid)
    this.permBroker.clarifyQuestion(s, pid, feedback)
    this.touchMeta(s)
    this.persist(s)
  }

  /**
   * Park a plugin-raised approval (plugin API 2.5) on the session's
   * pending-question channel. The browser renders it through QuestionDialog
   * and answers via the existing answer-question route. Returns `unavailable`
   * when the session is not live; never throws for an absent answerer.
   */
  async requestPluginApproval(
    sid: string,
    request: unknown,
    options: { signal?: AbortSignal; pluginId: string; toolCallId?: string },
  ): Promise<PluginApprovalResult> {
    const normalized = normalizeApprovalRequest(request)
    if (!normalized) throw new HttpError(400, 'invalid plugin approval request')
    const s = this.sessions.get(sid)
    if (!s || s.meta.terminated) return { outcome: 'unavailable', reason: 'Session is not active.' }
    const signal = options.signal ?? new AbortController().signal
    if (signal.aborted) return { outcome: 'cancelled' }
    const approval = { ...normalized, remember: normalized.remember === true }
    return this.permBroker.requestApproval(
      s,
      approval,
      { signal, toolName: `plugin:${options.pluginId}`, toolUseID: options.toolCallId },
      (session, snapshot) => this.notifyGlobalPermissionRequest(session, snapshot),
      (session) => this.notifyPermissionPendingChanged(session),
    )
  }

  /** Global permission-request mirror — for desktop notifications on dormant
   *  sessions. Shared by tool permissions, questions, and plugin approvals. */
  private notifyGlobalPermissionRequest(s: Session, snapshot: PermissionRequestSnapshot): void {
    this.broadcastGlobal({ kind: 'permission_request', sessionId: s.meta.id, request: snapshot })
    // A teammate's first pending request of a wait burst notifies the lead once
    // (pending is already populated when this fires; later concurrent requests
    // see size > 1 and stay quiet). The user answers on the Team page — the
    // lead model only receives a notice.
    if (s.meta.teamRootId && s.meta.teamRootId !== s.meta.id && this.permBroker.pendingCount(s) === 1) {
      void this.teamService.onMemberWaitingApproval(s.meta.id, permissionRequestLabel(snapshot, resolveHostText))
        .catch((err) => log.warn(`[session ${s.meta.id}] team approval notice failed:`, err))
    }
  }

  /** Pending count changed (enqueue / timeout / abort). Rebroadcast the
   *  SessionInfo so the sidebar's pendingPermissionCount badge updates. Skip
   *  if the session was unloaded mid-flight — info(s) would still work but the
   *  broadcast would race the `removed`. */
  private notifyPermissionPendingChanged(s: Session): void {
    if (!this.sessions.has(s.meta.id)) return
    this.broadcastGlobal({ kind: 'update', session: this.info(s) })
  }

  /** Subscription for permission-channel events. */
  subscribePermissions(id: string): {
    iterable: AsyncIterable<PermissionEvent>
    snapshot: PermissionRequestSnapshot[]
    unsubscribe: () => void
  } {
    return this.permBroker.subscribePermissions(this.require(id))
  }

  /** List pending MCP elicitation (auth) requests for a session. */
  listPendingElicitation(id: string): ElicitationRequestUi[] {
    return this.elicitBroker.listPendingElicitation(this.require(id))
  }

  /** Resolve a pending MCP elicitation with the user's decision. */
  decideElicitation(id: string, eid: string, decision: ElicitationDecision): void {
    const s = this.require(id)
    this.elicitBroker.decideElicitation(s, eid, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Subscription for elicitation-channel events. */
  subscribeElicitation(id: string): {
    iterable: AsyncIterable<ElicitationEvent>
    snapshot: ElicitationRequestUi[]
    unsubscribe: () => void
  } {
    return this.elicitBroker.subscribeElicitation(this.require(id))
  }

  /** List pending user dialogs (e.g. refusal fallback) for a session. */
  listPendingDialogs(id: string): UserDialogRequestUi[] {
    return this.dialogBroker.listPendingDialogs(this.require(id))
  }

  /** Resolve a pending user dialog with the user's decision. */
  decideDialog(id: string, did: string, decision: UserDialogDecision): void {
    const s = this.require(id)
    this.dialogBroker.decideDialog(s, did, decision)
    this.touchMeta(s)
    this.persist(s)
  }

  /** Subscription for dialog-channel events. */
  subscribeDialog(id: string): {
    iterable: AsyncIterable<DialogEvent>
    snapshot: UserDialogRequestUi[]
    unsubscribe: () => void
  } {
    return this.dialogBroker.subscribeDialog(this.require(id))
  }

  // --- Per-session subscription + signal broadcast — delegated to
  // SessionEventBroadcaster. Thin proxies (same names) so `this` still
  // satisfies the `SessionBroadcaster` structural interface used by
  // ws.ts / git-broadcast.ts / PumpDeps.broadcaster, and so
  // `vi.spyOn(sm, 'broadcastGitStatusChanged')` in tests keeps working. ---

  subscribeContextUsage(id: string): { iterable: AsyncIterable<unknown>; snapshot?: import('./session-pump.js').LiteContextUsage | undefined; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeContextUsage(id)
  }

  subscribeSessionStats(id: string): { iterable: AsyncIterable<SessionStats>; snapshot?: SessionStats | undefined; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeSessionStats(id)
  }

  subscribePromptSuggestion(id: string): { iterable: AsyncIterable<unknown>; snapshot?: string | null; snapshotSuggestions?: string[] | null; unsubscribe: () => void } | null {
    return this.broadcaster.subscribePromptSuggestion(id)
  }

  subscribeTasks(id: string): { iterable: AsyncIterable<unknown>; snapshot: import('../shared/tasks.js').TaskRecordUi[]; revision?: number; currentRevision?: () => number; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeTasks(id)
  }

  subscribeGitStatus(id: string): { iterable: AsyncIterable<import('./ws-protocol.js').WsGitSnapshot>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeGitStatus(id)
  }

  subscribeTaskList(id: string): { iterable: AsyncIterable<import('./ws-protocol.js').WsTasklistSnapshot>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeTaskList(id)
  }

  broadcastTaskListChanged(id: string): void {
    this.broadcaster.broadcastTaskListChanged(id)
  }

  /** Full derived Task* checklist snapshot for one session (read side for
   *  the tasklist HTTP route). Transcript-derived — no live Query required.
   *  404 for unknown sessions (get throws); derive itself never throws
   *  (empty payload on failure). */
  async tasklistSnapshot(id: string): Promise<import('../shared/task-list.js').TasklistSnapshotPayload> {
    this.get(id)
    return deriveTaskListForSession(id, this.tasklistSource(id))
  }

  /** The provider's durable transcript source for the tasklist derive, or
   *  undefined for providers on the CLI JSONL path. Resolved from the live
   *  session or the persisted meta so DORMANT sessions derive too, then asked
   *  of the provider itself (method-gated — no provider-name branch). Shared
   *  with the broadcaster so the live WS snapshot and the HTTP read take one
   *  path. */
  private tasklistSource(id: string): TasklistSource | undefined {
    const providerName = this.sessions.get(id)?.meta.provider ?? this.store?.get(id)?.provider ?? this.defaultProvider
    return this.providers.get(providerName).tasklistSource?.(id)
  }

  // ── Agent Team ────────────────────────────────────────────────────

  private teamModeEnabled(rootId: string): boolean {
    const live = this.sessions.get(rootId)
    if (live) return live.meta.teamMode === true
    return this.store?.get(rootId)?.teamMode === true
  }

  private teamToolContext(sessionId: string): TeamToolContext | null {
    const state = this.teamSessionState(sessionId)
    const team = state ? teamInfoOf(state, (rootId) => this.teamModeEnabled(rootId)) : undefined
    if (!team) return null
    return {
      rootId: team.rootId,
      selfId: sessionId,
      name: team.name,
      role: team.role,
      enabled: team.enabled,
      writeScopesMode: this.teamService.writeScopesModeOf(team.rootId),
      ...(state?.worktreePath
        ? { worktree: { branch: state.worktreeBranch ?? null, path: state.worktreePath } }
        : {}),
    }
  }

  private teamSessionState(id: string): TeamHostSessionState | undefined {
    const live = this.sessions.get(id)
    if (live) {
      const wt = live.meta.worktree
      const active = live.meta.activeWorktree
      const worktreeBranch = wt?.branch ?? active?.branch ?? undefined
      const worktreePath = wt ? (wt.path ?? live.meta.cwd) : active?.path
      return {
        id,
        teamRootId: live.meta.teamRootId,
        teamName: live.meta.teamName,
        teamParentId: live.meta.teamParentId,
        teamMode: live.meta.teamMode,
        running: live.runtime.turn.running,
        slept: live.meta.slept,
        terminated: live.meta.terminated,
        phase: this.phaseOf(live),
        // Narrow busy signal for team-delivery buffering: an assistant turn
        // or queued user input occupies the session. Unlike `phase`, pending
        // permissions, background subagents and terminals do not count.
        turnInFlight:
          live.runtime.turn.pendingTurns > 0 ||
          live.runtime.turn.turnActive === true ||
          live.services.handle.queueDepth > 0,
        pendingPermissionCount: this.permBroker.pendingCount(live),
        lastTurnSummary: live.runtime.turn.lastTurnSummary,
        ...(live.meta.cwd !== undefined ? { baseCwd: live.meta.cwd } : {}),
        ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
        ...(worktreePath !== undefined ? { worktreePath } : {}),
      }
    }
    const meta = this.store?.get(id)
    if (!meta) return undefined
    const wt = meta.worktree
    const active = meta.activeWorktree
    const worktreeBranch = wt?.branch ?? active?.branch ?? undefined
    const worktreePath = wt ? (wt.path ?? meta.cwd) : active?.path
    return {
      id,
      teamRootId: meta.teamRootId,
      teamName: meta.teamName,
      teamParentId: meta.teamParentId,
      teamMode: meta.teamMode,
      running: false,
      slept: meta.slept,
      terminated: meta.terminated,
      phase: meta.terminated ? 'terminated' : 'dormant',
      pendingPermissionCount: 0,
      hostedElsewhere: this.sessionHeldElsewhere(id, meta.provider),
      ...(meta.cwd !== undefined ? { baseCwd: meta.cwd } : {}),
      ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
    }
  }

  /** Fire-and-forget TeamService idle-boundary hook: flushes queued team
   *  deliveries for a session that became idle without a settled turn (e.g.
   *  interrupt cleanup or an empty background bookend). */
  private notifyTeamSessionIdle(id: string): void {
    void this.teamService.onSessionIdle(id).catch((err) => {
      log.warn(`[session ${id}] team idle delivery flush failed: ${(err as Error).message ?? err}`)
    })
  }

  /** Consume a pending lead-stop suppression token for `id`. Returns true when
   *  the boundary that is ending the member's turn belongs to a lead-initiated
   *  stop and must not flush the member's queued team inbox. */
  private consumeTeamStopSuppression(id: string): boolean {
    if (!this.teamStopSuppressed.has(id)) return false
    this.teamStopSuppressed.delete(id)
    return true
  }

  /** Read-only cross-host ownership probe via the provider's session writer
   *  lease. */
  private sessionHeldElsewhere(id: string, providerName?: string): boolean {
    const name = providerName ?? this.sessions.get(id)?.meta.provider ?? this.store?.get(id)?.provider ?? this.defaultProvider
    try {
      return this.providers.get(name).isSessionHeldElsewhere?.(id) === true
    } catch {
      return false
    }
  }

  /** Team members are derived from SessionMeta (plus live sessions that have
   *  not yet been persisted). Lead's own id is excluded. */
  private listTeamMembers(rootId: string): TeamMemberBinding[] {
    const byId = new Map<string, TeamMemberBinding>()
    for (const meta of this.store?.list() ?? []) {
      if (meta.id === rootId || meta.teamRootId !== rootId || !meta.teamName) continue
      byId.set(meta.id, { id: meta.id, name: meta.teamName, parentId: meta.teamParentId ?? rootId })
    }
    for (const live of this.sessions.values()) {
      if (live.meta.id === rootId || live.meta.teamRootId !== rootId || !live.meta.teamName) continue
      if (!byId.has(live.meta.id)) {
        byId.set(live.meta.id, { id: live.meta.id, name: live.meta.teamName, parentId: live.meta.teamParentId ?? rootId })
      }
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Apply a teammate rename to the session binding/metadata (persisted and
   *  broadcast). The session title follows the new name while it was empty or
   *  still the old teammate name. */
  private async renameTeamMemberSession(sessionId: string, name: string): Promise<void> {
    return this.opLock.run(sessionId, () => {
      const live = this.sessions.get(sessionId)
      if (live) {
        const oldName = live.meta.teamName
        this.patchMeta(live, {
          teamName: name,
          ...(!live.meta.title || live.meta.title === oldName ? { title: name } : {}),
        })
        this.persist(live)
        return
      }
      if (!this.store) throw new HttpError(404, `session ${sessionId} not found`)
      const meta = this.store.get(sessionId)
      if (!meta) throw new HttpError(404, `session ${sessionId} not found`)
      const oldName = meta.teamName
      const nextMeta = this.store.patch(sessionId, {
        teamName: name,
        ...(meta.title === undefined || meta.title === '' || meta.title === oldName ? { title: name } : {}),
      })
      if (!nextMeta) throw new HttpError(404, `session ${sessionId} not found`)
      this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(nextMeta) })
    })
  }

  /** Lead-initiated stop (`team_member_update` action "stop"): interrupt the
   *  member's current turn WITHOUT letting the idle-boundary team-delivery
   *  flush start a new turn. The suppression token is consumed by the pump's
   *  settle hook (result path) or by interrupt's dead-working heal branch; if
   *  neither ran and the member is already idle afterwards, it is dropped so
   *  it cannot swallow a later genuine settle. An idle or dormant member is a
   *  no-op. */
  private async interruptTeamMemberSession(sessionId: string): Promise<void> {
    const state = this.teamSessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.terminated) throw new TeamError('TEAM_TARGET_UNAVAILABLE', 'teammate session is terminated', 409)
    const live = state.running && state.slept !== true && this.sessions.has(sessionId)
    if (!live) return
    // Stop only aborts an assistant turn or queued input; a member that is
    // "working" only because of a background subagent or embedded terminal has
    // no turn to abort (and must not arm a suppression
    // token that could later swallow a genuine settle).
    if (state.turnInFlight !== true) return
    this.teamStopSuppressed.add(sessionId)
    try {
      await this.interrupt(sessionId, { skipTeamIdleFlush: true })
    } catch (err) {
      this.teamStopSuppressed.delete(sessionId)
      throw err
    }
    const after = this.teamSessionState(sessionId)
    if (!after || after.terminated || after.turnInFlight !== true) {
      // No boundary is left to suppress (the heal branch already consumed the
      // token, or no turn remained in flight).
      this.teamStopSuppressed.delete(sessionId)
    }
  }

  /** Lead-initiated sleep (`team_member_update` action "sleep"): unload an idle
   *  live member to dormant. A working member maps to TEAM_MEMBER_NOT_IDLE; an
   *  already-dormant member is a no-op. Unload discards the member's pending
   *  team deliveries with "target session is asleep" (existing wiring). */
  private async sleepTeamMemberSession(sessionId: string): Promise<void> {
    const state = this.teamSessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.terminated) throw new TeamError('TEAM_TARGET_UNAVAILABLE', 'teammate session is terminated', 409)
    if (!state.running || state.slept === true || !this.sessions.has(sessionId)) return
    try {
      await this.sleep(sessionId)
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 409) {
          throw new TeamError(
            'TEAM_MEMBER_NOT_IDLE',
            `teammate "${state.teamName ?? sessionId}" is not idle — wait for its work to finish, or stop an in-flight turn first`,
            409,
          )
        }
        if (err.status === 404) return // raced with an unload: already dormant
        throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate sleep failed: ${err.message}`, 409)
      }
      throw err
    }
  }

  /** Lead-initiated wake (`team_member_update` action "wake"): resume a
   *  dormant/slept member without starting a turn. A live member is a no-op. */
  private async resumeTeamMemberSession(sessionId: string): Promise<void> {
    const state = this.teamSessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.terminated) throw new TeamError('TEAM_TARGET_UNAVAILABLE', 'teammate session is terminated', 409)
    if (state.hostedElsewhere) {
      throw new TeamError(
        'TEAM_TARGET_UNAVAILABLE',
        'teammate session is live in another host instance (web or desktop); cross-host team control is not supported',
        409,
      )
    }
    if (state.running && state.slept !== true && this.sessions.has(sessionId)) return
    try {
      await this.resume(sessionId)
    } catch (err) {
      if (err instanceof HttpError) {
        throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate wake failed: ${err.message}`, 409)
      }
      throw err
    }
  }

  private async spawnTeamMemberSession(
    rootId: string,
    name: string,
    isolation: TeamIsolationMode = 'shared',
  ): Promise<{ sessionId: string }> {
    const liveRoot = this.sessions.get(rootId)
    const root = liveRoot ? liveRoot.meta : this.store?.get(rootId)
    if (!root) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${rootId} not found`, 404)
    const opts = this.baseSpawnOptions({
      provider: root.provider,
      cwd: root.cwd,
      model: root.model,
      permissionMode: root.permissionMode,
      title: name,
      effortLevel: root.effortLevel,
      thinking: root.thinking,
      taskBudget: root.taskBudget,
      autoCompactWindow: root.autoCompactWindow,
      betas: root.betas,
      hooks: root.hooks,
      additionalDirectories: root.additionalDirectories,
      enabledPlugins: root.enabledPlugins,
      preset: root.preset,
      presetRevision: root.presetRevision,
      cliDebug: root.cliDebug,
    }) as Options & {
      provider?: string
      enabledPlugins?: string[]
      memory?: unknown
      cliDebug?: boolean
      preset?: string
      presetRevision?: string
      profileId?: string
      agent?: string
      mcpServers?: Options['mcpServers']
      enabledMcpServers?: string[]
      teamRootId?: string
      teamName?: string
      teamParentId?: string
      teamMode?: boolean
      worktree?: WorktreeInfo
    }
    opts.agent = this.effectiveStartAsAgent(root, 'team spawn', rootId)
    opts.profileId = root.profileId
    opts.memory = coerceMemory(root.memory)
    opts.teamRootId = rootId
    opts.teamName = name
    opts.teamParentId = rootId
    delete opts.teamMode
    await this.applySessionMcpServers(opts, root.mcpServerNames, rootId)

    const id = randomUUID()
    let provisioned: WorktreeInfo | undefined
    if (isolation === 'worktree') {
      if (!this.store) {
        throw new TeamError('TEAM_ISOLATION_FAILED', 'worktree isolation requires a state dir', 400)
      }
      // Cut the member's worktree from the lead's CURRENT workspace HEAD
      // (including an entered/scoped worktree), never a possibly-stale main
      // repo HEAD.
      const baseCwd = liveRoot?.meta.activeWorktree?.path ?? root.activeWorktree?.path ?? root.cwd
      if (!baseCwd) {
        throw new TeamError('TEAM_ISOLATION_FAILED', 'worktree isolation requires a session working directory', 400)
      }
      try {
        const base = await resolveWorktreeBase(baseCwd)
        const prov = await provisionWorktree(this.store.getDir(), id, base.mainRepoPath, {
          baseCwd,
          baseSha: base.baseSha,
        })
        provisioned = {
          mainRepoPath: base.mainRepoPath,
          branch: prov.branch,
          baseSha: prov.baseSha,
          path: prov.worktreePath,
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const status = err instanceof HttpError ? err.status : 400
        throw new TeamError('TEAM_ISOLATION_FAILED', message, status)
      }
      opts.cwd = provisioned.path
      opts.worktree = provisioned
    }

    const prefs = {
      showPinnedUserMessage: root.showPinnedUserMessage,
      autoRecap: root.autoRecap,
      transcriptDetail: root.transcriptDetail,
      appToolsGit: root.appToolsGit,
      firstPartyTools: root.firstPartyTools,
    }
    let info: SessionInfo
    try {
      info = this.spawn(
        id,
        opts,
        undefined,
        undefined,
        liveRoot?.runtime.ramOverrides.skillOverride,
        prefs,
        undefined,
        undefined,
        undefined,
        undefined,
        liveRoot?.runtime.ramOverrides.toolProfile,
      )
    } catch (err) {
      // The worktree was provisioned BEFORE spawn and has no session meta yet,
      // so the normal delete-session cleanup cannot reach it. Explicitly
      // remove the directory/registration (the branch follows the existing
      // keep-branch rule) and rethrow the spawn failure.
      if (provisioned && this.store) {
        await removeWorktreeForSession(this.store.getDir(), id, provisioned, log, provisioned.path)
      }
      throw err
    }
    const sourceFastMode = liveRoot?.meta.fastMode ?? root.fastMode
    if (sourceFastMode) {
      try {
        await this.setFastMode(info.id, true)
      } catch (err) {
        log.warn(`[session ${info.id}] team spawn: re-applying fastMode failed:`, err)
      }
    }
    return { sessionId: info.id }
  }

  private async deliverTeamMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    const id = input.sessionId
    const state = this.teamSessionState(id)
    if (!state) return { ok: false, error: 'target session not found' }
    if (state.terminated) return { ok: false, error: 'target session is terminated' }
    let live = this.sessions.get(id)
    if (!live) {
      if (state.slept) return { ok: false, error: 'target session is asleep' }
      if (state.hostedElsewhere) {
        return {
          ok: false,
          error: `session ${id} is live in another host instance (web or desktop); cross-host team delivery is not supported`,
        }
      }
      try {
        await this.resume(id)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      live = this.sessions.get(id)
    }
    if (!live || live.meta.terminated) return { ok: false, error: 'target session is unavailable' }
    const busyBefore = this.phaseOf(live) === 'working'
    try {
      const sent = await this.send(id, input.text, undefined, undefined, input.origin)
      if (input.steer === true && busyBefore && sent.uuid) {
        try {
          await this.steerQueuedMessage(id, sent.uuid)
        } catch {
          // Steer is best-effort; the prompt keeps its queued slot.
        }
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getTeamSnapshot(id: string): Promise<TeamSnapshot> {
    this.get(id)
    return this.teamService.snapshotForSession(id)
  }

  async subscribeTeam(id: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }> {
    const info = this.get(id)
    const canonicalRoot = info.team?.rootId ?? id
    return this.teamService.subscribe(canonicalRoot)
  }

  /** Enable/disable Team mode on a lead or ordinary session. Disabling keeps
   *  members, tasks and messages; it only flips the switch (and the lead's
   *  `team.enabled` projection) so tools/policy disappear on the next turn. */
  async setTeamMode(id: string, enabled: boolean): Promise<SessionInfo> {
    return this.opLock.run(id, async () => {
      const live = this.sessions.get(id)
      const meta = this.store?.get(id)
      if (!live && !meta) throw new HttpError(404, `session ${id} not found`)
      const current = live ? live.meta : meta!
      const boundRoot = current.teamRootId
      if (boundRoot && boundRoot !== id) {
        throw new TeamError('TEAM_ROOT_REQUIRED', 'team mode can only be changed on the lead session', 400)
      }
      if (!enabled && boundRoot !== id) {
        return live ? this.info(live) : this.infoFromMeta(meta!)
      }
      if (enabled && current.parentId) {
        throw new TeamError('TEAM_ROOT_REQUIRED', 'Side Chats cannot enable team mode', 400)
      }
      const wasEnabled = current.teamMode === true
      if (enabled) {
        await this.teamService.ensureTeam(id)
        // Bump the snapshot revision for a real mode transition so `rev`
        // stays monotonic across toggles (not just task/message mutations).
        if (!wasEnabled) await this.teamService.touchTeam(id)
      } else if (wasEnabled) {
        try {
          await this.teamService.touchTeam(id)
        } catch (err) {
          // A corrupt store must not trap the user in Team mode: still flip
          // the session switch and let the snapshot surface `failure`.
          if (!(err instanceof TeamError && err.code === 'TEAM_STORE_CORRUPT')) throw err
          log.warn(`[team ${id}] mode toggle could not bump store rev (${err.message})`)
        }
      }
      if (live) {
        this.patchMeta(live, {
          teamRootId: id,
          teamName: TEAM_LEAD_NAME,
          teamParentId: undefined,
          teamMode: enabled,
        })
        this.persist(live)
      } else {
        const next = this.store!.patch(id, {
          teamRootId: id,
          teamName: TEAM_LEAD_NAME,
          teamParentId: undefined,
          teamMode: enabled,
        })
        if (!next) throw new HttpError(404, `session ${id} not found`)
        this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(next) })
      }
      for (const member of this.listTeamMembers(id)) {
        const liveMember = this.sessions.get(member.id)
        if (liveMember) {
          this.broadcastGlobal({ kind: 'update', session: this.info(liveMember) })
        } else {
          const memberMeta = this.store?.get(member.id)
          if (memberMeta) this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(memberMeta) })
        }
      }
      await this.teamService.broadcastSnapshot(id)
      return live ? this.info(live) : this.infoFromMeta(this.store!.get(id)!)
    })
  }

  async spawnTeamMember(callerId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }> {
    return this.teamService.spawnMember(callerId, input)
  }

  async teamListAgents(callerId: string): Promise<TeamAgent[]> {
    return this.teamService.listAgents(callerId)
  }

  async teamSendMessage(callerId: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.teamService.sendMessage(callerId, input)
  }

  async teamUpdateMember(callerId: string, input: TeamMemberUpdateInput): Promise<TeamAgent> {
    return this.teamService.updateMember(callerId, input)
  }

  async teamRemoveMember(callerId: string, member: string): Promise<{ sessionId: string; name: string }> {
    return this.teamService.removeMember(callerId, member)
  }

  async teamCreateTask(callerId: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    return this.teamService.createTask(callerId, input)
  }

  async teamListTasks(callerId: string, filter?: { status?: TeamTaskStatus; owner?: string }): Promise<TeamTask[]> {
    return this.teamService.listTasks(callerId, filter)
  }

  async teamGetTask(callerId: string, taskId: string): Promise<TeamTask> {
    return this.teamService.getTask(callerId, taskId)
  }

  async teamUpdateTask(callerId: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.teamService.updateTask(callerId, input)
  }

  /** REST user-write helpers: the user acts as the team lead, so the session
   *  id resolves to its team root (member → lead; plain → itself) and the
   *  write goes through TeamService under the lead's authority. */
  private teamRootOfSession(id: string): string {
    return this.get(id).team?.rootId ?? id
  }

  async createTeamTaskAsUser(id: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    return this.teamService.createTask(this.teamRootOfSession(id), input)
  }

  async updateTeamTaskAsUser(id: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.teamService.updateTask(this.teamRootOfSession(id), input)
  }

  async sendTeamMessageAsUser(id: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.teamService.sendMessage(this.teamRootOfSession(id), input)
  }

  /** Team settings user write (acts as the team lead): advisory/enforced
   *  writeScopes mode. Returns the fresh snapshot. */
  async setTeamWriteScopesModeAsUser(id: string, mode: unknown): Promise<TeamSnapshot> {
    return this.teamService.setWriteScopesMode(this.teamRootOfSession(id), mode)
  }

  /** Rename a teammate as the user (acting as the team lead). `:id` resolves
   *  to the team root; returns the renamed member session + fresh snapshot. */
  async renameTeamMemberAsUser(id: string, memberId: string, name: string): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    const renamed = await this.teamService.renameMember(rootId, memberId, name)
    return { session: this.get(renamed.sessionId), team: await this.getTeamSnapshot(rootId) }
  }

  subscribeMessageStatus(id: string): {
    iterable: AsyncIterable<WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges>
    unsubscribe: () => void
  } | null {
    return this.broadcaster.subscribeMessageStatus(id)
  }

  subscribeSessionRecap(id: string): {
    iterable: AsyncIterable<unknown>
    snapshot: SessionRecap | undefined
    unsubscribe: () => void
  } | null {
    return this.broadcaster.subscribeSessionRecap(id)
  }

  subscribeCommandChanges(id: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeCommandChanges(id)
  }

  subscribeHookRuns(id: string): {
    iterable: AsyncIterable<HookRuntimeEvent>
    snapshot: HookRunRecord[]
    unsubscribe: () => void
  } | null {
    return this.broadcaster.subscribeHookRuns(id)
  }

  recordHookRun(id: string, event: HookRuntimeEvent): void {
    this.broadcaster.recordHookRun(id, event)
  }

  /** Reconcile a session's folded task map against the authoritative in-flight
   *  list the CLI hands to the Stop hook at turn end. No-op for a session that
   *  was unloaded between the hook firing and this callback. See
   *  reconcileTasksFromStopHook in session-pump.ts for the sweep rules.
   *
   *  Before the generic sweep, background-subagent watchers whose agent has
   *  LEFT the in-flight list are settled from their transcripts — the CLI's
   *  list is the only reliable finality signal for async subagents (their
   *  SubagentStop hook also fires at pauses, so settling there prematurely
   *  completed paused subagents; the list cannot lie about membership). The
   *  settlement re-broadcasts the sidebar count when it changed: each agent
   *  transition (pause, wake, finish) injects a notification turn whose end
   *  fires this hook, so the count self-corrects within one turn cycle. */
  async reconcileTasksFromStopHook(id: string, tasks: StopHookTaskSummary[]): Promise<void> {
    const s = this.sessions.get(id)
    if (!s) return
    const live = new Set(tasks.map((t) => t.id))
    // Awaited BEFORE the sweep: the synthesized 'completed' (transcript read)
    // must land before the sweep would mark the same record 'stopped'.
    const settled = await this.backgroundWatchers.settleUnlisted(s, live)
    // Re-resolve by id: the session may have been unloaded or replaced while
    // the transcript reads were in flight.
    const current = this.sessions.get(id)
    if (!current) return
    const swept = reconcileTaskMapFromStopHook(current, tasks)
    // The sweep mutates session.runtime.tasks.tasks OUTSIDE the pump loop (no deps there),
    // so persist its outcome explicitly — gated on its "anything changed"
    // boolean to avoid no-op writes. `settled`'s folds are persisted by the
    // watcher's applyTaskEvent wrapper, which runs per synthesized frame.
    if (swept) this.persistTasks(current)
    if (settled || swept) {
      // The task map (and with it the sidebar's backgroundSubagentCount)
      // changed — re-broadcast the info frame so the count dot updates in
      // the same tick as the CLI's authoritative list. One frame per Stop
      // hook, after both the settlement and the sweep have touched the map.
      this.broadcastGlobal({ kind: 'update', session: this.info(current) })
    }
  }

  broadcastCommandsChanged(id: string, commands: unknown[]): void {
    this.broadcaster.broadcastCommandsChanged(id, commands)
  }

  subscribeSessionCleared(id: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null {
    return this.broadcaster.subscribeSessionCleared(id)
  }

  /** Broadcast a `session-cleared` signal to every subscriber of the given
   *  session. See SessionEventBroadcaster.broadcastSessionCleared.
   *  `clearedGeneration` is the server's authoritative post-reset generation
   *  (spec §8.3) so the client arms its stale-page floor from it. */
  broadcastSessionCleared(id: string, clearedGeneration?: number): void {
    this.broadcaster.broadcastSessionCleared(id, clearedGeneration)
  }

  /** Broadcast a `git-snapshot` frame to every session sharing the
   *  trigger's group key. See SessionEventBroadcaster.broadcastGitStatusChanged. */
  broadcastGitStatusChanged(id: string, opts?: { snapshot?: Partial<import('./session-broadcaster.js').GitSnapshotPayload> }): void {
    this.broadcaster.broadcastGitStatusChanged(id, opts)
  }

  gitGroupKeyOf(sessionId: string): string | null {
    return this.broadcaster.gitGroupKeyOf(sessionId)
  }

  gitGroupLivePeer(sessionId: string): string | null {
    return this.broadcaster.gitGroupLivePeer(sessionId)
  }

  /** Consume hook wired into each session's input pushable (see spawn /
   *  autoResume). Fires the instant the SDK reads a turn off the queue —
   *  either because it was buffered while a previous turn ran, or handed
   *  off directly to a blocked consumer. We:
   *    1. Filter to top-level user messages. Tool results and sub-agent
   *       outputs flow through the same Query stream but never through
   *       THIS pushable, so in practice everything here is a user turn;
   *       the guard is defence-in-depth and mirrors the pump's drop rule.
   *    2. Stamp `consumedAt` on the message object we were handed. That is
   *       the SDK-bound CLONE (dispatchUserMessage isolates provider-side
   *       mutation), so it is NOT the object the history ring holds.
   *    3. Stamp the ring's own copy too, by uuid. This is the path that
   *       matters for a client with no cached transcript: replay is all it
   *       gets, and a ring entry without `consumedAt` renders as permanently
   *       'queued'. Scanning from the tail finds a just-sent turn in the
   *       first few comparisons; the same timestamp is reused so the ring and
   *       the frame agree, and stampConsumedAt is first-wins so a
   *       crash-recovery re-enqueue can't move it. (The idle direct-hand-off
   *       case runs BEFORE the message reaches the ring — dispatchUserMessage
   *       carries the stamp across for that one.)
   *    4. Broadcast a live `message-consumed` signal so currently-attached
   *       tabs flip the bubble without waiting for a replay. */
  /** Provider 的 onSupplementDelivered 回调落点（spec §6.2）：一条 steered
   *  消息在钩子边界投递完成。ring 条目打 injectedAt（重放正确性的 durable
   *  半边）、steeredInFlight 清项、sidecar 更新、live 帧广播。ok=false 仅
   *  出现在 handle 销毁路径（aborted）——条目随 session 终结，不标记。 */
  private onSupplementDelivered(id: string, uuid: string, outcome: SupplementOutcome): void {
    const s = this.sessions.get(id)
    if (!s) return
    if (!outcome.ok) {
      // aborted = handle 销毁（unload / respawn 的统一路径）：
      // supplement 已不可投递——清掉 in-flight 跟踪，否则残留 uuid 随
      // 会话存活（终审 Important #2）。ring 条目保留无终态的 steeredAt，
      // 客户端按 orphan 规则渲染（spec §8.3）。
      s.runtime.dispatch.steeredInFlight.delete(uuid)
      return
    }
    // 与 onInputConsumed 相同的后向 uuid 扫描：只认主线程用户帧。
    for (let i = s.runtime.transcript.history.length - 1; i >= 0; i--) {
      const entry = s.runtime.transcript.history[i] as ({ type?: string; uuid?: string } | undefined)
      if (entry?.type === 'user' && entry.uuid === uuid) {
        stampInjectedAt(entry)
        break
      }
    }
    s.runtime.dispatch.steeredInFlight.delete(uuid)
    // Dispatch-ledger retention (review #8): a delivered supplement is no longer
    // undelivered/drainable — drop its ledger entry.
    s.runtime.dispatch.dispatchLedger?.delete(uuid)
    void this.steeredStore.markInjected(id, uuid, Date.now())
    this.pushMessageStatus(id, { kind: 'message-steered', sessionId: id, uuid, state: 'injected' })
    log.info(`[session ${id}] steered ${uuid.slice(0, 8)} injected at ${outcome.boundary}`)
  }

  /** Turn-end fallback（spec §6.3，pump 的 onTurnSettling 落点）：在 turn 终结
   *  时（`settlesTurn` 为 true）关闭 steering admission，并 drain 全部未投递
   *  的 supplement 逐条转回 SDK 输入队列——零丢失保证。必须在 result 处理器
   *  的 moreQueued 检查之前调用（pump 已保证），requeue 后的条目要被
   *  queueDepth 检查看见。
   *
   *  `settlesTurn` 由 pump 分类：empty bookend（后台任务完成，无 local_command）
   *  出现在外层 turn 进行中，不是 turn 结束——no-op：既不关闸，也不把待注入
   *  的 steer 提前 requeue。local-command 的 empty result（手动 /compact）
   *  **是** turn 终结，必须关闸——否则 compact 后空闲期的下一条纯文本消息会
   *  被 steer 进一个不存在的 turn（2026-11-19 卡死会话的根因之一）。 */
  private drainAndRequeueSteered(s: Session, settlesTurn: boolean): void {
    if (!settlesTurn) return
    s.services.handle.noteTurnSettled?.()
    this.requeueSteeredLeftovers(s, s.services.handle.drainSupplements?.() ?? [])
  }

  /** Requeue 一组已 drain 的 steer 余量（turn 结束与 plain interrupt 共用，
   *  spec §6.3/§6.4）。每条：原文转投 SDK 输入队列 → ring 条目打
   *  requeuedAt → promptUuids 补录（此刻起才会 echo）→ sidecar 更新 →
   *  message-steered {state:'requeued'} 帧。 */
  private requeueSteeredLeftovers(s: Session, leftovers: Array<{ uuid: string }>): void {
    for (const { uuid } of leftovers) {
      const userMsg = s.runtime.dispatch.steeredInFlight.get(uuid)
      s.runtime.dispatch.steeredInFlight.delete(uuid)
      if (!userMsg) continue
      const at = stampRequeuedAt(userMsg)
      // 【补录】requeue 后它就是一条普通 prompt——此刻才进 ledger（spec §6.3；
      // 漏掉会让消费事实 c 无落点，撤回/自愈探针读不到它）。
      // Record BEFORE enqueue: a provider that consumes synchronously (the
      // native direct hand-off stamps c inside enqueueUserMessage) would else
      // consume an entry that does not exist yet.
      this.recordPromptUuid(s, userMsg)
      s.services.handle.enqueueUserMessage({ ...userMsg })
      void this.steeredStore.markRequeued(s.meta.id, uuid, at)
      this.pushMessageStatus(s.meta.id, { kind: 'message-steered', sessionId: s.meta.id, uuid, state: 'requeued' })
      log.info(`[session ${s.meta.id}] steered ${uuid.slice(0, 8)} requeued as next-turn prompt`)
    }
  }

  private onInputConsumed(id: string, msg: AgentUserMessage): void {
    if (msg.type !== 'user') return
    if (msg.parent_tool_use_id != null) return
    const consumedAt = stampConsumedAt(msg)
    const uuid = (msg as { uuid?: string }).uuid
    if (typeof uuid !== 'string') return
    const s = this.sessions.get(id)
    if (s) {
      // Dispatch-ledger retention (review #8): a consumed entry is no longer
      // drainable, so drop it — the ledger holds only the unconsumed set the
      // rebuild drain needs, not every payload for the session lifetime.
      s.runtime.dispatch.dispatchLedger?.delete(uuid)
      // Consumption is the turn-start signal for BOTH providers: the SDK
      // read the prompt off the input queue, so a turn is under way and an
      // aborted result stays owed until `result` clears it. A shouldQuery:false
      // control message (the compact hand-off seed) joins the conversation
      // without starting a turn — it must not arm turn state.
      if ((msg as { shouldQuery?: boolean }).shouldQuery !== false) {
        s.runtime.turn.turnActive = true
        // The consumption fact on the ledger entry: withdrawal eligibility
        // and the interrupt dead-state heal read `c`, not echo pairing.
        const list = s.runtime.dispatch.promptUuids
        if (list) {
          const idx = list.findIndex((e) => e.u === uuid && e.c == null)
          if (idx >= 0) list[idx] = { ...list[idx], c: consumedAt }
        }
      }
      // Providers that never replay a top-level user prompt (the native
      // provider) persist the app-minted uuid themselves, so consumption is
      // also the pairing point; without this every sent prompt stays unpaired
      // and `promptUuids` grows without bound. Claude keeps the SDK-echo
      // pairing in onPromptEcho (exact uuid).
      if (s.services.handle.echoesUserPrompts === false) {
        const list = s.runtime.dispatch.promptUuids
        if (list) {
          const idx = list.findIndex((e) => e.v == null && e.u === uuid)
          if (idx >= 0) list[idx] = { ...list[idx], v: uuid }
        }
      }
      for (let i = s.runtime.transcript.history.length - 1; i >= 0; i--) {
        const entry = s.runtime.transcript.history[i] as { type?: string; uuid?: string } | undefined
        if (entry?.type === 'user' && entry.uuid === uuid) {
          stampConsumedAt(entry, consumedAt)
          break
        }
      }
      // Process deferred snapshot anchors: if this uuid was deferred at
      // send time (session was working), capture now and record the anchor.
      // MUST use captureAnchorNow — captureAnchor re-checks idle, and at
      // consume time pendingTurns is still >= 1, which would re-defer
      // forever and orphan the anchor.
      const anchors = s.runtime.dispatch.pendingSnapshotAnchors
      if (anchors) {
        const idx = anchors.indexOf(uuid)
        if (idx !== -1) {
          anchors.splice(idx, 1)
          if (anchors.length === 0) s.runtime.dispatch.pendingSnapshotAnchors = undefined
          this.captureAnchorNow(id, s, uuid)
        }
      }
    }
    this.pushMessageStatus(id, { kind: 'message-consumed', sessionId: id, uuid, consumedAt })
  }

  /** Broadcast a recap-update payload to per-session subscribers AND
   *  fan out a global session-update so the sidebar (which mirrors
   *  SessionInfo.recap onto its session cards) stays in sync without
   *  needing a separate frame. Called by the RecapManager via the
   *  broadcastRecap dep. `recap` is undefined to mean "cleared" — both
   *  the per-session frame and the SessionInfo projection encode that
   *  as undefined. */
  private broadcastSessionRecap(id: string, recap: SessionRecap | undefined): void {
    const s = this.sessions.get(id)
    if (!s) return
    // Per-session recap channel — drives live UI on the active panel.
    if (s.runtime.channels.recapSubscribers.size > 0) {
      const frame = { kind: 'session-recap-update' as const, sessionId: id, recap }
      for (const sub of s.runtime.channels.recapSubscribers) {
        try { sub.push(frame) } catch { /* subscriber dead — skip */ }
      }
    }
    // Global session-update — sidebar / other tabs see the new recap
    // through the same SessionInfo projection used everywhere else.
    this.broadcastGlobal({ kind: 'update', session: this.info(s) })
  }

  /** Shared manual/auto compact input. Claude has no occurrence provider and
   * retains byte-for-byte legacy summarizer input; native gets a private,
   * bounded attachment projection and an effective-model media request. */
  private async summarizeMergedForCompact(s: Session, merged: SDKMessage[], signal?: AbortSignal, customInstructions?: string): Promise<string> {
    let hasAttachments = false
    let options: {
      attachmentContent: readonly unknown[]
      effectiveModel?: string
      hasNativeMedia: boolean
    } | undefined
    const occurrences = s.services.handle.getAttachmentOccurrences?.()
    if (occurrences) {
      const projection = await buildCompactAttachmentContent(merged, occurrences, {
        uploadStore: this.uploadStore,
        stateDir: this.store!.getDir(),
      })
      hasAttachments = projection.hasAttachments
      if (hasAttachments) {
        options = {
          attachmentContent: projection.content,
          effectiveModel: s.services.handle.getEffectiveSettings?.().model ?? s.meta.model,
          hasNativeMedia: projection.hasNativeMedia,
        }
      }
    }
    const summary = await summarizeForCompact(merged, this.auxTargetFor(s.meta.id, 'recap'), {
      ...options,
      signal,
      customInstructions,
      onUsage: (usage, model) => this.auxUsage.record(s.meta.id, 'compactSummary', usage, model),
    })
    // A summarizer mock/provider that resolves blank must never turn an
    // attachment-bearing compact into a destructive plain clear.
    if (!summary && hasAttachments) {
      throw new HttpError(422, 'empty compact summary for attachment input')
    }
    return summary
  }

  /** Compact summarizer input: the ordinary main+subagent merged view plus
   *  durable native skill instructions anchored to their raw user turns. The
   *  projection is deliberately a copy — the rings, disk history and search
   *  continue to expose only the user's original invocation. */
  private mergedHistoryForCompaction(s: Session): SDKMessage[] {
    const merged = this.mergedHistory(s)
    const entries = s.services.handle.getSkillCompactionEntries?.()
    if (!entries?.length) return merged

    const bodiesByAnchor = new Map<string, string[]>()
    for (const entry of entries) {
      const bodies = bodiesByAnchor.get(entry.afterUserUuid)
      if (bodies) bodies.push(entry.body)
      else bodiesByAnchor.set(entry.afterUserUuid, [entry.body])
    }
    const projected: SDKMessage[] = []
    for (const message of merged) {
      projected.push(message)
      if (message.type !== 'user' || message.parent_tool_use_id !== null || !message.uuid) continue
      const bodies = bodiesByAnchor.get(message.uuid)
      if (!bodies) continue
      for (const body of bodies) {
        projected.push({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: body }] },
          parent_tool_use_id: null,
          uuid: randomUUID(),
          session_id: s.meta.id,
        })
      }
    }
    return projected
  }

  /** Chronological merged view of both history rings (sort by receivedAt).
   *  This is the ONLY read surface for the rings — replay (subscribe),
   *  snapshots (getHistory), fork/discard seeds, and the compact summarizer
   *  input all go through it, preserving the exact ordering contract the old
   *  single mixed ring had. Every frame in either ring is stamped (pump
   *  stamps before pushing; the spawn seed split stamps), and the stamps are
   *  monotonic (see stampReceivedAt) — so the sort is a strict total order
   *  equal to arrival order. A plain Date.now() here would NOT suffice:
   *  same-ms frames tie, and a stable sort over `[...main, ...sub]` would
   *  float same-ms subagent frames after every main frame. */
  private mergedHistory(s: Session): SDKMessage[] {
    return [...s.runtime.transcript.history, ...s.runtime.transcript.subagentHistory].sort(
      (a, b) =>
        ((a as { receivedAt?: number }).receivedAt ?? 0) -
        ((b as { receivedAt?: number }).receivedAt ?? 0),
    )
  }

  /**
   * Subscribe to live events. Returns the AsyncIterable the caller streams
   * to clients. Transcript history is NOT attached — the seq-window
   * protocol pages it over REST (GET /sessions/:id/messages).
   */
  subscribe(id: string, opts?: { orderedRebase?: boolean }): { iterable: AsyncIterable<SessionLiveFrame>; unsubscribe: () => void } {
    const s = this.require(id)
    const subId = randomUUID()
    const sub = createAsyncSubscription<SessionLiveFrame>(() => {
      s.runtime.channels.subscribers.delete(subId)
      this.subscriptionHub.detach(id, subId)
      // Capability change (spec §8.1, Task 4): a departing subscriber can clear
      // the last incapable blocker (or remove the capable consumer). Re-evaluate.
      this.schedulePendingRebuilds(id)
    })
    const sdkSub: Subscriber = {
      id: subId,
      push: sub.push,
      end: sub.end,
      get closed() { return sub.closed },
    }
    s.runtime.channels.subscribers.set(subId, sdkSub)
    // A browser subscribe (opts present — frame-bridge always passes it)
    // registers its ordered-rebase capability in the manager-owned hub.
    // Internal consumers (subscribeLiveSubagentFrames, plugin sources) pass
    // no opts and must NOT count as incapable subscribers blocking rebuilds.
    // The hub entry delegates `closed` to the live subscription, so a queue
    // ended by teardown/overflow stops counting even before detach runs.
    if (opts) {
      this.subscriptionHub.attach(id, {
        id: subId,
        push: (frame) => sdkSub.push(frame as SessionLiveFrame),
        get closed() { return sub.closed },
        orderedRebase: opts.orderedRebase === true,
      })
      // Capability change (spec §8.1, Task 4): a capable browser attaching is the
      // consumer the auto-rebuild waits for (e.g. the first reconnect after a
      // process recovery). Re-evaluate a pending rebuild now that one is present.
      this.schedulePendingRebuilds(id)
    }

    return {
      iterable: sub.iterable,
      unsubscribe: () => {
        sub.end()
        s.runtime.channels.subscribers.delete(subId)
        this.subscriptionHub.detach(id, subId)
        // Capability change (spec §8.1, Task 4): end() does NOT run the iterator
        // cleanup callback, so the detach re-evaluation must also fire here.
        this.schedulePendingRebuilds(id)
      },
    }
  }

  /**
   * Attach a plugin outbound subscriber to a live session's fan-out (the
   * `pluginSubscribers` map — separate from browser `subscribers`). `onFrame`
   * receives the same `shouldBroadcastMessage`-filtered SDK frames browser
   * subscribers see, plus the ordered-rebase reset envelope. Returns null when
   * the session is not live (unknown or dormant). The release is idempotent;
   * session teardown (`endAllSubscribers`) ends this subscriber and calls
   * `onEnd` (not an explicit `unsubscribe()`), so the plugin can drop its
   * handle and re-subscribe when the session is live again.
   */
  subscribePluginFrames(
    id: string,
    onFrame: (frame: SessionLiveFrame) => void,
    onEnd?: () => void,
  ): { unsubscribe(): void } | null {
    const s = this.sessions.get(id)
    if (!s) return null
    const subId = randomUUID()
    const sub: Subscriber = {
      id: subId,
      closed: false,
      push: (frame) => {
        if (sub.closed) return
        onFrame(frame)
      },
      end: () => {
        if (sub.closed) return
        sub.closed = true
        s.runtime.channels.pluginSubscribers.delete(subId)
        onEnd?.()
      },
    }
    s.runtime.channels.pluginSubscribers.set(subId, sub)
    return {
      unsubscribe: () => {
        if (sub.closed) return
        sub.closed = true
        s.runtime.channels.pluginSubscribers.delete(subId)
      },
    }
  }

  /** Attach a callback to the existing per-session live fan-out for a
   *  provider-owned subagent transcript source. Dormant sessions deliberately
   *  return null: their source serves a disk reset and must not resume them.
   *  Unknown ids remain a real 404 rather than being mislabeled as dormant.
   *  `onTermination` receives unexpected EOF (including queue overflow) and
   *  callback failures; normal cleanup suppresses any late notification. */
  subscribeLiveSubagentFrames(
    id: string,
    emit: (frame: SDKMessage) => void,
    onTermination: (error: Error) => void,
  ): (() => void) | null {
    if (!this.sessions.has(id)) {
      this.requireKnownSession(id)
      return null
    }
    const sub = this.subscribe(id)
    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      sub.unsubscribe()
    }
    const terminate = (error: Error) => {
      if (stopped) return
      stop()
      onTermination(error)
    }
    void (async () => {
      try {
        for await (const frame of sub.iterable) {
          // The primary queue also carries control frames (spec §8.1/§8.3) —
          // the ordered-rebase envelope and the rebuild-waiting status. Neither
          // is an SDK frame nor a subagent frame.
          const kind = (frame as { kind?: string }).kind
          if (kind === 'transcript-rebased' || kind === 'rebuild-waiting') continue
          emit(frame as SDKMessage)
        }
        terminate(new Error(`live subagent frame subscription for session ${id} ended unexpectedly`))
      } catch (err) {
        terminate(err instanceof Error ? err : new Error(String(err)))
      }
    })()
    return stop
  }

  /** One orphan-worktree sweep, invoked by the health monitor's 60s GC
   *  tick (fire-and-forget — the sweep is best-effort and never throws).
   *  A dir under <stateDir>/worktrees is orphaned when no session claims
   *  it: the claimed set is snapshotted ONCE per tick — every persisted
   *  meta's and live session's worktree.path AND cwd — so /clear-inherited
   *  dirs (successor Y claims the predecessor-named path) and legacy
   *  path-less metas (whose cwd IS the worktree dir) are spared, with no
   *  per-directory store scans. */
  private sweepOrphansTick(): void {
    const store = this.store
    if (!store) return
    const claimedDirs = new Set<string>()
    for (const m of store.list()) {
      if (m.worktree?.path) claimedDirs.add(m.worktree.path)
      if (m.cwd) claimedDirs.add(m.cwd)
    }
    for (const s of this.sessions.values()) {
      if (s.meta.worktree?.path) claimedDirs.add(s.meta.worktree.path)
      if (s.meta.cwd) claimedDirs.add(s.meta.cwd)
    }
    void sweepOrphanWorktrees(store.getDir(), { claimedDirs, log }).then((n) => {
      if (n > 0) log.info(`[worktree-gc] swept ${n} orphaned worktree dir(s)`)
    })
  }

  /** Record retained image payload: the bounded ring and the unbounded seq
   *  store, as separate gauges so neither double-counts the other. The health
   *  monitor's 60s tick calls this, so the measurement adds no timer. */
  private async recordRetentionMetrics(): Promise<void> {
    try {
      const sessions = [...this.sessions.values()]
      const ring = ringImagePayload(sessions.map((s) => s.runtime.transcript))
      let transcriptImages = 0
      let transcriptBytes = 0
      for (const session of sessions) {
        const payload = this.transcriptStores.get(session.meta.id)?.store.imagePayload()
        if (payload !== undefined) {
          transcriptImages += payload.images
          transcriptBytes += payload.bytes
        }
      }
      metrics.gauge('session_ring_images', ring.images)
      metrics.gauge('session_ring_image_base64_bytes', ring.bytes)
      metrics.gauge('session_transcript_images', transcriptImages)
      metrics.gauge('session_transcript_image_base64_bytes', transcriptBytes)
    } catch (err) {
      log.warn(`retention metrics failed: ${(err as Error).message ?? err}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Transcript seq store (transcript seq refactor, Task 3)
  //
  // The seq space is the server-authoritative transcript cursor: every
  // durable (renderable) message gets a monotonically increasing seq at
  // ingestion, persisted to an append-only ndjson sidecar so the numbering
  // survives restarts. Three ingestion points feed it, all converging on
  // recordTranscriptFor:
  //   1. the pump's durable-frame ingest (PumpDeps.onDurableMessage →
  //      ingestDurableMessage), BEFORE the ring append + broadcast — assistant
  //      / result / broadcast-system / tool_use_summary frames. Result /
  //      completion frames first pass the live rebuild-trigger detector
  //      (spec §8.1, auto-rebuild Task 3): an anomaly is persisted rebuild-
  //      pending and suppressed (no seq, no ring, no broadcast) instead of
  //      head-appended;
  //   2. pushToSession — top-level user prompts (the pump drops the SDK's
  //      echo of those, so the pushToSession copy is the only one);
  //   3. seedCompactSummary — the synthetic compact boundary + hand-off seed.
  // Reads go through getTranscriptWindow (page) / transcriptHead (cursor).
  // ---------------------------------------------------------------------------

  /** Get (or lazily create) a session's seq-store holder. Synchronous and
   *  I/O-free: the store starts EMPTY and unreconciled — reconciling against
   *  the sidecar + on-disk JSONL happens in ensureTranscriptReconciled. */
  private getOrCreateTranscript(id: string): TranscriptHolder {
    if (this.isSessionDeleteTombstoned(id)) {
      // A late pump/reconcile must not recreate durable state after permanent
      // deletion. Return a tombstoned writer instead of a fresh appendable one.
      const sidecar = new TranscriptSidecar(this.store?.getDir(), id)
      sidecar.tombstone()
      return { store: new TranscriptStore(id), sidecar, reconciled: true, degraded: false }
    }
    let t = this.transcriptStores.get(id)
    if (!t) {
      t = {
        store: new TranscriptStore(id),
        sidecar: new TranscriptSidecar(this.store?.getDir(), id),
        reconciled: false,
        degraded: false,
      }
      this.transcriptStores.set(id, t)
    }
    return t
  }

  /** Seq-assign one message at ring-ingestion time. Runs the shared
   *  renderability gate (isRenderableSdkMessage inside
   *  recordTranscriptMessage): durable frames get a store seq + a
   *  fire-and-forget sidecar append; ephemeral / sidechain / non-broadcast
   *  system frames allocate nothing. The seq→message association lands in
   *  seqByMessage so the WS frame path (Task 5) can stamp it onto live
   *  frames without re-walking the store. */
  private recordTranscriptFor(sessionId: string, msg: SDKMessage): void {
    const t = this.getOrCreateTranscript(sessionId)
    // Degraded fence (spec §10): a failed-reconcile holder accepts no durable
    // append — the frame gets no seq and no sidecar row, so the degraded seq
    // space does not grow with frames it cannot persist. Recovery re-hydrates
    // from the sidecar + provider log on a successful retry.
    if (t.degraded) return
    const seq = recordTranscriptMessage(t, msg)
    // Capture the generation AT ASSIGNMENT (spec §8.3): after an ordered
    // rebuild, this message object must still serialize with the generation
    // its seq was allocated in, or a stale queued frame would carry an old
    // seq under the new generation and collide with the rebuilt space.
    if (seq !== null) this.seqByMessage.set(msg, { seq, generation: t.store.generation })
  }

  /** Live durable-frame ingest — the pump's onDurableMessage dep (spec §8.1,
   *  Task 3). Result/completion frames pass the pure rebuild-trigger detector
   *  BEFORE recordTranscriptFor: on 'rebuild-required' the frame is handed to
   *  beginTranscriptRebuild (durable rebuild-pending + admission closure) and
   *  the returned verdict tells the pump to suppress its ring append +
   *  broadcast — the triggering frame is NEVER head-appended into the
   *  projection it would invert. Every other frame keeps the existing fast
   *  path (recordTranscriptFor) unchanged. */
  private ingestDurableMessage(s: Session, msg: SDKMessage): 'rebuild-required' | void {
    if (this.detectLiveRebuildTrigger(s, msg)) return 'rebuild-required'
    this.recordTranscriptFor(s.meta.id, msg)
  }

  /** Whether a live result/completion frame is a genuine chronology anomaly
   *  that must signal REBUILD_REQUIRED instead of a tail append (spec §8.1).
   *  Builds the lightweight in-memory projection (NO provider-log read, NO
   *  per-entry semantic hashing — the per-result perf constraint) and runs the
   *  pure detector. On anomaly: arms the single-flight rebuild admission (the
   *  durable rebuild-pending persist is fire-and-forget; beginTranscriptRebuild
   *  reserves the flag SYNCHRONOUSLY before its await, so admission is closed
   *  before the pump continues) and returns true so the caller suppresses the
   *  frame. A second anomaly while admission is already pending is suppressed
   *  without a second pending op (single-flight) — the result-frame sidecar the
   *  pump records independently still carries its payload into the rebuild's
   *  canonical compose. */
  private detectLiveRebuildTrigger(s: Session, msg: SDKMessage): boolean {
    const m = msg as { type?: string; subtype?: string; uuid?: unknown }
    const isResult = m.type === 'result'
    const isCompletion = m.type === 'system' && m.subtype === 'task_notification'
    if (!isResult && !isCompletion) return false
    // Only frames that would actually enter the seq space can invert it (the
    // renderability gate rejects sidechain / meta / non-broadcast frames).
    if (!isRenderableSdkMessage(msg as Parameters<typeof isRenderableSdkMessage>[0])) return false
    // Empty result bookends are excluded before identity/placement (spec §5.1).
    if (isResult && isEmptyResultFrame(msg as { type?: string })) return false
    const t = this.transcriptStores.get(s.meta.id)
    // No store yet (nothing to invert) or degraded (the retry fence owns recovery).
    if (!t || t.degraded) return false

    const old: ProjectionEntry[] = []
    for (let seq = 0; seq < t.store.headSeq; seq++) {
      const row = t.store.messageAt(seq)
      if (!row) continue
      old.push({
        occurrenceId: `seq:${seq}`,
        msg: row.msg,
        source: liveProjectionSource(row.msg),
        aliases: [],
        evicted: t.store.isEvicted(seq),
      })
    }
    const incoming: ProjectionEntry = {
      occurrenceId: 'live:incoming',
      msg,
      source: isResult ? 'result' : 'app',
      aliases: [],
      evicted: false,
    }
    if (detectRebuildTrigger(old, incoming, { assistantUuid: s.runtime.turn.lastAssistantUuid ?? null }) === 'append-only') return false

    const uuid = typeof m.uuid === 'string' ? m.uuid : null
    log.info(
      `[session ${s.meta.id}] live chronology anomaly: ${isResult ? 'result' : 'completion'} ` +
      `${uuid ?? '(uuid-less)'} belongs before the transcript tail — REBUILD_REQUIRED`,
    )
    metrics.count('transcript_live_rebuild_trigger_total', { kind: isResult ? 'result' : 'completion' })
    if (t.rebuildAdmissionPending === true) return true // already armed; suppress only
    const op: PendingOperation = {
      operationId: uuid ?? `live-anomaly-${randomUUID()}`,
      entry: {
        // The SAME content-hash identity reconcileOrdered derives, so the
        // recovered pending op matches its canonical occurrence (include-once).
        occurrenceId: occurrenceIdOf(msg, this.occurrenceCtx(msg)),
        msg,
        source: isResult ? 'result' : 'app',
        aliases: [],
        evicted: false,
      },
    }
    // beginTranscriptRebuild restores admission on a fsync failure. Retry once
    // so a transient write error does not strand the anomaly suppressed with no
    // rebuild armed. If the retry ALSO fails, the frame stays suppressed and
    // admission is open: no auto-rebuild is armed, and recovery is a later
    // reconcile/retry — for a RESULT the pump's independent result-frame sidecar
    // record still carries the payload into that reconcile's canonical compose;
    // a COMPLETION revision keeps its prior copy in the store (uuid dedup). The
    // failure is logged loudly rather than silently head-appending the inversion.
    void this.beginTranscriptRebuild(s.meta.id, op).catch((err) => {
      log.warn(`[session ${s.meta.id}] rebuild-pending persist failed for live anomaly (retrying once): ${(err as Error).message ?? err}`)
      void this.beginTranscriptRebuild(s.meta.id, op).catch((err2) => {
        log.error(`[session ${s.meta.id}] rebuild-pending persist failed twice; anomalous frame stays suppressed (admission restored), recover via reconcile/retry: ${(err2 as Error).message ?? err2}`)
      })
    })
    return true
  }

  /** Content-stable occurrence disambiguator (spec §5.2): UUID-less rows of one
   *  frame kind must not collapse to a single `anon:<kind>` identity, and
   *  old↔canonical copies of the same occurrence must align. A semantic-content
   *  hash gives distinct identities to distinct content and matches identical
   *  content across the live/disk uuid spaces; keys are sorted recursively so
   *  the hash is insensitive to object key insertion order. SINGLE definition
   *  shared by reconcileOrdered and the live rebuild-pending operation — a
   *  pending op persisted with a different identity would insert as a duplicate
   *  at rebuild instead of matching its canonical occurrence. Full provider
   *  sourceOrdinal alignment is a refinement; content identity is stable across
   *  restart. */
  private occurrenceCtx(m: unknown): { appOperationId: string } {
    return {
      appOperationId: createHash('sha256').update(JSON.stringify(sortProjectionKeys(semanticMessageProjection(m)))).digest('hex').slice(0, 16),
    }
  }

  /** Load the sidecar's public image-ref content by uuid for the seed
   *  projection (see projectSeedImageRefs). A corrupt sidecar that the fold
   *  rejects degrades to an empty map — handle recovery in normalize still
   *  applies — rather than crashing the resume/reconcile that reads it. This
   *  mirrors reconcile's own degraded posture for the same fold failure. */
  private async loadSidecarImageContent(id: string): Promise<Map<string, unknown[]>> {
    try {
      const sidecar = new TranscriptSidecar(this.store?.getDir(), id)
      const rawRows = await sidecar.load()
      const folded = foldSidecarRowsV2(rawRows)
      // Mirror ensureTranscriptReconciled's fold selection: a gen-0 mixed
      // v1/v2 file (pump-ingest rows + writer input batches, no committed
      // generation) folds to empty under v2 — the intact v1 projection carries
      // the public user-prompt rows there.
      const entries = folded.hasCommittedGeneration
        ? folded.entries
        : foldSidecarRows(rawRows.filter((r) => r.v !== 2))
      return sidecarImageContentByUuid(entries)
    } catch (err) {
      log.warn(`[session ${id}] sidecar image-ref load failed (handle recovery still applies): ${(err as Error).message ?? err}`)
      return new Map()
    }
  }

  /** Compose the authoritative "what should be in the seq store" list from
   *  disk for one session: every renderable JSONL line (history-reader's
   *  gate — the SAME isRenderableSdkMessage the live ingest uses), with the
   *  result frames the SDK never persists merged back in and the prompt
   *  uuid bridge applied — i.e. exactly the finalization resume() gives its
   *  ring seed, but over the FULL history rather than the ring-cap tail.
   *  Mirroring resume() here is what keeps a rebuilt seq space aligned with
   *  what the live path assigned (same set, same order).
   *  `afterUuidOverride` re-points the boundary filter at an explicit uuid —
   *  preseedForkTranscript uses it to compose a Side Chat's inherited-tail
   *  view from the PARENT's JSONL (the Side Chat's own file doesn't exist
   *  until its CLI subprocess copies it). Undefined = the session's own
   *  meta.forkBoundaryUuid (the normal readHistoryPage semantics). */
  private async composeTranscriptEntries(id: string, afterUuidOverride?: string): Promise<SDKMessage[]> {
    const meta = this.sessions.get(id)?.meta ?? this.store?.get(id)
    const provider = this.providers.get(meta?.provider ?? this.defaultProvider)
    if (!provider?.readHistoryEntries) return []
    const afterUuid = afterUuidOverride ?? meta?.forkBoundaryUuid
    // Strict reconcile read (spec §7.1): a permission/IO/mid-parse failure must
    // throw (→ degraded, retryable), NOT silently become an empty/partial
    // snapshot. `missing` is a legit known-empty history; `boundary-not-found`
    // is a real error. Falls back to the tolerant reader only for providers
    // without the strict API.
    let entries: HistoryEntry[]
    // Fork spawn-marker recovery (spec §11): null for non-forks (one ENOENT
    // read), drives the missing-log fallback / source-lost verdict below.
    const forkSeed = await this.forkSeedStore.load(id)
    if (provider.readHistoryForReconcile) {
      const result = await provider.readHistoryForReconcile(id, afterUuid ? { afterUuid } : {})
      if (result.status === 'boundary-not-found') throw new Error('boundary-not-found')
      if (result.status === 'missing') {
        if (!forkSeed) return []
        // Spawn never started → the CLI provably never copied the log → the
        // pre-seed snapshot is the canonical fallback (already composed).
        // DEFENSIVE-ONLY in production: spawn() persists meta after
        // provider.createSession starts, so every visible fork already has
        // spawnStarted:true; this branch covers a fork whose meta never
        // persisted (crash between save and mark). The reachable half is the
        // source-lost fail-closed verdict below.
        if (!forkSeed.spawnStarted) return forkSeed.snapshot as SDKMessage[]
        // Spawn started but the log was never observed, or observed then lost:
        // cannot prove it never existed → source-lost, fail closed (degraded).
        throw new Error('source-lost')
      }
      entries = result.entries
      // First confirmed read of the fork's target log: once observed, a later
      // missing log is source-lost (not snapshot fallback).
      if (forkSeed && !forkSeed.targetLogObserved) await this.forkSeedStore.markTargetLogObserved(id)
    } else {
      entries = await provider.readHistoryEntries(id, afterUuid ? { afterUuid } : {})
    }
    const messages = entries.map((e) => e.message) as SDKMessage[]
    // readHistoryEntries normalizes untrimmed (it feeds search recall);
    // the live ingest path trims, so apply the same cap here or a rebuilt
    // store would hold multi-MB tool_results the live path never kept.
    for (const m of messages) trimLargeToolResults(m)
    const resultFrames = await this.resultFrameStore.load(id)
    let composed = mergeResultFrames(messages, resultFrames)
    composed = rewriteSeedPromptUuids(composed, await this.promptUuidStore.load(id))
    // Recover durable image refs: prefer the sidecar's public ref form by uuid,
    // else the handle parse normalize already applied (idempotent). Keeps a
    // rebuilt seq space ref-based, never re-holding base64 (spec §5).
    composed = projectSeedImageRefs(composed, await this.loadSidecarImageContent(id))
    // Background-subagent completions the JSONL lacks (same backfill the
    // resume seed gets) — without it those turns' completion cards would
    // vanish from the seq window after a restart.
    const extra = await backfillSubagentCompletions(composed, { cwd: meta?.cwd, sessionId: id })
    if (extra.length > 0) composed = [...composed, ...extra]
    return composed
  }

  /** Reconcile a session's seq store with its persisted state and mark it
   *  ready: hydrate from the ndjson sidecar (seq authority), then walk the
   *  composed disk list appending everything the store doesn't already know
   *  (uuid-dedup; uuid-less entries positionally) so a missing or short
   *  sidecar catches up (spec §2). Idempotent — after the first run the
   *  holder is `reconciled` and later calls return immediately.
   *
   *  Timing contract: resume() awaits this BEFORE spawn() starts the pump,
   *  and the remaining fresh-id spawn paths (fork / Side Chat) pre-seed
   *  their store via preseedForkTranscript before spawn — so by the time
   *  any ingest can race here, the seq space is complete.
   *
   *  `forcePendingRebuild` (spec §8.1, Task 5): the quiesceAndRebuild executor
   *  passes true so a durable rebuild-pending operation forces the ordered
   *  rebuild that resolves it into a committed generation. A PASSIVE reconcile
   *  (resume / first window read) passes false: it stays append-only when the
   *  old projection is an ordered subsequence, leaving the pending op unresolved
   *  (admission re-armed in the finally) for the auto-scheduler's executor to
   *  force the genuine rebuild once the session is quiesced. The passive back-fill
   *  EXCLUDES the pending uuids, so the held-back anomaly stays suppressed (as the
   *  live detector left it) rather than being mis-appended at the tail; the
   *  executor's forced rebuild then places it correctly include-once. */
  private async ensureTranscriptReconciled(id: string, opts?: { forcePendingRebuild?: boolean }): Promise<TranscriptHolder> {
    const force = opts?.forcePendingRebuild === true
    let t = this.getOrCreateTranscript(id)
    if (t.reconciled && !force) return t
    const inFlight = this.transcriptReconciles.get(id)
    if (inFlight) {
      if (!force) return inFlight
      // A forced request racing an in-flight PASSIVE reconcile must not consume
      // the passive (pendingOps=[]) result — that would silently skip the
      // pending-op rebuild the executor requires (review #7). Let the passive
      // reconcile settle, then run a fresh forced reconcile from a clean holder.
      await inFlight.catch(() => {})
      this.transcriptStores.delete(id)
      this.transcriptReconciles.delete(id)
      t = this.getOrCreateTranscript(id)
    } else if (t.reconciled && force) {
      // Forced re-reconcile of an already-reconciled holder (the executor drops
      // its holder first, so this is the fresh-rebuild path): start clean.
      this.transcriptStores.delete(id)
      t = this.getOrCreateTranscript(id)
    }
    const p = (async () => {
      // Rebuild-pending recovery bookkeeping (consumed in the finally): the
      // freshest loaded rows and the pre-reconcile generation decide whether
      // the durable pending payload re-arms admission after this reconcile.
      let rows: SidecarRow[] = []
      let genBeforeReconcile = t.store.generation
      try {
        const rawRows = await t.sidecar.load()
        rows = rawRows
        let folded = foldSidecarRowsV2(rawRows)
        // Startup reset-journal fence (spec §8.3): enforce sidecar committed
        // generation >= journal generation, writing a missing reset batch.
        // Generation-comparison (not journal state alone) so a committed
        // journal whose batch write failed still gets its batch on recovery.
        const fenceWrote = await this.recoverResetJournal(
          id, t, folded.hasCommittedGeneration ? folded.generation : -1,
        )
        if (fenceWrote) {
          // The fence appended a reset batch (which supersedes rebuild-pending
          // rows) — re-read so the pending-rebuild recovery sees the same
          // committed prefix the fold adopted.
          rows = await t.sidecar.load()
          folded = foldSidecarRowsV2(rows)
        }
        // Warn only for corruption that still affects the adopted projection.
        // A corrupt batch superseded by a valid rebuild is dead history left
        // in the append-only file; re-warning on every reconcile would be a
        // permanent false alarm masking genuine new corruption.
        const activeCorrupt = unsupersededCorrupt(folded)
        if (activeCorrupt.length > 0) {
          log.warn(
            `[session ${id}] sidecar corrupt batches demoted, rebuilding from provider log: ` +
            activeCorrupt.map((c) => `${c.batchId} (${c.reason})`).join('; '),
          )
        }
        if (folded.hasCommittedGeneration) {
          t.store.hydrate(folded.entries)
          t.store.generation = folded.generation
          for (const a of folded.aliases) t.store.registerUuidAlias(a.uuid, a.seq)
          // Derive the subscribe-capability requirement from the committed
          // generation history (survives restarts — spec §8.3).
          t.hasOrderedRebuild = folded.history.some((h) => h.reason === 'ordered-rebuild')
          t.generationHistory = folded.history
        } else {
          // No committed v2 generation yet (incl. a crash before the first
          // commit): fall back to the intact v1 projection, ignoring any
          // uncommitted v2 tail rows rather than selecting an empty store.
          t.store.hydrate(foldSidecarRows(rawRows.filter((r) => r.v !== 2)))
        }
        const composed = await this.composeTranscriptEntries(id)
        // Crash-recovery classification (spec §7.2, T7b Task 6): the durable
        // dispatch states decide which prompts to re-materialize/re-dispatch on
        // resume vs surface for manual recovery. Canonical provider uuids are
        // dispatch evidence (a prompt the provider already took is resolved).
        const canonUuids = new Set(
          composed.map((m) => (m as { uuid?: unknown }).uuid).filter((u): u is string => typeof u === 'string'),
        )
        t.pendingRecovery = classifyPendingInputs(rawRows, canonUuids)
        this.registerPendingInputReferences(id, t.pendingRecovery)
        genBeforeReconcile = t.store.generation
        // Pending rebuild ops (spec §8.1, Task 5): merge the durable authority
        // (unsuperseded rebuild-pending rows) with the live writer's list (a
        // beginTranscriptRebuild may have armed this holder before its first
        // reconcile). Only the EXECUTOR's forced reconcile passes them into
        // reconcileOrdered (forcing the ordered rebuild that resolves them
        // include-once); a passive reconcile passes [] so it stays append-only
        // and the finally re-arms admission for the scheduler's executor.
        const durablePending = readPendingRebuilds(rows)
        const writerPending = this.transcriptWriters.get(id)?.pendingRebuilds ?? []
        const seenOp = new Set(durablePending.map((p) => p.operationId))
        const mergedPending = [...durablePending, ...writerPending.filter((p) => !seenOp.has(p.operationId))]
        const pendingOps = force ? mergedPending : []
        // Passive back-fill excludes the pending uuids so a held-back anomaly is
        // not mis-appended at the tail before the executor's forced rebuild (review #9).
        const pendingExcludeUuids = new Set<string>()
        for (const p of mergedPending) {
          const u = (p.entry.msg as { uuid?: unknown })?.uuid
          if (typeof u === 'string') pendingExcludeUuids.add(u)
        }
        if (!this.isSessionDeleteTombstoned(id)) await this.reconcileOrdered(t, id, composed, pendingOps, pendingExcludeUuids)
      } catch (err) {
        if (err instanceof TranscriptRebuildBlockedError) {
          // Capability refusal (spec §8.3): NOT a degradation — the old
          // projection is intact and stays readable/append-only. Only the
          // rebuild waits for the incapable tab to reload and retry.
          t.rebuildBlocked = err.reason
          log.info(`[session ${id}] transcript rebuild blocked: ${err.reason} (incapable subscriber attached)`)
        } else {
          // Degraded but usable: the store keeps whatever hydrated/appended
          // before the failure; the sidecar's append queue is unbroken. Never
          // head-append unknown middle records (the incident bug).
          t.degraded = true
          metrics.count('transcript_reconcile_total', { mode: 'rebuild', result: 'error' })
          metrics.count('transcript_rebuild_failures', { stage: 'reconcile' })
          log.warn(`[session ${id}] transcript reconcile failed: ${(err as Error).message ?? err}`)
        }
      } finally {
        t.reconciled = true
        this.transcriptReconciles.delete(id)
        // Rebuild-pending recovery (spec §9): unsuperseded durable pending rows
        // re-close admission and seed the writer's pendingRebuilds, so a crash
        // between beginRebuild and the rebuild commit — or a retry whose
        // reconcile stayed append-only — keeps mutations closed until the
        // operation enters a committed generation. A reconcile that COMMITTED
        // a new generation resolved them (the store's generation bumped;
        // readPendingRebuilds supersedes per batch generation), so the re-arm
        // is skipped. Runs even on a capability refusal / degraded error: the
        // pending operation is unresolved either way.
        if (t.store.generation === genBeforeReconcile) {
          const pendingRebuilds = readPendingRebuilds(rows)
          if (pendingRebuilds.length > 0) {
            const w = this.writerFor(id)
            // Dedup by operationId: a live beginTranscriptRebuild may have
            // armed this holder BEFORE its first reconcile (the writer already
            // holds that op); recovery must not double-list it.
            const have = new Set(w.pendingRebuilds.map((p) => p.operationId))
            for (const op of pendingRebuilds) {
              if (!have.has(op.operationId)) w.addPendingRebuild(op)
            }
            if (this.rebuildDeferred.has(id)) {
              // The user deferred this rebuild (spec §8.1, Task 6): honor the
              // choice across the holder lifecycle — admission stays OPEN (the
              // old projection is usable) and auto-scheduling stays paused. The
              // payload remains durable + in the writer list so a later explicit
              // Retry or new anomaly resolves it include-once. After a real crash
              // the in-memory pause is gone, so the else branch re-closes admission.
              log.info(
                `[session ${id}] transcript rebuild-pending recovery: ` +
                `${pendingRebuilds.length} pending operation(s) retained (rebuild deferred; admission stays open)`,
              )
            } else {
              this.setRebuildAdmissionPending(id, true)
              log.info(
                `[session ${id}] transcript rebuild-pending recovery: ` +
                `${pendingRebuilds.length} pending operation(s) re-arm admission`,
              )
              // Process recovery (spec §8.1, Task 4): the re-armed pending payload
              // re-evaluates the auto-rebuild. No-op unless the session is live and
              // quiesced — during resume the session is not yet live, so the
              // post-resume hook / first capable subscribe fires.
              this.schedulePendingRebuilds(id)
            }
          }
        }
      }
      return t
    })()
    this.transcriptReconciles.set(id, p)
    return p
  }

  /** Ordered reconcile (spec §6/§7): choose append-only back-fill vs a full
   *  ordered rebuild. A middle gap / order mismatch rebuilds the projection in
   *  provider order and publishes a new v2 generation batch — it never appends
   *  unknown historical records at the seq head (the incident root cause).
   *
   *  `pendingOps` are the durable rebuild-pending operations (spec §8.1, Task 5).
   *  When ANY exist the append-only shortcut is UNSAFE: a held-back anomaly's
   *  canonical position is mid-history (before the published tail that triggered
   *  it), so the old projection is still an ordered subsequence of canonical and
   *  backfillFromEntries would re-append the anomaly at the TAIL — recreating the
   *  inversion and never resolving the pending op (admission stuck closed). A
   *  pending op must enter a COMMITTED generation include-once (§7.4), which only
   *  the ordered builder does — so pending ops force the rebuild path.
   *
   *  `pendingExcludeUuids` are the durable pending-operation uuids excluded from a
   *  PASSIVE append-only back-fill (spec §8.1, Task 5): a held-back anomaly stays
   *  suppressed (as the live detector left it) instead of being mis-appended at the
   *  tail, until the executor's forced rebuild places it correctly. */
  private async reconcileOrdered(t: TranscriptHolder, id: string, composed: SDKMessage[], pendingOps: PendingOperation[] = [], pendingExcludeUuids: ReadonlySet<string> = new Set()): Promise<void> {
    const uuidOf = (m: unknown): string | null => {
      const u = (m as { uuid?: unknown })?.uuid
      return typeof u === 'string' ? u : null
    }
    // Content-stable disambiguator (spec §5.2) — shared with the live
    // rebuild-pending operation (see occurrenceCtx) so a recovered pending op
    // matches its canonical occurrence exactly.
    const occCtx = (m: unknown) => this.occurrenceCtx(m)
    // True when `shared` appears in `canon` in the same relative order (a
    // chronology inversion among UUID-matched records is the incident signal).
    const isOrderedSubsequence = (shared: string[], canon: string[]): boolean => {
      let i = 0
      for (const u of canon) {
        if (i < shared.length && shared[i] === u) i++
      }
      return i === shared.length
    }
    const canonical: ProjectionEntry[] = composed.map((msg) => ({
      occurrenceId: occurrenceIdOf(msg, occCtx(msg)),
      msg,
      source: (msg as { type?: string }).type === 'result' ? 'result' : 'provider',
      aliases: [],
      evicted: false,
    }))
    const canonByOcc = new Map(canonical.map((e) => [e.occurrenceId, e]))
    const old: ProjectionEntry[] = []
    for (let seq = 0; seq < t.store.headSeq; seq++) {
      const m = t.store.messageAt(seq)
      if (!m) continue
      const occ = occurrenceIdOf(m.msg, occCtx(m.msg))
      const canon = canonByOcc.get(occ)
      old.push({
        occurrenceId: occ,
        msg: m.msg,
        source: canon ? canon.source : 'app',
        aliases: [],
        evicted: t.store.isEvicted(seq),
      })
    }
    // Wire/disk twin alignment (spec §5.2 base identity): the content-hash
    // disambiguator above splits a live pre-finalization frame from its disk
    // final frame into two occurrenceIds; a unique uuid+frameKind match folds
    // the old wire copy back onto its canonical occurrence before the builder
    // can insert it as a duplicate app-only row.
    const aligned = alignOldByUuid(old, canonical)
    const input = { old: aligned.old, canonical: aligned.canonical, pending: pendingOps, oldTombstones: [] }
    // Rebuild only on a genuine chronology inversion among UUID-matched records
    // (the incident: a disk-only record persisted at the tail that belongs in the
    // middle). Coverage dedup and pure tail append stay on backfillFromEntries,
    // which already handles whole-message coverage and uuid-less positional guards.
    const canonUuids = composed.map((m) => uuidOf(m)).filter((u): u is string => u !== null)
    const canonUuidSet = new Set(canonUuids)
    const oldSharedUuids: string[] = []
    for (let seq = 0; seq < t.store.headSeq; seq++) {
      const m = t.store.messageAt(seq)
      const u = m ? uuidOf(m.msg) : null
      if (u !== null && canonUuidSet.has(u)) oldSharedUuids.push(u)
    }
    // A pending rebuild op forces the ordered path (see docblock): append-only
    // back-fill ignores pending ops, so it can never resolve one into a committed
    // generation — and for a held-back anomaly it would mis-append at the tail.
    if (pendingOps.length === 0 && isOrderedSubsequence(oldSharedUuids, canonUuids)) {
      backfillFromEntries(t, composed, pendingExcludeUuids)
      metrics.count('transcript_reconcile_total', { mode: 'append', result: 'success' })
      return
    }
    // Capability gate (spec §8.3): a rebuild is refused BEFORE any public
    // projection/generation/WS mutation while an incapable browser subscriber
    // is attached. Ordinary append-only back-fill above needs no upgrade.
    if (!this.subscriptionHub.allSubscribersCapable(id)) {
      metrics.count('transcript_rebuild_blocked_total', { reason: 'client-upgrade-required' })
      throw new TranscriptRebuildBlockedError('client-upgrade-required')
    }
    const startedAt = Date.now()
    const ordered = buildOrderedProjection(input)
    // Build the batch WITHOUT mutating the in-memory store; append + fsync FIRST
    // (durable-before-publish, spec §8.1). Only after the commit is durable do we
    // reset/hydrate the store — a write/fsync failure leaves the old generation
    // intact and the holder degraded, never exposing an uncommitted rebuild.
    const nextGen = t.store.generation + 1
    const batchId = `rebuild-${id}-${nextGen}`
    const rows = ordered.map((e, i) => ({
      v: 2,
      batchId,
      seq: i,
      occurrenceId: e.occurrenceId,
      source: e.source,
      aliases: e.aliases,
      uuid: uuidOf(e.msg),
      type: (e.msg as { type?: string }).type,
      msg: e.msg,
      evicted: e.evicted,
    }))
    const commit = makeCommitV2({
      batchId,
      batchType: 'generation',
      generation: nextGen,
      reason: 'ordered-rebuild',
      contentPolicy: 'preserve',
      rows,
    })
    await t.sidecar.appendBatch(rows, commit)
    // Publication step (post-durable): swap the in-memory projection.
    t.store.reset()
    t.store.hydrate(
      ordered.map((e, i) => ({ seq: i, uuid: uuidOf(e.msg), msg: e.msg, evicted: e.evicted })),
    )
    for (let i = 0; i < ordered.length; i++) {
      for (const a of ordered[i].aliases) t.store.registerUuidAlias(a, i)
    }
    t.hasOrderedRebuild = true
    // The pending rebuild operation(s) entered the committed generation:
    // admission reopens (spec §8.1). The durable half is readPendingRebuilds'
    // generation supersession — a re-hydrate after this commit finds no
    // unsuperseded pending rows and does not re-arm the flag.
    this.setRebuildAdmissionPending(id, false)
    // Record the new generation in the cached history so the client-facing
    // epochs (rebaseEpoch) reflect this rebuild immediately.
    t.generationHistory = [...(t.generationHistory ?? []), { generation: t.store.generation, reason: 'ordered-rebuild', contentPolicy: 'preserve' }]
    // Ordered-rebase reset signal (spec §8.3): a control envelope on the
    // PRIMARY message FIFO, so every attached connection receives the reset
    // before any new-generation frame. Pushed synchronously right after the
    // store swap — no live append can interleave between swap and push.
    const live = this.sessions.get(id)
    if (live) {
      const epochs = this.transcriptEpochs(id)
      const envelope: WsTranscriptRebased = {
        kind: 'transcript-rebased',
        sessionId: id,
        reason: 'ordered-rebuild',
        generation: t.store.generation,
        headSeq: t.store.headSeq,
        lastFullResetGeneration: epochs.lastFullResetGeneration,
        rebaseEpoch: epochs.rebaseEpoch,
        clearEpoch: epochs.clearEpoch,
      }
      for (const sub of live.runtime.channels.subscribers.values()) sub.push(envelope)
      // Plugin subscriptions are a SEPARATE map (spec §8.3 plugin protocol):
      // fan the envelope out to them too — each plugin's registry push callback
      // forwards the typed reset to capable plugins and reset-required +
      // release to incapable ones. Per-subscriber try/catch mirrors the pump's
      // dead-subscriber isolation.
      for (const sub of live.runtime.channels.pluginSubscribers.values()) {
        try { sub.push(envelope) } catch { /* plugin subscriber dead — skip */ }
      }
    }
    metrics.count('transcript_reconcile_total', { mode: 'rebuild', result: 'success' })
    metrics.count('transcript_rebuild_reason', { reason: 'middle-gap' })
    metrics.count('transcript_rebuild_entries', { kind: 'canonical' }, ordered.length)
    metrics.observe('transcript_rebuild_ms', Date.now() - startedAt)
    log.info(`[session ${id}] transcript ordered-rebuild: ${ordered.length} entries, generation ${t.store.generation}`)
  }

  /** Explicit recovery retry (spec §10): drop the cached holder and re-reconcile
   *  from the sidecar's committed prefix (fold ignores an uncommitted/torn tail),
   *  rebuilding if needed. Recovers a `rebuild_failed`/degraded session without a
   *  server restart. Returns the resulting cursor + degraded flag.
   *
   *  Retry keeps the visible-Stop quiesce semantics (`preserveQueued:false`):
   *  queued inputs are WITHDRAWN (messages-withdrawn), not preserved — the user
   *  explicitly chose recovery and the queued turns are cancelled with the same
   *  contract as the Stop button. The auto-scheduler's drain-preserve-replay
   *  (`preserveQueued:true`) is the lossless path for an unattended rebuild. Both
   *  share quiesceAndRebuild's reconcile/resume tail. */
  async retryTranscriptReconcile(id: string): Promise<{ generation: number; headSeq: number; degraded: boolean }> {
    // An explicit Retry resumes auto-scheduling the user may have deferred (spec
    // §8.1, Task 6) and forces the rebuild regardless of the pause.
    this.rebuildDeferred.delete(id)
    // Single-writer serialization (spec §8.1, final review #1): the SAME
    // pendingRebuildRuns guard the auto-scheduler uses covers this entry point
    // too. Check-then-add is synchronous (no await between), so a Retry racing
    // an in-flight auto run is refused 409 instead of starting a second
    // concurrent executor over the same teardown.
    if (this.pendingRebuildRuns.has(id)) throw new HttpError(409, REBUILD_REQUIRED)
    this.pendingRebuildRuns.add(id)
    try {
      return await this.quiesceAndRebuild(id, { preserveQueued: false })
    } finally {
      this.pendingRebuildRuns.delete(id)
    }
  }

  /** Shared quiesce → rebuild → resume executor (spec §8.1, Task 5). Two quiesce
   *  modes over one reconcile/resume tail:
   *   - `preserveQueued:true` (auto-rebuild): drain-preserve-replay. The live
   *     queues (queued-not-published user prompts, unconsumed host-queue turns,
   *     undelivered supplements, compact hand-off control seeds) are drained to
   *     durable `drained-to-pending` rows BEFORE the turn is aborted, the waiting
   *     turn is interrupted WITHOUT withdrawing queued input, and after the
   *     rebuild + resume the preserved entries replay in dispatchOrdinal order
   *     (supplement → normal queued user turn, control → sendControlMessage
   *     before its dependent turn, user → original order). No user input is lost.
   *   - `preserveQueued:false` (explicit Retry): the visible-Stop withdrawal
   *     quiesce (interrupt cancelQueued), unchanged from the pre-Task-5 retry.
   *
   *  Capability refusal restores the old projection + provider/admission and
   *  retains the pending payload (abortRebuild 'cancelled'); a failed rebuild
   *  keeps the session fenced read-only (abortRebuild 'failed', no resume). */
  async quiesceAndRebuild(id: string, opts: { preserveQueued: boolean }): Promise<{ generation: number; headSeq: number; degraded: boolean }> {
    const wasLive = this.sessions.has(id)
    // The rebuild is executing now — clear any waiting status before quiesce so
    // the banner disappears while the session tears down (spec §8.1, Task 6).
    this.clearRebuildWaiting(id)
    if (wasLive) {
      // Capability pre-check BEFORE any mutation (spec §8.3): an incapable tab
      // keeps its live channel on the old generation; the user reloads it and
      // retries. Checked before quiesce so a refusal never tears the session down.
      if (!this.subscriptionHub.allSubscribersCapable(id)) {
        throw new HttpError(409, 'client-upgrade-required')
      }
      if (opts.preserveQueued) {
        // Drain-preserve FIRST (spec §8.1 step 3): pull the live queues into
        // durable drained-to-pending rows while the supplements are still in
        // their queue and the host queue holds its unconsumed entries. Doing
        // this before the interrupt means the plain interrupt's steer-requeue
        // finds an empty supplement queue (nothing to requeue) and the drained
        // entries cannot slip into a post-interrupt turn. The durable
        // drained-to-pending rows (not the returned live array) drive the replay,
        // so they survive a failed rebuild + later Retry / crash restart (#1).
        await this.drainInputQueue(this.sessions.get(id)!)
        // Abort the waiting turn WITHOUT withdrawing queued input (spec §8.1
        // step 2). A failed interrupt control op must not strand the rebuild —
        // the destroy below quiesces regardless.
        try {
          await this.interrupt(id, { skipTeamIdleFlush: true })
        } catch (err) {
          log.warn(`[session ${id}] rebuild quiesce interrupt failed: ${(err as Error).message ?? err}`)
        }
      } else {
        try {
          await this.interrupt(id, { cancelQueued: true, skipTeamIdleFlush: true })
        } catch (err) {
          log.warn(`[session ${id}] retry quiesce interrupt failed: ${(err as Error).message ?? err}`)
        }
      }
      // Destroy the provider, await the pump, mark terminated (spec §8.1 step 4).
      // unload settles the broker (denyAll/cancelAll) so no SDK awaiter hangs and
      // no deny-then-replan can start new work against the torn-down provider.
      // Subscriber queues end here; tabs re-anchor via the attached handshake
      // after resume.
      await this.unload(id, { terminated: true, reason: 'transcript_rebuild_required', awaitDestroy: true })
    }
    this.transcriptStores.delete(id)
    this.transcriptReconciles.delete(id)
    this.dropTranscriptWriter(id)
    // Drop the cached journal so a transient load failure (a poisoned `ready`
    // promise) is re-read from disk on the retry rather than staying rejected
    // for the process lifetime. The journal FILE persists for the fence.
    this.resetJournals.delete(id)
    // Force the ordered rebuild for any durable pending op (spec §8.1, Task 5):
    // the executor is the path that resolves a held-back anomaly into a committed
    // generation — a passive append-only reconcile would mis-place it at the tail.
    const t = await this.ensureTranscriptReconciled(id, { forcePendingRebuild: true })
    if (t.rebuildBlocked) {
      // Capability refusal (spec §8.1 abortRebuild 'cancelled'): restore the old
      // projection's admission + provider, retain the pending payload, and
      // replay any preserved inputs onto the restored session so a drain is
      // never stranded by a refusal. The pre-check above already refuses an
      // incapable tab BEFORE teardown; this covers a tab that attached mid-quiesce.
      await this.abortTranscriptRebuild(id, 'cancelled')
      // resume() replays the durable drained bucket (review #1), so a drain is
      // never stranded by a refusal.
      if (wasLive) await this.resume(id)
      throw new HttpError(409, t.rebuildBlocked)
    }
    if (t.degraded) {
      // Failed rebuild (spec §10 abortRebuild 'failed'): keep the provider stopped
      // and the mutation fence closed; the session stays transient-terminated and
      // read-only until an explicit Retry clears degraded. No resume.
      await this.abortTranscriptRebuild(id, 'failed')
    } else {
      // Standard resume after a successful rebuild (spec §10): the session we
      // quiesced, or one a prior failed attempt left transient-terminated.
      // Dormant sessions stay dormant — opening them is the user's call.
      const meta = this.store?.get(id)
      const terminatedTransient = meta?.terminated === true && isTransientTerminatedReason(meta.terminatedReason)
      // resume() replays the durable drained bucket in dispatchOrdinal order onto
      // the fresh handle (spec §8.1 step 6, review #1) — for the auto-executor AND
      // a Retry recovering a prior failed attempt's preserved rows.
      if (wasLive || terminatedTransient) await this.resume(id)
    }
    const head = this.transcriptHead(id)
    return {
      generation: head?.generation ?? t.store.generation,
      headSeq: head?.headSeq ?? t.store.headSeq,
      degraded: t.degraded,
    }
  }

  /** Drain the live input queues into durable `drained-to-pending` rows (spec
   *  §8.1 step 3, Task 5). Collects the three homes a pending input can occupy —
   *  the writer's queued-not-published queue, the host Pushable (unconsumed user
   *  turns + compact control seeds), and undelivered steering supplements — joins
   *  each against the session dispatch ledger for its global dispatchOrdinal /
   *  kind / public payload, and persists them as ONE input batch. NOT a
   *  withdrawal: classifyPendingInputs routes drained-to-pending to the read-only
   *  drainedToPending bucket (no auto re-dispatch); only replayDrained consumes
   *  them. Returns the preserved ops in dispatchOrdinal order. */
  private async drainInputQueue(s: Session): Promise<DispatchOp[]> {
    const writer = this.writerFor(s.meta.id)
    const ledger = s.runtime.dispatch.dispatchLedger ?? new Map()
    const ops: DispatchOp[] = []
    // Destructively pull the three live homes, capturing each piece so a failed
    // durable commit can RESTORE them (review #3) — emptying the queues before the
    // fsync and losing the commit would otherwise drop the inputs with no durable
    // row and no live home.
    // 1. queued-not-published root prompts (never reached the host queue). The
    //    writer's DispatchOp already carries ordinal/kind/payload/providerPayload.
    const queuedOps = writer.drainQueued()
    for (const op of queuedOps) ops.push(op)
    // 2. host Pushable: unconsumed user turns + control seeds. The ledger holds
    //    the PUBLIC payload (the host queue holds the resolved form); replay
    //    re-resolves attachments from the public form (spec §10).
    const hostMsgs = s.services.handle.drainQueuedInput?.() ?? []
    for (const m of hostMsgs) {
      const uuid = (m as { uuid?: unknown }).uuid
      if (typeof uuid !== 'string') {
        // Surface loudly (review #11): a uuid-less host-queue entry cannot be
        // preserved/replayed by uuid; restore it rather than silently discard.
        log.warn(`[session ${s.meta.id}] rebuild drain: host-queue entry without a uuid restored, not preserved`)
        s.services.handle.enqueueUserMessage(m)
        continue
      }
      const entry = ledger.get(uuid)
      const kind = entry?.kind ?? ((m as { shouldQuery?: boolean }).shouldQuery === false ? 'control' : 'user')
      ops.push({
        operationId: uuid,
        dispatchOrdinal: entry?.dispatchOrdinal ?? writer.nextDispatchOrdinal(),
        kind,
        payload: (entry?.payload ?? m) as DispatchOp['payload'],
        ...(entry?.providerPayload !== undefined ? { providerPayload: entry.providerPayload } : {}),
      })
    }
    // 3. undelivered supplements → replayed as normal queued user turns.
    const supplements = (s.services.handle as ProviderSessionHandle & { drainSupplements?: () => Array<{ uuid: string }> }).drainSupplements?.() ?? []
    const suppRestores: Array<{ uuid: string; userMsg: SDKUserMessage }> = []
    for (const { uuid } of supplements) {
      const userMsg = s.runtime.dispatch.steeredInFlight.get(uuid)
      s.runtime.dispatch.steeredInFlight.delete(uuid)
      if (!userMsg) {
        log.warn(`[session ${s.meta.id}] rebuild drain: supplement ${uuid} had no in-flight payload (already delivered/withdrawn)`)
        continue
      }
      suppRestores.push({ uuid, userMsg })
      const entry = ledger.get(uuid)
      ops.push({
        operationId: uuid,
        dispatchOrdinal: entry?.dispatchOrdinal ?? writer.nextDispatchOrdinal(),
        kind: 'supplement',
        payload: (entry?.payload ?? userMsg) as DispatchOp['payload'],
      })
    }
    ops.sort((a, b) => a.dispatchOrdinal - b.dispatchOrdinal)
    try {
      await writer.drainToPending(ops)
    } catch (err) {
      // Durable preservation failed — restore every live home so no input is lost
      // (review #3, mirrors interrupt's restoreQueued). The turn is still active
      // (drain runs before the interrupt), so re-enqueue queues rather than
      // direct-hand-off consumes. Rethrow so the executor aborts the quiesce.
      writer.restoreQueued(queuedOps)
      for (const m of hostMsgs) {
        if (typeof (m as { uuid?: unknown }).uuid === 'string') s.services.handle.enqueueUserMessage(m)
      }
      for (const { uuid, userMsg } of suppRestores) {
        s.runtime.dispatch.steeredInFlight.set(uuid, userMsg)
        const enq = (s.services.handle as ProviderSessionHandle & { enqueueSupplement?: (e: { uuid: string; text: string }) => boolean }).enqueueSupplement
        enq?.call(s.services.handle, { uuid, text: userTextOf(userMsg) })
      }
      log.error(`[session ${s.meta.id}] rebuild drain commit failed; restored ${ops.length} input(s) to live queues: ${(err as Error).message ?? err}`)
      throw err
    }
    if (ops.length > 0) {
      log.info(`[session ${s.meta.id}] rebuild quiesce drained ${ops.length} input(s) to pending (preserve-replay)`)
    }
    return ops
  }

  /** Resume replay of drained-to-pending inputs (spec §8.1 step 6, Task 5).
   *  Iterates the preserved entries in dispatchOrdinal order: a control seed
   *  re-dispatches via sendControlMessage (before its dependent turn), a
   *  supplement becomes a normal queued user turn, and a user turn keeps its
   *  original order. An entry whose prompt was never published (queued-not-
   *  published origin) is materialized first (seq + ring + broadcast) so its
   *  prompt precedes its assistant reply; an already-published entry dispatches
   *  without re-materializing. Each dispatched entry advances past
   *  drained-to-pending (enqueue-attempted) so a crash mid-replay surfaces it for
   *  manual recovery rather than stranding it. */
  private async replayDrained(id: string): Promise<void> {
    const t = this.transcriptStores.get(id)
    const view = t?.pendingRecovery
    const drained = view?.drainedToPending ?? []
    if (drained.length === 0) return
    const s = this.sessions.get(id)
    if (!s || !s.runtime.turn.running) return
    const writer = this.writerFor(id)
    // RF5 (final review #3): seed the dispatch-ordinal floor past every replayed
    // entry (drained is non-empty here) so a later new send allocates ABOVE them
    // — a SECOND drain while a replayed entry is still unconsumed must keep the
    // original user-turn order, not sort the new send before the older replay.
    writer.seedDispatchOrdinal(Math.max(...drained.map((o) => o.dispatchOrdinal)))
    const dispatched = new Set<string>()
    // Entries are sorted by dispatchOrdinal (classifyPendingInputs). Advance each
    // entry's durable state to enqueue-attempted BEFORE its own provider call
    // (spec §8.1, review #2): a crash mid-loop then leaves already-dispatched
    // entries as dispatch-unknown (manual recovery), never drained-to-pending —
    // so the durable-bucket replay (#1) cannot double-dispatch them.
    const advance = async (op: PendingInputOp): Promise<boolean> => {
      try {
        await writer.markDrainedDispatched([{ operationId: op.operationId, dispatchOrdinal: op.dispatchOrdinal, kind: op.kind ?? 'user', payload: op.payload }])
        return true
      } catch (err) {
        log.warn(`[session ${id}] drained-replay state commit failed for ${op.operationId} (tail stays pending): ${(err as Error).message ?? err}`)
        return false
      }
    }
    // Re-register the dispatch ledger for every replayed entry (final review
    // #3): a subsequent drainInputQueue joins the live queues against this
    // ledger, so an unconsumed replayed entry keeps its ORIGINAL ordinal/kind/
    // PUBLIC payload (never the resolved forSdk form — the drain re-resolves
    // attachments at replay, exactly as the send sites store the public form).
    // Registered BEFORE the provider call so a synchronous consume (native
    // direct hand-off) drops it again — the ledger holds only the unconsumed
    // set (onInputConsumed owns the drop, unchanged).
    const registerLedger = (op: PendingInputOp): void => {
      ;(s.runtime.dispatch.dispatchLedger ??= new Map()).set(op.operationId, {
        kind: op.kind ?? 'user',
        dispatchOrdinal: op.dispatchOrdinal,
        payload: op.payload as SDKUserMessage,
      })
    }
    for (const op of drained) {
      const kind = op.kind ?? 'user'
      if (kind === 'control') {
        if (!(await advance(op))) break
        registerLedger(op)
        const control = s.services.handle.sendControlMessage
        if (typeof control === 'function') control.call(s.services.handle, op.payload as AgentUserMessage)
        else s.services.handle.enqueueUserMessage(op.payload as AgentUserMessage)
      } else {
        // Re-resolve attachment file blocks from the public payload (spec §10).
        // On failure STRAND the unresolved tail (review #4, mirrors
        // recoverPendingInputs): dispatching the public form would durably corrupt
        // the provider log with path-less file handles. The tail keeps its durable
        // drained-to-pending state + deletion guard for a later resume.
        let providerPayload: unknown
        try {
          providerPayload = await this.recoveredProviderPayload(id, op.payload)
        } catch (err) {
          log.warn(
            `[session ${id}] drained-input attachment re-resolution failed for ${op.operationId} ` +
            `(${drained.length - dispatched.size} input(s) stay pending): ${(err as Error).message ?? err}`,
          )
          break
        }
        const forSdk = (providerPayload ?? op.payload) as AgentUserMessage
        const published = t!.store.seqOf(op.operationId) !== undefined
        if (!published) {
          // Materialize: allocate seq + fsync + broadcast BEFORE the provider
          // enqueue, then ring + lifecycle bookkeeping (durable-before-publish).
          await writer.appendDurable(op.payload)
          pushBounded(s.runtime.transcript.history, op.payload as SDKUserMessage, this.historyCap)
          this.afterUserMessagePublished(s)
        }
        // Backfill the promptUuids ledger for EVERY replayed user/supplement turn
        // (review #5) so a later Stop cancelQueued can withdraw it and the heal
        // probe sees it. Guard against duplicating an existing unconsumed entry
        // (the same-process auto path already recorded it at send time); the
        // crash-restart path lacks it (recordPromptUuid persists only at echo).
        if (!(s.runtime.dispatch.promptUuids ?? []).some((e) => e.u === op.operationId && e.c == null)) {
          this.recordPromptUuid(s, op.payload as AnyAgentUserMessage)
        }
        if (!(await advance(op))) break
        registerLedger(op)
        s.services.handle.enqueueUserMessage(forSdk)
      }
      dispatched.add(op.operationId)
    }
    // Consume only the dispatched prefix from the recovery view; the stranded tail
    // keeps its durable state + deletion guard. A re-reconcile resolves dispatched
    // entries via their materialized row / consumed lifecycle.
    if (t && view) {
      t.pendingRecovery = { ...view, drainedToPending: view.drainedToPending.filter((o) => !dispatched.has(o.operationId)) }
      this.registerPendingInputReferences(id, t.pendingRecovery)
    }
    if (dispatched.size > 0) log.info(`[session ${id}] replayed ${dispatched.size} drained input(s) after rebuild`)
    if (dispatched.size < drained.length) {
      log.warn(`[session ${id}] ${drained.length - dispatched.size} drained input(s) stranded for a later resume (resolution/commit failure)`)
    }
  }

  /** Register the file attachments referenced by a session's durable pending
   *  dispatch states with the upload reference index (spec §10), so a deletion
   *  cannot remove a file a crash recovery is about to re-dispatch. The live
   *  send lease covers the in-flight window; this covers the post-crash window
   *  where the in-memory lease is gone and the prompt is not yet in the log. */
  private registerPendingInputReferences(id: string, view: PendingInputView): void {
    const ids = new Set<string>()
    // drainedToPending included (review #4): during the drain→rebuild→resume
    // window the in-memory send lease is gone, so a preserved file attachment
    // needs the durable pending-input reference to block a concurrent upload
    // deletion until the replay re-dispatches it.
    for (const op of [...view.queued, ...view.notAttempted, ...view.dispatchUnknown, ...view.drainedToPending]) {
      const content = (op.payload as { message?: { content?: unknown } })?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        const b = block as { type?: unknown; attachment?: { id?: unknown } }
        if (b.type === 'file' && typeof b.attachment?.id === 'string') ids.add(b.attachment.id)
      }
    }
    this.uploadStore?.attachmentReferences.setPendingInputReferences(id, ids)
  }

  /** Rebuild the resolved provider payload for a crash-recovered prompt. The
   *  durable input row stores only the public wire payload (file blocks stripped
   *  of path/modelForm, image blocks kept as refs by publicAttachmentContent),
   *  so recovery re-runs the send-path resolvers before dispatch (spec §10).
   *  Returns undefined when the payload carries no file blocks or image refs —
   *  text/legacy-base64 sends dispatch the public form unchanged, exactly as
   *  sendContent does. */
  private async recoveredProviderPayload(id: string, payload: unknown): Promise<unknown> {
    const msg = payload as { message?: { content?: unknown } }
    const content = msg?.message?.content
    if (!Array.isArray(content)) return undefined
    const hasFiles = content.some((b) => (b as { type?: unknown }).type === 'file')
    const hasImageRefs = content.some((b) => isImageRefBlock(b))
    if (!hasFiles && !hasImageRefs) return undefined
    const fileResolved: ProviderContentBlock[] = hasFiles
      ? await resolveAttachmentContent(content as ProviderInputContentBlock[], {
          sessionId: id,
          signal: new AbortController().signal,
          uploadStore: this.uploadStore,
          stateDir: this.store!.getDir(),
        })
      : content as ProviderContentBlock[]
    const resolved = hasImageRefs
      ? await resolveImageBlocks(fileResolved, {
          signal: new AbortController().signal,
          stateDir: this.store!.getDir(),
        })
      : fileResolved
    // The live path projects images in dispatchUserMessage; recovery enqueues
    // providerPayload verbatim (writer dispatchUser), so project here too.
    // File blocks pass through — each provider owns its file projection.
    const projected = projectImageBlocksForSdk(resolved)
    return { ...(payload as object), message: { ...(msg.message as object), content: projected } }
  }

  /** Re-materialize + re-dispatch crash-recovered prompts (spec §7.2, T7b Task 6).
   *  Called on resume after the projection reconciles and a live handle exists.
   *  `queued`/`notAttempted` ops materialize at the prior turn terminal (seq +
   *  ring + broadcast) and dispatch exactly once — the materialized live row is
   *  the durable evidence that resolves them on any later restart. `dispatchUnknown`
   *  ops (enqueue-attempted, no evidence the provider took them) are surfaced for
   *  manual recovery and NEVER auto re-dispatched (§7.2). */
  private async recoverPendingInputs(id: string): Promise<void> {
    const t = this.transcriptStores.get(id)
    const view = t?.pendingRecovery
    if (!view) return
    const s = this.sessions.get(id)
    if (!s || !s.runtime.turn.running) return
    const recovered = [...view.queued, ...view.notAttempted]
      .sort((a, b) => a.dispatchOrdinal - b.dispatchOrdinal)
    if (recovered.length > 0) {
      const writer = this.writerFor(id)
      // Re-resolve attachment file blocks per op (spec §10): the durable input
      // row stores only the PUBLIC payload (publicAttachmentContent strips
      // path/modelForm), so the provider payload must be rebuilt through the
      // same resolver sendContent uses — dispatching the public form would
      // durably corrupt the log with path-less file handles. Enqueue per op so
      // a resolution failure strands only the unresolved tail (its durable
      // state + deletion guard stay intact for a later resume), never the
      // already-resolved prefix.
      const handed = new Set<string>()
      for (const op of recovered) {
        let providerPayload: unknown
        try {
          providerPayload = await this.recoveredProviderPayload(id, op.payload)
        } catch (err) {
          log.warn(
            `[session ${id}] pending-input attachment re-resolution failed for ${op.operationId} ` +
            `(${recovered.length - handed.size} prompt(s) stay pending): ${(err as Error).message ?? err}`,
          )
          break
        }
        writer.enqueueRecovered([{
          operationId: op.operationId,
          dispatchOrdinal: op.dispatchOrdinal,
          kind: 'user' as const,
          payload: op.payload,
          ...(providerPayload !== undefined ? { providerPayload } : {}),
        }])
        handed.add(op.operationId)
      }
      if (handed.size > 0) {
        try {
          await writer.materializeQueued()
          log.info(`[session ${id}] recovered ${handed.size} pending prompt(s) after restart`)
        } catch (err) {
          log.warn(`[session ${id}] pending-input recovery failed: ${(err as Error).message ?? err}`)
        }
      }
      // Consume only the ops handed to the writer: the materialized live rows
      // (or the writer's in-memory queue on a failed materialize) own them now,
      // so a re-reconcile cannot re-dispatch them. An unresolved tail keeps its
      // durable state + deletion guard for a later resume.
      if (t) {
        t.pendingRecovery = {
          ...view,
          queued: view.queued.filter((op) => !handed.has(op.operationId)),
          notAttempted: view.notAttempted.filter((op) => !handed.has(op.operationId)),
        }
        this.registerPendingInputReferences(id, t.pendingRecovery)
      }
    }
    if (view.dispatchUnknown.length > 0) {
      log.warn(
        `[session ${id}] ${view.dispatchUnknown.length} dispatch-unknown prompt(s) await manual recovery ` +
        `(enqueue-attempted with no provider evidence; not auto re-dispatched)`,
      )
    }
  }

  /** Whether the session's committed generation history contains an
   *  ordered-rebuild (spec §8.3): a browser subscribe must declare
   *  orderedRebaseV1 or be refused, so a legacy tab never anchors a seq
   *  window it cannot reset. Derived from the sidecar fold, so it holds
   *  across restarts. False for unknown / never-rebuilt sessions. */
  transcriptRequiresOrderedRebase(id: string): boolean {
    return this.transcriptStores.get(id)?.hasOrderedRebuild === true
  }

  /** Settle any in-flight reconcile for the session (no-op when none). The
   *  subscribe path awaits this so a subscribe racing an in-place rebuild is
   *  held until publication, then faces the capability requirement check. */
  async whenTranscriptReconciled(id: string): Promise<void> {
    await this.transcriptReconciles.get(id)
  }

  /** Degraded read-only fence (spec §10): a failed-reconcile holder refuses
   *  transcript mutations (send/fork/discard/eviction) until an explicit
   *  rebuild retry clears `degraded`. Throws 423 so the client surfaces a
   *  recovery banner rather than silently accepting writes into a broken
   *  seq space. No-op when the holder is healthy or absent. */
  private assertTranscriptMutable(id: string): void {
    if (this.transcriptStores.get(id)?.degraded === true) {
      throw new HttpError(423, 'transcript-degraded')
    }
  }

  /** Rebuild-admission fence (spec §8.1): while a rebuild-pending operation
   *  awaits its committed generation, transcript mutations (send / scheduled
   *  fire / fork / discard / Side Chat pre-seed) are refused with 409
   *  REBUILD_REQUIRED. DISTINCT from the degraded 423 fence — the old
   *  projection is intact and the session is mid-rebuild, not broken.
   *  No-op when the holder is healthy or absent. */
  private assertRebuildAdmission(id: string): void {
    if (this.transcriptStores.get(id)?.rebuildAdmissionPending === true) {
      throw new HttpError(409, REBUILD_REQUIRED)
    }
  }

  /** Whether a rebuild is pending OR in flight for the session (spec §8.1,
   *  final review #2). Three terms, one per window a scheduled send can hit:
   *  - `pendingRebuildRuns`: an executor (auto OR Retry) is mid-run — covers
   *    the TEARDOWN window, where the holder is already dropped and
   *    requireRunnable refuses 410/409/404 BEFORE the admission fence above.
   *  - `rebuildAdmissionPending`: the holder flag — the degraded/waiting
   *    aftermath, where the live-admission 409 REBUILD_REQUIRED fires.
   *  - `rebuildDeferred`: a user pause — the payload waits for Retry/anomaly.
   *  ScheduledSendManager defers transient teardown refusals (404/409/410)
   *  while this holds instead of failing the payload terminally. */
  isRebuildPending(id: string): boolean {
    return this.pendingRebuildRuns.has(id)
      || this.transcriptStores.get(id)?.rebuildAdmissionPending === true
      || this.rebuildDeferred.has(id)
  }

  /** Durable-aware rebuild-admission fence (spec §8.1 / §11, Task 5 carried
   *  ruling). The sync gate above reads the in-memory holder flag — but unload
   *  DROPS the holder, so a DORMANT source carrying a durable rebuild-pending
   *  payload would pass the sync gate until a reconcile re-arms it. fork /
   *  discard / Side Chat pre-seed read the SOURCE's projection: a dormant-source
   *  fork pre-seeds from the provider log and can lose the only pending copy
   *  (§11 "避免丢失唯一 pending 副本"). When the holder is absent, read the
   *  durable authority (readPendingRebuilds over the sidecar) and refuse if any
   *  unsuperseded pending operation survives. Live sources use the fast flag. */
  private async assertRebuildAdmissionDurable(id: string): Promise<void> {
    const t = this.transcriptStores.get(id)
    if (t) {
      if (t.rebuildAdmissionPending === true) throw new HttpError(409, REBUILD_REQUIRED)
      return
    }
    // No store dir (review #12): without a configured state dir there is no
    // durable sidecar, so no durable pending payload can exist — nothing to gate.
    const dir = this.store?.getDir()
    if (!dir) return
    const sidecar = new TranscriptSidecar(dir, id)
    const rows = await sidecar.load()
    if (readPendingRebuilds(rows).length > 0) throw new HttpError(409, REBUILD_REQUIRED)
  }

  /** Id-based writer of the holder's rebuildAdmissionPending flag. The flag
   *  is MANAGER-owned (spec §8.1): the writer's abortRebuild manages writer
   *  state only and never reaches into the holder. beginTranscriptRebuild
   *  reserves/restores on the holder INSTANCE it checked, so a concurrent
   *  holder swap cannot redirect an in-flight reservation. */
  private setRebuildAdmissionPending(id: string, on: boolean): void {
    const t = this.transcriptStores.get(id)
    if (t) t.rebuildAdmissionPending = on
    // Admission reopened (committed generation / reset supersession / cancelled
    // abort): the rebuild is no longer waiting, so clear any waiting status.
    if (!on) this.clearRebuildWaiting(id)
  }

  /** Admit ONE rebuild-pending operation (spec §8.1): durably persist it via
   *  the writer's beginRebuild (recovery batch, fsync before resolve, no
   *  seq/ring/WS) and close transcript-mutation admission. This is the
   *  manager seam the live anomaly detection calls.
   *
   *  SINGLE-FLIGHT: a second attempt while one is pending is refused with
   *  REBUILD_REQUIRED. beginRebuild's failure path clears rebuildingFlag
   *  unconditionally, so overlapping calls would corrupt the first's state.
   *  The flag is reserved SYNCHRONOUSLY before the durable await so two
   *  concurrent detections cannot both pass the check; a write failure
   *  restores it (beginRebuild leaves nothing behind on rejection).
   *
   *  Degraded retry semantics (the decision Task 1 deferred here): a FAILED
   *  rebuild (abortTranscriptRebuild 'failed') keeps the flag set, so a
   *  degraded writer is never re-admitted through this door — the explicit
   *  retry (fresh holder + writer) is the recovery path. */
  async beginTranscriptRebuild(id: string, op: PendingOperation): Promise<void> {
    const t = this.getOrCreateTranscript(id)
    if (t.rebuildAdmissionPending === true) throw new HttpError(409, REBUILD_REQUIRED)
    t.rebuildAdmissionPending = true
    try {
      await this.writerFor(id).beginRebuild(op)
    } catch (err) {
      t.rebuildAdmissionPending = false
      throw err
    }
    // A new anomaly resumes auto-scheduling the user may have deferred (spec
    // §8.1, Task 6): the fresh pending operation supersedes the defer choice.
    this.rebuildDeferred.delete(id)
  }

  /** Abort a pending rebuild (spec §8.1): the writer's abortRebuild releases
   *  deferred old-generation commits in order ('failed' additionally fences
   *  the writer), and the MANAGER-owned holder admission flag is cleared on
   *  'cancelled' — the old projection is intact, so mutations resume
   *  (deferRebuild / capability refusal). 'failed' keeps admission closed:
   *  the session stays fenced until an explicit retry. Both outcomes retain
   *  the durable pending payload for a later retry. */
  async abortTranscriptRebuild(id: string, outcome: 'cancelled' | 'failed'): Promise<void> {
    await this.transcriptWriters.get(id)?.abortRebuild(outcome)
    if (outcome === 'cancelled') this.setRebuildAdmissionPending(id, false)
  }

  /** The single auto-fire decision (spec §8.1, Task 4), shared by the scheduler's
   *  sync gate and its async runner so the two legs cannot drift: a durable
   *  pending operation is admitted (holder flag), the session is live and
   *  quiesced, and every attached browser subscriber is ordered-rebase capable.
   *  allSubscribersCapable is vacuously true with ZERO subscribers — a live idle
   *  quiesced session with a pending rebuild auto-heals even unwatched; a tab
   *  attaching later receives the rebuilt generation via the attached handshake.
   *  A dormant session (no live provider) is not auto-fired here; the post-resume
   *  hook / explicit Retry handles it. */
  private canAutoFire(id: string): boolean {
    if (this.transcriptStores.get(id)?.rebuildAdmissionPending !== true) return false
    // A user defer pauses auto-scheduling (spec §8.1, Task 6) until a new
    // anomaly or an explicit Retry resumes it.
    if (this.rebuildDeferred.has(id)) return false
    const s = this.sessions.get(id)
    if (!s || !this.quiesceEligible(s)) return false
    return this.subscriptionHub.allSubscribersCapable(id)
  }

  /** Event-driven auto-scheduler for pending rebuilds (spec §8.1, Task 4).
   *  Re-evaluated on every lifecycle event that can clear a quiesce blocker —
   *  turn settling, background-task terminal, in-flight send settle, subscriber
   *  capability change, process recovery, and resume. Fires the rebuild executor
   *  when canAutoFire holds. A blocker that is still present retains the pending
   *  payload and waits for the next event (no polling loop).
   *
   *  The holder's rebuildAdmissionPending flag is the FAST admission signal; the
   *  durable authority (readPendingRebuilds over the sidecar rows) is consulted
   *  in the async runner before firing, so a pending op superseded by a committed
   *  generation/reset (e.g. an in-place compact that retained the writer's
   *  in-memory list) never fires a stale rebuild.
   *
   *  Executor: quiesceAndRebuild(preserveQueued:true) — the drain-preserve-replay
   *  quiesce (Task 5), so an unattended auto-rebuild never withdraws user input. */
  schedulePendingRebuilds(id: string): void {
    if (this.pendingRebuildRuns.has(id)) return // idempotent: a run is in flight
    if (this.canAutoFire(id)) {
      // The rebuild is about to fire — the waiting status (if any) is over.
      this.clearRebuildWaiting(id)
      this.pendingRebuildRuns.add(id)
      void this.runPendingRebuild(id).finally(() => { this.pendingRebuildRuns.delete(id) })
      return
    }
    // Blocked (or no pending): while a rebuild-pending operation is admitted and
    // the user has NOT deferred it, report the actionable waiting status so the
    // UI shows task-stop / Retry / defer instead of an infinite load (spec §8.1).
    this.emitRebuildWaitingIfBlocked(id)
  }

  /** The scheduler's async leg: confirm the durable pending payload, re-check
   *  canAutoFire after the async reads (state may have moved), then run the
   *  executor. Refusal/degraded outcomes are logged and the pending payload
   *  retained — recovery is a later lifecycle event or an explicit Retry, never
   *  an immediate re-fire (which would loop). */
  private async runPendingRebuild(id: string): Promise<void> {
    try {
      // Let an in-flight rebuild-pending fsync land before reading the durable
      // authority — detection persists fire-and-forget, so the recovery batch may
      // still be queued when the turn-settling event fires the scheduler.
      const w = this.transcriptWriters.get(id)
      if (w?.hasPendingCommits) await w.drain()
      if (!this.canAutoFire(id)) { this.emitRebuildWaitingIfBlocked(id); return } // resolved / blocked while awaiting
      // canAutoFire just proved the holder exists; no await separates the two.
      const rows = await this.transcriptStores.get(id)!.sidecar.load()
      if (readPendingRebuilds(rows).length === 0) return // durable authority: nothing pending
      if (!this.canAutoFire(id)) { this.emitRebuildWaitingIfBlocked(id); return }
      log.info(`[session ${id}] auto pending-rebuild: session quiesced, firing drain-preserve-replay rebuild`)
      const res = await this.quiesceAndRebuild(id, { preserveQueued: true })
      if (res.degraded) {
        log.warn(`[session ${id}] auto pending-rebuild left the transcript degraded; explicit Retry required`)
      }
    } catch (err) {
      // Capability refusal (409) / reconcile failure: the old projection is intact
      // and the pending payload retained. Wait for the next event, do not re-fire.
      log.warn(`[session ${id}] auto pending-rebuild did not complete (pending retained): ${(err as Error).message ?? err}`)
    }
  }

  /** The quiesce blockers currently keeping a pending rebuild from firing
   *  (spec §8.1, Task 6) — the reportable mirror of `quiesceEligible`. Each
   *  predicate maps to one RebuildBlocker; executing turn/tool/send/exec work
   *  and the clearing/handoff mutation windows all report as `turn`. */
  private rebuildBlockersOf(s: Session): RebuildBlocker[] {
    const blockers: RebuildBlocker[] = []
    if (
      s.runtime.turn.clearing || s.runtime.compaction.handoffAbort
      || s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true
      || this.sendState(s).controller !== undefined
      || s.runtime.misc.execAbort !== undefined
    ) blockers.push('turn')
    if (this.backgroundWorkCount(s) > 0) blockers.push('background-task')
    if (this.pluginInvocationProbe?.(s.meta.id) === true) blockers.push('plugin-invocation')
    if (!this.subscriptionHub.allSubscribersCapable(s.meta.id)) blockers.push('client-upgrade')
    return blockers
  }

  /** Emit the actionable rebuild-waiting status when a rebuild-pending
   *  operation is admitted but blocked (spec §8.1, Task 6). No-op when nothing
   *  is pending, the user deferred the rebuild, the session is dormant (no
   *  subscribers; the post-resume hook re-evaluates), or no blocker remains
   *  (the scheduler fires that case). Re-emitted on each blocked re-evaluation
   *  so a tab attaching mid-wait receives the current status via the subscribe
   *  hook's re-evaluation. */
  private emitRebuildWaitingIfBlocked(id: string): void {
    if (this.transcriptStores.get(id)?.rebuildAdmissionPending !== true) return
    if (this.rebuildDeferred.has(id)) return
    const s = this.sessions.get(id)
    if (!s) return
    const blockers = this.rebuildBlockersOf(s)
    if (blockers.length === 0) return
    const frame: WsRebuildWaiting = {
      kind: 'rebuild-waiting',
      sessionId: id,
      blockers,
      pendingOperationCount: this.transcriptWriters.get(id)?.pendingRebuilds.length ?? 0,
    }
    this.rebuildWaitingEmitted.add(id)
    for (const sub of s.runtime.channels.subscribers.values()) sub.push(frame)
  }

  /** Clear the rebuild-waiting status (spec §8.1, Task 6): an EMPTY blockers
   *  array tells every tab the rebuild is no longer waiting (it fired, was
   *  deferred/aborted, or its payload entered a committed generation). Only
   *  emitted when a waiting frame was actually shown, so a session that never
   *  waited does not spam clear frames on each /clear or compact reset. */
  private clearRebuildWaiting(id: string): void {
    if (!this.rebuildWaitingEmitted.has(id)) return
    this.rebuildWaitingEmitted.delete(id)
    const s = this.sessions.get(id)
    if (!s) return
    const frame: WsRebuildWaiting = { kind: 'rebuild-waiting', sessionId: id, blockers: [], pendingOperationCount: 0 }
    for (const sub of s.runtime.channels.subscribers.values()) sub.push(frame)
  }

  /** Defer a pending rebuild (spec §8.1, Task 6): the user chooses to keep
   *  working on the old projection instead of waiting for the blocker to clear.
   *  abortRebuild('cancelled') restores provider/admission (the old projection
   *  is intact), auto-scheduling is PAUSED, and the durable pending payload is
   *  retained with a warning. A new anomaly (beginTranscriptRebuild) or an
   *  explicit Retry (retryTranscriptReconcile) resumes scheduling; a process
   *  restart loses the in-memory pause so crash recovery auto-fires (§9).
   *  Idempotent no-op (deferred:false) when nothing is pending; refused 409
   *  REBUILD_REQUIRED while a rebuild run is in flight (final review #1). */
  async deferRebuild(id: string): Promise<{ deferred: boolean; pendingOperationCount: number }> {
    this.requireKnownSession(id)
    // A run in flight owns the writer and the teardown (final review #1, T6
    // deferred-minor fold): a pause the run would ignore is refused, not
    // silently accepted. The next lifecycle event / explicit Retry acts on the
    // settled state instead.
    if (this.pendingRebuildRuns.has(id)) throw new HttpError(409, REBUILD_REQUIRED)
    const pendingOperationCount = this.transcriptWriters.get(id)?.pendingRebuilds.length ?? 0
    const armed = this.transcriptStores.get(id)?.rebuildAdmissionPending === true
    if (!armed) {
      return { deferred: false, pendingOperationCount }
    }
    this.rebuildDeferred.add(id)
    // Restores admission + releases deferred old-generation commits in order;
    // retains the pending payload. Also clears the waiting status (the user
    // acted on it).
    await this.abortTranscriptRebuild(id, 'cancelled')
    log.warn(
      `[session ${id}] transcript rebuild deferred by user: ${pendingOperationCount} pending operation(s) retained, ` +
      `auto-scheduling paused (a new anomaly or explicit Retry resumes)`,
    )
    return { deferred: true, pendingOperationCount }
  }

  /** The session's persisted reset journal (spec §8.3), lazily created, under
   *  <stateDir>/reset-journals/<id>.json (a subdir like the sibling stores). */
  private journalFor(id: string): ResetJournal {
    let j = this.resetJournals.get(id)
    if (!j) {
      const dir = this.store?.getDir()
      j = new ResetJournal(dir ? join(dir, 'reset-journals') : undefined, id)
      this.resetJournals.set(id, j)
    }
    return j
  }

  /** Drop the session's reset journal (file + cached instance) on deletion, so
   *  a reused id does not inherit a committed journal whose boundary the new
   *  provider log lacks (which would fail journal-inconsistent on first
   *  reconcile). Mirrors the sibling per-session store removals. */
  private async removeResetJournal(id: string): Promise<void> {
    const j = this.resetJournals.get(id)
    this.resetJournals.delete(id)
    if (j) await j.remove()
    else await new ResetJournal(this.store?.getDir() ? join(this.store.getDir(), 'reset-journals') : undefined, id).remove()
  }

  /** Startup reset-journal fence (spec §8.3): enforce the invariant *sidecar
   *  committed generation >= journal.latest.generation*, so a crash mid-reset
   *  never republishes pre-reset content. Keyed on GENERATION COMPARISON, not
   *  journal state alone — a committed journal whose batch write failed (or a
   *  double crash in the recovery window) still gets its missing batch written.
   *  prepared+no provider floor → undo (keep old projection); prepared+floor →
   *  commit; committed+no evidence → journal-inconsistent (fail closed).
   *  Returns true when it appended a reset batch (caller re-folds). */
  private async recoverResetJournal(id: string, t: TranscriptHolder, sidecarGeneration: number): Promise<boolean> {
    const journal = this.journalFor(id)
    await journal.ready
    const latest = journal.latest
    if (!latest) return false
    // Provider read errors PROPAGATE (retryable degraded), distinct from true
    // absence of evidence (false) — a transient read failure must not be
    // mislabeled journal-inconsistent on a healthy session.
    const floorExists = await this.providerHasResetFloor(id, latest)
    if (latest.state === 'prepared') {
      if (!floorExists) {
        await journal.undoPrepared()
        return false
      }
      await journal.commit(latest.generation)
    } else if (!floorExists) {
      // committed requires provider evidence (spec §8.3).
      throw new Error('journal-inconsistent')
    }
    if (latest.generation > sidecarGeneration) {
      // The reset batch is missing (crash after the provider op / failed batch
      // write). Write it at the journal generation so the loader adopts the
      // reset universe. A duplicate at an already-committed generation is
      // harmless — fold's strict `>` keeps the first.
      const commit = makeCommitV2({
        batchId: `recover-${id}-${latest.generation}`,
        batchType: 'reset',
        generation: latest.generation,
        reason: latest.reason,
        contentPolicy: latest.reason === 'clear' ? 'replace' : 'preserve',
        rows: [],
      })
      await t.sidecar.appendBatch([], commit)
      return true
    }
    return false
  }

  /** Provider-side evidence that a reset's content operation actually happened
   *  (spec §8.3): for compact, the provider log carries the compact boundary at
   *  the journal's seedBoundaryUuid. Read errors propagate (retryable); a
   *  missing/empty log is true absence (false). Clear evidence (fresh init /
   *  empty floor) is wired with a future in-band clear producer. */
  private async providerHasResetFloor(id: string, latest: ResetJournalEntry): Promise<boolean> {
    if (latest.reason === 'compact' && latest.seedBoundaryUuid) {
      const meta = this.sessions.get(id)?.meta ?? this.store?.get(id)
      const provider = this.providers.get(meta?.provider ?? this.defaultProvider)
      if (!provider?.readHistoryForReconcile) return false
      const result = await provider.readHistoryForReconcile(id, {})
      if (result.status !== 'ok') return false
      return result.entries.some((e) => {
        const m = e.message as { type?: string; subtype?: string; uuid?: string }
        return m.type === 'system' && m.subtype === 'compact_boundary' && m.uuid === latest.seedBoundaryUuid
      })
    }
    return false
  }

  /** Pre-seed a FORK's seq store from its source's transcript BEFORE the
   *  fork's pump starts — the fork-path counterpart of resume()'s
   *  pre-spawn reconcile, closing the same chronology hole.
   *
   *  The hole: fork()/createSideChat() spawn a NEW id with
   *  `resume: sourceId, forkSession: true`, and the CLI copies the source
   *  conversation into the fork's own JSONL only when its subprocess
   *  starts — so a generic jsonl reconcile can never see the pre-fork
   *  rows in time. Without pre-seeding, a post-fork live message ingested
   *  before any reconcile takes seqs 0..k and the pre-fork back-fill
   *  would land at k+1.. — chronological, append-stable ordering
   *  permanently broken for that session. Pre-seeding assigns the
   *  pre-fork rows seqs 0..n-1 FIRST (from the source's composition, or
   *  the caller's finalized seed — discard passes its truncated
   *  historySeed, which is exactly the kept prefix), so every live
   *  message the fork's pump ingests lands at n or above.
   *
   *  Prefix-property guarantee: for a truncated fork the seed is a prefix
   *  of the source composition in the same order, so a later restart
   *  rebuild from the fork's (truncated-copy) JSONL yields the SAME seqs
   *  for the surviving rows.
   *
   *  The prompt-uuid bridge (review round 2) closes the restart half:
   *  pre-seeded rows carry server-minted `u` uuids (composeTranscriptEntries
   *  rewrote them with the SOURCE's mappings), but the fork's own promptUuid
   *  store starts empty — a fork restart's reconcile backfills from the
   *  fork's JSONL copy (SDK `v` uuids) and, with no mappings to rewrite
   *  them, uuid dedup misses and every inherited user prompt is re-appended
   *  at a fresh tail seq. bridgeInheritedPromptUuids copies exactly the
   *  mappings the composed rows used, so the restart reconcile rewrites the
   *  copied `v` rows back to the same `u` and dedups against the sidecar.
   *  Mechanism choice: COPY the mappings (not "keep raw v uuids in
   *  pre-seeded rows") because the server's canonical identity for a user
   *  prompt is `u` everywhere else (ring, withdraw/evict, rewindFiles) —
   *  keeping `v` would mix identity spaces across the fork's transcript and
   *  break uuid-keyed eviction for inherited rows.
   *
   *  Returns the bridged mappings and the same composed rows. The caller seeds
   *  the live session's in-memory `promptUuids` at spawn (round 3): onPromptEcho
   *  persists the whole in-memory list with writeAtomic REPLACE semantics,
   *  so without the in-memory seed the fork's first post-fork echo would
   *  overwrite the sidecar file and wipe the bridged mappings off disk —
   *  reintroducing the very duplication this pre-seed exists to prevent,
   *  on the normal fork→send→restart flow. Seeding the live rings from those
   *  same rows also keeps compaction from seeing only post-copy turns. */
  private async preseedForkTranscript(
    forkId: string,
    sourceId: string,
    opts: { seed?: SDKMessage[]; afterUuid?: string } = {},
  ): Promise<{ promptUuids: PromptUuidEntry[]; historySeed: SDKMessage[] }> {
    const t = this.getOrCreateTranscript(forkId)
    if (t.reconciled) return { promptUuids: [], historySeed: opts.seed ?? [] }
    try {
      t.store.hydrate(foldSidecarRows(await t.sidecar.load()))
      const entries = opts.seed ?? (await this.composeTranscriptEntries(sourceId, opts.afterUuid))
      backfillFromEntries(t, entries)
      // Persist the pre-seed snapshot + spawn markers (spec §11): the canonical
      // fallback if the fork's CLI never copies the target log. spawnStarted is
      // flipped just before spawn(); targetLogObserved on the first log read.
      await this.forkSeedStore.save(forkId, entries)
      const promptUuids = await this.bridgeInheritedPromptUuids(forkId, sourceId, entries)
      return { promptUuids, historySeed: entries }
    } catch (err) {
      // Degraded but usable — same posture as ensureTranscriptReconciled.
      t.degraded = true
      log.warn(`[session ${forkId}] transcript pre-seed failed: ${(err as Error).message ?? err}`)
      return { promptUuids: [], historySeed: opts.seed ?? [] }
    } finally {
      t.reconciled = true
    }
  }

  /** Copy the source's promptUuid mappings for the INHERITED rows into the
   *  fork's own promptUuid sidecar, so a fork restart's reconcile backfill
   *  (which reads the fork's JSONL copy under SDK `v` uuids and rewrites via
   *  the FORK's store) restores the same server `u` uuids the pre-seeded
   *  rows carry — see preseedForkTranscript. Selection is by row uuid: only
   *  mappings whose `u` actually appears in the composed rows are bridged,
   *  so a discard-style truncated seed inherits only the kept prompts'
   *  mappings. The fork is not live yet (pre-seed runs before spawn), so
   *  load+save cannot race a concurrent send-append. Returns the bridged
   *  mappings for the caller to seed the live session's `promptUuids`
   *  with (see preseedForkTranscript's round-3 note). */
  private async bridgeInheritedPromptUuids(
    forkId: string,
    sourceId: string,
    entries: readonly SDKMessage[],
  ): Promise<PromptUuidEntry[]> {
    const sourceMappings = await this.promptUuidStore.load(sourceId)
    if (!sourceMappings || sourceMappings.length === 0) return []
    const rowUuids = new Set<string>()
    for (const m of entries) {
      const u = (m as { uuid?: unknown } | undefined)?.uuid
      if (typeof u === 'string') rowUuids.add(u)
    }
    if (rowUuids.size === 0) return []
    const inherited = sourceMappings.filter((e) => rowUuids.has(e.u))
    if (inherited.length === 0) return []
    const existing = (await this.promptUuidStore.load(forkId)) ?? []
    await this.promptUuidStore.save(
      forkId,
      retainPromptUuidEntries([...existing, ...inherited], this.historyCap),
    )
    log.info(
      `[session ${forkId}] bridged ${inherited.length} inherited prompt uuid mapping(s) from ${sourceId}`,
    )
    return inherited
  }

  /** Page the session's durable transcript by seq. `before` is an exclusive
   *  upper bound (omitted = newest page); `limit` defaults to 200 (the
   *  client's page size in the seq-window protocol). Cold / dormant sessions
   *  reconcile on first read, so a page served here always covers the full
   *  history the JSONL carries, not just the in-memory tail. */
  async getTranscriptWindow(id: string, before?: number, limit = 200): Promise<TranscriptWindow & { totalCount: number; degraded: boolean; rebuildBlocked?: 'client-upgrade-required' }> {
    const t = await this.ensureTranscriptReconciled(id)
    const win = t.store.window(before, limit)
    // Surface the recovery state (spec §10): the page is a read-only snapshot
    // when degraded; rebuildBlocked signals a capability refusal (old gen
    // still usable). The route returns this object verbatim, so the fields
    // reach the client's TranscriptPageResponse.
    return { ...win, totalCount: t.store.visibleCount, degraded: t.degraded, rebuildBlocked: t.rebuildBlocked }
  }

  /** A seq-centered page for search jumps. Null when the target seq is
   *  unknown or tombstoned. */
  async getTranscriptWindowAround(
    id: string,
    seq: number,
    beforeCount: number,
    afterCount: number,
  ): Promise<(TranscriptWindow & { totalCount: number; hasNewer: boolean }) | null> {
    const t = await this.ensureTranscriptReconciled(id)
    const win = t.store.around(seq, beforeCount, afterCount)
    return win ? { ...win, totalCount: t.store.visibleCount } : null
  }

  /** Visible messages strictly above `afterSeq`, ascending — the incremental
   *  session-search index watermark read. */
  async getTranscriptWindowAfter(
    id: string,
    afterSeq: number,
    limit: number,
  ): Promise<{ generation: number; headSeq: number; totalCount: number; messages: SeqMessage[] }> {
    const t = await this.ensureTranscriptReconciled(id)
    return {
      generation: t.store.generation,
      headSeq: t.store.headSeq,
      totalCount: t.store.visibleCount,
      messages: t.store.after(afterSeq, limit),
    }
  }

  /** Whole-session prompt/answer index (the pinned "show all questions"
   *  dropdown). Folds EVERY row the store holds — not just an on-screen page —
   *  through the same `applyOutlineRow` the client uses for live rows, and
   *  memoizes on (generation, headSeq, tombstoneEpoch). Degraded holders
   *  answer with the empty shape: their seq space may be missing history, and
   *  `asOfSeq: -1` lets the client fold every live row it receives. */
  async getSessionOutline(id: string): Promise<SessionOutlineSnapshot> {
    const t = await this.ensureTranscriptReconciled(id)
    if (t.degraded) {
      return { generation: t.store.generation, asOfSeq: -1, ownerSeq: null, entries: [], totalCount: 0, omittedCount: 0 }
    }
    const key = `${t.store.generation}:${t.store.headSeq}:${t.store.tombstoneEpoch}`
    const cached = this.outlineSnapshots.get(t.store)
    if (cached?.key === key) return cached.snapshot

    const state: SessionOutlineState = { entries: [], ownerSeq: null }
    t.store.forEachRow((row) => { applyOutlineRow(state, row) })
    // Whole-value and COMPLETE (DSH parity): every prompt the transcript has
    // ever held, newest last. There is no tail cap — a cap made old questions
    // permanently invisible while the dropdown kept claiming they were merely
    // "hidden". `omittedCount` stays on the wire as a deprecated 0.
    const snapshot: SessionOutlineSnapshot = {
      generation: t.store.generation,
      asOfSeq: t.store.headSeq - 1,
      ownerSeq: state.ownerSeq,
      entries: state.entries,
      totalCount: state.entries.length,
      omittedCount: 0,
    }
    this.outlineSnapshots.set(t.store, { key, snapshot })
    return snapshot
  }

  /** True when the session's transcript reconcile swallowed a failure. */
  async isTranscriptDegraded(id: string): Promise<boolean> {
    const t = await this.ensureTranscriptReconciled(id)
    return t.degraded
  }

  /** Monotonic counter bumped by transcript evictions; session search uses it
   *  to invalidate a cached index that still contains an evicted row. */
  async transcriptTombstoneEpoch(id: string): Promise<number> {
    const t = await this.ensureTranscriptReconciled(id)
    return t.store.tombstoneEpoch
  }

  /** Resolve one message uuid to its seq in the session's seq store — the
   *  legacy /history shim's `beforeUuid` translation. A cold store is
   *  reconciled first (an old client's uuid can only resolve against the FULL
   *  history, not whatever tail is in memory). Undefined when the uuid is
   *  unknown to the store. */
  async transcriptSeqOfUuid(id: string, uuid: string): Promise<number | undefined> {
    const t = await this.ensureTranscriptReconciled(id)
    return t.store.seqOf(uuid)
  }

  /** Current seq-space cursor for a session, or null when no store exists
   *  yet (never ingested, never read). Cheap snapshot for the WS `attached`
   *  frame (Task 5) and reconnect hole-detection. */
  transcriptHead(id: string): { generation: number; headSeq: number } | null {
    const t = this.transcriptStores.get(id)
    if (!t) return null
    return { generation: t.store.generation, headSeq: t.store.headSeq }
  }

  /** Client-facing seq-space epochs (spec §8.3), derived from the committed
   *  generation history + the store's durable tombstone counter. clearEpoch
   *  counts clear/compact resets; rebaseEpoch counts ordered-rebuild/recovery;
   *  lastFullResetGeneration is the newest clear/compact/recovery generation
   *  (the client full-resets when a rebase reports one above its local floor).
   *  Sync read of cached state — no reconcile, no I/O. */
  transcriptEpochs(id: string): { tombstoneEpoch: number; rebaseEpoch: number; clearEpoch: number; lastFullResetGeneration?: number } {
    const t = this.transcriptStores.get(id)
    const history = t?.generationHistory ?? []
    let rebaseEpoch = 0
    let clearEpoch = 0
    let lastFullResetGeneration: number | undefined
    for (const h of history) {
      if (h.reason === 'ordered-rebuild' || h.reason === 'recovery') rebaseEpoch++
      if (h.reason === 'clear' || h.reason === 'compact') clearEpoch++
      if (h.reason === 'clear' || h.reason === 'compact' || h.reason === 'recovery') {
        lastFullResetGeneration = lastFullResetGeneration === undefined ? h.generation : Math.max(lastFullResetGeneration, h.generation)
      }
    }
    return { tombstoneEpoch: t?.store.tombstoneEpoch ?? 0, rebaseEpoch, clearEpoch, lastFullResetGeneration }
  }

  /** Tombstone the given message uuids in the session's seq store and
   *  persist one `{ seq, evicted: true }` row per newly-tombstoned seq so
   *  the eviction survives a cold rehydrate (foldSidecarRows re-applies
   *  it). Returns the tombstoned seqs. Unknown uuids contribute nothing.
   *  Idempotent: an already-evicted uuid is not re-tombstoned nor
   *  re-persisted.
   *
   *  Reconcile-first (Task 5 review ruling): eviction keyed by uuid is only
   *  correct against a COMPLETE uuid→seq index, so a cold store is
   *  reconciled (awaited) before the tombstones land — an eviction against
   *  a half-hydrated index would tombstone the tail the store happens to
   *  know and silently miss the rest. A session that is neither live nor
   *  persisted has no transcript to reconcile against; its seq space is
   *  gone, so the call is a no-op (returning [] rather than resurrecting a
   *  ghost holder for a deleted id). */
  async evictTranscript(id: string, uuids: string[]): Promise<number[]> {
    if (!this.sessions.has(id) && !this.store?.get(id)) return []
    const t = await this.ensureTranscriptReconciled(id)
    if (t.degraded) throw new HttpError(423, 'transcript-degraded')
    const seqs = t.store.evict(uuids)
    // The tombstone must remember whether it was a HUMAN prompt: the session
    // outline's response cursor (`ownerSeq`) advances through tombstoned human
    // rows, and a cold rehydrate has no msg left to classify.
    for (const seq of seqs) {
      const msg = t.store.messageAt(seq)?.msg
      void t.sidecar.appendRow({ seq, evicted: true, human: isHumanUserMessage(msg as never) || undefined })
    }
    return seqs
  }

  /** Evict + broadcast in one step — the entry point for the two retraction
   *  paths (pump `model_refusal_fallback.retracted_message_uuids`, and the
   *  dialog broker's resolved-with-`retractedMessageUuids` hook). Fires the
   *  `messages-evicted` frame on the per-session message-status channel
   *  (same channel as `messages-withdrawn`: server-removed-messages signals,
   *  typed frame union, per-subscriber pushable). An empty seq list (all
   *  uuids unmapped, or idempotent re-resolution) broadcasts nothing — there
   *  is no state change to announce. Fire-and-forget at the call sites:
   *  eviction is durable via the sidecar regardless of whether a frame
   *  reaches a live tab. */
  private evictTranscriptAndBroadcast(id: string, uuids: string[]): void {
    const p = this.evictTranscript(id, uuids)
      .then((seqs) => {
        if (seqs.length === 0) return
        const head = this.transcriptHead(id)
        this.pushMessageStatus(id, {
          kind: 'messages-evicted',
          sessionId: id,
          seqs,
          generation: head?.generation ?? 0,
        })
      })
      .catch((err: unknown) => {
        log.warn(`[session ${id}] transcript eviction failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    // Track the in-flight chain so teardown can drain it before closing the
    // sidecar: the tombstone append sits BEHIND an awaited reconcile, and a
    // close racing that reconcile would lose the durable copy of an already-
    // broadcast withdrawal (the resurrect-on-rebuild bug).
    let set = this.pendingEvictions.get(id)
    if (!set) {
      set = new Set()
      this.pendingEvictions.set(id, set)
    }
    set.add(p)
    void p.finally(() => {
      set.delete(p)
      if (set.size === 0) this.pendingEvictions.delete(id)
    })
  }

  /** WeakMap accessor for the WS frame path (Task 5): the seq stamped onto
   *  a live `message` frame is read here at serialization time, so the
   *  message objects themselves stay untouched (no enumerable `seq` property
   *  leaking into ring entries, replay JSON, or equality checks). Undefined
   *  for messages outside the durable transcript. */
  transcriptSeqOf(_sessionId: string, message: object): number | undefined {
    return this.seqByMessage.get(message)?.seq
  }

  /** Seq + assignment-time generation for the WS frame path (spec §8.3).
   *  Unlike reading transcriptHead at serialization time, this keeps an old
   *  message object's frame on its OLD generation after a rebuild, so the
   *  client's generation guard drops it instead of misreading its seq. */
  transcriptFrameMetaOf(_sessionId: string, message: object): { seq: number; generation: number } | undefined {
    return this.seqByMessage.get(message)
  }

  /** Drop a session's in-memory seq-store state and delete its sidecar
   *  file. Called where the session's durable identity ends: explicit
   *  delete() and the discard path that unlinks the transcript. /clear is
   *  deliberately NOT here — it keeps the session resumable (transcript on
   *  disk), spawns the fresh conversation under a NEW id whose seq space
   *  starts at zero, so the "generation reset" is the new session itself. */
  private async removeTranscriptState(id: string, opts?: { strict?: boolean; sidecar?: TranscriptSidecar }): Promise<void> {
    const sidecars = new Set<TranscriptSidecar>()
    if (opts?.sidecar) sidecars.add(opts.sidecar)
    const current = this.transcriptStores.get(id)?.sidecar
    if (current) sidecars.add(current)
    // A restart may have no hydrated holder at all; the file still exists on disk.
    if (sidecars.size === 0) sidecars.add(new TranscriptSidecar(this.store?.getDir(), id))
    this.transcriptStores.delete(id)
    this.transcriptReconciles.delete(id)
    this.dropTranscriptWriter(id)
    // Drop the rebuild UX state so a reused id does not inherit a stale defer
    // pause or waiting-status marker (spec §8.1, Task 6).
    this.rebuildDeferred.delete(id)
    this.rebuildWaitingEmitted.delete(id)
    const removals = await Promise.allSettled([...sidecars].map((sidecar) => sidecar.remove(opts)))
    const failed = removals.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  }

  private isSessionDeleteTombstoned(id: string): boolean {
    return this.deletedSessionIds.has(id)
      || this.ordinaryDeletedSessionIds.has(id)
      || this.completedPermanentDeletes.has(id)
  }

  private beginPermanentDelete(id: string): void {
    this.deletedSessionIds.add(id)
    this.permanentDeleteCounts.set(id, (this.permanentDeleteCounts.get(id) ?? 0) + 1)
  }

  private failPermanentDelete(id: string, allowResume: boolean): void {
    if (this.completedPermanentDeletes.has(id)) {
      this.permanentDeleteCounts.delete(id)
      return
    }
    const remaining = (this.permanentDeleteCounts.get(id) ?? 1) - 1
    if (remaining > 0) {
      this.permanentDeleteCounts.set(id, remaining)
      return
    }
    this.permanentDeleteCounts.delete(id)
    if (allowResume) this.deletedSessionIds.delete(id)
  }

  private finishPermanentDelete(id: string): void {
    this.permanentDeleteCounts.delete(id)
    this.deletedSessionIds.delete(id)
    this.ordinaryDeletedSessionIds.delete(id)
    this.completedPermanentDeletes.add(id)
  }

  private finishOrdinaryDelete(id: string): void {
    // A completed ordinary delete now owns the tombstone until explicit
    // adoption.
    this.failPermanentDelete(id, false)
    if (this.completedPermanentDeletes.has(id)) {
      this.deletedSessionIds.delete(id)
      this.ordinaryDeletedSessionIds.delete(id)
      return
    }
    this.ordinaryDeletedSessionIds.add(id)
    if (!this.permanentDeleteCounts.has(id)) this.deletedSessionIds.delete(id)
  }

  /** Remove a session's provider-side transcript. Providers that own their
   *  storage (the native log directory) expose `deleteTranscript`; a provider
   *  without it falls back to the legacy CLI JSONL helpers (kept so deleting
   *  a legacy session still cleans its `~/.claude/projects` file), and the
   *  caller keeps invalidating the JSONL page cache. `single` selects
   *  deleteTranscriptFile vs deleteTranscriptFiles on the fallback. */
  private async deleteProviderTranscript(providerName: string, id: string, opts: { single: boolean }): Promise<boolean> {
    const provider = this.providers.get(providerName)
    if (provider.deleteTranscript) return provider.deleteTranscript(id)
    return opts.single ? deleteTranscriptFile(id) : deleteTranscriptFiles(id)
  }

  /** Delete a session for good: close its Query AND erase its persistence
   *  entry. The SDK transcript stays on disk unless deleteTranscript is true. */
  async delete(id: string, opts?: { deleteTranscript?: boolean }): Promise<void> {
    if (!isSafeSessionId(id)) throw new HttpError(400, `Invalid session id: ${id}`)
    const before = this.teamSessionState(id)
    const teamRootId = before?.teamRootId
    const isTeamRoot = teamRootId === id
    const isMember = teamRootId !== undefined && teamRootId !== id
    // Deleting the lead cascades to every teammate first; the root-wide
    // exclusive op serializes with in-flight teammate spawns / initial-task
    // deliveries so none can land an orphan member after removeTeam.
    if (isTeamRoot) {
      await this.teamService.runExclusive(id, async () => {
        if (!this.sessions.has(id) && !this.store?.has(id)) {
          await this.teamService.removeTeam(id)
          return
        }
        for (const member of this.listTeamMembers(id)) {
          await this.delete(member.id, opts)
        }
        await this.deleteSessionCore(id, opts)
        await this.teamService.removeTeam(id)
      })
      return
    }
    await this.deleteSessionCore(id, opts)
    if (isMember && teamRootId && before?.teamName) {
      await this.teamService.handleMemberRemoved(teamRootId, before.teamName).catch((err) => {
        log.warn(`[team ${teamRootId}] releasing tasks for deleted member ${before.teamName} failed:`, err)
      })
    }
  }

  /** Cancel in-flight sends and remove the session under its op lock. */
  private async deleteSessionCore(id: string, opts?: { deleteTranscript?: boolean }): Promise<void> {
    this.cancelPendingSend(id, 'delete')
    // Locked. unload({ terminated }) awaits the pump from inside the lock;
    // that's safe because the pump's teardown only reaches unlocked methods
    // (see the deadlock rule at opLock) and the await is capped at 1 s.
    // The queueing is bounded too (deleteLockMaxWaitMs): a setter wedged on
    // an SDK control request that never answers holds the lock forever, and
    // delete must still work then — it already tolerates running alongside
    // other work (unload is idempotent; the health monitor calls it unlocked).
    await this.opLock.run(
      id,
      () => this.doDeleteLocked(id, {
        deleteTranscript: opts?.deleteTranscript === true,
        cleanupWorktree: true,
      }),
      { maxWaitMs: this.deleteLockMaxWaitMs },
    )
  }

  private async hasSurvivingWorktreeConsumer(id: string, meta: SessionMeta): Promise<boolean> {
    if (!this.store || !meta.worktree) return false
    const stateDir = this.store.getDir()
    const target = resolve(await canonicalCwd(worktreePathOf(stateDir, id, meta.worktree, meta.cwd)))
    for (const other of this.store.list()) {
      if (other.id === id) continue
      const otherPath = other.worktree
        ? worktreePathOf(stateDir, other.id, other.worktree, other.cwd)
        : other.cwd
      if (!otherPath) continue
      const candidate = resolve(await canonicalCwd(otherPath))
      if (candidate === target || candidate.startsWith(target + sep)) return true
    }
    return false
  }

  private async deleteSourceForPermanentClear(id: string, replacementId: string): Promise<void> {
    // Never destroy the recoverable source when its replacement is already
    // dead. The same preflight covers initial clear and command-driven retry.
    this.requireRunnable(replacementId)
    try {
      await this.doDeleteLocked(id, { deleteTranscript: true, cleanupWorktree: false })
    } catch (err) {
      // Y already exists. Make its latest state visible in X's slot without
      // hiding the failed deletion or resurrecting a deleted replacement.
      const liveY = this.sessions.get(replacementId)
      const metaY = this.store?.get(replacementId)
      const latestY = liveY ? this.info(liveY) : metaY ? this.infoFromMeta(metaY) : undefined
      if (latestY) {
        this.broadcastGlobal({ kind: 'created', session: latestY, joinGroupOf: id, replacesSource: true })
      }
      const message = err instanceof Error ? err.message : String(err)
      throw new HttpError(500, `Created replacement session ${replacementId}, but permanent deletion of session ${id} failed: ${message}`)
    }
  }

  /** Delete while the caller owns the session op lock. clear-permanent uses
   *  the same lifecycle but retains the worktree inherited by its replacement. */
  private async doDeleteLocked(
    id: string,
    opts: { deleteTranscript: boolean; cleanupWorktree: boolean },
  ): Promise<void> {
      this.beginPermanentDelete(id)
      // Read the meta BEFORE store.remove drops the entry — the worktree
      // info must survive long enough to drive the cleanup below.
      const meta = this.store?.get(id)
      if (opts?.deleteTranscript) {
        // Resolve the provider only on the permanent-delete path: an ordinary
        // delete must not touch the registry after beginPermanentDelete (a
        // throw there would leave the id tombstoned).
        const provider = this.providers.get(meta?.provider ?? this.defaultProvider)
        // A provider that owns its transcript storage (native) deletes it via
        // its own method below, so the claude-specific findTranscriptFile
        // probe must not run for it.
        if (!provider.deleteTranscript) {
          try {
            await findTranscriptFile(id, { strict: true })
          } catch (err) {
            this.failPermanentDelete(id, true)
            throw err
          }
        }
      }
      const transcriptSidecar = opts?.deleteTranscript ? this.transcriptStores.get(id)?.sidecar : undefined
      if (opts?.deleteTranscript) {
        try {
          await withTimeout(this.pendingTitleWrites.get(id) ?? Promise.resolve(), this.permanentDeleteWaitMs)
        } catch (err) {
          this.failPermanentDelete(id, true)
          throw err
        }
      }
      const live = this.sessions.get(id)
      const previousLifecycle = live
        ? { terminated: live.meta.terminated, terminatedReason: live.meta.terminatedReason, running: live.runtime.turn.running }
        : undefined
      try {
        await this.unload(id, { terminated: true, reason: 'deleted', awaitDestroy: opts?.deleteTranscript === true })
      } catch (err) {
        this.failPermanentDelete(id, true)
        if (live && previousLifecycle) {
          this.patchMeta(live, {
            terminated: previousLifecycle.terminated,
            terminatedReason: previousLifecycle.terminatedReason,
          })
          live.runtime.turn.running = previousLifecycle.running
          this.broadcastGlobal({ kind: 'update', session: this.info(live) })
        }
        throw err
      }
      if (opts?.deleteTranscript) {
        const providerName = meta?.provider ?? this.defaultProvider
        const provider = this.providers.get(providerName)
        const deletesViaProvider = Boolean(provider.deleteTranscript)
        let deletedTranscript = false
        try {
          await this.snapshots.delete(id)
          // Delete the CLI transcript before any app-owned data. If this fails,
          // the retained sidecars still support a meaningful rollback/retry.
          deletedTranscript = await this.deleteProviderTranscript(providerName, id, { single: false })
          if (!deletesViaProvider) jsonlPageCache.invalidate(id)
          // Permanent deletion must not leave app sidecars behind or hide their
          // filesystem failures behind best-effort logging.
          const removals = await Promise.allSettled([
            this.promptUuidStore.remove(id, { strict: true }),
            this.clientOperationStore.remove(id, { strict: true }),
            this.steeredStore.remove(id, { strict: true }),
            this.turnAnchorStore.remove(id, { strict: true }),
            this.resultFrameStore.remove(id, { strict: true }),
            this.taskResultStore.remove(id, { strict: true }),
            this.taskOutputStore.removeSession(id),
            this.snapshotStore.remove(id, { strict: true }),
            this.removeTranscriptState(id, { strict: true, sidecar: transcriptSidecar }),
            // The fork-seed snapshot holds the FULL inherited transcript and
            // the reset journal holds reset markers — permanent deletion must
            // remove both (remove() propagates non-ENOENT, matching strict).
            this.forkSeedStore.remove(id),
            this.removeResetJournal(id),
          ])
          const failed = removals.find((r) => r.status === 'rejected')
          if (failed) throw failed.reason
        } catch (err) {
          this.failPermanentDelete(id, true)
          let canRestore = !this.completedPermanentDeletes.has(id)
          if (canRestore && deletedTranscript) {
            try {
              canRestore = meta && provider.hasTranscript
                ? await provider.hasTranscript(meta)
                : Boolean(await findTranscriptFile(id, { strict: true }))
            } catch {
              canRestore = false
            }
          }
          if (canRestore) {
            // A failed permanent upgrade re-adopts the transcript retained by
            // an earlier ordinary delete; its completed tombstone must not
            // block that rollback once no permanent delete remains active.
            if (!this.permanentDeleteCounts.has(id)) this.ordinaryDeletedSessionIds.delete(id)
            // Roll back to a resumable pre-delete session instead of leaving a
            // hard-terminated card. If an ordinary delete already removed the
            // index entry, re-adopt the still-present main transcript so a
            // queued permanent upgrade gets the same recovery/retry affordance.
            const needsCreate = !this.store?.has(id)
            let restored = meta
            if (!restored) {
              try {
                restored = await this.adoptDiskSession(id) ?? undefined
              } catch (adoptErr) {
                log.warn(`[session ${id}] permanent-delete rollback adopt failed:`, adoptErr)
              }
            }
            if (restored && !this.completedPermanentDeletes.has(id)) {
              if (!this.permanentDeleteCounts.has(id)) {
                this.snapshots.revive(id)
                this.snapshotStore.revive(id)
              }
              this.store?.upsert(restored)
              // A session removed by an already-completed ordinary delete must
              // be re-created in every tab; update-only reducers ignore unknown ids.
              if (needsCreate) this.broadcastGlobal({ kind: 'created', session: this.infoFromMeta(restored) })
              else this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(restored) })
            }
          }
          // A failure must not remove the persistence entry or emit `removed`.
          throw err
        }
      }
      // Best-effort worktree teardown (dir removed, branch kept). A failure
      // only warns — deletion must not be blocked by it.
      if (opts.cleanupWorktree && meta?.worktree && this.store && !(await this.hasSurvivingWorktreeConsumer(id, meta))) {
        await removeWorktreeForSession(this.store.getDir(), id, meta.worktree, log, meta.cwd)
      }
      this.store?.remove(id)
      // Terminal delete semantics: kill the tree AND remove the persisted
      // screen (close), unlike unload's keep-file dispose. Runs HERE — the
      // point where the session's durable identity ends — not earlier: the
      // failure/rollback paths above must leave a resumable session's
      // terminal intact, and the meta removal + this teardown are one
      // synchronous block, so no terminal op can re-materialize a slot for
      // the deleted id afterwards (terminalSlot then 404s on the missing
      // meta). A live session's slot was already disposed by unload(); a
      // DORMANT session's slot (terminal ops never wake the SDK, so unload
      // never saw it) is closed here, and a bare persisted file with no slot
      // is removed directly. Every call is idempotent when its target is
      // absent.
      this.terminals.get(id)?.close()
      this.terminals.delete(id)
      this.endTerminalSubscribers(id)
      this.terminalStore.remove(id)
      this.permanentClearReplacementIds.delete(id)
      if (!opts?.deleteTranscript) {
        void this.promptUuidStore.remove(id)
        void this.steeredStore.remove(id)
        void this.turnAnchorStore.remove(id)
        void this.resultFrameStore.remove(id)
        void this.taskResultStore.remove(id)
        void this.taskOutputStore.removeSession(id)
        void this.snapshotStore.remove(id)
        void this.removeTranscriptState(id)
        void this.removeResetJournal(id)
        void this.forkSeedStore.remove(id)
      }
      // Drop any stored recap — otherwise a new session that happens to
      // reuse this id (rare, but possible under --state-dir swaps) would
      // see the old summary. unload() already calls invalidate() but we
      // do it again here as a safety net for delete-without-unload paths.
      this.recapManager.invalidate(id)
      // Same reuse hazard for auxiliary usage counters.
      this.auxUsage.clear(id)
      if (opts?.deleteTranscript) this.finishPermanentDelete(id)
      else this.finishOrdinaryDelete(id)
      this.broadcastGlobal({ kind: 'removed', id })
  }

  /** Destroy a provider handle. Native's destroy() resolves once the core is
   *  closed — there is no subprocess to wait for. */
  private destroyProviderHandle(handle: ProviderSessionHandle, reason?: string): Promise<void> {
    return Promise.resolve(handle.destroy(reason))
  }

  /** Close the Query and drop the in-memory session, but keep metadata on
   *  disk so the user can resume it later. Used for explicit deletion and
   *  during graceful shutdown.
   *
   *  `terminated`: when true, the session is marked terminated in the
   *  persistence store (prevents future resume) — used on explicit delete
   *  and when the Query itself has ended. Default false.
   *
   *  `removeFromStore`: when true, drop the session's persisted meta AND
   *  broadcast `removed` (instead of a dormant `update` + writeStore). The
   *  on-disk transcript is NOT touched, so the session stays resumable via
   *  `adoptDiskSession` — only the sidebar/sessions.json entry is dropped.
   *  Used by `clear()` so a cleared session doesn't linger as a dormant
   *  sidebar entry. Default false. */
  async unload(id: string, opts: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean } = {}): Promise<void> {
    const s = this.sessions.get(id)
    if (!s) return
    this.cancelPrecomputed(s)
    if (opts.terminated) {
      this.patchMeta(s, {
        terminated: true,
        ...(opts.reason ? { terminatedReason: opts.reason } : {}),
      })
    }
    s.runtime.turn.running = false
    // A lead stop suppression only applies to the live turn it interrupted; a
    // teardown (sleep/delete/rebuild) has its own pending-delivery discard, so
    // no later genuine settle can be swallowed by a leftover token.
    this.teamStopSuppressed.delete(id)
    // Queued team deliveries for this session cannot survive the teardown:
    // fail them now (the inbox mutation is synchronous) so they don't linger
    // in the Team log as delivered. Pick the most specific reason the caller
    // stamped before unloading (sleep sets slept, delete sets terminated). A
    // transient termination (transcript rebuild) is reported as unavailable —
    // the session is coming back, not permanently gone.
    const teamDiscardReason = opts.terminated
      ? isTransientTerminatedReason(s.meta.terminatedReason)
        ? 'target session is unavailable'
        : 'target session is terminated'
      : s.meta.slept
        ? 'target session is asleep'
        : 'target session is unavailable'
    void this.teamService.discardPendingForSession(id, teamDiscardReason).catch((err) => {
      log.warn(`[session ${id}] discarding queued team deliveries failed: ${(err as Error).message ?? err}`)
    })
    // Abort any in-flight `!`/`!!` exec so its child process doesn't outlive
    // the session. execInSession's finally still clears execAbort, but this
    // fires the SIGKILL promptly rather than letting the orphan run to its
    // timeout / natural completion.
    s.runtime.misc.execAbort?.abort()
    // Embedded terminal: same lifecycle bound — kill the shell tree, but
    // KEEP the persisted screen (unload is reversible; a later create
    // restores it). Delete removes the file separately (doDeleteLocked).
    this.disposeTerminal(id)
    // Abort an in-flight /handoff summarize on the same lifecycle bound: its
    // aux call must not keep burning tokens against a session being torn down
    // (the compact tail would 404 anyway once the store entry is gone).
    s.runtime.compaction.handoffAbort?.abort(new HttpError(409, 'session closed'))
    // Stop polling any background subagents' transcripts — a late completion
    // must not broadcast into a session being torn down.
    this.stopBackgroundSubagentWatchers(id)
    if (opts.awaitDestroy) await this.destroyProviderHandle(s.services.handle, opts.reason ?? 'unload')
    else void this.destroyProviderHandle(s.services.handle, opts.reason ?? 'unload').catch((err) => {
      log.warn(`[session ${id}] provider destroy failed:`, err)
    })
    // Native destroy withdraws pending durable input synchronously, before its
    // first await. Only then may their deletion leases be released.
    this.releaseAllAttachmentLeases(id)
    // When terminating (explicit delete or graceful shutdown), await the
    // pump so the SDK subprocess has time to exit cleanly.
    if (opts.terminated) {
      try {
        await raceWithFallback(s.runtime.turn.pumpTask ?? Promise.resolve(), 1000, undefined)
      } catch { /* pump swallows errors internally */ }
    }
    this.permBroker.denyAll(s)
    this.elicitBroker.cancelAll(s)
    this.dialogBroker.cancelAll(s)
    // Cancel any pending git-status broadcast — without this, a timer
    // scheduled by the last mutating tool_use could still fire after the
    // session is removed (the broadcast itself is a no-op then, but the
    // timer is dead code that should be released up front).
    cancelGitBroadcast(this, id)
    endAllSubscribers(s)
    // Broadcast the running=false / terminated state BEFORE removing
    // from the map. Without this, the client's copy stays stale at
    // `running: true` — handleSelect then skips resume, and the user
    // hits a 409 on their next send. The session is still in the live
    // map at this point so info(s) works correctly.
    // `removeFromStore` suppresses the dormant `update` — `removed` is
    // broadcast at the tail instead (after the map delete), so the
    // client drops X from the sidebar rather than dimming it dormant.
    if (!opts.terminated && !opts.removeFromStore) {
      this.broadcastGlobal({ kind: 'update', session: this.info(s) })
    }
    this.sessions.delete(id)
    // Synchronous state cleanup FIRST, before any await: fire-and-forget unload
    // callers (e.g. setCwd's `void unload()`) read the persisted meta / live map
    // immediately after the call returns, so the map removal, broadcasts and meta
    // persist must all land synchronously. The transcript HOLDER is deliberately
    // kept alive past this point — the in-flight durable work drained below
    // resolves it dynamically (eviction chains via ensureTranscriptReconciled; the
    // writer's appendBatch dep via holder() → getOrCreateTranscript, see writerFor).
    // Dropping the holder before that work settles would lose a tombstone append
    // still awaiting its reconcile (resurrecting an already-withdrawn prompt on the
    // next rebuild) and let a pending writer commit re-create a fresh sidecar out
    // from under the drain. (recoverTail no longer truncates the landed v1 suffix —
    // it keeps every complete line — so the drain is about ordering, not clipping.)
    metrics.gauge('sessions_active', this.sessions.size)
    // Clear the recap state. The session is no longer in the manager's map so
    // getPhase will return 'unknown' from inside the manager — we still call
    // invalidate() to end any subscribers and clear the legacy in-flight slot.
    // Recap is in-memory only, so dropping the session here is the end of the line.
    this.recapManager.invalidate(id)
    this.recapManager.cleanup(id)
    // Delete / clear / permanent discard drop the session entirely; an
    // ordinary hibernate keeps the counters for the resumed session.
    if (opts.removeFromStore || opts.terminated) this.auxUsage.clear(id)
    this.permBroker.removeDenialTracker(id)
    if (opts.removeFromStore) {
      // clear(): drop X from sessions.json so it leaves the sidebar, but
      // LEAVE the transcript file on disk — resume(X) re-adopts it via
      // adoptDiskSession and recovers the pre-clear conversation. Broadcast
      // `removed` (not dormant `update`) so the sidebar drops X entirely.
      // Not terminated, no pump await — X is a normal resumable session,
      // just hidden from the sidebar.
      this.store?.remove(id)
      this.broadcastGlobal({ kind: 'removed', id })
    } else if (!this.completedPermanentDeletes.has(id)) {
      this.writeStore(s)
    }
    // Drain in-flight durable work against the still-live holder. Both drains are
    // conditional so an idle session never yields a microtask here (preserving the
    // synchronous contract above); only genuinely pending work awaits. The writer
    // quiesce covers BOTH serial chains: dispatchQueue feeds writerQueue, so a
    // writer-only drain could miss a commit a dispatch task issues mid-drain — that
    // commit would run after the holder drop and re-create the sidecar.
    const evictions = this.pendingEvictions.get(id)
    if (evictions) await Promise.allSettled([...evictions])
    const writer = this.transcriptWriters.get(id)
    if (writer?.hasPendingWork) await writer.quiesce()
    // Quiesce settled all pending commits against the live holder. Now FENCE the
    // writer (dropTranscriptWriter → close sets closedFlag) so any straggler commit
    // no-ops instead of re-resolving a fresh holder/sidecar after teardown (I3),
    // then drop the holder. The ndjson sidecar file is deliberately KEPT: unload()
    // (unlike delete()) leaves the session resumable, so a later resume re-hydrates
    // the seq space from the sidecar + JSONL instead of rebuilding it.
    const transcript = this.transcriptStores.get(id)
    this.dropTranscriptWriter(id)
    this.transcriptStores.delete(id)
    this.transcriptReconciles.delete(id)
    // Only after the synchronous contract is satisfied and the durable work is
    // drained do we stop appends and release the old fd; the ndjson file itself
    // remains for resume. close() flushes the sidecar's own queued rows.
    if (transcript) await transcript.sidecar.close()
  }

  /** List sessions: everything currently live + everything in the store
   *  that isn't live (as "hibernated" entries). */
  list(): SessionInfo[] {
    const out: SessionInfo[] = []
    const seen = new Set<string>()
    for (const s of this.sessions.values()) {
      if (this.deferredPublications.has(s.meta.id)) continue
      out.push(this.info(s))
      seen.add(s.meta.id)
    }
    if (this.store) {
      for (const meta of this.store.list()) {
        if (seen.has(meta.id) || this.deferredPublications.has(meta.id)) continue
        out.push(this.infoFromMeta(meta))
      }
    }
    // Most recent activity first — matches the old behaviour of live-only
    // sessions sitting at the top while the user works on them.
    out.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    return out
  }

  /** Adopt session-index changes written by another host sharing the state
   *  root and broadcast them to connected clients. Called by the host's
   *  poller; it never writes the index itself. */
  async syncSessionIndexFromDisk(): Promise<void> {
    if (!this.store) return
    // A local flush may have merged the other host's rows before this tick;
    // drain that adoption diff first, then read the file for anything since.
    this.broadcastSessionIndexDiff(this.store.drainAdoptedRemote())
    this.broadcastSessionIndexDiff(await this.store.syncFromDisk())
  }

  private broadcastSessionIndexDiff(diff: StoreIndexSync<SessionMeta>): void {
    for (const meta of diff.created) {
      if (this.sessions.has(meta.id) || this.deferredPublications.has(meta.id)) continue
      if (this.isSessionDeleteTombstoned(meta.id)) continue
      this.broadcastGlobal({ kind: 'created', session: this.infoFromMeta(meta) })
    }
    for (const { previous, next } of diff.updated) {
      if (this.sessions.has(next.id) || this.deferredPublications.has(next.id)) continue
      if (this.isSessionDeleteTombstoned(next.id)) continue
      // The store's raw comparison catches metadata churn; broadcast only
      // when the projected SessionInfo actually changes.
      if (JSON.stringify(this.infoFromMeta(previous)) === JSON.stringify(this.infoFromMeta(next))) continue
      this.broadcastGlobal({ kind: 'update', session: this.infoFromMeta(next) })
    }
    for (const id of diff.removed) {
      if (this.sessions.has(id) || this.deferredPublications.has(id)) continue
      this.broadcastGlobal({ kind: 'removed', id })
    }
  }

  /** Coarse per-session activity snapshot for host-side watchers (App Plugin
   *  background code that must NOT see the transcript). One entry per live
   *  session carrying the lifecycle + usage signals a polling plugin needs to
   *  pick an idle candidate — `pendingTurns`/`pendingPermissions` to skip
   *  working sessions, `historyLength` to skip thin ones, `lastActivityAt`
   *  for the idle clock. */
  listActivity(): SessionActivity[] {
    const out: SessionActivity[] = []
    for (const s of this.sessions.values()) {
      if (this.deferredPublications.has(s.meta.id)) continue
      const isWorking = s.runtime.turn.running && s.runtime.turn.pendingTurns > 0
      out.push({
        sessionId: s.meta.id,
        provider: s.meta.provider,
        cwd: s.meta.cwd,
        model: s.meta.model,
        running: s.runtime.turn.running,
        terminated: s.meta.terminated,
        slept: s.meta.slept,
        pendingTurns: s.runtime.turn.pendingTurns,
        pendingPermissions: this.permBroker.pendingCount(s),
        lastActivityAt: s.meta.lastActivityAt,
        workingSince: isWorking ? s.runtime.turn.workingSince : undefined,
        historyLength: s.runtime.transcript.history.length + s.runtime.transcript.subagentHistory.length,
      })
    }
    return out
  }

  /** List sessions resumable from disk via the SDK's `listSessions()`.
   *
   *  Unlike `list()` (which only knows about sessions THIS app created /
   *  persisted), this scans `~/.claude/projects/` for every transcript —
   *  including sessions the `claude` CLI created directly in the same
   *  project dirs, which never appear in our sidebar. That's the whole
   *  point of the /resume picker.
   *
   *  Each result is annotated against our live + persisted state:
   *    - `known`      — already in our store or in memory
   *    - `running`    — has a live Query right now
   *    - `terminated` — we've marked it un-resumable (e.g. transcript gone)
   *
   *  `dir` scopes to a project directory (and its worktrees); omit for all
   *  projects. Sorted newest-first by `lastModified`. SDK errors degrade to
   *  an empty list (mirrors hasSdkTranscript's fail-soft style). */
  async listResumable(opts?: { dir?: string }): Promise<ResumableSession[]> {
    const mapped: ResumableSession[] = []
    for (const provider of this.providers.list()) {
      if (!provider.listResumable) continue
      let raw: ResumableSession[]
      try {
        raw = await provider.listResumable(opts)
      } catch (err) {
        log.warn(`[session-manager] listResumable(${provider.name}) threw:`, err)
        continue
      }
      for (const s of raw) {
        const live = this.sessions.get(s.sessionId)
        const meta = this.store?.get(s.sessionId)
        const providerName = s.provider ?? live?.meta.provider ?? meta?.provider ?? provider.name
        if (live && live.meta.provider !== providerName) continue
        if (!live && meta?.provider && meta.provider !== providerName) continue
        const terminated = live?.meta.terminated ?? meta?.terminated ?? false
        // A session this app already knows shows a REAL title, not the SDK's
        // disk-derived display title — that one prefers the LAST user
        // prompt, so the /resume picker read every untitled session as "the
        // latest question". Precedence: the on-disk customTitle (a CLI-side
        // /rename must not be masked by our stored title — app-side renames
        // mirror INTO the transcript, so it's the freshest of the two), then
        // this app's own known title. There is NO derived fallback: untitled
        // sessions carry no title at all here (the provider's toResumable no
        // longer derives one from firstPrompt/summary either) — the picker
        // labels untitled rows itself from `firstPrompt` as a display-only
        // preview, and the sidebar falls back to the id prefix.
        const knownTitle = s.customTitle ?? live?.meta.title ?? meta?.title
        mapped.push({
          ...s,
          ...(knownTitle ? { title: knownTitle } : {}),
          provider: providerName,
          known: !!live || !!meta,
          running: !!live && live.runtime.turn.running,
          terminated,
          // Transient-terminated (crash / query error): the server's
          // resume() will still attempt it, so let the picker offer retry.
          canRetryResume:
            terminated &&
            isTransientTerminatedReason(live?.meta.terminatedReason ?? meta?.terminatedReason),
        })
      }
    }
    mapped.sort((a, b) => b.lastModified - a.lastModified)
    return mapped
  }

  /** List external transcripts the active host importers can see. T0 has one
   *  first-party adapter (Claude CLI); rows carry an opaque ref and never a
   *  filesystem path. Per-importer failures are returned as diagnostics. */
  async listImportableTranscripts(opts?: { dir?: string }): Promise<ImportableTranscriptsResponse> {
    const scanned = await this.transcriptImporters.scan({ cwd: opts?.dir })
    if (!this.store) return scanned
    // A row this app already knows is not importable (the native log is the
    // successor). Dedupe by source id and let the native/sidebar row win.
    return {
      ...scanned,
      sessions: scanned.sessions.filter((s) => !this.store?.get(s.sourceId) && !this.sessions.has(s.sourceId)),
    }
  }

  /** Native-log presence/completeness for an import target. A torn log is
   *  reportable as `hasLog` without a complete event count, which is exactly
   *  the case the publisher may rebuild from an intact external source. */
  private async nativeImportState(id: string): Promise<{ hasLog: boolean; completeEvents?: number }> {
    const stateDir = this.store?.getDir() ?? ''
    const hasLog = await hasNativeSessionLog(stateDir, id)
    if (!hasLog) return { hasLog: false }
    try {
      const snapshot = await loadNativeSessionLog(stateDir, id)
      if (snapshot && snapshot.totalBytes === snapshot.completeBytes) {
        return { hasLog: true, completeEvents: snapshot.neutralEvents?.length ?? 0 }
      }
    } catch {
      // corrupt/torn log: hasLog stays true, completeEvents stays undefined.
    }
    return { hasLog: true }
  }

  /** Import one scanned external transcript as a native v3 session.
   *
   *  The importer only proposes events; this method owns identity, collision
   *  checks, validation/publication and meta commit. The per-id op lock keeps
   *  two concurrent imports from racing the same target. A source changed
   *  after scan is refused by the registry's fresh stat. */
  async importTranscript(input: { importerId: string; ref: string }): Promise<TranscriptImportResponse> {
    const proposal = await this.transcriptImporters.import(input)
    if (!proposal.ok) return proposal
    const { targetId, cwd, title, updatedAt, events } = proposal
    if (!isSafeSessionId(targetId)) return { ok: false, reason: `unsafe session id: ${targetId}` }
    if (this.store?.get(targetId)) {
      const state = await this.nativeImportState(targetId)
      if (state.completeEvents !== undefined) {
        return { ok: true, status: 'alreadyImported', sessionId: targetId, events: state.completeEvents }
      }
      // A torn native log may be rebuilt; a meta with no log at all is an
      // existing session, not an import target.
      if (!state.hasLog) return { ok: false, reason: `a session with id '${targetId}' already exists` }
    }
    return this.opLock.run(targetId, async () => {
      // Re-check inside the lock: a create/resume may have won since the
      // optimistic check above.
      if (this.store?.get(targetId)) {
        const state = await this.nativeImportState(targetId)
        if (state.completeEvents !== undefined) {
          return { ok: true, status: 'alreadyImported', sessionId: targetId, events: state.completeEvents }
        }
        if (!state.hasLog) return { ok: false, reason: `a session with id '${targetId}' already exists` }
      }
      if (!this.store) return { ok: false, reason: 'session store unavailable' }
      const published = await publishTranscriptLog({
        stateDir: this.store.getDir(),
        id: targetId, cwd, events, tempSuffix: '.importing',
      })
      if (published.status === 'refused') return { ok: false, reason: published.reason }
      const now = Date.now()
      const meta = {
        id: targetId,
        provider: 'native',
        createdAt: updatedAt || now,
        lastActivityAt: updatedAt || now,
        cwd,
        ...(title ? { title } : {}),
        messageCount: 0,
        terminated: false,
        // The source file's existence proves at least one completed turn; the
        // native reader's no_data guard requires a non-null value.
        lastTurnAt: updatedAt || now,
        // Own-list semantics, matching adoptDiskSession: record the current
        // global MCP set so a re-spawn carries this selection, not a future set.
        mcpServerNames: Object.keys(this.mcpStore?.toSdkConfig() ?? {}),
      }
      this.store.upsert(meta)
      const info = this.infoFromMeta(meta)
      for (const sub of this.globalSubscribers.values()) sub.push({ kind: 'update', session: info })
      return {
        ok: true as const,
        status: published.status === 'already' ? 'alreadyImported' as const : 'imported' as const,
        sessionId: targetId,
        events: events.length,
      }
    })
  }
  /** Total tool-permission requests currently pending across ALL live
   *  sessions. Derived at read time (metrics snapshot) instead of a
   *  manually-maintained gauge — a per-session `pending.size` written to a
   *  global gauge would be last-writer-wins, and every future
   *  pending-clearing path (denyAll, abort, decide) would have to remember
   *  to update it. */
  totalPendingPermissions(): number {
    let total = 0
    for (const s of this.sessions.values()) total += this.permBroker.pendingCount(s)
    return total
  }

  /** Cheap count of all sessions (live + persisted) without allocating
   *  a full SessionInfo list. Use for health probes etc. */
  sessionCount(): number {
    if (!this.store) return this.sessions.size
    // Start with the store count, then add live sessions that are NOT
    // yet persisted (e.g. just created). This avoids allocating an array
    // from store.list() and is equivalent to the original
    // live + (store - overlap) formula.
    let count = this.store.count()
    for (const id of this.sessions.keys()) {
      if (!this.store.has(id)) count++
    }
    return count
  }

  get(id: string): SessionInfo {
    const live = this.sessions.get(id)
    if (live) return this.info(live)
    const meta = this.store?.get(id)
    if (meta) return this.infoFromMeta(meta)
    throw new HttpError(404, `session ${id} not found`)
  }

  /** Everything an auxiliary LLM call needs for a session: the resolved model
   *  plus the credentials of the SESSION's own profile — the subscription its
   *  CLI subprocess already runs on. A session pinned to a non-active profile
   *  must not send its recap to another profile's endpoint (one profile's
   *  model id on another profile's URL is a 401/404 for every gateway).
   *
   *  Model resolution: the profile's `recapModel` override, else the session's
   *  own model; `autoClassifierModel` is global, not per-profile, and is
   *  therefore applied only to sessions on the active profile. Works for live
   *  and dormant sessions alike. */
  auxTargetFor(
    id: string,
    field: 'recap' | 'commitMessage' | 'classifier' | 'pluginAi',
  ): AuxLlmTarget | undefined {
    const live = this.sessions.get(id)
    const session = live ? live.meta : this.store?.get(id)
    if (!session) return undefined
    // A LIVE session must mirror what its subprocess is really running with:
    // the profile captured at spawn — activating another profile does not
    // re-resolve a running session's model or credentials, only a restart
    // does. A dormant session has no subprocess, so its persisted pin decides,
    // else the active profile it would be resumed with.
    const profile = effectiveProfileFor(live ? live.runtime.capabilities.spawnProfile.id : session.profileId)
    const fallback = session.model
    // autoClassifierModel is a GLOBAL setting (no profile carries it), so it is
    // only meaningful for a session running on the profile it was written for.
    // Applying it to a session on another provider would hand that provider a
    // model id it does not serve — the exact misroute this resolution exists to
    // prevent.
    // `pluginAi` (an app plugin's `ai.request` scoped to a session) and
    // `commitMessage` (the Git panel's generator) have no config field of their
    // own, so they take the session's own model.
    const override = field === 'recap'
      ? profile.recapModel
      : field === 'classifier' && profile.id === defaultConfig.activeProfileId
        ? defaultConfig.autoClassifierModel
        : ''
    return {
      model: override || fallback,
      protocol: profileProtocol(profile),
      baseUrl: profile.baseUrl,
      authToken: profile.authToken,
    }
  }

  /** Snapshot of the in-memory message history for a live session.
   *  Returns null for dormant (not-in-memory) sessions. */
  getHistory(id: string): SDKMessage[] | null {
    const s = this.sessions.get(id)
    return s ? this.mergedHistory(s) : null
  }

  /** Cached context-usage snapshot for a session, or null when the session is
   *  unknown or has no snapshot yet. Cheap: reads the value the pump cached
   *  from the last context-usage frame — never touches the SDK (contrast the
   *  live `contextUsage(id)` above, which round-trips to the subprocess). */
  getCachedContextUsage(id: string): import('./session-pump.js').LiteContextUsage | null {
    return this.sessions.get(id)?.runtime.usage.lastContextUsage ?? null
  }

  /** Offset-paginated read of a session's FULL transcript from disk, used by
   *  the frontend to lazy-load messages evicted from the in-memory ring.
   *  Works for dormant sessions too — reads the JSONL directly and does not
   *  require the session to be live. The session must exist in the store
   *  (404 otherwise); a session that never wrote a transcript returns an
   *  empty page. */
  async getHistoryPage(
    id: string,
    opts: { before?: number; beforeUuid?: string; limit: number },
  ): Promise<HistoryPage> {
    // Require the session to be known (live or persisted) so we don't serve
    // arbitrary uuids off disk.
    const live = this.sessions.get(id)
    const meta = this.store?.get(id)
    if (!live && !meta) {
      throw new HttpError(404, 'session not found')
    }
    // Side Chat: exclude the inherited parent prefix via the fork boundary so
    // paging (the client's loadOlder scroll-up) never surfaces the parent's
    // history inside the Side Chat UI. Undefined for non-Side-Chat sessions.
    const afterUuid = live?.meta.forkBoundaryUuid ?? meta?.forkBoundaryUuid
    let page = await this.readProviderHistoryPage(live?.meta.provider ?? meta?.provider ?? this.defaultProvider, id, {
      ...opts,
      ...(afterUuid ? { afterUuid } : {}),
    })
    // Mid-run steering 回放拼接（spec §8.2）：steered 消息不在 CLI JSONL 里
    // （additionalContext 落盘为不可渲染的 attachment），sidecar 是它唯一的
    // 磁盘回放来源——按 steeredAt 时间戳拼进页面。splice 自带去重规则
    // （requeued/withdrawn 跳过；比页内最新还新跳过）。
    const steered = await this.steeredStore.load(id)
    if (steered && steered.length > 0) {
      page = spliceSteeredIntoPage(page, steered)
    }
    return page
  }

  async searchMessages(
    query: string,
    opts: { limit?: number; sessionId?: string; cwd?: string } = {},
  ): Promise<MessageSearchHit[]> {
    const q = query.trim()
    if (q.length < 2) return []
    const limit = clampSearchLimit(opts.limit)
    // `sessionId` narrows to one session; `cwd` narrows to sessions spawned in
    // that directory (first-party history-tools `sameCwdOnly`) — compared via
    // canonical paths so symlinked spellings of the same dir still match.
    let sessions = this.list()
    if (opts.sessionId != null) sessions = sessions.filter((s) => s.id === opts.sessionId)
    if (opts.cwd != null) {
      const wanted = opts.cwd
      const kept = []
      for (const s of sessions) {
        if (await sameCwd(s.cwd, wanted)) kept.push(s)
      }
      sessions = kept
    }

    // Search sessions in parallel with a concurrency cap to avoid
    // overwhelming the filesystem or event loop.
    const CONCURRENCY = 10
    const allHits: MessageSearchHit[] = []
    const attachmentOnlyHits = new Set<MessageSearchHit>()
    let idx = 0
    const searchSession = async (info: SessionInfo) => {
      const live = this.sessions.get(info.id)
      const meta = this.store?.get(info.id)
      const providerName = live?.meta.provider ?? meta?.provider ?? info.provider ?? this.defaultProvider
      const provider = this.providers.get(providerName)
      if (!provider.readHistoryEntries) return

      let entries: HistoryEntry[]
      try {
        // Side Chat: exclude the inherited parent prefix via the fork boundary
        // so parent content doesn't surface as a hit under the Side Chat title.
        const afterUuid = live?.meta.forkBoundaryUuid ?? meta?.forkBoundaryUuid
        entries = await provider.readHistoryEntries(info.id, afterUuid ? { afterUuid } : {})
      } catch (err) {
        log.warn(`[session-manager] searchMessages(${info.id}) history read failed:`, err)
        return
      }

      let sessionMatchOrdinal = 0
      for (const entry of entries) {
        const segments = extractMessageSearchSegments(entry.message as SDKMessage)
        const matchCount = countMessageSearchMatches(segments, q)
        if (matchCount === 0) continue
        const first = locateMessageSearchMatch(segments, q, 0)
        if (first === null) continue
        const matchOrdinal = sessionMatchOrdinal
        sessionMatchOrdinal += matchCount
        const uuid = messageUuid(entry.message)
        const hit: MessageSearchHit = {
          id: `${info.id}:${uuid ?? entry.index}`,
          sessionId: info.id,
          sessionTitle: info.title,
          cwd: info.cwd,
          messageUuid: uuid ?? String(entry.index),
          messageIndex: entry.index,
          messageType: messageType(entry.message),
          snippet: buildSnippet(segments[first.segmentIndex].text, q),
          matchCount,
          matchOrdinal,
          messageMatchOrdinal: 0,
          lastModified: info.lastTurnAt ?? info.lastActivityAt,
        }
        const attachmentMatchCount = countMessageSearchMatches(
          segments.filter((segment) => segment.type === 'attachment'),
          q,
        )
        if (attachmentMatchCount === matchCount) attachmentOnlyHits.add(hit)
        allHits.push(hit)
      }
    }

    // Run up to CONCURRENCY searches in parallel.
    const workers: Promise<void>[] = []
    const next = async (): Promise<void> => {
      while (idx < sessions.length) {
        const i = idx++
        await searchSession(sessions[i])
      }
    }
    for (let w = 0; w < Math.min(CONCURRENCY, sessions.length); w++) {
      workers.push(next())
    }
    await Promise.all(workers)

    // Ordinary-text hits rank before attachment-name-only hits; recency is
    // preserved within each class, then the bounded result is truncated.
    allHits.sort((a, b) => Number(attachmentOnlyHits.has(a)) - Number(attachmentOnlyHits.has(b))
      || (b.lastModified ?? 0) - (a.lastModified ?? 0))
    return allHits.slice(0, limit)
  }

  /**
   * Whether quitting now would interrupt user-visible work. Checks LIVE
   * sessions only (a dormant session has no pump, so it cannot be running),
   * and treats non-terminal non-ambient task records as work because a
   * background shell/subagent can outlive its parent turn.
   *
   * The desktop host calls this before showing its quit confirmation. It is
   * deliberately not built on `debugSessions()` — that is the dev-only
   * `appdebug` surface, not a lifecycle contract.
   */
  inspectQuit(): { activeTasks: boolean } {
    for (const s of this.sessions.values()) {
      if (s.meta.terminated) continue
      if (sessionInterruptsQuit({
        pendingTurns: s.runtime.turn.pendingTurns,
        turnActive: s.runtime.turn.turnActive === true,
        pendingPermissions: this.permBroker.pendingCount(s),
        queueDepth: s.services.handle.queueDepth,
        clearing: s.runtime.turn.clearing === true,
        handoffActive: s.runtime.compaction.handoffAbort !== undefined,
        // Same "background work" rule as quiesce eligibility: running/stopped
        // shells, workflows, and backgrounded subagents; foreground work is
        // already covered by pendingTurns/turnActive, and ambient/skipTranscript
        // records are CLI housekeeping.
        backgroundTasks: this.backgroundWorkCount(s),
      })) return { activeTasks: true }
    }
    return { activeTasks: false }
  }

  async shutdown(): Promise<void> {
    this.healthMonitor.stop()
    // Stop the cross-host Team snapshot poller and end team subscriptions so
    // no interval survives the host and no subscriber iterator hangs.
    this.teamService.dispose()
    // Reject every parked client-debug tool call and clear its timer — an
    // armed request timer would otherwise keep the event loop alive up to
    // its full timeout after SIGINT (see ClientDebugBroker.disposeAll).
    this.clientDebugBroker.disposeAll('host shutting down')
    // End all global subscribers so their iterators resolve and
    // don't hang waiting for events that will never arrive.
    for (const sub of this.globalSubscribers.values()) sub.end()
    this.globalSubscribers.clear()
    const ids = Array.from(this.sessions.keys())
    // Collect pump tasks before unload removes sessions from the map.
    const pumpTasks: Promise<void>[] = []
    for (const id of ids) {
      const task = this.sessions.get(id)?.runtime.turn.pumpTask
      if (task) pumpTasks.push(task)
    }
    // Unload without terminating: the user may have exited cleanly and
    // will want to resume on next launch. Only Query-ended sessions stay
    // terminated (that flag was already set by the pump's finally block).
    await Promise.all(ids.map((id) => this.unload(id)))
    // Terminal slots outlive the live map: a dormant session's terminal is a
    // real PTY too, and unload() only tears down live sessions. Sweep the
    // remaining slots with the same dispose + flush (keep-file) contract so
    // no shell outlives the server.
    for (const id of [...this.terminals.keys()]) this.disposeTerminal(id)
    // Await remaining pump tasks so SDK subprocesses exit cleanly.
    // unload() without terminate doesn't await the pump (GC speed), but
    // on shutdown we want a clean exit — give each pump up to 5 s.
    if (pumpTasks.length > 0) {
      await raceWithFallback(Promise.allSettled(pumpTasks), 5000, undefined)
    }
    await this.store?.flush()
  }

  // --- internals ---

  private require(id: string): Session {
    const s = this.sessions.get(id)
    if (!s) throw new HttpError(404, `session ${id} not found`)
    return s
  }

  /** Like require(), but additionally ensures the session is alive and
   *  the Query is still running — the precondition for send/sendContent. */
  private requireRunnable(id: string): Session {
    const s = this.require(id)
    if (s.meta.terminated) {
      log.warn(`[session ${id}] send rejected — session is terminated`)
      throw new HttpError(410, `session ${id} is terminated`)
    }
    if (!s.runtime.turn.running) {
      log.warn(`[session ${id}] send rejected — session is not running`)
      throw new HttpError(409, `session ${id} is not running; resume it first`)
    }
    return s
  }

  /** Reject user-input turns during a provider transition when the current
   *  handle cannot safely accept them. The closed-handle check is the
   *  invariant: never acknowledge or broadcast a user turn after its provider
   *  input has closed — a push to an ended Pushable is silently dropped, so
   *  the UI would paint a bubble the SDK never sees.
   *
   *  The clean-exit / auto-resume gap is deliberately NOT a
   *  rejection reason: autoResume keeps the old handle's input queue OPEN
   *  while it builds resume options, and respawnInPlace drains that queue
   *  (drainQueuedInput) and re-enqueues onto the fresh handle — so a turn
   *  sent during the resume window is carried to the new Query as its next
   *  input, not lost. Rejecting every in-gap send would degrade the normal
   *  resume experience for the sake of a transient state the carryover
   *  already handles. Applied to send()/sendContent() only — NOT clear() (the
   *  reset escape hatch must stay usable during recovery) or execInSession
   *  (local !bash, doesn't touch the SDK handle). */
  private requireSendable(id: string): Session {
    const s = this.requireRunnable(id)
    if (s.runtime.compaction.handoffAbort) {
      throw new HttpError(409, `session ${id} is handing off; retry when the new session is ready`)
    }
    if (s.services.handle.closed) {
      log.warn(`[session ${id}] send rejected — provider input is closed`)
      throw new HttpError(409, `session ${id} is not ready for input; retry shortly`)
    }
    return s
  }

  /** Like require(), but additionally insists the Query is still live.
   *  Use for any method that forwards a control request to the SDK — the
   *  subprocess's stdin is closed once `running` flips to false, so a
   *  subsequent `supportedModels` / `getContextUsage` / etc. would otherwise
   *  throw `ProcessTransport is not ready for writing` from deep in the
   *  SDK and end up as an unhandled error in the Hono router. */
  private requireLive(id: string): Session {
    const s = this.require(id)
    if (!s.runtime.turn.running) {
      throw new HttpError(410, `session ${id} is not running`)
    }
    return s
  }

  private requireProviderCapability(
    providerName: string,
    capability: keyof ProviderCapabilities,
    action: string,
  ): void {
    const provider = this.providers.get(providerName)
    if (!provider.capabilities[capability]) {
      throw new HttpError(501, `provider ${providerName} does not support ${action}`)
    }
  }

  /** Capabilities of a provider, the single idiom for provider-specific manager
   *  behavior (reads a flag instead of hardcoding a provider name). Callers
   *  include disk/body-derived names (create's body.provider, resume's
   *  meta.provider), not only live sessions: ProviderRegistry.get throws
   *  HttpError(400) for an unknown name, so an unregistered provider surfaces
   *  as a 400 rather than a silent capability-less fallback. */
  private capsOf(provider: string): ProviderCapabilities {
    return this.providers.get(provider).capabilities
  }

  private requireHandleMethod<T extends (...args: never[]) => unknown>(
    s: Session,
    method: keyof ProviderSessionHandle,
    action: string,
    capability?: keyof ProviderCapabilities,
    opts?: ControlWrapOpts,
  ): T {
    if (capability) this.requireProviderCapability(s.meta.provider, capability, action)
    const fn = s.services.handle[method]
    if (typeof fn !== 'function') {
      throw new HttpError(501, `provider ${s.meta.provider} does not support ${action}`)
    }
    const bound = fn.bind(s.services.handle) as (...args: never[]) => unknown
    // Wrap so every SDK control failure surfaces as a semantic 502 naming the
    // action, instead of a bare 500 with an opaque SDK error string (e.g. an
    // MCP reconnect surfacing "Connection closed"). Facts only — the action
    // label plus the upstream error text; HttpErrors (phase guards, 501s)
    // pass through untouched and are never re-wrapped.
    const wrapped = async (...args: never[]) => {
      try {
        return await bound(...args)
      } catch (err) {
        // The instanceof pre-check is load-bearing beyond dedup with
        // controlHttpError's own pass-through: it keeps phase-guard HttpErrors
        // (interrupt-while-idle, capability 501s, …) out of the warn log —
        // those are expected client-visible responses, not anomalies.
        if (err instanceof HttpError) throw err
        log.warn(`[session ${s.meta.id}] ${action} failed:`, err)
        throw controlHttpError(action, err, opts)
      }
    }
    return wrapped as T
  }

  private sessionInfoContext(): SessionInfoProjectionContext {
    return {
      defaultProvider: this.defaultProvider,
      capsOf: (provider) => this.capsOf(provider),
      terminalSupported: terminalCapability().supported,
      terminalRunning: (id) => this.terminals.get(id)?.running === true,
      teamModeEnabled: (rootId) => this.teamModeEnabled(rootId),
    }
  }

  /** Assemble the live-only SessionInfo fields from the live Session/handle.
   *  Everything else comes from the shared projectSessionInfo base. */
  private liveInfoOverlay(s: Session): SessionLiveOverlay {
    const isWorking = s.runtime.turn.running && s.runtime.turn.pendingTurns > 0
    return {
      subscribers: s.runtime.channels.subscribers.size,
      messageCount: s.runtime.transcript.history.length + s.runtime.transcript.subagentHistory.length,
      betas: s.meta.betas,
      fastModeState: s.runtime.capabilities.fastModeState,
      fastModeSupported: s.runtime.capabilities.fastModeSupported,
      sandbox: s.services.handle.getSandboxStatus?.(),
      compacting: s.runtime.compaction.compacting,
      pluginErrors: s.runtime.capabilities.pluginErrors,
      effortOptions: s.runtime.capabilities.effortOptions,
      effortDefault: s.runtime.capabilities.effortDefault,
      thinkingSupported: s.runtime.capabilities.thinkingSupported,
      steeringSupported:
        (s.services.handle as ProviderSessionHandle).steeringActive ??
        this.capsOf(s.meta.provider).supportsSteering,
      running: s.runtime.turn.running,
      working: isWorking,
      workingSince: isWorking ? s.runtime.turn.workingSince : undefined,
      // Background (async) subagents still in flight. The parent turn may
      // have completed (working=false) while these keep running; the sidebar
      // uses the count to show a 'waiting' state instead of plain 'live'.
      //
      // Counted from the folded task map, NOT from the background-watcher
      // registry: the CLI's SubagentStop hook fires BOTH at a subagent's
      // final stop and at a pause where it still has live background work of
      // its own (probe-verified — the hook's background_tasks list is the
      // parent session's in-flight set and lags the stop edge, so it cannot
      // discriminate). Settling the watcher on a pause deleted its registry
      // entry early and let this count hit 0 while subagents were still
      // pending — the sidebar's waiting → live flicker. The task map instead
      // tracks liveness from the CLI's own authoritative in-flight list
      // (reconcileTasksFromStopHook) and stays correct across pauses.
      backgroundSubagentCount: this.backgroundSubagentCount(s),
      pendingPermissionCount: this.permBroker.pendingCount(s),
      phase: this.phaseOf(s),
      // Runtime-only: the turn-complete toast reads this from the
      // session-update that flips `working` to false. Deliberately live-only
      // (never persisted). Cleared when a turn is dispatched or first
      // observed, so a turn ending without a result cannot re-announce an
      // unrelated reply.
      lastTurnSummary: s.runtime.turn.lastTurnSummary,
      recap: s.runtime.transcript.recap,
      skillOverride: s.runtime.ramOverrides.skillOverride,
      transcriptDegraded: this.transcriptStores.get(s.meta.id)?.degraded === true,
      firstPartyRevision: s.runtime.capabilities.firstPartyRevision,
    }
  }

  private info(s: Session): SessionInfo {
    return projectSessionInfo(s.meta, this.liveInfoOverlay(s), this.sessionInfoContext())
  }

  /** Number of background subagents currently in flight, derived from the
   *  folded task map (CLI-authoritative liveness — see the backgroundSubagentCount
   *  note in info()). Feeds the sidebar's 'waiting' dot and phaseOf.
   *
   *  Exclusions: ambient / skipTranscript records are CLI housekeeping, not
   *  user-visible background subagents (and the sweep never settles them, so
   *  counting them would strand phaseOf at 'working' forever); records with
   *  isBackgrounded === false are FOREGROUND subagents (the turn itself waits
   *  on them — `working` already covers those). */
  private backgroundSubagentCount(s: Session): number {
    let n = 0
    for (const rec of s.runtime.tasks.tasks.values()) {
      if (rec.taskType !== 'subagent') continue
      if (rec.isBackgrounded === false || rec.ambient === true || rec.skipTranscript === true) continue
      if (!isTerminalTaskStatus(rec.status)) n++
    }
    return n
  }

  /** All active/waiting BACKGROUND work — subagents AND shells AND workflows
   *  (spec §8.1 quiesceEligible: a rebuild must not quiesce over a running
   *  background shell/workflow even while the main turn is idle). Same exclusions
   *  as backgroundSubagentCount minus the subagent-only filter: foreground records
   *  (isBackgrounded===false) are covered by the executing-turn check; ambient /
   *  skipTranscript records are CLI housekeeping the sweep never settles, so
   *  counting them would strand the predicate at 'blocked' forever. Kept SEPARATE
   *  from backgroundSubagentCount, which feeds phaseOf / the sidebar's subagent
   *  'waiting' dot and must keep its subagent-only semantics. */
  private backgroundWorkCount(s: Session): number {
    let n = 0
    for (const rec of s.runtime.tasks.tasks.values()) {
      if (rec.isBackgrounded === false || rec.ambient === true || rec.skipTranscript === true) continue
      if (!isTerminalTaskStatus(rec.status)) n++
    }
    return n
  }

  /** Coarse-grained lifecycle phase. Single source of truth for
   *  client-side gates that today re-derive the same state from the
   *  primitives (working / running / terminated / queueDepth /
   *  pending permissions). The recap auto-fire timer is the first
   *  caller, but anything else that wants "is the session quiet right
   *  now?" should read `phase` rather than re-implementing the rule. */
  phaseOf(s: Session): SessionPhase {
    if (s.meta.terminated) return 'terminated'
    if (!s.runtime.turn.running) return 'dormant'
    // Any in-flight assistant turn, queued user input, unanswered
    // tool-permission prompt, or running background subagent counts as
    // "working" — none of those are safe moments to summarise the
    // conversation (the transcript is still being appended to).
    if (s.runtime.turn.clearing) return 'working'
    if (s.runtime.compaction.handoffAbort) return 'working'
    if (s.runtime.turn.pendingTurns > 0) return 'working'
    if (s.services.handle.queueDepth > 0) return 'working'
    if (this.permBroker.pendingCount(s) > 0) return 'working'
    if (this.backgroundSubagentCount(s) > 0) return 'working'
    // A running embedded terminal joins the idle guard exactly like a
    // background subagent: sleep must not silently kill the user's shell.
    if (this.terminals.get(s.meta.id)?.running) return 'working'
    return 'idle'
  }

  /** Register the app-plugin invocation probe used by quiesceEligible (spec
   *  §8.1). The App Plugin host (AppPluginManager) calls this with a predicate
   *  over its in-flight invocation registry so an accepted plugin command counts
   *  as work that must complete before a rebuild quiesces the session. */
  setPluginInvocationProbe(probe: (sessionId: string) => boolean): void {
    this.pluginInvocationProbe = probe
  }

  /** Whether a live session is quiesced enough to run an ordered rebuild (spec
   *  §8.1). True when there is no executing tool/turn work, no active/waiting
   *  background task, no accepted plugin invocation, and no in-flight send.
   *
   *  Deliberately NOT `phaseOf(s) === 'idle'`: phaseOf maps a broker-blocked
   *  session (pending permission / elicitation / dialog) to 'working', but such
   *  a session IS eligible — the rebuild's first step settles the broker
   *  (denyAll/cancelAll), so a pending prompt must not block the rebuild.
   *
   *  `queuedInputs > 0` rejects ONLY while a turn/tool is actually executing:
   *  a live queued input always carries pendingTurns > 0 (the pump keeps the
   *  working state continuous across back-to-back turns via moreQueued), so the
   *  executing-turn check covers it; broker-blocked and dormant queued input is
   *  a legal drain state (the executor drains/preserves it). */
  quiesceEligible(s: Session): boolean {
    // Mid-unload window (final review #1): running flips false BEFORE the
    // session leaves the map — a torn-down provider is not a quiesce target.
    if (!s.runtime.turn.running) return false
    // Active mutation windows are not quiesced (mirror phaseOf's working maps).
    if (s.runtime.turn.clearing || s.runtime.compaction.handoffAbort) return false
    // Executing turn/tool work. turnActive is the CLI-side proof a turn started;
    // pendingTurns covers a dispatched turn awaiting its result (and the
    // moreQueued bridge between back-to-back turns).
    if (s.runtime.turn.pendingTurns > 0 || s.runtime.turn.turnActive === true) return false
    // Active/waiting background work — subagents AND shells AND workflows
    // (CLI-authoritative folded task map; see backgroundWorkCount).
    if (this.backgroundWorkCount(s) > 0) return false
    // Accepted plugin invocation — registered work that must complete first.
    if (this.pluginInvocationProbe?.(s.meta.id) === true) return false
    // In-flight send (the send lifecycle controller is set until dispatch settles).
    if (this.sendState(s).controller !== undefined) return false
    // In-flight `!`/`!!` exec (Task 5): a running shell command is executing work
    // that injects a transcript frame on completion — quiescing over it would
    // race its injection against teardown. Wait for it to settle (its completion
    // dispatches a turn whose terminal re-evaluates the scheduler).
    if (s.runtime.misc.execAbort !== undefined) return false
    // Broker-blocked (pending permission/elicitation/dialog) is ELIGIBLE — the
    // rebuild settles it first. Deliberately not checked here.
    return true
  }

  /** Project a persisted meta into the SessionInfo shape. Dormant sessions
   *  have running=false and no live subscribers; messageCount is the last
   *  known value from before the Query was unloaded. */
  private infoFromMeta(meta: SessionMeta): SessionInfo {
    return projectSessionInfo(meta, undefined, this.sessionInfoContext())
  }

  /** Build (or return cached) PumpDeps shared by pump() and autoResume().
   *  All fields reference stable `this` members, so the object is built
   *  once and reused for the lifetime of the SessionManager. */
  private buildPumpDeps(): PumpDeps {
    if (!this.cachedPumpDeps) {
      this.cachedPumpDeps = {
        historyCap: this.historyCap,
        subagentHistoryCap: this.subagentHistoryCap,
        pendingPermissionCount: (s) => this.permBroker.pendingCount(s),
        onTurnSettling: (s, settlesTurn) => {
          // Lead-initiated stop: consume the suppression token synchronously
          // with the result so neither the settle notice/flush nor the
          // non-settle idle flush runs for the aborted turn. A non-settle
          // result while a stop is pending (e.g. a background bookend before
          // the aborted result) is skipped without consuming the token.
          const stopSuppressed = settlesTurn
            ? this.consumeTeamStopSuppression(s.meta.id)
            : this.teamStopSuppressed.has(s.meta.id)
          this.drainAndRequeueSteered(s, settlesTurn)
          // T7b Task 2 (D3): materialize queued-not-published root prompts at a
          // REAL turn terminal. Each op gets seq + ring + broadcast
          // (appendDurable) then provider enqueue (dispatchUser), in
          // dispatchOrdinal order, chained on dispatchQueue. The dispatch runs
          // FIRE-AND-FORGET: the pump must not block its message processing on
          // the materialize fsync (a slow sidecar write would otherwise stall
          // the whole pump). The working-state guarantee is carried by the
          // synchronous queuedCount returned below — the pump's moreQueued
          // decision sees that next-turn work is coming even though the
          // enqueue (and queueDepth rise) lands a moment later. A background
          // bookend (settlesTurn=false) is not a turn end — leave the queue
          // intact. Failures are logged, never thrown (Task 6 re-materializes).
          const writer = this.writerFor(s.meta.id)
          const materialized = settlesTurn ? writer.queuedCount : 0
          const drain = materialized > 0 ? writer.materializeQueued() : undefined
          if (drain) {
            void drain.catch((err) => {
              log.warn(`[session ${s.meta.id}] queued materialization failed: ${(err as Error).message ?? err}`)
            })
          }
          // In-process cores hold an injection-only turn until this terminal's
          // queued-prompt drain settles, so a prompt queued mid-turn reaches the
          // input before a notification-only turn can take the idle window.
          s.services.handle.noteHostTurnSettled?.(drain)
          // Native in-place compact trigger. Deferred to the next macrotask
          // so the pump has finished clearing `turnActive` / `pendingTurns` /
          // `workingSince` — phaseOf must read 'idle'. A `/compact` control
          // turn's recorded request (manualCompactRequest, focus instructions
          // included) wins over the pressure-gated auto trigger. The consumer
          // clears the request only when compaction starts; a busy skip leaves
          // it pending for the next settle (defer-consume retry). Fire-and-
          // forget: a failed compact is logged and the session keeps running.
          setImmediate(() => {
            if (s.runtime.compaction.manualCompactRequest) {
              void this.runManualCompact(s).catch((err) => {
                log.warn(`[session ${s.meta.id}] manual compact failed:`, err)
              })
              return
            }
            void this.maybeAutoCompact(s).then((landed) => {
              if (!landed) this.maybePrecomputeCompact(s)
            }).catch((err) => {
              log.warn(`[session ${s.meta.id}] auto-compact failed:`, err)
            })
          })
          // Auto pending-rebuild (spec §8.1, Task 4): a REAL turn terminal is a
          // quiesce event. Deferred to the next macrotask for the same reason as
          // maybeAutoCompact — the pump clears turnActive/pendingTurns AFTER this
          // dep returns, so quiesceEligible must read the settled state. A
          // background bookend (settlesTurn=false) is not a turn end.
          if (settlesTurn) {
            // Capture the summary now: a queued next turn can overwrite the
            // session's lastTurnSummary before this macrotask runs.
            const settledSummary = s.runtime.turn.lastTurnSummary
            setImmediate(() => this.schedulePendingRebuilds(s.meta.id))
            // Teammate turn settled: TeamService injects a completion notice
            // into the lead (no-op for leads / non-team sessions). Deferred so
            // phaseOf sees the pump's post-result idle state (and a member
            // with more queued turns stays 'working' and reports later). The
            // idle boundary also flushes queued team deliveries as one batch.
            // A lead-initiated stop passes skipDelivery so the aborted turn
            // sends no notice and leaves queued deliveries pending.
            setImmediate(() => {
              void this.teamService.onTurnSettled(
                s.meta.id,
                { summary: settledSummary },
                stopSuppressed ? { skipDelivery: true } : undefined,
              ).catch((err) => {
                log.warn(`[session ${s.meta.id}] team turn-settled notice failed: ${(err as Error).message ?? err}`)
              })
            })
          } else {
            // A non-settle result (e.g. an empty background bookend) can
            // still leave the session idle with no settled turn; let
            // TeamService flush anything queued for it. A lead-initiated stop
            // never flushes here: keep the suppression token while a turn is
            // still in flight (the real settle must stay suppressed), and drop
            // it once the non-settle result leaves the member idle/terminated
            // so it cannot swallow a later genuine settle.
            setImmediate(() => {
              if (stopSuppressed) {
                const after = this.teamSessionState(s.meta.id)
                if (!after || after.terminated || after.turnInFlight !== true) {
                  this.teamStopSuppressed.delete(s.meta.id)
                }
                return
              }
              this.notifyTeamSessionIdle(s.meta.id)
            })
          }
          return materialized
        },
        persist: (s) => this.persist(s),
        // The pump's only lifecycle signal; every decision behind it lives
        // on this side of the seam (handlePumpExit), under the op lock.
        onPumpExit: (s, h) => this.handlePumpExit(s, h),
        // The pump's mutating-tool detector calls broadcaster.broadcastGitStatusChanged
        // through the debounce helper. `this` satisfies the SessionBroadcaster
        // interface (subscribeContextUsage, subscribeGitStatus, etc.).
        broadcaster: this,
        // Pump calls this when the SDK-reported fast_mode_state changes.
        // Broadcasts a session-update WITHOUT writing to disk — the runtime
        // fast-mode state is transient and re-reported after respawn, so it
        // doesn't belong in persisted meta.
        broadcastInfo: (s) => {
          if (!this.sessions.has(s.meta.id)) return
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        },
        broadcastCommandsChanged: (id, commands) => this.broadcastCommandsChanged(id, commands),
        recordHookRun: (id, event) => this.recordHookRun(id, event),
        onBackgroundSubagentLaunched: (sessionId, toolUseId, agentId) =>
          this.startBackgroundSubagentWatcher(sessionId, toolUseId, agentId),
        // Task* tool_result / genuine user echo → re-derive the tasklist
        // snapshot and push it to the session's tasklist channel.
        onTaskListChanged: (id) => this.broadcaster.broadcastTaskListChanged(id),
        // Whole-log session stats: recompute + push after a step, tool
        // result, or turn settles (the pump gates on the frame types).
        refreshSessionStats: (id) => this.refreshSessionStats(id),
        onTaskNotification: (sessionId, toolUseId) =>
          this.cancelBackgroundWatcher(sessionId, toolUseId),
        // Background-task terminal (spec §8.1, Task 4): a settled background task
        // can clear the last quiesce blocker — re-evaluate the pending rebuild.
        onBackgroundTaskSettled: (sessionId) => this.schedulePendingRebuilds(sessionId),
        // Mirror CLI notification frames onto the global WS channel so
        // App-level code can fire a browser/OS notification even when the
        // session's Chat panel isn't mounted (same rationale as the
        // permission_request mirror).
        onCliNotification: (sessionId, notification) => {
          if (!this.sessions.has(sessionId)) return
          this.broadcastGlobal({ kind: 'cli_notification', sessionId, notification })
        },
        onPromptEcho: (s, echoUuid) => {
          if (this.sessions.has(s.meta.id)) this.onPromptEcho(s, echoUuid)
        },
        recordTurnAnchor: (sessionId, assistantUuid, completedAt) => {
          // Fire-and-forget on the turn path; a missed anchor only means
          // that turn can't serve as a discard cut point (recoverable by
          // re-promoting on a later replay of the transcript).
          void this.turnAnchorStore.append(sessionId, { assistantUuid, completedAt })
        },
        recordResultFrame: (sessionId, resultUuid, assistantUuid, result) => {
          // Fire-and-forget; a missed frame only means that turn's result
          // summary (cost/duration) won't show on resume.
          void this.resultFrameStore.append(sessionId, { resultUuid, assistantUuid, result })
        },
        recordTasksSnapshot: (sessionId) => {
          const s = this.sessions.get(sessionId)
          if (s) this.persistTasks(s)
        },
        recordTurnSnapshot: (sessionId, resultUuid, assistantUuid) => {
          // Fire-and-forget on the turn path; a missed record only costs
          // this turn's changed-files card. The service's internal lock
          // serializes against any concurrent rewind for the same session.
          const session = this.sessions.get(sessionId)
          const cwd = session?.meta.cwd
          if (!session || !cwd) return
          // Capture the state object now: a queued next turn replaces
          // session.turnSnapshot before this async work finishes.
          const state = session.runtime.transcript.turnSnapshot
          void (async () => {
            try {
              const summary = await this.snapshots.recordTurn({
                sessionId,
                cwd,
                resultUuid,
                assistantUuid,
                startTree: state?.startTree ?? null,
                captures: state?.captures ?? new Map(),
              })
              if (session.runtime.transcript.turnSnapshot === state) session.runtime.transcript.turnSnapshot = undefined
              if (summary) {
                this.pushMessageStatus(sessionId, { kind: 'turn-changes', sessionId, summary })
              }
            } catch (err) {
              log.warn(`[session ${sessionId}] turn snapshot failed: ${(err as Error).message ?? err}`)
            }
          })()
        },
        // The pump asks for a context-usage reconciliation after every
        // non-empty result — the manager owns the getContextUsage control
        // call (see reconcileContextUsage for the aggregate-payload bug
        // this corrects).
        reconcileContextUsage: (s) => this.reconcileContextUsage(s),
        // Zero-turn Context bar seed — see seedContextUsage. Fired here on
        // the init handshake as a free retry when the spawn-time probe
        // timed out (the cache/in-flight guards make it a no-op otherwise).
        seedContextUsage: (s) => this.seedContextUsage(s),
        // Transcript seq assignment (Task 3) + live anomaly detection (auto-
        // rebuild Task 3): seq-assign every durable message at ingestion,
        // BEFORE the ring append + broadcast. A 'rebuild-required' verdict
        // suppresses both for the triggering result/completion frame.
        onDurableMessage: (s, msg) => this.ingestDurableMessage(s, msg),
        // Retraction eviction (Task 5): the CLI retracted already-streamed
        // messages (model_refusal_fallback). Tombstone them in the seq
        // store and broadcast messages-evicted. Fire-and-forget: the pump
        // loop must not block on the reconcile/append, and eviction is
        // durable via the sidecar even if no tab is attached to see the
        // frame.
        onTranscriptEvict: (id, uuids) => this.evictTranscriptAndBroadcast(id, uuids),
      }
    }
    return this.cachedPumpDeps
  }

  private async pump(session: Session): Promise<void> {
    return pumpSession(session, this.buildPumpDeps())
  }

  /** Max consecutive auto-resumes before giving up. Prevents infinite
   *  loops if the CLI subprocess keeps exiting immediately.
   *
   *  The counter resets to 0 on every user message (pushToSession), so
   *  this limit only caps *idle* exits between turns. A value of 3 was
   *  too aggressive — on slow conversations the CLI's idle timeout would
   *  fire 3+ times between messages, prematurely terminating the session.
   *  20 gives ~10 minutes of idle tolerance (assuming ~30s per exit+resume
   *  cycle) without sacrificing the infinite-loop guard. */
  private static MAX_AUTO_RESUME = 20
  /** Tracks consecutive auto-resume attempts per session. */
  private autoResumeCounts = new WeakMap<Session, number>()


  /** Active background-subagent transcript watchers, keyed by session id →
   *  tool_use_id → stop(). The watcher polls the subagent's own transcript
   *  for completion (the CLI doesn't reliably emit task_notification for
   *  Agent-launched background subagents) and synthesizes a
   *  system/task_notification frame when it settles. Stopped on unload so a
   *  watcher can't fire into a dead session. Initialized in the constructor
   *  (needs `this.sessions` to exist first for the isLive dep). */
  private backgroundWatchers!: BackgroundWatcherRegistry

  /** Per-session in-flight resume() promises. resume() awaits disk/transcript
   *  probes before spawning, so two racing /resume calls (parallel browser
   *  tabs, or the client's background resumer) can both pass the live-guard
   *  and both reach spawn() — the second sessions.set() orphans the first
   *  Query, leaving a duplicate claude.exe. Coalescing here makes the second
   *  caller await the SAME spawn. */
  private readonly resumeInFlight = new Map<string, { p: Promise<SessionInfo>; allowAdopt: boolean }>()

  /** Per-session operation lock (keyed by session id). Lifecycle operations
   *  and meta-persisting setters are serialized per session so they can't
   *  interleave across their awaits — e.g. a clear() and a fork() of the same
   *  session, a setProfile() racing a restart(), or a rename() landing inside
   *  resume()'s probe window (spawn's writeStore is a wholesale replace from a
   *  snapshot, so an interleaved field update would be reverted). Re-entrant
   *  per async context with released tokens — see session-op-lock.ts — so the
   *  nested public→public chains below just work.
   *
   *  Classification of every public method that reaches persist() /
   *  writeStore() / store.upsert() / store.patch():
   *
   *  LOCKED (body runs under opLock.run(id)):
   *    resume            — via resumeInFlight coalescing (concurrent calls get
   *                        the SAME promise; only the first takes the lock)
   *    fork              — key = SOURCE id. Takes the NEW id's lock briefly
   *                        (setFastMode re-apply); nothing holding a new id
   *                        ever waits on its source, so no ordering cycle.
   *    discard           — nests fork (re-entrant)
   *    clear             — a concurrent clear while one is in flight still
   *                        returns the current info at once (s.clearing fast
   *                        path, checked before queueing)
   *    restart, sleep, setCwd, rename, setPinned
   *    delete            — queueing bounded by deleteLockMaxWaitMs, then runs
   *                        anyway (escape hatch vs a setter wedged on an SDK
   *                        control request that never answers)
   *    setProfile        — nests restart (re-entrant)
   *    send, sendContent — attachment resolution + dispatch hold the same lock
   *                        from admission through the lifecycle recheck.
   *    setModel, setPermissionMode, setThinking, setPrefs,
   *    setCliDebug, setFirstPartyTool (setAppTools nests it), setMcpServers,
   *    attachGlobalMcpServer, detachGlobalMcpServer, setSkillOverride
   *    applyFlagSettingAndPersist — the sole persist path of setAgent,
   *                        applyHooks, setFastMode,
   *                        setMemorySettings, setEffortLevel,
   *                        togglePlugin; locked there.
   *
   *  NOT LOCKED:
   *    compact           — its summary is a long outbound model call; holding
   *                        the lock across it would stall Shift+Tab / rename
   *                        for seconds and serialize a mode change made during
   *                        compact BEHIND it (today it is carried to Y). Its
   *                        only mutation is the final clear(), which locks.
   *    autoGenerateTitle — same shape: outbound title call, then a synchronous
   *                        mutation of the live object.
   *    interrupt         — unlocked so Stop can abort the digest stream and
   *                        release a queued send instead of waiting for the lock.
   *    backgroundTasks, stopTask — turn traffic;
   *    decide, answerQuestion, clarifyQuestion, decideElicitation,
   *    decideDialog      — resolve SDK awaiters; must not queue. (decide's
   *                        plan-approval mode switch goes through the locked
   *                        setPermissionMode AFTER the permission resolved.)
   *    reads / queries / subscriptions (list, get, subscribe*, contextUsage, …)
   *    create, createSideChat — fresh random id, nothing to contend with.
   *                        (createSideChat's transcript-missing mark on the
   *                        PARENT is a field-scoped store.patch.)
   *    unload            — internal primitive used under locks (clear, discard,
   *                        sleep, delete, resume) and by the health monitor /
   *                        shutdown; delete is its locked public entry.
   *    pump-driven       — handlePumpExit takes the lock for its DECISION half
   *                        (auto-resume vs terminate); autoResume and
   *                        respawnInPlace then run inside that locked context.
   *                        Its lock-free fast paths (unloaded / superseded
   *                        handle / pre-stamped terminated) never queue.
   *                        reconcileTasksFromStopHook stays event-driven and
   *                        unlocked, guarded by `clearing` / `terminated` /
   *                        identity checks.
   *
   *  DEADLOCK RULE: a locked op must never await work that runs in a
   *  DIFFERENT async context and itself takes the same session's lock (the
   *  token is per context, so that work would queue behind its own waiter).
   *  The one cross-context await is unload({ terminated: true }) awaiting the
   *  pump (delete, discard with deleteOriginal); unload stamps `terminated`
   *  BEFORE destroying the handle, and handlePumpExit closes a pre-stamped
   *  session lock-free, so the pump's lock acquisition never queues behind a
   *  context that is awaiting that very pump. The await is additionally
   *  capped at 1 s by raceWithFallback. */
  private readonly opLock = new SessionOpLock()

  /** Re-spawn a session's Query after a clean exit (idle timeout).
   *  Returns true if the session was successfully re-spawned. */
  private async autoResume(session: Session): Promise<boolean> {
    // Guard: session must still be live and not explicitly stopped
    if (!this.sessions.has(session.meta.id)) return false
    if (session.meta.terminated) return false
    // Degraded fence (spec §10): never auto-resume a degraded holder into a
    // live pump; recovery is an explicit Retry, not an idle ladder step.
    if (this.transcriptStores.get(session.meta.id)?.degraded === true) return false
    // Guard: SessionManager.clear() is mid-flight and drives its own
    // respawn path. Returning false here lets handlePumpExit skip its
    // terminate tail (the `clearing` branch above) and clear() do the
    // fresh spawn without racing against an idle resume.
    if (session.runtime.turn.clearing) return false

    // Guard: the SDK only writes session data to disk after the first
    // `result` message. If no turn was completed, resume would fail
    // with "No conversation found with session ID: <uuid>".
    if (!session.meta.lastTurnAt) {
      log.warn(`[session ${session.meta.id}] auto-resume skipped — no completed turns (no disk data)`)
      return false
    }

    // Track consecutive resumes to avoid infinite loops
    const resumeCount = this.autoResumeCounts.get(session) ?? 0
    if (resumeCount >= SessionManager.MAX_AUTO_RESUME) {
      log.warn(`[session ${session.meta.id}] auto-resume limit reached (${resumeCount}/${SessionManager.MAX_AUTO_RESUME}), giving up`)
      return false
    }
    if (resumeCount >= SessionManager.MAX_AUTO_RESUME * 0.75) {
      log.warn(`[session ${session.meta.id}] auto-resume count approaching limit (${resumeCount}/${SessionManager.MAX_AUTO_RESUME})`)
    }

    log.info(`[session ${session.meta.id}] auto-resuming (attempt ${resumeCount + 1}/${SessionManager.MAX_AUTO_RESUME})`)

    // Keep the old handle (and its input queue) OPEN while buildResumeOpts
    // runs async (e.g. MCP OAuth refresh). A user turn sent during this
    // resume window lands in the still-open queue; respawnInPlace then
    // drains it (drainQueuedInput) and re-enqueues onto the fresh handle, so
    // the turn survives as the new Query's next input instead of being
    // dropped against an ended Pushable. Sends are rejected only once the
    // handle is actually closed.
    let resumeOpts: Options
    try {
      resumeOpts = await this.buildResumeOpts(session)
    } catch (err) {
      // No re-spawn will happen (the throw propagates to handlePumpExit,
      // which terminates the session). Surface any user turns that arrived during
      // the resume window but can't be carried over: we kept the old handle's
      // queue open precisely so a window send would queue, and a plain
      // destroy() would abandon them silently. Drain and report each as an
      // ephemeral notice (NOT history — the session is terminating anyway),
      // then destroy the old handle so its Pushable and lifecycle callbacks
      // are cleaned up exactly as the pre-window destroy used to, instead of
      // lingering on a terminated session.
      const stranded = session.services.handle.drainQueuedInput?.() ?? []
      this.releaseAttachmentLeasesForMessages(session.meta.id, stranded)
      for (const msg of stranded) {
        this.broadcastSystemNotice(session, `自动恢复失败，消息未送达：${describeUserMessage(msg)}`)
      }
      await this.destroyProviderHandle(session.services.handle, 'auto-resume-failed')
      throw err
    }
    // Re-check liveness after the async buildResumeOpts — a concurrent
    // unload() (Delete / shutdown) may have removed the session, and clear()
    // may have set `clearing` to drive its own respawn. Returning true makes
    // cleanupPump skip its termination tail in both cases (the session is
    // either gone or being taken over by clear()).
    if (!this.sessions.has(session.meta.id) || session.meta.terminated || session.runtime.turn.clearing) return true
    await this.respawnInPlace(session, resumeOpts, 'auto-resume')
    this.autoResumeCounts.set(session, resumeCount + 1)
    return true
  }

  /** Sole owner of the pump-exit decision. The pump reports "my stream
   *  ended" (PumpDeps.onPumpExit) and nothing else: supersession detection,
   *  auto-resume and the terminate tail all run here, and the decision half
   *  runs under the session's op lock so restart() / clear() / setProfile() /
   *  delete() serialize against it instead of racing it from another async
   *  context.
   *
   *  The races this closes (field-observed; previously guarded only by handle
   *  identity inside the pump's cleanup):
   *  - restart() destroys the old handle but stamps the replacement only
   *    after createSession returns. A teardown running in that window used to
   *    see its own handle as current, re-enter respawnInPlace through
   *    autoResume, destroy the handle the restart had just created, and
   *    cascade until the resume budget burned out — terminating a healthy
   *    session with 'query_ended' (the client's "session ended" dead end,
   *    observed on a profile-switch restart). Here the teardown queues on the
   *    lock and re-checks handle identity under it, after the restart stamped
   *    the replacement.
   *  - unload() stamps `terminated` BEFORE destroying the handle and (when
   *    terminated) awaits this very pumpTask. Taking the lock on that path
   *    would queue the pump exit behind a lock its own caller (delete /
   *    discard / shutdown) holds until the capped pump await lapses, so a
   *    pre-stamped session closes lock-free.
   *
   *  DEADLOCK RULE interaction: the only lock holders that await a pumpTask
   *  are unload({terminated:true}) paths, and those always stamp `terminated`
   *  first — the lock-free branch below — so a pump exit that needs the lock
   *  never waits on a context that is itself waiting on that pump. */
  private async handlePumpExit(session: Session, pumpHandle: ProviderSessionHandle): Promise<void> {
    // Unloaded or same-id superseded: teardown already persisted the correct
    // state. Still release parked permits and end subscriber queues so an
    // attached client doesn't hang on a dead channel (idempotent when unload
    // already did both).
    if (this.sessions.get(session.meta.id) !== session) {
      this.abandonPumpExit(session)
      return
    }
    // A replacement handle owns the lifecycle (restart / clear stamped it, or
    // clear is mid-flight with the handle untouched): neither terminate nor
    // auto-resume may run against the superseded pump, and subscribers stay
    // attached for the replacement.
    if (session.services.handle !== pumpHandle || session.runtime.turn.clearing) return
    // unload() stamped terminated before destroying the handle: it owns the
    // teardown and may be awaiting this pumpTask — close lock-free.
    if (session.meta.terminated) {
      this.closePumpExit(session)
      return
    }
    await this.opLock.run(session.meta.id, async () => {
      // Re-check under the lock: a restart / clear / unload that landed after
      // the fast path shows up here before any decision runs.
      if (this.sessions.get(session.meta.id) !== session) {
        this.abandonPumpExit(session)
        return
      }
      if (session.services.handle !== pumpHandle || session.runtime.turn.clearing) return
      if (session.meta.terminated) {
        this.closePumpExit(session)
        return
      }
      // Clean exit: try auto-resume first — an idle-timeout exit is not user
      // intent, and the respawn keeps the session alive transparently. A
      // throw (resume-opts build or respawn failure) falls through to the
      // terminate tail, same as a declined resume.
      if (!session.meta.error && this.autoResumeEnabled) {
        try {
          const resumed = await this.autoResume(session)
          if (resumed) return
        } catch (resumeErr) {
          log.error(`[session ${session.meta.id}] auto-resume failed, falling back to termination:`, resumeErr)
        }
        // The resume attempt awaits (buildResumeOpts, respawn): re-check
        // before terminating so a concurrent unload / restart / clear that
        // landed inside it owns the outcome.
        if (this.sessions.get(session.meta.id) !== session) return
        if (session.services.handle !== pumpHandle || session.runtime.turn.clearing || session.meta.terminated) return
      }
      this.closePumpExit(session)
    })
  }

  /** Terminal bookkeeping for a pump exit nobody superseded: settle stranded
   *  task records, stamp the terminal state, release parked brokers, end
   *  subscribers, persist + broadcast. Shared by the unload-owned lock-free
   *  path and the locked terminate decision. */
  private closePumpExit(session: Session): void {
    session.runtime.turn.running = false
    this.patchMeta(session, { terminated: true })
    // Dead end for task records: the provider is gone, so no Stop hook and no
    // completion frame will ever settle what is left in the map, and a
    // `running` record would spin in the TasksPanel for the rest of the
    // session's life. Runs before endAllSubscribers so the snapshot reaches
    // live panels, and before persist so the terminating broadcast reads the
    // settled counts.
    if (settleTasksOnProcessExit(session)) {
      try { this.persistTasks(session) }
      catch (err) { log.warn(`[session ${session.meta.id}] recordTasksSnapshot threw: ${err}`) }
    }
    // Only stamp a reason when none was set upstream (e.g. 'stuck' by the
    // health monitor's force-unload, or unload's own reason).
    if (!session.meta.terminatedReason) {
      this.patchMeta(session, { terminatedReason: session.meta.error ? 'query_error' : 'query_ended' })
    }
    // Reset pending turns so the UI doesn't stay stuck in "working" when the
    // SDK merged queued messages into fewer turns than were sent, or the
    // session ended before emitting a result for every queued turn.
    session.runtime.turn.pendingTurns = 0
    session.runtime.turn.workingSince = undefined
    session.runtime.turn.turnActive = false
    // The provider is gone; queued team deliveries for this session can no
    // longer be flushed on an idle boundary.
    void this.teamService.discardPendingForSession(session.meta.id, 'target session is terminated').catch((err) => {
      log.warn(`[session ${session.meta.id}] discarding queued team deliveries failed: ${(err as Error).message ?? err}`)
    })
    this.abandonPumpExit(session, true)
  }

  /** Release everything parked on a dying session's channels — parked
   *  permission / elicitation / dialog awaits and live subscriber queues —
   *  and optionally persist + broadcast its state. Idempotent; safe on
   *  sessions unload() already tore down. */
  private abandonPumpExit(session: Session, persist = false): void {
    this.permBroker.denyAll(session)
    this.elicitBroker.cancelAll(session)
    this.dialogBroker.cancelAll(session)
    endAllSubscribers(session)
    if (persist) this.persist(session)
  }

  /** Re-apply the session's OWN MCP selection onto a re-spawn Options object.
   *  `names` is the session's persisted `mcpServerNames` (the user's
   *  create-time selection). Each name is resolved against the CURRENT global
   *  config (create-time semantics: an explicit name overrides the global
   *  `enabled` flag; names that no longer resolve are dropped + logged, not
   *  fatal). The RESOLVED keys are re-stamped onto the options so snapshotMeta
   *  persists the self-healed set — unresolvable names leave the recorded
   *  selection after the respawn that dropped them. (spawn()-based paths
   *  only: the respawnInPlace paths — autoResume / restart —
   *  never call snapshotMeta, so there the recorded set keeps a dead name
   *  until the next spawn()-based re-spawn.)
   *
   *  `names === undefined` (CLI-created sessions adopted from disk, or
   *  pre-field legacy sessions) falls back to the historical behavior:
   *  inject the current global enabled set. That fallback resolves once and
   *  is then recorded as the session's own list — so it also stabilizes
   *  (when the global store has servers; an empty store records nothing and
   *  the session keeps tracking global changes until it has some).
   *
   *  This replaces the previous unconditional `applyGlobalMcpServers` call on
   *  every re-spawn path, which silently WIDENED a session to the current
   *  global set — activating servers the user never selected for it
   *  (observed: chrome-devtools appearing on every session after a resume).
   *  Centralized here so none of the re-spawn paths can drift on semantics. */
  private async applySessionMcpServers<T extends { mcpServers?: Options['mcpServers'] }>(
    opts: T,
    names: string[] | undefined,
    id: string,
  ): Promise<T> {
    if (names === undefined) return this.applyGlobalMcpServers(opts)
    const resolved = await this.mcp.mergeMcpServersAsync(names, undefined)
    const resolvedKeys = new Set(Object.keys(resolved ?? {}))
    const dropped = names.filter((n) => !resolvedKeys.has(n))
    if (dropped.length > 0) {
      log.warn(
        `[session ${id}] dropped MCP servers no longer resolvable from the global config: ${dropped.join(', ')}`,
      )
    }
    opts.mcpServers = resolved as Options['mcpServers']
    // Re-stamp the RESOLVED keys (not the raw list) so snapshotMeta persists
    // the self-healed set: names that no longer resolve leave the recorded
    // selection after this respawn instead of haunting it forever.
    ;(opts as { enabledMcpServers?: string[] }).enabledMcpServers = resolved ? Object.keys(resolved) : []
    return opts
  }

  /** Legacy fallback for re-spawns of sessions with no recorded selection:
   *  re-apply the globally configured MCP servers. Refreshes OAuth tokens for
   *  any configured remote servers BEFORE snapshotting the config so the SDK
   *  receives fresh access tokens. No-op when no global servers are
   *  configured. This exact block was previously duplicated verbatim across
   *  doResume/respawnFresh/fork/clear/buildResumeOpts — centralized here. */
  private async applyGlobalMcpServers<T extends { mcpServers?: Options['mcpServers'] }>(opts: T): Promise<T> {
    const allGlobalMcpNames = Object.keys(this.mcpStore?.toSdkConfig() ?? {})
    if (allGlobalMcpNames.length > 0) {
      await this.mcpStore?.refreshOAuthTokens(allGlobalMcpNames)
      opts.mcpServers = this.mcpStore?.toSdkConfig()
    }
    return opts
  }

  /** Base Options fields shared by every "spawn a Query carrying forward
   *  this session's settings" builder: doResume, respawnFresh, fork, clear.
   *  Each call site still explicitly sets its own purpose-specific extras on
   *  top of this (agent, `resume`/`forkSession`/`resumeSessionAt`, `memory`/
   *  the Side Chat systemPrompt) — which of those apply genuinely
   *  differs per path (e.g. only fork/clear carry `memory`), so
   *  folding them in here would hide at each call site which fields it
   *  actually carries forward. `agent` is deliberately NOT folded in either:
   *  all four builders carry it, but each must run it through
   *  `effectiveStartAsAgent` (the deleted/disabled drop-guard) rather than
   *  copying the raw value.
   *  Centralizing just the truly-identical base fields removes the ~10-line
   *  duplicate block from each of the four builders without obscuring the
   *  real per-path differences. NOT used by buildResumeOpts below, which
   *  builds a narrower `providerExtras.sdkOptions` payload for a different
   *  sub-system (respawnInPlace calls provider.createSession() directly,
   *  bypassing spawn() and reading model/enabledPlugins/etc.
   *  straight off the live Session instead of through this Options object). */
  private baseSpawnOptions(source: {
    provider?: string
    cwd?: string
    worktree?: WorktreeInfo
    model?: string
    permissionMode?: SdkAgentPermissionMode
    title?: string
    effortLevel?: ReasoningEffortId
    thinking?: ThinkingSetting
    taskBudget?: { total: number }
    autoCompactWindow?: number
    betas?: string[]
    hooks?: SessionHooksConfig
    additionalDirectories?: string[]
    enabledPlugins?: string[]
    /** App-level preset provenance, copied from the stored meta on re-spawn
     *  paths. snapshotMeta captures it for the next persist; it never reaches
     *  the provider payload (spawn() strips it). */
    preset?: string
    presetRevision?: string
    cliDebug?: boolean
  }): Options & { provider?: string; enabledPlugins?: string[]; cliDebug?: boolean; worktree?: WorktreeInfo; preset?: string; presetRevision?: string } {
    return {
      provider: source.provider,
      cwd: source.cwd,
      // Worktree isolation metadata — snapshotMeta reads it off the Options
      // object handed to spawn(). Call sites that don't pass it (respawnFresh/
      // fork) leave undefined; spawn's existingMeta?.worktree ?? snapshot
      // merge keeps the persisted value alive there.
      worktree: source.worktree,
      model: source.model,
      permissionMode: source.permissionMode,
      title: source.title,
      effort: source.effortLevel,
      thinking: thinkingForSpawn(source.thinking),
      taskBudget: source.taskBudget,
      betas: source.betas as Options['betas'],
      // Pure spawn-time SDK key: the CLI gets `--add-dir`, the native provider
      // widens its containment roots. Carried on every re-spawn builder so a
      // refreshed session keeps the same reach.
      additionalDirectories: source.additionalDirectories,
      // The ONLY channel the CLI honors for the auto-compact window (the
      // applyFlagSettings route is inert for the key) — fold the spawn intent
      // into `settings.autoCompactWindow` alongside the hooks settings.
      settings: source.hooks || source.autoCompactWindow !== undefined
        ? ({
            ...(source.hooks ? { hooks: toSdkHooksSettings(source.hooks) } : {}),
            ...(source.autoCompactWindow !== undefined ? { autoCompactWindow: source.autoCompactWindow } : {}),
          } as Settings)
        : undefined,
      enabledPlugins: source.enabledPlugins,
      preset: source.preset,
      presetRevision: source.presetRevision,
      cliDebug: source.cliDebug,
    }
  }

  /** Build the SDK resume Options for autoResume (clean idle-exit) and the
   *  other re-spawn paths. Centralized so they can't drift on resume
   *  semantics — MCP re-apply, Side Chat systemPrompt re-injection, skill
   *  policy, beta flags, canUseTool. Async because MCP OAuth tokens may need
   *  refreshing. */
  private async buildResumeOpts(session: Session): Promise<Options> {
    const resumeOpts: Options = {
      resume: session.meta.id,
      cwd: session.meta.cwd,
      model: session.meta.model,
      permissionMode: session.meta.permissionMode,
      title: session.meta.title,
      effort: session.meta.effortLevel,
      thinking: thinkingForSpawn(session.meta.thinking),
      taskBudget: session.meta.taskBudget,
      betas: session.meta.betas as Options['betas'],
      // Spawn-time-only reach: an in-place respawn must re-pass it or the
      // recovered session silently loses access to the user's extra
      // working directories.
      additionalDirectories: session.meta.additionalDirectories,
      settings: session.meta.hooks || session.meta.autoCompactWindow !== undefined
        ? ({
            ...(session.meta.hooks ? { hooks: toSdkHooksSettings(session.meta.hooks) } : {}),
            ...(session.meta.autoCompactWindow !== undefined ? { autoCompactWindow: session.meta.autoCompactWindow } : {}),
          } as Settings)
        : undefined,
    }
    // Side Chat sessions carry a systemPrompt boundary (SIDE_DEVELOPER_INSTRUCTIONS)
    // that establishes the "non-mutating inspection" contract at turn-zero. The
    // SDK does not persist systemPrompt across resume, so a Side Chat that
    // idle-exits and is auto-resumed would silently drop the boundary and the
    // model would behave like a normal workspace-mutating session. Re-inject
    // the same systemPrompt on resume so the boundary survives.
    if (session.meta.parentId) {
      resumeOpts.systemPrompt = {
        type: 'preset',
        preset: 'claude_code',
        append: SIDE_DEVELOPER_INSTRUCTIONS,
        snapshot: false,
      }
    }
    // The @-reference guidance rides every respawn too (the SDK does not
    // persist systemPrompt across resume) — composed after the Side Chat
    // boundary above when present, same as the spawn() funnel.
    resumeOpts.systemPrompt = withFileReferenceGuidance(resumeOpts.systemPrompt)
    // Re-apply the session's OWN MCP selection (same as resume/fork).
    await this.applySessionMcpServers(resumeOpts, session.meta.mcpServerNames, session.meta.id)
    if (session.services.canUseTool) resumeOpts.canUseTool = session.services.canUseTool
    // Re-apply the elicitation callback too — without it the resumed Query
    // auto-declines every MCP elicitation (OAuth auth prompts included).
    if (session.services.onElicitation) resumeOpts.onElicitation = session.services.onElicitation
    // Same for the user-dialog callback + kinds: both keys travel together,
    // otherwise the resumed Query loses the refusal-fallback dialog.
    if (session.services.onUserDialog) {
      resumeOpts.onUserDialog = session.services.onUserDialog
      resumeOpts.supportedDialogKinds = [...SUPPORTED_DIALOG_KINDS]
    }
    return resumeOpts
  }

  /** Re-spawn a session's Query in-place on the SAME id (resume). Used by
   *  autoResume. Destroys the old handle, creates a fresh one, resets the
   *  runtime state, and starts a new pump.
   *
   *  Clears `error` / `terminatedReason` so the resumed session is
   *  indistinguishable from a healthy one: a stale error would otherwise make
   *  the NEXT clean idle-exit trip `!session.error && autoResume` = false and
   *  terminate the resumed session, and info() would show a stale error badge.
   *
   *  Throws if createSession fails — callers wrap per their semantics
   *  (autoResume lets it propagate to handlePumpExit). */
  private async respawnInPlace(session: Session, resumeOpts: Options, destroyReason: string): Promise<void> {
    if (this.isSessionDeleteTombstoned(session.meta.id)) {
      throw new HttpError(410, `session ${session.meta.id} was deleted and cannot be restarted`)
    }
    this.cancelPrecomputed(session)
    // Recover any user turns queued but NOT yet consumed by the crashed CLI.
    // Without this, a message sent mid-turn that the SDK hadn't read yet is
    // silently lost on re-resume: the UI already painted the bubble (pushToSession
    // broadcast it), but the SDK never wrote it to disk, so --resume loads a
    // transcript without it and the model never sees it. Drain the old queue
    // before destroying the handle, then re-enqueue to the fresh handle so the
    // SDK processes it as the next turn. (The SDK's echo of the re-enqueued
    // turn is dropped by the pump's echo filter — no duplicate bubble.)
    const pendingInput = session.services.handle.drainQueuedInput?.() ?? []
    await this.destroyProviderHandle(session.services.handle, destroyReason)
    if (this.isSessionDeleteTombstoned(session.meta.id) || this.sessions.get(session.meta.id) !== session) {
      throw new HttpError(410, `session ${session.meta.id} was deleted and cannot be restarted`)
    }
    const provider = this.providers.get(session.meta.provider)
    // Inject the first-party in-process MCP servers (same as spawn()): they
    // exist only when passed per-spawn, so an in-place respawn must re-inject
    // or they silently vanish from the recovered session. Record the
    // pre-injection user map so a first-party toggle can re-run injection.
    session.runtime.misc.dynamicMcpServers = resumeOpts.mcpServers as Record<string, unknown> | undefined
    session.runtime.capabilities.firstPartyErrors = undefined
    resumeOpts.mcpServers = this.mcp.injectAll(resumeOpts.mcpServers as Record<string, unknown> | undefined, session) as Options['mcpServers'] | undefined
    // respawnInPlace bypasses spawn()'s tool-profile projection and
    // app-level-key strip, and feeds providerExtras.sdkOptions straight into
    // the SDK. Mirror both here: the RAM-only tool profile must re-apply
    // (spawn-time-only Options — nothing can re-apply them post-spawn), and
    // the app-level MCP selection stamp (set by applySessionMcpServers for
    // snapshotMeta on the spawn() paths) must be removed — the SDK has no
    // Options.enabledMcpServers key, and the injected map already rides as
    // Options.mcpServers.
    const sdkOptions = applyToolProfile(
      applySkillPolicyToOptions(resumeOpts, session.runtime.ramOverrides.skillOverride),
      session.runtime.ramOverrides.toolProfile,
    ) as Options & { enabledMcpServers?: unknown }
    delete sdkOptions.enabledMcpServers
    // The profile this respawn actually spawns under — stamped onto
    // spawnProfile below so auxTargetFor mirrors the NEW subprocess.
    const spawnProfile = effectiveProfileFor(session.meta.profileId)
    try { session.services.handle = provider.createSession({
      id: session.meta.id,
      provider: session.meta.provider,
      profile: spawnProfile,
      cwd: session.meta.cwd,
      model: session.meta.model,
      // Carry the start-as agent forward only while its def still exists and
      // is enabled (same drop-guard as create/resume/fork); otherwise the
      // respawn drops it (logged) to a normal session. Options.agents is
      // freshly re-injected at each respawn, so passing a stale/deleted name
      // would otherwise set Options.agent to an absent entry.
      agent: this.effectiveStartAsAgent({ agent: session.meta.agent }, 'respawn', session.meta.id),
      permissionMode: session.meta.permissionMode,
      title: session.meta.title,
      betas: session.meta.betas,
      effortLevel: session.meta.effortLevel,
      thinking: session.meta.thinking,
      taskBudget: session.meta.taskBudget,
      fastMode: session.meta.fastMode,
      memory: session.meta.memory,
      cliDebug: this.resolveCliDebug(session),
      enabledPlugins: session.meta.enabledPlugins,
      includeHookEvents: true,
      inProcessHookForward: (_sid, event) => this.recordHookRun(session.meta.id, event),
      inProcessTaskSnapshot: (_sid, tasks) => {
        void this.reconcileTasksFromStopHook(session.meta.id, tasks).catch((err) => {
          log.warn(`[session ${session.meta.id}] Stop-hook task reconcile failed:`, err)
        })
      },
      inProcessSubagentStop: (_sid, info) => this.settleBackgroundSubagentFromHook(session.meta.id, info),
      forwardSubagentText: this.forwardSubagentText,
      resume: session.meta.id,
      onUserMessageConsumed: (msg) => this.onInputConsumed(session.meta.id, msg),
      onUserMessagePersistence: (msg) => {
        if (typeof msg.uuid === 'string') this.releaseAttachmentLeasesForUuid(session.meta.id, msg.uuid)
      },
      onSupplementDelivered: (uuid, outcome) => this.onSupplementDelivered(session.meta.id, uuid, outcome),
      canUseTool: session.services.canUseTool as ((...args: unknown[]) => Promise<unknown>) | undefined,
      // Same /compact request binding as the spawn funnel: an in-place respawn
      // must re-bind it or a recovered native session loses the control action.
      requestCompact: async (instructions) => {
        const s = this.sessions.get(session.meta.id)
        if (s) s.runtime.compaction.manualCompactRequest = { instructions }
      },
      // Same mid-turn compaction binding as the spawn funnel: an in-place
      // respawn must re-bind it or a recovered native session loses in-turn
      // pressure compaction and overflow recovery.
      compactDuringTurn: (req) => this.compactDuringTurn(session.meta.id, req),
      onPluginErrors: (errors) => {
        const s = this.sessions.get(session.meta.id)
        if (s && !pluginErrorsEqual(s.runtime.capabilities.pluginErrors, errors)) {
          s.runtime.capabilities.pluginErrors = errors.length > 0 ? errors : undefined
          this.broadcastGlobal({ kind: 'update', session: this.info(s) })
        }
      },
      onActiveWorktree: (worktree) => this.applyActiveWorktree(session.meta.id, worktree),
      onElicitation: session.services.onElicitation as ((...args: unknown[]) => Promise<unknown>) | undefined,
      onUserDialog: session.services.onUserDialog as ((...args: unknown[]) => Promise<unknown>) | undefined,
      supportedDialogKinds: session.services.onUserDialog ? [...SUPPORTED_DIALOG_KINDS] : undefined,
      systemPromptAppend: nativeSystemPromptAppend(session.meta.parentId),
      teamPort: this.teamToolPort,
      providerExtras: { sdkOptions },
    })
    } catch (err) {
      // The old queue is already drained. If no replacement can accept it,
      // terminate its lease ownership instead of stranding it in this local.
      this.releaseAttachmentLeasesForMessages(session.meta.id, pendingInput)
      throw err
    }
    // Re-enqueue recovered turns onto the fresh handle, oldest first.
    for (const msg of pendingInput) session.services.handle.enqueueUserMessage(msg)
    // The respawn IS a spawn: re-stamp the profile the subprocess actually
    // runs with (the createSession `profile` argument above). auxTargetFor
    // mirrors THIS field, so without the re-stamp a setProfile('now') restart
    // would keep routing recap / commit-message to the OLD profile's endpoint.
    session.runtime.capabilities.spawnProfile = spawnProfile
    // The spawn profile changed, so the capability chips must be re-resolved
    // against it: the wire gate now reads the NEW profile's declarations, and
    // leaving the old projection would be the same chip/wire split in reverse.
    this.applyCapabilityProjection(session)
    session.runtime.turn.running = true
    this.patchMeta(session, { error: undefined, terminatedReason: undefined })
    session.runtime.turn.autoInterruptedAt = undefined
    // The respawn re-resolves the profile/backend, so the usage-wire shape may
    // differ from the crashed handle's. Drop the latch so the first real result
    // on the new handle re-classifies it (the field doc's "re-detected after
    // resume" holds for this in-place path too, not just fresh spawn()).
    session.runtime.usage.aggregateUsageWire = undefined
    // Mirror spawn()'s revive: a relocation during the recovery window
    // tombstoned the snapshot sidecar (snapshotStore.remove), and an
    // in-place respawn is this session's "next spawn" — un-tombstone so the
    // next turn's capture can re-establish snapshots against the new tree.
    this.snapshotStore.revive(session.meta.id)
    this.snapshots.revive(session.meta.id)
    this.broadcastGlobal({ kind: 'update', session: this.info(session) })
    session.runtime.turn.pumpTask = this.pump(session)
  }

}

/** Narrow a SnapshotService `RewindPreview` (the in-house shadow-repo
 *  rewind result, which carries a structured `diffs` array) into the
 *  wire `RewindFilesResult` shape the client already consumes. We drop
 *  `diffs` — diffs are reserved for a future Review UI; not sent on
 *  this wire type. `skippedLinks` is always absent (the shadow-repo
 *  path has no symlink/hard-link safety refusal), and the rest passes
 *  through verbatim. */
function narrowRewindPreview(p: RewindPreview): RewindFilesResult {
  const out: RewindFilesResult = { canRewind: p.canRewind === true }
  if (typeof p.error === 'string' && p.error) out.error = p.error
  if (Array.isArray(p.filesChanged) && p.filesChanged.length > 0) {
    out.filesChanged = p.filesChanged.filter((f): f is string => typeof f === 'string' && !!f)
    if (out.filesChanged.length === 0) delete out.filesChanged
  }
  if (typeof p.insertions === 'number' && Number.isFinite(p.insertions)) out.insertions = p.insertions
  if (typeof p.deletions === 'number' && Number.isFinite(p.deletions)) out.deletions = p.deletions
  return out
}
