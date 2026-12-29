// SessionCutService — transcript cut-at-anchor seed composition and discard-anchor lookup.
//
// Moves the pure decision logic for fork/discard seeds out of SessionManager:
// a cut keeps the durable renderable transcript through the anchor plus that
// turn's own result frame (and durable span frames), backfills dormant
// subagent completions, and derives anchor previews. Explicit deps only; the
// service never imports SessionManager or the pump loop.

import { isEmptyResultFrame } from '../shared/results.js'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { COMMAND_PREVIEW_CAP } from './constants.js'
import { HttpError } from './errors.js'
import { readTurnAnchorsFromDisk } from './history-reader.js'
import { createLogger } from './log.js'
import type { ProviderRegistry } from './providers/registry.js'
import { ResultFrameStore } from './result-frame-store.js'
import type { SessionMeta } from './session-meta.js'
import { SessionTranscriptCoordinator } from './session-transcript.js'
import { backfillSubagentCompletions } from './session-transcript-seed.js'
import type { Session } from './session-types.js'
import { TurnAnchorStore } from './turn-anchor-store.js'
import type { TurnAnchorEntry } from './turn-anchor-store.js'

const log = createLogger('session')

/** Short preview of an assistant message for the discard-anchors listing.
 *  First text block's first ~80 chars; falls back to a tool-use label or
 *  the uuid prefix when there's no text. Tolerates any shape (the message
 *  may be absent from disk — returns a placeholder). */
export function previewAssistantMessage(msg: unknown): string {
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

export interface SessionCutDeps {
  transcript: SessionTranscriptCoordinator
  turnAnchorStore: TurnAnchorStore
  resultFrameStore: ResultFrameStore
  providers: ProviderRegistry
  defaultProvider: () => string
  getLiveSession: (id: string) => Session | undefined
  getStoredMeta: (id: string) => SessionMeta | undefined
}

export class SessionCutService {
  constructor(private readonly deps: SessionCutDeps) {}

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
  async composeCutSeed(
    id: string,
    fromAssistantUuid: string,
    opts: { live: boolean },
  ): Promise<SDKMessage[]> {
    const t = await this.deps.transcript.ensureTranscriptReconciled(id)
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
    const frames = await this.deps.resultFrameStore.load(id)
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
      const meta = this.deps.getLiveSession(id)?.meta ?? this.deps.getStoredMeta(id)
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
  async ensureAnchorsLoaded(id: string): Promise<TurnAnchorEntry[]> {
    const existing = (await this.deps.turnAnchorStore.load(id)) ?? []
    if (existing.length > 0) return existing
    // Empty sidecar — backfill from disk. readTurnAnchorsFromDisk returns
    // success-turn last-frames; if the transcript is also empty/missing
    // (no completed turns yet), this returns [] and we skip the write (a
    // concurrent turn could still append later). Use `merge` (not `save`)
    // so a pump append that landed between our load and write is preserved
    // rather than clobbered.
    const backfilled = await readTurnAnchorsFromDisk(id)
    if (backfilled.length > 0) {
      await this.deps.turnAnchorStore.merge(id, backfilled)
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
    const live = this.deps.getLiveSession(id)
    const meta = live ? live.meta : this.deps.getStoredMeta(id)
    const providerName = (live?.meta.provider ?? meta?.provider ?? this.deps.defaultProvider())
    const provider = this.deps.providers.get(providerName)
    const uuidToMessage = new Map<string, unknown>()
    if (provider?.readHistoryEntries) {
      try {
        const entries = await provider.readHistoryEntries(id)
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
}
