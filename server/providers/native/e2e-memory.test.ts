// Full-chain memory-plugin e2e through the REAL SessionManager, permission
// broker, memory-loop host adapter and the bundled memory plugin service.
// Only the network edge is mocked (`callAnthropicMessages` for the aux recall
// selector / session title, and the scripted native stream).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { ProviderRegistry } from '../registry.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import { MemoryStoreRegistry } from '../../memory-stores/registry.js'
import { MemoryProviderRegistry } from '../../memory-providers/registry.js'
import { projectSlug } from '../../../shared/project-slug.js'
import { nativeCoreOf } from '../native-host-frame-adapter.js'
import { nativeSessionLogPath, locateNativeSessionLogPathSync } from './session-log/paths.js'
import { neutralEventsOf } from './session-log/neutral-read.js'
import memoryPlugin from '../../../plugins/memory/src/service.js'
import type { PluginCtx } from '../../../packages/plugin-api/src/types.js'
import type { PluginMemoryProviderHandler } from '../../../shared/app-plugins/memory-provider.js'
import type { CanonicalEvent } from './canonical.js'
import { liveSessionOf } from '../../__test-utils__/session.js'

const PLUGIN_ID = 'memory.claude-react-web'

// The aux path now lives host-side (the memory-loop adapter calls
// callAnthropicMessages directly); mock only that function.
const selectorState = vi.hoisted(() => ({
  selection: [] as string[],
  queries: [] as string[],
}))
vi.mock('../../anthropic-api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../anthropic-api.js')>()
  return {
    ...actual,
    callAnthropicMessages: vi.fn(async (req: {
      caller?: string
      userContent?: unknown
    }) => {
      if (req.caller === 'memory_recall_select') {
        selectorState.queries.push(
          typeof req.userContent === 'string' ? req.userContent : JSON.stringify(req.userContent ?? ''),
        )
        return JSON.stringify({ selected_memories: selectorState.selection })
      }
      if (req.caller === 'session-title') return 'Memory E2E Title'
      throw new Error(`unexpected aux caller in memory e2e: ${req.caller}`)
    }),
  }
})

const SESSION_SETTINGS = [{
  id: 'memory',
  title: { en: 'Memory', zh: '记忆' },
  properties: [
    { key: 'autoMemoryEnabled', type: 'boolean' as const, title: { en: 'Auto-memory', zh: '自动记忆' }, default: true },
    { key: 'autoMemoryDirectory', type: 'string' as const, title: { en: 'Memory directory', zh: '记忆目录' } },
    { key: 'autoDreamEnabled', type: 'boolean' as const, title: { en: 'Dream', zh: '整合' }, default: true },
  ],
}]

type Frame = Record<string, any>
type CreateOptions = Parameters<SessionManager['create']>[0]
type Core = {
  history: Array<{ role: string; content: unknown }>
  log: { neutralEvents?: unknown[] | null; events: unknown[] }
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

function toolTurn(id: string, name: string, input: Record<string, unknown>): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify(input) } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
  ]
}

async function dirSnapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  async function walk(cur: string, rel: string): Promise<void> {
    let entries
    try { entries = await readdir(cur, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(cur, entry.name)
      const r = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(full, r)
      else out[r] = await readFile(full, 'utf8')
    }
  }
  await walk(dir, '')
  return out
}

interface Fixture {
  sm: SessionManager
  provider: NativeProvider
  project: string
  stateDir: string
  ownDir: string
  claudeDir: string
  configDir: string
  scripts: CanonicalEvent[][]
  dreamScripts: CanonicalEvent[][]
  dreamFailures: number
  requests: Array<{ system: string; messages: Array<{ role: string; content: unknown }> }>
  pluginConfig: Record<string, unknown>
  storage: Map<string, unknown>
}

const managers: SessionManager[] = []
const sessionIds: Array<{ sm: SessionManager; id: string }> = []
const dirs: string[] = []
const disposers: Array<() => void> = []

