// Request-funnel media offload acceptance: scripted-stream e2e over the real
// NativeProvider / NativeSession with a fake image port and a tiny inline
// base64 budget. Covers oldest-first offload, the durable session/media-offload
// event + history splice, monotonic progression across turns, resume replay,
// compact floor reset, the ephemeral nested-history path, both wire protocols
// and the context-usage part preview.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import { nativeCoreOf } from '../native-host-frame-adapter.js'
import type { ProviderSessionHandle } from '../types.js'
import type { ImageMeta, NativeImagePort } from './ports.js'
import type { CanonicalEvent } from './canonical.js'
import type { PreparedWireRequest } from './wire/protocol.js'
import { historyFromEvents } from './session-log/replay.js'
import { neutralEventsOf } from './session-log/neutral-read.js'
import { loadNativeSessionLogSync } from './session-log/log.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { NativeLogEvent } from './session-log/format.js'

type Frame = Record<string, any>

interface CapturedRequest {
  model: string
  system: string
  messages: any[]
  appendMessages?: any[]
  /** Image-port reads observed before this request was prepared. */
  imageReads: string[]
}

interface CoreInternals {
  history: Array<{ role: string; id?: string; content: any[]; toolCallId?: string }>
  log: { events: readonly NativeLogEvent[]; neutralEvents?: NativeSessionEvent[] | null }
  compactInPlace(summary: string, opts: { uuid: string; timestamp: string; summaryUuid?: string }): Promise<void>
  getContextUsageRaw(opts?: { includePrompt?: boolean }): Promise<{ parts: any[] }>
  getContextUsagePart(ref: unknown): Promise<{ ok: boolean; meta?: string; text?: string; images?: unknown[] }>
  streamFor(req: any): AsyncIterable<CanonicalEvent>
}

const tempDirs: string[] = []
let previousConfigDir: string | undefined
let previousHome: string | undefined
let previousProfile: string | undefined
let configDir: string
let homeDir: string
let userSeq = 0

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'native-media-offload-config-'))
  homeDir = await mkdtemp(join(tmpdir(), 'native-media-offload-home-'))
  tempDirs.push(configDir, homeDir)
  await mkdir(join(homeDir, '.agents', 'skills'), { recursive: true })
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  previousProfile = process.env.USERPROFILE
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = previousProfile
  await new Promise((resolve) => setTimeout(resolve, 50))
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

/** A 24-byte PNG header: valid to inspectImageBytes; width/height make distinct
 *  digests. Its base64 payload is 4 * ceil(24 / 3) = 32 characters. */
function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

