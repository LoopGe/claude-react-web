// Pure disk-seed reconstruction helpers for the session transcript.
// Extracted from session-transcript.ts: these functions only reshape a disk /
// sidecar seed and hold no coordinator state, so resume/fork/cut paths and the
// coordinator can share them without depending on the live transcript state
// machine.

import { readFile } from 'node:fs/promises'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { isEmptyResultFrame } from '../shared/results.js'
import { taskNotificationToolUseId } from '../shared/user-frames.js'
import { isImageRefBlock } from '../shared/image-attachment.js'
import type { ResultFrameEntry } from './result-frame-store.js'
import type { HydrateRow } from './transcript-store.js'
import { recoverImageRefBlocks } from './history-reader.js'
import {
  backgroundSubagentLaunches,
  buildTaskNotificationFrame,
  parseSubagentCompletion,
  STOPPED_SUBAGENT_COMPLETION,
  subagentTranscriptPath,
} from './subagent-watcher.js'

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
