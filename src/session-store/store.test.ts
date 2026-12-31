// SessionStore tests for the seq-window store (transcript-seq refactor,
// Task 7). The client persistence layers (localStorage transcript cache +
// IndexedDB) are deleted; what remains to test here is the store shell:
// snapshot publication, the WINDOW_* path end-to-end (window + ordered
// log + derived snapshot fields), and the CLEAR_TRANSCRIPT wipe flow.
import { describe, expect, it } from 'vitest'
import { SessionStore } from './store'
import * as selectorsModule from './selectors'
import type { SdkMessage } from '../types'
import { MAIN_LIVE_SCOPE, type SessionSnapshot } from './types'

const liveScope = (snap: SessionSnapshot) => snap.liveScopes.get(MAIN_LIVE_SCOPE)
function userMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] },
  } as unknown as SdkMessage
}

function asstMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } as unknown as SdkMessage
}

const pageMsgs = (seqs: number[], make: (u: string) => SdkMessage) =>
  seqs.map((s) => ({ seq: s, msg: make(`u${s}`) }))

describe('SessionStore construction (no persistence)', () => {
  it('starts synchronously ready with an empty transcript', () => {
    const store = new SessionStore('s-ready')
    const snap = store.getSnapshot()
    expect(snap.replayReady).toBe(false)
    expect(snap.items).toEqual([])
    expect(snap.messages).toEqual([])
    expect(snap.oldestSeq).toBeNull()
    expect(snap.newestSeq).toBeNull()
    expect(snap.hasOlder).toBe(false)
    expect(snap.generation).toBe(-1) // no server generation adopted yet
    expect(snap.hole).toBeNull()
  })

  it('does not project removed readiness/cache/workflow fields', () => {
    // Task 1 cleanup: hydrateReady / idbReady (no persistence layer to wait
    // for), cacheHasDroppedMedia (no persist projection), and the running-only
    // activeWorkflows projection (the full workflowIndex is the single read
    // path) are gone from the snapshot.
    const store = new SessionStore('s-fields')
    const snap = store.getSnapshot() as unknown as Record<string, unknown>
    expect(snap.hydrateReady).toBeUndefined()
    expect(snap.idbReady).toBeUndefined()
    expect(snap.cacheHasDroppedMedia).toBeUndefined()
    expect(snap.activeWorkflows).toBeUndefined()
  })

  it('no longer touches localStorage transcript keys', () => {
    localStorage.setItem('claude-web-session:s-ls', 'stale')
    const store = new SessionStore('s-ls')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1, messages: pageMsgs([0], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    expect(localStorage.getItem('claude-web-session:s-ls')).toBe('stale') // never rewritten
    localStorage.removeItem('claude-web-session:s-ls')
  })
})

describe('SessionStore: WINDOW_PAGE (tail) opens the transcript', () => {
  it('adopts the page generation, applies messages in order, flips replayReady', () => {
    const store = new SessionStore('s-tail')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 5,
      messages: pageMsgs([2, 3, 4], (u) => (u === 'u3' ? asstMsg(u, 'hello') : userMsg(u, 'hi'))),
      hasMore: true,
      tombstones: [],
    })
    const snap = store.getSnapshot()
    expect(snap.replayReady).toBe(true)
    expect(snap.oldestSeq).toBe(2)
    expect(snap.newestSeq).toBe(4)
    expect(snap.generation).toBe(0)
    expect(snap.headSeq).toBe(5)
    expect(snap.hasOlder).toBe(true)
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u2', 'u3', 'u4'])
    expect(snap.items.map((it) => it.id)).toEqual(['u2', 'u3', 'u4'])
  })

  it('ignores a stale-generation page on a non-empty window', () => {
    const store = new SessionStore('s-stale')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1, messages: pageMsgs([0], (u) => userMsg(u, 'a')), hasMore: false, tombstones: [] })
    const before = store.getSnapshot()
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 7, headSeq: 2, messages: pageMsgs([1], (u) => userMsg(u, 'b')), hasMore: false, tombstones: [] })
    expect(store.getSnapshot().messages.length).toBe(before.messages.length)
    expect(store.getSnapshot().generation).toBe(0)
  })
})

