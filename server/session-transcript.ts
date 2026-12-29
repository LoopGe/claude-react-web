// SessionTranscriptCoordinator: per-session durable transcript state,
// seq-store reconciliation, reset-journal recovery, eviction and rebuild
// admission/scheduling extracted from SessionManager.
//
// The coordinator owns the transcript Maps/Sets and pure store mechanics;
// SessionRecoveryCoordinator owns lifecycle orchestration (quiesceAndRebuild,
// input drain/replay) and SessionManager injects their host callbacks through
// SessionTranscriptHost.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { SDKMessage, SDKUserMessage } from '../shared/sdk-shapes/index.js'
import { isEmptyResultFrame } from '../shared/results.js'
import { isHumanUserMessage, taskNotificationToolUseId } from '../shared/user-frames.js'
import { isRenderableSdkMessage } from '../shared/transcript-format.js'
import { applyOutlineRow, type SessionOutlineSnapshot, type SessionOutlineState } from '../shared/session-outline.js'
import { isImageRefBlock } from '../shared/image-attachment.js'
import type {
  RebuildBlocker,
  WsMessageConsumed,
  WsMessageQueued,
  WsMessagesEvicted,
  WsMessageSteered,
  WsMessagesWithdrawn,
  WsRebuildWaiting,
  WsTranscriptRebased,
  WsTurnChanges,
} from './ws-protocol.js'
import { REBUILD_REQUIRED } from './ws-protocol.js'
import { HttpError } from './errors.js'
import { metrics } from './metrics.js'
import { createLogger } from './log.js'
import { TranscriptStore, type HydrateRow, type SeqMessage, type TranscriptWindow } from './transcript-store.js'
import {
  DuplicateSeqError,
  TranscriptSidecar,
  backfillFromEntries,
  classifyPendingInputs,
  foldSidecarRows,
  foldSidecarRowsV2,
  makeCommitV2,
  readPendingRebuilds,
  recordTranscriptMessage,
  unsupersededCorrupt,
  type PendingInputView,
  type SidecarRow,
  type TranscriptHolder,
} from './transcript-sidecar.js'
import { occurrenceIdOf, semanticMessageProjection, type ProjectionEntry } from './transcript-projection.js'
import {
  alignOldByUuid,
  buildOrderedProjection,
  detectRebuildTrigger,
  TranscriptRebuildBlockedError,
  type PendingOperation,
} from './transcript-reconcile.js'
import { ResetJournal, type ResetJournalEntry } from './reset-journal.js'
import { TranscriptWriter, type DispatchOp } from './transcript-writer.js'
import { rewriteSeedPromptUuids, retainPromptUuidEntries, type PromptUuidEntry } from './prompt-uuid-store.js'
import type { PromptUuidStore } from './prompt-uuid-store.js'
import type { ResultFrameStore, ResultFrameEntry } from './result-frame-store.js'
import type { ForkSeedStore } from './fork-seed-store.js'
import type { ProviderRegistry } from './providers/registry.js'
import type { Session, SessionLiveFrame } from './session-types.js'
import type { AgentUserMessage, AnyAgentUserMessage } from './agent-message.js'
import { pushBounded, stampConsumedAt, trimLargeToolResults } from './history-utils.js'
import type { HistoryEntry } from './history-reader.js'
import { backgroundSubagentLaunches } from './session-pump.js'
import type { SessionMeta } from './session-meta.js'
import { recoverImageRefBlocks } from './history-reader.js'
import {
  buildTaskNotificationFrame,
  parseSubagentCompletion,
  STOPPED_SUBAGENT_COMPLETION,
  subagentTranscriptPath,
} from './subagent-watcher.js'

const log = createLogger('session-transcript')

/** The sidecar fold's duplicate-seq corruption signal (two v1 base rows share
 *  one seq). Treated as a corrupt projection to rebuild, never a fatal state. */
function isDuplicateSeqError(err: unknown): err is DuplicateSeqError {
  return err instanceof DuplicateSeqError
}

type StatusFrame = WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges

