// Environment: happy-dom (SessionStore uses window.clearTimeout in destroy()).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { SessionStore } from '../session-store/store'
import type { SdkMessage } from '../types'
import type { TranscriptPageResponse } from '../../shared/transcript-page'
import type { WsServerFrame } from '../ws-types'
import { SessionSynchronizer } from './session-synchronizer'
import type { SessionSyncHub } from './session-synchronizer'
import { runtimeT } from '../test-utils/i18n'

type SyncOptions = Omit<ConstructorParameters<typeof SessionSynchronizer>[0], 't'>
const newSync = (options: SyncOptions) => new SessionSynchronizer({ ...options, t: runtimeT })

type Listener = (frame: WsServerFrame) => void
let listeners: Map<string, Set<Listener>>

const fakeHub: SessionSyncHub = {
  addSessionListener: (id, fn) => {
    let set = listeners.get(id)
    if (!set) listeners.set(id, (set = new Set()))
    set.add(fn)
    return () => { set!.delete(fn) }
  },
  subscribe: () => () => {},
}

const userMsg = (seq: number): SdkMessage => ({
  type: 'user',
  uuid: `u-${seq}`,
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text: `q${seq}` }] },
}) as unknown as SdkMessage

function page(
  seqs: number[],
  over: Partial<TranscriptPageResponse> = {},
): TranscriptPageResponse {
  return {
    generation: 0,
    headSeq: (seqs[seqs.length - 1] ?? 0) + 1,
    totalCount: seqs.length,
    startIndex: seqs[0] ?? 0,
    hasMore: false,
    messages: seqs.map((seq) => ({ seq, msg: userMsg(seq) })),
    tombstones: [],
    ...over,
  }
}

const EMPTY_OUTLINE = {
  generation: 0, asOfSeq: -1, ownerSeq: null, entries: [], totalCount: 0, omittedCount: 0,
}

/** Scripted REST server. `beforePages` answers `?before=<n>`; a missing entry
 *  answers an empty page with `hasMore: false`. */
interface ServerScript {
  tail: TranscriptPageResponse
  beforePages: Map<number, TranscriptPageResponse | (() => Promise<TranscriptPageResponse>)>
  beforeCalls: string[]
}

let script: ServerScript

function makeSync(id: string, store: SessionStore) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/outline')) return EMPTY_OUTLINE
    const before = /before=(\d+)/.exec(path)
    if (before) {
      script.beforeCalls.push(path)
      const at = Number(before[1])
      const answer = script.beforePages.get(at)
      if (typeof answer === 'function') return answer()
      return answer ?? page([], { startIndex: at, headSeq: at, hasMore: false })
    }
    if (path.includes('/messages')) return script.tail
    throw new Error(`unexpected GET ${path}`)
  })
  const sync = newSync({
    sessionId: id,
    store,
    hub: fakeHub,
    get: get as never,
    post: vi.fn() as never,
    handlers: { onRequest: () => {}, onResolved: () => {} },
  })
  return { sync, get }
}

const waitFor = async (fn: () => boolean) => {
  await vi.waitFor(() => expect(fn()).toBe(true), { timeout: 2000 })
}

