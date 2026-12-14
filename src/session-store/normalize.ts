import type { Block, PastedImage, SdkMessage } from '../types'
import type {
  ActiveSubagent,
  ActiveWorktree,
  PlanStatus,
  SkillRecord,
  SubagentChildCall,
  TranscriptItem,
  WorkflowChildAgent,
  WorkflowPhaseMeta,
  WorkflowRecord,
} from './types'
import { PLAN_PROPOSAL_TOOL_NAMES, SUBAGENT_TOOL_NAMES, SKILL_TOOL_NAME, LEGACY_ENTER_PLAN_TOOL_NAMES, WORKFLOW_TOOL_NAME, ENTER_WORKTREE_TOOL_NAME, EXIT_WORKTREE_TOOL_NAME } from '../constants/toolNames'
import { randomId } from '../utils/uuid'
import { extractMessagePlainText, extractMessageSearchSegments } from '../search'
import { countMessageSearchMatches, type MessageSearchSegment } from '../../shared/search/segments.js'
import { parseWorkflowMeta, scriptPathBasename } from './workflow-meta'
import { isEmptyResultFrame } from '../../shared/results.js'
import { isFileBlock } from '../../shared/attachments.js'
import { isImageRefBlock, type ImageRefBlock } from '../../shared/image-attachment'
import {
  isHumanUserMessage,
  isTaskNotificationUserMessage,
  normalizeTaskStatus,
  parseTaskNotificationInjection,
  type TaskNotificationStatus,
  userMessageHasToolResult,
  userMessageOriginKind,
} from '../../shared/user-frames.js'
import {
  isLocalCommandLogUserMessage,
  shouldHideByDefault,
} from '../../shared/message-visibility.js'

export { isLocalCommandLogUserMessage, shouldHideByDefault }

// Re-exported: message-list consumers classify user frames through this
// module. The single implementation lives in shared/user-frames.ts.
export { isTaskNotificationUserMessage, userMessageHasToolResult }
export type { TaskNotificationStatus }
/** Subtypes the server persists for `system` frames (server/history-reader.ts
 *  KEEP_SYSTEM_SUBTYPES). Other system frames (init, …) are broadcast live but
 *  never written to disk, so they can't anchor a history page. */
const PERSISTED_SYSTEM_SUBTYPES = new Set(['error', 'compact_boundary', 'api_retry'])

/** Best-effort wall-clock time of a message for ordering comparisons:
 *  `receivedAt` (stamped by the live pump on ring frames and by the
 *  history-reader on disk-restored frames) else the ISO `timestamp` else
 *  null. Frames without any comparable time are transparent to the merge's
 *  time partition and to repairChronology — they ride their neighbours. */
export function msgTime(m: unknown): number | null {
  const o = m as { receivedAt?: unknown; timestamp?: unknown } | null | undefined
  if (!o) return null
  if (typeof o.receivedAt === 'number' && Number.isFinite(o.receivedAt)) return o.receivedAt
  if (typeof o.timestamp === 'string') {
    const t = Date.parse(o.timestamp)
    if (Number.isFinite(t)) return t
  }
  return null
}

/** True when this message is a SAFE front-trim boundary — i.e. it is
 *  guaranteed to exist on disk AND is not a plain top-level user prompt.
 *
 *  trimFront FORCES the chosen frame to become items[0], and items[0] is what
 *  loadOlder()'s first page anchors `beforeUuid` on. If that uuid isn't on disk
 *  the server falls back to the newest page and reverse-paging silently stalls.
 *  A predicate that accepts ALL system subtypes (the server only persists
 *  error/compact_boundary/api_retry) or all parent_tool_use_id != null user
 *  frames (subagent-internal sidechain frames, which the server drops as
 *  isSidechain) is too loose for this: it would let a non-persisted frame or a
 *  sidechain frame become items[0], breaking the paging anchor.
 *
 *  We accept only: main-thread assistant frames (parent_tool_use_id == null —
 *  sidechain assistant frames carry a non-null parent and are dropped from
 *  disk) and the three persisted system subtypes. Both carry SDK-native uuids
 *  that match disk, and neither is a plain user prompt (so countPromptOverlap's
 *  leading-prompt run stays empty → no duplicate-prompt resurfacing). Every
 *  real turn ends with a main-thread assistant frame, so a boundary always
 *  exists within the recent tail. */
export function isTrimBoundary(msg: SdkMessage): boolean {
  if (msg.type === 'assistant' && msg.parent_tool_use_id == null) return true
  if (msg.type === 'system' && PERSISTED_SYSTEM_SUBTYPES.has(msg.subtype as string)) return true
  return false
}

const searchSegmentsByMessage = new WeakMap<SdkMessage, readonly MessageSearchSegment[]>()

function cachedMessageSearchSegments(msg: SdkMessage): readonly MessageSearchSegment[] {
  const cached = searchSegmentsByMessage.get(msg)
  if (cached !== undefined) return cached
  const extracted = extractMessageSearchSegments(msg)
  searchSegmentsByMessage.set(msg, extracted)
  return extracted
}

/** Search gates share one lazy projection per immutable message. This is
 * independent of TranscriptItem.plainText: neither projection forces the
 * other, and repeated queries do not rebuild Markdown or tool diff text. */
export function countCachedMessageSearchMatches(msg: SdkMessage, query: string): number {
  return countMessageSearchMatches(cachedMessageSearchSegments(msg), query)
}

