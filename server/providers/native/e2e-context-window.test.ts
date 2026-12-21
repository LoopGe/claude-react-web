// Native model-window compaction through the real provider and SessionManager.
// Both model discovery and model streams are fakes: this suite never performs
// a network request.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { summarizeForCompact } from '../../compact-summary.js'
import { ProviderRegistry } from '../registry.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import { NativeModelContextResolver } from './model-context.js'
import { ApiRequestError } from '../../retry.js'
import { loadNativeSessionLogSync } from './session-log/log.js'
import { projectNeutralEventToLegacy } from './session-log/format.js'
import type { NativeLogEvent } from './session-log/format.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import type { CanonicalEvent } from './canonical.js'

// T6 read-side shrink: a v3 log exposes no live legacy read view. Reconstruct
// the legacy shape from the canonical neutral baseline via the pinned compat
// projection (a v1/v2 log keeps its canonical list); a null snapshot → [].
function legacyEventsOf(snapshot: { header: { id: string }; events: NativeLogEvent[]; neutralEvents?: NativeSessionEvent[] } | null | undefined): NativeLogEvent[] {
  if (!snapshot) return []
  return snapshot.neutralEvents
    ? snapshot.neutralEvents.map((event) => projectNeutralEventToLegacy(event, snapshot.header.id))
    : snapshot.events
}

const { order } = vi.hoisted(() => ({ order: [] as string[] }))

vi.mock('../../compact-summary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../compact-summary.js')>()),
  summarizeForCompact: vi.fn(async () => {
    order.push('summary')
    return 'MOCK SUMMARY'
  }),
}))

function textTurn(text: string, inputTokens: number): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: inputTokens, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

type Frame = Record<string, any>

const managers: SessionManager[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const sm of managers) await sm.shutdown()
  managers.length = 0
  await new Promise((resolve) => setTimeout(resolve, 80))
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  dirs.length = 0
  order.length = 0
  // Reset (not just clear) so a per-test one-shot override cannot leak into
  // the next test; the factory's default implementation is restored.
  vi.mocked(summarizeForCompact).mockReset()
})

