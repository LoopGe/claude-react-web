// Claude CLI adoption — server-side transcript importer for `claude-plugins`.
//
// Owns Claude JSONL interpretation: scanning the declared Claude projects
// root, reading head/tail windows for rows, and converting one file to neutral
// v3 events. The host owns validation, publication, and the source-file stat
// fence.
//
// This module must never import host modules, so the plugin stays portable and
// the feature can be toggled off without leaving Claude parsing in the core.

import type {
  PluginTranscriptImporterHandler,
  PluginTranscriptProposal,
  TranscriptCandidate,
  TranscriptFileInfo,
  TranscriptIO,
} from '../../../shared/transcript-importers.js'

type Obj = Record<string, unknown>

const MAX_IMPORT_SOURCE_BYTES = 64 * 1024 * 1024
const SCAN_WINDOW_BYTES = 64 * 1024
const MAX_FILES = 2000
const MAX_DEPTH = 2
const ROOT = 'claude.projects' as const

const SKIP_LINE_TYPES = new Set<string>([
  // Claude Code 2.1 bookkeeping records. They carry UI/session metadata, not
  // conversation content; refusing on one blocks the whole transcript.
  'file-history-snapshot', 'file-history-delta', 'queue-operation', 'summary', 'progress',
  'last-prompt', 'attachment', 'ai-title', 'custom-title', 'agent-name',
  'tool_use_summary', 'tool_progress', 'atis-latch', 'bridge-session', 'frame-link',
  'cost-state', 'mode', 'permission-mode', 'pr-link', 'isolation-latch',
  'relocated', 'launched', 'started', 'result',
  'api-request', 'api-request-blob', 'api-request-shape', 'worktree-state', 'tools-used',
])
const SIDECHAIN_SPAWNERS = new Set(['Agent', 'Task', 'Explore'])
const IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const IMAGE_REF_ID = /^sha256:[a-f0-9]{64}$/
const SYNTHETIC_FRAME_PREFIX_RE =
  /^\s*<(command-name|command-message|command-args|bash-input|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr)>/
const INTERRUPT_PLACEHOLDER_RE = /^\s*\[Request interrupted by user[^\]]*\]\s*$/
const PROMPT_PREVIEW_MAX_CHARS = 120

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function condense(text: string): string {
  const joined = String(text).replace(/\s+/g, ' ').trim()
  if (!joined) return ''
  const chars = Array.from(joined)
  return chars.length > PROMPT_PREVIEW_MAX_CHARS
    ? `${chars.slice(0, PROMPT_PREVIEW_MAX_CHARS).join('')}…`
    : joined
}

function isInterruptPlaceholder(content: unknown): boolean {
  if (typeof content === 'string') return INTERRUPT_PLACEHOLDER_RE.test(content)
  if (!Array.isArray(content)) return false
  let saw = false
  for (const block of content) {
    if (!isObj(block) || block.type !== 'text' || typeof block.text !== 'string') return false
    if (!INTERRUPT_PLACEHOLDER_RE.test(block.text)) return false
    saw = true
  }
  return saw
}

function parseLastPrompt(tail: string): string | undefined {
  if (!tail.trim()) return undefined
  let lastPrompt: { index: number; text: string | undefined } | null = null
  let userHit: { index: number; text: string } | null = null
  const lines = tail.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lastPrompt && userHit) break
    const line = lines[i].trim()
    if (!line) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(obj)) continue
    if (obj.type === 'last-prompt' && lastPrompt === null) {
      lastPrompt = {
        index: i,
        text: typeof obj.lastPrompt === 'string' ? condense(obj.lastPrompt) || undefined : undefined,
      }
      continue
    }
    if (userHit === null && obj.type === 'user' && obj.isMeta !== true
      && obj.isSidechain !== true && obj.isCompactSummary !== true) {
      const message = obj.message
      const content = isObj(message) ? message.content : undefined
      if (typeof content === 'string') {
        if (!isInterruptPlaceholder(content) && !SYNTHETIC_FRAME_PREFIX_RE.test(content)) {
          const text = condense(content)
          if (text) userHit = { index: i, text }
        }
      } else if (Array.isArray(content) && !isInterruptPlaceholder(content)) {
        let hasToolResult = false
        const texts: string[] = []
        for (const block of content) {
          if (!isObj(block)) continue
          if (block.type === 'tool_result') hasToolResult = true
          else if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
        }
        if (!hasToolResult) {
          const text = condense(texts.join(' '))
          if (text && !SYNTHETIC_FRAME_PREFIX_RE.test(text)) userHit = { index: i, text }
        }
      }
    }
  }
  if (lastPrompt && (!userHit || lastPrompt.index > userHit.index)) return lastPrompt.text
  return userHit?.text
}