export function toTranscriptItem(msg: SdkMessage): TranscriptItem | null {
  if (msg.type === 'stream_event') return null
  // `api_retry` is a TRANSIENT rate-limit-retry indicator routed to
  // `mirror.apiRetry` (see reducer applyMessage) — it never becomes a
  // TranscriptItem, keeping items/messages/IDB append-only.
  if (msg.type === 'system' && msg.subtype === 'api_retry') return null
  // `thinking_tokens` is the same kind of transient progress signal: a live
  // thinking-token estimate routed to `mirror.thinkingTokens` (the
  // WorkingBubble slot). The server never puts it in the ring, but a stale
  // frame could still ride an out-of-order WS delivery — route, don't item.
  if (msg.type === 'system' && msg.subtype === 'thinking_tokens') return null
  // `tool_progress` is a per-tool liveness ping with no renderable content.
  // The server drops it in the pump; keep the client side defensive so a
  // frame that slips through (older server, replay cache) never renders.
  if (msg.type === 'tool_progress') return null
  // Empty `result` frames (SDK 0.3.274 queued background-task completions, plus
  // the spawn/restart warm-up) are not real turns — suppress their footer so a
  // batch of completions can't paint one "ok" row each. The reducer's turn-end
  // sweep still runs (applyMessage's result branch is independent of this), so
  // liveTurn/placeholders/thinking state is unaffected. Not persisted to IDB
  // either, since updateTranscriptMirror is the only append path.
  if (isEmptyResultFrame(msg)) return null

  const hiddenByDefault = shouldHideByDefault(msg)
  const id = typeof msg.uuid === 'string'
    ? msg.uuid
    : `${msg.type}:${msg.subtype ?? 'plain'}:${randomId()}`

  // LAZY `plainText`. It used to be computed here, for every message, as
  // `extractMessagePlainText(msg)` — a full unified (remark) parse per text
  // block. Measured on real corpora: 0.12 ms for a short user prompt, 0.94 ms
  // for a ~40-line assistant reply, 19.3 ms for a ~500-line code-heavy one.
  // `toTranscriptItem` runs once per durable message on ingest
  // (updateTranscriptMirror) AND once per message of every REST page
  // (windowPage), so a 200-message history page cost ~0.5 s of synchronous
  // main-thread work — up to 3.8 s when the page is code-dense — inside a
  // single dispatch.
  //
  // Nobody reads the value until in-session search runs (Chat.tsx's match
  // counter, MessageList's fold/hit gating — all already gated on an active
  // query) or a prompt-signature dedup scans a user prompt. So compute it on
  // first read and memoise; the type is unchanged (`string | null`), and the
  // getter is enumerable so anything that enumerates the item still sees it.
  //
  // KNOWN SPREAD SURFACE: the reducer rewrites USER items with object spreads
  // — applyOptimisticUserMessage (`{ ...item, sending: true }`), then
  // applyMessageSteered / applyMessageConsumed (`{ ...item, msg: nextMsg, ... }`).
  // `{ ...item }` evaluates an enumerable getter and copies the result as a
  // plain data property, so those user items DO pay the extraction at rewrite
  // time and the copy freezes the value it read. That is acceptable today:
  //   • only user prompts are ever spread, and those are the cheap end of the
  //     corpus (~0.12 ms), while the expensive assistant/tool bodies — the
  //     reason this getter exists — are never spread and stay lazy;
  //   • the rewrite paths only ADD timestamp stamps (consumedAt / injectedAt /
  //     requeuedAt) and never change content, so the frozen value stays true.
  // If a future path rewrites content on a spread, the copy must re-derive —
  // either drop the spread (assign the fields explicitly) or re-run the
  // extraction for the new `msg`. countPromptOverlap additionally gates on
  // message type BEFORE reading this getter, for the same reason.
  let plainTextMemo: string | null | undefined

  const item: TranscriptItem = {
    id,
    msg,
    get plainText(): string | null {
      if (plainTextMemo === undefined) {
        plainTextMemo = extractMessagePlainText(msg)
      }
      return plainTextMemo
    },
    // The marker is the SOLE authority: the server stamps isCompactSummary
    // on the live summary frame at ingestion (pump), and disk frames carry
    // it natively. Position proves nothing — the old boundary-adjacency
    // heuristic mislabeled the next real user message whenever the summary
    // frame was absent (agent note 2026-11-19-user-frame-origin-identity).
    isCompactSummary: msg.isCompactSummary === true,
    hiddenByDefault,
    // Server-stamped wall-clock time (see SdkMessage.receivedAt). Undefined
    // for disk-restored history — the header hides the timestamp then.
    receivedAt: typeof msg.receivedAt === 'number' ? msg.receivedAt : undefined,
    deliveryStatus: deriveDeliveryStatus(msg),
  }

  return item
}

/** Classify a top-level user message's queue-delivery state from its
 *  server timestamps. See TranscriptItem.deliveryStatus for the contract.
 *
 *  Only top-level user turns (parent_tool_use_id == null) are classified.
 *  Content exclusions (mirroring the server's countQueuedUserTurns and the
 *  pump's echo drop-filter): user frames carrying a tool_result block —
 *  SDK 0.3.143 delivers MAIN-THREAD tool_results with a NULL parent, so
 *  the parent check alone miscounts every tool_result as a queued prompt —
 *  and `<task-notification>` harness injections (null-parent text frames
 *  fed to the model, never host input). Neither ever sits in the input
 *  queue, so both get undefined. A user message with no `receivedAt`
 *  (disk-restored history, or an optimistic local insert that hasn't been
 *  server-echoed) also returns undefined: we have no server-side queue
 *  signal to show. */
function deriveDeliveryStatus(msg: SdkMessage): 'queued' | 'consumed' | 'injecting' | 'injected' | undefined {
  if (msg.type !== 'user') return undefined
  if (msg.isCompactSummary === true) return undefined
  if (msg.parent_tool_use_id != null) return undefined
  if (userMessageHasToolResult(msg)) return undefined
  if (isTaskNotificationUserMessage(msg)) return undefined
  // Steered branch (spec §10): once requeued the message is an ordinary
  // queued prompt again — fall through to the queued/consumed derivation so
  // its chip follows the normal flow.
  if (typeof (msg as { requeuedAt?: number }).requeuedAt !== 'number') {
    if (typeof (msg as { injectedAt?: number }).injectedAt === 'number') return 'injected'
    if (typeof (msg as { steeredAt?: number }).steeredAt === 'number') return 'injecting'
  }
  if (typeof msg.consumedAt === 'number') return 'consumed'
  // Only call it "queued" once the server has acknowledged it (receivedAt).
  // Without that, an optimistic placeholder would flash a "queued" badge
  // before the server has even seen it.
  if (typeof msg.receivedAt === 'number') return 'queued'
  return undefined
}

/** Number of top-level user turns currently sitting in the input queue —
 *  server-acknowledged but not yet consumed by the SDK. Drives the Composer's
 *  interrupt affordance: when this is > 0, "Stop" also withdraws the queued
 *  messages (interrupt with cancelQueued), so the tooltip can say so. */
export function countQueuedUserTurns(messages: readonly SdkMessage[]): number {
  let n = 0
  // 'injecting' counts too: Stop + cancelQueued withdraws steer pending the
  // same way it withdraws queued turns, so the Composer's affordance count
  // must include them.
  for (const m of messages) {
    const s = deriveDeliveryStatus(m)
    if (s === 'queued' || s === 'injecting') n++
  }
  return n
}

