import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { SessionManager } from './session-manager.js'
import { transcriptOf } from './__test-utils__/session.js'
import type { TranscriptHolder } from './transcript-sidecar.js'
import { TranscriptStore } from './transcript-store.js'
import { buildSessionRouter } from './routes/sessions.js'
import { HttpError, createErrorHandler } from './errors.js'
import type { SessionOutlineSnapshot } from '../shared/session-outline.js'

const HUMAN = (text: string) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text }] },
})
const ASSISTANT = (text: string) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
})

/** A manager whose transcript holder is injected pre-reconciled: the outline
 *  fold is the unit under test, not the sidecar reconcile. */
function makeManager(store: TranscriptStore, degraded = false) {
  const sm = new SessionManager({})
  const holder = {
    store,
    sidecar: { appendRow: async () => {}, load: async () => [] },
    reconciled: true,
    degraded,
  }
  transcriptOf(sm).transcriptStores.set('s1', holder as unknown as TranscriptHolder)
  return sm
}

function outline(sm: SessionManager): Promise<SessionOutlineSnapshot> {
  return sm.getSessionOutline('s1')
}

function seed(store: TranscriptStore, rows: Array<{ uuid: string; msg: unknown }>) {
  for (const row of rows) store.record(row.uuid, row.msg)
}

describe('SessionManager.getSessionOutline', () => {
  it('empty session → empty snapshot with the store generation', async () => {
    const store = new TranscriptStore('s1')
    const sm = makeManager(store)
    expect(await outline(sm)).toEqual({
      generation: 0,
      asOfSeq: -1,
      ownerSeq: null,
      entries: [],
      totalCount: 0,
      omittedCount: 0,
    })
  })

  it('lists one entry per human row and reports the span response', async () => {
    const store = new TranscriptStore('s1')
    seed(store, [
      { uuid: 'u0', msg: HUMAN('first question') },
      { uuid: 'a1', msg: ASSISTANT('Let me check.') },
      { uuid: 'a2', msg: ASSISTANT('The answer is 42.') },
      { uuid: 'u3', msg: HUMAN('steering question') },
      { uuid: 'a4', msg: ASSISTANT('') },
    ])
    const sm = makeManager(store)
    const snap = await outline(sm)
    expect(snap.asOfSeq).toBe(4)
    expect(snap.entries.map((e) => [e.seq, e.preview, e.response])).toEqual([
      [0, 'first question', 'The answer is 42.'],
      [3, 'steering question', ''],
    ])
    expect(snap.ownerSeq).toBe(3)
  })

  it('never writes an answer across a tombstoned human row', async () => {
    const store = new TranscriptStore('s1')
    seed(store, [
      { uuid: 'u0', msg: HUMAN('visible') },
      { uuid: 'a1', msg: ASSISTANT('answer for visible') },
      { uuid: 'u2', msg: HUMAN('refused') },
    ])
    store.evict(['u2'])
    store.record('a3', ASSISTANT('belongs to refused span'))
    const sm = makeManager(store)
    const snap = await outline(sm)
    expect(snap.entries).toHaveLength(1)
    expect(snap.entries[0].response).toBe('answer for visible')
    expect(snap.ownerSeq).toBe(2)
  })

  it('carries a hydrated tombstone human flag (cold restart path)', async () => {
    const store = new TranscriptStore('s1')
    store.hydrate([
      { seq: 0, uuid: 'u0', msg: HUMAN('old question') },
      { seq: 1, uuid: 'a1', msg: ASSISTANT('old answer') },
      // The refused leg: msg gone, only the persisted flag identifies it.
      { seq: 2, uuid: null, evicted: true, human: true },
    ])
    store.record('a3', ASSISTANT('text of the refused span'))
    const sm = makeManager(store)
    const snap = await outline(sm)
    expect(snap.entries.map((e) => e.seq)).toEqual([0])
    expect(snap.entries[0].response).toBe('old answer')
    expect(snap.ownerSeq).toBe(2)
  })

  it('returns every entry (whole-value, no tail cap)', async () => {
    const store = new TranscriptStore('s1')
    for (let i = 0; i < 1100; i++) store.record(`u${i}`, HUMAN(`question ${i}`))
    const sm = makeManager(store)
    const snap = await outline(sm)
    expect(snap.entries).toHaveLength(1100)
    expect(snap.entries[0].preview).toBe('question 0')
    expect(snap.entries[1099].preview).toBe('question 1099')
    expect(snap.totalCount).toBe(1100)
    // Deprecated field: complete snapshot never omits.
    expect(snap.omittedCount).toBe(0)
  })

  it('re-folds only when generation/headSeq/tombstoneEpoch move', async () => {
    const store = new TranscriptStore('s1')
    seed(store, [{ uuid: 'u0', msg: HUMAN('q') }])
    const sm = makeManager(store)
    const first = await outline(sm)
    const second = await outline(sm)
    expect(second).toBe(first) // memoized snapshot identity
    store.record('u1', HUMAN('another q'))
    const third = await outline(sm)
    expect(third.entries).toHaveLength(2)
    expect(third).not.toBe(first)
    store.evict(['u1'])
    const fourth = await outline(sm)
    expect(fourth.ownerSeq).toBe(1)
  })

  it('degraded holder → empty snapshot (no throw)', async () => {
    const store = new TranscriptStore('s1')
    store.generation = 3
    seed(store, [{ uuid: 'u0', msg: HUMAN('q') }])
    const sm = makeManager(store, true)
    expect(await outline(sm)).toEqual({
      generation: 3,
      asOfSeq: -1,
      ownerSeq: null,
      entries: [],
      totalCount: 0,
      omittedCount: 0,
    })
  })
})

describe('GET /sessions/:id/outline', () => {
  function makeApp(snapshot: SessionOutlineSnapshot) {
    const sm = {
      get: vi.fn((id: string) => {
        if (id !== 's1') throw new HttpError(404, `session ${id} not found`)
        return { id }
      }),
      getSessionOutline: vi.fn(async () => snapshot),
    }
    const app = new Hono()
    app.onError(createErrorHandler('[session-outline-test]'))
    app.route('/', buildSessionRouter(sm as unknown as SessionManager))
    return { app, sm }
  }

  it('returns the snapshot verbatim', async () => {
    const snap: SessionOutlineSnapshot = {
      generation: 2,
      asOfSeq: 9,
      ownerSeq: 8,
      entries: [{ seq: 8, uuid: 'u8', preview: 'q', truncated: false, response: 'a', responseTruncated: false }],
      totalCount: 1,
      omittedCount: 0,
    }
    const { app } = makeApp(snap)
    const res = await app.request('/sessions/s1/outline')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(snap)
  })

  it('404 for an unknown session', async () => {
    const { app } = makeApp({} as SessionOutlineSnapshot)
    expect((await app.request('/sessions/nope/outline')).status).toBe(404)
  })
})
