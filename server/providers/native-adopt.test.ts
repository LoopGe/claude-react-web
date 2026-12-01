// Adopt-on-resume converter (native-only plan Phase 3b) — CLI JSONL lines →
// neutral v3 events, lossless-by-refusal. Fixtures use the REAL disk format
// (verified against history-reader / transcript-sidecar / tasklist-state):
// per-block assistant lines sharing message.id, isSidechain WITHOUT
// parent_tool_use_id, last-prompt/attachment/ai-title non-content lines.

import { describe, expect, it, afterEach, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { convertCliTranscript, adoptClaudeSessionToNative, adoptClaudeMetaToNativeIfPossible } from './native-adopt.js'
import { config as defaultConfig, DEFAULT_PROFILE, __setConfigForTest } from '../config.js'
import type { SessionMeta } from '../persistence.js'
import { historyFromEvents } from './native/session-log/replay.js'
import { loadNativeSessionLogSync, hasNativeSessionLog, NativeSessionLog } from './native/session-log/log.js'
import type { NativeSessionEvent } from './native/vocabulary/session-event.js'

const T0 = 1_700_000_000_000
const ts = (i: number) => new Date(T0 + i * 1000).toISOString()

function userLine(uuid: string, content: unknown, extra: Record<string, unknown> = {}) {
  return { type: 'user', uuid, timestamp: ts(1), message: { role: 'user', content }, ...extra }
}
/** The DOMINANT disk shape: one line per content block, sharing message.id. */
function assistantBlockLine(uuid: string, messageId: string, block: unknown, extra: Record<string, unknown> = {}) {
  return {
    type: 'assistant', uuid, timestamp: ts(2),
    message: { role: 'assistant', id: messageId, model: 'claude-test', content: [block], usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: null },
    ...extra,
  }
}
/** The RARE whole-message shape (still supported). */
function assistantWholeLine(uuid: string, content: unknown[], extra: Record<string, unknown> = {}) {
  return {
    type: 'assistant', uuid, timestamp: ts(2),
    message: { role: 'assistant', id: `msg-${uuid}`, model: 'claude-test', content, usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: 'end_turn' },
    ...extra,
  }
}

const facts = { id: 'adopt-test', cwd: '/repo' }

async function eventsOf(lines: unknown[]): Promise<NativeSessionEvent[]> {
  const r = await convertCliTranscript(lines, facts)
  if (!r.ok) throw new Error(`unexpected refusal: ${r.reason}`)
  return r.events
}

describe('convertCliTranscript', () => {
  it('maps a human user turn to user/message, uuid preserved', async () => {
    const events = await eventsOf([userLine('u1', 'hello')])
    expect(events).toHaveLength(1)
    const e = events[0]
    expect(e.type).toBe('user/message')
    expect(e.seq).toBe(0)
    expect(e.parentToolUseId).toBeNull()
    if (e.type !== 'user/message') throw new Error('narrow')
    expect(e.data.id).toBe('u1')
    expect(e.data.source).toEqual({ kind: 'user' })
    expect(e.data.content).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('coalesces per-block assistant lines sharing message.id into ONE message', async () => {
    const events = await eventsOf([
      assistantBlockLine('a1-b0', 'msg-1', { type: 'thinking', thinking: 'hmm', signature: 'sig-1' }),
      assistantBlockLine('a1-b1', 'msg-1', { type: 'text', text: 'answer' }),
      assistantBlockLine('a1-b2', 'msg-1', { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }, { message: { role: 'assistant', id: 'msg-1', model: 'claude-test', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }], usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: 'tool_use' } }),
    ])
    expect(events).toHaveLength(1)
    const e = events[0]
    if (e.type !== 'assistant/message') throw new Error('narrow')
    // The LAST constituent line's uuid — the CLI turn-anchor cut point, so
    // fork anchors loaded from the CLI transcript resolve in the native log.
    expect(e.data.message.id).toBe('a1-b2')
    expect(e.data.message.content).toEqual([
      { type: 'reasoning', text: 'hmm', signature: 'sig-1' },
      { type: 'text', text: 'answer' },
      { type: 'tool-call', id: 'toolu_1', name: 'Bash', arguments: '{"command":"ls"}' },
    ])
    // Usage attached ONCE; the last stop_reason wins.
    expect(e.data.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 })
    expect(e.data.rawStopReason).toBe('tool_use')
    // The model sees ONE assistant turn carrying thinking + tool_use together.
    const history = historyFromEvents(events)
    expect(history).toHaveLength(1)
    expect(history[0].content).toHaveLength(3)
  })

  it('a different message.id starts a new assistant message', async () => {
    const events = await eventsOf([
      assistantBlockLine('a1', 'msg-1', { type: 'text', text: 'one' }),
      assistantBlockLine('a2', 'msg-2', { type: 'text', text: 'two' }),
    ])
    expect(events).toHaveLength(2)
  })

  it('maps the rare whole-message assistant shape', async () => {
    const events = await eventsOf([assistantWholeLine('a1', [
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
    ])])
    expect(events).toHaveLength(1)
    const e = events[0]
    if (e.type !== 'assistant/message') throw new Error('narrow')
    expect(e.data.message.content).toHaveLength(2)
    expect(e.data.rawStopReason).toBe('end_turn')
  })

  it('splits user tool_result blocks into first-class tool/result events', async () => {
    const events = await eventsOf([userLine('u2', [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file list', is_error: false },
      { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'boom' }], is_error: true },
    ])])
    expect(events).toHaveLength(2)
    expect(events.every((e) => e.type === 'tool/result')).toBe(true)
    const [r1, r2] = events as Extract<NativeSessionEvent, { type: 'tool/result' }>[]
    expect(r1.data.message.toolCallId).toBe('toolu_1')
    expect(r1.data.message.content).toEqual([{ type: 'text', text: 'file list' }])
    expect(r1.data.message.isError).toBeUndefined()
    expect(r2.data.message.isError).toBe(true)
    expect(r1.data.message.id).not.toBe(r2.data.message.id)
  })

  it('emits results FIRST for mixed content (the wire result group must not be split)', async () => {
    for (const content of [
      [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' }, { type: 'text', text: 'explanation' }],
      [{ type: 'text', text: 'explanation' }, { type: 'tool_result', tool_use_id: 'toolu_1', content: 'result' }],
      [{ type: 'text', text: 'a' }, { type: 'tool_result', tool_use_id: 'toolu_1', content: 'r' }, { type: 'text', text: 'b' }],
    ]) {
      const events = await eventsOf([userLine('u2', content)])
      expect(events.map((e) => e.type)).toEqual(['tool/result', 'user/message'])
      // ONE user/message per line — the line uuid stays a unique identity.
      const users = events.filter((e) => e.type === 'user/message') as Extract<NativeSessionEvent, { type: 'user/message' }>[]
      expect(users).toHaveLength(1)
      expect(users[0].data.id).toBe('u2')
    }
  })

  it('skips isMeta user lines (CLI metadata, never model history)', async () => {
    const events = await eventsOf([
      userLine('u1', 'real prompt'),
      userLine('m1', '<local-command-stdout>noise</local-command-stdout>', { isMeta: true }),
    ])
    expect(events).toHaveLength(1)
    if (events[0].type !== 'user/message') throw new Error('narrow')
    expect(events[0].data.id).toBe('u1')
  })

  it('maps a compact boundary + summary to session/compact; replay floors there', async () => {
    const events = await eventsOf([
      userLine('u0', 'before compact'),
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', timestamp: ts(3), compactMetadata: { trigger: 'auto', preTokens: 5000 } },
      userLine('s1', [{ type: 'text', text: 'the summary' }], { isCompactSummary: true }),
      userLine('u1', 'after compact'),
    ])
    const compact = events.find((e) => e.type === 'session/compact')
    expect(compact).toBeDefined()
    if (compact?.type !== 'session/compact') throw new Error('narrow')
    expect(compact.data.text).toBe('the summary')
    expect(compact.data.uuid).toBe('cb1')
    expect(compact.data.context.length).toBeGreaterThan(0)
    expect(events.filter((e) => e.type === 'user/message').map((e) => (e as Extract<NativeSessionEvent, { type: 'user/message' }>).data.id)).toEqual(['u0', 'u1'])
    const history = historyFromEvents(events)
    const texts = history.map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
    expect(texts.some((t) => t.includes('before compact'))).toBe(false)
    expect(texts.some((t) => t.includes('the summary'))).toBe(true)
    expect(texts.some((t) => t.includes('after compact'))).toBe(true)
  })

  it('reconstructs the sidechain axis from isSidechain (CLI disk lines lack parent_tool_use_id)', async () => {
    const events = await eventsOf([
      assistantBlockLine('a1', 'msg-1', { type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'go' } }),
      userLine('su1', 'subagent prompt', { isSidechain: true }),
      assistantBlockLine('sa1', 'msg-sub', { type: 'text', text: 'subagent answer' }, { isSidechain: true }),
      userLine('u2', [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'report' }]),
    ])
    const side = events.filter((e) => e.parentToolUseId === 'toolu_agent')
    expect(side).toHaveLength(2)
    const history = historyFromEvents(events)
    const texts = history.map((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
    expect(texts.some((t) => t.includes('subagent answer'))).toBe(false)
    expect(texts.some((t) => t.includes('report'))).toBe(true)
  })

  it('a persisted parent_tool_use_id stays authoritative (native-shaped lines)', async () => {
    const events = await eventsOf([
      userLine('su1', 'inner', { parent_tool_use_id: 'toolu_x', isSidechain: true }),
    ])
    expect(events[0].parentToolUseId).toBe('toolu_x')
  })

  it('skips the real non-content line types (last-prompt around every turn)', async () => {
    const events = await eventsOf([
      { type: 'last-prompt', lastPrompt: 'hello' },
      { type: 'attachment', attachment: {} },
      { type: 'ai-title', title: 'a title' },
      { type: 'file-history-snapshot', messageId: 'u1', snapshot: {} },
      { type: 'queue-operation', operation: 'enqueue' },
      { type: 'summary', summary: 'a title', leafUuid: 'u1' },
      { type: 'system', subtype: 'init', uuid: 'sys1', timestamp: ts(0) },
      userLine('u1', 'hello'),
      { type: 'last-prompt', lastPrompt: 'hello' },
    ])
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('user/message')
  })

  it('refuses an unknown line type with the offending index', async () => {
    const r = await convertCliTranscript([userLine('u1', 'hello'), { type: 'mystery-line', uuid: 'x' }], facts)
    expect(r.ok).toBe(false)
    if (r.ok) throw new Error('narrow')
    expect(r.index).toBe(1)
    expect(r.reason).toMatch(/mystery-line/)
  })

  it('refuses unknown blocks and malformed structures (no silent lossy mapping)', async () => {
    const cases: unknown[][] = [
      [assistantWholeLine('a1', [{ type: 'hologram', text: 'x' }])],
      [assistantWholeLine('a1', [{ type: 'thinking', thinking: 42, signature: 's' }])],
      [assistantWholeLine('a1', [{ type: 'redacted_thinking' }])],
      [assistantWholeLine('a1', [{ type: 'tool_use', id: 't', name: 'Bash' }])],
      [userLine('u1', [{ type: 'image', source: { type: 'base64', data: 'x' } }])],
      [{ type: 'user', uuid: 'u1', timestamp: ts(1), message: { role: 'user' } }],
    ]
    for (const lines of cases) {
      const r = await convertCliTranscript(lines, facts)
      expect(r.ok).toBe(false)
    }
  })

  it('refuses an unpaired compact boundary', async () => {
    const r = await convertCliTranscript([
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', timestamp: ts(3) },
      userLine('u1', 'not a summary'),
    ], facts)
    expect(r.ok).toBe(false)
  })

  it('seq is contiguous and time comes from the line timestamp', async () => {
    const events = await eventsOf([userLine('u1', 'one'), assistantWholeLine('a1', [{ type: 'text', text: 'two' }])])
    expect(events.map((e) => e.seq)).toEqual([0, 1])
    expect(events[0].time).toBe(T0 + 1000)
    expect(events[1].time).toBe(T0 + 2000)
  })

  it('an empty transcript converts to zero events', async () => {
    const r = await convertCliTranscript([], facts)
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('narrow')
    expect(r.events).toEqual([])
  })
})

