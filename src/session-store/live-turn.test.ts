import { describe, it, expect } from 'vitest'
import {
  finishMainTurnForResult,
  flushLiveTurn,
  pruneFinalizedLiveTurnText,
  settleLiveScope,
  reconcileLiveScopes,
  reopenLiveScopes,
  rescuedLiveOwnerIds,
  supersedeFinalizedDrafts,
  updateLiveTurnMirror,
  createLiveScopeState,
} from './live-turn'
import { createInitialServerMirror, MAIN_LIVE_SCOPE, agentLiveScope, type ActiveSubagent, type ServerMirror } from './types'
import type { SdkMessage } from '../types'

// ── Message builders (mirror the shapes reducer.test.ts uses) ────────────────
function streamEventMsg(uuid: string, text = 'delta'): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  } as unknown as SdkMessage
}

function sidechainStreamEventMsg(uuid: string, text = 'delta'): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    parent_tool_use_id: 'toolu_sub_1',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  } as unknown as SdkMessage
}

function blockStartMsg(
  uuid: string,
  blockType: 'text' | 'thinking' | 'redacted_thinking' | 'tool_use',
  opts: { name?: string; sidechain?: boolean } = {},
): SdkMessage {
  const block =
    blockType === 'tool_use'
      ? { type: 'tool_use', name: opts.name ?? 'tool' }
      : blockType === 'redacted_thinking'
        ? { type: 'redacted_thinking', data: '' }
        : { type: blockType }
  return {
    type: 'stream_event',
    uuid,
    ...(opts.sidechain ? { parent_tool_use_id: 'toolu_sub_1' } : {}),
    event: { type: 'content_block_start', content_block: block },
  } as unknown as SdkMessage
}

function messageDeltaMsg(uuid: string, outputTokens: number): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    event: { type: 'message_delta', usage: { output_tokens: outputTokens } },
  } as unknown as SdkMessage
}

function messageStopMsg(uuid: string): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    event: { type: 'message_stop' },
  } as unknown as SdkMessage
}

function messageStartMsg(uuid: string): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    event: { type: 'message_start', message: { id: uuid, usage: {} } },
  } as unknown as SdkMessage
}

function asstMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SdkMessage
}

function sidechainAsstMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: 'toolu_sub_1',
  } as unknown as SdkMessage
}

function nonStreamMsg(): SdkMessage {
  return { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } } as unknown as SdkMessage
}

const fresh = (): ServerMirror => createInitialServerMirror()
const main = (m: ServerMirror) => m.liveScopes.get(MAIN_LIVE_SCOPE) ?? createLiveScopeState()
const sub = (m: ServerMirror) => m.liveScopes.get(agentLiveScope('toolu_sub_1')) ?? createLiveScopeState()

describe('updateLiveTurnMirror: identity-stable no-op', () => {
  it('returns the SAME mirror reference for a non-stream_event message', () => {
    const m = fresh()
    const out = updateLiveTurnMirror(m, nonStreamMsg())
    expect(out).toBe(m)
  })

  it('returns the SAME mirror reference for a stream_event with no recognized event type WHEN liveTurn already exists', () => {
    // Seed a liveTurn first (any recognized event), then send an unrecognized one.
    const seeded = updateLiveTurnMirror(fresh(), blockStartMsg('se-0', 'text'))
    expect(main(seeded).liveTurn).not.toBeNull()
    const msg = {
      type: 'stream_event',
      uuid: 'se-1',
      event: { type: 'something_unrecognized' },
    } as unknown as SdkMessage
    // No branch matches → liveTurn reference unchanged → mirror returned verbatim.
    expect(updateLiveTurnMirror(seeded, msg)).toBe(seeded)
  })

  it('seeds a fresh liveTurn for an unrecognized event type when none exists (the if(!liveTurn) branch runs before event-type dispatch)', () => {
    const m = fresh()
    expect(main(m).liveTurn).toBeNull()
    const msg = {
      type: 'stream_event',
      uuid: 'se-1',
      event: { type: 'something_unrecognized' },
    } as unknown as SdkMessage
    const out = updateLiveTurnMirror(m, msg)
    // The unrecognized event doesn't populate any fields, but the liveTurn
    // shell is created (turnId derived from the message uuid).
    expect(main(out).liveTurn).not.toBeNull()
    expect(main(out).liveTurn?.turnId).toBe('se-1')
    expect(main(out).liveTurn?.phase).toBeNull()
    expect(main(out).liveTurn?.textChunks).toEqual([])
  })

  it('returns the SAME mirror reference for a stream_event with no event.type string', () => {
    const m = fresh()
    const msg = { type: 'stream_event', uuid: 'se-1', event: {} } as unknown as SdkMessage
    expect(updateLiveTurnMirror(m, msg)).toBe(m)
  })

  it('returns the SAME mirror reference when a thinking→thinking start does not change phase', () => {
    const m = fresh()
    const after = updateLiveTurnMirror(m, blockStartMsg('se-0', 'thinking'))
    expect(after).not.toBe(m) // first delta seeds liveTurn
    // A second thinking start with phase already 'thinking' must short-circuit.
    const again = updateLiveTurnMirror(after, blockStartMsg('se-1', 'thinking'))
    expect(again).toBe(after)
  })
})

