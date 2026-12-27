// Benchmark the streaming ingest path (SSE parse) and the server→client frame
// cost model (per-delta vs batched frames).
//
// Run: npx tsx scripts/bench-streaming.ts
// Env: BENCH_EVENTS (default 30000), BENCH_ROUNDS (default 5)

import { performance } from 'node:perf_hooks'
import { parseSseStream } from '../server/providers/native/sse.js'

const EVENT_COUNT = Number(process.env.BENCH_EVENTS) || 30_000
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

function sseEvent(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

function textStream(count: number, text: string): string {
  const parts: string[] = []
  parts.push(sseEvent('message_start', {
    type: 'message_start',
    message: { id: 'msg_bench', type: 'message', role: 'assistant', model: 'bench', content: [], usage: { input_tokens: 1, output_tokens: 0 } },
  }))
  parts.push(sseEvent('content_block_start', {
    type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
  }))
  for (let i = 0; i < count; i++) {
    parts.push(sseEvent('content_block_delta', {
      type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `${text} ${i % 97}` },
    }))
  }
  parts.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
  parts.push(sseEvent('message_delta', {
    type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 },
  }))
  parts.push(sseEvent('message_stop', { type: 'message_stop' }))
  return parts.join('')
}

function thinkingStream(count: number): string {
  const parts: string[] = []
  parts.push(sseEvent('content_block_start', {
    type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' },
  }))
  for (let i = 0; i < count; i++) {
    parts.push(sseEvent('content_block_delta', {
      type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm ' },
    }))
  }
  parts.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
  return parts.join('')
}

function toBuffer(text: string): Buffer {
  return Buffer.from(text, 'utf8')
}

function streamOf(bytes: Buffer, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const end = Math.min(offset + chunkSize, bytes.length)
      controller.enqueue(bytes.subarray(offset, end))
      offset = end
    },
  })
}

async function runParse(
  bytes: Buffer,
  chunkSize: number,
  coalesce: boolean,
): Promise<{ inputEvents: number; outputEvents: number }> {
  let inputEvents = 0
  let outputEvents = 0
  for await (const ev of parseSseStream(streamOf(bytes, chunkSize), { coalesceContentDeltas: coalesce })) {
    outputEvents++
    if (ev.event === 'content_block_delta') inputEvents++
  }
  return { inputEvents, outputEvents }
}

async function benchParse(
  label: string,
  bytes: Buffer,
  chunkSize: number,
  coalesce: boolean,
): Promise<void> {
  // Warm-up (also populates V8 ICs/JIT).
  await runParse(bytes, chunkSize, coalesce)
  const samples: number[] = []
  let result = { inputEvents: 0, outputEvents: 0 }
  for (let r = 0; r < ROUNDS; r++) {
    const t0 = performance.now()
    result = await runParse(bytes, chunkSize, coalesce)
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  const median = samples[Math.floor(samples.length / 2)]!
  const best = samples[0]!
  const mib = bytes.length / (1024 * 1024)
  console.log(
    `${label.padEnd(34)} ` +
    `median ${median.toFixed(1).padStart(6)} ms (best ${best.toFixed(1).padStart(6)} ms)  ` +
    `${(mib / (median / 1000)).toFixed(0).padStart(5)} MiB/s  ` +
    `in=${result.inputEvents} out=${result.outputEvents}  ` +
    `chunk=${chunkSize}B coalesce=${coalesce}`,
  )
}

function medianTime(fn: () => void, rounds: number): number {
  fn()
  const samples: number[] = []
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now()
    fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]!
}

function benchFrameBatching(count: number): void {
  console.log('\nFrame batching cost model (server JSON.stringify + client JSON.parse, simulation):')
  const deltas = Array.from({ length: count }, (_, i) => ({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: `token-${i} ` },
  }))
  for (const batchSize of [1, 4, 8, 16, 32]) {
    const frames: unknown[] = []
    for (let i = 0; i < deltas.length; i += batchSize) {
      const group = deltas.slice(i, i + batchSize)
      frames.push({
        kind: 'message',
        sessionId: 'bench',
        message: batchSize === 1
          ? { type: 'stream_event', uuid: `se-${i}`, parent_tool_use_id: null, event: group[0] }
          : { type: 'stream_event_batch', parent_tool_use_id: null, events: group },
      })
    }
    let bytes = 0
    const serializeMs = medianTime(() => {
      bytes = 0
      for (const frame of frames) bytes += JSON.stringify(frame).length
    }, 3)
    const serialized = frames.map((frame) => JSON.stringify(frame))
    const parseMs = medianTime(() => {
      for (const text of serialized) JSON.parse(text)
    }, 3)
    console.log(
      `batch=${String(batchSize).padStart(2)}  frames=${String(frames.length).padStart(6)}  ` +
      `bytes=${(bytes / (1024 * 1024)).toFixed(2).padStart(6)} MiB  ` +
      `serialize=${serializeMs.toFixed(1).padStart(6)} ms  ` +
      `parse=${parseMs.toFixed(1).padStart(6)} ms`,
    )
  }
}

async function main(): Promise<void> {
  console.log(`SSE parser benchmark — events=${EVENT_COUNT}, rounds=${ROUNDS}\n`)

  const text = toBuffer(textStream(EVENT_COUNT, 'streaming token'))
  console.log(`text stream: ${(text.length / (1024 * 1024)).toFixed(2)} MiB`)
  await benchParse('text 4KiB chunks / coalesce', text, 4096, true)
  await benchParse('text 4KiB chunks / raw', text, 4096, false)
  await benchParse('text 16KiB chunks / coalesce', text, 16384, true)

  const cjk = toBuffer(textStream(Math.min(EVENT_COUNT, 15_000), '流式输出测试文本'))
  console.log(`\ncjk stream: ${(cjk.length / (1024 * 1024)).toFixed(2)} MiB (chunks split UTF-8)`)
  await benchParse('cjk 1KiB chunks / coalesce', cjk, 1024, true)

  const thinking = toBuffer(thinkingStream(EVENT_COUNT))
  console.log(`\nthinking stream: ${(thinking.length / (1024 * 1024)).toFixed(2)} MiB`)
  await benchParse('thinking 1KiB / coalesce', thinking, 1024, true)
  await benchParse('thinking 1KiB / raw', thinking, 1024, false)

  console.log('\nsingle large chunk (all events in one network read):')
  await benchParse('text 1M chunk / coalesce', text, text.length, true)
  await benchParse('text 1M chunk / raw', text, text.length, false)

  benchFrameBatching(EVENT_COUNT)
}

await main()