describe('SessionStore: WINDOW_LIVE live appends + hole buffer', () => {
  it('appends a contiguous live frame and exposes snapshot boundaries', () => {
    const store = new SessionStore('s-live')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 2, messages: pageMsgs([0, 1], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'WINDOW_LIVE', seq: 2, generation: 0, message: asstMsg('a-live', 'reply') })
    const snap = store.getSnapshot()
    expect(snap.newestSeq).toBe(2)
    expect(snap.messages.at(-1)?.uuid).toBe('a-live')
    expect(snap.hole).toBeNull()
  })

  it('parks a gapped live frame (snapshot hole) and fills it from a page', () => {
    const store = new SessionStore('s-hole')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 3, messages: pageMsgs([0, 1], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'WINDOW_LIVE', seq: 4, generation: 0, message: asstMsg('a-far', 'later') })
    let snap = store.getSnapshot()
    // Parked: not applied to the ordered log, hole exposed for the hook.
    expect(snap.messages.some((m) => m.uuid === 'a-far')).toBe(false)
    expect(snap.hole).toEqual([2, 3])
    expect(snap.hasNewer).toBe(true)
    // The hole-filling page drains the parked frame in seq order.
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 5,
      messages: pageMsgs([2, 3], (u) => userMsg(u, 'fill')),
      hasMore: false,
      tombstones: [],
    })
    snap = store.getSnapshot()
    expect(snap.hole).toBeNull()
    expect(snap.newestSeq).toBe(4)
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u0', 'u1', 'u2', 'u3', 'a-far'])
  })

  it('drains parked frames when live appends fill the gap themselves', () => {
    const store = new SessionStore('s-drain')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1, messages: pageMsgs([0], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'WINDOW_LIVE', seq: 2, generation: 0, message: asstMsg('a2', 'two') })
    store.dispatch({ type: 'WINDOW_LIVE', seq: 1, generation: 0, message: asstMsg('a1', 'one') })
    const snap = store.getSnapshot()
    expect(snap.hole).toBeNull()
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u0', 'a1', 'a2'])
  })

  it('drops an old duplicate live frame idempotently', () => {
    const store = new SessionStore('s-dup')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1, messages: pageMsgs([0], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    const before = store.getSnapshot()
    store.dispatch({ type: 'WINDOW_LIVE', seq: 0, generation: 0, message: userMsg('u0', 'hi') })
    expect(store.getSnapshot()).toBe(before)
  })
})

describe('SessionStore: eviction + generation reset', () => {
  it('WINDOW_EVICT removes the seqs from log and window', () => {
    const store = new SessionStore('s-evict')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 3, messages: pageMsgs([0, 1, 2], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [0, 2] })
    const snap = store.getSnapshot()
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u1'])
    expect(snap.oldestSeq).toBe(1)
    expect(snap.newestSeq).toBe(1)
  })

  it('WINDOW_BUMP resets the transcript with the new generation', () => {
    const store = new SessionStore('s-bump')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 2, messages: pageMsgs([0, 1], (u) => userMsg(u, 'hi')), hasMore: true, tombstones: [] })
    store.dispatch({ type: 'WINDOW_BUMP', generation: 1, headSeq: 0 })
    const snap = store.getSnapshot()
    expect(snap.replayReady).toBe(true)
    expect(snap.messages).toEqual([])
    expect(snap.items).toEqual([])
    expect(snap.oldestSeq).toBeNull()
    expect(snap.generation).toBe(1)
    expect(snap.headSeq).toBe(0)
    expect(snap.hasOlder).toBe(false)
  })

  it('CLEAR_TRANSCRIPT empties the window but preserves the generation cursor', () => {
    const store = new SessionStore('s-clear')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 2, messages: pageMsgs([0, 1], (u) => userMsg(u, 'hi')), hasMore: true, tombstones: [] })
    store.dispatch({ type: 'CLEAR_TRANSCRIPT' })
    const snap = store.getSnapshot()
    expect(snap.replayReady).toBe(true)
    expect(snap.messages).toEqual([])
    expect(snap.oldestSeq).toBeNull()
    expect(snap.generation).toBe(0) // unchanged until WINDOW_BUMP arrives
    expect(snap.headSeq).toBe(2)
    expect(snap.hasOlder).toBe(false)
  })

  it('CLEAR_TRANSCRIPT wipes the in-memory transcript', () => {
    // Replaces the former clearPersisted() test: the /clear wipe is now driven
    // by a direct CLEAR_TRANSCRIPT dispatch (the reducer is the single owner
    // of the wipe semantic).
    const store = new SessionStore('s-purge')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1, messages: pageMsgs([0], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'CLEAR_TRANSCRIPT' })
    const snap = store.getSnapshot()
    expect(snap.messages).toEqual([])
    expect(snap.replayReady).toBe(true)
  })
})

