import { describe, expect, it } from 'vitest'
import service from './dist/service.mjs'

function sourceIo(opts: { head: string; tail: string; full?: string; files?: Array<{ ref: string; relPath: string; bytes: number; mtimeMs: number }> }) {
  const files = opts.files ?? [{ ref: 'f1', relPath: 'project-alpha/session-a.jsonl', bytes: 64, mtimeMs: 1000 }]
  return {
    async walk() {
      return files
    },
    async read(file: { ref: string }, read?: { from?: 'start' | 'end'; maxBytes?: number }) {
      if (read?.from === 'start') return opts.head
      if (read?.from === 'end') return opts.tail
      if (opts.full !== undefined) return opts.full
      throw new Error(`unexpected full read ${file.ref}`)
    },
  }
}

function activate() {
  let handler: any
  service.activate({
    transcripts: {
      register(id: string, value: unknown) {
        handler = value
        return { dispose() {} }
      },
    },
  })
  return handler
}

describe('Claude adoption plugin', () => {
  it('scans a declared project file and builds a row', async () => {
    const handler = activate()
    const head = `${JSON.stringify({
      type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/repo', message: { role: 'user', content: 'hello' },
    })}\n`
    const io = sourceIo({ head, tail: head })
    const rows = await handler.scan(io)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      sourceId: 'session-a', cwd: '/repo', preview: 'hello',
    })
  })

  it('converts a multi-line transcript to the neutral event shape', async () => {
    const handler = activate()
    const head = `${JSON.stringify({
      type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/repo', message: { role: 'user', content: 'hello' },
    })}\n${JSON.stringify({
      type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01.000Z',
      message: { id: 'm1', role: 'assistant', model: 'sonnet', content: [{ type: 'text', text: 'hi' }] },
    })}\n${JSON.stringify({
      type: 'assistant', uuid: 'a2', timestamp: '2026-01-01T00:00:02.000Z',
      message: { id: 'm1', role: 'assistant', model: 'sonnet', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { path: 'x' } }] },
    })}\n${JSON.stringify({
      type: 'user', uuid: 'u2', timestamp: '2026-01-01T00:00:03.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file' }] },
    })}\n${JSON.stringify({
      type: 'assistant', uuid: 'a3', timestamp: '2026-01-01T00:00:04.000Z',
      message: { id: 'm1', role: 'assistant', model: 'sonnet', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
    })}\n`
    const io = sourceIo({ head, tail: head, full: head })
    const [row] = await handler.scan(io)
    const converted = await handler.convert(row, io)
    expect(converted.ok).toBe(true)
    if (!converted.ok) throw new Error('fixture refused')

    expect(converted.events.map((e: { type: string }) => e.type)).toEqual([
      'user/message',
      'assistant/message',
      'tool/result',
      'assistant/message',
    ])
    const assistant = converted.events[1]
    expect(assistant.data.message).toMatchObject({
      id: 'a2',
      role: 'assistant',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'tool-call', id: 't1', name: 'Read', arguments: '{"path":"x"}' },
      ],
    })
    expect(converted.events[2].data.message).toMatchObject({ toolCallId: 't1' })
    expect(converted.events[3].data.rawStopReason).toBe('end_turn')
  })

  it('looks up one session id without a full scan', async () => {
    const handler = activate()
    const head = `${JSON.stringify({
      type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/repo', message: { role: 'user', content: 'hello' },
    })}\n`
    const io = sourceIo({ head, tail: head })
    const row = await handler.lookup('session-a', io)
    expect(row?.sourceId).toBe('session-a')
    expect(row?.cwd).toBe('/repo')
  })

  it('refuses an unknown line without emitting a partial proposal', async () => {
    const handler = activate()
    const full = `${JSON.stringify({
      type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/repo', message: { role: 'user', content: 'hello' },
    })}\n${JSON.stringify({ type: 'mystery-line' })}\n`
    const io = sourceIo({ head: full, tail: full, full })
    const [row] = await handler.scan(io)
    const converted = await handler.convert(row, io)
    expect(converted.ok).toBe(false)
    if (converted.ok) throw new Error('expected refusal')
    expect(converted.reason).toContain('mystery-line')
  })
})