/** uuids an incoming frame retracts from the transcript:
 *    - an assistant frame's `supersedes` — the CLI's mid-turn refusal
 *      replacement streamed before the end-of-turn audit;
 *    - a `system/model_refusal_fallback` frame's `retracted_message_uuids` —
 *      the canonical end-of-turn audit.
 *
 *  Shared by `applyMessage` (live / replay path) and `windowPage`'s older run
 *  (prepended frames bypass `applyMessage`), so the two cannot drift. */
export function retractedUuidsOf(msg: SdkMessage): string[] {
  const supersedes = msg.type === 'assistant'
    ? (msg as { supersedes?: unknown }).supersedes
    : undefined
  const retracted = msg.type === 'system' &&
    (msg as { subtype?: string }).subtype === 'model_refusal_fallback'
    ? (msg as { retracted_message_uuids?: unknown }).retracted_message_uuids
    : undefined
  return [...(Array.isArray(supersedes) ? supersedes : []), ...(Array.isArray(retracted) ? retracted : [])]
    .filter((u): u is string => typeof u === 'string' && u.length > 0)
}

/** Attachment fidelity used by same-uuid replay merging. A structured
 * FileBlock is richer than the model-facing handle text and must never be
 * replaced by that lower-fidelity projection. */
export function hasStructuredUserFiles(msg: SdkMessage): boolean {
  if (msg.type !== 'user') return false
  const content = msg.message?.content
  return Array.isArray(content) && content.some((block) => isFileBlock(block))
}

/** Content signature of a TOP-LEVEL user prompt, used to dedup the same
 *  logical prompt across the uuid boundary between the in-memory ring and
 *  the on-disk transcript.
 *
 *  Why this exists: the server mints a fresh `randomUUID()` for every user
 *  prompt it broadcasts/stores (session-manager.ts), while the pump DROPS
 *  the SDK's echoed copy (session-pump.ts). So the in-memory prompt carries
 *  a server uuid and the on-disk copy of the *same* prompt carries the SDK's
 *  uuid — uuid dedup can never connect them. When scroll-up paging re-reads
 *  those leading prompts from disk, we fall back to matching their content.
 *
 *  Returns null for anything that ISN'T a top-level user prompt (assistant,
 *  system, tool_result-bearing user frames) — those have disk-stable uuids
 *  and are deduped by uuid, and a null here also marks the end of the
 *  contiguous leading-prompt run the caller scans. */
export function topLevelUserPromptSignature(
  msg: SdkMessage,
  cachedPlainText?: string | null,
): string | null {
  if (msg.type !== 'user') return null
  if (msg.parent_tool_use_id != null) return null
  // `cachedPlainText` is a LIVE parameter here (unlike the legacy shim removed
  // from `toTranscriptItem`): the reducer's splitReplayAgainstCache path
  // passes the cached TranscriptItem's already-computed `plainText` for every
  // item it scans (reducer.ts), so the full unified markdown pipeline isn't
  // re-run O(items) times per group switch (~300-400ms on a 700-message
  // transcript). The value is byte-identical to what extractMessagePlainText
  // would produce, so dedup semantics are unchanged. `undefined` is the only
  // value that falls through to a live recompute; `null` means "no
  // extractable text" and maps to the empty-string signature.
  if (cachedPlainText !== undefined) return cachedPlainText ?? ''
  // Empty string (image-only prompt with no text) is a valid signature: the
  // on-disk copy of the same prompt also extracts to '', so they still match.
  return extractMessagePlainText(msg) ?? ''
}

// userMessageHasToolResult / isTaskNotificationUserMessage moved to
// shared/user-frames.ts — the server's history readers and pump classify
// user frames identically, and the mirrors had already drifted once (the
// missing tool_result guard fed the phantom queuedInputs miscount).

// The <task-notification> injection predicate and its regex live in
// shared/user-frames.ts alongside userMessageHasToolResult — one
// classification for both wire directions.

/** The task-notification XML parser (`extractXmlTag` / `normalizeTaskStatus` /
 *  `parseTaskNotificationInjection`) and `TaskNotificationStatus` live in
 *  shared/user-frames.ts — one grammar for the server's fold and the client's
 *  render path, so the two cannot drift. Re-exported above so existing
 *  consumers keep importing from this module. */

/** A parsed task-notification completion signal, matchable back to the
 *  originating Agent subagent via `toolUseId`.
 *
 *  `result` is the subagent's returned output when the harness XML or native
 *  system frame carries it inline; older SDK system frames keep the body in
 *  `output_file`. `summary` is the human-readable one-liner all paths carry.
 *  Callers that merge the completion into a SubagentCard should prefer
 *  `result` and fall back to `summary` so every path surfaces something. */
export interface ParsedTaskNotification {
  toolUseId: string
  status: TaskNotificationStatus
  summary?: string
  result?: string
}

/** Parse a task-notification completion signal into a matchable record.
 *
 *  Two wire shapes, both carrying the originating Agent `tool_use_id`:
 *    - harness user-role XML: a top-level `user` message whose leading text
 *      is `<task-notification>…</task-notification>` with `<tool-use-id>`,
 *      `<status>`, `<summary>`, `<result>` child elements (tool-use-id always
 *      present on this path).
 *    - SDK system frame: `system` + `subtype: 'task_notification'` with
 *      structured `tool_use_id?` (OPTIONAL), `status`, `summary` fields.
 *
 *  Returns null when there is no matchable `tool_use_id` — notably the SDK
 *  system frame when its optional `tool_use_id` field is absent (only the
 *  opaque `task_id` is available then, which can't route to a record). The
 *  XML path always carries `<tool-use-id>`, so it is the reliable completion
 *  signal; the system frame is a best-effort supplement. */
export function parseTaskNotification(msg: SdkMessage): ParsedTaskNotification | null {
  if (msg.type === 'system' && (msg as { subtype?: unknown }).subtype === 'task_notification') {
    const m = msg as { tool_use_id?: unknown; status?: unknown; summary?: unknown; result?: unknown }
    if (typeof m.tool_use_id !== 'string') return null
    return {
      toolUseId: m.tool_use_id,
      status: normalizeTaskStatus(typeof m.status === 'string' ? m.status : undefined),
      summary: typeof m.summary === 'string' ? m.summary : undefined,
      result: typeof m.result === 'string' ? m.result : undefined,
    }
  }
  const inj = parseTaskNotificationInjection(msg as Parameters<typeof parseTaskNotificationInjection>[0])
  if (!inj) return null
  return { toolUseId: inj.toolUseId, status: inj.status, summary: inj.summary, result: inj.result }
}