describe('SessionStore: head pages (scroll-up prepend)', () => {
  it('prepends an older page below oldestSeq and updates hasOlder', () => {
    const store = new SessionStore('s-head')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 12, messages: pageMsgs([10, 11], (u) => userMsg(u, 'hi')), hasMore: true, tombstones: [] })
    store.dispatch({ type: 'WINDOW_PAGE', at: 'head', generation: 0, headSeq: 12, messages: pageMsgs([8, 9], (u) => asstMsg(u, 'old')), hasMore: true, tombstones: [] })
    const snap = store.getSnapshot()
    expect(snap.oldestSeq).toBe(8)
    expect(snap.newestSeq).toBe(11)
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u8', 'u9', 'u10', 'u11'])
    expect(snap.items.map((it) => it.id)).toEqual(['u8', 'u9', 'u10', 'u11'])
    expect(snap.hasOlder).toBe(true)
  })
})

describe('SessionStore: tombstone race (interrupt withdrawal vs result frame)', () => {
  // The live bug: interrupt() withdraws the steered message (server
  // tombstones its seq, messages-evicted lands) ~37ms BEFORE the CLI's
  // result frame registers on the next seq. The evict regresses newestSeq,
  // the result parks behind the unfillably-tombstoned hole, liveTurn never
  // nulls, and the WorkingBubble spins forever.
  function resultMsg(uuid: string): SdkMessage {
    return {
      type: 'result',
      subtype: 'error_during_execution',
      uuid,
      is_error: true,
    } as unknown as SdkMessage
  }
  function thinkingEvent(): SdkMessage {
    return {
      type: 'stream_event',
      uuid: 'evt',
      parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
    } as unknown as SdkMessage
  }
  function openSteer(store: SessionStore) {
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 2, messages: pageMsgs([0, 1], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'MESSAGE', message: thinkingEvent() }) // liveTurn.phase = 'thinking'
    store.dispatch({ type: 'WINDOW_LIVE', seq: 2, generation: 0, message: userMsg('steer', 'steer!') })
  }

  it('evict of the applied top seq lets the result frame land and end the turn', () => {
    const store = new SessionStore('s-race')
    openSteer(store)
    expect(store.getSnapshot().newestSeq).toBe(2)
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [2] })
    store.dispatch({ type: 'WINDOW_LIVE', seq: 3, generation: 0, message: resultMsg('res') })
    const snap = store.getSnapshot()
    expect(snap.hole).toBeNull()
    expect(snap.newestSeq).toBe(3)
    expect(snap.messages.at(-1)?.uuid).toBe('res')
    expect(snap.activePhase).toBeNull() // liveTurn cleared — the bubble can stop
  })

  it('reverse order (missed steer): result parks, the late evict drains and applies it', () => {
    const store = new SessionStore('s-race-missed')
    store.dispatch({ type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 2, messages: pageMsgs([0, 1], (u) => userMsg(u, 'hi')), hasMore: false, tombstones: [] })
    store.dispatch({ type: 'MESSAGE', message: thinkingEvent() })
    // The steer frame (seq 2) was never received; the result parks behind it.
    store.dispatch({ type: 'WINDOW_LIVE', seq: 3, generation: 0, message: resultMsg('res') })
    let snap = store.getSnapshot()
    expect(snap.hole).toEqual([2, 2])
    expect(snap.activePhase).toBe('thinking') // parked ≠ applied: the turn looks stuck
    // messages-evicted [2] lands second: tombstone 2, drain, apply the result.
    store.dispatch({ type: 'WINDOW_EVICT', seqs: [2] })
    snap = store.getSnapshot()
    expect(snap.hole).toBeNull()
    expect(snap.newestSeq).toBe(3)
    expect(snap.messages.at(-1)?.uuid).toBe('res')
    expect(snap.activePhase).toBeNull()
  })
})