describe('updateLiveTurnMirror: phase transitions', () => {
  it('seeds a liveTurn on the first stream_event', () => {
    const m = fresh()
    const out = updateLiveTurnMirror(m, streamEventMsg('se-1', 'hi'))
    expect(main(out).liveTurn).not.toBeNull()
    expect(main(out).liveTurn?.turnId).toBe('se-1')
    expect(main(out).liveTurn?.textChunks).toEqual([{ text: 'hi' }])
    expect(main(out).liveTurn?.dirty).toBe(true)
  })

  it('classifies a thinking content_block_start as the thinking phase', () => {
    const out = updateLiveTurnMirror(fresh(), blockStartMsg('se-t', 'thinking'))
    expect(main(out).liveTurn?.phase).toBe('thinking')
  })

  it('classifies a redacted_thinking block start as the thinking phase', () => {
    const out = updateLiveTurnMirror(fresh(), blockStartMsg('se-r', 'redacted_thinking'))
    expect(main(out).liveTurn?.phase).toBe('thinking')
  })

  it('classifies a text content_block_start as the writing phase', () => {
    const out = updateLiveTurnMirror(fresh(), blockStartMsg('se-w', 'text'))
    expect(main(out).liveTurn?.phase).toBe('writing')
  })

  it('classifies a tool_use content_block_start as a tool_use phase carrying the tool name', () => {
    const out = updateLiveTurnMirror(fresh(), blockStartMsg('se-tu', 'tool_use', { name: 'Bash' }))
    expect(main(out).liveTurn?.phase).toEqual({ type: 'tool_use', name: 'Bash' })
  })
})

describe('updateLiveTurnMirror: parent-vs-sidechain isolation', () => {
  it('does NOT flip the top-level phase on a sidechain content_block_start (thinking)', () => {
    // Seed a top-level writing phase first.
    const seeded = updateLiveTurnMirror(fresh(), blockStartMsg('se-w', 'text'))
    expect(main(seeded).liveTurn?.phase).toBe('writing')
    // A sidechain thinking start must not clobber the parent's writing phase.
    const out = updateLiveTurnMirror(
      seeded,
      blockStartMsg('se-sub-t', 'thinking', { sidechain: true }),
    )
    expect(main(out).liveTurn?.phase).toBe('writing')
    expect(sub(out).liveTurn?.phase).toBe('thinking')
  })

  it('keeps the parent phase on a sidechain text start', () => {
    const seeded = updateLiveTurnMirror(fresh(), blockStartMsg('se-t', 'thinking'))
    expect(main(seeded).liveTurn?.phase).toBe('thinking')
    const out = updateLiveTurnMirror(seeded, blockStartMsg('se-sub-w', 'text', { sidechain: true }))
    expect(main(out).liveTurn?.phase).toBe('thinking')
    expect(sub(out).liveTurn?.phase).toBe('writing')
  })

  it('sidechain text deltas land in the agent scope and do not flip the main phase', () => {
    const seeded = updateLiveTurnMirror(fresh(), blockStartMsg('se-w', 'text'))
    const out = updateLiveTurnMirror(seeded, sidechainStreamEventMsg('se-sub-d', 'child '))
    expect(main(out).liveTurn?.phase).toBe('writing')
    expect(main(out).liveTurn?.textChunks).toEqual([])
    expect(sub(out).liveTurn?.textChunks).toEqual([{ text: 'child ' }])
    expect(sub(out).liveTurn?.dirty).toBe(true)
    expect(sub(out).liveTurn?.phase).toBeNull()
  })

  it('main-thread text deltas carry only their text', () => {
    const out = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'main '))
    expect(main(out).liveTurn?.textChunks).toEqual([{ text: 'main ' }])
  })
})

describe('updateLiveTurnMirror: message_stop', () => {
  it('clears outputTokens on message_stop', () => {
    let m = updateLiveTurnMirror(fresh(), blockStartMsg('se-w', 'text'))
    m = updateLiveTurnMirror(m, messageDeltaMsg('se-md', 10))
    expect(main(m).liveTurn?.outputTokens).toBe(10)
    m = updateLiveTurnMirror(m, messageStopMsg('se-stop'))
    expect(main(m).liveTurn?.outputTokens).toBeUndefined()
  })
})