function firstCwd(head: string): string | undefined {
  for (const raw of head.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    try {
      const obj: unknown = JSON.parse(line)
      if (isObj(obj) && typeof obj.cwd === 'string' && isAbsolutePath(obj.cwd)) return obj.cwd
    } catch {
      // A head window can end mid-line; ignore it and keep looking.
    }
  }
  return undefined
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
}

function isImageRefBlock(block: unknown): boolean {
  if (!isObj(block) || block.type !== 'image' || !isObj(block.attachment)) return false
  const ref = block.attachment
  return typeof ref.id === 'string' && IMAGE_REF_ID.test(ref.id)
    && typeof ref.mediaType === 'string' && IMAGE_MEDIA_TYPES.has(ref.mediaType)
    && typeof ref.bytes === 'number' && Number.isFinite(ref.bytes) && ref.bytes >= 0
    && typeof ref.width === 'number' && Number.isInteger(ref.width) && ref.width > 0
    && typeof ref.height === 'number' && Number.isInteger(ref.height) && ref.height > 0
}

type MappedBlock = { type: string } & Obj
type BlockResult = MappedBlock | { error: string }

function mapBlock(b: unknown): BlockResult {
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
      return { type: 'tool-call', id: b.id, name: b.name, arguments: JSON.stringify(b.input) }
    case 'image': {
      if (isObj(b.attachment)) {
        const block = { type: 'image', attachment: b.attachment }
        return isImageRefBlock(block) ? block : { error: 'image attachment ref is malformed' }
      }
      if (isObj(b.source) && b.source.type === 'base64' && typeof b.source.data === 'string'
        && typeof b.source.media_type === 'string' && IMAGE_MEDIA_TYPES.has(b.source.media_type)) {
        return { type: 'image', source: { type: 'base64', data: b.source.data, media_type: b.source.media_type } }
      }
      return { error: 'image block has neither a valid ref nor a supported base64 source' }
    }
    default:
      return { error: `unknown content block type ${String(b.type)}` }
  }
}

function mapUsage(u: unknown): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
} | undefined {
  if (!isObj(u)) return undefined
  const usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  } = {
    inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
    outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
  }
  if (typeof u.cache_read_input_tokens === 'number') usage.cacheReadTokens = u.cache_read_input_tokens
  if (typeof u.cache_creation_input_tokens === 'number') usage.cacheWriteTokens = u.cache_creation_input_tokens
  return usage
}

function contextSnapshot(cwd: string): string {
  return `<system-reminder>Working directory: ${cwd}\nCurrent time: ${new Date().toISOString()}</system-reminder>`
}

function refuse(reason: string, index: number): PluginTranscriptProposal {
  return { ok: false, reason, index }
}