describe('SessionStore: workflowIndex (running + completed)', () => {
  // Task 1 cleanup: the running-only activeWorkflows projection is gone. The
  // full workflowIndex (running + completed) is the single read path for
  // WorkflowCard + WorkflowOverlay, so a completed Workflow must stay
  // inspectable after its tool_result lands.
  function workflowToolUse(id: string, name: string): SdkMessage {
    return {
      type: 'assistant',
      uuid: `a-${id}`,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id,
            name: 'Workflow',
            input: { script: `export const meta = { name: '${name}' }\n` },
          },
        ],
      },
    } as unknown as SdkMessage
  }
  function workflowResult(id: string): SdkMessage {
    return {
      type: 'user',
      uuid: `u-${id}`,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }],
      },
    } as unknown as SdkMessage
  }

  it('exposes both a running and a completed Workflow through workflowIndex', () => {
    const store = new SessionStore('s-wf-idx')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 3,
      messages: [
        { seq: 0, msg: workflowToolUse('wf-run', 'running') },
        { seq: 1, msg: workflowToolUse('wf-done', 'completed') },
        { seq: 2, msg: workflowResult('wf-done') },
      ],
      hasMore: false,
      tombstones: [],
    })
    const snap = store.getSnapshot()
    // The running-only projection is gone — the snapshot no longer exposes
    // activeWorkflows; workflowIndex is the single read path.
    expect((snap as unknown as Record<string, unknown>).activeWorkflows).toBeUndefined()
    expect(snap.workflowIndex.get('wf-run')?.status).toBe('running')
    expect(snap.workflowIndex.get('wf-done')?.status).toBe('done')
    // The completed record carries its result so WorkflowCard merges it inline.
    expect(snap.workflowIndex.get('wf-done')?.result?.content).toBe('done')
  })
})

