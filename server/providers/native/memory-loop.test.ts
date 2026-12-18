// Native core memory-loop seam tests: when a plugin-backed memoryLoop port is
// supplied, the core routes roots/section/recall/turn-end through it (never the
// legacy auto-memory port), keeps the supplement + memory_recall frame wiring,
// degrades fail-soft, and exposes the generic background-agent launcher.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import type { NativeAutoMemoryPort, NativeMemoryLoopPort } from './ports.js'
import type { CanonicalEvent } from './canonical.js'

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

let userMsgSeq = 0
function userMsg(text: string) {
  return {
    type: 'user' as const,
    message: { role: 'user' as const, content: text },
    parent_tool_use_id: null,
    session_id: '',
    uuid: `ml-u-${++userMsgSeq}`,
  }
}

type Frame = Record<string, any>

const tempDirs: string[] = []
let previousConfigDir: string | undefined
let previousHome: string | undefined
let previousProfile: string | undefined

beforeEach(async () => {
  const configDir = await mkdtemp(join(tmpdir(), 'native-memory-loop-config-'))
  const homeDir = await mkdtemp(join(tmpdir(), 'native-memory-loop-home-'))
  tempDirs.push(configDir, homeDir)
  await mkdir(join(homeDir, '.agents', 'skills'), { recursive: true })
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  previousHome = process.env.HOME
  previousProfile = process.env.USERPROFILE
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
})