// The human-frame classification lives in shared/user-frames.ts (one
// implementation for the client's render gates and the server's task-staleness
// fold); re-exported so existing client import paths keep working.
export { isHumanUserMessage, userMessageOriginKind }

export function getBlocks(msg: SdkMessage): Block[] {
  const content = msg.message?.content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  return content as Block[]
}

/** Pull the tool_use id off a Block defensively.  The SDK's normalised
 *  shape and our internal post-processed shape disagree on the field
 *  name — `tool_use_id` (assistant block in our normalised form) vs.
 *  `id` (raw SDK block).  Centralising the lookup means a future SDK
 *  shape drift only needs to be fixed here, not in every walker. */
export function extractToolUseId(block: Block): string | undefined {
  const blockAny = block as { id?: unknown; tool_use_id?: unknown }
  if (typeof blockAny.tool_use_id === 'string') return blockAny.tool_use_id
  if (typeof blockAny.id === 'string') return blockAny.id
  return undefined
}

export function getPlanToolUseIds(msg: SdkMessage): string[] {
  if (msg.type !== 'assistant') return []
  const ids: string[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use' || !PLAN_PROPOSAL_TOOL_NAMES.has(block.name ?? '')) continue
    const id = extractToolUseId(block)
    if (id) ids.push(id)
  }
  return ids
}

/** Scan an assistant message for retired EnterPlanMode tool_use ids.
 *
 *  New sessions never emit it (planning is not a session state), but
 *  historical transcripts do. It has NO lifecycle map (it renders as a
 *  stateless inline marker and its tool_result is consumed by nothing), yet
 *  the old stream emitted a tool_result for it, which would otherwise fall
 *  through to a standalone orphan bubble. MessageList collects these ids to
 *  fold them into the result-consumed predicate, suppressing that duplicate
 *  bubble. */
export function getEnterPlanToolUseIds(msg: SdkMessage): string[] {
  if (msg.type !== 'assistant') return []
  const ids: string[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use' || !LEGACY_ENTER_PLAN_TOOL_NAMES.has(block.name ?? '')) continue
    const id = extractToolUseId(block)
    if (id) ids.push(id)
  }
  return ids
}

/** Pick the description used to auto-generate a session title: prefer the
 *  user's typed text, fall back to the composed (preamble + text) message
 *  (image-only first turns have empty typed text), then trim and truncate
 *  so the title-generation LLM call stays cheap. */
export function autoTitleDescription(text: string, full: string): string {
  const src = text.trim() || full
  return src.trim().slice(0, 300)
}

/** The title request's image blocks: one per published draft image. Uses the
 *  same `{ type: 'image', attachment }` wire shape as the message body, so
 *  the title route's `isImageRefBlock` gate accepts exactly what the client
 *  sends. Legacy draft images with only inline base64 have no store ref and
 *  are omitted. */
export function autoTitleImages(images: readonly PastedImage[]): ImageRefBlock[] {
  return images.flatMap((img) => (img.attachment ? [{ type: 'image' as const, attachment: img.attachment }] : []))
}

/** The manual-regenerate title input: the most recent human-typed turns
 *  (bounded by turn COUNT, not raw frames — one CLI turn expands into many
 *  assistant/tool frames, so a fixed raw-message window routinely misses the
 *  latest prompt), joined chronologically and truncated, plus the newest
 *  durable image ref found among them. An image-only tail consumes the cap
 *  and still supplies its image, so regeneration can name it without walking
 *  back to stale opening context. The title route caps images at one. */
export function titleRegenerationInput(
  messages: readonly SdkMessage[],
  maxChars = 600,
  maxMessages = 5,
): { description: string; images: ImageRefBlock[] } {
  const parts: string[] = []
  let images: ImageRefBlock[] = []
  let humanSeen = 0
  for (let i = messages.length - 1; i >= 0 && humanSeen < maxMessages; i--) {
    const msg = messages[i]
    if (!isHumanUserMessage(msg)) continue
    humanSeen++
    // For a human message the signature IS the extracted plain text.
    const text = topLevelUserPromptSignature(msg)?.trim()
    if (text) parts.unshift(text)
    if (images.length === 0) {
      for (const block of getBlocks(msg)) {
        if (isImageRefBlock(block)) {
          images = [block]
          break
        }
      }
    }
  }
  const joined = parts.join(' ').trim()
  return {
    description: joined.length > maxChars ? joined.slice(0, maxChars) : joined,
    images,
  }
}

// `computeWaiting` / `computeTurnActive` / `countTaskActivity` moved to
// turn-status.ts (the turn-status owner — see the reducer-state-owners
// design). Re-exported here so existing importers (`./normalize`) keep
// resolving without a per-file edit.
export { computeWaiting, computeTurnActive, countTaskActivity } from './turn-status'

// `hasTranscriptBackground` lives in sidechain-index.ts (it is a sidechain-
// lifecycle predicate reading Subagent status). Importers bring it directly
// from `./sidechain-index` — there is no re-export here, so the
// normalize ↔ sidechain-index dependency stays one-directional.

export function getSubagentStarts(msg: SdkMessage): ActiveSubagent[] {
  if (msg.type !== 'assistant') return []
  const out: ActiveSubagent[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use' || !SUBAGENT_TOOL_NAMES.has(block.name ?? '')) continue
    const id = extractToolUseId(block)
    if (!id) continue
    const input = block.input as Record<string, unknown> | undefined
    const label =
      (typeof input?.description === 'string' && input.description) ||
      (typeof input?.prompt === 'string' && truncate(input.prompt, 80)) ||
      'Subagent'
    const prompt = typeof input?.prompt === 'string' ? input.prompt : undefined
    out.push({ toolUseId: id, label, prompt, status: 'running', toolCount: 0, childToolCalls: [] })
  }
  return out
}