describe('pruneFinalizedLiveTurnText', () => {
  /** main 'hello ' → side 'child ' → main 'world', one flush lands in flushedText.
   *  Accepts an optional starting mirror so a caller can pre-seed a phase
   *  (e.g. via a content_block_start) before the deltas flow. */
  function streamMixedThenFlush(start?: ServerMirror): ServerMirror {
    let m = start ?? fresh()
    m = updateLiveTurnMirror(m, streamEventMsg('se-1', 'hello '))
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-2', 'child '))
    m = updateLiveTurnMirror(m, streamEventMsg('se-3', 'world'))
    return flushLiveTurn(m)
  }

  it('returns the SAME mirror reference for a non-assistant message', () => {
    const m = streamMixedThenFlush()
    expect(pruneFinalizedLiveTurnText(m, nonStreamMsg())).toBe(m)
  })

  it('a sidechain assistant prunes that agent\'s scope, never the main scope', () => {
    const m = streamMixedThenFlush()
    const out = pruneFinalizedLiveTurnText(m, sidechainAsstMsg('a-side', 'sub'))
    expect(main(out).liveTurn?.flushedText).toEqual([{ text: 'hello world' }])
    expect(sub(out).liveTurn?.flushedText).toEqual([])
  })

  it('returns the SAME mirror reference when liveTurn is null', () => {
    const m = fresh()
    expect(main(m).liveTurn).toBeNull()
    expect(pruneFinalizedLiveTurnText(m, asstMsg('a1', 'hi'))).toBe(m)
  })

  it('a main assistant is a no-op when only a sidechain scope has live text', () => {
    let m = fresh()
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-1', 'only child '))
    m = flushLiveTurn(m)
    expect(sub(m).liveTurn?.flushedText).toEqual([{ text: 'only child ' }])
    expect(pruneFinalizedLiveTurnText(m, asstMsg('a1', 'main'))).toBe(m)
  })

  it('drops finalized main segments (flushed AND unflushed) but keeps the sidechain scope', () => {
    let m = streamMixedThenFlush()
    // Add an unflushed main-thread tail (within the 80ms flush window).
    m = updateLiveTurnMirror(m, streamEventMsg('se-4', ' tail'))
    const out = pruneFinalizedLiveTurnText(m, asstMsg('a1', 'hello world tail'))
    expect(main(out).liveTurn?.flushedText).toEqual([])
    expect(main(out).liveTurn?.textChunks).toEqual([])
    expect(sub(out).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })

  it('keeps liveTurn itself alive (phase source) — only text segments are pruned', () => {
    // Pre-seed the writing phase via a content_block_start, then stream mixed.
    const seeded = updateLiveTurnMirror(fresh(), blockStartMsg('se-w', 'text'))
    const m = streamMixedThenFlush(seeded)
    const out = pruneFinalizedLiveTurnText(m, asstMsg('a1', 'hello world'))
    expect(main(out).liveTurn).not.toBeNull()
    expect(main(out).liveTurn?.phase).toBe('writing')
    expect(main(out).liveTurn?.flushedText).toEqual([])
    expect(sub(out).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })
})

describe('flushLiveTurn: identity-stable and coalescing', () => {
  it('returns the SAME mirror reference when liveTurn is null', () => {
    const m = fresh()
    expect(flushLiveTurn(m)).toBe(m)
  })

  it('returns the SAME mirror reference when liveTurn is not dirty', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'hi'))
    m = flushLiveTurn(m) // dirty → false after flush
    expect(main(m).liveTurn?.dirty).toBe(false)
    expect(flushLiveTurn(m)).toBe(m)
  })

  it('clears the dirty flag without rebuilding flushed when textChunks is empty (prune emptied the tail)', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'hi'))
    m = flushLiveTurn(m)
    // Simulate prune: drop all main-thread chunks but leave dirty=true via a
    // follow-up — easiest path is to set textChunks to [] directly on the
    // liveTurn object (mirrors what pruneFinalizedLiveTurnText does).
    if (!main(m).liveTurn) throw new Error('liveTurn missing')
    const scopeState = main(m)
    const pruned: ServerMirror = {
      ...m,
      liveScopes: new Map(m.liveScopes).set(MAIN_LIVE_SCOPE, {
        ...scopeState,
        liveTurn: { ...scopeState.liveTurn!, textChunks: [], dirty: true },
      }),
    }
    const out = flushLiveTurn(pruned)
    expect(main(out).liveTurn?.dirty).toBe(false)
    expect(main(out).liveTurn?.flushedText).toEqual(main(m).liveTurn?.flushedText)
  })

  it('coalesces adjacent chunks per scope without mixing scopes', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'hello '))
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-2', 'child '))
    m = updateLiveTurnMirror(m, streamEventMsg('se-3', 'world'))
    const out = flushLiveTurn(m)
    expect(main(out).liveTurn?.flushedText).toEqual([{ text: 'hello world' }])
    expect(sub(out).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
    expect(main(out).liveTurn?.textChunks).toEqual([])
    expect(main(out).liveTurn?.dirty).toBe(false)
    expect(sub(out).liveTurn?.dirty).toBe(false)
  })

  it('coalesces a follow-up chunk into the existing tail on the next flush', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'hello '))
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-2', 'child '))
    m = updateLiveTurnMirror(m, streamEventMsg('se-3', 'world'))
    m = flushLiveTurn(m)
    m = updateLiveTurnMirror(m, streamEventMsg('se-4', ' more'))
    m = flushLiveTurn(m)
    expect(main(m).liveTurn?.flushedText).toEqual([{ text: 'hello world more' }])
    expect(sub(m).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })

  it('folds flushed main-thread text into the in-place draft', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'main '))
    m = flushLiveTurn(m)
    expect(main(m).draft).not.toBeNull()
    expect(main(m).draft?.text).toBe('main ')
    expect(main(m).draft?.key).toBe('draft:1')
  })

  it('starts a fresh draft at draftSeq+1 when none is live, and increments draftSeq', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'main '))
    const beforeSeq = main(m).draftSeq
    m = flushLiveTurn(m)
    expect(main(m).draft).not.toBeNull()
    expect(main(m).draftSeq).toBe(beforeSeq + 1)
  })

  it('extends the existing draft in place (same key, no draftSeq bump) on a follow-up flush', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'main '))
    m = flushLiveTurn(m)
    const keyAfterFirst = main(m).draft?.key
    const seqAfterFirst = main(m).draftSeq
    m = updateLiveTurnMirror(m, streamEventMsg('se-2', ' more'))
    m = flushLiveTurn(m)
    expect(main(m).draft?.key).toBe(keyAfterFirst)
    expect(main(m).draft?.text).toBe('main  more')
    expect(main(m).draftSeq).toBe(seqAfterFirst)
  })

  it('keeps sidechain text out of the main draft (its own scoped draft)', () => {
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-1', 'child '))
    m = updateLiveTurnMirror(m, streamEventMsg('se-2', 'main '))
    m = flushLiveTurn(m)
    expect(main(m).draft?.text).toBe('main ')
    expect(sub(m).draft).toEqual({ key: 'agent:toolu_sub_1:draft:1', text: 'child ' })
  })
})