afterEach(async () => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = previousProfile
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function forbiddenLegacyPort(legacyCalls: string[]): NativeAutoMemoryPort {
  const deny = (name: string) => async () => {
    legacyCalls.push(name)
    throw new Error(`legacy auto-memory port ${name} must not be called`)
  }
  return {
    resolve: deny('resolve') as never,
    listCandidates: deny('listCandidates') as never,
    readIndex: deny('readIndex') as never,
    readMemoryFile: deny('readMemoryFile') as never,
    readStore: deny('readStore') as never,
    listSessionsTouchedSince: deny('listSessionsTouchedSince') as never,
    readDreamState: deny('readDreamState') as never,
    claimDream: deny('claimDream') as never,
    releaseDream: deny('releaseDream') as never,
  }
}

async function makeFixture(loopUntil: (ownDir: string) => Partial<NativeMemoryLoopPort>) {
  const stateDir = await mkdtemp(join(tmpdir(), 'native-memory-loop-'))
  tempDirs.push(stateDir)
  const cwd = await mkdtemp(join(tmpdir(), 'native-memory-loop-cwd-'))
  tempDirs.push(cwd)
  const ownDir = join(stateDir, 'native-memory', 'project')
  const legacyCalls: string[] = []
  const legacyAutoMemory = forbiddenLegacyPort(legacyCalls)
  const provider = new NativeProvider({
    stateDir,
    ports: makeNativePorts({ stateDir, autoMemory: legacyAutoMemory }),
  })
  const requests: Array<{ system: string; messages: unknown[] }> = []
  const scripts: CanonicalEvent[][] = []
  ;(provider as unknown as { _testStream: unknown })._testStream = async function* (req: {
    system: string
    messages: unknown[]
  }) {
    requests.push({ system: req.system, messages: structuredClone(req.messages) })
    for (const ev of scripts.shift() ?? []) yield ev
  }

  const calls: string[] = []
  const loop: NativeMemoryLoopPort = {
    ready: vi.fn(async () => {
      calls.push('ready')
    }),
    roots: vi.fn(() => ({ ownDir, external: [] })),
    section: vi.fn(async () => {
      calls.push('section')
      return '# Memory\n\nPLUGIN SECTION'
    }),
    recall: vi.fn(async (input) => {
      calls.push(`recall:${input.queryText}`)
      return { text: 'PLUGIN RECALL TEXT', entries: [{ path: join(ownDir, 'fact.md') }] }
    }),
    turnSettled: vi.fn(() => {
      calls.push('turnSettled')
    }),
    ...loopUntil(ownDir),
  }

  return { provider, loop, calls, legacyCalls, requests, scripts, ownDir, cwd }
}

async function collect(session: { messages: AsyncIterable<unknown> }): Promise<Frame[]> {
  const frames: Frame[] = []
  void (async () => {
    for await (const f of session.messages) frames.push(f as Frame)
  })()
  return frames
}

async function sendTurn(
  session: { enqueueUserMessage: (m: never) => void },
  frames: Frame[],
  text: string,
): Promise<void> {
  const before = frames.filter((f) => f.type === 'result').length
  session.enqueueUserMessage(userMsg(text) as never)
  await vi.waitFor(() => {
    expect(frames.filter((f) => f.type === 'result')).toHaveLength(before + 1)
  }, { timeout: 8000 })
}

describe('native memory loop seam', () => {
  it('routes section, recall, roots and turn-end through the loop (bypassing legacy port)', async () => {
    const fx = await makeFixture(() => ({}))
    const session = fx.provider.createSession({ id: 'ml-1', cwd: fx.cwd, memoryLoop: fx.loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('hello loop'))
    try {
      await sendTurn(session, frames, 'what did we learn?')

      expect(fx.legacyCalls).toEqual([])
      expect(fx.loop.ready).toHaveBeenCalledTimes(1)
      expect(fx.loop.recall).toHaveBeenCalledTimes(1)
      const recallInput = vi.mocked(fx.loop.recall).mock.calls[0][0]
      expect(recallInput.queryText).toBe('what did we learn?')
      expect(Array.isArray(recallInput.readPaths)).toBe(true)
      expect(recallInput.signal).toBeInstanceOf(AbortSignal)
      expect(fx.loop.section).toHaveBeenCalledTimes(1)
      const sectionSignal = vi.mocked(fx.loop.section).mock.calls[0][0]
      expect(sectionSignal).toBeInstanceOf(AbortSignal)
      await vi.waitFor(() => expect(fx.loop.turnSettled).toHaveBeenCalledTimes(1))

      // The plugin section is in the main-turn system prompt.
      expect(fx.requests[0].system).toContain('# Memory\n\nPLUGIN SECTION')
      // The recall text was injected into model history as a memory supplement.
      expect(JSON.stringify(fx.requests[0].messages)).toContain('PLUGIN RECALL TEXT')
      // The memory/recall card frame is emitted from the returned entries.
      const card = frames.find((f) => f.type === 'system' && f.subtype === 'memory_recall')
      expect(card).toBeDefined()
      expect(card!.mode).toBe('select')
      expect(card!.memories).toEqual([{ path: join(fx.ownDir, 'fact.md'), scope: 'personal' }])
      // The core exposes the live loop roots for host containment.
      expect(session.getAutoMemoryRoots?.()).toEqual({ ownDir: fx.ownDir, external: [] })
      // Ordering: ready settles before recall/section; turn-end runs last.
      expect(fx.calls[0]).toBe('ready')
      expect(fx.calls.indexOf('recall:what did we learn?')).toBeGreaterThan(0)
      expect(fx.calls.indexOf('section')).toBeGreaterThan(0)
      expect(fx.calls.at(-1)).toBe('turnSettled')
    } finally {
      await session.destroy()
    }
  })

  it('skips every memory callback when the loop reports no roots (disabled)', async () => {
    const fx = await makeFixture(() => ({ roots: vi.fn(() => null) }))
    const session = fx.provider.createSession({ id: 'ml-off', cwd: fx.cwd, memoryLoop: fx.loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('no memory'))
    try {
      await sendTurn(session, frames, 'anything?')
      expect(fx.loop.ready).toHaveBeenCalledTimes(1)
      expect(fx.loop.recall).not.toHaveBeenCalled()
      expect(fx.loop.section).not.toHaveBeenCalled()
      expect(fx.loop.turnSettled).not.toHaveBeenCalled()
      expect(fx.legacyCalls).toEqual([])
      expect(fx.requests[0].system).not.toContain('PLUGIN SECTION')
      expect(frames.find((f) => f.type === 'system' && f.subtype === 'memory_recall')).toBeUndefined()
      expect(session.getAutoMemoryRoots?.()).toBeNull()
    } finally {
      await session.destroy()
    }
  })

  it('degrades fail-soft when loop callbacks throw or reject', async () => {
    const fx = await makeFixture(() => ({
      section: vi.fn(async () => {
        throw new Error('section boom')
      }),
      recall: vi.fn(async () => {
        throw new Error('recall boom')
      }),
      turnSettled: vi.fn(async () => {
        throw new Error('turn-end boom')
      }),
    }))
    const session = fx.provider.createSession({ id: 'ml-fail', cwd: fx.cwd, memoryLoop: fx.loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('still fine'))
    try {
      await sendTurn(session, frames, 'keep going')
      const result = frames.filter((f) => f.type === 'result').at(-1)!
      expect(result.is_error).not.toBe(true)
      expect(result.result).toBe('still fine')
      await vi.waitFor(() => expect(fx.loop.turnSettled).toHaveBeenCalledTimes(1))
    } finally {
      await session.destroy()
    }
  })

  it('degrades fail-soft when the loop roots() getter throws', async () => {
    const fx = await makeFixture(() => ({
      roots: vi.fn(() => {
        throw new Error('roots boom')
      }),
    }))
    const session = fx.provider.createSession({ id: 'ml-roots-fail', cwd: fx.cwd, memoryLoop: fx.loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('ok without roots'))
    try {
      await sendTurn(session, frames, 'still working')
      const result = frames.filter((f) => f.type === 'result').at(-1)!
      expect(result.is_error).not.toBe(true)
      expect(result.result).toBe('ok without roots')
      expect(fx.loop.recall).not.toHaveBeenCalled()
      expect(fx.loop.section).not.toHaveBeenCalled()
      expect(fx.loop.turnSettled).not.toHaveBeenCalled()
      expect(session.getAutoMemoryRoots?.()).toBeNull()
    } finally {
      await session.destroy()
    }
  })

  it('exposes launchBackgroundAgent on the session handle as a generic nested run', async () => {
    const fx = await makeFixture(() => ({}))
    const session = fx.provider.createSession({ id: 'ml-bg', cwd: fx.cwd, memoryLoop: fx.loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('main done'))
    fx.scripts.push(textTurn('consolidated'))
    try {
      await sendTurn(session, frames, 'hello')
      const handle = await session.launchBackgroundAgent!({
        prompt: 'consolidate the memory store',
        systemSection: '# Memory\n\nSUBAGENT SECTION',
        tools: ['Read', 'Write', 'Edit'],
        extraRoots: { write: [fx.ownDir], read: [fx.ownDir] },
        model: 'aux',
        label: 'Memory consolidation',
        subagentType: 'dream',
        silentCompletion: true,
        usageCaller: 'dream',
      })
      expect(handle.runId.startsWith('dream-')).toBe(true)
      const settled = await handle.settled
      expect(settled).toEqual({ isError: false, text: 'consolidated' })
      const bgRequest = fx.requests.at(-1)!
      expect(bgRequest.system).toContain('# Memory\n\nSUBAGENT SECTION')
      expect(JSON.stringify(bgRequest.messages)).toContain('consolidate the memory store')
    } finally {
      await session.destroy()
    }
  })
})