describe('SessionStore: removed API surface', () => {
  // Task 1 cleanup: the unused store/selector surface is deleted. These
  // assertions pin the deletion so a future reintroduction is caught.
  it('does not expose dispatchMany / reset / clearPersisted', () => {
    const store = new SessionStore('s-surface')
    const proto = Object.getPrototypeOf(store) as Record<string, unknown>
    expect(proto.dispatchMany).toBeUndefined()
    expect(proto.reset).toBeUndefined()
    expect(proto.clearPersisted).toBeUndefined()
    // The private wipe() helper is gone too.
    expect(proto.wipe).toBeUndefined()
  })

  it('does not export useSessionSnapshot or getSessionState from selectors', () => {
    const mod = selectorsModule as unknown as Record<string, unknown>
    expect(mod.useSessionSnapshot).toBeUndefined()
    expect(mod.getSessionState).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Task 2 behavior controls: trim + replay still work without isDiskStableMsg.
//
// isDiskStableMsg was deleted from normalize.ts; trimFront uses
// isTrimBoundary (the stricter predicate) and the replay path uses
// overlapAnchorUuid — neither path ever called isDiskStableMsg in code, only
// in doc comments. These controls pin the behavior so the helper's removal
// can't silently regress trim or replay.
describe('SessionStore: trim + replay without isDiskStableMsg', () => {
  it('trimFront still lands items[0] on a disk-persisted boundary', () => {
    // Push a single large tail page (1400 assistant frames) through the store.
    // Each applyMessage inside windowPage calls trimFront; once items exceed
    // MEMORY_ITEM_CAP + MEMORY_TRIM_SLACK (1256) the trim fires and snaps
    // items[0] forward to the first isTrimBoundary frame.
    const store = new SessionStore('s-task2-trim')
    const big = Array.from({ length: 1400 }, (_, i) => ({
      seq: i,
      msg: asstMsg(`a${i}`, `turn ${i}`),
    }))
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 1400,
      messages: big,
      hasMore: false,
      tombstones: [],
    })
    const snap = store.getSnapshot()
    // Trim fired: we're back under CAP + SLACK.
    expect(snap.items.length).toBeLessThanOrEqual(1000 + 256)
    // items[0] is an assistant frame — a valid isTrimBoundary.
    expect(snap.items[0].msg.type).toBe('assistant')
  })

  it('replay (tail page + live append) still merges in seq order', () => {
    // The seq-window replay path: a tail page seeds the transcript, then a
    // live frame appends. This is the path that replaced the old
    // REPLAY_REPLACE + isDiskStableMsg anchor logic.
    const store = new SessionStore('s-task2-replay')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 3,
      messages: pageMsgs([0, 1, 2], (u) => userMsg(u, 'first')),
      hasMore: false,
      tombstones: [],
    })
    store.dispatch({ type: 'WINDOW_LIVE', seq: 3, generation: 0, message: asstMsg('a-live', 'reply') })
    const snap = store.getSnapshot()
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u0', 'u1', 'u2', 'a-live'])
    expect(snap.newestSeq).toBe(3)
  })
})