// ── Streaming thinking (2026-11-23 spec §5.3) ────────────────────────────────
function thinkingDeltaMsg(uuid: string, thinking: string, opts: { sidechain?: boolean; index?: number } = {}): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    ...(opts.sidechain ? { parent_tool_use_id: 'toolu_sub_1' } : {}),
    event: { type: 'content_block_delta', index: opts.index ?? 0, delta: { type: 'thinking_delta', thinking } },
  } as unknown as SdkMessage
}

function thinkingStartMsg(uuid: string, index: number, kind: 'thinking' | 'redacted_thinking' = 'thinking'): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    event: { type: 'content_block_start', index, content_block: { type: kind } },
  } as unknown as SdkMessage
}

function blockStopMsg(uuid: string, index: number): SdkMessage {
  return {
    type: 'stream_event',
    uuid,
    event: { type: 'content_block_stop', index },
  } as unknown as SdkMessage
}

describe('updateLiveTurnMirror: thinking accumulation', () => {
  it('main-thread thinking_delta pushes thinkingChunks and sets dirty', () => {
    const m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'a'))
    expect(main(m).liveTurn?.thinkingChunks).toEqual([{ text: 'a' }])
    expect(main(m).liveTurn?.dirty).toBe(true)
  })

  it('sidechain thinking_delta lands in its own scope, never the main scope', () => {
    const m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'a', { sidechain: true }))
    expect(main(m).liveTurn).toBeNull()
    expect(sub(m).liveTurn?.thinkingChunks).toEqual([{ text: 'a' }])
  })

  it('thinking content_block_start records thinkingBlockIndex; matching stop clears it and marks thinkingDraft done', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingStartMsg('se-0', 0))
    expect(main(m).liveTurn?.thinkingBlockIndex).toBe(0)
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-1', 'x'))
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft).toEqual({ key: 'thinking:1', text: 'x', done: false })
    m = updateLiveTurnMirror(m, blockStopMsg('se-2', 0))
    expect(main(m).liveTurn?.thinkingBlockIndex).toBeNull()
    expect(main(m).thinkingDraft?.done).toBe(true)
  })

  it('non-matching block stop does not flip done or clear the index', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingStartMsg('se-0', 0))
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-1', 'x'))
    m = flushLiveTurn(m)
    m = updateLiveTurnMirror(m, blockStopMsg('se-2', 1))
    expect(main(m).liveTurn?.thinkingBlockIndex).toBe(0)
    expect(main(m).thinkingDraft?.done).toBe(false)
  })

  it('sidechain block stop at the SAME index does NOT fold the main-thread thinking row', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingStartMsg('se-0', 0))
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-1', 'x'))
    m = flushLiveTurn(m)
    // A sidechain block stop lives in its own scope and cannot close the
    // main scope's thinking row even at the same block index.
    m = updateLiveTurnMirror(m, {
      type: 'stream_event',
      uuid: 'se-sub-stop',
      parent_tool_use_id: 'toolu_sub_1',
      event: { type: 'content_block_stop', index: 0 },
    } as unknown as SdkMessage)
    expect(main(m).liveTurn?.thinkingBlockIndex).toBe(0)
    expect(main(m).thinkingDraft?.done).toBe(false)
    // The parent's own stop still folds it.
    m = updateLiveTurnMirror(m, blockStopMsg('se-2', 0))
    expect(main(m).liveTurn?.thinkingBlockIndex).toBeNull()
    expect(main(m).thinkingDraft?.done).toBe(true)
  })

  it('stop BEFORE first flush carries done through the flush (whole block inside the 80ms window)', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingStartMsg('se-0', 0))
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-1', 'fast'))
    m = updateLiveTurnMirror(m, blockStopMsg('se-2', 0))
    expect(main(m).thinkingDraft).toBeNull()
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft).toEqual({ key: 'thinking:1', text: 'fast', done: true })
  })

  it('redacted_thinking start records index; stop with null thinkingDraft clears index, draft stays null', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingStartMsg('se-0', 0, 'redacted_thinking'))
    expect(main(m).liveTurn?.thinkingBlockIndex).toBe(0)
    expect(main(m).liveTurn?.phase).toBe('thinking')
    m = updateLiveTurnMirror(m, blockStopMsg('se-1', 0))
    expect(main(m).liveTurn?.thinkingBlockIndex).toBeNull()
    expect(main(m).thinkingDraft).toBeNull()
  })

  it('thinking deltas do NOT touch textChunks / flushedText', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'abcd'))
    m = flushLiveTurn(m)
    expect(main(m).liveTurn?.textChunks).toEqual([])
    expect(main(m).liveTurn?.flushedText).toEqual([])
  })
})