beforeEach(() => {
  listeners = new Map()
  script = {
    // Tail page covers 200..399; the jump has to walk `before=200` next.
    tail: page([200, 201, 202], { headSeq: 400, hasMore: true }),
    beforePages: new Map([[200, page([0, 1, 2, 3, 4, 5], { headSeq: 6, hasMore: false, startIndex: 0 })]]),
    beforeCalls: [],
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SessionSynchronizer.loadThroughSeq', () => {
  it('walks back one page when the target is just below the window front', async () => {
    const store = new SessionStore('s-jump-one')
    const { sync } = makeSync('s-jump-one', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 200)

    const result = await sync.loadThroughSeq(3, 'u-3')
    expect(result).toBe('loaded')
    expect(store.getSnapshot().oldestSeq).toBe(0)
    expect(script.beforeCalls).toHaveLength(1)
    expect(script.beforeCalls[0]).toContain('before=200')
    expect(store.seqForUuid('u-3')).toBe(3)
    expect(sync.getPagingSnapshot().jump).toBeNull()
    sync.stop()
  })

  it('pages repeatedly until the target seq is inside the window', async () => {
    script.tail = page([400, 401], { headSeq: 500, hasMore: true })
    script.beforePages = new Map([
      [400, page([200, 201], { headSeq: 300, hasMore: true, startIndex: 200 })],
      [200, page([0, 1, 2], { headSeq: 100, hasMore: false, startIndex: 0 })],
    ])
    const store = new SessionStore('s-jump-multi')
    const { sync } = makeSync('s-jump-multi', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 400)

    expect(await sync.loadThroughSeq(2, 'u-2')).toBe('loaded')
    expect(store.getSnapshot().oldestSeq).toBe(0)
    expect(script.beforeCalls.map((p) => /before=(\d+)/.exec(p)?.[1])).toEqual(['400', '200'])
    sync.stop()
  })

  it('does nothing when the target is already on screen', async () => {
    const store = new SessionStore('s-jump-noop')
    const { sync } = makeSync('s-jump-noop', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 200)

    expect(await sync.loadThroughSeq(201, 'u-201')).toBe('loaded')
    expect(script.beforeCalls).toHaveLength(0)
    sync.stop()
  })

  it('reports not-found when a page makes no progress (all tombstones)', async () => {
    script.beforePages = new Map([[200, page([], { startIndex: 200, headSeq: 300, hasMore: true })]])
    const store = new SessionStore('s-jump-stuck')
    const { sync } = makeSync('s-jump-stuck', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 200)

    expect(await sync.loadThroughSeq(3, 'u-3')).toBe('not-found')
    expect(store.getSnapshot().oldestSeq).toBe(200)
    sync.stop()
  })

  it('reports not-found when history is exhausted below the target', async () => {
    script.beforePages = new Map([[200, page([0, 1], { headSeq: 2, hasMore: false, startIndex: 0 })]])
    const store = new SessionStore('s-jump-exhausted')
    const { sync } = makeSync('s-jump-exhausted', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 200)

    // Target seq 900 was never in the transcript: reaching the front (0) is
    // still above it, and hasOlder is false.
    expect(await sync.loadThroughSeq(900, 'u-900')).toBe('not-found')
    sync.stop()
  })

  it('aborts when a page belongs to another seq generation', async () => {
    script.beforePages = new Map([[200, page([0, 1], { generation: 1, headSeq: 300, hasMore: true })]])
    const store = new SessionStore('s-jump-gen')
    const { sync } = makeSync('s-jump-gen', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 200)

    expect(await sync.loadThroughSeq(3, 'u-3')).toBe('generation-changed')
    // The mismatched page must not have been folded in.
    expect(store.getSnapshot().oldestSeq).toBe(200)
    sync.stop()
  })

  it('exposes progress while paging and lets a newer jump supersede it', async () => {
    // Every `before=200` request parks; the test releases them all once the
    // superseding jump is in flight (a single shared resolver would leave the
    // first call's promise pending forever).
    const parked: Array<() => void> = []
    script.beforePages = new Map([
      [200, () => new Promise<TranscriptPageResponse>((resolve) => {
        parked.push(() => resolve(page([0, 1], { headSeq: 2, hasMore: false, startIndex: 0 })))
      })],
    ])
    const store = new SessionStore('s-jump-supersede')
    const { sync } = makeSync('s-jump-supersede', store)
    sync.start()
    await waitFor(() => store.getSnapshot().oldestSeq === 200)

    const first = sync.loadThroughSeq(3, 'u-3')
    // The jump is in flight: the snapshot carries the target so the dropdown
    // can show "loading".
    await waitFor(() => sync.getPagingSnapshot().jump?.uuid === 'u-3')

    const second = sync.loadThroughSeq(1, 'u-1')
    for (const release of parked) release()

    expect(await first).toBe('generation-changed')
    expect(await second).toBe('loaded')
    expect(sync.getPagingSnapshot().jump).toBeNull()
    sync.stop()
  })
})