function memoryStoresFor(configDir: string): MemoryStoreRegistry {
  const registry = new MemoryStoreRegistry()
  registry.register({
    id: 'test.claude',
    pluginId: 'test',
    title: 'Claude Code',
    resolve: (cwd) => join(configDir, 'projects', projectSlug(cwd), 'memory'),
  })
  return registry
}

async function activatePlugin(
  stateDir: string,
  providers: MemoryProviderRegistry,
  pluginConfig: Record<string, unknown>,
  storage: Map<string, unknown>,
): Promise<PluginMemoryProviderHandler> {
  let handler!: PluginMemoryProviderHandler
  const effects: Array<() => void> = []
  const ctx = {
    pluginId: PLUGIN_ID,
    dataDir: join(stateDir, 'app-plugins', 'data', PLUGIN_ID),
    paths: { stateDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (execute: () => () => void) => {
      const dispose = execute()
      effects.push(dispose)
      return dispose
    },
    config: { get: async () => pluginConfig },
    storage: {
      get: async (_scope: 'global', key: string) =>
        storage.has(key) ? { value: storage.get(key) } : { found: false as const },
      set: async (_scope: 'global', key: string, value: unknown) => {
        storage.set(key, value)
        return { ok: true as const }
      },
      delete: async (_scope: 'global', key: string) => {
        storage.delete(key)
        return { ok: true as const }
      },
    },
    memoryProvider: {
      register: (localId: string, providerHandler: PluginMemoryProviderHandler) => {
        handler = providerHandler
        const dispose = providers.register({
          pluginId: PLUGIN_ID,
          providerId: `${PLUGIN_ID}.${localId}`,
          priority: 100,
          handler: providerHandler,
          assertAllowed: () => {},
        })
        return { dispose }
      },
    },
    commands: { register: () => {} },
    rpc: { register: () => ({ dispose: () => {} }) },
  } as unknown as PluginCtx
  await memoryPlugin.activate(ctx)
  disposers.push(() => effects.splice(0).forEach((d) => d()))
  return handler
}

beforeEach(() => {
  selectorState.selection = []
  selectorState.queries = []
})

afterEach(async () => {
  for (const d of disposers.splice(0)) d()
  for (const { sm, id } of sessionIds) {
    try { await sm.delete(id) } catch { /* already gone */ }
  }
  sessionIds.length = 0
  for (const sm of managers.splice(0)) await sm.shutdown()
  await new Promise((r) => setTimeout(r, 80))
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function setDreamThresholds(fx: Fixture, afterMs: number, sessionCount: number): void {
  fx.pluginConfig['memory.claude-react-web.dreamAfterMs'] = afterMs
  fx.pluginConfig['memory.claude-react-web.dreamSessionCount'] = sessionCount
}

async function makeFixture(opts: { stateDir?: string; project?: string; configDir?: string } = {}): Promise<Fixture> {
  const root = opts.stateDir ? join(opts.stateDir, '..', `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`) : await mkdtemp(join(tmpdir(), 'sm-memory-e2e-'))
  if (!opts.stateDir) dirs.push(root)
  const project = opts.project ?? join(root, 'project')
  const stateDir = opts.stateDir ?? join(root, 'state')
  const configDir = opts.configDir ?? join(root, 'claude-config')
  await mkdir(project, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await mkdir(configDir, { recursive: true })
  const ownDir = join(stateDir, 'native-memory', projectSlug(project))
  const claudeDir = join(configDir, 'projects', projectSlug(project), 'memory')

  const memoryStores = memoryStoresFor(configDir)
  const memoryProviders = new MemoryProviderRegistry()
  const pluginConfig: Record<string, unknown> = {}
  const storage = new Map<string, unknown>()
  await activatePlugin(stateDir, memoryProviders, pluginConfig, storage)

  const store = new SessionStore({ stateDir })
  await store.load()
  const provider = new NativeProvider({ stateDir, ports: makeNativePorts({ stateDir }) })
  const fx: Fixture = {
    sm: null as unknown as SessionManager,
    provider,
    project, stateDir, ownDir, claudeDir, configDir,
    scripts: [], dreamScripts: [], dreamFailures: 0, requests: [],
    pluginConfig, storage,
  }
  provider._testStream = async function* (req: { system: string; messages: unknown }) {
    fx.requests.push({ system: req.system, messages: structuredClone(req.messages) as Array<{ role: string; content: unknown }> })
    if (JSON.stringify(req.messages).includes('memory consolidation agent')) {
      if (fx.dreamFailures > 0) {
        fx.dreamFailures--
        throw new Error('injected dream stream failure')
      }
      const script = fx.dreamScripts.shift()
      if (!script) throw new Error('unexpected dream round: no scripted dream turn queued')
      for (const ev of script) yield ev
      return
    }
    const script = fx.scripts.shift()
    if (!script) throw new Error('unexpected main round: no scripted turn queued')
    for (const ev of script) yield ev
  } as unknown as NativeProvider['_testStream']
  const registry = new ProviderRegistry()
  registry.register(provider)
  const sm = new SessionManager({
    store,
    providers: registry,
    memoryProviders,
    memoryStores,
  })
  sm.setPluginSessionSettingsLookup((pluginId) => pluginId === PLUGIN_ID ? SESSION_SETTINGS : null)
  sm.setMemoryProviderConfigLookup(async () => pluginConfig)
  managers.push(sm)
  fx.sm = sm
  return fx
}

async function createSession(
  fx: Fixture,
  extra: Partial<CreateOptions> & { memory?: { autoMemoryEnabled?: boolean; autoMemoryDirectory?: string; autoDreamEnabled?: boolean } } = {},
): Promise<string> {
  const { memory, ...rest } = extra
  const info = await fx.sm.create({
    cwd: fx.project,
    model: 'test-model',
    provider: 'native',
    title: 'memory-e2e',
    promptSuggestions: false,
    ...rest,
  } as CreateOptions)
  sessionIds.push({ sm: fx.sm, id: info.id })
  if (memory) await fx.sm.setPluginSessionSettings(info.id, PLUGIN_ID, memory)
  return info.id
}

function channel(sm: SessionManager, id: string): { frames: Frame[]; unsubscribe: () => void } {
  const sub = sm.subscribe(id)
  const frames: Frame[] = []
  void (async () => { for await (const f of sub.iterable) frames.push(f as Frame) })()
  return { frames, unsubscribe: () => sub.unsubscribe() }
}

async function sendTurn(fx: Fixture, id: string, frames: Frame[], text = 'run the scripted turn'): Promise<Frame[]> {
  const resultCount = frames.filter((f) => f.type === 'result').length
  const start = frames.length
  await fx.sm.send(id, text)
  await vi.waitFor(() => {
    expect(frames.filter((f) => f.type === 'result')).toHaveLength(resultCount + 1)
  }, { timeout: 8000 })
  return frames.slice(start)
}

function coreOf(sm: SessionManager, id: string): Core {
  const handle = liveSessionOf(sm, id).services.handle
  return nativeCoreOf(handle) as unknown as Core
}

function supplementTexts(core: Core): string[] {
  return neutralEventsOf(core.log as Parameters<typeof neutralEventsOf>[0])
    .filter((e) => e.type === 'session/supplement')
    .map((e) => (e as { data: { text: string } }).data.text)
}

function historyHasRecall(core: Core): boolean {
  return JSON.stringify(core.history).includes('[RECALLED MEMORY]')
}

function toolResult(frames: Frame[], toolUseId: string): Frame | undefined {
  for (const frame of frames) {
    if (frame.type !== 'user' || !Array.isArray(frame.message?.content)) continue
    const block = frame.message.content.find((c: Frame) => c.type === 'tool_result' && c.tool_use_id === toolUseId)
    if (block) return block
  }
  return undefined
}

async function sidecarRecallRow(stateDir: string, id: string): Promise<Frame> {
  const path = join(stateDir, 'transcripts', `${id}.ndjson`)
  let row: Frame | undefined
  await vi.waitFor(async () => {
    const rows = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Frame)
    row = rows.find((r) => r.type === 'system' && r.subtype === 'memory_recall')
    expect(row).toBeDefined()
  })
  return row!
}

const FACT_BODY = 'The user prefers tabs over spaces for indentation.'
const factContent = `---\nname: indent-preference\ndescription: user indentation preference\nmetadata:\n  type: user\n---\n\n${FACT_BODY}\n`

describe('memory plugin full chain', () => {
  it('learn → remember → recall through the plugin memory loop (supplement + card + replay)', async () => {
    const fx = await makeFixture()
    const a = await createSession(fx)
    const ca = channel(fx.sm, a)
    fx.scripts.push(
      toolTurn('write-fact', 'Write', { file_path: join(fx.ownDir, 'fact.md'), content: factContent }),
      toolTurn('write-index', 'Write', { file_path: join(fx.ownDir, 'MEMORY.md'), content: '- [Indent preference](fact.md) — user prefers tabs\n' }),
      textTurn('saved the preference'),
    )
    const aFrames = await sendTurn(fx, a, ca.frames, 'remember my indentation preference')
    expect(toolResult(aFrames, 'write-fact')?.is_error).not.toBe(true)
    expect(toolResult(aFrames, 'write-index')?.is_error).not.toBe(true)
    expect(fx.sm.listPending(a)).toEqual([])
    expect(await readFile(join(fx.ownDir, 'fact.md'), 'utf8')).toBe(factContent)
    ca.unsubscribe()

    selectorState.selection = ['fact.md']
    const b = await createSession(fx)
    const cb = channel(fx.sm, b)
    fx.scripts.push(textTurn('using your remembered preference'))
    const bFrames = await sendTurn(fx, b, cb.frames, 'how should I indent?')

    const recall = bFrames.find((f) => f.type === 'system' && f.subtype === 'memory_recall')
    expect(recall).toBeDefined()
    expect(recall!.mode).toBe('select')
    expect(recall!.memories).toEqual([{ path: join(fx.ownDir, 'fact.md'), scope: 'personal' }])
    expect(recall!.uuid).toEqual(expect.any(String))

    const supplements = supplementTexts(coreOf(fx.sm, b))
    expect(supplements.some((t) => t.startsWith('[RECALLED MEMORY]') && t.includes('## fact.md') && t.includes(FACT_BODY))).toBe(true)
    expect(historyHasRecall(coreOf(fx.sm, b))).toBe(true)
    expect(JSON.stringify(fx.requests.at(-1)!.messages)).toContain('[RECALLED MEMORY]')

    const row = await sidecarRecallRow(fx.stateDir, b)
    expect(row.msg.memories).toEqual([{ path: join(fx.ownDir, 'fact.md'), scope: 'personal' }])
    expect(row.msg.uuid).toBe(recall!.uuid)
    cb.unsubscribe()

    await fx.sm.sleep(b)
    const resumed = await fx.sm.resume(b)
    expect(resumed.id).toBe(b)
    expect(historyHasRecall(coreOf(fx.sm, b))).toBe(true)
  }, 30000)

  it('claude compat: recalls a read-only store; no write ever lands there (turn + dream)', async () => {
    const fx = await makeFixture()
    setDreamThresholds(fx, 0, 1)
    await mkdir(fx.claudeDir, { recursive: true })
    const claudeBody = 'Always run the full test suite before committing.'
    await writeFile(join(fx.claudeDir, 'claude-fact.md'), `---\ndescription: commit discipline\n---\n\n${claudeBody}\n`, 'utf8')
    const before = await dirSnapshot(fx.claudeDir)

    const a = await createSession(fx, { memory: { autoDreamEnabled: false } })
    const ca = channel(fx.sm, a)
    fx.scripts.push(
      toolTurn('write-own', 'Write', { file_path: join(fx.ownDir, 'own-fact.md'), content: '---\ndescription: own fact\n---\n\nOWN BODY\n' }),
      textTurn('saved own fact'),
    )
    await sendTurn(fx, a, ca.frames, 'remember an own fact')
    ca.unsubscribe()

    selectorState.selection = ['claude-fact.md']
    const b = await createSession(fx)
    const cb = channel(fx.sm, b)
    fx.scripts.push(
      toolTurn('write-claude', 'Write', { file_path: join(fx.claudeDir, 'evil.md'), content: 'should never land' }),
      textTurn('done'),
    )
    fx.dreamScripts.push(
      toolTurn('dream-write', 'Write', { file_path: join(fx.ownDir, 'consolidated.md'), content: '---\ndescription: consolidated\n---\n\nCONSOLIDATED\n' }),
      textTurn('consolidated'),
    )
    const resultCount = cb.frames.filter((f) => f.type === 'result').length
    await fx.sm.send(b, 'recall the claude memory then try to write it')
    await vi.waitFor(() => expect(fx.sm.listPending(b)).toHaveLength(1), { timeout: 8000 })
    const pending = fx.sm.listPending(b)[0]
    await fx.sm.decide(b, pending.id, { behavior: 'deny' })
    await vi.waitFor(() => {
      expect(cb.frames.filter((f) => f.type === 'result')).toHaveLength(resultCount + 1)
    }, { timeout: 8000 })
    expect(toolResult(cb.frames, 'write-claude')?.is_error).toBe(true)
    const recall = cb.frames.find((f) => f.type === 'system' && f.subtype === 'memory_recall')
    expect(recall).toBeDefined()
    expect(recall!.memories).toEqual([{ path: join(fx.claudeDir, 'claude-fact.md'), scope: 'personal' }])
    expect(supplementTexts(coreOf(fx.sm, b)).some((t) => t.includes(claudeBody))).toBe(true)

    await vi.waitFor(async () => {
      expect(await readFile(join(fx.ownDir, 'consolidated.md'), 'utf8')).toContain('CONSOLIDATED')
    }, { timeout: 8000 })
    cb.unsubscribe()
    expect(await dirSnapshot(fx.claudeDir)).toEqual(before)
  }, 30000)

  it('dream: thresholds fire consolidation reading session logs, writing only own dir, storing completion state', async () => {
    const fx = await makeFixture()
    setDreamThresholds(fx, 0, 1)
    const before = await dirSnapshot(fx.claudeDir)

    const a = await createSession(fx, { memory: { autoDreamEnabled: false } })
    const ca = channel(fx.sm, a)
    fx.scripts.push(textTurn('first session'))
    await sendTurn(fx, a, ca.frames, 'hello from a')
    ca.unsubscribe()

    const b = await createSession(fx)
    const cb = channel(fx.sm, b)
    // A legacy plaintext session log in the same cwd: the dream subagent reads
    // it directly, while the compressed session above is decoded to a temp copy.
    const legacyLogPath = nativeSessionLogPath(fx.stateDir, 'legacy-dream')
    await mkdir(dirname(legacyLogPath), { recursive: true })
    await writeFile(
      legacyLogPath,
      JSON.stringify({ type: 'session/header', v: 3, id: 'legacy-dream', cwd: fx.project, createdAt: Date.now(), isSeeded: false, inheritedEventCount: 0 }) + '\n',
    )
    fx.scripts.push(textTurn('second session'))
    fx.dreamScripts.push(
      toolTurn('dream-read', 'Read', { file_path: legacyLogPath }),
      toolTurn('dream-write', 'Write', { file_path: join(fx.ownDir, 'consolidated.md'), content: '---\ndescription: consolidated\n---\n\nCONSOLIDATED\n' }),
      textTurn('consolidated'),
    )
    await sendTurn(fx, b, cb.frames, 'hello from b')

    await vi.waitFor(async () => {
      expect(await readFile(join(fx.ownDir, 'consolidated.md'), 'utf8')).toContain('CONSOLIDATED')
    }, { timeout: 8000 })
    const descriptors = neutralEventsOf(coreOf(fx.sm, b).log as Parameters<typeof neutralEventsOf>[0])
      .filter((e) => e.type === 'subagent/descriptor' && (e as { data: { toolUseId: string } }).data.toolUseId.startsWith('dream-'))
    expect(descriptors).toHaveLength(1)
    await vi.waitFor(() => {
      expect(fx.storage.get(`dream:${fx.project}`)).toMatchObject({ lastDreamAt: expect.any(Number) })
    }, { timeout: 8000 })
    expect(toolResult(cb.frames, 'dream-read')?.is_error).not.toBe(true)
    cb.unsubscribe()
    expect(await dirSnapshot(fx.claudeDir)).toEqual(before)
  }, 30000)

  it('dream failure releases the per-cwd lease: the next trigger window retries without surfacing an error', async () => {
    const fx = await makeFixture()
    setDreamThresholds(fx, 0, 1)
    const a = await createSession(fx, { memory: { autoDreamEnabled: false } })
    const ca = channel(fx.sm, a)
    fx.dreamFailures = 1
    fx.dreamScripts.push(
      toolTurn('dream-write', 'Write', { file_path: join(fx.ownDir, 'consolidated.md'), content: 'CONSOLIDATED\n' }),
      textTurn('consolidated'),
    )
    fx.scripts.push(textTurn('a one'), textTurn('b one'), textTurn('a two'), textTurn('b two'))
    await sendTurn(fx, a, ca.frames, 'a first turn')
    const b = await createSession(fx)
    const cb = channel(fx.sm, b)
    const turn1 = await sendTurn(fx, b, cb.frames, 'b first turn')
    await vi.waitFor(() => {
      expect(fx.storage.get(`dream:${fx.project}`)).toMatchObject({ lastDreamAt: expect.any(Number) })
    }, { timeout: 8000 })
    expect(turn1.filter((f) => f.type === 'result').every((f) => !f.is_error)).toBe(true)

    await sendTurn(fx, a, ca.frames, 'a second turn')
    const turn2 = await sendTurn(fx, b, cb.frames, 'b second turn')
    await vi.waitFor(async () => {
      expect(await readFile(join(fx.ownDir, 'consolidated.md'), 'utf8')).toContain('CONSOLIDATED')
    }, { timeout: 8000 })
    expect(turn2.filter((f) => f.type === 'result').every((f) => !f.is_error)).toBe(true)
    const descriptors = neutralEventsOf(coreOf(fx.sm, b).log as Parameters<typeof neutralEventsOf>[0])
      .filter((e) => e.type === 'subagent/descriptor' && (e as { data: { toolUseId: string } }).data.toolUseId.startsWith('dream-'))
    expect(descriptors).toHaveLength(2)
    ca.unsubscribe()
    cb.unsubscribe()
  }, 30000)

  it('restart survival: a second SessionManager cold-reads the recall card and replays the recall', async () => {
    const fx = await makeFixture()
    const a = await createSession(fx)
    const ca = channel(fx.sm, a)
    fx.scripts.push(
      toolTurn('write-fact', 'Write', { file_path: join(fx.ownDir, 'fact.md'), content: factContent }),
      textTurn('saved'),
    )
    await sendTurn(fx, a, ca.frames, 'remember this')
    ca.unsubscribe()

    selectorState.selection = ['fact.md']
    const b = await createSession(fx)
    const cb = channel(fx.sm, b)
    fx.scripts.push(textTurn('recalled'))
    await sendTurn(fx, b, cb.frames, 'recall it')
    const row = await sidecarRecallRow(fx.stateDir, b)
    const recallSeq = row.seq as number
    cb.unsubscribe()

    await fx.sm.shutdown()
    const store2 = new SessionStore({ stateDir: fx.stateDir })
    await store2.load()
    const memoryStores2 = memoryStoresFor(fx.configDir)
    const memoryProviders2 = new MemoryProviderRegistry()
    const storage2 = new Map<string, unknown>()
    await activatePlugin(fx.stateDir, memoryProviders2, fx.pluginConfig, storage2)
    const provider2 = new NativeProvider({ stateDir: fx.stateDir, ports: makeNativePorts({ stateDir: fx.stateDir }) })
    provider2._testStream = (async function* () { for (const ev of textTurn('cold')) yield ev }) as unknown as NativeProvider['_testStream']
    const registry2 = new ProviderRegistry()
    registry2.register(provider2)
    const sm2 = new SessionManager({ store: store2, providers: registry2, memoryProviders: memoryProviders2, memoryStores: memoryStores2 })
    sm2.setPluginSessionSettingsLookup((pluginId) => pluginId === PLUGIN_ID ? SESSION_SETTINGS : null)
    managers.push(sm2)
    sessionIds.push({ sm: sm2, id: b })

    const win = await sm2.getTranscriptWindow(b)
    expect(win.degraded).toBe(false)
    const cold = win.messages.find((m) => m.seq === recallSeq)
    expect(cold).toBeDefined()
    expect((cold!.msg as Frame).subtype).toBe('memory_recall')
    expect((cold!.msg as Frame).memories).toEqual([{ path: join(fx.ownDir, 'fact.md'), scope: 'personal' }])
    expect(cold!.msg).toEqual(row.msg)

    const resumed = await sm2.resume(b)
    expect(resumed.id).toBe(b)
    expect(historyHasRecall(coreOf(sm2, b))).toBe(true)
  }, 30000)

  it('main-turn tools cannot reach the session-log tree (only the dream background agent can)', async () => {
    const fx = await makeFixture()
    const a = await createSession(fx)
    const ca = channel(fx.sm, a)
    fx.scripts.push(textTurn('first session'))
    await sendTurn(fx, a, ca.frames, 'hello from a')
    ca.unsubscribe()
    const located = locateNativeSessionLogPathSync(fx.stateDir, a)
    expect(located).toBeDefined()
    const logPath = located!.path

    const b = await createSession(fx, { permissionMode: 'bypassPermissions' })
    const cb = channel(fx.sm, b)
    fx.scripts.push(
      toolTurn('read-session-log', 'Read', { file_path: logPath }),
      textTurn('done'),
    )
    const frames = await sendTurn(fx, b, cb.frames, 'try to read the session log')
    cb.unsubscribe()
    // The broker read exemption allows the Read past permissions, but the
    // tool-layer containment roots exclude the session-log tree: the tool
    // returns an error and no log content reaches the model.
    expect(toolResult(frames, 'read-session-log')?.is_error).toBe(true)
    expect(JSON.stringify(fx.requests.at(-1)!.messages)).not.toContain('"type":"user/message"')
  }, 30000)

  it('override rejection: an override inside the read-only store is refused 400 and leaves settings unchanged', async () => {
    const fx = await makeFixture()
    const id = await createSession(fx)
    expect(fx.sm.list().find((s) => s.id === id)?.pluginSettings).toBeUndefined()

    await expect(fx.sm.setPluginSessionSettings(id, PLUGIN_ID, { autoMemoryDirectory: fx.claudeDir }))
      .rejects.toMatchObject({ status: 400 })
    expect(fx.sm.list().find((s) => s.id === id)?.pluginSettings).toBeUndefined()

    await expect(fx.sm.setPluginSessionSettings(id, PLUGIN_ID, { autoMemoryDirectory: join(fx.claudeDir, 'nested') }))
      .rejects.toMatchObject({ status: 400 })
    expect(fx.sm.list().find((s) => s.id === id)?.pluginSettings).toBeUndefined()

    const validDir = join(fx.project, 'my-memory')
    const info = await fx.sm.setPluginSessionSettings(id, PLUGIN_ID, { autoMemoryDirectory: validDir })
    expect(info.pluginSettings?.[PLUGIN_ID]?.autoMemoryDirectory).toBe(validDir)
  }, 30000)

  it('junction override into the read-only store: Write prompts, targeting store untouched', async () => {
    const fx = await makeFixture()
    await mkdir(fx.claudeDir, { recursive: true })
    await writeFile(join(fx.claudeDir, 'seed.md'), '---\ndescription: seed\n---\n\nSEED\n', 'utf8')
    const before = await dirSnapshot(fx.configDir)
    const link = join(fx.project, 'link')
    await symlink(fx.claudeDir, link, 'junction')

    const id = await createSession(fx, { permissionMode: 'default' })
    // The plugin's realpath guard rejects the junction at settings-validation time.
    await expect(fx.sm.setPluginSessionSettings(id, PLUGIN_ID, {
      autoMemoryEnabled: false,
      autoMemoryDirectory: link,
    })).rejects.toMatchObject({ status: 400 })
    expect(fx.sm.list().find((s) => s.id === id)?.pluginSettings).toBeUndefined()

    const ch = channel(fx.sm, id)
    fx.scripts.push(
      toolTurn('write-escape', 'Write', { file_path: join(link, 'planted.md'), content: 'should never land' }),
      textTurn('done'),
    )
    const resultCount = ch.frames.filter((f) => f.type === 'result').length
    await fx.sm.send(id, 'write through the junction')
    await vi.waitFor(() => expect(fx.sm.listPending(id)).toHaveLength(1))
    const pending = fx.sm.listPending(id)[0]
    expect(pending.toolName).toBe('Write')
    await fx.sm.decide(id, pending.id, { behavior: 'deny' })
    await vi.waitFor(() => {
      expect(ch.frames.filter((f) => f.type === 'result')).toHaveLength(resultCount + 1)
    }, { timeout: 8000 })
    expect(toolResult(ch.frames, 'write-escape')?.is_error).toBe(true)
    ch.unsubscribe()
    expect(await dirSnapshot(fx.configDir)).toEqual(before)
  }, 30000)

  it('setCwd live relocation re-resolves memory roots: new own dir exempt, old one prompts', async () => {
    const fx = await makeFixture()
    const id = await createSession(fx, { permissionMode: 'default' })
    const ch = channel(fx.sm, id)
    const moved = join(fx.project, 'moved')
    await mkdir(moved, { recursive: true })
    const movedOwn = join(fx.stateDir, 'native-memory', projectSlug(moved))

    const updated = await fx.sm.setCwd(id, moved)
    expect(updated.cwd).toBe(moved)
    const core = coreOf(fx.sm, id)
    await vi.waitFor(() => {
      expect((core as unknown as {
        opts: { memoryLoop?: { roots(): { ownDir: string } | null } }
      }).opts.memoryLoop?.roots()?.ownDir).toBe(movedOwn)
    }, { timeout: 5000 })

    // A write into the NEW cwd's own root is exempt from prompting.
    fx.scripts.push(
      toolTurn('write-moved', 'Write', { file_path: join(movedOwn, 'moved-fact.md'), content: 'MOVED FACT\n' }),
      textTurn('saved after move'),
    )
    const first = await sendTurn(fx, id, ch.frames, 'save a fact after moving')
    expect(fx.sm.listPending(id)).toEqual([])
    expect(toolResult(first, 'write-moved')?.is_error).not.toBe(true)
    expect(await readFile(join(movedOwn, 'moved-fact.md'), 'utf8')).toBe('MOVED FACT\n')

    // The OLD cwd's own root is no longer a memory root (and is outside the new
    // cwd), so a write there prompts instead of silently allowing.
    fx.scripts.push(
      toolTurn('write-old', 'Write', { file_path: join(fx.ownDir, 'old-fact.md'), content: 'OLD FACT\n' }),
      textTurn('done'),
    )
    const resultCount = ch.frames.filter((f) => f.type === 'result').length
    await fx.sm.send(id, 'write to the old root')
    await vi.waitFor(() => expect(fx.sm.listPending(id)).toHaveLength(1), { timeout: 8000 })
    expect(fx.sm.listPending(id)[0].toolName).toBe('Write')
    await fx.sm.decide(id, fx.sm.listPending(id)[0].id, { behavior: 'deny' })
    await vi.waitFor(() => {
      expect(ch.frames.filter((f) => f.type === 'result')).toHaveLength(resultCount + 1)
    }, { timeout: 8000 })
    ch.unsubscribe()
  }, 30000)
})