export interface SessionTranscriptHost {
  getSession(id: string): Session | undefined
  getMeta(id: string): SessionMeta | undefined
  hasSession(id: string): boolean
  isDeleteTombstoned(id: string): boolean
  allSubscribersCapable(id: string): boolean
  pushMessageStatus(id: string, frame: StatusFrame): void
  quiesceEligible(session: Session): boolean
  rebuildBlockersOf(session: Session): RebuildBlocker[]
  requireKnownSession(id: string): void
  afterUserMessagePublished(session: Session): void
  syncPendingInputReferences(id: string, view: PendingInputView): void
  schedulePendingRebuilds(id: string): void
  runQuiesceAndRebuild(id: string, opts: { preserveQueued: boolean }): Promise<{ generation: number; headSeq: number; degraded: boolean }>
  /** Read-only cross-host probe: another host/process holds this session's
   *  native writer lease. True → reconcile hydrates a read-only sidecar
   *  snapshot and skips every sidecar write (the live owner owns the seq
   *  space). False for a session live in THIS process (this host owns it). */
  isSessionHeldElsewhere(id: string): boolean
}

export interface SessionTranscriptDeps {
  historyCap: number
  getStateDir: () => string | undefined
  providers: ProviderRegistry
  defaultProvider: string
  promptUuidStore: PromptUuidStore
  resultFrameStore: ResultFrameStore
  forkSeedStore: ForkSeedStore
  host: SessionTranscriptHost
}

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

export class SessionTranscriptCoordinator {
  private readonly historyCap: number
  private readonly getStateDir: () => string | undefined
  private readonly providers: ProviderRegistry
  private readonly defaultProvider: string
  private readonly promptUuidStore: PromptUuidStore
  private readonly resultFrameStore: ResultFrameStore
  private readonly forkSeedStore: ForkSeedStore
  private readonly host: SessionTranscriptHost

  private readonly transcriptStores = new Map<string, TranscriptHolder>()
  private readonly outlineSnapshots = new WeakMap<TranscriptStore, { key: string; snapshot: SessionOutlineSnapshot }>()
  private readonly resetJournals = new Map<string, ResetJournal>()
  private readonly transcriptWriters = new Map<string, TranscriptWriter>()
  private readonly transcriptReconciles = new Map<string, Promise<TranscriptHolder>>()
  private readonly pendingRebuildRuns = new Set<string>()
  private readonly rebuildDeferred = new Set<string>()
  private readonly rebuildWaitingEmitted = new Set<string>()
  private readonly seqByMessage = new WeakMap<object, { seq: number; generation: number }>()
  private readonly pendingEvictions = new Map<string, Set<Promise<void>>>()

  constructor(deps: SessionTranscriptDeps) {
    this.historyCap = deps.historyCap
    this.getStateDir = deps.getStateDir
    this.providers = deps.providers
    this.defaultProvider = deps.defaultProvider
    this.promptUuidStore = deps.promptUuidStore
    this.resultFrameStore = deps.resultFrameStore
    this.forkSeedStore = deps.forkSeedStore
    this.host = deps.host
  }

  /** Live pending-input recovery view for SessionManager's replay/recover paths. */
  pendingRecoveryOf(id: string): PendingInputView | undefined {
    return this.transcriptStores.get(id)?.pendingRecovery
  }

  /** Replace the holder's pending-recovery view and sync upload refs. */
  replacePendingRecovery(id: string, view: PendingInputView | undefined): void {
    const t = this.transcriptStores.get(id)
    if (!t) return
    t.pendingRecovery = view
    if (view) this.host.syncPendingInputReferences(id, view)
  }

  sidecarOf(id: string): TranscriptSidecar | undefined {
    return this.transcriptStores.get(id)?.sidecar
  }

  /** Synchronous seq lookup against the CURRENT holder (no reconcile/creation).
   *  For SessionManager's replay loop, which captured its recovery view from
   *  that holder and must not resurrect one after a concurrent teardown. */
  cachedTranscriptSeqOfUuid(id: string, uuid: string): number | undefined {
    return this.transcriptStores.get(id)?.store.seqOf(uuid)
  }

  isDegradedSync(id: string): boolean {
    return this.transcriptStores.get(id)?.degraded === true
  }

  imagePayloadOf(id: string): { images: number; bytes: number } | undefined {
    return this.transcriptStores.get(id)?.store.imagePayload()
  }

