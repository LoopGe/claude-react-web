// Benchmark the native session-log history cache on a large synthetic log.
//
// Demonstrates the append-refresh win: a warm cache + one appended event used
// to read and decode the whole multi-MB log on every refresh; the cache now
// does a positioned read of only the appended suffix.
//
// Run: npx tsx scripts/bench-history-cache.ts

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { nativeHistoryCache } from '../server/providers/native/session-log/cache.js'
import { NativeSessionLog } from '../server/providers/native/session-log/log.js'

const EVENT_COUNT = Number(process.env.BENCH_EVENTS) || 8_000

function userEvent(index: number) {
  return {
    type: 'user' as const,
    uuid: `u-${index}`,
    session_id: 'bench',
    parent_tool_use_id: null,
    timestamp: '2026-12-27T00:00:00.000Z',
    message: {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: `message ${index} ${'lorem ipsum dolor sit amet '.repeat(12)}` }],
    },
  }
}

async function time<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now()
  const result = await fn()
  const ms = performance.now() - t0
  console.log(`${label.padEnd(34)} ${ms.toFixed(1).padStart(9)} ms`)
  return result
}

async function main() {
  const stateDir = await mkdtemp(join(tmpdir(), 'crw-history-bench-'))
  const id = 'bench'
  try {
    const log = NativeSessionLog.open({ stateDir, id, cwd: '/repo', resume: false })
    for (let i = 0; i < EVENT_COUNT; i++) log.append(userEvent(i))
    await log.flush()
    const fileStat = await stat(log.path)
    console.log(`synthetic log: ${EVENT_COUNT} events, ${(fileStat.size / (1024 * 1024)).toFixed(2)} MiB`)

    nativeHistoryCache.invalidate(id)
    const cold = await time('cold load (full parse)', () => nativeHistoryCache.load(stateDir, id))
    console.log(`  lines=${cold?.lines.length}`)
    await time('warm hit (stat only)', () => nativeHistoryCache.load(stateDir, id))

    // One small append: the cache should touch only the appended suffix.
    const appendStart = performance.now()
    log.append(userEvent(EVENT_COUNT))
    await log.flush()
    const appendedBytes = (await stat(log.path)).size - fileStat.size
    const incremental = await time('incremental load (appended suffix)', () => nativeHistoryCache.load(stateDir, id))
    console.log(`  appended=${appendedBytes} bytes, lines=${incremental?.lines.length}`)

    // Baseline: what the old refresh path always paid just to read the file.
    await time('baseline: readFile whole log', async () => {
      const raw = await readFile(log.path)
      return raw.length
    })

    const visibleMs = performance.now() - appendStart
    console.log(`append+incremental total: ${visibleMs.toFixed(1)} ms`)
    await log.close()
  } finally {
    nativeHistoryCache.invalidate(id)
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

await main()