async function convertLines(lines: unknown[], facts: { cwd: string }): Promise<PluginTranscriptProposal> {
  const events: unknown[] = []
  let seq = 0
  let pendingBoundary: { uuid: string; time: number } | undefined
  let pendingAssistant: {
    identity: string
    lastLineUuid: string
    time: number
    parent: string | null
    model: string
    blocks: MappedBlock[]
    usage: ReturnType<typeof mapUsage>
    stopReason: string | undefined
  } | undefined
  let lastSpawnerId: string | undefined

  const push = (event: Obj) => {
    events.push({ ...event, seq: seq++ })
  }
  const flushAssistant = () => {
    if (!pendingAssistant) return
    const p = pendingAssistant
    pendingAssistant = undefined
    if (p.blocks.length === 0) return
    push({
      type: 'assistant/message', time: p.time, parentToolUseId: p.parent,
      data: {
        message: {
          role: 'assistant',
          id: p.lastLineUuid,
          content: p.blocks,
          source: { kind: 'model', provider: 'claude', model: p.model },
        },
        stream: [],
        ...(p.usage ? { usage: p.usage } : {}),
        ...(p.stopReason ? { rawStopReason: p.stopReason } : {}),
      },
    })
  }
  const lineTime = (line: Obj, index: number): number | { error: string } => {
    const t = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN
    return Number.isFinite(t) ? t : { error: `line ${index} has no valid timestamp` }
  }
  const parentOf = (line: Obj): string | null => {
    if (typeof line.parent_tool_use_id === 'string') return line.parent_tool_use_id
    if (line.isSidechain === true) return lastSpawnerId ?? 'sidechain:unknown'
    return null
  }

  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && i % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
    const raw = lines[i]
    if (!isObj(raw)) return refuse(`line ${i} is not an object`, i)
    const line = raw
    const type = line.type
    if (typeof type !== 'string') return refuse(`line ${i} has no type`, i)
    if (SKIP_LINE_TYPES.has(type) || type.startsWith('artifact-')) continue
    if (type === 'system') {
      if (line.subtype === 'compact_boundary') {
        flushAssistant()
        const time = lineTime(line, i)
        if (typeof time !== 'number') return refuse(time.error, i)
        pendingBoundary = { uuid: typeof line.uuid === 'string' ? line.uuid : `compact-${i}`, time }
      }
      continue
    }
    if (type !== 'user' && type !== 'assistant') return refuse(`unknown line type ${type}`, i)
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
      const blocks: MappedBlock[] = []
      for (const b of content) {
        const mapped = mapBlock(b)
        if ('error' in mapped) return refuse(`assistant line ${i}: ${mapped.error}`, i)
        if (mapped.type === 'text' && typeof mapped.text === 'string' && mapped.text.length === 0) continue
        blocks.push(mapped)
        if (mapped.type === 'tool-call' && parent === null
          && typeof mapped.name === 'string' && SIDECHAIN_SPAWNERS.has(mapped.name)
          && typeof mapped.id === 'string') {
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
          context: contextSnapshot(facts.cwd),
          uuid: boundary?.uuid ?? uuid,
          timestamp: new Date(boundary?.time ?? time).toISOString(),
        },
      })
      continue
    }
    if (pendingBoundary) return refuse(`compact boundary before user line ${i} has no summary`, i)
    if (line.isMeta === true) continue
    if (!Array.isArray(content) && typeof content !== 'string') {
      return refuse(`user line ${i} content is neither string nor array`, i)
    }
    if (typeof content === 'string' && content.length === 0) continue
    const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    const userBlocks: MappedBlock[] = []
    const resultEvents: Obj[] = []
    for (const b of blocks) {
      if (isObj(b) && b.type === 'tool_result') {
        if (typeof b.tool_use_id !== 'string') return refuse(`user line ${i}: tool_result without tool_use_id`, i)
        const rc = b.content
        if (rc !== undefined && rc !== null && typeof rc !== 'string' && !Array.isArray(rc)) {
          return refuse(`user line ${i}: tool_result content is neither string nor array`, i)
        }
        const rRaw: unknown[] = typeof rc === 'string' ? [{ type: 'text', text: rc }] : Array.isArray(rc) ? rc : []
        const rBlocks: MappedBlock[] = []
        for (const rb of rRaw) {
          const mapped = mapBlock(rb)
          if ('error' in mapped) return refuse(`user line ${i} tool_result: ${mapped.error}`, i)
          rBlocks.push(mapped)
        }
        resultEvents.push({
          type: 'tool/result', time, parentToolUseId: parent,
          data: {
            message: clone({
              role: 'tool',
              id: `${uuid}:${b.tool_use_id}`,
              toolCallId: b.tool_use_id,
              content: rBlocks,
              source: { kind: 'tool', callId: b.tool_use_id },
              ...(b.is_error === true ? { isError: true } : {}),
            }),
          },
        })
        continue
      }
      const mapped = mapBlock(b)
      if ('error' in mapped) return refuse(`user line ${i}: ${mapped.error}`, i)
      if (mapped.type === 'text' && typeof mapped.text === 'string' && mapped.text.length === 0) continue
      userBlocks.push(mapped)
    }
    for (const event of resultEvents) push(event)
    if (userBlocks.length > 0) {
      push({
        type: 'user/message', time, parentToolUseId: parent,
        data: clone({ role: 'user', id: uuid, content: userBlocks, source: { kind: 'user' } }),
      })
    }
  }
  flushAssistant()
  if (pendingBoundary) return refuse('transcript ends with an unpaired compact boundary', lines.length - 1)
  return { ok: true, events }
}

