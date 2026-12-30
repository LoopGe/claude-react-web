// SessionTurnController: live user-input admission/dispatch, queued prompt
// steering/withdrawal, interrupt handling, turn-start snapshot anchors and the
// turn-settling event hook extracted from SessionManager.
//
// Owns only turn/input runtime state and flows; SessionManager keeps session
// lifecycle/spawn/resume/pump-exit orchestration and injects host callbacks.

import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '../shared/sdk-shapes/index.js'
import { isAutomationTurnOrigin, type UserTurnOrigin } from '../shared/automation.js'
import {
  beginAutomationTurn,
  completeAutomationTurn,
  resetAutomationTurnTracking,
} from './automation-turn-events.js'
import type { FileAttachmentRef } from '../shared/attachments.js'
import { HttpError } from './errors.js'
import { splitMentionContext } from '../shared/session-mention.js'
import { removeFromHistory, pushBounded, stampConsumedAt, stampInjectedAt, stampReceivedAt, stampRequeuedAt, stampSteeredAt } from './history-utils.js'
import { isImageRefBlock, type ImageRefBlock } from '../shared/image-attachment.js'
import { imagePayloadOfContent } from '../shared/user-frames.js'
import { fileHandleText } from '../shared/upload-handle.js'
import { imageHandleText } from '../shared/image-handle.js'
import { isSlashInvocation, slashInvocationName } from '../shared/skills.js'
import type { PromptCommentMetadata } from '../shared/prompt-comments.js'
import { retainPromptUuidEntries } from './prompt-uuid-store.js'
import type { PromptUuidStore } from './prompt-uuid-store.js'
import type { ClientOperationStore } from './client-operation-store.js'
import type { SteeredStore } from './steered-store.js'
import type { SessionOpLock } from './session-op-lock.js'
import type { UploadStore } from './upload-store.js'
import type { SnapshotService } from './snapshot/snapshot-service.js'
import type {
  AgentUserMessage,
  AnyAgentUserMessage,
  ProviderContentBlock,
  ProviderInputContentBlock,
  PublicAgentUserMessage,
  SkillMentionBatch,
} from './agent-message.js'
import type { ProviderInterruptReceipt, ProviderSessionHandle, SupplementOutcome } from './providers/types.js'
import {
  isResolvedImageBlock,
  publicAttachmentContent,
  resolveAttachmentContent,
  resolveImageBlocks,
  type ResolvedImageBlock,
} from './attachment-resolver.js'
import type { Session, SessionPhase, SessionTurnSnapshot } from './session-types.js'
import type { SessionTranscriptCoordinator } from './session-transcript.js'
import type { SessionUsageCompactionCoordinator } from './session-usage-compaction.js'
import type {
  WsMessageConsumed,
  WsMessageQueued,
  WsMessageSteered,
  WsMessagesEvicted,
  WsMessagesWithdrawn,
} from './ws-protocol.js'
import type { WsTurnChanges } from '../shared/turn-changes.js'
import { raceWithFallback } from './with-timeout.js'
import { metrics } from './metrics.js'
import { createLogger } from './log.js'

const log = createLogger('session-turn')

