// Adopt-on-resume converter (native-only plan Phase 3b): CLI JSONL transcript
// lines → neutral v3 session events, LOSSLESS-BY-REFUSAL. The design spec
// (docs/superpowers/specs/2026-11-30-native-adopt-on-resume-design.md) carries
// the mapping table and the publication discipline.
//
// REAL disk format (verified against history-reader / transcript-sidecar /
// tasklist-state, the repo's own CLI-format readers):
//   - the dominant assistant shape is ONE LINE PER CONTENT BLOCK, the lines
//     sharing message.id (whole-message multi-block lines are rare) — they
//     coalesce into ONE assistant/message event;
//   - CLI lines LACK parent_tool_use_id (a live-wire-only field); sidechain
//     lines carry isSidechain:true — the parent axis is reconstructed from
//     the nearest preceding main-thread Agent/Task/Explore tool-call;
//   - last-prompt / attachment / ai-title / queue-operation / progress /
//     file-history-snapshot / summary lines are non-content and skipped.
//
// Host-side: the neutral core never imports this module. The CLI JSONL is
// only ever READ — the source stays byte-identical. A refusal writes nothing.

import { readFile, rename, mkdir, open, unlink } from 'node:fs/promises'
import type { NativeSessionEvent, NativeSessionHeader } from './native/vocabulary/session-event.js'
import type { ContentBlock, TokenUsage } from './native/vocabulary/types.js'
import type { UserMessage, AssistantMessage, ToolResultMessage } from './native/vocabulary/message.js'
import { freezeMessage } from './native/vocabulary/message.js'
import { brandString } from './native/vocabulary/brand.js'
import { contextSnapshot } from './native/session-log/replay.js'
import { hasNativeSessionLog, loadNativeSessionLog, deleteNativeSessionLog } from './native/session-log/log.js'
import { serializeHeader, serializeEvent } from './native/session-log/format.js'
import { nativeSessionLogPath, nativeSessionDir } from './native/session-log/paths.js'
import { findTranscriptFile } from '../history-reader.js'
import { SUPPORTED_IMAGE_MEDIA_TYPES } from '../../shared/image-media.js'
import { isImageRefBlock } from '../../shared/image-attachment.js'
import { createLogger } from '../log.js'
import { config as defaultConfig, effectiveProfileFor } from '../config.js'
import type { SessionMeta } from '../persistence.js'

const log = createLogger('native-adopt')

export interface AdoptFacts {
  id: string
  cwd: string
}

export type ConvertResult =
  | { ok: true; events: NativeSessionEvent[] }
  | { ok: false; reason: string; index: number }

/** Non-content line types, skipped by explicit rule (the history-reader drop
 *  list — these carry no model history). `system` lines other than
 *  compact_boundary are operational metadata and skip as a class. */
const SKIP_LINE_TYPES = new Set([
  'file-history-snapshot', 'queue-operation', 'summary', 'progress',
  'last-prompt', 'attachment', 'ai-title', 'tool_use_summary', 'tool_progress',
])

/** The sidechain-spawning tool names — a sidechain run's parent axis is the
 *  nearest preceding main-thread tool-call with one of these names. */
const SIDECHAIN_SPAWNERS = new Set(['Agent', 'Task', 'Explore'])

type Line = Record<string, unknown>

