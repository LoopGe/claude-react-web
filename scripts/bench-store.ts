// Client session-store reducer + snapshot benchmark.
//
// Run: npm run bench:store
//      npm run bench:store-snapshot
// Env: BENCH_SIZES=1000,5000,10000 BENCH_ROUNDS=10

import type { SdkMessage } from '../src/types.js'
import { createInitialSessionState, MAIN_LIVE_SCOPE } from '../src/session-store/types.js'
import { reduceSessionState } from '../src/session-store/reducer.js'
import { SessionStore } from '../src/session-store/store.js'
import { formatMs, measureSync, row } from './bench-lib.js'

const SIZES = (process.env.BENCH_SIZES ?? '300,700,1000').split(',').map(Number)
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 10

function userMsg(uuid: string, content: string): SdkMessage {
  return { type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null } as unknown as SdkMessage
}
function assistantMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } as unknown as SdkMessage
}
function streamEvent(uuid: string, text: string): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  } as unknown as SdkMessage
}

function seedMessages(count: number): SdkMessage[] {
  const messages: SdkMessage[] = []
  for (let i = 0; i < count; i++) {
    messages.push(i % 2 === 0
      ? userMsg(`u-${i}`, `question ${i} ${'context '.repeat(8)}`)
      : assistantMsg(`a-${i}`, `answer ${i} ${'detail '.repeat(12)}`))
  }
  return messages
}

function seedState(messages: SdkMessage[]) {
  return reduceSessionState(createInitialSessionState('bench'), {
    type: 'REPLAY_REPLACE',
    messages,
    permissions: [],
  })
}

function benchReducer(): void {
  console.log(`bench-store (reducer) — rounds=${ROUNDS}\n`)
  for (const size of SIZES) {
    const messages = seedMessages(size)
    const seedTime = measureSync(() => { seedState(messages) }, 3, 0)
    const base = seedState(messages)
    const dirtyBase = reduceSessionState(base, { type: 'MESSAGE', message: streamEvent('se-dirty', 'pre ') })
    const actions = [
      { label: 'MESSAGE user echo', action: { type: 'MESSAGE' as const, message: userMsg('incoming-u', 'hello') }, base },
      { label: 'MESSAGE assistant', action: { type: 'MESSAGE' as const, message: assistantMsg('incoming-a', 'reply') }, base },
      { label: 'MESSAGE stream_event', action: { type: 'MESSAGE' as const, message: streamEvent('se-0', 'delta ') }, base },
      {
        label: 'STREAM_EVENTS_BATCH x16',
        action: {
          type: 'STREAM_EVENTS_BATCH' as const,
          items: Array.from({ length: 16 }, (_, i) => ({
            parent_tool_use_id: null,
            uuid: `batch-${i}`,
            event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `d${i} ` } },
          })),
        },
        base,
      },
      { label: 'LIVE_TURN_FLUSH', action: { type: 'LIVE_TURN_FLUSH' as const }, base: dirtyBase },
    ]
    console.log(`messages=${size} (seed REPLAY_REPLACE ${formatMs(seedTime.median)}), items=${base.mirror.items.length}`)
    row('  action', 28, 'median'.padStart(10), 'best'.padStart(10), 'worst'.padStart(10))
    for (const entry of actions) {
      const stats = measureSync(() => { reduceSessionState(entry.base, entry.action) }, ROUNDS, 2)
      row(`  ${entry.label}`, 28,
        formatMs(stats.median).padStart(10),
        formatMs(stats.best).padStart(10),
        formatMs(stats.worst).padStart(10))
    }
    console.log('')
  }
}

function ensureWindowStub(): void {
  const g = globalThis as unknown as { window?: { setTimeout: unknown; clearTimeout: unknown } }
  if (g.window) return
  g.window = {
    setTimeout: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return timer
    },
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  }
}

async function benchSnapshot(): Promise<void> {
  ensureWindowStub()
  console.log(`bench-store-snapshot — rounds=${ROUNDS}\n`)
  for (const size of SIZES) {
    const messages = seedMessages(size)
    const store = new SessionStore(`bench-snap-${size}`)
    const seedStats = measureSync(() => {
      store.dispatch({ type: 'REPLAY_REPLACE', messages, permissions: [] })
    }, 1, 0)
    console.log(`messages=${size} items=${store.getSnapshot().items.length} seed-snapshot=${formatMs(seedStats.worst)}`)
    let n = 0
    const dispatchStats = measureSync(() => {
      n += 1
      store.dispatch({ type: 'CONTEXT_USAGE', usage: { totalTokens: n } as never })
    }, ROUNDS, 2)
    // Streaming batch dispatch: one reducer + one snapshot per 16 events.
    const items = Array.from({ length: 16 }, (_, i) => ({
      parent_tool_use_id: null,
      uuid: `sb-${i}`,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `t${i} ` } },
    }))
    let k = 0
    const batchStats = measureSync(() => {
      k += 1
      store.dispatch({
        type: 'STREAM_EVENTS_BATCH',
        items: items.map((item) => ({ ...item, uuid: `${item.uuid}-${k}` })),
      })
    }, ROUNDS, 2)
    row('  dispatch default (buildSnapshot)', 38, `${formatMs(dispatchStats.median)} median`)
    row('  dispatch STREAM_EVENTS_BATCH x16', 38, `${formatMs(batchStats.median)} median`)
    const live = store.getState().mirror.liveScopes.get(MAIN_LIVE_SCOPE)?.liveTurn
    if (live) row('  live scope dirty', 38, String(live.dirty))
    console.log('')
    await store.destroy()
  }
}

if (process.argv.includes('--snapshot')) await benchSnapshot()
else benchReducer()