/** Shorten a filesystem path for a one-line preview: keep the last two
 *  segments so the row reads `hooks/useScheduledSends.ts` instead of the full
 *  `D:\codes\claude-react-web\src\hooks\useScheduledSends.ts`. Two segments
 *  (not just the basename) keep same-named files distinguishable — `hooks/
 *  index.ts` vs `routes/index.ts`. Paths already short enough are returned
 *  unchanged, and separators are normalised to `/` so Windows paths read the
 *  same as POSIX ones. */
function shortenPathForPreview(raw: string): string {
  const normalised = raw.replace(/\\/g, '/')
  const segments = normalised.split('/').filter(Boolean)
  if (segments.length <= 2) return normalised
  return segments.slice(-2).join('/')
}

/** True when a picked value looks like a filesystem path rather than prose or
 *  a shell command — used to decide whether to shorten it. Requires a
 *  separator and no whitespace (a command like `ls src/hooks` has spaces and
 *  must keep its full form). */
function looksLikePath(value: string): boolean {
  return !/\s/.test(value) && /[/\\]/.test(value)
}

/** The one input field that stands for what a tool_use call is *about*, plus
 *  whether it reads as a filesystem path (callers shorten those differently
 *  from prose). */
export interface ToolArg {
  kind: 'path' | 'literal'
  /** Trimmed; `literal` values also have their whitespace runs collapsed. */
  value: string
}

/** Pick the field that identifies a tool call's target, best-effort per tool
 *  shape (command / file_path / pattern / url / query), falling back to the
 *  first stringy input value, then null. Defensive because the SDK input
 *  schema varies per tool.
 *
 *  This is the single definition of "which field is the target". Two very
 *  different renderings consume it — SubagentCard's child rows via
 *  `subagentChildArgSummary` (80 chars, last two path segments) and
 *  ToolGroupCard's folded header via `toolTargetLabel` (28 chars, basename
 *  only, per-tool quoting) — and they must not drift on WHICH field they
 *  read, only on how they shorten it. `description` precedes `prompt` to
 *  match the label ladder in getSubagentStarts, so a nested Agent row and its
 *  own card read the same string instead of diverging. */
export function pickToolArg(input: unknown): ToolArg | null {
  const obj = (input && typeof input === 'object') ? input as Record<string, unknown> : undefined
  if (!obj) return null
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return undefined
  }
  const pathArg = pick('file_path', 'path', 'notebook_path')
  if (pathArg) return { kind: 'path', value: pathArg }
  // Known non-path shapes: a URL's host and a Grep pattern's leading segments
  // are meaningful, so path-shortening them ("https://example.com/a/b/c" →
  // "b/c", "src/.*\.tsx" → ".*\.tsx") destroys the informative part.
  const literal =
    pick('command', 'cmd') ||          // Bash
    pick('pattern') ||                 // Grep / Glob
    pick('url') ||                     // WebFetch
    pick('query', 'description', 'prompt') // WebSearch / Task / Agent
  if (literal) return { kind: 'literal', value: literal.replace(/\s+/g, ' ') }
  // Last resort: first stringy value on an unknown key. Only THIS path gets
  // the path sniff — an unrecognised key holding a bare path benefits from
  // shortening, and we have no shape information to say otherwise.
  let fallback: string | undefined
  for (const v of Object.values(obj)) {
    if (typeof v === 'string' && v.trim()) { fallback = v.trim(); break }
  }
  if (!fallback) return null
  const collapsed = fallback.replace(/\s+/g, ' ')
  return { kind: looksLikePath(collapsed) ? 'path' : 'literal', value: collapsed }
}

/** Build a short one-line argument preview for a subagent's internal tool
 *  call, so SubagentCard's child row can show "Bash · ls server/auth" rather
 *  than just the tool name.
 *
 *  Path-valued args are shortened to their last two segments — an absolute
 *  repo path is mostly redundant prefix and pushed the informative tail out of
 *  the row's ellipsis. Commands, patterns, URLs and prose keep their full text
 *  (trimmed to the length cap). */
export function subagentChildArgSummary(input: unknown): string {
  const arg = pickToolArg(input)
  if (!arg) return ''
  return truncate(arg.kind === 'path' ? shortenPathForPreview(arg.value) : arg.value, 80)
}

/** Extract the GENERIC internal tool_use calls a subagent ran, from an
 *  assistant frame whose `parent_tool_use_id` is the subagent's id. Unlike
 *  `getWorkflowChildStarts` (which returns only subagent-shaped children for
 *  the phase tree), this returns EVERY tool_use block (Bash/Read/Grep/Edit/…)
 *  — the subagent's actual work — so SubagentCard can list it.
 *
 *  Returns `{ parentId, children }`; `parentId` is the message's own
 *  `parent_tool_use_id` (the subagent id), empty when the frame isn't a
 *  subagent child. Each child seeds a `running` SubagentChildCall; the reducer
 *  flips it on the matching tool_result. */
export function getSubagentChildStarts(
  msg: SdkMessage,
): { parentId: string; children: SubagentChildCall[] } {
  if (msg.type !== 'assistant') return { parentId: '', children: [] }
  const parentId = typeof msg.parent_tool_use_id === 'string' ? msg.parent_tool_use_id : ''
  if (!parentId) return { parentId: '', children: [] }
  const children: SubagentChildCall[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use') continue
    const name = block.name
    if (!name) continue
    const id = extractToolUseId(block)
    if (!id) continue
    children.push({
      toolUseId: id,
      toolName: name,
      argSummary: subagentChildArgSummary(block.input),
      status: 'running',
      startedAt: undefined,
      endedAt: undefined,
      result: undefined,
    })
  }
  return { parentId, children }
}

// `ActiveWorktree` is now DEFINED in `types.ts` (moved to break the type-only
// `types ↔ normalize` import cycle — `types.ts` no longer imports from this
// module). Re-exported here so existing importers (`selectors.ts` imports
// `type ActiveWorktree` from `./normalize`) keep resolving without a churn-
// inducing extra-file edit; the canonical definition lives in `./types`.
export type { ActiveWorktree }

/** Fold a transcript's EnterWorktree/ExitWorktree tool_use calls into the
 *  "currently isolated in a worktree" state. Enter sets the active worktree,
 *  a later Exit clears it; repeated Enters keep the most recent unmatched
 *  one. Returns null when no Enter is still open. */