function idOf(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

function makeFakeImagePort(): {
  port: NativeImagePort
  reads: string[]
  objects: Map<string, { bytes: Buffer; meta: ImageMeta }>
} {
  const objects = new Map<string, { bytes: Buffer; meta: ImageMeta }>()
  const reads: string[] = []
  const port: NativeImagePort = {
    publishImage: async (bytes, meta) => {
      const digest = createHash('sha256').update(bytes).digest('hex')
      objects.set(`sha256:${digest}`, { bytes: Buffer.from(bytes), meta })
      return { digest, bytes: bytes.byteLength }
    },
    readImage: async (attachment) => {
      reads.push(attachment.id)
      const stored = objects.get(attachment.id)
      if (!stored) throw new Error(`fake image port: missing image ${attachment.id}`)
      return { mediaType: stored.meta.mediaType, base64: stored.bytes.toString('base64') }
    },
  }
  return { port, reads, objects }
}

function makeProvider(stateDir: string, image: NativeImagePort, mediaBudgetChars: number): NativeProvider {
  return new NativeProvider({
    stateDir,
    ports: { ...makeNativePorts({ stateDir }), image },
    mediaBudgetChars,
  })
}

function scriptProvider(provider: NativeProvider, imageReads: string[]): {
  requests: CapturedRequest[]
  scripts: CanonicalEvent[][]
} {
  const requests: CapturedRequest[] = []
  const scripts: CanonicalEvent[][] = []
  ;(provider as unknown as { _testStream: unknown })._testStream = async function* (req: PreparedWireRequest) {
    requests.push({
      model: req.model,
      system: req.system,
      messages: structuredClone(req.messages) as any[],
      ...(req.appendMessages !== undefined ? { appendMessages: structuredClone(req.appendMessages) as any[] } : {}),
      imageReads: [...imageReads],
    })
    const script = scripts.shift() ?? []
    for (const event of script) yield event
  }
  return { requests, scripts }
}

async function makeEnv(label: string): Promise<{ cwd: string; stateDir: string }> {
  const root = await mkdtemp(join(tmpdir(), `native-media-offload-${label}-`))
  tempDirs.push(root)
  const cwd = join(root, 'project')
  const stateDir = join(root, 'state')
  await mkdir(join(cwd, '.claude', 'skills'), { recursive: true })
  await mkdir(stateDir, { recursive: true })
  return { cwd, stateDir }
}

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

function toolCallsTurn(calls: Array<{ id: string; name: string; input: Record<string, unknown> }>): CanonicalEvent[] {
  const events: CanonicalEvent[] = [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
  ]
  calls.forEach((call, index) => {
    events.push({ kind: 'block_start', index, block: { type: 'tool_use', id: call.id, name: call.name } })
    events.push({ kind: 'block_delta', index, delta: { type: 'tool_input', json: JSON.stringify(call.input) } })
    events.push({ kind: 'block_end', index })
  })
  events.push({ kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } })
  return events
}

function readTurn(id: string, file: string): CanonicalEvent[] {
  return toolCallsTurn([{ id, name: 'Read', input: { file_path: file } }])
}

function collect(session: ProviderSessionHandle): Frame[] {
  const frames: Frame[] = []
  void (async () => {
    for await (const frame of session.messages) frames.push(frame as Frame)
  })()
  return frames
}

async function waitForResults(frames: Frame[], count: number): Promise<Frame> {
  await vi.waitFor(
    () => expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(count),
    { timeout: 10000 },
  )
  return frames.filter((frame) => frame.type === 'result').at(-1)!
}

function enqueue(session: ProviderSessionHandle, text: string): void {
  session.enqueueUserMessage({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: '',
    uuid: `u-${++userSeq}`,
  } as never)
}

function coreOf(session: ProviderSessionHandle): CoreInternals {
  const core = nativeCoreOf(session)
  if (!core) throw new Error('test: handle is not a wrapped native core')
  return core as unknown as CoreInternals
}

function neutralEvents(core: CoreInternals): NativeSessionEvent[] {
  return neutralEventsOf(core.log)
}

function offloadEvents(core: CoreInternals): Array<Extract<NativeSessionEvent, { type: 'session/media-offload' }>> {
  return neutralEvents(core).filter(
    (event): event is Extract<NativeSessionEvent, { type: 'session/media-offload' }> =>
      event.type === 'session/media-offload',
  )
}

function durableToolResultId(core: CoreInternals, toolCallId: string): string {
  const event = neutralEvents(core).find(
    (candidate) => candidate.type === 'tool/result' && candidate.data.message.toolCallId === toolCallId,
  )
  if (!event || event.type !== 'tool/result') throw new Error(`missing tool/result for ${toolCallId}`)
  return event.data.message.id
}

function toolResultBlocks(request: CapturedRequest, toolUseId: string): any[] {
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block && block.type === 'tool_result' && block.tool_use_id === toolUseId) {
        return Array.isArray(block.content) ? block.content : [{ type: 'text', text: String(block.content ?? '') }]
      }
    }
  }
  throw new Error(`missing tool_result ${toolUseId}`)
}

function blockTypes(blocks: any[]): string[] {
  return blocks.map((block) => block.type)
}