export interface SessionTurnHost {
  getSession(id: string): Session | undefined
  isCurrentSession(s: Session): boolean
  hasSession(id: string): boolean
  requireLive(id: string): Session
  requireSendable(id: string): Session
  phaseOf(s: Session): SessionPhase
  capsOf(providerName: string): { hostDrivenAutoCompact?: boolean; persistentAttachmentRefs?: boolean; supportsInterrupt?: boolean }
  requireHandleMethod<T extends (...args: never[]) => unknown>(s: Session, method: keyof ProviderSessionHandle, action: string, capability?: keyof import('./providers/types.js').ProviderCapabilities, opts?: import('./errors.js').ControlWrapOpts): T
  pendingPermissionCount(s: Session): number
  touchMeta(s: Session): void
  persist(s: Session): void
  /** Record a user message's structured prompt comments on the session meta
   *  (keyed by the prompt uuid) so the cards replay with the session. */
  recordMessageMetadata(s: Session, uuid: string, metadata: PromptCommentMetadata): void
  invalidateRecap(id: string): void
  resetAutoResume(s: Session): void
  schedulePendingRebuilds(id: string): void
  consumeTeamStopSuppression(id: string): boolean
  isTeamStopSuppressed(id: string): boolean
  onTeamTurnSettled(id: string, summary: string | undefined, stopSuppressed: boolean): void
  onTeamNonSettleIdle(id: string, stopSuppressed: boolean): void
  onTeamIdle(id: string): void
  /** Notified for a user turn whose first text block is a slash invocation,
   *  before dispatch. Commands may use this to enable a lazily-loaded
   *  first-party tool server for the session (e.g. `/automation` →
   *  automation-tools, `/create-plugin` → plugin-dev-tools). The command name
   *  is lowercased. */
  onSlashInvocation?(s: Session, commandName: string): Promise<void> | void
}

/** The first text block of a user message — the same block the native
 *  provider's command expansion reads. */
function firstTextBlockOf(content: readonly unknown[]): string | undefined {
  for (const candidate of content) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const block = candidate as { type?: unknown; text?: unknown }
    if (block.type === 'text' && typeof block.text === 'string') return block.text
  }
  return undefined
}

export interface SessionTurnDeps {
  historyCap: number
  opLock: SessionOpLock
  uploadStore: UploadStore
  getStateDir: () => string | undefined
  transcript: SessionTranscriptCoordinator
  usageCompaction: SessionUsageCompactionCoordinator
  promptUuidStore: PromptUuidStore
  clientOperationStore: ClientOperationStore
  steeredStore: SteeredStore
  snapshots: SnapshotService
  host: SessionTurnHost
}

/** Cap on the per-session `withdrawnUuids` memory (replayed to late msgstat
 *  subscribers). Withdrawal eviction is idempotent client-side, so dropping
 *  the oldest entries only means very old ghosts could survive on a tab that
 *  was offline across more than 200 withdrawn turns — an acceptable bound. */
const WITHDRAWN_UUIDS_CAP = 200

/** A user message after `stampReceivedAt` has stamped `receivedAt` on it.
 *  The SDK's `SDKUserMessage` type doesn't include `receivedAt` (it's a
 *  server-added field), so this intersection lets callers (the HTTP route)
 *  read both `uuid` and `receivedAt` without an `as unknown as` cast. */
export type SentUserMessage = AnyAgentUserMessage & { receivedAt: number }

export interface SendLifecycleState {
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
export class SessionTurnController {
  private readonly sendStates = new WeakMap<Session, SendLifecycleState>()
  private readonly attachmentSendLeases = new Map<string, Map<string, Set<string>>>()

  constructor(private readonly deps: SessionTurnDeps) {}

  private get host(): SessionTurnHost { return this.deps.host }
  private get transcript(): SessionTranscriptCoordinator { return this.deps.transcript }
  private get usageCompaction(): SessionUsageCompactionCoordinator { return this.deps.usageCompaction }
  private get opLock(): SessionOpLock { return this.deps.opLock }
  private get uploadStore(): UploadStore { return this.deps.uploadStore }
  private get promptUuidStore(): PromptUuidStore { return this.deps.promptUuidStore }
  private get clientOperationStore(): ClientOperationStore { return this.deps.clientOperationStore }
  private get steeredStore(): SteeredStore { return this.deps.steeredStore }
  private get snapshots(): SnapshotService { return this.deps.snapshots }
  private get historyCap(): number { return this.deps.historyCap }

  /** Let the host prepare per-command state before the prompt is dispatched
   *  (lazy tool-server activation). A hook failure never blocks the send. */
  private async notifySlashInvocation(s: Session, text: string | undefined): Promise<void> {
    if (text === undefined) return
    const name = slashInvocationName(text)
    if (name === null) return
    try {
      await this.host.onSlashInvocation?.(s, name.toLowerCase())
    } catch (err) {
      log.warn(`[session ${s.meta.id}] slash invocation hook failed for /${name}: ${(err as Error).message}`)
    }
  }