describe('SessionStore: thinking draft snapshot projection', () => {
  function thinkingDelta(uuid: string, thinking: string): SdkMessage {
    return {
      type: 'stream_event',
      uuid,
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } },
    } as unknown as SdkMessage
  }

  it('exposes thinkingDraft and thinkingDraftKey after a flush', () => {
    const store = new SessionStore('s-think-snap')
    store.dispatch({ type: 'MESSAGE', message: thinkingDelta('se-1', 'a') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    const snap = store.getSnapshot()
    expect(liveScope(snap)?.thinkingDraft).toEqual({ key: 'thinking:1', text: 'a', done: false })
    expect(liveScope(snap)?.thinkingDraftKey ?? null).toBe('thinking:1')
    // Streaming thoughts belong to the Working status line; the timeline row
    // only appears once the block finishes.
    expect(liveScope(snap)?.thinkingDraftSettledKey ?? null).toBeNull()
  })

  it('exposes thinkingDraftSettledKey once the thinking block stops', () => {
    const store = new SessionStore('s-think-settled')
    store.dispatch({ type: 'MESSAGE', message: {
      type: 'stream_event', uuid: 'se-start', parent_tool_use_id: null,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
    } as unknown as SdkMessage })
    store.dispatch({ type: 'MESSAGE', message: thinkingDelta('se-1', 'a') })
    store.dispatch({ type: 'MESSAGE', message: {
      type: 'stream_event', uuid: 'se-stop', parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 0 },
    } as unknown as SdkMessage })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    const snap = store.getSnapshot()
    expect(liveScope(snap)?.thinkingDraft?.done).toBe(true)
    expect(liveScope(snap)?.thinkingDraftSettledKey).toBe('thinking:1')
  })

  it('thinkingDraftKey stays reference-stable across follow-up flushes', () => {
    const store = new SessionStore('s-think-key')
    store.dispatch({ type: 'MESSAGE', message: thinkingDelta('se-1', 'a') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    const key1 = (liveScope(store.getSnapshot())?.thinkingDraftKey ?? null)
    store.dispatch({ type: 'MESSAGE', message: thinkingDelta('se-2', 'b') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    expect((liveScope(store.getSnapshot())?.thinkingDraftKey ?? null)).toBe(key1)
    expect(liveScope(store.getSnapshot())?.thinkingDraft?.text).toBe('ab')
  })

  it('CLEAR_TRANSCRIPT resets thinkingDraft/thinkingDraftKey', () => {
    const store = new SessionStore('s-think-clear')
    store.dispatch({ type: 'MESSAGE', message: thinkingDelta('se-1', 'a') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    store.dispatch({ type: 'CLEAR_TRANSCRIPT' })
    expect(liveScope(store.getSnapshot())?.thinkingDraft ?? null).toBeNull()
    expect((liveScope(store.getSnapshot())?.thinkingDraftKey ?? null)).toBeNull()
  })
})

describe('SessionStore: queued placeholder chronological placement', () => {
  const timedAsst = (uuid: string, receivedAt: number): SdkMessage =>
    ({ ...asstMsg(uuid, uuid), receivedAt }) as SdkMessage
  const textDelta = (uuid: string, text: string): SdkMessage => ({
    type: 'stream_event',
    uuid,
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  } as unknown as SdkMessage)
  const seed = (store: SessionStore) => {
    store.dispatch({
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1,
      messages: [
        { seq: 1, msg: timedAsst('u1', 100) },
        { seq: 2, msg: timedAsst('u2', 300) },
        { seq: 3, msg: timedAsst('u3', 400) },
      ],
      hasMore: false, tombstones: [],
    })
  }
  const queue = (store: SessionStore, receivedAt: number) =>
    store.dispatch({ type: 'MESSAGE_QUEUED', uuid: 'q', message: { ...userMsg('q', 'queued'), receivedAt } as SdkMessage })

  it('queued placeholder is excluded from the render merge but kept in queuedItems/fullMessages', () => {
    const store = new SessionStore('s-place-pos')
    seed(store)
    queue(store, 200) // mid-turn: between u1(100) and u2(300)
    const snap = store.getSnapshot()
    // Render pair: the queued prompt lives above the composer, not in the list.
    expect(snap.items.map((i) => i.id)).toEqual(['u1', 'u2', 'u3'])
    expect(snap.messages.map((m) => m.uuid)).toEqual(['u1', 'u2', 'u3'])
    expect(snap.queuedItems.map((i) => i.id)).toEqual(['q'])
    // Full merge keeps the chronological send-time position for export/count.
    expect(snap.fullMessages.map((m) => m.uuid)).toEqual(['u1', 'q', 'u2', 'u3'])
  })

  it('pre-ack sending placeholder stays in the render merge', () => {
    const store = new SessionStore('s-place-sending')
    seed(store)
    store.dispatch({ type: 'OPTIMISTIC_USER_MESSAGE', message: userMsg('opt', 'sending') })
    const snap = store.getSnapshot()
    expect(snap.items.map((i) => i.id)).toEqual(['u1', 'u2', 'u3', 'opt'])
    expect(snap.queuedItems).toEqual([])
  })

  it('mid-turn sending placeholder docks; idle sending placeholder stays in the render merge', () => {
    // A send made while a turn runs will not be consumed synchronously — its
    // optimistic bubble must wait above the composer, not flash in the list
    // for the POST round-trip. An idle send keeps the instant bubble.
    const mid = new SessionStore('s-place-midturn-sending')
    seed(mid)
    mid.dispatch({ type: 'OPTIMISTIC_USER_MESSAGE', message: userMsg('opt-mid', 'hi'), midTurn: true })
    const midSnap = mid.getSnapshot()
    expect(midSnap.queuedItems.map((i) => i.id)).toEqual(['opt-mid'])
    expect(midSnap.items.some((i) => i.id === 'opt-mid')).toBe(false)
    const idle = new SessionStore('s-place-idle-sending')
    seed(idle)
    idle.dispatch({ type: 'OPTIMISTIC_USER_MESSAGE', message: userMsg('opt-idle', 'hi') })
    const idleSnap = idle.getSnapshot()
    expect(idleSnap.items.some((i) => i.id === 'opt-idle')).toBe(true)
    expect(idleSnap.queuedItems).toEqual([])
  })

  it('mid-turn ack preserves the dock stamp (no fall-back into the list)', () => {
    const store = new SessionStore('s-place-midturn-ack')
    seed(store)
    store.dispatch({ type: 'OPTIMISTIC_USER_MESSAGE', message: userMsg('opt-mid', 'hi'), midTurn: true })
    store.dispatch({ type: 'ACK_USER_MESSAGE', pendingId: 'opt-mid', serverUuid: 'srv-mid', receivedAt: 123 })
    const snap = store.getSnapshot()
    expect(snap.queuedItems.map((i) => i.id)).toEqual(['srv-mid'])
    expect(snap.items.some((i) => i.id === 'srv-mid')).toBe(false)
  })

  it('idle send acked before the echo stays in the render pair (no dock jump)', () => {
    const store = new SessionStore('s-place-idle-ack')
    seed(store)
    store.dispatch({ type: 'OPTIMISTIC_USER_MESSAGE', message: userMsg('opt-idle', 'hi') })
    store.dispatch({ type: 'ACK_USER_MESSAGE', pendingId: 'opt-idle', serverUuid: 'srv-idle', receivedAt: 123 })
    const snap = store.getSnapshot()
    expect(snap.items.some((i) => i.id === 'srv-idle')).toBe(true)
    expect(snap.queuedItems).toEqual([])
  })

  it('result sweep keeps a docked pre-ack mid-turn placeholder', () => {
    const store = new SessionStore('s-sweep-midturn')
    seed(store)
    store.dispatch({ type: 'OPTIMISTIC_USER_MESSAGE', message: userMsg('opt-mid', 'hi'), midTurn: true })
    store.dispatch({ type: 'MESSAGE', message: { type: 'result', subtype: 'success', uuid: 'r1', parent_tool_use_id: null } as unknown as SdkMessage })
    expect(store.getSnapshot().queuedItems.map((i) => i.id)).toEqual(['opt-mid'])
  })

  it('consumed placeholder (echo pending) stays in the render merge', () => {
    const store = new SessionStore('s-place-consumed')
    seed(store)
    queue(store, 200)
    store.dispatch({ type: 'MESSAGE_CONSUMED', uuid: 'q', consumedAt: 250 })
    const snap = store.getSnapshot()
    expect(snap.items.map((i) => i.id)).toEqual(['u1', 'q', 'u2', 'u3'])
    expect(snap.queuedItems).toEqual([])
  })

  it('requeued steered mirror item stays in the render merge and in fullMessages', () => {
    const store = new SessionStore('s-place-requeued')
    const requeued = { ...userMsg('rq', 'steered'), receivedAt: 150, steeredAt: 150, requeuedAt: 180 } as SdkMessage
    store.dispatch({
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1,
      messages: [{ seq: 1, msg: requeued }], hasMore: false, tombstones: [],
    })
    const snap = store.getSnapshot()
    // A mirror member deriving 'queued' is published history — it stays put.
    expect(snap.items.map((i) => i.id)).toEqual(['rq'])
    expect(snap.items[0]!.deliveryStatus).toBe('queued')
    expect(snap.fullMessages.map((m) => m.uuid)).toEqual(['rq'])
    expect(snap.queuedItems).toEqual([])
  })

  it('EVICT_MESSAGES clears the dock card', () => {
    const store = new SessionStore('s-place-evict')
    seed(store)
    queue(store, 200)
    store.dispatch({ type: 'EVICT_MESSAGES', uuids: ['q'] })
    expect(store.getSnapshot().queuedItems).toEqual([])
  })

  it('SESSION_TERMINATED clears the dock card', () => {
    const store = new SessionStore('s-place-terminated')
    seed(store)
    queue(store, 200)
    store.dispatch({ type: 'SESSION_TERMINATED' })
    expect(store.getSnapshot().queuedItems).toEqual([])
  })

  it('snapshot.items identity is stable across LIVE_TURN_FLUSH (memoized merge)', () => {
    const store = new SessionStore('s-place-flush')
    seed(store)
    queue(store, 200)
    store.dispatch({ type: 'MESSAGE', message: textDelta('se-1', 'a') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    const items1 = store.getSnapshot().items
    store.dispatch({ type: 'MESSAGE', message: textDelta('se-2', 'b') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    // Flush changes only liveTurn — the merged items array is reused by reference.
    expect(store.getSnapshot().items).toBe(items1)
  })

  it('materialization consumes the placeholder; the real item lands at the seq tail', () => {
    const store = new SessionStore('s-place-mat')
    seed(store)
    queue(store, 200)
    expect(store.getSnapshot().queuedItems.map((i) => i.id)).toEqual(['q'])
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['u1', 'u2', 'u3'])
    store.dispatch({ type: 'WINDOW_LIVE', seq: 4, generation: 0, message: { ...userMsg('q', 'queued'), receivedAt: 200 } as SdkMessage })
    expect(store.getState().intent.pendingPlaceholders.size).toBe(0)
    expect(store.getSnapshot().queuedItems).toEqual([])
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['u1', 'u2', 'u3', 'q'])
  })

  it('queuedItems/fullMessages identity is stable across LIVE_TURN_FLUSH', () => {
    const store = new SessionStore('s-place-flush-fields')
    seed(store)
    queue(store, 200)
    store.dispatch({ type: 'MESSAGE', message: textDelta('se-1', 'a') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    const queued1 = store.getSnapshot().queuedItems
    const full1 = store.getSnapshot().fullMessages
    store.dispatch({ type: 'MESSAGE', message: textDelta('se-2', 'b') })
    store.dispatch({ type: 'LIVE_TURN_FLUSH' })
    expect(store.getSnapshot().queuedItems).toBe(queued1)
    expect(store.getSnapshot().fullMessages).toBe(full1)
  })

  it('no placeholders: queuedItems is a stable empty array and fullMessages === messages', () => {
    const a = new SessionStore('s-place-empty-a')
    const b = new SessionStore('s-place-empty-b')
    seed(a)
    seed(b)
    expect(a.getSnapshot().queuedItems).toBe(b.getSnapshot().queuedItems)
    expect(a.getSnapshot().queuedItems).toEqual([])
    expect(a.getSnapshot().fullMessages).toBe(a.getSnapshot().messages)
  })
})

describe('SessionStore.seqForUuid', () => {
  it('maps a window message uuid to its seq, and only for the current window', () => {
    const store = new SessionStore('s-seq-uuid')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 5,
      messages: pageMsgs([2, 3, 4], (u) => userMsg(u, 'hi')),
      hasMore: true,
      tombstones: [],
    })
    expect(store.seqForUuid('u2')).toBe(2)
    expect(store.seqForUuid('u4')).toBe(4)
    expect(store.seqForUuid('u9')).toBeNull()
  })

  it('drops entries the window no longer holds (a new version invalidates the index)', () => {
    const store = new SessionStore('s-seq-evict')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 3,
      messages: pageMsgs([1, 2], (u) => userMsg(u, 'hi')),
      hasMore: false,
      tombstones: [],
    })
    expect(store.seqForUuid('u2')).toBe(2)
    // A generation bump installs a NEW window object; the cached index must
    // not answer for a message from the dead universe.
    store.dispatch({ type: 'WINDOW_BUMP', generation: 1, headSeq: 0 })
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 1,
      headSeq: 9,
      messages: pageMsgs([7, 8], (u) => userMsg(u, 'hi')),
      hasMore: false,
      tombstones: [],
    })
    expect(store.seqForUuid('u2')).toBeNull()
    expect(store.seqForUuid('u7')).toBe(7)
  })

  it('returns null for a parked (pending) frame that has not reached the log', () => {
    const store = new SessionStore('s-seq-pending')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 2,
      messages: pageMsgs([1], (u) => userMsg(u, 'hi')),
      hasMore: false,
      tombstones: [],
    })
    // seq 3 arrives ahead of its predecessor 2 → parked in `pending`.
    store.dispatch({ type: 'WINDOW_LIVE', generation: 0, seq: 3, message: userMsg('u3', 'later') })
    expect(store.seqForUuid('u3')).toBeNull()
    expect(store.seqForUuid('u1')).toBe(1)
  })
})