function historyShape(messages: ReadonlyArray<{ role: string; content: unknown }>): unknown[] {
  return messages.map((message) => ({ role: message.role, content: message.content }))
}

async function imageRefBlock(
  image: ReturnType<typeof makeFakeImagePort>,
  bytes: Buffer,
  width: number,
  height: number,
): Promise<{ type: 'image'; attachment: { id: string; mediaType: 'image/png'; bytes: number; width: number; height: number } }> {
  const meta = { mediaType: 'image/png' as const, width, height }
  const published = await image.port.publishImage(bytes, meta)
  return {
    type: 'image',
    attachment: {
      id: `sha256:${published.digest}`,
      mediaType: meta.mediaType,
      bytes: published.bytes,
      width,
      height,
    },
  }
}

describe('request-funnel media offload end to end', () => {
  // Two 24-byte images fit (64 chars); three (96) exceed the 70-char budget.
  const BUDGET_TWO_IMAGES = 70

  it('offloads the oldest image once over budget, persists the selection, and never re-reads offloaded bytes', async () => {
    const { cwd, stateDir } = await makeEnv('flow')
    const image = makeFakeImagePort()
    const provider = makeProvider(stateDir, image.port, BUDGET_TWO_IMAGES)
    const { requests, scripts } = scriptProvider(provider, image.reads)
    const id = 'offload-flow'
    const session = provider.createSession({
      id, cwd, permissionMode: 'bypassPermissions', promptSuggestions: false,
    })
    const core = coreOf(session)
    const frames = collect(session)
    const img1 = png(10, 10)
    const img2 = png(20, 20)
    const img3 = png(30, 30)
    const img4 = png(40, 40)
    await writeFile(join(cwd, 'shot1.png'), img1)
    await writeFile(join(cwd, 'shot2.png'), img2)
    await writeFile(join(cwd, 'shot3.png'), img3)
    await writeFile(join(cwd, 'shot4.png'), img4)

    try {
      // Turn 1: two images (64 chars) stay within budget — no offload event.
      scripts.push(
        toolCallsTurn([
          { id: 'read-1', name: 'Read', input: { file_path: 'shot1.png' } },
          { id: 'read-2', name: 'Read', input: { file_path: 'shot2.png' } },
        ]),
        textTurn('ONE DONE'),
      )
      enqueue(session, 'read one and two')
      await waitForResults(frames, 1)
      expect(requests).toHaveLength(2)
      expect(blockTypes(toolResultBlocks(requests[1]!, 'read-1'))).toEqual(['text', 'image'])
      expect(blockTypes(toolResultBlocks(requests[1]!, 'read-2'))).toEqual(['text', 'image'])
      expect(requests[1]!.imageReads).toEqual([]) // prepared image handoff consumed
      expect(offloadEvents(core)).toHaveLength(0)
      expect(historyShape(core.history)).toEqual(historyShape(historyFromEvents(neutralEvents(core))))

      // Turn 2: a third image exceeds the budget — the oldest (shot1) offloads.
      scripts.push(readTurn('read-3', 'shot3.png'), textTurn('TWO DONE'))
      enqueue(session, 'read three')
      await waitForResults(frames, 2)
      expect(requests).toHaveLength(4)
      // Turn 2 round 1: still two active images, both re-read from the store.
      expect(requests[2]!.imageReads.slice(requests[1]!.imageReads.length)).toEqual([idOf(img1), idOf(img2)])
      // Turn 2 round 2: shot1 is a placeholder; shot2 and shot3 stay images.
      const offloaded = toolResultBlocks(requests[3]!, 'read-1')
      expect(blockTypes(offloaded)).toEqual(['text', 'text'])
      expect(offloaded[1]!.text).toContain('image omitted to save request budget')
      expect(offloaded[1]!.text).toContain('image/png')
      expect(offloaded[1]!.text).toContain('10x10')
      expect(blockTypes(toolResultBlocks(requests[3]!, 'read-2'))).toEqual(['text', 'image'])
      expect(blockTypes(toolResultBlocks(requests[3]!, 'read-3'))).toEqual(['text', 'image'])
      // Offloaded shot1 is never resolved from the image port again; shot2 is
      // re-verified and shot3 rides the prepared handoff (no readImage call).
      expect(requests[3]!.imageReads.slice(requests[2]!.imageReads.length)).toEqual([idOf(img2)])
      const eventsAfterTurn2 = offloadEvents(core)
      expect(eventsAfterTurn2).toHaveLength(1)
      expect(eventsAfterTurn2[0]!.data.occurrences).toEqual([
        { messageId: durableToolResultId(core, 'read-1'), blockIndex: 1 },
      ])
      // The spliced live history is exactly replay's history (placeholders applied).
      expect(historyShape(core.history)).toEqual(historyShape(historyFromEvents(neutralEvents(core))))
      const liveRead1 = core.history.find((message) => message.role === 'tool' && message.toolCallId === 'read-1')!
      expect(blockTypes(liveRead1.content)).toEqual(['text', 'text'])

      // Turn 3: a fourth image pushes shot2 out (oldest-first, monotonic).
      scripts.push(readTurn('read-4', 'shot4.png'), textTurn('THREE DONE'))
      enqueue(session, 'read four')
      await waitForResults(frames, 3)
      expect(requests).toHaveLength(6)
      expect(requests[4]!.imageReads.slice(requests[3]!.imageReads.length)).toEqual([idOf(img2), idOf(img3)])
      const eventsAfterTurn3 = offloadEvents(core)
      expect(eventsAfterTurn3).toHaveLength(2)
      expect(eventsAfterTurn3[1]!.data.occurrences).toEqual([
        { messageId: durableToolResultId(core, 'read-2'), blockIndex: 1 },
      ])
      expect(blockTypes(toolResultBlocks(requests[5]!, 'read-1'))).toEqual(['text', 'text'])
      expect(blockTypes(toolResultBlocks(requests[5]!, 'read-2'))).toEqual(['text', 'text'])
      expect(blockTypes(toolResultBlocks(requests[5]!, 'read-3'))).toEqual(['text', 'image'])
      expect(blockTypes(toolResultBlocks(requests[5]!, 'read-4'))).toEqual(['text', 'image'])
      expect(requests[5]!.imageReads.slice(requests[4]!.imageReads.length)).toEqual([idOf(img3)])
      expect(historyShape(core.history)).toEqual(historyShape(historyFromEvents(neutralEvents(core))))

      // Context usage: the offloaded tool-result block previews as placeholder
      // text (never the original image bytes); the still-inline image previews.
      const raw = await core.getContextUsageRaw({})
      const read1Part = raw.parts.find(
        (part) => part.ref?.kind === 'part'
          && part.ref.messageId === durableToolResultId(core, 'read-1')
          && part.ref.blockIndex === 1,
      )
      expect(read1Part).toBeDefined()
      const offloadedPreview = await core.getContextUsagePart(read1Part.ref)
      expect(offloadedPreview.ok).toBe(true)
      expect(offloadedPreview.meta).toBe('text')
      expect(offloadedPreview.text).toContain('image omitted to save request budget')
      expect(offloadedPreview.images ?? []).toEqual([])
      const read3Part = raw.parts.find(
        (part) => part.ref?.kind === 'part'
          && part.ref.messageId === durableToolResultId(core, 'read-3')
          && part.ref.blockIndex === 1,
      )
      expect(read3Part).toBeDefined()
      const inlinePreview = await core.getContextUsagePart(read3Part.ref)
      expect(inlinePreview.ok).toBe(true)
      expect(inlinePreview.images).toHaveLength(1)
    } finally {
      await session.destroy()
    }

    // Resume from the persisted log: the same placeholders replay, and the
    // next request never resolves an offloaded image from the image port.
    const resumedProvider = makeProvider(stateDir, image.port, BUDGET_TWO_IMAGES)
    const resumed = scriptProvider(resumedProvider, image.reads)
    const resumedSession = resumedProvider.createSession({
      id, cwd, resume: id, permissionMode: 'bypassPermissions', promptSuggestions: false,
    })
    const resumedCore = coreOf(resumedSession)
    const resumedFrames = collect(resumedSession)
    try {
      expect(historyShape(resumedCore.history)).toEqual(
        historyShape(historyFromEvents(neutralEvents(resumedCore))),
      )
      const resumedRead1 = resumedCore.history.find(
        (message) => message.role === 'tool' && message.toolCallId === 'read-1',
      )!
      expect(blockTypes(resumedRead1.content)).toEqual(['text', 'text'])
      resumed.scripts.push(textTurn('RESUMED DONE'))
      const readsBefore = image.reads.length
      enqueue(resumedSession, 'after resume')
      await waitForResults(resumedFrames, 1)
      expect(resumed.requests).toHaveLength(1)
      const resumedRequest = resumed.requests[0]!
      expect(blockTypes(toolResultBlocks(resumedRequest, 'read-1'))).toEqual(['text', 'text'])
      expect(blockTypes(toolResultBlocks(resumedRequest, 'read-2'))).toEqual(['text', 'text'])
      expect(blockTypes(toolResultBlocks(resumedRequest, 'read-3'))).toEqual(['text', 'image'])
      expect(blockTypes(toolResultBlocks(resumedRequest, 'read-4'))).toEqual(['text', 'image'])
      expect(resumedRequest.imageReads.slice(readsBefore)).toEqual([idOf(img3), idOf(img4)])
      const onDisk = loadNativeSessionLogSync(stateDir, id)!
      expect(onDisk.neutralEvents!.filter((event) => event.type === 'session/media-offload')).toHaveLength(2)
    } finally {
      await resumedSession.destroy()
    }
  }, 30000)

  it('compacts away pre-floor offload events and resets the media budget', async () => {
    const { cwd, stateDir } = await makeEnv('compact')
    const image = makeFakeImagePort()
    const provider = makeProvider(stateDir, image.port, BUDGET_TWO_IMAGES)
    const { requests, scripts } = scriptProvider(provider, image.reads)
    const session = provider.createSession({
      id: 'offload-compact', cwd, permissionMode: 'bypassPermissions', promptSuggestions: false,
    })
    const core = coreOf(session)
    const frames = collect(session)
    const img1 = png(10, 10)
    const img2 = png(20, 20)
    const img3 = png(30, 30)
    const img4 = png(40, 40)
    const img5 = png(50, 50)
    const img6 = png(60, 60)
    await writeFile(join(cwd, 'shot1.png'), img1)
    await writeFile(join(cwd, 'shot2.png'), img2)
    await writeFile(join(cwd, 'shot3.png'), img3)
    await writeFile(join(cwd, 'shot4.png'), img4)
    await writeFile(join(cwd, 'shot5.png'), img5)
    await writeFile(join(cwd, 'shot6.png'), img6)

    try {
      scripts.push(
        toolCallsTurn([
          { id: 'read-1', name: 'Read', input: { file_path: 'shot1.png' } },
          { id: 'read-2', name: 'Read', input: { file_path: 'shot2.png' } },
        ]),
        textTurn('ONE DONE'),
      )
      enqueue(session, 'read one and two')
      await waitForResults(frames, 1)

      scripts.push(readTurn('read-3', 'shot3.png'), textTurn('TWO DONE'))
      enqueue(session, 'read three')
      await waitForResults(frames, 2)
      await vi.waitFor(
        () => expect(neutralEvents(core).filter((event) => event.type === 'turn/end')).toHaveLength(2),
        { timeout: 10000 },
      )
      expect(offloadEvents(core)).toHaveLength(1)

      await core.compactInPlace('## Objective\n- compacted', {
        uuid: 'compact-1', timestamp: '2026-12-30T00:00:00.000Z',
      })
      expect(core.history).toHaveLength(2)
      expect(neutralEvents(core).some((event) => event.type === 'session/compact')).toBe(true)

      // Budget reset: two new images fit again, with no offload event after the floor.
      scripts.push(
        toolCallsTurn([
          { id: 'read-4', name: 'Read', input: { file_path: 'shot4.png' } },
          { id: 'read-5', name: 'Read', input: { file_path: 'shot5.png' } },
        ]),
        textTurn('AFTER COMPACT'),
      )
      enqueue(session, 'read four five')
      await waitForResults(frames, 3)
      const afterCompact = requests.at(-1)!
      expect(blockTypes(toolResultBlocks(afterCompact, 'read-4'))).toEqual(['text', 'image'])
      expect(blockTypes(toolResultBlocks(afterCompact, 'read-5'))).toEqual(['text', 'image'])
      // The pre-compact event is still in the log but outside the active floor.
      expect(offloadEvents(core)).toHaveLength(1)
      expect(historyShape(core.history)).toEqual(historyShape(historyFromEvents(neutralEvents(core))))

      // A third post-compact image offloads the oldest post-compact image.
      scripts.push(readTurn('read-6', 'shot6.png'), textTurn('AFTER COMPACT OFFLOAD'))
      enqueue(session, 'read six')
      await waitForResults(frames, 4)
      const events = offloadEvents(core)
      expect(events).toHaveLength(2)
      expect(events[1]!.data.occurrences).toEqual([
        { messageId: durableToolResultId(core, 'read-4'), blockIndex: 1 },
      ])
      const lastRequest = requests.at(-1)!
      expect(blockTypes(toolResultBlocks(lastRequest, 'read-4'))).toEqual(['text', 'text'])
      expect(blockTypes(toolResultBlocks(lastRequest, 'read-5'))).toEqual(['text', 'image'])
      expect(blockTypes(toolResultBlocks(lastRequest, 'read-6'))).toEqual(['text', 'image'])
      expect(historyShape(core.history)).toEqual(historyShape(historyFromEvents(neutralEvents(core))))
    } finally {
      await session.destroy()
    }
  }, 30000)

  it('replaces media blocks in ephemeral histories in memory without logging', async () => {
    const { cwd, stateDir } = await makeEnv('ephemeral')
    const image = makeFakeImagePort()
    const provider = makeProvider(stateDir, image.port, 40)
    const { requests } = scriptProvider(provider, image.reads)
    const session = provider.createSession({
      id: 'offload-ephemeral', cwd, permissionMode: 'bypassPermissions', promptSuggestions: false,
    })
    const core = coreOf(session)
    try {
      const refA = await imageRefBlock(image, png(10, 10), 10, 10)
      const refB = await imageRefBlock(image, png(20, 20), 20, 20)
      const refC = await imageRefBlock(image, png(30, 30), 30, 30)
      const refD = await imageRefBlock(image, png(40, 40), 40, 40)
      const messages: any[] = [
        { role: 'user', id: 'eph-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }, refA] },
        { role: 'user', id: 'eph-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }, refB] },
      ]
      const appendMessages: any[] = [
        { role: 'user', id: 'eph-tail-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'tail one' }, refC] },
        { role: 'user', id: 'eph-tail-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'tail two' }, refD] },
      ]
      const historyBefore = core.history.length
      for await (const _event of core.streamFor({
        model: 'claude-sonnet-4-5', system: '', tools: [], messages, appendMessages,
        signal: new AbortController().signal,
      })) { /* drain */ }

      // Four 32-char images exceed the 40-char budget: the three oldest (the two
      // prefix messages and the first tail message) are replaced in place.
      expect(messages[0]!.content[1].type).toBe('text')
      expect(messages[0]!.content[1].text).toContain('image omitted to save request budget')
      expect(messages[1]!.content[1].type).toBe('text')
      expect(appendMessages[0]!.content[1].type).toBe('text')
      expect(appendMessages[1]!.content[1].type).toBe('image')

      const prepared = requests[0]!
      expect(prepared.messages).toHaveLength(4)
      const first = prepared.messages[0]!
      expect(first.content[1].type).toBe('text')
      expect(first.content[1].text).toContain('image omitted to save request budget')
      expect(prepared.messages[3]!.content[1].type).toBe('image')
      expect(JSON.stringify(prepared.messages).match(/"type":"image"/g)).toHaveLength(1)
      // Only the kept image is resolved from the image port.
      expect(prepared.imageReads).toEqual([refD.attachment.id])
      // Ephemeral offload never writes an event or splices the main history.
      expect(offloadEvents(core)).toHaveLength(0)
      expect(core.history).toHaveLength(historyBefore)
    } finally {
      await session.destroy()
    }
  }, 20000)

  it('projects the offloaded placeholder through both wire protocols', async () => {
    const { cwd, stateDir } = await makeEnv('protocols')
    const image = makeFakeImagePort()
    const refA = await imageRefBlock(image, png(10, 10), 10, 10)
    const refB = await imageRefBlock(image, png(20, 20), 20, 20)
    const ephemeral = (): any[] => [
      { role: 'user', id: 'proto-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }, refA] },
      { role: 'user', id: 'proto-2', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }, refB] },
    ]

    // Anthropic (default profile): text placeholder + one image block.
    const anthropicProvider = makeProvider(stateDir, image.port, 40)
    const anthropic = scriptProvider(anthropicProvider, image.reads)
    const anthropicSession = anthropicProvider.createSession({
      id: 'offload-proto-anthropic', cwd, permissionMode: 'bypassPermissions', promptSuggestions: false,
    })
    try {
      for await (const _event of coreOf(anthropicSession).streamFor({
        model: 'claude-sonnet-4-5', system: '', tools: [], messages: ephemeral(),
        signal: new AbortController().signal,
      })) { /* drain */ }
      const prepared = anthropic.requests[0]!
      expect(prepared.messages[0]!.content[1].type).toBe('text')
      expect(prepared.messages[0]!.content[1].text).toContain('image omitted to save request budget')
      expect(prepared.messages[1]!.content[1].type).toBe('image')
      expect(JSON.stringify(prepared.messages).match(/"type":"image"/g)).toHaveLength(1)
    } finally {
      await anthropicSession.destroy()
    }

    // OpenAI chat: the same placeholder text and a single image_url block.
    const openaiProvider = makeProvider(stateDir, image.port, 40)
    const openai = scriptProvider(openaiProvider, image.reads)
    const profile = {
      id: 'oa', name: 'OpenAI', authToken: 'sk-oa', baseUrl: 'https://api.openai.com/v1',
      modelList: ['gpt-4o'], recapModel: '', protocol: 'openai-chat' as const,
    }
    const openaiSession = openaiProvider.createSession({
      id: 'offload-proto-openai', cwd, profile, permissionMode: 'bypassPermissions', promptSuggestions: false,
    } as Parameters<NativeProvider['createSession']>[0])
    try {
      for await (const _event of coreOf(openaiSession).streamFor({
        model: 'gpt-4o', system: '', tools: [], messages: ephemeral(),
        signal: new AbortController().signal,
      })) { /* drain */ }
      const prepared = openai.requests[0]!
      const serialized = JSON.stringify(prepared.messages)
      expect(serialized).toContain('image omitted to save request budget')
      expect(serialized).toContain('"type":"image_url"')
      expect(serialized.match(/"type":"image_url"/g)).toHaveLength(1)
    } finally {
      await openaiSession.destroy()
    }
  }, 20000)
})