  /** Drop cached transcript state for quiesced rebuild (executor owns rebuild). */
  resetForRebuild(id: string): void {
    this.transcriptStores.delete(id)
    this.transcriptReconciles.delete(id)
    this.dropTranscriptWriter(id)
    this.resetJournals.delete(id)
  }

  /** Drain in-flight durable transcript work and release the holder on unload.
   *  Keeps the sidecar file for resume.
   *
   *  Returns a promise ONLY when a drain/close actually awaits, mirroring the
   *  pre-extraction conditional awaits so an idle unload still performs its
   *  state drops synchronously (fire-and-forget callers read persisted state
   *  right after the call returns). */
  quiesceForUnload(id: string): Promise<void> | undefined {
    const evictions = this.pendingEvictions.get(id)
    const writer = this.transcriptWriters.get(id)
    const transcript = this.transcriptStores.get(id)
    if (!evictions && !writer?.hasPendingWork && !transcript) {
      this.dropTranscriptWriter(id)
      this.transcriptStores.delete(id)
      this.transcriptReconciles.delete(id)
      return undefined
    }
    return (async () => {
      if (evictions) await Promise.allSettled([...evictions])
      const w = this.transcriptWriters.get(id)
      if (w?.hasPendingWork) await w.quiesce()
      const live = this.transcriptStores.get(id)
      this.dropTranscriptWriter(id)
      this.transcriptStores.delete(id)
      this.transcriptReconciles.delete(id)
      if (live) await live.sidecar.close()
    })()
  }

