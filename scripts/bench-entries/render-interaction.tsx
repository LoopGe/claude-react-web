// Browser benchmark entry (bundled by scripts/bench-render-interaction.ts):
// mounts a synthetic transcript list driven by the real SessionStore and
// times mount, search filter, streaming flushes, and a session switch.

import { createElement as h, memo, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { SessionStore } from '../../src/session-store/store.js'
import type { TranscriptItem } from '../../src/session-store/types.js'
import type { SdkMessage } from '../../src/types.js'

declare global {
  interface Window {
    __benchRenderInteraction?: (opts?: { rows?: number; rounds?: number }) => Promise<{
      mountMs: number
      filterMs: number
      flushAvgMs: number
      flushTotalMs: number
      switchMs: number
      rowRenders: number
    }>
  }
}

let rowRenders = 0
const Row = memo(function Row({ item }: { item: TranscriptItem }): ReactNode {
  rowRenders++
  const text = item.plainText ?? ''
  return h('div', { className: 'row' }, h('span', null, item.id), ' ', text.slice(0, 200))
})

function makeMessages(count: number): SdkMessage[] {
  const out: SdkMessage[] = []
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) {
      out.push({
        type: 'user', uuid: `u-${i}`, parent_tool_use_id: null,
        message: { role: 'user', content: `question ${i} ${i % 10 === 0 ? 'omega target' : 'ordinary'} ${'context '.repeat(20)}` },
      } as unknown as SdkMessage)
    } else {
      out.push({
        type: 'assistant', uuid: `a-${i}`, parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: `answer ${i} ${i % 10 === 0 ? 'omega target' : 'ordinary'} ${'details '.repeat(30)}` }] },
      } as unknown as SdkMessage)
    }
  }
  return out
}

interface Api { setQuery: (q: string) => void; setStore: (s: SessionStore) => void }

function App({ initialStore, api }: { initialStore: SessionStore; api: Api }) {
  const [store, setStore] = useState(initialStore)
  const [query, setQuery] = useState('')
  api.setQuery = setQuery
  api.setStore = setStore
  const snapshot = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot(),
    () => store.getSnapshot(),
  )
  const filtered = useMemo(
    () => snapshot.items.filter((item) => !query || (item.plainText ?? '').includes(query)),
    [snapshot.items, query],
  )
  const draft = snapshot.liveScopes.get('main')?.draft?.text ?? ''
  return h('div', { id: 'transcript' },
    filtered.map((item) => h(Row, { key: item.id, item })),
    draft ? h('div', { id: 'draft' }, draft) : null,
  )
}

function seedStore(rows: number): SessionStore {
  const store = new SessionStore(`bench-${Math.random()}`)
  store.dispatch({ type: 'REPLAY_REPLACE', messages: makeMessages(rows), permissions: [] })
  return store
}

window.__benchRenderInteraction = async (opts = {}) => {
  const rows = opts.rows ?? 800
  const flushCount = opts.rounds ?? 50
  const container = document.getElementById('root')!
  const root = createRoot(container)
  const api = { setQuery: () => {}, setStore: () => {} } as Api
  const store = seedStore(rows)

  rowRenders = 0
  const t0 = performance.now()
  flushSync(() => { root.render(h(App, { initialStore: store, api })) })
  const mountMs = performance.now() - t0

  const tFilter = performance.now()
  flushSync(() => { api.setQuery('omega') })
  const filterMs = performance.now() - tFilter
  flushSync(() => { api.setQuery('') })

  const flushTimes: number[] = []
  for (let i = 0; i < flushCount; i++) {
    const tf = performance.now()
    flushSync(() => {
      store.dispatch({
        type: 'STREAM_EVENTS_BATCH',
        items: [{
          parent_tool_use_id: null,
          uuid: `bench-stream-${i}`,
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `chunk-${i} ` } },
        }],
      })
      store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    })
    flushTimes.push(performance.now() - tf)
  }
  const flushTotalMs = flushTimes.reduce((a, b) => a + b, 0)

  const other = seedStore(rows)
  const tSwitch = performance.now()
  flushSync(() => { api.setStore(other) })
  const switchMs = performance.now() - tSwitch

  const renders = rowRenders
  flushSync(() => { root.unmount() })
  await store.destroy()
  await other.destroy()
  return {
    mountMs,
    filterMs,
    flushAvgMs: flushTotalMs / flushCount,
    flushTotalMs,
    switchMs,
    rowRenders: renders,
  }
}