describe('flushLiveTurn: thinking fold', () => {
  it('folds main-thread thinkingChunks into thinkingDraft, creating thinking:<seq+1> on first fold', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'a'))
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-2', 'b'))
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft).toEqual({ key: 'thinking:1', text: 'ab', done: false })
    expect(main(m).thinkingSeq).toBe(1)
    expect(main(m).liveTurn?.thinkingChunks).toEqual([])
    expect(main(m).liveTurn?.dirty).toBe(false)
  })

  it('extends the existing thinking draft in place (same key, no thinkingSeq bump)', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'a'))
    m = flushLiveTurn(m)
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-2', 'b'))
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft).toEqual({ key: 'thinking:1', text: 'ab', done: false })
    expect(main(m).thinkingSeq).toBe(1)
  })

  it('sidechain thinking chunks fold into the sidechain scope draft', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'child', { sidechain: true }))
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft).toBeNull()
    expect(sub(m).thinkingDraft).toEqual({ key: 'agent:toolu_sub_1:thinking:1', text: 'child', done: false })
  })

  it('thinking-only flush leaves flushedText and draft references UNTOUCHED', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'text'))
    m = flushLiveTurn(m)
    const flushedRef = main(m).liveTurn!.flushedText
    const draftRef = main(m).draft
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-2', 'think'))
    m = flushLiveTurn(m)
    expect(main(m).liveTurn?.flushedText).toBe(flushedRef)
    expect(main(m).draft).toBe(draftRef)
    expect(main(m).thinkingDraft?.text).toBe('think')
  })

  it('text-only flush leaves thinkingDraft reference untouched', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'think'))
    m = flushLiveTurn(m)
    const thinkingRef = main(m).thinkingDraft
    m = updateLiveTurnMirror(m, streamEventMsg('se-2', 'text'))
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft).toBe(thinkingRef)
    expect(main(m).draft?.text).toBe('text')
  })

  it('both-empty dirty flush clears dirty without rebuilding', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-1', 'x'))
    const scopeState = main(m)
    m = {
      ...m,
      liveScopes: new Map(m.liveScopes).set(MAIN_LIVE_SCOPE, {
        ...scopeState,
        liveTurn: { ...scopeState.liveTurn!, textChunks: [], thinkingChunks: [], dirty: true },
      }),
    }
    const flushedRef = main(m).liveTurn!.flushedText
    m = flushLiveTurn(m)
    expect(main(m).liveTurn?.dirty).toBe(false)
    expect(main(m).liveTurn?.flushedText).toBe(flushedRef)
  })
})