  // ---- extracted methods ----
  /** The session's durable dispatch writer (T7b, D5), lazily created. Deps look
   *  up the live session/holder dynamically so a resume's Session replacement
   *  is transparent. recordSeq also stamps seqByMessage so the WS frame path
   *  reads the seq exactly as recordTranscriptFor did. */
  writerFor(id: string): TranscriptWriter {
    let w = this.transcriptWriters.get(id)
    if (!w) {
      const holder = () => this.getOrCreateTranscript(id)
      const session = () => this.host.getSession(id)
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
            if (frame) this.host.pushMessageStatus(s.meta.id, frame)
          },
          // Ring append + lifecycle bookkeeping for a materialized prompt, AFTER
          // appendDurable's seq allocation + fsync + broadcast (durable-before-
          // publish, D1). receivedAt was stamped at queue time (the server's
          // receive moment), so the published frame already carries it.
          afterMaterialize: (msg) => {
            const s = session()
            if (!s) return
            pushBounded(s.runtime.transcript.history, msg as SDKUserMessage, this.historyCap)
            this.host.afterUserMessagePublished(s)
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
  dropTranscriptWriter(id: string): void {
    this.transcriptWriters.get(id)?.close()
    this.transcriptWriters.delete(id)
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
  queuedStatusFrames(id: string): WsMessageQueued[] {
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
    if (this.host.isDeleteTombstoned(id)) {
      // A late pump/reconcile must not recreate durable state after permanent
      // deletion. Return a tombstoned writer instead of a fresh appendable one.
      const sidecar = new TranscriptSidecar(this.getStateDir(), id)
      sidecar.tombstone()
      return { store: new TranscriptStore(id), sidecar, reconciled: true, degraded: false }
    }
    let t = this.transcriptStores.get(id)
    if (!t) {
      t = {
        store: new TranscriptStore(id),
        sidecar: new TranscriptSidecar(this.getStateDir(), id),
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
  recordTranscriptFor(sessionId: string, msg: SDKMessage): void {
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
  ingestDurableMessage(s: Session, msg: SDKMessage): 'rebuild-required' | void {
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
  async loadSidecarImageContent(id: string): Promise<Map<string, unknown[]>> {
    try {
      const sidecar = new TranscriptSidecar(this.getStateDir(), id)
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
   *  what the live path assigned (same set, same order). */
  private async composeTranscriptEntries(id: string): Promise<SDKMessage[]> {
    const meta = this.host.getMeta(id)
    const provider = this.providers.get(meta?.provider ?? this.defaultProvider)
    if (!provider?.readHistoryEntries) return []
    // Strict reconcile read (spec §7.1): a permission/IO/mid-parse failure must
    // throw (→ degraded, retryable), NOT silently become an empty/partial
    // snapshot. `missing` is a legit known-empty history. Falls back to the
    // tolerant reader only for providers without the strict API.
    let entries: HistoryEntry[]
    // Fork spawn-marker recovery (spec §11): null for non-forks (one ENOENT
    // read), drives the missing-log fallback / source-lost verdict below.
    const forkSeed = await this.forkSeedStore.load(id)
    if (provider.readHistoryForReconcile) {
      const result = await provider.readHistoryForReconcile(id)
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
      entries = await provider.readHistoryEntries(id)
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
   *  and the remaining fresh-id fork path pre-seeds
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
  async ensureTranscriptReconciled(id: string, opts?: { forcePendingRebuild?: boolean }): Promise<TranscriptHolder> {
    const force = opts?.forcePendingRebuild === true
    let t = this.getOrCreateTranscript(id)
    const inFlight = this.transcriptReconciles.get(id)
    if (t.reconciled && !force && !inFlight) {
      if (t.heldElsewhere && !this.host.isSessionHeldElsewhere(id)) {
        // Ownership came back to this host: the read-only snapshot holder
        // predates everything the previous owner appended — drop it and run
        // the real reconcile so this host's seq space catches up.
        this.transcriptStores.delete(id)
        t = this.getOrCreateTranscript(id)
      } else {
        return t
      }
    }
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
      // Cross-host write gate: another host holding this session's native
      // writer lease owns the shared sidecar. Reconcile's writes (reset
      // fence, back-fill, ordered rebuild) read a mid-turn disk snapshot and
      // allocate seqs from THIS process's store — racing the live owner's
      // allocation (the 2cce466a duplicate-seq incident). When held, hydrate
      // a read-only snapshot and skip every write path; the next reconcile
      // after ownership returns re-runs normally (see the top-of-method
      // re-reconcile).
      const heldElsewhere = this.host.isSessionHeldElsewhere(id)
      // Mark the holder before any await so a failure below still records the
      // read-only snapshot origin — the ownership-return drop keys on it.
      if (heldElsewhere) t.heldElsewhere = true
      // Rebuild-pending recovery bookkeeping (consumed in the finally): the
      // freshest loaded rows and the pre-reconcile generation decide whether
      // the durable pending payload re-arms admission after this reconcile.
      let rows: SidecarRow[] = []
      let genBeforeReconcile = t.store.generation
      try {
        const rawRows = await t.sidecar.load()
        rows = rawRows
        // Duplicate-seq on the v1 base is corrupt projection (spec §9), not a
        // fatal state: demote it the same way a corrupt generation commit is
        // demoted and let the ordered rebuild re-derive the projection from
        // the authoritative provider log.
        const foldV2 = (raw: SidecarRow[]) => {
          try {
            return { kind: 'ok' as const, folded: foldSidecarRowsV2(raw) }
          } catch (err) {
            if (!isDuplicateSeqError(err)) throw err
            return { kind: 'corrupt' as const, error: err as Error }
          }
        }
        let outcome = foldV2(rawRows)
        let corruptBase: Error | null = outcome.kind === 'corrupt' ? outcome.error : null
        // Startup reset-journal fence (spec §8.3): enforce sidecar committed
        // generation >= journal generation, writing a missing reset batch.
        // Generation-comparison (not journal state alone) so a committed
        // journal whose batch write failed still gets its batch on recovery.
        const fenceWrote = outcome.kind === 'ok' && !heldElsewhere
          ? await this.recoverResetJournal(
            id, t, outcome.folded.hasCommittedGeneration ? outcome.folded.generation : -1,
          )
          : false
        if (fenceWrote) {
          // The fence appended a reset batch (which supersedes rebuild-pending
          // rows) — re-read so the pending-rebuild recovery sees the same
          // committed prefix the fold adopted.
          rows = await t.sidecar.load()
          outcome = foldV2(rows)
          corruptBase = outcome.kind === 'corrupt' ? outcome.error : null
        }
        if (outcome.kind === 'ok') {
          const folded = outcome.folded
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
            try {
              // No committed v2 generation yet (incl. a crash before the first
              // commit): fall back to the intact v1 projection, ignoring any
              // uncommitted v2 tail rows rather than selecting an empty store.
              t.store.hydrate(foldSidecarRows(rawRows.filter((r) => r.v !== 2)))
            } catch (err) {
              if (!isDuplicateSeqError(err)) throw err
              corruptBase = err as Error
              // The store is still empty (hydrate was never reached); leave it
              // empty — do NOT reset(), whose generation bump is /clear's
              // contract and would push the rebuild to generation 2.
            }
          }
        } else {
          // foldSidecarRowsV2 itself rejected the v1 base (duplicate seq in a
          // gen-0 mixed file): nothing safe to hydrate, store stays empty.
        }
        if (heldElsewhere) {
          // Read-only snapshot only: no compose (it can persist fork-seed
          // markers), no back-fill, no rebuild, no pending re-arm. A corrupt
          // base leaves nothing readable here — surface degraded until the
          // ownership-return re-reconcile rebuilds it (the holder is dropped,
          // so the fence does not stick).
          if (corruptBase !== null) t.degraded = true
          log.info(`[session ${id}] transcript reconcile skipped: session log is held by another host`)
        } else {
          t.heldElsewhere = false
          if (corruptBase !== null) {
            log.warn(
              `[session ${id}] sidecar base projection corrupt (${(corruptBase as Error).message}); rebuilding from provider log`,
            )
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
          this.host.syncPendingInputReferences(id, t.pendingRecovery)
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
          if (!this.host.isDeleteTombstoned(id)) {
            // A corrupt base projection must rebuild (never append-only: the
            // old rows are unusable and appending v1 rows over them would keep
            // the duplicate-seq corruption).
            await this.reconcileOrdered(t, id, composed, pendingOps, pendingExcludeUuids, { forceRebuild: corruptBase !== null })
          }
        }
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
        // pending operation is unresolved either way. Skipped entirely when
        // another host owns the log: this host wrote nothing and must not arm
        // admission/writer state from a read-only snapshot.
        if (!heldElsewhere && t.store.generation === genBeforeReconcile) {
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
              // post-resume hook / first capable subscribe fires. Routed through the
              // host facade so manager-level overrides/spies observe the re-arm too.
              this.host.schedulePendingRebuilds(id)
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
  private async reconcileOrdered(t: TranscriptHolder, id: string, composed: SDKMessage[], pendingOps: PendingOperation[] = [], pendingExcludeUuids: ReadonlySet<string> = new Set(), opts?: { forceRebuild?: boolean }): Promise<void> {
    const forceRebuild = opts?.forceRebuild === true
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
    // A corrupt base projection (forceRebuild) also forces it: the old rows are
    // unusable, and appending v1 rows after them would keep the corruption.
    if (!forceRebuild && pendingOps.length === 0 && isOrderedSubsequence(oldSharedUuids, canonUuids)) {
      backfillFromEntries(t, composed, pendingExcludeUuids)
      metrics.count('transcript_reconcile_total', { mode: 'append', result: 'success' })
      return
    }
    // Capability gate (spec §8.3): a rebuild is refused BEFORE any public
    // projection/generation/WS mutation while an incapable browser subscriber
    // is attached. Ordinary append-only back-fill above needs no upgrade.
    if (!this.host.allSubscribersCapable(id)) {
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
    const live = this.host.getSession(id)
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
      return await this.host.runQuiesceAndRebuild(id, { preserveQueued: false })
    } finally {
      this.pendingRebuildRuns.delete(id)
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
  assertTranscriptMutable(id: string): void {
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
  assertRebuildAdmission(id: string): void {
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
  async assertRebuildAdmissionDurable(id: string): Promise<void> {
    const t = this.transcriptStores.get(id)
    if (t) {
      if (t.rebuildAdmissionPending === true) throw new HttpError(409, REBUILD_REQUIRED)
      return
    }
    // No store dir (review #12): without a configured state dir there is no
    // durable sidecar, so no durable pending payload can exist — nothing to gate.
    const dir = this.getStateDir()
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
    const s = this.host.getSession(id)
    if (!s || !this.host.quiesceEligible(s)) return false
    return this.host.allSubscribersCapable(id)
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
  async runPendingRebuild(id: string): Promise<void> {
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
      const res = await this.host.runQuiesceAndRebuild(id, { preserveQueued: true })
      if (res.degraded) {
        log.warn(`[session ${id}] auto pending-rebuild left the transcript degraded; explicit Retry required`)
      }
    } catch (err) {
      // Capability refusal (409) / reconcile failure: the old projection is intact
      // and the pending payload retained. Wait for the next event, do not re-fire.
      log.warn(`[session ${id}] auto pending-rebuild did not complete (pending retained): ${(err as Error).message ?? err}`)
    }
  }

  /** Emit the actionable rebuild-waiting status when a rebuild-pending
   *  operation is admitted but blocked (spec §8.1, Task 6). No-op when nothing
   *  is pending, the user deferred the rebuild, the session is dormant (no
   *  subscribers; the post-resume hook re-evaluates), or no blocker remains
   *  (the scheduler fires that case). Re-emitted on each blocked re-evaluation
   *  so a tab attaching mid-wait receives the current status via the subscribe
   *  hook's re-evaluation. */
  emitRebuildWaitingIfBlocked(id: string): void {
    if (this.transcriptStores.get(id)?.rebuildAdmissionPending !== true) return
    if (this.rebuildDeferred.has(id)) return
    const s = this.host.getSession(id)
    if (!s) return
    const blockers = this.host.rebuildBlockersOf(s)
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
  clearRebuildWaiting(id: string): void {
    if (!this.rebuildWaitingEmitted.has(id)) return
    this.rebuildWaitingEmitted.delete(id)
    const s = this.host.getSession(id)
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
    this.host.requireKnownSession(id)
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
      const dir = this.getStateDir()
      j = new ResetJournal(dir ? join(dir, 'reset-journals') : undefined, id)
      this.resetJournals.set(id, j)
    }
    return j
  }

  /** Drop the session's reset journal (file + cached instance) on deletion, so
   *  a reused id does not inherit a committed journal whose boundary the new
   *  provider log lacks (which would fail journal-inconsistent on first
   *  reconcile). Mirrors the sibling per-session store removals. */
  async removeResetJournal(id: string): Promise<void> {
    const j = this.resetJournals.get(id)
    this.resetJournals.delete(id)
    if (j) await j.remove()
    else {
      const dir = this.getStateDir()
      await new ResetJournal(dir ? join(dir, 'reset-journals') : undefined, id).remove()
    }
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
      const meta = this.host.getMeta(id)
      const provider = this.providers.get(meta?.provider ?? this.defaultProvider)
      if (!provider?.readHistoryForReconcile) return false
      const result = await provider.readHistoryForReconcile(id)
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
   *  The hole: fork() spawns a NEW id with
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
  async preseedForkTranscript(
    forkId: string,
    sourceId: string,
    opts: { seed?: SDKMessage[] } = {},
  ): Promise<{ promptUuids: PromptUuidEntry[]; historySeed: SDKMessage[] }> {
    const t = this.getOrCreateTranscript(forkId)
    if (t.reconciled) return { promptUuids: [], historySeed: opts.seed ?? [] }
    try {
      t.store.hydrate(foldSidecarRows(await t.sidecar.load()))
      const entries = opts.seed ?? (await this.composeTranscriptEntries(sourceId))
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
    if (!this.host.hasSession(id) && !this.host.getMeta(id)) return []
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
  evictTranscriptAndBroadcast(id: string, uuids: string[]): void {
    const p = this.evictTranscript(id, uuids)
      .then((seqs) => {
        if (seqs.length === 0) return
        const head = this.transcriptHead(id)
        this.host.pushMessageStatus(id, {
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
  async removeTranscriptState(id: string, opts?: { strict?: boolean; sidecar?: TranscriptSidecar }): Promise<void> {
    const sidecars = new Set<TranscriptSidecar>()
    if (opts?.sidecar) sidecars.add(opts.sidecar)
    const current = this.transcriptStores.get(id)?.sidecar
    if (current) sidecars.add(current)
    // A restart may have no hydrated holder at all; the file still exists on disk.
    if (sidecars.size === 0) sidecars.add(new TranscriptSidecar(this.getStateDir(), id))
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
}
