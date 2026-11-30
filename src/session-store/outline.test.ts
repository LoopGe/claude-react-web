import { describe, expect, it } from 'vitest'
import { SessionStore } from './store'
import type { SessionOutlineSnapshot } from '../../shared/session-outline'

const HUMAN = (text: string) => ({
  type: 'user',
  uuid: `u-${text}`,
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text }] },
})
const ASSISTANT = (text: string) => ({
  type: 'assistant',
  uuid: `a-${text}`,
  parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
})

function snapshot(entries: SessionOutlineSnapshot['entries'], extra: Partial<SessionOutlineSnapshot> = {}): SessionOutlineSnapshot {
  return { generation: 0, asOfSeq: entries.length ? entries[entries.length - 1].seq : -1, ownerSeq: entries.length ? entries[entries.length - 1].seq : null, entries, totalCount: entries.length, omittedCount: 0, ...extra }
}

function entry(seq: number, preview: string, response = '') {
  return { seq, uuid: `u-${seq}`, preview, truncated: false, response, responseTruncated: false }
}

function liveRow(seq: number, msg: unknown, generation = 0) {
  return { type: 'OUTLINE_LIVE_ROW' as const, generation, seq, uuid: (msg as { uuid?: string }).uuid ?? null, msg }
}

describe('outline store slice', () => {
  it('adopts the snapshot and exposes it on the snapshot', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1', 'a1')]) })
    expect(store.getSnapshot().outline).toMatchObject({ generation: 0, asOfSeq: 0, ownerSeq: 0 })
    expect(store.getSnapshot().outline!.entries).toHaveLength(1)
  })

  it('drops a snapshot from an already-adopted older generation', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 3, headSeq: 10, messages: [], tombstones: [], hasMore: false })
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'x')], { generation: 2 }) })
    expect(store.getSnapshot().outline).toBeNull()
  })

  it('appends live human rows in seq order and skips duplicates', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1, messages: [], tombstones: [], hasMore: false })
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1')]) })
    store.dispatch(liveRow(1, HUMAN('q2')))
    store.dispatch(liveRow(1, HUMAN('q2'))) // duplicate echo
    store.dispatch(liveRow(0, HUMAN('q1'))) // at/below the watermark
    const outline = store.getSnapshot().outline!
    expect(outline.entries.map((e) => e.preview)).toEqual(['q1', 'q2'])
    expect(outline.asOfSeq).toBe(1)
    expect(outline.ownerSeq).toBe(1)
  })

  it('fills the owner response from a live root assistant row, replacing in place', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1')]) })
    store.dispatch(liveRow(1, ASSISTANT('first draft')))
    store.dispatch(liveRow(2, ASSISTANT('final answer')))
    expect(store.getSnapshot().outline!.entries[0].response).toBe('final answer')
    expect(store.getSnapshot().outline!.entries[0].responseTruncated).toBe(false)
  })

  it('ignores sidechain and tool-only assistant rows', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1')]) })
    store.dispatch(liveRow(1, { type: 'assistant', parent_tool_use_id: 't', message: { content: [{ type: 'text', text: 'child' }] } }))
    store.dispatch(liveRow(2, { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use' }] } }))
    expect(store.getSnapshot().outline!.entries[0].response).toBe('')
  })

  it('buffers rows that arrive while the snapshot is in flight, then applies seq > asOfSeq', async () => {
    const store = new SessionStore('s1')
    store.dispatch(liveRow(5, HUMAN('early q')))
    store.dispatch(liveRow(6, ASSISTANT('early a')))
    expect(store.getSnapshot().outline).toBeNull()
    expect(store.getSnapshot().outlinePending).toHaveLength(2)

    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'server q', 'server a')], { asOfSeq: 4, ownerSeq: 0 }) })
    const outline = store.getSnapshot().outline!
    expect(outline.entries.map((e) => e.preview)).toEqual(['server q', 'early q'])
    expect(outline.entries[1].response).toBe('early a')
    expect(store.getSnapshot().outlinePending).toHaveLength(0)
  })

  it('drops buffered rows at/below the snapshot watermark', () => {
    const store = new SessionStore('s1')
    store.dispatch(liveRow(2, HUMAN('already in snapshot')))
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(2, 'already in snapshot')], { asOfSeq: 3, ownerSeq: 2 }) })
    expect(store.getSnapshot().outline!.entries).toHaveLength(1)
    expect(store.getSnapshot().outline!.ownerSeq).toBe(2)
  })

  it('drops buffered rows from a dead generation', () => {
    const store = new SessionStore('s1')
    store.dispatch(liveRow(1, HUMAN('old universe'), 1))
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([], { generation: 2, asOfSeq: -1 }) })
    expect(store.getSnapshot().outline!.entries).toEqual([])
  })

  it('evicting a human row removes the entry but keeps ownerSeq (no back-fill)', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'visible', 'a0'), entry(2, 'refused')]) })
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [2] })
    const outline = store.getSnapshot().outline!
    expect(outline.entries.map((e) => e.seq)).toEqual([0])
    expect(outline.ownerSeq).toBe(2)
    store.dispatch(liveRow(3, ASSISTANT('text of the evicted span')))
    expect(store.getSnapshot().outline!.entries[0].response).toBe('a0')
  })

  it('a generation bump resets the outline and its pending buffer', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q')]) })
    store.dispatch(liveRow(9, HUMAN('late stale row')))
    store.dispatch({ type: 'WINDOW_BUMP', generation: 1, headSeq: 0 })
    expect(store.getSnapshot().outline).toBeNull()
    expect(store.getSnapshot().outlinePending).toEqual([])
  })

  it('a tombstone that lands before the snapshot filters the snapshot', () => {
    const store = new SessionStore('s1')
    // Withdraw arrives first (no outline yet), then the outline read that was
    // already in flight on the server returns the prompt the user withdrew.
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [2] })
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'kept'), entry(2, 'withdrawn', 'a2')]) })
    const outline = store.getSnapshot().outline!
    expect(outline.entries.map((e) => e.seq)).toEqual([0])
    // ownerSeq still points at the withdrawn row: its answer must not
    // back-fill the kept question.
    expect(outline.ownerSeq).toBe(2)
    store.dispatch(liveRow(3, ASSISTANT('answer to the withdrawn prompt')))
    expect(store.getSnapshot().outline!.entries[0].response).toBe('')
  })

  it('never appends a live row whose tombstone already landed', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1')]) })
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [4] })
    store.dispatch(liveRow(4, HUMAN('withdrawn prompt')))
    expect(store.getSnapshot().outline!.entries.map((e) => e.seq)).toEqual([0])
  })

  it('rejects an older same-generation snapshot so the watermark never rolls back', () => {
    const store = new SessionStore('s1')
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1'), entry(5, 'q2')]) })
    store.dispatch(liveRow(6, HUMAN('live q3')))
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1')], { asOfSeq: 3, ownerSeq: 0 }) })
    const outline = store.getSnapshot().outline!
    expect(outline.asOfSeq).toBe(6)
    expect(outline.entries.map((e) => e.preview)).toEqual(['q1', 'q2', 'live q3'])
  })

  it('an eviction prunes rows buffered before the snapshot landed', () => {
    const store = new SessionStore('s1')
    store.dispatch(liveRow(4, HUMAN('buffered then withdrawn')))
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [4] })
    store.dispatch({ type: 'OUTLINE_SNAPSHOT', snapshot: snapshot([entry(0, 'q1')]) })
    expect(store.getSnapshot().outline!.entries.map((e) => e.seq)).toEqual([0])
  })
})