export function getActiveWorktree(messages: readonly SdkMessage[]): ActiveWorktree | null {
  let active: ActiveWorktree | null = null
  for (const msg of messages) {
    if (msg.type !== 'assistant') continue
    for (const block of getBlocks(msg)) {
      const toolName = block.name
      if (toolName === ENTER_WORKTREE_TOOL_NAME) {
        const input = block.input as Record<string, unknown> | undefined
        const rawName = typeof input?.name === 'string' && input.name ? input.name : null
        const rawPath = typeof input?.path === 'string' && input.path ? input.path : null
        const name =
          rawName ??
          (rawPath ? rawPath.split(/[/\\]/).filter(Boolean).pop() ?? null : null) ??
          'worktree'
        active = { name, enterMsgId: msg.uuid ?? '' }
      } else if (toolName === EXIT_WORKTREE_TOOL_NAME) {
        active = null
      }
    }
  }
  return active
}

/** True when `msg` carries a block that `getActiveWorktree` would act on — the
 *  exact same predicate (assistant frames only, any block whose `name` is the
 *  Enter or Exit tool), so the two can never disagree about which messages
 *  matter. */
export function messageTouchesWorktree(msg: SdkMessage): boolean {
  if (msg.type !== 'assistant') return false
  for (const block of getBlocks(msg)) {
    const toolName = block.name
    if (toolName === ENTER_WORKTREE_TOOL_NAME || toolName === EXIT_WORKTREE_TOOL_NAME) return true
  }
  return false
}

/** Structural equality for the two-field ActiveWorktree (null-safe). */
export function sameActiveWorktree(a: ActiveWorktree | null, b: ActiveWorktree | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.name === b.name && a.enterMsgId === b.enterMsgId
}

/** One step of the `getActiveWorktree` fold: the state after appending `msg`
 *  to a transcript whose state was `prev`.
 *
 *  The fold is last-writer-wins — every Enter/Exit block overwrites the state
 *  outright — so a message that carries at least one worktree block decides
 *  the result on its own (`getActiveWorktree([msg])`, the reference applied to
 *  that message alone), and any other message leaves `prev` untouched. That
 *  is exactly `getActiveWorktree([...messages, msg])` given
 *  `prev === getActiveWorktree(messages)`, at O(blocks of msg) instead of
 *  O(transcript). The reducer's append path uses it to keep
 *  `ServerMirror.activeWorktree` current without rescanning; every other path
 *  that mutates `messages` (prepend, trim, evict, reorder, replace) rescans
 *  with `recomputeActiveWorktree`.
 *
 *  Returns `prev` itself when the value is structurally unchanged, so the
 *  mirror field (and the chip that renders it) keeps a stable identity. */
export function foldActiveWorktree(prev: ActiveWorktree | null, msg: SdkMessage): ActiveWorktree | null {
  if (!messageTouchesWorktree(msg)) return prev
  const next = getActiveWorktree([msg])
  return sameActiveWorktree(prev, next) ? prev : next
}

/** Full-scan recompute for the non-append paths, reusing `prev`'s identity
 *  when the value did not change. */
export function recomputeActiveWorktree(
  prev: ActiveWorktree | null,
  messages: readonly SdkMessage[],
): ActiveWorktree | null {
  const next = getActiveWorktree(messages)
  return sameActiveWorktree(prev, next) ? prev : next
}

/** Split a raw `input.skill` value into its namespace prefix and bare name.
 *
 *  Plugin-qualified skills arrive as `plugin:skill`
 *  (`superpowers:brainstorming`); project/user skills arrive bare
 *  (`code-review`). Only the FIRST colon separates — a name containing further
 *  colons keeps them. Shared by the record builder and the card so the chip
 *  and the title can't disagree about where the prefix ends. */
export function splitSkillName(raw: string): { namespace: string; name: string } {
  const colon = raw.indexOf(':')
  if (colon <= 0) return { namespace: '', name: raw }
  return { namespace: raw.slice(0, colon), name: raw.slice(colon + 1) }
}

/** Extract the Skill tool_use starts from an assistant message — the Skill
 *  analogue of `getSubagentStarts` / `getWorkflowStarts`.
 *
 *  Deliberately does NOT filter on `parent_tool_use_id`: a subagent (or a
 *  forked skill) can itself call a Skill, and such a call is a sidechain
 *  parent for its own fork just like a top-level one. The reducer keys records
 *  by tool_use id, so nesting needs no special case.
 *
 *  `input.skill` is the documented field; `input.name` is accepted as a
 *  fallback because the SDK's tool schema has drifted on this before (the
 *  existing Skill card already reads both). A block with neither yields no
 *  record — the card falls back to its raw-JSON rendering, unchanged. */
export function getSkillStarts(msg: SdkMessage): SkillRecord[] {
  if (msg.type !== 'assistant') return []
  const out: SkillRecord[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use' || block.name !== SKILL_TOOL_NAME) continue
    const id = extractToolUseId(block)
    if (!id) continue
    const input = block.input as Record<string, unknown> | undefined
    const raw =
      typeof input?.skill === 'string' && input.skill.trim() ? input.skill.trim()
      : typeof input?.name === 'string' && input.name.trim() ? input.name.trim()
      : null
    if (!raw) continue
    const args = typeof input?.args === 'string' ? input.args.trim() : ''
    const { namespace, name } = splitSkillName(raw)
    out.push({
      toolUseId: id,
      rawName: raw,
      name,
      namespace,
      ...(args ? { args } : {}),
      status: 'running',
      childCalls: [],
    })
  }
  return out
}

/** Extract the Workflow tool_use starts from an assistant message — the
 *  Workflow analogue of `getSubagentStarts`. Returns one entry per
 *  Workflow tool_use block, carrying the parsed declared phases (from the
 *  `meta` literal inside `input.script`) and a human label.
 *
 *  The SDK `WorkflowInput` has no `meta` field — `meta` lives inside the
 *  `script` string as `export const meta = { name, description, phases }`.
 *  So we parse the script source the model emitted (the tool_use `input` is
 *  exactly that) to recover `name` + `phases`. Parsing is safe (no eval) and
 *  non-fatal: a malformed/absent meta yields an empty `phases` array and the
 *  label falls through to the next source. The overlay then collapses to a
 *  flat "(ungrouped)" bucket — same as before, but now actually achievable
 *  for well-formed scripts.
 *
 *  Every `input` access is defensive because the SDK schema drifts. */
