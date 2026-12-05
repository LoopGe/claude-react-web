// Environment: happy-dom (SessionStore uses window.clearTimeout in destroy).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { SessionStore } from '../session-store/store'
import type { SessionOutlineSnapshot } from '../../shared/session-outline'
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

function dispatchToSession(id: string, frame: WsServerFrame) {
  for (const fn of listeners.get(id) ?? []) fn(frame)
}

const HUMAN = (text: string) => ({
  type: 'user',
  uuid: `u-${text}`,
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text }] },
})

function snap(entries: SessionOutlineSnapshot['entries'], generation = 0): SessionOutlineSnapshot {
  const last = entries.length ? entries[entries.length - 1].seq : -1
  return { generation, asOfSeq: last, ownerSeq: last < 0 ? null : last, entries, totalCount: entries.length, omittedCount: 0 }
}

function entry(seq: number, preview: string) {
  return { seq, uuid: `u-${seq}`, preview, truncated: false, response: '', responseTruncated: false }
}

/** Fake REST: the tail page is always empty at `headSeq`, and `/outline`
 *  answers from `outlineAnswer` (which a test may replace with a rejection or
 *  a deferred promise). */
let outlineAnswer: () => Promise<SessionOutlineSnapshot>
let outlineCalls: number

function makeSync(id: string, store: SessionStore) {
  const get = vi.fn(async (path: string) => {
    if (path.endsWith('/outline')) {
      outlineCalls++
      return outlineAnswer()
    }
    if (path.includes('/messages')) {
      return { generation: 0, headSeq: 0, totalCount: 0, startIndex: 0, hasMore: false, messages: [], tombstones: [] }
    }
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
  outlineCalls = 0
  outlineAnswer = async () => snap([])
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SessionSynchronizer outline wiring', () => {
  it('fetches the outline on start, alongside the tail page', async () => {
    const store = new SessionStore('sync-outline-start')
    outlineAnswer = async () => snap([entry(0, 'q1'), entry(2, 'q2')])
    const { sync } = makeSync('sync-outline-start', store)
    sync.start()
    await waitFor(() => store.getSnapshot().outline != null)
    expect(outlineCalls).toBe(1)
    expect(store.getSnapshot().outline!.entries.map((e) => e.preview)).toEqual(['q1', 'q2'])
    sync.stop()
  })

  it('a failing outline fetch leaves outline null and does not raise an error', async () => {
    const store = new SessionStore('sync-outline-fail')
    outlineAnswer = async () => { throw new Error('404') }
    const { sync } = makeSync('sync-outline-fail', store)
    sync.start()
    await waitFor(() => store.getSnapshot().replayReady)
    expect(store.getSnapshot().outline).toBeNull()
    expect(store.getSnapshot().error).toBeNull()
    sync.stop()
  })

  it('refetches on every attached frame and keeps entries until the new snapshot lands', async () => {
    const store = new SessionStore('sync-outline-attach')
    outlineAnswer = async () => snap([entry(0, 'q1')])
    const { sync } = makeSync('sync-outline-attach', store)
    sync.start()
    await waitFor(() => store.getSnapshot().outline != null)

    // Deferred second answer: the old entries must stay visible (no flicker).
    let release: (s: SessionOutlineSnapshot) => void = () => {}
    outlineAnswer = () => new Promise((resolve) => { release = resolve })
    dispatchToSession('sync-outline-attach', { kind: 'attached', sessionId: 'sync-outline-attach', generation: 0, headSeq: 20 })
    await waitFor(() => outlineCalls === 2)
    expect(store.getSnapshot().outline!.entries.map((e) => e.preview)).toEqual(['q1'])

    release(snap([entry(0, 'q1'), entry(5, 'q2-new')]))
    await waitFor(() => store.getSnapshot().outline!.entries.length === 2)
    sync.stop()
  })

  it('feeds durable message frames into the outline; ephemeral frames are ignored', async () => {
    const store = new SessionStore('sync-outline-live')
    const { sync } = makeSync('sync-outline-live', store)
    sync.start()
    await waitFor(() => store.getSnapshot().outline != null)

    dispatchToSession('sync-outline-live', {
      kind: 'message',
      sessionId: 'sync-outline-live',
      seq: 1,
      generation: 0,
      message: HUMAN('brand new question') as never,
    })
    // Ephemeral frame shape: the server omits seq/generation — cast past the
    // wire type, exactly like a synthetic stream_event frame on the host.
    dispatchToSession('sync-outline-live', {
      kind: 'message',
      sessionId: 'sync-outline-live',
      message: { type: 'stream_event', event: {} },
    } as unknown as WsServerFrame)
    const outline = store.getSnapshot().outline!
    expect(outline.entries.map((e) => e.preview)).toEqual(['brand new question'])
    expect(outline.asOfSeq).toBe(1)
    sync.stop()
  })
})