async function candidateFor(
  file: TranscriptFileInfo,
  io: TranscriptIO,
  withPreview: boolean,
): Promise<TranscriptCandidate | undefined> {
  const parts = file.relPath.split('/')
  if (parts.length !== 2) return undefined
  const fileName = parts[1]
  if (!fileName.endsWith('.jsonl')) return undefined
  const sourceId = fileName.slice(0, -'.jsonl'.length)
  if (!/^[A-Za-z0-9_-]+$/.test(sourceId)) return undefined
  const head = await io.read(file, { maxBytes: SCAN_WINDOW_BYTES, from: 'start' })
  const cwd = firstCwd(head)
  if (!cwd) return undefined
  let preview: string | undefined
  if (withPreview) {
    const tail = await io.read(file, { maxBytes: SCAN_WINDOW_BYTES, from: 'end' })
    preview = parseLastPrompt(tail)
  }
  return {
    ref: file.ref,
    sourceId,
    cwd,
    updatedAt: file.mtimeMs,
    ...(preview === undefined ? {} : { preview }),
    bytes: file.bytes,
    mtimeMs: file.mtimeMs,
  }
}

const handler: PluginTranscriptImporterHandler = {
  async scan(io) {
    const files = await io.walk(ROOT, { maxDepth: MAX_DEPTH, maxFiles: MAX_FILES })
    const best = new Map<string, TranscriptCandidate>()
    for (const file of files) {
      try {
        const candidate = await candidateFor(file, io, true)
        if (!candidate) continue
        const prev = best.get(candidate.sourceId)
        if (!prev || candidate.mtimeMs > prev.mtimeMs) best.set(candidate.sourceId, candidate)
      } catch {
        // One unreadable file must not hide the rest of the project tree.
      }
    }
    return Array.from(best.values())
  },

  async lookup(sourceId, io) {
    const files = await io.walk(ROOT, { maxDepth: MAX_DEPTH, maxFiles: MAX_FILES })
    let best: TranscriptCandidate | undefined
    for (const file of files) {
      if (file.relPath.split('/')[1] !== `${sourceId}.jsonl`) continue
      try {
        const candidate = await candidateFor(file, io, false)
        if (candidate && (!best || candidate.mtimeMs > best.mtimeMs)) best = candidate
      } catch {
        // Keep looking; the caller treats no candidate as "not adoptable".
      }
    }
    return best
  },

  async convert(candidate, io) {
    let raw: string
    try {
      raw = await io.read(candidate, { maxBytes: MAX_IMPORT_SOURCE_BYTES })
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined
      return refuse(`cannot read CLI transcript${code ? ` (${String(code)})` : ''}`, 0)
    }
    let lines: unknown[]
    try {
      const rawLines = raw.split('\n').filter((line) => line.trim().length > 0)
      lines = []
      for (let i = 0; i < rawLines.length; i++) {
        if (i > 0 && i % 500 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        lines.push(JSON.parse(rawLines[i]))
      }
    } catch (err) {
      return refuse(`malformed CLI transcript JSON (${err instanceof Error ? err.message : String(err)})`, 0)
    }
    return convertLines(lines, { cwd: candidate.cwd })
  },
}

export { handler as claudeCliTranscriptHandler }
