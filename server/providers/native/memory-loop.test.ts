// Native core memory-loop seam tests: when a plugin-backed memoryLoop port is
// supplied, the core routes roots/section/recall/turn-end through it (never the
// legacy auto-memory port), keeps the supplement + memory_recall frame wiring,
// degrades fail-soft, and exposes the generic background-agent launcher.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import type { NativeMemoryLoopPort } from './ports.js'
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

async function makeFixture(loopUntil: (ownDir: string) => Partial<NativeMemoryLoopPort>) {
  const stateDir = await mkdtemp(join(tmpdir(), 'native-memory-loop-'))
  tempDirs.push(stateDir)
  const cwd = await mkdtemp(join(tmpdir(), 'native-memory-loop-cwd-'))
  tempDirs.push(cwd)
  const ownDir = join(stateDir, 'native-memory', 'project')
  const provider = new NativeProvider({ stateDir, ports: makeNativePorts({ stateDir }) })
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

  return { provider, loop, calls, requests, scripts, ownDir, cwd }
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
      // Ordering: ready settles before recall/section; turn-end runs last.
      expect(fx.calls[0]).toBe('ready')
      expect(fx.calls.indexOf('recall:what did we learn?')).toBeGreaterThan(0)
      expect(fx.calls.indexOf('section')).toBeGreaterThan(0)
      expect(fx.calls.at(-1)).toBe('turnSettled')
    } finally {
      await session.destroy()
    }
  })

  it('a disabled provider (null roots, null callbacks) leaves no section, recall or dream effect', async () => {
    // The host adapter owns the disabled check: with no usable roots its
    // section/recall return null and turnSettled no-ops. The core delegates
    // (it does not gate the async callbacks on its sync roots view).
    const fx = await makeFixture(() => ({
      roots: vi.fn(() => null),
      section: vi.fn(async () => null),
      recall: vi.fn(async () => null),
      turnSettled: vi.fn(() => {}),
    }))
    const session = fx.provider.createSession({ id: 'ml-off', cwd: fx.cwd, memoryLoop: fx.loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('no memory'))
    try {
      await sendTurn(session, frames, 'anything?')
      expect(fx.loop.ready).toHaveBeenCalledTimes(1)
      expect(fx.loop.recall).toHaveBeenCalledTimes(1)
      expect(fx.loop.section).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(fx.loop.turnSettled).toHaveBeenCalledTimes(1))
      expect(fx.requests[0].system).not.toContain('PLUGIN SECTION')
      expect(frames.find((f) => f.type === 'system' && f.subtype === 'memory_recall')).toBeUndefined()
    } finally {
      await session.destroy()
    }
  })

  it('first turn after a provider switch: null sync roots view does not gate async callbacks', async () => {
    // MemoryLoopHost.usable() returns null while a provider change refreshes
    // in the background; section()/recall()/turnSettled() await ensureUsable()
    // and would resolve the fresh roots. The core must delegate rather than
    // gate on the sync roots view, or the first turn after a switch silently
    // skips section/recall/dream.
    const fx = await makeFixture(() => ({}))
    let refreshed = false
    const switched: NativeMemoryLoopPort = {
      ready: vi.fn(async () => {}),
      roots: vi.fn(() => (refreshed ? { ownDir: fx.ownDir, external: [] } : null)),
      section: vi.fn(async () => {
        refreshed = true
        return '# Memory\n\nSWITCHED SECTION'
      }),
      recall: vi.fn(async () => {
        refreshed = true
        return { text: 'SWITCHED RECALL TEXT', entries: [{ path: join(fx.ownDir, 'fact.md') }] }
      }),
      turnSettled: vi.fn(async () => {
        refreshed = true
      }),
    }
    const session = fx.provider.createSession({ id: 'ml-switch', cwd: fx.cwd, memoryLoop: switched })
    const frames = await collect(session)
    fx.scripts.push(textTurn('after switch'))
    try {
      expect(switched.roots()).toBeNull()
      await sendTurn(session, frames, 'what did we learn?')
      expect(switched.recall).toHaveBeenCalledTimes(1)
      expect(switched.section).toHaveBeenCalledTimes(1)
      expect(fx.requests[0].system).toContain('# Memory\n\nSWITCHED SECTION')
      expect(JSON.stringify(fx.requests[0].messages)).toContain('SWITCHED RECALL TEXT')
      const card = frames.find((f) => f.type === 'system' && f.subtype === 'memory_recall')
      expect(card).toBeDefined()
      expect(card!.memories).toEqual([{ path: join(fx.ownDir, 'fact.md'), scope: 'personal' }])
      await vi.waitFor(() => expect(switched.turnSettled).toHaveBeenCalledTimes(1))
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
    // The sync roots view is containment/broker input (mainExtraRoots catches
    // a throw); the async callbacks still delegate to the adapter and the turn
    // completes without error.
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
      expect(fx.loop.recall).toHaveBeenCalledTimes(1)
      expect(fx.loop.section).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(fx.loop.turnSettled).toHaveBeenCalledTimes(1))
    } finally {
      await session.destroy()
    }
  })

  it('sync memory section (pricing/context parts) clears when the sync roots view goes away', async () => {
    // turnSystemParts' sync readers (context pricing, getContextUsageRaw) fall
    // back to the settled section when no fresh override was awaited. After a
    // settings write disables memory or a provider is switched, the sync roots
    // view turns null — the cached section must not keep pricing/showing the
    // stale # Memory block.
    const fx = await makeFixture(() => ({}))
    let rootsAvailable = true
    const loop: NativeMemoryLoopPort = {
      ready: vi.fn(async () => {}),
      roots: vi.fn(() => (rootsAvailable ? { ownDir: fx.ownDir, external: [] } : null)),
      section: vi.fn(async () => '# Memory\n\nPLUGIN SECTION'),
      recall: vi.fn(async () => null),
      turnSettled: vi.fn(() => {}),
    }
    const session = fx.provider.createSession({ id: 'ml-stale-sync', cwd: fx.cwd, memoryLoop: loop })
    const frames = await collect(session)
    fx.scripts.push(textTurn('hello'))
    const memoryPart = async () => {
      const raw = await session.getContextUsageRaw!({ includePrompt: true }) as {
        parts: Array<{ category?: string; title?: string; text?: string }>
      }
      return raw.parts.find((part) => part.category === 'memory')
    }
    try {
      await sendTurn(session, frames, 'hi')
      // While roots are usable, the settled section is priced/shown sync.
      await vi.waitFor(async () => {
        expect((await memoryPart())?.text).toBe('# Memory\n\nPLUGIN SECTION')
      })
      // Disabled / provider switched: sync roots view disappears, so the sync
      // readers drop the cached section immediately (no stale row until the
      // next main turn's fresh override).
      rootsAvailable = false
      await vi.waitFor(async () => {
        expect(await memoryPart()).toBeUndefined()
      })
    } finally {
      await session.destroy()
    }
  })

  it('exposes the loop roots to host readFile containment (own dir readable)', async () => {
    const fx = await makeFixture(() => ({}))
    await mkdir(fx.ownDir, { recursive: true })
    await writeFile(join(fx.ownDir, 'note.md'), 'MEMORY-BODY', 'utf8')
    const session = fx.provider.createSession({ id: 'ml-read', cwd: fx.cwd, permissionMode: 'bypassPermissions', memoryLoop: fx.loop })
    try {
      await expect(session.readFile?.(join(fx.ownDir, 'note.md'))).resolves.toMatchObject({
        available: true,
        contents: 'MEMORY-BODY',
      })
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