export function getWorkflowStarts(msg: SdkMessage): WorkflowRecord[] {
  if (msg.type !== 'assistant') return []
  const out: WorkflowRecord[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use' || block.name !== WORKFLOW_TOOL_NAME) continue
    const id = extractToolUseId(block)
    if (!id) continue
    const input = block.input as Record<string, unknown> | undefined
    const script = typeof input?.script === 'string' ? input.script : undefined
    const parsed = script ? parseWorkflowMeta(script) : undefined
    const phases: WorkflowPhaseMeta[] = parsed?.phases ?? []
    // Label ladder, most-informative first:
    //   parsed meta.name  → input.name (named workflow) → description →
    //   prompt snippet    → scriptPath basename → 'Workflow'.
    const label =
      (parsed?.name) ||
      (typeof input?.name === 'string' && input.name) ||
      (typeof input?.description === 'string' && input.description) ||
      (typeof input?.prompt === 'string' && truncate(input.prompt, 80)) ||
      (typeof input?.scriptPath === 'string' && scriptPathBasename(input.scriptPath)) ||
      'Workflow'
    out.push({
      toolUseId: id,
      label,
      startedAt: undefined,
      endedAt: undefined,
      status: 'running',
      phases,
      childAgents: [],
      result: undefined,
    })
  }
  return out
}

export function getToolResultIds(msg: SdkMessage): string[] {
  if (msg.type !== 'user') return []
  const ids: string[] = []
  for (const block of getBlocks(msg)) {
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      ids.push(block.tool_use_id)
    }
  }
  return ids
}

/** Detect child-agent tool_use blocks spawned by a Workflow.
 *
 *  A Workflow's children arrive as ordinary Agent/Task/Explore tool_use blocks
 *  in an assistant frame whose `parent_tool_use_id` equals the Workflow's own
 *  tool_use id (the SDK threads the sidechain that way). `getSubagentStarts`
 *  ALSO matches these on the main thread, but here we are inside the Workflow's
 *  sidechain frame (the message itself carries the parent id), so we return
 *  every subagent-shaped child regardless of whether it would also be indexed
 *  elsewhere — the reducer keys them per-Workflow via the message's
 *  `parent_tool_use_id`.
 *
 *  Each child carries the `phase` tag the script assigned via the agent()
 *  call's `phase` opt. The Workflow tool's `agent()` signature passes phase as
 *  `opts.phase`, which surfaces in the child tool_use input as `phase`. We read
 *  `input.phase` (string) and fall back to `input.opts.phase` for robustness;
 *  absent/untagged children get `phase: null` and group under "(ungrouped)".
 *
 *  Returns `{ parentId, children }` so the reducer can route children to the
 *  right Workflow record without re-deriving the parent. `parentId` is the
 *  message's own `parent_tool_use_id` (the Workflow id). */
export function getWorkflowChildStarts(
  msg: SdkMessage,
): { parentId: string; children: WorkflowChildAgent[] } {
  if (msg.type !== 'assistant') return { parentId: '', children: [] }
  const parentId = typeof msg.parent_tool_use_id === 'string' ? msg.parent_tool_use_id : ''
  if (!parentId) return { parentId: '', children: [] }
  const children: WorkflowChildAgent[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use') continue
    const name = block.name
    if (!name || !SUBAGENT_TOOL_NAMES.has(name)) continue
    const id = extractToolUseId(block)
    if (!id) continue
    const input = block.input as Record<string, unknown> | undefined
    const opts = input?.opts as Record<string, unknown> | undefined
    const phase =
      (typeof input?.phase === 'string' && input.phase) ||
      (typeof opts?.phase === 'string' && opts.phase) ||
      null
    const label =
      (typeof input?.description === 'string' && input.description) ||
      (typeof input?.prompt === 'string' && truncate(input.prompt, 80)) ||
      (typeof opts?.label === 'string' && opts.label) ||
      name
    children.push({
      toolUseId: id,
      label,
      toolName: name,
      phase,
      status: 'running',
      startedAt: undefined,
      endedAt: undefined,
      toolCount: 0,
      result: undefined,
    })
  }
  return { parentId, children }
}

/** All tool_use ids in an assistant message, regardless of tool name.
 *  Used by the reducer to seed the toolStatus map with 'running' for
 *  every tool call as soon as the assistant emits it.
 *
 *  Plan proposals (PLAN_PROPOSAL_TOOL_NAMES), subagents and AskUserQuestion
 *  are EXCLUDED — those have their own (more semantic) status maps and
 *  rendering their generic status badge alongside the specific one
 *  would be redundant and confusing. */
/** Exported because readers of `toolStatus` need to know which absences are BY
 *  DESIGN. For every name in here a missing entry means "this tool reports
 *  through its own lifecycle map (or has none)", NOT "still in flight" — the
 *  default a generic tool_use gets. ToolGroupCard's header learnt that the
 *  hard way: a settled subagent kept its group pinned open, spinning. */
export const TOOL_STATUS_EXCLUDE = new Set<string>([
  ...PLAN_PROPOSAL_TOOL_NAMES,
  ...SUBAGENT_TOOL_NAMES,
  // The retired EnterPlanMode renders as a standalone inline marker (no
  // card), so it must not also seed a generic running/success badge. It only
  // appears in historical transcripts now, but the exclusion still matters
  // for replaying those.
  ...LEGACY_ENTER_PLAN_TOOL_NAMES,
  'AskUserQuestion',
  // Workflow renders its own WorkflowCard (bespoke lifecycle) — excluding it
  // here keeps it out of the generic toolStatus badge map, same rationale as
  // the Subagent/Plan/Question exclusions above.
  WORKFLOW_TOOL_NAME,
  // NOTE: ReportFindings is deliberately NOT excluded. It renders via a
  // bespoke FindingsCard (ToolUseBlock dispatch), but unlike Plan/Subagent/
  // Workflow it has no lifecycle map of its own. Keeping it IN the generic
  // toolStatus set is load-bearing: it makes getToolResultEntries store the
  // ack tool_result in toolResults, so makeResultConsumed suppresses the ack
  // orphan bubble (FindingsCard shows the tool_use input, not the result).
  // Adding ReportFindings here would break that suppression — see
  // FindingsCard routing + reducer.test.ts "ReportFindings".
])

export function getToolUseStarts(msg: SdkMessage): string[] {
  if (msg.type !== 'assistant') return []
  const ids: string[] = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_use') continue
    if (block.name && TOOL_STATUS_EXCLUDE.has(block.name)) continue
    const id = extractToolUseId(block)
    if (id) ids.push(id)
  }
  return ids
}

