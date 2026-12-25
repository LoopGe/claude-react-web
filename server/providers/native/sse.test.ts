// server/providers/native/sse.test.ts
import { describe, expect, it } from 'vitest'
import { parseSseStream } from './sse.js'

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

async function collect(body: ReadableStream<Uint8Array>) {
  const out: Array<{ event: string; data: unknown }> = []
  for await (const ev of parseSseStream(body)) out.push(ev)
  return out
}

async function collectWith(body: ReadableStream<Uint8Array>, opts: Parameters<typeof parseSseStream>[1]) {
  const out: Array<{ event: string; data: unknown }> = []
  for await (const ev of parseSseStream(body, opts)) out.push(ev)
  return out
}

const deltaLine = (index: number, delta: Record<string, unknown>) =>
  `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index, delta })}\n\n`

describe('parseSseStream', () => {
  it('parses event/data pairs across chunk boundaries', async () => {
    const events = await collect(streamOf([
      'event: message_start\ndata: {"type":"message_start"}\n\nevent: content_block_',
      'delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
    ]))
    expect(events).toEqual([
      { event: 'message_start', data: { type: 'message_start' } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } },
    ])
  })

  it('skips comments, CRLF line endings and [DONE]-style empty data', async () => {
    const events = await collect(streamOf([': keep-alive\r\n\r\nevent: ping\r\ndata: {}\r\n\r\n']))
    expect(events).toEqual([{ event: 'ping', data: {} }])
  })

  it('throws on a non-JSON data line', async () => {
    await expect(collect(streamOf(['event: x\ndata: not-json\n\n']))).rejects.toThrow('invalid sse data')
  })
})

describe('parseSseStream delta coalescing', () => {
  const CBS = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
  const CBE = 'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'

  it('leaves deltas unmerged unless coalescing is enabled', async () => {
    const events = await collect(streamOf([
      CBS + deltaLine(0, { type: 'text_delta', text: 'hel' }) + deltaLine(0, { type: 'text_delta', text: 'lo' }) + CBE,
    ]))
    expect(events).toHaveLength(4)
    expect((events[1]!.data as { delta: { text: string } }).delta.text).toBe('hel')
    expect((events[2]!.data as { delta: { text: string } }).delta.text).toBe('lo')
  })

  it('merges adjacent same-block text deltas within one chunk and keeps boundaries', async () => {
    const events = await collectWith(streamOf([
      CBS + deltaLine(0, { type: 'text_delta', text: 'hel' }) + deltaLine(0, { type: 'text_delta', text: 'lo' }) + CBE,
    ]), { coalesceContentDeltas: true })
    expect(events).toEqual([
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    ])
  })

  it('merges per delta kind/index without crossing boundaries', async () => {
    const events = await collectWith(streamOf([
      deltaLine(0, { type: 'text_delta', text: 'a' })
      + deltaLine(0, { type: 'thinking_delta', thinking: 't1' })
      + deltaLine(0, { type: 'thinking_delta', thinking: 't2' })
      + deltaLine(1, { type: 'input_json_delta', partial_json: '{"a"' })
      + deltaLine(1, { type: 'input_json_delta', partial_json: ':1}' })
      + deltaLine(0, { type: 'signature_delta', signature: 's1' })
      + deltaLine(0, { type: 'signature_delta', signature: 's2' }),
    ]), { coalesceContentDeltas: true })
    const deltas = events.map((e) => (e.data as { delta: Record<string, unknown> }).delta)
    expect(deltas).toEqual([
      { type: 'text_delta', text: 'a' },
      { type: 'thinking_delta', thinking: 't1t2' },
      { type: 'input_json_delta', partial_json: '{"a":1}' },
      { type: 'signature_delta', signature: 's1s2' },
    ])
  })

  it('flushes at every read-chunk boundary (no cross-chunk hold)', async () => {
    const events = await collectWith(streamOf([
      deltaLine(0, { type: 'text_delta', text: 'a' }),
      deltaLine(0, { type: 'text_delta', text: 'b' }),
    ]), { coalesceContentDeltas: true })
    expect(events).toHaveLength(2)
    expect(events.map((e) => (e.data as { delta: { text: string } }).delta.text)).toEqual(['a', 'b'])
  })

  it('caps a merged delta at coalesceMaxChars', async () => {
    const events = await collectWith(streamOf([
      deltaLine(0, { type: 'text_delta', text: 'abcd' })
      + deltaLine(0, { type: 'text_delta', text: 'efgh' })
      + deltaLine(0, { type: 'text_delta', text: 'ij' }),
    ]), { coalesceContentDeltas: true, coalesceMaxChars: 6 })
    expect(events.map((e) => (e.data as { delta: { text: string } }).delta.text)).toEqual(['abcd', 'efghij'])
  })

  it('does not merge delta frames carrying extra fields', async () => {
    const events = await collectWith(streamOf([
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"},"extra":1}\n\n'
      + deltaLine(0, { type: 'text_delta', text: 'b' }),
    ]), { coalesceContentDeltas: true })
    expect(events).toHaveLength(2)
  })
})