describe('adoptClaudeSessionToNative (publication)', () => {
  const cleanups: Array<() => void> = []
  const prevEnv = process.env.CLAUDE_CONFIG_DIR

  function fixture(lines: unknown[]): { stateDir: string; id: string; cliPath: string } {
    const root = mkdtempSync(join(tmpdir(), 'native-adopt-pub-'))
    const stateDir = join(root, 'state')
    const configDir = join(root, 'claude-config')
    const id = 'adopt-pub-test'
    const projectDir = join(configDir, 'projects', 'some-project')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    const cliPath = join(projectDir, `${id}.jsonl`)
    writeFileSync(cliPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
    process.env.CLAUDE_CONFIG_DIR = configDir
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevEnv
      rmSync(root, { recursive: true, force: true })
    })
    return { stateDir, id, cliPath }
  }

  afterEach(() => {
    while (cleanups.length) cleanups.pop()!()
  })

  const logPathOf = (stateDir: string, id: string) => join(stateDir, 'native-sessions', id, 'session.v1.jsonl')

  it('publishes a v3 successor; the CLI source stays byte-identical', async () => {
    const lines = [userLine('u1', 'hello'), assistantBlockLine('a1', 'msg-1', { type: 'text', text: 'hi' }), { type: 'last-prompt', lastPrompt: 'hello' }]
    const { stateDir, id, cliPath } = fixture(lines)
    const before = readFileSync(cliPath)
    const r = await adoptClaudeSessionToNative({ stateDir, id, cwd: '/repo' })
    expect(r.adopted, JSON.stringify(r)).toBe(true)
    expect(readFileSync(cliPath).equals(before)).toBe(true)
    const snapshot = loadNativeSessionLogSync(stateDir, id)
    expect(snapshot?.header.v).toBe(3)
    expect(snapshot?.neutralEvents?.map((e) => e.type)).toEqual(['user/message', 'assistant/message'])
  })

  it('is idempotent: a VALID successor is never rewritten', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    await adoptClaudeSessionToNative({ stateDir, id, cwd: '/repo' })
    const logPath = logPathOf(stateDir, id)
    const mtime = statSync(logPath).mtimeMs
    const bytes = readFileSync(logPath)
    const r = await adoptClaudeSessionToNative({ stateDir, id, cwd: '/repo' })
    expect(r.adopted).toBe(true)
    expect(statSync(logPath).mtimeMs).toBe(mtime)
    expect(readFileSync(logPath).equals(bytes)).toBe(true)
  })

  it('a TORN successor (crash mid-publish) is replaced from the intact CLI source', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    const logPath = logPathOf(stateDir, id)
    mkdirSync(join(stateDir, 'native-sessions', id), { recursive: true })
    // A valid header line followed by a torn event line.
    const writer = NativeSessionLog.open({ stateDir, id, cwd: '/repo', resume: false, seed: { events: [], isSeeded: false, inheritedEventCount: 0 } })
    await writer.close()
    const header = readFileSync(logPath, 'utf8').split('\n')[0]
    writeFileSync(logPath, header + '\n{"type":"user/message","seq":0,"time":1,"data":', 'utf8')
    const r = await adoptClaudeSessionToNative({ stateDir, id, cwd: '/repo' })
    expect(r.adopted).toBe(true)
    const snapshot = loadNativeSessionLogSync(stateDir, id)
    expect(snapshot?.neutralEvents?.map((e) => e.type)).toEqual(['user/message'])
    expect(snapshot?.totalBytes).toBe(snapshot?.completeBytes)
  })

  it('a refused conversion writes nothing', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello'), { type: 'mystery-line' }])
    const r = await adoptClaudeSessionToNative({ stateDir, id, cwd: '/repo' })
    expect(r.adopted).toBe(false)
    if (r.adopted) throw new Error('narrow')
    expect(r.reason).toMatch(/mystery-line/)
    expect(await hasNativeSessionLog(stateDir, id)).toBe(false)
  })

  it('a missing CLI transcript refuses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'native-adopt-missing-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    process.env.CLAUDE_CONFIG_DIR = join(root, 'empty-config')
    const r = await adoptClaudeSessionToNative({ stateDir: join(root, 'state'), id: 'no-such-session', cwd: '/repo' })
    expect(r.adopted).toBe(false)
  })
})