/** Per-tool_result outcome: success vs error.
 *  The SDK marks failed tool calls with `is_error: true` on the
 *  tool_result block — we use that as the source of truth. canUseTool
 *  denial also lands here as is_error: true with content like
 *  "Permission denied". */
export function getToolResultOutcomes(
  msg: SdkMessage,
): Array<{ toolUseId: string; outcome: 'success' | 'error' }> {
  if (msg.type !== 'user') return []
  const out: Array<{ toolUseId: string; outcome: 'success' | 'error' }> = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    const isError = (block as Record<string, unknown>).is_error === true
    out.push({ toolUseId: block.tool_use_id, outcome: isError ? 'error' : 'success' })
  }
  return out
}

/** Per-tool_result payload: the raw content + is_error flag, keyed by
 *  tool_use_id. Used by the reducer to populate `toolResults` so the
 *  originating tool_use card can render its result inline. Same scan as
 *  `getToolResultOutcomes`, but carries `content` through so the UI can
 *  format it. Callers gate which ids they actually keep (the reducer only
 *  stores ids already seeded in `toolStatus`, which excludes
 *  Plan/Question/Subagent). */
export function getToolResultEntries(
  msg: SdkMessage,
): Array<{ toolUseId: string; content: unknown; isError: boolean }> {
  if (msg.type !== 'user') return []
  const out: Array<{ toolUseId: string; content: unknown; isError: boolean }> = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    const isError = (block as Record<string, unknown>).is_error === true
    out.push({ toolUseId: block.tool_use_id, content: block.content, isError })
  }
  return out
}

const PLAN_REJECTION_PREFIX = /^(?:plan\s+denied\s+by\s+user|denied\s+by\s+user|user\s+denied\b|user\s+chose\s+to\s+keep\s+planning|keep\s+planning\b|permission\s+denied\b|rejected\s+by\s+(?:the\s+)?user\b|the\s+user\s+doesn['’]t\s+want\s+to\s+proceed\b|(?:the\s+)?tool\s+use\s+was\s+rejected\b)/i

/** Reject only explicit denial envelopes. Approved plan contents, metadata and
 *  introductory prose are arbitrary Markdown and must not be scanned for
 *  rejection words. Anything without a denial prefix is an approval. */
export function classifyPlanResult(content: unknown, isError = false): Exclude<PlanStatus, 'pending'> {
  const text = textOfContent(content).trimStart()
  // The three plan-review outcomes are distinguishable from the tool_result:
  //   approve  -> the tool body returns the approved marker
   //   revise   -> "Plan revision requested: <feedback>"
  //   dismiss  -> "Plan review dismissed by user — ..." (interrupt: true)
  // Legacy transcripts used a plain deny for both "request changes" and
  // "stop & take over"; keep their intent by reading the old markers.
  if (/^\{["']?approved["']?\s*:\s*true/.test(text)) return 'approved'
  if (/plan revision requested/i.test(text)) return 'revising'
  if (/plan review dismissed/i.test(text)) return 'dismissed'
  if (/feedback:/i.test(text)) return 'revising'
  if (isError) return 'dismissed'
  return PLAN_REJECTION_PREFIX.test(text) ? 'dismissed' : 'approved'
}

export function getPlanResultDecisions(msg: SdkMessage, known: ReadonlyMap<string, PlanStatus>): Array<{ toolUseId: string; status: PlanStatus }> {
  if (msg.type !== 'user') return []
  const out: Array<{ toolUseId: string; status: PlanStatus }> = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    if (!known.has(block.tool_use_id)) continue
    out.push({ toolUseId: block.tool_use_id, status: classifyPlanResult(block.content, block.is_error === true) })
  }
  return out
}

/** Extract plan body text from ExitPlanMode tool_result outputs.
 *
 *  The plan body is NOT in the tool_use input on current CLI builds (the
 *  input often carries only `allowedPrompts`). On approval the CLI emits a
 *  tool_result in one of these shapes:
 *    - JSON `ExitPlanModeOutput` with a `.plan` string field (legacy);
 *    - a long text blob that echoes the plan under an `## Approved Plan:`
 *      (or `## Approved Plan (edited by user):`) heading;
 *    - a short boilerplate like "User has approved exiting plan mode. You
 *      can now proceed." that carries NO plan at all.
 *
 *  We must capture ONLY a genuine plan body — never the boilerplate. The old
 *  implementation fell back to "use the whole text if it isn't a rejection",
 *  which made the PlanCard render the approval sentence as if it were the
 *  plan. So here we extract the `.plan` field or the `## Approved Plan`
 *  section, and capture nothing otherwise. */
export function extractPlanContent(
  msg: SdkMessage,
  knownPlanIds: ReadonlySet<string>,
): Array<{ toolUseId: string; plan: string }> {
  if (msg.type !== 'user') return []
  const out: Array<{ toolUseId: string; plan: string }> = []
  for (const block of getBlocks(msg)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    if (!knownPlanIds.has(block.tool_use_id)) continue
    const raw = textOfContent(block.content)
    if (!raw) continue
    const plan = parsePlanFromResult(raw)
    if (plan) out.push({ toolUseId: block.tool_use_id, plan })
  }
  return out
}

/** Heading the CLI prints right before echoing the approved plan in the
 *  long-form tool_result. Matches both "## Approved Plan:" and
 *  "## Approved Plan (edited by user):". Capture group 1 is the body. */
const APPROVED_PLAN_HEADING = /^[ \t]*#{1,6}[ \t]*Approved Plan\b[^\n]*\n([\s\S]*)$/m

/** Pull the genuine plan markdown out of an ExitPlanMode tool_result.
 *  Returns '' when the result carries no plan (boilerplate approval,
 *  rejection, error) so the caller stores nothing. */
function parsePlanFromResult(raw: string): string {
  // Legacy shape: the whole result is JSON with a `.plan` string.
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null && typeof parsed.plan === 'string') {
        return parsed.plan.trim()
      }
    } catch {
      // fall through to the text-heading parse below
    }
  }
  // Long-form text: plan body follows an "## Approved Plan" heading.
  const m = APPROVED_PLAN_HEADING.exec(raw)
  if (m) return m[1].trim()
  // Anything else (short boilerplate, rejection, error) carries no plan.
  return ''
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Block[])
    .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n')
}

import { truncate } from '../utils/text'