  /** True while a send lifecycle is active (quiesce/fences read this). */
  hasInFlightSend(s: Session): boolean {
    return this.sendState(s).controller !== undefined
  }

  /** Send a user turn into an existing session. `clientOperationId` (spec §8.3)
   *  makes the send idempotent: a retry carrying the same key returns the
   *  original dispatch's ack instead of minting a second prompt.
   *  `skillMentions` (phase 7.6) is the batch of skills a `$skill` mention named:
   *  it rides the message as a host annotation, so the provider that consumes
   *  this exact prompt injects the bodies instead of spending `Skill` tool
   *  rounds. */
  async send(
    id: string,
    text: string,
    clientOperationId?: string,
    skillMentions?: SkillMentionBatch,
    origin?: UserTurnOrigin,
    metadata?: PromptCommentMetadata,
  ): Promise<SentUserMessage> {
    const s = this.host.requireSendable(id)
    this.transcript.assertTranscriptMutable(id)
    this.transcript.assertRebuildAdmission(id)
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
        if (this.host.capsOf(s.meta.provider).hostDrivenAutoCompact && this.host.phaseOf(s) === 'idle') {
          await this.usageCompaction.autoCompactBeforeSend(s, lifecycle)
          this.assertSendCurrent(s, lifecycle)
        }
        await this.notifySlashInvocation(s, text)
        this.assertSendCurrent(s, lifecycle)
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
          ...(metadata !== undefined ? { metadata } : {}),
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

  releaseAttachmentLeasesForUuid(sessionId: string, uuid: string): void {
    const messages = this.attachmentSendLeases.get(sessionId)
    const ids = messages?.get(uuid)
    if (!messages || !ids) return
    this.releaseAttachmentLeaseIds(ids)
    messages.delete(uuid)
    if (messages.size === 0) this.attachmentSendLeases.delete(sessionId)
  }

  releaseAttachmentLeasesForMessages(sessionId: string, messages: readonly AgentUserMessage[]): void {
    for (const message of messages) {
      if (typeof message.uuid === 'string') this.releaseAttachmentLeasesForUuid(sessionId, message.uuid)
    }
  }

  releaseAllAttachmentLeases(sessionId: string): void {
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
    metadata?: PromptCommentMetadata,
  ): Promise<SentUserMessage> {
    const s = this.host.requireSendable(id)
    this.transcript.assertTranscriptMutable(id)
    this.transcript.assertRebuildAdmission(id)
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
        if (this.host.capsOf(s.meta.provider).hostDrivenAutoCompact && this.host.phaseOf(s) === 'idle') {
          await this.usageCompaction.autoCompactBeforeSend(s, lifecycle)
          this.assertSendCurrent(s, lifecycle)
        }
        await this.notifySlashInvocation(s, firstTextBlockOf(content))
        this.assertSendCurrent(s, lifecycle)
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
              stateDir: this.deps.getStateDir()!,
            })
          : content as ProviderContentBlock[]
        const resolvedContent: readonly (ProviderContentBlock | ResolvedImageBlock)[] =
          content.some((block) => isImageRefBlock(block))
            ? await resolveImageBlocks(providerContent, {
                signal: lifecycle.controller.signal,
                stateDir: this.deps.getStateDir()!,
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
          ...(metadata !== undefined ? { metadata } : {}),
        }
        if (this.host.capsOf(s.meta.provider).persistentAttachmentRefs) {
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
        if (this.host.capsOf(s.meta.provider).persistentAttachmentRefs) {
          if (leaseRegistered && userUuid !== undefined) {
            this.releaseAttachmentLeasesForUuid(id, userUuid)
          } else this.releaseAttachmentLeaseIds(leaseIds)
        }
        throw err
      } finally {
        if (!this.host.capsOf(s.meta.provider).persistentAttachmentRefs) this.releaseAttachmentLeaseIds(leaseIds)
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
    this.host.schedulePendingRebuilds(s.meta.id)
  }

  cancelPendingSend(id: string, reason: 'interrupt' | 'clear' | 'delete'): void {
    const s = this.host.getSession(id)
    if (!s) return
    const state = this.sendState(s)
    if (reason === 'clear') state.clearGeneration++
    else state.interruptEpoch++
    state.controller?.abort(new Error(`send cancelled by ${reason}`))
  }

  assertSendCurrent(
    s: Session,
    lifecycle: SendLifecycleState & { controller: AbortController },
  ): void {
    if (lifecycle.controller.signal.aborted) {
      throw new HttpError(409, `session ${s.meta.id} send was interrupted`)
    }
    const current = this.host.requireSendable(s.meta.id)
    const state = this.sendState(s)
    if (
      current !== s ||
      this.host.getSession(s.meta.id) !== s ||
      s.runtime.turn.clearing ||
      state.interruptEpoch !== lifecycle.interruptEpoch ||
      state.clearGeneration !== lifecycle.clearGeneration
    ) {
      throw new HttpError(409, `session ${s.meta.id} changed while attachments were resolving`)
    }
    state.controller = lifecycle.controller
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
    if (this.host.phaseOf(s) !== 'idle') {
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
  dispatchUserMessage(
    s: Session,
    userMsg: AnyAgentUserMessage,
    providerContent?: readonly (ProviderContentBlock | ResolvedImageBlock)[],
    clientOperationId?: string,
  ): void {
    // Structured prompt comments (quote / file / note records + display body):
    // persist on the session meta keyed by this prompt's uuid BEFORE any
    // delivery route, so a queued prompt still has its cards when it later
    // materializes and replay always finds them. The live frame carries the
    // same `metadata` (it rode the host message object), so subscribers render
    // the cards immediately.
    if (userMsg.metadata !== undefined && typeof userMsg.uuid === 'string') {
      this.host.recordMessageMetadata(s, userMsg.uuid, userMsg.metadata)
    }
    // Automation provenance: remember which prompt uuid carries it so
    // onInputConsumed can mark the turn as unattended. Covers both the idle
    // direct-hand-off and the queued-not-published route (materialization
    // reuses the original payload with `origin` intact).
    const origin = (userMsg as { origin?: unknown }).origin
    if (isAutomationTurnOrigin(origin) && typeof userMsg.uuid === 'string') {
      const origins = (s.runtime.dispatch.automationOrigins ??= new Map())
      origins.set(userMsg.uuid, origin)
    }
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
      const writer = this.transcript.writerFor(s.meta.id)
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
    const writer = this.transcript.writerFor(s.meta.id)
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
      const s = this.host.requireLive(id)
      if (s.runtime.dispatch.withdrawnUuids.includes(uuid)) return false
      const writer = this.transcript.writerFor(id)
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
  recordPromptUuid(s: Session, userMsg: AnyAgentUserMessage): void {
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
  onPromptEcho(s: Session, echoUuid: string): void {
    const list = s.runtime.dispatch.promptUuids
    if (!list || list.length === 0) return
    const idx = list.findIndex((e) => e.u === echoUuid && e.v == null)
    if (idx === -1) return // already paired, or no such send (resume replay)
    list[idx] = { ...list[idx], v: echoUuid }
    // A host-echo frame is the turn-start signal on providers that echo the
    // prompt; carry an automation marker across the same boundary.
    const origins = s.runtime.dispatch.automationOrigins
    const automationOrigin = origins?.get(echoUuid)
    if (origins && automationOrigin !== undefined) {
      // Keep the uuid entry until consumption: onInputConsumed sets the same
      // marker and deletes it (an echo provider can fire both callbacks).
      beginAutomationTurn(s, automationOrigin)
    }
    void this.promptUuidStore.save(s.meta.id, list)
  }

  /** Common bookkeeping after pushing a user message into a session:
   *  record in history, cap the ring buffer, broadcast to subscribers,
   *  update timestamps, reset auto-resume counter, and persist. */
  pushToSession(s: Session, userMsg: AnyAgentUserMessage): void {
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
    this.transcript.recordTranscriptFor(s.meta.id, ringMessage)
    for (const sub of s.runtime.channels.subscribers.values()) sub.push(ringMessage)
    this.afterUserMessagePublished(s)
  }

  /** Lifecycle bookkeeping shared by every user-prompt publish path (D1):
   *  working-state, auto-resume reset, recap/summary invalidation, persist. */
  afterUserMessagePublished(s: Session): void {
    this.host.touchMeta(s)
    // Mark the session as mid-turn. We cap at 1 (not a true counter)
    // because the SDK may merge multiple queued user messages into fewer
    // assistant turns — a true count would inflate permanently. The pump
    // resets to 1 after each result if more items are still queued.
    if (s.runtime.turn.pendingTurns === 0) s.runtime.turn.workingSince = Date.now()
    if (s.runtime.turn.pendingTurns < 1) s.runtime.turn.pendingTurns = 1
    // User is actively interacting — reset the auto-resume counter so a
    // future idle timeout gets fresh attempts.
    this.host.resetAutoResume(s)
    // Invalidate the stored recap — a new message means it's stale.
    // The next idle window triggers a fresh generation.
    this.host.invalidateRecap(s.meta.id)
    // A new turn invalidates the previous turn's completion summary. If this
    // turn ends WITHOUT a result frame (interrupt heal, local `!` command,
    // clean query shutdown), the client's working→false edge would otherwise
    // re-announce the previous reply in its toast.
    s.runtime.turn.lastTurnSummary = undefined
    // Guard against concurrent unload(): if the session was removed from
    // the map between the initial running check and here, persisting would
    // overwrite the terminal state written by unload().
    if (this.host.hasSession(s.meta.id) && s.runtime.turn.running) this.host.persist(s)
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
    const s = this.host.requireLive(id)
    this.cancelPendingSend(id, 'interrupt')
    // A pending manual /compact request is user intent the Stop cancels: drop
    // it so the interrupted control turn's settle does not compact anyway.
    s.runtime.compaction.manualCompactRequest = undefined
    const startedAt = Date.now()
    log.info(
      `[session ${id}] interrupt requested — pendingTurns=${s.runtime.turn.pendingTurns}, ` +
      `pending perms=${this.host.pendingPermissionCount(s)}, ` +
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
    const withdrawnQueuedOps = opts?.cancelQueued ? this.transcript.writerFor(id).drainQueued() : []
    try {
      const fn = this.host.requireHandleMethod<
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
      if (cancelledConsumed) {
        s.runtime.turn.turnActive = false
        completeAutomationTurn(s, 'interrupted', {
          error: 'Queued automation prompt was cancelled before starting',
        })
      }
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
          await this.transcript.writerFor(id).commitWithdrawnStates(withdrawnQueuedOps)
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
          const v = this.transcript.pendingRecoveryOf(id)
          if (v) {
            const gone = new Set(withdrawnQueuedOps.map((op) => op.operationId))
            this.transcript.replacePendingRecovery(id, {
              queued: v.queued.filter((op) => !gone.has(op.operationId)),
              notAttempted: v.notAttempted.filter((op) => !gone.has(op.operationId)),
              dispatchUnknown: v.dispatchUnknown.filter((op) => !gone.has(op.operationId)),
              drainedToPending: v.drainedToPending.filter((op) => !gone.has(op.operationId)),
              withdrawn: [...v.withdrawn, ...gone],
            })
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
        this.transcript.evictTranscriptAndBroadcast(id, [...uuids])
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
        completeAutomationTurn(s, 'interrupted', {
          error: 'Automation turn interrupted before completion',
        })
        // The interrupt ended a dead working state without a settled turn;
        // let TeamService flush anything queued for this now-idle session,
        // unless the caller is quiescing for a rebuild (about to unload) or
        // stopped the member on purpose (no settle boundary will arrive, so
        // consume the stop suppression here instead of leaving it to swallow
        // a later genuine settle).
        if (opts?.skipTeamIdleFlush !== true) this.host.onTeamIdle(id)
        else this.host.consumeTeamStopSuppression(id)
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
      this.host.touchMeta(s)
      this.host.persist(s)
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
      if (withdrawnQueuedOps.length > 0) this.transcript.writerFor(id).restoreQueued(withdrawnQueuedOps)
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
      const s = this.host.requireLive(id)
      if (s.runtime.dispatch.withdrawnUuids.includes(uuid)) return 0
      const writer = this.transcript.writerFor(id)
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
        const v = this.transcript.pendingRecoveryOf(id)
        if (v) {
          const gone = new Set([op.operationId])
          this.transcript.replacePendingRecovery(id, {
            queued: v.queued.filter((o) => !gone.has(o.operationId)),
            notAttempted: v.notAttempted.filter((o) => !gone.has(o.operationId)),
            dispatchUnknown: v.dispatchUnknown.filter((o) => !gone.has(o.operationId)),
            drainedToPending: v.drainedToPending.filter((o) => !gone.has(o.operationId)),
            withdrawn: [...v.withdrawn, ...gone],
          })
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
      this.transcript.evictTranscriptAndBroadcast(id, [uuid])
      this.host.touchMeta(s)
      this.host.persist(s)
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
  pushMessageStatus(id: string, frame: WsMessageConsumed | WsMessageSteered | WsMessageQueued | WsMessagesWithdrawn | WsMessagesEvicted | WsTurnChanges): void {
    const s = this.host.getSession(id)
    if (!s || s.runtime.channels.messageStatusSubscribers.size === 0) return
    // Stamp the generation AT EMISSION (spec §8.3): a frame queued before a
    // rebuild must keep the generation it was emitted under, so the client
    // drops it whole instead of applying old-gen intent to the new space.
    // turn-changes is not transcript-scoped; evicted already carries its own.
    if (frame.kind !== 'turn-changes' && frame.kind !== 'messages-evicted' && frame.generation === undefined) {
      frame = { ...frame, generation: this.transcript.transcriptHead(id)?.generation ?? 0 }
    }
    for (const sub of s.runtime.channels.messageStatusSubscribers) {
      try { sub.push(frame) } catch { /* subscriber dead — skip */ }
    }
  }

  /** Provider 的 onSupplementDelivered 回调落点（spec §6.2）：一条 steered
   *  消息在钩子边界投递完成。ring 条目打 injectedAt（重放正确性的 durable
   *  半边）、steeredInFlight 清项、sidecar 更新、live 帧广播。ok=false 仅
   *  出现在 handle 销毁路径（aborted）——条目随 session 终结，不标记。 */
  onSupplementDelivered(id: string, uuid: string, outcome: SupplementOutcome): void {
    const s = this.host.getSession(id)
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
  drainAndRequeueSteered(s: Session, settlesTurn: boolean): void {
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

  onInputConsumed(id: string, msg: AgentUserMessage): void {
    if (msg.type !== 'user') return
    if (msg.parent_tool_use_id != null) return
    const consumedAt = stampConsumedAt(msg)
    const uuid = (msg as { uuid?: string }).uuid
    if (typeof uuid !== 'string') return
    const s = this.host.getSession(id)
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
        const idx = list ? list.findIndex((e) => e.u === uuid && e.c == null) : -1
        const alreadyConsumed = idx < 0 && (list?.some((e) => e.u === uuid) ?? false)
        if (idx >= 0 && list) {
          list[idx] = { ...list[idx], c: consumedAt }
        }
        // Automation-origin consumption marks the turn unattended; every
        // other prompt (human, team, CLI) clears the marker so interactive
        // asks still park for a person. A duplicate consumption callback for
        // an already-consumed prompt (test doubles can fire it twice) must
        // not wipe the marker of the live turn.
        if (!alreadyConsumed) {
          const origins = s.runtime.dispatch.automationOrigins
          const automationOrigin = origins?.get(uuid)
          origins?.delete(uuid)
          if (automationOrigin !== undefined) {
            beginAutomationTurn(s, automationOrigin)
          } else {
            s.runtime.turn.automationOrigin = undefined
            resetAutomationTurnTracking(s)
          }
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
  /** The pump's turn-terminal callback (splits out of SessionManager's pump
   *  composition root): steer cleanup, queued-prompt materialization,
   *  deferred idle-compaction trigger, pending-rebuild re-evaluation and
   *  team settle/idle hand-off, in that exact order. Returns the synchronous
   *  queued-prompt count the pump's moreQueued decision observes. */
  handleTurnSettling(s: Session, settlesTurn: boolean): number {
    // Lead-initiated stop: consume the suppression token synchronously with
    // the result so neither the settle notice/flush nor the non-settle idle
    // flush runs for the aborted turn. A non-settle result while a stop is
    // pending (e.g. a background bookend before the aborted result) is skipped
    // without consuming the token.
    const stopSuppressed = settlesTurn
      ? this.host.consumeTeamStopSuppression(s.meta.id)
      : this.host.isTeamStopSuppressed(s.meta.id)
    this.drainAndRequeueSteered(s, settlesTurn)
    // T7b Task 2 (D3): materialize queued-not-published root prompts at a REAL
    // turn terminal. Each op gets seq + ring + broadcast (appendDurable) then
    // provider enqueue (dispatchUser), in dispatchOrdinal order, chained on
    // dispatchQueue. Fire-and-forget on the pump path; the synchronous
    // queuedCount returned below carries the working-state guarantee.
    const writer = this.transcript.writerFor(s.meta.id)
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
    // Native in-place compact trigger. Deferred to the next macrotask so the
    // pump has finished clearing turnActive / pendingTurns / workingSince ?
    // phaseOf must read 'idle'. A /compact control turn's recorded request
    // wins over the pressure-gated auto trigger.
    setImmediate(() => {
      if (s.runtime.compaction.manualCompactRequest) {
        void this.usageCompaction.runManualCompact(s).catch((err) => {
          log.warn(`[session ${s.meta.id}] manual compact failed:`, err)
        })
        return
      }
      void this.usageCompaction.maybeAutoCompact(s).then((landed) => {
        if (!landed) this.usageCompaction.maybePrecomputeCompact(s)
      }).catch((err) => {
        log.warn(`[session ${s.meta.id}] auto-compact failed:`, err)
      })
    })
    // Auto pending-rebuild (spec ?8.1, Task 4): a REAL turn terminal is a
    // quiesce event, deferred for the same post-clear state reason. A
    // background bookend (settlesTurn=false) is not a turn end.
    if (settlesTurn) {
      // Capture the summary now: a queued next turn can overwrite the
      // session's lastTurnSummary before this macrotask runs.
      const settledSummary = s.runtime.turn.lastTurnSummary
      setImmediate(() => this.host.schedulePendingRebuilds(s.meta.id))
      // Teammate turn settled: TeamService injects a completion notice into
      // the lead (no-op for leads / non-team sessions). The idle boundary also
      // flushes queued team deliveries as one batch. A lead-initiated stop
      // passes skipDelivery so the aborted turn sends no notice and leaves
      // queued deliveries pending.
      setImmediate(() => this.host.onTeamTurnSettled(s.meta.id, settledSummary, stopSuppressed))
    } else {
      // A non-settle result can still leave the session idle with no settled
      // turn; let TeamService flush queued deliveries. A lead-initiated stop
      // keeps its suppression token while a turn is still in flight and drops
      // it once the member is idle/terminated so it cannot swallow a later
      // genuine settle.
      setImmediate(() => this.host.onTeamNonSettleIdle(s.meta.id, stopSuppressed))
    }
    return materialized
  }

}