describe('native model-window compaction', () => {
  it('compacts old history against the smaller window before the next model stream', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sm-native-window-'))
    dirs.push(dir)
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const retrieve = vi.fn(async (route: { model: string }) =>
      route.model === 'large' ? { contextWindow: 1_000_000 } : { contextWindow: 200_000 })
    const provider = new NativeProvider({
      stateDir: dir,
      modelContext: new NativeModelContextResolver({ discovery: { retrieve } }),
      ports: makeNativePorts({ stateDir: dir }),
    })
    let streamCount = 0
    provider._testStream = async function* () {
      streamCount++
      const current = streamCount
      order.push(`stream:${current}`)
      const events = current === 1
        ? textTurn('large reply', 300_000)
        : textTurn('small reply', 10)
      for (const event of events) yield event
    }
    const registry = new ProviderRegistry()
    registry.register(provider)
    const sm = new SessionManager({ store, providers: registry })
    managers.push(sm)

    const info = await sm.create({ cwd: dir, model: 'large', provider: 'native', title: 'window-switch' })
    const sub = sm.subscribe(info.id)
    const frames: Frame[] = []
    void (async () => {
      for await (const frame of sub.iterable) frames.push(frame as Frame)
    })()
    try {
      await sm.send(info.id, 'large prompt')
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
      }, { timeout: 5000 })
      expect(order).toEqual(['stream:1'])
      expect(summarizeForCompact).not.toHaveBeenCalled()

      const live = (sm as unknown as {
        sessions: Map<string, { runtime: { transcript: { history: Frame[] } }; services: { handle: {
            compactInPlace: (summary: string, opts: { uuid: string; timestamp: string }) => Promise<void>
          } } }>
      }).sessions.get(info.id)!
      const compactInPlace = live.services.handle.compactInPlace.bind(live.services.handle)
      live.services.handle.compactInPlace = vi.fn(async (summary, opts) => {
        order.push('compact')
        await compactInPlace(summary, opts)
      })

      await sm.setModel(info.id, 'small')
      await sm.send(info.id, 'small prompt')
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(2)
      }, { timeout: 5000 })

      expect(order).toEqual(['stream:1', 'summary', 'compact', 'stream:2'])
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      const retained = JSON.stringify(live.runtime.transcript.history)
      expect(live.runtime.transcript.history.some((frame) => frame.subtype === 'compact_boundary')).toBe(true)
      expect(retained).toContain('MOCK SUMMARY')
      expect(retained).toContain('small prompt')
      expect(retained).toContain('small reply')
      // Compact is an append: the pre-compact turn stays visible above the
      // marker (retain-history); only the MODEL history floors at the compact.
      expect(retained).toContain('large prompt')
      expect(retained).toContain('large reply')

      await vi.waitFor(() => {
        const events = legacyEventsOf(loadNativeSessionLogSync(dir, info.id))
        expect(events.some((event) =>
          event.type === 'session/compact' && event.text === 'MOCK SUMMARY')).toBe(true)
        expect(JSON.stringify(events)).toContain('small reply')
      }, { timeout: 5000 })
      const events = legacyEventsOf(loadNativeSessionLogSync(dir, info.id))
      expect(events.some((event) => /capacity|model-context|context-window/i.test(event.type))).toBe(false)
    } finally {
      sub.unsubscribe()
    }
  }, 20000)

  it('compacts between rounds of one turn when the pre-round estimate crosses the pinned threshold', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sm-native-midturn-'))
    dirs.push(dir)
    await writeFile(join(dir, 'note.txt'), 'hello')
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const provider = new NativeProvider({
      stateDir: dir,
      modelContext: new NativeModelContextResolver({
        discovery: { retrieve: async () => ({ contextWindow: 1_000_000 }) },
      }),
      ports: makeNativePorts({ stateDir: dir }),
    })
    const requests: Array<{ messages: unknown[] }> = []
    let streamCount = 0
    provider._testStream = async function* (req: { messages: unknown[] }) {
      streamCount++
      const current = streamCount
      order.push(`stream:${current}`)
      requests.push({ messages: structuredClone(req.messages) })
      if (current === 1) {
        const events: CanonicalEvent[] = [
          { kind: 'message_start', usage: { input_tokens: 90_000, output_tokens: 1 } },
          { kind: 'block_start', index: 0, block: { type: 'tool_use', id: 'tu-read', name: 'Read' } },
          { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify({ file_path: join(dir, 'note.txt') }) } },
          { kind: 'block_end', index: 0 },
          { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
        ]
        for (const event of events) yield event
        return
      }
      for (const event of textTurn('mid-turn done', 10)) yield event
    }
    const registry = new ProviderRegistry()
    registry.register(provider)
    const sm = new SessionManager({ store, providers: registry })
    managers.push(sm)
    const info = await sm.create({
      cwd: dir,
      model: 'test-model',
      provider: 'native',
      title: 'mid-turn',
      permissionMode: 'bypassPermissions',
      // Pin 150000: threshold = min(120000, 150000−20000−65536) = 64464.
      settings: { autoCompactWindow: 150_000 },
    } as unknown as Parameters<typeof sm.create>[0])
    const sub = sm.subscribe(info.id)
    const frames: Frame[] = []
    void (async () => {
      for await (const frame of sub.iterable) frames.push(frame as Frame)
    })()
    try {
      const live = (sm as unknown as {
        sessions: Map<string, { runtime: { transcript: { history: Frame[] } }; services: { handle: { compactInPlace: (summary: string, opts: { uuid: string; timestamp: string }) => Promise<void> } } }>
      }).sessions.get(info.id)!
      const compactInPlace = live.services.handle.compactInPlace.bind(live.services.handle)
      live.services.handle.compactInPlace = vi.fn(async (summary, opts) => {
        order.push('compact')
        await compactInPlace(summary, opts)
      })
      await sm.send(info.id, 'first prompt')
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
      }, { timeout: 10000 })
      expect(order).toEqual(['stream:1', 'summary', 'compact', 'stream:2'])
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      // The second round request is built from the compacted model history.
      expect(JSON.stringify(requests[1].messages)).toContain('MOCK SUMMARY')
      expect(JSON.stringify(requests[1].messages)).not.toContain('first prompt')
      // The live surface shows the divider + summary and retains the pre-compact turn.
      expect(frames.some((frame) =>
        frame.type === 'system' && frame.subtype === 'compact_boundary')).toBe(true)
      const result = frames.find((frame) => frame.type === 'result')
      expect(result?.result).toBe('mid-turn done')
      expect(result?.is_error).not.toBe(true)
      const retained = JSON.stringify(live.runtime.transcript.history)
      expect(retained).toContain('first prompt')
      expect(retained).toContain('MOCK SUMMARY')
      await vi.waitFor(() => {
        const events = legacyEventsOf(loadNativeSessionLogSync(dir, info.id))
        expect(events.some((event) =>
          event.type === 'session/compact' && event.text === 'MOCK SUMMARY')).toBe(true)
      }, { timeout: 5000 })
    } finally {
      sub.unsubscribe()
    }
  }, 20000)

  it('fails open when the summarizer rejects, preserving the original history', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sm-native-midturn-fail-'))
    dirs.push(dir)
    await writeFile(join(dir, 'note.txt'), 'hello')
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const provider = new NativeProvider({
      stateDir: dir,
      modelContext: new NativeModelContextResolver({
        discovery: { retrieve: async () => ({ contextWindow: 1_000_000 }) },
      }),
      ports: makeNativePorts({ stateDir: dir }),
    })
    const requests: Array<{ messages: unknown[] }> = []
    let streamCount = 0
    provider._testStream = async function* (req: { messages: unknown[] }) {
      streamCount++
      const current = streamCount
      order.push(`stream:${current}`)
      requests.push({ messages: structuredClone(req.messages) })
      if (current === 1) {
        const events: CanonicalEvent[] = [
          { kind: 'message_start', usage: { input_tokens: 90_000, output_tokens: 1 } },
          { kind: 'block_start', index: 0, block: { type: 'tool_use', id: 'tu-read', name: 'Read' } },
          { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify({ file_path: join(dir, 'note.txt') }) } },
          { kind: 'block_end', index: 0 },
          { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
        ]
        for (const event of events) yield event
        return
      }
      for (const event of textTurn('mid-turn done', 10)) yield event
    }
    const registry = new ProviderRegistry()
    registry.register(provider)
    const sm = new SessionManager({ store, providers: registry })
    managers.push(sm)
    const info = await sm.create({
      cwd: dir,
      model: 'test-model',
      provider: 'native',
      title: 'mid-turn-fail',
      permissionMode: 'bypassPermissions',
      settings: { autoCompactWindow: 150_000 },
    } as unknown as Parameters<typeof sm.create>[0])
    const sub = sm.subscribe(info.id)
    const frames: Frame[] = []
    void (async () => {
      for await (const frame of sub.iterable) frames.push(frame as Frame)
    })()
    try {
      const live = (sm as unknown as {
        sessions: Map<string, { runtime: { transcript: { history: Frame[] } }; services: { handle: { compactInPlace: (summary: string, opts: { uuid: string; timestamp: string }) => Promise<void> } } }>
      }).sessions.get(info.id)!
      const compactInPlace = live.services.handle.compactInPlace.bind(live.services.handle)
      live.services.handle.compactInPlace = vi.fn(async (summary, opts) => {
        order.push('compact')
        await compactInPlace(summary, opts)
      })
      // The summarizer refuses to hand back a truncated summary: the compact
      // must fail open and leave the model history untouched.
      vi.mocked(summarizeForCompact).mockRejectedValueOnce(
        new Error('compact summary still truncated at max_tokens; preserving the original history'),
      )
      await sm.send(info.id, 'first prompt')
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
      }, { timeout: 10000 })
      expect(order).toEqual(['stream:1', 'stream:2'])
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(requests[1].messages)).toContain('first prompt')
      expect(JSON.stringify(requests[1].messages)).not.toContain('MOCK SUMMARY')
      expect(frames.some((frame) =>
        frame.type === 'system' && frame.subtype === 'compact_boundary')).toBe(false)
      const events = legacyEventsOf(loadNativeSessionLogSync(dir, info.id))
      expect(events.some((event) => event.type === 'session/compact')).toBe(false)
      const result = frames.find((frame) => frame.type === 'result')
      expect(result?.result).toBe('mid-turn done')
      expect(result?.is_error).not.toBe(true)
    } finally {
      sub.unsubscribe()
    }
  }, 20000)

  it('recovers a context-overflow error with compaction and retries the failed round', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sm-native-overflow-'))
    dirs.push(dir)
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const provider = new NativeProvider({
      stateDir: dir,
      modelContext: new NativeModelContextResolver({
        discovery: { retrieve: async () => ({ contextWindow: 1_000_000 }) },
      }),
      ports: makeNativePorts({ stateDir: dir }),
    })
    const overflow = new ApiRequestError(
      'Anthropic API 400: prompt is too long: 210000 tokens > 200000 maximum',
      400,
      false,
      undefined,
      'CONTEXT_WINDOW_EXCEEDED',
    )
    const requests: Array<{ messages: unknown[] }> = []
    let streamCount = 0
    provider._testStream = async function* (req: { messages: unknown[] }) {
      streamCount++
      order.push(`stream:${streamCount}`)
      requests.push({ messages: structuredClone(req.messages) })
      if (streamCount === 1) throw overflow
      for (const event of textTurn('recovered reply', 10)) yield event
    }
    const registry = new ProviderRegistry()
    registry.register(provider)
    const sm = new SessionManager({ store, providers: registry })
    managers.push(sm)
    const info = await sm.create({ cwd: dir, model: 'test-model', provider: 'native', title: 'overflow' })
    const sub = sm.subscribe(info.id)
    const frames: Frame[] = []
    void (async () => {
      for await (const frame of sub.iterable) frames.push(frame as Frame)
    })()
    try {
      const live = (sm as unknown as {
        sessions: Map<string, { runtime: { transcript: { history: Frame[] } }; services: { handle: { compactInPlace: (summary: string, opts: { uuid: string; timestamp: string }) => Promise<void> } } }>
      }).sessions.get(info.id)!
      const compactInPlace = live.services.handle.compactInPlace.bind(live.services.handle)
      live.services.handle.compactInPlace = vi.fn(async (summary, opts) => {
        order.push('compact')
        await compactInPlace(summary, opts)
      })
      await sm.send(info.id, 'overflow prompt')
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
      }, { timeout: 10000 })
      expect(order).toEqual(['stream:1', 'summary', 'compact', 'stream:2'])
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(requests[1].messages)).toContain('MOCK SUMMARY')
      expect(JSON.stringify(requests[1].messages)).not.toContain('overflow prompt')
      const result = frames.find((frame) => frame.type === 'result')
      expect(result?.result).toBe('recovered reply')
      expect(result?.is_error).not.toBe(true)
      await vi.waitFor(() => {
        const events = legacyEventsOf(loadNativeSessionLogSync(dir, info.id))
        expect(events.some((event) =>
          event.type === 'session/compact' && event.text === 'MOCK SUMMARY')).toBe(true)
      }, { timeout: 5000 })
    } finally {
      sub.unsubscribe()
    }
  }, 20000)

  it('compacts between turns while queued input keeps the session working', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sm-native-queued-midturn-'))
    dirs.push(dir)
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const provider = new NativeProvider({
      stateDir: dir,
      modelContext: new NativeModelContextResolver({
        discovery: { retrieve: async () => ({ contextWindow: 1_000_000 }) },
      }),
      ports: makeNativePorts({ stateDir: dir }),
    })
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const requests: Array<{ messages: unknown[] }> = []
    let streamCount = 0
    provider._testStream = async function* (req: { messages: unknown[] }) {
      streamCount++
      const current = streamCount
      order.push(`stream:${current}`)
      requests.push({ messages: structuredClone(req.messages) })
      if (current === 1) {
        await gate
        for (const event of textTurn('first reply', 90_000)) yield event
        return
      }
      for (const event of textTurn('second reply', 10)) yield event
    }
    const registry = new ProviderRegistry()
    registry.register(provider)
    const sm = new SessionManager({ store, providers: registry })
    managers.push(sm)
    const info = await sm.create({
      cwd: dir,
      model: 'test-model',
      provider: 'native',
      title: 'queued-mid-turn',
      settings: { autoCompactWindow: 150_000 },
    } as unknown as Parameters<typeof sm.create>[0])
    const sub = sm.subscribe(info.id)
    const frames: Frame[] = []
    void (async () => {
      for await (const frame of sub.iterable) frames.push(frame as Frame)
    })()
    try {
      const live = (sm as unknown as {
        sessions: Map<string, { runtime: { transcript: { history: Frame[] } }; services: { handle: { compactInPlace: (summary: string, opts: { uuid: string; timestamp: string }) => Promise<void> } } }>
      }).sessions.get(info.id)!
      const compactInPlace = live.services.handle.compactInPlace.bind(live.services.handle)
      live.services.handle.compactInPlace = vi.fn(async (summary, opts) => {
        order.push('compact')
        await compactInPlace(summary, opts)
      })
      const firstSend = sm.send(info.id, 'first prompt')
      await vi.waitFor(() => expect(order).toEqual(['stream:1']), { timeout: 5000 })
      // Queued while turn 1 is in flight: the session never goes idle between turns.
      await sm.send(info.id, 'second prompt')
      releaseFirst()
      await firstSend
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(2)
      }, { timeout: 10000 })
      expect(order).toEqual(['stream:1', 'summary', 'compact', 'stream:2'])
      expect(summarizeForCompact).toHaveBeenCalledTimes(1)
      // The queued prompt was already in the live history when the working
      // session compacted, so the summarizer saw it and the next request
      // streams from the compacted checkpoint.
      expect(JSON.stringify(vi.mocked(summarizeForCompact).mock.calls[0][0])).toContain('second prompt')
      expect(JSON.stringify(requests[1].messages)).toContain('MOCK SUMMARY')
    } finally {
      releaseFirst()
      sub.unsubscribe()
    }
  }, 20000)

  it('exposes a provider-anchored composition through the manager after a turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sm-native-composition-'))
    dirs.push(dir)
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const retrieve = vi.fn(async () => ({ contextWindow: 200_000 }))
    const provider = new NativeProvider({
      stateDir: dir,
      modelContext: new NativeModelContextResolver({ discovery: { retrieve } }),
      ports: makeNativePorts({ stateDir: dir }),
    })
    provider._testStream = async function* () {
      for (const event of textTurn('reply', 100_000)) yield event
    }
    const registry = new ProviderRegistry()
    registry.register(provider)
    const sm = new SessionManager({ store, providers: registry })
    managers.push(sm)

    const info = await sm.create({ cwd: dir, model: 'small', provider: 'native', title: 'composition' })
    const sub = sm.subscribe(info.id)
    const frames: Frame[] = []
    void (async () => {
      for await (const frame of sub.iterable) frames.push(frame as Frame)
    })()
    try {
      await sm.send(info.id, 'prompt')
      await vi.waitFor(() => {
        expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1)
      }, { timeout: 5000 })
      // The manager's public context-usage path (route → adapter → core):
      // used rows sum to the real sample, Messages is the residual.
      const usage = (await sm.contextUsage(info.id)) as {
        totalTokens: number
        categories: Array<{ name: string; tokens: number; kind: string }>
        window?: { measured: number; limit: number }
        buckets?: Array<{ id: string; tokens: number }>
        steps?: Array<{ prompt: number; delta: number }>
        reconcile?: { kind: string }
        cache?: { last: { input: number }; session: { input: number }; misses: number }
        unattributedTokens?: number
      }
      expect(usage.totalTokens).toBe(100_000)
      const used = usage.categories.filter((c) => c.kind === 'used')
      expect(used.reduce((s, c) => s + c.tokens, 0)).toBe(100_000)
      expect(used.some((c) => c.name === 'Messages')).toBe(true)
      // The structured breakdown rides alongside the legacy rows.
      expect(usage.window?.measured).toBe(100_000)
      expect(usage.window?.limit).toBe(200_000)
      expect(usage.steps).toHaveLength(1)
      expect(usage.steps?.[0]?.prompt).toBe(100_000)
      expect(usage.buckets?.map((b) => b.id)).toEqual(expect.arrayContaining(['baseline', 'tool_catalog', 'chat']))
      expect(usage.reconcile?.kind).toBe('under')
      expect(usage.unattributedTokens).toBe(100_000 - usage.buckets!.reduce((s, b) => s + b.tokens, 0))
      expect(usage.cache?.last.input).toBe(100_000)
    } finally {
      sub.unsubscribe()
    }
  }, 20000)
})
