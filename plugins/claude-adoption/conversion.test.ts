// Claude adoption converter — CLI JSONL lines → neutral v3 events,
// lossless-by-refusal. Fixtures use the REAL disk format (verified against
// history-reader / transcript-sidecar / tasklist-state): per-block assistant
// lines sharing message.id, isSidechain WITHOUT parent_tool_use_id,
// last-prompt/attachment/ai-title non-content lines.

import { describe, expect, it } from 'vitest'
import service from './dist/service.mjs'
import { historyFromEvents } from '../../server/providers/native/session-log/replay.js'
import type { NativeSessionEvent } from '../../server/providers/native/vocabulary/session-event.js'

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

function activate() {
  let handler: any
  service.activate({
    transcripts: {
      register(_id: string, value: unknown) {
        handler = value
        return { dispose() {} }
      },
    },
  })
  return handler
}

async function convertCliTranscript(lines: readonly unknown[]) {
  const handler = activate()
  const raw = lines.length > 0 ? lines.map((line) => JSON.stringify(line)).join('\n') + '\n' : ''
  const candidate = {
    ref: 'f1', sourceId: 'adopt-test', cwd: '/repo', updatedAt: T0, bytes: raw.length, mtimeMs: T0,
  }
  return handler.convert(candidate, {
    async walk() { return [] },
    async read() { return raw },
  })
}

async function eventsOf(lines: readonly unknown[]): Promise<NativeSessionEvent[]> {
  const r = await convertCliTranscript(lines)
  if (!r.ok) throw new Error(`unexpected refusal: ${r.reason}`)
  return r.events
}

describe('Claude adoption conversion', () => {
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

  it('skips Claude Code bookkeeping records instead of refusing the transcript', async () => {
    const events = await eventsOf([
      { type: 'atis-latch', token: 'opaque' },
      { type: 'bridge-session', account: 'opaque' },
      { type: 'frame-link', url: 'https://example.test/frame' },
      { type: 'cost-state', cost: 1 },
      { type: 'mode', mode: 'normal' },
      { type: 'permission-mode', mode: 'auto' },
      { type: 'file-history-delta', path: 'src/a.ts' },
      { type: 'custom-title', title: 'a title' },
      { type: 'agent-name', name: 'agent' },
      { type: 'pr-link', prNumber: 1 },
      { type: 'isolation-latch', token: 'opaque' },
      { type: 'relocated', cwd: '/repo' },
      { type: 'launched', pid: 1 },
      { type: 'started', at: 'now' },
      { type: 'result', result: 'done' },
      { type: 'artifact-comment-monitor', id: 'artifact-1' },
      { type: 'api-request', request: {} },
      { type: 'api-request-blob', blob: 'opaque' },
      { type: 'api-request-shape', shape: {} },
      { type: 'worktree-state', cwd: '/repo' },
      { type: 'tools-used', tools: [] },
      userLine('u1', 'hello'),
    ])
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('user/message')
  })

  it('refuses an unknown line type with the offending index', async () => {
    const r = await convertCliTranscript([userLine('u1', 'hello'), { type: 'mystery-line', uuid: 'x' }])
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
      const r = await convertCliTranscript(lines)
      expect(r.ok).toBe(false)
    }
  })

  it('refuses an unpaired compact boundary', async () => {
    const r = await convertCliTranscript([
      { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', timestamp: ts(3) },
      userLine('u1', 'not a summary'),
    ])
    expect(r.ok).toBe(false)
  })

  it('seq is contiguous and time comes from the line timestamp', async () => {
    const events = await eventsOf([userLine('u1', 'one'), assistantWholeLine('a1', [{ type: 'text', text: 'two' }])])
    expect(events.map((e) => e.seq)).toEqual([0, 1])
    expect(events[0].time).toBe(T0 + 1000)
    expect(events[1].time).toBe(T0 + 2000)
  })

  it('an empty transcript converts to zero events', async () => {
    const r = await convertCliTranscript([])
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('narrow')
    expect(r.events).toEqual([])
  })
})
