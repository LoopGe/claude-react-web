// Native session-log append/flush/fsync benchmark.
//
// Run: npm run bench:log-flush
// Env: BENCH_EVENTS=2000 BENCH_DURABLE=20

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { NativeSessionLog } from '../server/providers/native/session-log/log.js'
import { formatBytes, formatMs, measureAsync, row, stats } from './bench-lib.js'

const EVENTS = Number(process.env.BENCH_EVENTS) || 2000
const DURABLE = Number(process.env.BENCH_DURABLE) || 20

function event(i: number) {
  return {
    type: 'user' as const,
    uuid: `u-${i}`,
    session_id: 'bench-log',
    parent_tool_use_id: null,
    timestamp: '2026-12-27T00:00:00.000Z',
    message: { role: 'user' as const, content: [{ type: 'text' as const, text: `message ${i} ${'payload '.repeat(20)}` }] },
  }
}

async function main(): Promise<void> {
  const stateDir = await mkdtemp(join(tmpdir(), 'crw-bench-log-'))
  const log = NativeSessionLog.open({ stateDir, id: 'bench-log', cwd: '/repo', resume: false })
  try {
    console.log(`bench-log-flush — events=${EVENTS} durable=${DURABLE}\n`)

    // Buffered append + one flush.
    const appendStart = performance.now()
    for (let i = 0; i < EVENTS; i++) log.append(event(i))
    const appendMs = performance.now() - appendStart
    const flushStart = performance.now()
    await log.flush()
    const flushMs = performance.now() - flushStart
    const roughBytes = EVENTS * JSON.stringify(event(0)).length
    row('buffered append', 28,
      `${formatMs(appendMs)} total`,
      `${Math.round(EVENTS / (appendMs / 1000)).toLocaleString()} events/s`)
    row('flush (one fsync)', 28, formatMs(flushMs), `~${formatBytes(roughBytes)}`)

    // Per-event durable append (appendDurable / flush under the writer queue).
    const samples: number[] = []
    for (let i = 0; i < DURABLE; i++) {
      const t0 = performance.now()
      log.append(event(EVENTS + i))
      await log.flush()
      samples.push(performance.now() - t0)
    }
    const s = stats(samples)
    console.log('')
    row('durable append+flush', 28,
      `median ${formatMs(s.median)}`,
      `p95~${formatMs(s.samples >= 20 ? [...samples].sort((a, b) => a - b)[Math.floor(samples.length * 0.95)]! : s.worst)}`,
      `max ${formatMs(s.worst)}`)

    // Four concurrent sessions, batched append + parallel flush.
    const others = Array.from({ length: 4 }, (_, i) =>
      NativeSessionLog.open({ stateDir, id: `bench-${i}`, cwd: '/repo', resume: false }))
    const parallel = await measureAsync(async () => {
      for (const [i, l] of others.entries()) {
        for (let j = 0; j < 200; j++) l.append(event(i * 1000 + j))
      }
      await Promise.all(others.map((l) => l.flush()))
    }, 3, 1)
    row('4-session parallel flush', 28, `${formatMs(parallel.median)} median`)
    await Promise.all(others.map((l) => l.close()))
  } finally {
    await log.close().catch(() => {})
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

await main()
