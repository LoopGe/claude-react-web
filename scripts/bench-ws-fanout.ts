// WebSocket fanout / frame-batching benchmark.
//
//   1. Model the current frame-bridge batcher across N subscribers (legacy
//      per-event frames vs streamEventsV1 batches).
//   2. Real loopback WebSocket throughput through WsWriteQueue.
//
// Run: npm run bench:ws-fanout
// Env: BENCH_EVENTS=20000 BENCH_WS_FRAMES=2000 BENCH_WS_BYTES=512

import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { WebSocketServer, WebSocket } from 'ws'
import { createStreamEventBatcher } from '../server/frame-bridge.js'
import { WsWriteQueue } from '../server/ws-sink.js'
import { formatBytes, formatMs, measureSync, row } from './bench-lib.js'

const EVENTS = Number(process.env.BENCH_EVENTS) || 20_000
const WS_FRAMES = Number(process.env.BENCH_WS_FRAMES) || 2000
const WS_PAYLOAD_BYTES = Number(process.env.BENCH_WS_BYTES) || 512

function streamEvents(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    type: 'stream_event',
    uuid: `se-${i}`,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `token-${i} ` } },
  }))
}

function benchBatching(): void {
  console.log(`bench-ws-fanout — events=${EVENTS}\n`)
  const events = streamEvents(EVENTS)
  for (const subscribers of [1, 2, 4, 8]) {
    let oldBytes = 0
    const oldStats = measureSync(() => {
      oldBytes = 0
      for (const message of events) {
        const json = JSON.stringify({ kind: 'message', sessionId: 'bench', message })
        oldBytes += json.length * subscribers
      }
    }, 3, 1)

    let newBytes = 0
    let newFrames = 0
    const newStats = measureSync(() => {
      newBytes = 0
      newFrames = 0
      const batchers = Array.from({ length: subscribers }, () =>
        createStreamEventBatcher('bench', {
          send() {},
          sendRaw(data) {
            newFrames++
            newBytes += data.length
          },
          close() {},
        }, () => false))
      for (const message of events) {
        for (const batcher of batchers) batcher.push(message)
      }
      for (const batcher of batchers) batcher.flush('barrier')
    }, 1, 0)

    row(
      `subscribers=${subscribers}`,
      18,
      `legacy ${formatMs(oldStats.median)} ${formatBytes(oldBytes)}`,
      `batched ${formatMs(newStats.median)} ${formatBytes(newBytes)} frames=${newFrames}`,
      `bytes ${(oldBytes / Math.max(newBytes, 1)).toFixed(2)}x smaller`,
    )
  }
  console.log('')
}

async function benchLoopback(): Promise<void> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  const { port } = wss.address() as AddressInfo
  let closeServer: (() => void) | null = null
  try {
    const payload = 'x'.repeat(WS_PAYLOAD_BYTES)
    const queueHolder: { enqueue: (() => void) | null } = { enqueue: null }
    wss.on('connection', (socket) => {
      const queue = new WsWriteQueue(socket)
      queueHolder.enqueue = () => {
        for (let i = 0; i < WS_FRAMES; i++) queue.enqueueRaw(`${String(i).padStart(6, '0')}:${payload}`, 'bench')
      }
    })
    const client = new WebSocket(`ws://127.0.0.1:${port}`)
    let received = 0
    let receivedBytes = 0
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('loopback ws timeout')), 15_000)
      client.on('message', (data) => {
        received++
        receivedBytes += typeof data === 'string' ? data.length : (data as Buffer).length
        if (received >= WS_FRAMES) {
          clearTimeout(timer)
          resolve()
        }
      })
      client.on('error', (err) => { clearTimeout(timer); reject(err) })
    })
    await once(client, 'open')
    // Give the server its connection handler, then drive the enqueue loop.
    while (!queueHolder.enqueue) await new Promise((r) => setTimeout(r, 1))
    const t0 = performance.now()
    queueHolder.enqueue()
    await done
    const ms = performance.now() - t0
    console.log(
      `loopback ws: ${WS_FRAMES} frames × ${WS_PAYLOAD_BYTES}B = ${formatBytes(receivedBytes)}  ` +
      `${formatMs(ms)}  ${Math.round(WS_FRAMES / (ms / 1000)).toLocaleString()} frames/s  ` +
      `${(receivedBytes / 1024 / 1024 / (ms / 1000)).toFixed(1)} MiB/s`,
    )
    client.close()
    closeServer = () => wss.close()
  } finally {
    closeServer?.()
    wss.close()
  }
}

benchBatching()
await benchLoopback()