describe('updateLiveTurnMirror: message_start resets the round draft (mid-stream round replay)', () => {
  // A round that drops mid-stream is re-requested by the server; the replayed
  // message_start is the boundary that must discard the aborted round's partial
  // draft so the replay does not append onto it (→ doubled text on screen).
  it('clears the in-place text draft and its main-thread live-turn segments', () => {
    let m = updateLiveTurnMirror(fresh(), blockStartMsg('se-0', 'text'))
    m = updateLiveTurnMirror(m, streamEventMsg('se-0', 'partial'))
    m = flushLiveTurn(m)
    expect(main(m).draft?.text).toBe('partial')

    m = updateLiveTurnMirror(m, messageStartMsg('se-1'))
    expect(main(m).draft).toBeNull()
    expect(main(m).liveTurn?.textChunks).toEqual([])
    expect(main(m).liveTurn?.flushedText).toEqual([])

    // replay streams the real content fresh — NOT appended to the dropped round
    m = updateLiveTurnMirror(m, blockStartMsg('se-1', 'text'))
    m = updateLiveTurnMirror(m, streamEventMsg('se-1', 'done'))
    m = flushLiveTurn(m)
    expect(main(m).draft?.text).toBe('done')
  })

  it('clears the thinking draft on a round replay', () => {
    let m = updateLiveTurnMirror(fresh(), blockStartMsg('se-0', 'thinking'))
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-0', 'ponder'))
    m = flushLiveTurn(m)
    expect(main(m).thinkingDraft?.text).toBe('ponder')

    m = updateLiveTurnMirror(m, messageStartMsg('se-1'))
    expect(main(m).thinkingDraft).toBeNull()
  })

  it('keeps the sidechain scope live across a main round replay', () => {
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-0', 'child'))
    m = updateLiveTurnMirror(m, streamEventMsg('se-0', 'main-partial'))
    m = flushLiveTurn(m)
    expect(main(m).draft?.text).toBe('main-partial')

    m = updateLiveTurnMirror(m, messageStartMsg('se-1'))
    expect(main(m).draft).toBeNull()
    expect(sub(m).liveTurn?.flushedText).toEqual([{ text: 'child' }])
    expect(sub(m).draft?.text).toBe('child')
  })

  it('is a no-op on an already-clean mirror (a normal next round finds nothing to drop)', () => {
    const m = fresh()
    const out = updateLiveTurnMirror(m, messageStartMsg('se-0'))
    expect(main(out).draft).toBeNull()
    expect(main(out).thinkingDraft).toBeNull()
  })

  it('a sidechain message_start resets only its own scope, never the main draft', () => {
    let m = updateLiveTurnMirror(fresh(), blockStartMsg('se-0', 'text'))
    m = updateLiveTurnMirror(m, streamEventMsg('se-0', 'main answer'))
    m = flushLiveTurn(m)
    expect(main(m).draft?.text).toBe('main answer')

    const sideStart = {
      type: 'stream_event',
      uuid: 'se-1',
      parent_tool_use_id: 'toolu_sub_1',
      event: { type: 'message_start', message: { id: 'm1', usage: {} } },
    } as unknown as SdkMessage
    const after = updateLiveTurnMirror(m, sideStart)
    expect(main(after).draft?.text).toBe('main answer')
    expect(sub(after).liveTurn).not.toBeNull()
  })
})

describe('pruneFinalizedLiveTurnText: thinking', () => {
  it('drops this scope\'s thinkingChunks on finalized assistant, keeps the other scope', () => {
    let m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'main'))
    m = updateLiveTurnMirror(m, thinkingDeltaMsg('se-2', 'child', { sidechain: true }))
    m = pruneFinalizedLiveTurnText(m, asstMsg('a-1', 'final'))
    expect(main(m).liveTurn?.thinkingChunks).toEqual([])
    expect(sub(m).liveTurn?.thinkingChunks).toEqual([{ text: 'child' }])
  })

  it('thinking-only pending chunks trigger the prune (hasMainThread gate includes thinking)', () => {
    const m = updateLiveTurnMirror(fresh(), thinkingDeltaMsg('se-1', 'main'))
    const pruned = pruneFinalizedLiveTurnText(m, asstMsg('a-1', 'final'))
    expect(main(pruned).liveTurn?.thinkingChunks).toEqual([])
  })
})