describe('adoptClaudeMetaToNativeIfPossible (Phase 3b policy)', () => {
  const cleanups: Array<() => void> = []
  const prevEnv = process.env.CLAUDE_CONFIG_DIR
  const savedConfig = {
    authToken: defaultConfig.authToken,
    profiles: defaultConfig.profiles,
    activeProfileId: defaultConfig.activeProfileId,
  }

  beforeEach(() => {
    __setConfigForTest({ authToken: '', profiles: Object.freeze([]), activeProfileId: '' })
  })
  afterEach(() => {
    __setConfigForTest(savedConfig)
    while (cleanups.length) cleanups.pop()!()
  })

  function fixture(lines: unknown[]): { stateDir: string; id: string } {
    const root = mkdtempSync(join(tmpdir(), 'native-adopt-policy-'))
    const stateDir = join(root, 'state')
    const configDir = join(root, 'claude-config')
    const id = 'adopt-policy-test'
    mkdirSync(join(configDir, 'projects', 'some-project'), { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, 'projects', 'some-project', `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
    process.env.CLAUDE_CONFIG_DIR = configDir
    cleanups.push(() => {
      if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevEnv
      rmSync(root, { recursive: true, force: true })
    })
    return { stateDir, id }
  }

  function claudeMeta(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
    return {
      id, provider: 'claude', cwd: '/repo', createdAt: 1, lastActivityAt: 1,
      lastTurnAt: 1, messageCount: 1, terminated: false, mcpServerNames: [], ...extra,
    }
  }

  /** The store slice the policy consumes: stateDir for the successor, upsert
   *  for the flipped meta. Every upsert is recorded for assertions. */
  function fakeStore(stateDir: string): { getDir(): string; upsert(meta: SessionMeta): void; upserts: SessionMeta[] } {
    const upserts: SessionMeta[] = []
    return { getDir: () => stateDir, upsert: (m) => { upserts.push(m) }, upserts }
  }

  it('with a token, a claude meta flips to native, upserts, and publishes a successor', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({ authToken: 'tok' })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({ meta: claudeMeta(id), defaultProvider: 'native', store })
    expect(out.provider).toBe('native')
    expect(store.upserts).toHaveLength(1)
    expect(store.upserts[0].provider).toBe('native')
    expect(await hasNativeSessionLog(stateDir, id)).toBe(true)
  })

  it('tokenless legacy config keeps claude and writes nothing', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({ meta: claudeMeta(id), defaultProvider: 'native', store })
    expect(out.provider).toBe('claude')
    expect(store.upserts).toHaveLength(0)
    expect(await hasNativeSessionLog(stateDir, id)).toBe(false)
  })

  it('a claude-pinned default never adopts', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({ authToken: 'tok' })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({ meta: claudeMeta(id), defaultProvider: 'claude', store })
    expect(out.provider).toBe('claude')
    expect(store.upserts).toHaveLength(0)
    expect(await hasNativeSessionLog(stateDir, id)).toBe(false)
  })

  it('a REMAPPED meta (native-named) with a CLI transcript and no successor still adopts', async () => {
    // The Phase 4 load coercion remaps stored 'claude' metas to 'native'
    // BEFORE resume — the gate must key on the disk fact, not the meta name,
    // or every legacy transcript is stranded.
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({ authToken: 'tok' })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({
      meta: claudeMeta(id, { provider: 'native' }), defaultProvider: 'native', store,
    })
    expect(out.provider).toBe('native')
    expect(store.upserts).toHaveLength(1)
    expect(await hasNativeSessionLog(stateDir, id)).toBe(true)
  })

  it('a published successor short-circuits: no re-conversion, no upsert', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({ authToken: 'tok' })
    expect(await adoptClaudeSessionToNative({ stateDir, id, cwd: '/repo' })).toEqual({ adopted: true })
    const store = fakeStore(stateDir)
    const meta = claudeMeta(id, { provider: 'native' })
    const out = await adoptClaudeMetaToNativeIfPossible({ meta, defaultProvider: 'native', store })
    expect(out).toBe(meta)
    expect(store.upserts).toHaveLength(0)
  })

  it('no CLI transcript and no successor is a quiet pass-through (a native session, not a legacy candidate)', async () => {
    const { stateDir } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({ authToken: 'tok' })
    const store = fakeStore(stateDir)
    const meta = claudeMeta('never-existed', { provider: 'native' })
    const out = await adoptClaudeMetaToNativeIfPossible({ meta, defaultProvider: 'native', store })
    expect(out).toBe(meta)
    expect(store.upserts).toHaveLength(0)
    expect(await hasNativeSessionLog(stateDir, 'never-existed')).toBe(false)
  })

  it('a refused conversion keeps claude (lossless-by-refusal)', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello'), { type: 'mystery-line' }])
    __setConfigForTest({ authToken: 'tok' })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({ meta: claudeMeta(id), defaultProvider: 'native', store })
    expect(out.provider).toBe('claude')
    expect(store.upserts).toHaveLength(0)
    expect(await hasNativeSessionLog(stateDir, id)).toBe(false)
  })

  it('adopts when the session profile carries a token', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({
      profiles: Object.freeze([{ ...DEFAULT_PROFILE, id: 'p1', name: 'P1', authToken: 'tok' }]),
      activeProfileId: 'p1',
    })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({
      meta: claudeMeta(id, { profileId: 'p1' }), defaultProvider: 'native', store,
    })
    expect(out.provider).toBe('native')
    expect(await hasNativeSessionLog(stateDir, id)).toBe(true)
  })

  it('an UNPINNED session adopts via the token-carrying active profile', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({
      profiles: Object.freeze([{ ...DEFAULT_PROFILE, id: 'p1', name: 'P1', authToken: 'tok' }]),
      activeProfileId: 'p1',
    })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({ meta: claudeMeta(id), defaultProvider: 'native', store })
    expect(out.provider).toBe('native')
    expect(await hasNativeSessionLog(stateDir, id)).toBe(true)
  })

  it('a DANGLING pin self-heals to the active profile and still adopts', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({
      profiles: Object.freeze([{ ...DEFAULT_PROFILE, id: 'p1', name: 'P1', authToken: 'tok' }]),
      activeProfileId: 'p1',
    })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({
      meta: claudeMeta(id, { profileId: 'ghost' }), defaultProvider: 'native', store,
    })
    expect(out.provider).toBe('native')
    expect(await hasNativeSessionLog(stateDir, id)).toBe(true)
  })

  it('a session pinned to a TOKENLESS profile is not adopted even when the active profile has a token', async () => {
    const { stateDir, id } = fixture([userLine('u1', 'hello')])
    __setConfigForTest({
      profiles: Object.freeze([
        { ...DEFAULT_PROFILE, id: 'p1', name: 'P1', authToken: 'tok' },
        { ...DEFAULT_PROFILE, id: 'p2', name: 'P2', authToken: '' },
      ]),
      activeProfileId: 'p1',
    })
    const store = fakeStore(stateDir)
    const out = await adoptClaudeMetaToNativeIfPossible({
      meta: claudeMeta(id, { profileId: 'p2' }), defaultProvider: 'native', store,
    })
    expect(out.provider).toBe('claude')
    expect(store.upserts).toHaveLength(0)
    expect(await hasNativeSessionLog(stateDir, id)).toBe(false)
  })
})