function isObj(v: unknown): v is Line {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function refuse(reason: string, index: number): ConvertResult {
  return { ok: false, reason, index }
}

/** Map one CLI content block. STRICT: a malformed block refuses the whole
 *  conversion (the lossless-by-refusal contract) — never a silent lossy
 *  mapping (a fabricated signature/media_type would fail API verification). */
function mapBlock(b: unknown): ContentBlock | { error: string } {
  if (!isObj(b)) return { error: 'content block is not an object' }
  switch (b.type) {
    case 'text':
      return typeof b.text === 'string' ? { type: 'text', text: b.text } : { error: 'text block has no string text' }
    case 'thinking':
      if (typeof b.thinking !== 'string') return { error: 'thinking block has no string thinking' }
      return {
        type: 'reasoning', text: b.thinking,
        ...(typeof b.signature === 'string' ? { signature: b.signature } : {}),
      }
    case 'redacted_thinking':
      if (typeof b.data !== 'string') return { error: 'redacted_thinking block has no string data' }
      return { type: 'reasoning', text: '', redacted: true, data: b.data }
    case 'tool_use':
      if (typeof b.id !== 'string' || typeof b.name !== 'string') return { error: 'tool_use block missing id/name' }
      if (!isObj(b.input)) return { error: `tool_use ${b.name} has no object input` }
      // RAW JSON end-to-end (the vocabulary contract); parsing is a boundary job.
      return { type: 'tool-call', id: brandString<'ToolCallId'>(b.id), name: b.name, arguments: JSON.stringify(b.input) }
    case 'image': {
      if (isObj(b.attachment)) {
        // The shared guard (finite non-negative bytes, integer positive
        // dimensions, digest grammar, supported MIME) — never a weaker copy.
        const block = { type: 'image', attachment: b.attachment }
        if (!isImageRefBlock(block)) return { error: 'image attachment ref is malformed' }
        return block as ContentBlock
      }
      if (isObj(b.source) && b.source.type === 'base64' && typeof b.source.data === 'string'
        && typeof b.source.media_type === 'string' && (SUPPORTED_IMAGE_MEDIA_TYPES as readonly string[]).includes(b.source.media_type)) {
        return { type: 'image', source: { type: 'base64', data: b.source.data, media_type: b.source.media_type } } as ContentBlock
      }
      return { error: 'image block has neither a valid ref nor a supported base64 source' }
    }
    default:
      return { error: `unknown content block type ${String(b.type)}` }
  }
}

function mapUsage(u: unknown): TokenUsage | undefined {
  if (!isObj(u)) return undefined
  const usage: TokenUsage = {
    inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
    outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
  }
  if (typeof u.cache_read_input_tokens === 'number') usage.cacheReadTokens = u.cache_read_input_tokens
  if (typeof u.cache_creation_input_tokens === 'number') usage.cacheWriteTokens = u.cache_creation_input_tokens
  return usage
}

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Convert parsed CLI transcript lines to neutral v3 events. Pure (no fs);
 *  async only to yield the event loop on long transcripts (the resume hot
 *  path must not stall WS fan-out — the jsonl-cache discipline). */
export async function convertCliTranscript(lines: readonly unknown[], facts: AdoptFacts): Promise<ConvertResult> {
  const events: NativeSessionEvent[] = []
  let seq = 0
  let pendingBoundary: { uuid: string; time: number } | undefined
  // Coalescing state for the dominant per-block assistant shape: consecutive
  // assistant lines sharing message.id are ONE API response.
  let pendingAssistant: {
    identity: string; lastLineUuid: string; time: number; parent: string | null; model: string
    blocks: ContentBlock[]; usage?: TokenUsage; stopReason?: string
  } | undefined
  // Sidechain parent reconstruction: CLI disk lines lack parent_tool_use_id.
  let lastSpawnerId: string | undefined

  const push = (e: Omit<NativeSessionEvent, 'seq'>): void => {
    events.push({ ...e, seq: seq++ } as NativeSessionEvent)
  }
  const flushAssistant = (): void => {
    if (!pendingAssistant) return
    const p = pendingAssistant
    pendingAssistant = undefined
    if (p.blocks.length === 0) return
    const msg: AssistantMessage = freezeMessage({
      role: 'assistant',
      // The LAST constituent line's uuid — the CLI turn anchor cut point
      // (turnAnchorsFromJsonl: "a turn's LAST assistant frame") — so fork
      // anchors loaded from the CLI transcript resolve in the native log.
      id: brandString<'MessageId'>(p.lastLineUuid),
      content: p.blocks,
      source: { kind: 'model', provider: 'claude', model: p.model },
    })
    push({
      type: 'assistant/message', time: p.time, parentToolUseId: p.parent,
      data: {
        message: msg, stream: [],
        ...(p.usage ? { usage: p.usage } : {}),
        ...(p.stopReason ? { rawStopReason: p.stopReason } : {}),
      },
    })
  }
  const lineTime = (line: Line, index: number): number | { error: string } => {
    const t = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
    return Number.isFinite(t) ? t : { error: `line ${index} has no valid timestamp` }
  }
  /** The sidechain axis: a persisted parent is authoritative (native logs);
   *  CLI disk lines carry isSidechain instead — reconstruct from the nearest
   *  preceding spawner, with a deterministic synthetic fallback (exclusion
   *  from main history stays correct even when the spawn is unrecorded). */
  const parentOf = (line: Line): string | null => {
    if (typeof line.parent_tool_use_id === 'string') return line.parent_tool_use_id
    // Known limitation (old inline-sidechain format): parallel/nested fan-out
    // attributes to the nearest recorded spawner — the disk lines carry no
    // per-agent id. Main-history exclusion stays correct; per-agent drill-in
    // is best-effort. Modern CLI writes subagent transcripts to separate
    // files (not converted here — see the note's known gaps). The synthetic
    // fallback is CONSTANT so an orphan sidechain run still coalesces.
    if (line.isSidechain === true) return lastSpawnerId ?? 'sidechain:unknown'
    return null
  }

  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && i % 500 === 0) await yieldToLoop()
    const raw = lines[i]
    if (!isObj(raw)) return refuse(`line ${i} is not an object`, i)
    const line = raw
    const type = line.type
    if (typeof type !== 'string') return refuse(`line ${i} has no type`, i)
    if (SKIP_LINE_TYPES.has(type)) continue
    if (type === 'system') {
      if (line.subtype === 'compact_boundary') {
        flushAssistant()
        const time = lineTime(line, i)
        if (typeof time !== 'number') return refuse(time.error, i)
        pendingBoundary = { uuid: typeof line.uuid === 'string' ? line.uuid : `compact-${i}`, time }
      }
      continue
    }
    if (type !== 'user' && type !== 'assistant') {
      return refuse(`unknown line type ${type}`, i)
    }
    const time = lineTime(line, i)
    if (typeof time !== 'number') return refuse(time.error, i)
    const uuid = typeof line.uuid === 'string' ? line.uuid : undefined
    if (!uuid) return refuse(`line ${i} (${type}) has no uuid`, i)
    const message = line.message
    if (!isObj(message)) return refuse(`line ${i} (${type}) has no message object`, i)
    const parent = parentOf(line)
    const content = message.content

    if (type === 'assistant') {
      if (pendingBoundary) return refuse(`compact boundary before assistant line ${i} has no summary`, i)
      if (!Array.isArray(content)) return refuse(`assistant line ${i} content is not an array`, i)
      const identity = typeof message.id === 'string' ? message.id : uuid
      const blocks: ContentBlock[] = []
      for (const b of content) {
        const mapped = mapBlock(b)
        if ('error' in mapped) return refuse(`assistant line ${i}: ${mapped.error}`, i)
        // Empty text blocks are invalid API content — drop (same rule as user).
        if (mapped.type === 'text' && mapped.text.length === 0) continue
        blocks.push(mapped)
        if (mapped.type === 'tool-call' && parent === null && SIDECHAIN_SPAWNERS.has(mapped.name)) {
          lastSpawnerId = mapped.id
        }
      }
      const usage = mapUsage(message.usage)
      const stopReason = typeof message.stop_reason === 'string' ? message.stop_reason : undefined
      if (pendingAssistant && pendingAssistant.identity === identity && pendingAssistant.parent === parent) {
        pendingAssistant.blocks.push(...blocks)
        pendingAssistant.usage ??= usage
        if (stopReason) pendingAssistant.stopReason = stopReason
        pendingAssistant.lastLineUuid = uuid
      } else {
        flushAssistant()
        pendingAssistant = {
          identity, lastLineUuid: uuid, time, parent,
          model: typeof message.model === 'string' ? message.model : 'unknown',
          blocks, usage, stopReason,
        }
      }
      continue
    }

    // user line — a user turn closes any open assistant response first.
    flushAssistant()
    const isSummary = line.isCompactSummary === true
    if (isSummary) {
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((b) => (isObj(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
          : ''
      const boundary = pendingBoundary
      pendingBoundary = undefined
      push({
        type: 'session/compact', time: boundary?.time ?? time, parentToolUseId: parent,
        data: {
          text,
          // The CLI has no context snapshot; the adopted compact carries
          // native's standard context line (the same one native's own
          // compacts replay) — a documented inherent vocabulary difference.
          context: contextSnapshot(facts.cwd),
          uuid: boundary?.uuid ?? uuid,
          timestamp: new Date(boundary?.time ?? time).toISOString(),
        },
      })
      continue
    }
    if (pendingBoundary) return refuse(`compact boundary before user line ${i} has no summary`, i)
    // isMeta lines are CLI metadata (command caveats, skill injections) —
    // never model history and never rendered (history-reader's drop list).
    if (line.isMeta === true) continue
    if (!Array.isArray(content) && typeof content !== 'string') {
      return refuse(`user line ${i} content is neither string nor array`, i)
    }
    // An empty-string turn emits nothing (an empty-text user message is
    // invalid model history).
    if (typeof content === 'string' && content.length === 0) continue
    const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    const userBlocks: ContentBlock[] = []
    const resultEvents: Array<Omit<NativeSessionEvent, 'seq'>> = []
    for (const b of blocks) {
      if (isObj(b) && b.type === 'tool_result') {
        if (typeof b.tool_use_id !== 'string') return refuse(`user line ${i}: tool_result without tool_use_id`, i)
        const rc = b.content
        // Absent/null content is an empty result (faithful — there was no
        // content); any other non-string/non-array shape is malformed.
        if (rc !== undefined && rc !== null && typeof rc !== 'string' && !Array.isArray(rc)) {
          return refuse(`user line ${i}: tool_result content is neither string nor array`, i)
        }
        const rRaw: unknown[] = typeof rc === 'string' ? [{ type: 'text', text: rc }] : Array.isArray(rc) ? rc : []
        const rBlocks: ContentBlock[] = []
        for (const rb of rRaw) {
          const mapped = mapBlock(rb)
          if ('error' in mapped) return refuse(`user line ${i} tool_result: ${mapped.error}`, i)
          rBlocks.push(mapped)
        }
        const callId = brandString<'ToolCallId'>(b.tool_use_id)
        const msg: ToolResultMessage = freezeMessage({
          role: 'tool',
          // Deterministic derived id: one CLI user line may carry several
          // results; each needs a stable identity (uuid:tool_use_id).
          id: brandString<'MessageId'>(`${uuid}:${b.tool_use_id}`),
          toolCallId: callId,
          content: rBlocks,
          source: { kind: 'tool', callId },
          ...(b.is_error === true ? { isError: true } : {}),
        })
        resultEvents.push({ type: 'tool/result', time, parentToolUseId: parent, data: { message: msg } })
        continue
      }
      const mapped = mapBlock(b)
      if ('error' in mapped) return refuse(`user line ${i}: ${mapped.error}`, i)
      // Empty text blocks carry no content — drop rather than publish an
      // empty-text turn the API may reject.
      if (mapped.type === 'text' && mapped.text.length === 0) continue
      userBlocks.push(mapped)
    }
    // Results FIRST, then the line's text as ONE user/message: the API
    // requires tool_result in the message immediately after the tool_use
    // turn, and the wire projection closes the result group on any plain
    // user message — interleaved source text must not split the group. One
    // user/message per line also keeps the line uuid a unique identity.
    for (const r of resultEvents) push(r)
    if (userBlocks.length > 0) {
      const msg: UserMessage = freezeMessage({
        role: 'user',
        id: brandString<'MessageId'>(uuid),
        content: userBlocks,
        source: { kind: 'user' },
      })
      push({ type: 'user/message', time, parentToolUseId: parent, data: msg })
    }
  }
  flushAssistant()
  if (pendingBoundary) return refuse('transcript ends with an unpaired compact boundary', lines.length - 1)
  return { ok: true, events }
}

export type AdoptResult =
  | { adopted: true }
  /** `noSource` distinguishes "not a legacy session at all" (no CLI
   *  transcript on disk) from a real conversion refusal — the policy passes
   *  the former through quietly, never logging it as a failed adoption. */
  | { adopted: false; reason: string; noSource?: boolean }

/** Publish a native v3 successor for a claude session's CLI transcript.
 *  Non-overwriting: a VALID existing successor means already-converted
 *  (idempotent). A TORN/corrupt successor (a crash mid-publish — the writer's
 *  fresh-seed write is a single wx writeFileSync, not temp+rename) is deleted
 *  and re-converted from the intact CLI source; it is a failed adoption
 *  artifact, never user data. The CLI JSONL is only ever read. */
export async function adoptClaudeSessionToNative(opts: {
  stateDir: string
  id: string
  cwd?: string
}): Promise<AdoptResult> {
  const { stateDir, id } = opts
  if (await hasNativeSessionLog(stateDir, id)) {
    try {
      const snapshot = await loadNativeSessionLog(stateDir, id)
      if (snapshot && snapshot.totalBytes === snapshot.completeBytes) return { adopted: true }
    } catch {
      // fall through: corrupt header → re-convert
    }
    log.warn(`[${id}] adopt-on-resume: existing successor is torn/corrupt — replacing from the intact CLI source`)
    await deleteNativeSessionLog(stateDir, id)
  }
  const file = await findTranscriptFile(id)
  if (!file) return { adopted: false, noSource: true, reason: 'no CLI transcript found on disk' }
  let lines: unknown[]
  try {
    const raw = await readFile(file.path, 'utf8')
    const rawLines = raw.split('\n').filter((l) => l.trim().length > 0)
    lines = []
    for (let i = 0; i < rawLines.length; i++) {
      if (i > 0 && i % 500 === 0) await yieldToLoop()
      lines.push(JSON.parse(rawLines[i]) as unknown)
    }
  } catch (e) {
    return { adopted: false, reason: `cannot read CLI transcript: ${e instanceof Error ? e.message : String(e)}` }
  }
  const converted = await convertCliTranscript(lines, { id, cwd: opts.cwd ?? '' })
  if (!converted.ok) return { adopted: false, reason: `line ${converted.index}: ${converted.reason}` }
  // Atomic publication (the DSH write-open discipline): serialize with
  // yielding, async write to a temp sibling, fsync, rename. A crash leaves
  // the temp artifact (never the final path) — no header-only/partial final
  // file can exist, so the completeness check above never mistakes a crash
  // for a conversion. The manager's opLock serializes per-id adoption.
  const finalPath = nativeSessionLogPath(stateDir, id)
  const tempPath = `${finalPath}.adopting`
  try {
    const header: NativeSessionHeader = {
      type: 'session/header', v: 3, id, cwd: opts.cwd ?? '',
      createdAt: Date.now(), isSeeded: true, inheritedEventCount: 0,
    }
    let text = serializeHeader(header) + '\n'
    for (let i = 0; i < converted.events.length; i++) {
      if (i > 0 && i % 200 === 0) await yieldToLoop()
      text += serializeEvent(converted.events[i]) + '\n'
    }
    await mkdir(nativeSessionDir(stateDir, id), { recursive: true })
    // Sync on the WRITE handle (the attachment-store idiom) — Windows refuses
    // fsync on a read-only handle.
    const fh = await open(tempPath, 'w')
    try { await fh.writeFile(text, 'utf8'); await fh.sync() } finally { await fh.close() }
    if (await hasNativeSessionLog(stateDir, id)) {
      // A racing adoption won (opLock makes this unreachable in the manager;
      // the guard protects direct callers). Its successor stands.
      await unlink(tempPath)
      return { adopted: true }
    }
    await rename(tempPath, finalPath)
    log.info(`[${id}] adopt-on-resume: published native successor (${converted.events.length} events); CLI source untouched`)
    return { adopted: true }
  } catch (e) {
    try { await unlink(tempPath) } catch { /* best-effort temp cleanup */ }
    return { adopted: false, reason: `successor publication failed: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** Mirror the native provider's credential resolution (native-provider.ts:
 *  `opts.profile ?? (hasProfiles ? activeProfile() : fallbackProfile())`):
 *  a pinned profile wins; with profiles configured the active profile
 *  applies; with NO profiles the legacy fallback is `config.authToken`.
 *  Using effectiveProfileFor alone would miss the legacy path (it resolves
 *  profiles, never the bare config token) and falsely refuse every
 *  legacy-config native session. */
function nativeHasCredential(profileId: string | undefined): boolean {
  if (defaultConfig.profiles.length === 0) return !!defaultConfig.authToken
  return !!effectiveProfileFor(profileId).authToken
}

/** Lazy adopt-on-resume policy: a session whose log is still a CLI transcript
 *  converts to native on its first dormant resume/fork when native is usable —
 *  the successor log is published non-overwriting and the meta flips; the CLI
 *  JSONL stays byte-identical.
 *
 *  The gate is the DISK FACT, not the meta name (Phase 4): the persistence
 *  load coercion remaps stored 'claude' metas to 'native', so a legacy session
 *  arrives here already native-named. A published native successor means
 *  there is nothing to adopt (a torn native log is the native reader's own
 *  recovery domain); no CLI transcript means a native session, not a legacy
 *  adoption candidate. Tokenless sessions are not converted — the transcript
 *  stays intact until a resume WITH credentials can actually use it.
 *
 *  This lives provider-side, not in the manager: the legacy-transcript naming
 *  and the native credential mirror are provider knowledge. The manager
 *  passes the stored meta, its effective default provider name (opaque
 *  string), and the store slice, and never compares provider names itself
 *  (seam neutrality, pinned by seam-neutrality.test.ts).
 *
 *  PRECONDITION: the caller serializes adoption per session id (the manager's
 *  opLock). The flip upserts a wholesale snapshot of the meta captured before
 *  the async conversion window; concurrent meta writers for the same id would
 *  be clobbered. */
export async function adoptClaudeMetaToNativeIfPossible(opts: {
  meta: SessionMeta
  /** The manager's effective default INCLUDING any explicit override. */
  defaultProvider: string
  store: { getDir(): string; upsert(meta: SessionMeta): void }
}): Promise<SessionMeta> {
  const { meta, defaultProvider, store } = opts
  // A deployment pinned to another provider must not migrate its sessions.
  if (defaultProvider !== 'native') return meta
  // The session's OWN profile must carry a token: converting a session pinned
  // to a tokenless profile (while the active profile has one) would publish a
  // successor it cannot resume — the conversion waits until the session's own
  // credential exists, leaving the CLI transcript untouched until then.
  if (!nativeHasCredential(meta.profileId)) return meta
  const stateDir = store.getDir()
  if (await hasNativeSessionLog(stateDir, meta.id)) {
    // A COMPLETE successor means already-converted — nothing to adopt. A
    // torn/corrupt successor falls through to the converter, which deletes it
    // and re-converts from the intact CLI source (the native reader cannot
    // re-convert from CLI JSONL, so a legacy session's only intact copy must
    // not be bypassed by a bare existence check).
    const snapshot = await loadNativeSessionLog(stateDir, meta.id).catch(() => null)
    if (snapshot && snapshot.totalBytes === snapshot.completeBytes) return meta
  }
  const result = await adoptClaudeSessionToNative({
    stateDir,
    id: meta.id,
    cwd: meta.cwd,
  })
  if (!result.adopted) {
    // No CLI transcript: a native session that has not written a log yet —
    // not a legacy adoption candidate. Quiet pass-through.
    if (result.noSource) return meta
    log.warn(`[${meta.id}] adopt-on-resume refused: ${result.reason}`)
    return meta
  }
  const flipped: SessionMeta = { ...meta, provider: 'native' }
  store.upsert(flipped)
  log.info(`[${meta.id}] adopt-on-resume: session is now native`)
  return flipped
}