describe('scoped live state (per-thread ownership)', () => {
  it('namespaces draft keys per scope while main keeps draft:<n>', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-main', 'main '))
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-sub', 'child '))
    m = flushLiveTurn(m)
    expect(main(m).draft).toEqual({ key: 'draft:1', text: 'main ' })
    expect(sub(m).draft).toEqual({ key: 'agent:toolu_sub_1:draft:1', text: 'child ' })
  })

  it('supersedeFinalizedDrafts aliases and clears only the finalized scope', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-main', 'main '))
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-sub', 'child '))
    m = flushLiveTurn(m)
    m = supersedeFinalizedDrafts(m, sidechainAsstMsg('a-side', 'child '), 'a-side')
    expect(sub(m).draft).toBeNull()
    expect(sub(m).draftRowKeys).toEqual({ 'a-side': 'agent:toolu_sub_1:draft:1' })
    expect(main(m).draft).toEqual({ key: 'draft:1', text: 'main ' })
    expect(main(m).draftRowKeys).toEqual({})
  })

  it('finishMainTurnForResult freezes only the main draft and leaves the sidechain live', () => {
    let m = updateLiveTurnMirror(fresh(), streamEventMsg('se-main', 'half'))
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-sub', 'child'))
    m = flushLiveTurn(m)
    m = finishMainTurnForResult(m, 'r1')
    expect(main(m).draft).toBeNull()
    expect(main(m).liveTurn).toBeNull()
    expect(main(m).frozenDrafts).toEqual([{ kind: 'text', key: 'draft:1', text: 'half', anchorUuid: 'r1' }])
    expect(sub(m).draft).toEqual({ key: 'agent:toolu_sub_1:draft:1', text: 'child' })
    expect(sub(m).liveTurn).not.toBeNull()
  })

  it('settleLiveScope freezes residual text as a tail half-card and clears live state', () => {
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-sub', 'partial'))
    m = flushLiveTurn(m)
    // An unflushed tail within the 80ms window must be included in the frozen text.
    m = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-sub-2', ' tail'))
    const settled = settleLiveScope(m, agentLiveScope('toolu_sub_1'))
    expect(sub(settled).liveTurn).toBeNull()
    expect(sub(settled).draft).toBeNull()
    expect(sub(settled).frozenDrafts).toEqual([
      { kind: 'text', key: 'agent:toolu_sub_1:draft:1', text: 'partial tail', placement: 'tail' },
    ])
    // Idempotent once settled.
    expect(settleLiveScope(settled, agentLiveScope('toolu_sub_1'))).toBe(settled)
  })

  it('reconcileLiveScopes settles terminal owners and preserves running/background/pending', () => {
    const record = (toolUseId: string, status: ActiveSubagent['status']): ActiveSubagent => ({
      toolUseId, label: toolUseId, status, toolCount: 0,
    })
    let m = fresh()
    for (const [id, token] of [['done-agent', 'done'], ['bg-agent', 'bg'], ['pending-agent', 'pending']] as const) {
      const msg = { ...sidechainStreamEventMsg(`se-${id}`, token), parent_tool_use_id: id } as unknown as SdkMessage
      m = updateLiveTurnMirror(m, msg)
      m = flushLiveTurn(m)
    }
    m = {
      ...m,
      activeSubagents: new Map<string, ActiveSubagent>([
        ['done-agent', record('done-agent', 'done')],
        ['bg-agent', record('bg-agent', 'background')],
        ['pending-agent', record('pending-agent', 'pending')],
      ]),
    }
    const out = reconcileLiveScopes(m)
    expect(out.liveScopes.get(agentLiveScope('done-agent'))?.liveTurn).toBeNull()
    expect(out.liveScopes.get(agentLiveScope('done-agent'))?.frozenDrafts).toHaveLength(1)
    expect(out.liveScopes.get(agentLiveScope('bg-agent'))?.liveTurn).not.toBeNull()
    expect(out.liveScopes.get(agentLiveScope('pending-agent'))?.liveTurn).not.toBeNull()
  })

  it('closes a dismissed owner scope once and ignores late stream frames', () => {
    const dismissed: ActiveSubagent = {
      toolUseId: 'toolu_sub_1', label: 'sub', status: 'dismissed', toolCount: 0,
    }
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-sub', 'partial'))
    m = flushLiveTurn(m)
    m = { ...m, activeSubagents: new Map([['toolu_sub_1', dismissed]]) }
    const settled = reconcileLiveScopes(m)
    const scope = agentLiveScope('toolu_sub_1')
    expect(settled.liveScopes.get(scope)?.frozenDrafts).toHaveLength(1)
    expect(settled.liveScopes.get(scope)?.closed).toBe(true)
    // A dismissed async subagent keeps streaming; late frames must not reopen
    // the scope or freeze one half-card per delta.
    const after = updateLiveTurnMirror(settled, sidechainStreamEventMsg('se-late', 'late'))
    expect(after).toBe(settled)
    expect(reconcileLiveScopes(after)).toBe(after)
    expect(after.liveScopes.get(scope)?.frozenDrafts).toHaveLength(1)
  })

  it('never opens a scope for an owner that is already terminal', () => {
    const done: ActiveSubagent = {
      toolUseId: 'toolu_sub_1', label: 'sub', status: 'done', toolCount: 0,
    }
    const m: ServerMirror = { ...fresh(), activeSubagents: new Map([['toolu_sub_1', done]]) }
    const out = updateLiveTurnMirror(m, sidechainStreamEventMsg('se-late', 'late'))
    expect(out).toBe(m)
    expect(out.liveScopes.size).toBe(0)
  })

  it('ignores a late stream frame for an open scope whose owner is terminal', () => {
    const done: ActiveSubagent = {
      toolUseId: 'toolu_sub_1', label: 'sub', status: 'done', toolCount: 0,
    }
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-sub', 'partial'))
    m = flushLiveTurn(m)
    m = { ...m, activeSubagents: new Map([['toolu_sub_1', done]]) }
    expect(updateLiveTurnMirror(m, sidechainStreamEventMsg('se-late', 'late'))).toBe(m)
  })

  it('a finalized assistant frame salvages a settled scope tail half-card', () => {
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-sub', 'partial'))
    m = flushLiveTurn(m)
    const settled = settleLiveScope(m, agentLiveScope('toolu_sub_1'))
    expect(settled.liveScopes.get(agentLiveScope('toolu_sub_1'))?.frozenDrafts).toHaveLength(1)
    const out = supersedeFinalizedDrafts(settled, sidechainAsstMsg('a-tail', 'partial'), 'a-tail')
    const scope = out.liveScopes.get(agentLiveScope('toolu_sub_1'))
    expect(scope?.frozenDrafts).toEqual([])
    expect(scope?.draftRowKeys).toEqual({ 'a-tail': 'agent:toolu_sub_1:draft:1' })
  })

  it('reopens a closed scope whose owner became active again, folding the tail back into one live draft', () => {
    const scope = agentLiveScope('toolu_sub_1')
    const interrupted: ActiveSubagent = {
      toolUseId: 'toolu_sub_1', label: 'sub', status: 'interrupted', toolCount: 0,
    }
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-sub', 'partial'))
    m = flushLiveTurn(m)
    m = { ...m, activeSubagents: new Map([['toolu_sub_1', interrupted]]) }
    const closed = reconcileLiveScopes(m)
    expect(closed.liveScopes.get(scope)?.closed).toBe(true)
    expect(closed.liveScopes.get(scope)?.frozenDrafts).toHaveLength(1)

    // TASKS_SNAPSHOT rescue (interrupted → background): the scope reopens and
    // the frozen tail becomes the live draft again — not a duplicate row.
    const rescued: ActiveSubagent = {
      toolUseId: 'toolu_sub_1', label: 'sub', status: 'background', toolCount: 0,
    }
    const rescuedMap = new Map([['toolu_sub_1', rescued]])
    const withRescued = { ...closed, activeSubagents: rescuedMap }
    // Generic reconciliation never reopens; only the explicit terminal→active
    // transition ids do (a page-back re-seed cannot reopen a settled scope).
    expect(reconcileLiveScopes(withRescued)).toBe(withRescued)
    expect(rescuedLiveOwnerIds(new Map(), rescuedMap).size).toBe(0)
    const rescuedIds = rescuedLiveOwnerIds(new Map([['toolu_sub_1', interrupted]]), rescuedMap)
    expect(rescuedIds).toEqual(new Set(['toolu_sub_1']))
    const reopened = reopenLiveScopes(withRescued, rescuedIds)
    expect(reopened.liveScopes.get(scope)?.closed).toBe(false)
    expect(reopened.liveScopes.get(scope)?.frozenDrafts).toEqual([])
    expect(reopened.liveScopes.get(scope)?.draft).toEqual({
      key: 'agent:toolu_sub_1:draft:1',
      text: 'partial',
    })

    // Subsequent deltas continue the same draft, and the finalized frame
    // supersedes it without leaving a frozen duplicate behind.
    let continued = updateLiveTurnMirror(reopened, sidechainStreamEventMsg('se-more', ' more'))
    continued = flushLiveTurn(continued)
    expect(continued.liveScopes.get(scope)?.draft?.text).toBe('partial more')
    const finalized = supersedeFinalizedDrafts(
      continued,
      sidechainAsstMsg('a-final', 'partial more'),
      'a-final',
    )
    expect(finalized.liveScopes.get(scope)?.draft).toBeNull()
    expect(finalized.liveScopes.get(scope)?.frozenDrafts).toEqual([])
    expect(finalized.liveScopes.get(scope)?.draftRowKeys['a-final']).toBe('agent:toolu_sub_1:draft:1')
  })

  it('never reopens a closed scope for an unknown (missing) owner after record pruning', () => {
    const scope = agentLiveScope('toolu_sub_1')
    let m = updateLiveTurnMirror(fresh(), sidechainStreamEventMsg('se-sub', 'partial'))
    m = flushLiveTurn(m)
    const settled = settleLiveScope(m, scope)
    // Record gone (e.g. pruned after trimFront): unknown owner must stay closed.
    const pruned = { ...settled, activeSubagents: new Map() }
    const after = reconcileLiveScopes(pruned)
    expect(after).toBe(pruned)
    expect(after.liveScopes.get(scope)?.closed).toBe(true)
  })
})
