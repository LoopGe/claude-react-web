import { describe, it, expect, vi } from 'vitest'
import { reduceSessionState, splitReplayAgainstCache, rebuildIndexesFromMessages, reapplyDismissed, settleStaleLiveSubagents, dedupeReplayPayload } from './reducer'
/** Local stand-in for the deleted persist projection (project.ts): degrades
 *  a message the way the old cache did — strips image blocks, substituting a
 *  text marker when nothing else remains. The replay-restore tests only need
 *  a same-uuid copy whose content differs from the full wire message. */
function degradedProjection(msg: SdkMessage): SdkMessage {
  const content = (msg as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return msg
  const kept = content.filter((b) => (b as { type?: string }).type !== 'image')
  const nextContent = kept.length > 0 ? kept : [{ type: 'text', text: '[media removed]' }]
  return {
    ...msg,
    message: { ...(msg as { message: object }).message, content: nextContent },
  } as SdkMessage
}
import { createInitialSessionState, MAIN_LIVE_SCOPE, agentLiveScope, type SessionState, type ServerMirror } from './types'
import { createLiveScopeState } from './live-turn'
import { isTrimBoundary } from './normalize'
import type { PermissionRequest, SdkMessage, TaskRecordUi } from '../types'
import { fileHandleText } from '../../shared/upload-handle'

const hasId = (ids: ReadonlyMap<string, unknown>, id: string) => ids.has(id)
const main = (m: ServerMirror) => m.liveScopes.get(MAIN_LIVE_SCOPE) ?? createLiveScopeState()
const sub = (m: ServerMirror) => m.liveScopes.get(agentLiveScope('toolu_sub_1')) ?? createLiveScopeState()
const isEmpty = (ids: ReadonlyMap<string, unknown>) => ids.size === 0

/** Mirror of SessionStore.buildSnapshot's render-time merge: optimistic
 *  placeholders live in `intent.pendingPlaceholders`, NOT in `mirror.items`,
 *  so the tests that previously read `state.mirror.items` (which used to contain
 *  both) now go through this helper to see the merged view. */
function renderedItems(s: SessionState) {
  return s.intent.pendingPlaceholders.size === 0
    ? s.mirror.items
    : [...s.mirror.items, ...s.intent.pendingPlaceholders.values()]
}

/** Message fixtures shared by the page/replay merge describes. */
function pageUserMsg(uuid: string, content: string): SdkMessage {
  return { type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null } as unknown as SdkMessage
}
function pageAssistantMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SdkMessage
}

function applyOptimistic(state: ReturnType<typeof createInitialSessionState>, content: unknown, pendingId = 'optimistic:test'): ReturnType<typeof createInitialSessionState> {
  const message: SdkMessage = {
    type: 'user',
    uuid: pendingId,
    message: { role: 'user', content },
  } as unknown as SdkMessage
  return reduceSessionState(state, { type: 'OPTIMISTIC_USER_MESSAGE', message })
}

function applyServerEcho(
  state: ReturnType<typeof createInitialSessionState>,
  content: unknown,
  uuid = 'real-server-uuid',
  parentToolUseId: string | null = null,
): ReturnType<typeof createInitialSessionState> {
  const message: SdkMessage = {
    type: 'user',
    uuid,
    message: { role: 'user', content },
    parent_tool_use_id: parentToolUseId,
  } as unknown as SdkMessage
  return reduceSessionState(state, { type: 'MESSAGE', message })
}

function applyAck(
  state: ReturnType<typeof createInitialSessionState>,
  pendingId = 'optimistic:abc',
  serverUuid = 'real-server-uuid',
): ReturnType<typeof createInitialSessionState> {
  return reduceSessionState(state, {
    type: 'ACK_USER_MESSAGE',
    pendingId,
    serverUuid,
    receivedAt: 123,
  })
}

describe('reducer: legacy cursor fields are absent from the mirror', () => {
  // After retiring the uuid-cursor protocol, the mirror no longer carries
  // `lastMessageUuid` or `tailFirstUnsettled`, and the four retired action
  // variants are gone from the SessionAction union. These assertions pin the
  // deletion so a future re-introduction surfaces as a compile/test failure.
  it('createInitialServerMirror omits lastMessageUuid and tailFirstUnsettled', () => {
    const mirror = createInitialSessionState('s').mirror
    expect('lastMessageUuid' in mirror).toBe(false)
    expect('tailFirstUnsettled' in mirror).toBe(false)
  })

  it('MESSAGE does not add lastMessageUuid or tailFirstUnsettled', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hi') })
    expect('lastMessageUuid' in state.mirror).toBe(false)
    expect('tailFirstUnsettled' in state.mirror).toBe(false)
  })

  it('REPLAY_REPLACE does not add lastMessageUuid or tailFirstUnsettled', () => {
    const state = reduceSessionState(
      createInitialSessionState('s'),
      { type: 'REPLAY_REPLACE', messages: [asstMsg('a1', 'hi')], permissions: [] },
    )
    expect('lastMessageUuid' in state.mirror).toBe(false)
    expect('tailFirstUnsettled' in state.mirror).toBe(false)
  })
})

describe('reducer: rebuild-waiting status (spec §8.1, Task 6)', () => {
  it('REBUILD_WAITING with blockers sets the mirror slot', () => {
    const state = reduceSessionState(createInitialSessionState('s'), {
      type: 'REBUILD_WAITING', blockers: ['background-task'], pendingOperationCount: 2,
    })
    expect(state.mirror.rebuildWaiting).toEqual({ blockers: ['background-task'], pendingOperationCount: 2 })
  })

  it('an empty-blockers frame clears the slot', () => {
    let state = reduceSessionState(createInitialSessionState('s'), {
      type: 'REBUILD_WAITING', blockers: ['turn', 'plugin-invocation'], pendingOperationCount: 1,
    })
    expect(state.mirror.rebuildWaiting).not.toBeNull()
    state = reduceSessionState(state, { type: 'REBUILD_WAITING', blockers: [], pendingOperationCount: 0 })
    expect(state.mirror.rebuildWaiting).toBeNull()
  })

  it('an identical re-emission reuses the previous reference (no subscriber churn)', () => {
    const first = reduceSessionState(createInitialSessionState('s'), {
      type: 'REBUILD_WAITING', blockers: ['background-task'], pendingOperationCount: 1,
    })
    const second = reduceSessionState(first, {
      type: 'REBUILD_WAITING', blockers: ['background-task'], pendingOperationCount: 1,
    })
    expect(second).toBe(first)
    expect(second.mirror.rebuildWaiting).toBe(first.mirror.rebuildWaiting)
  })

  it('a changed blocker set updates the slot', () => {
    const first = reduceSessionState(createInitialSessionState('s'), {
      type: 'REBUILD_WAITING', blockers: ['background-task'], pendingOperationCount: 1,
    })
    const second = reduceSessionState(first, {
      type: 'REBUILD_WAITING', blockers: ['client-upgrade'], pendingOperationCount: 1,
    })
    expect(second.mirror.rebuildWaiting).toEqual({ blockers: ['client-upgrade'], pendingOperationCount: 1 })
  })

  it('generation guard: REBASE_TRANSCRIPT drops the waiting status (committed rebuild)', () => {
    const waiting = reduceSessionState(createInitialSessionState('s'), {
      type: 'REBUILD_WAITING', blockers: ['background-task'], pendingOperationCount: 1,
    })
    const rebased = reduceSessionState(waiting, { type: 'REBASE_TRANSCRIPT', generation: 1, headSeq: 5 })
    expect(rebased.mirror.rebuildWaiting).toBeNull()
  })

  it('generation guard: CLEAR_TRANSCRIPT and WINDOW_BUMP drop the waiting status', () => {
    const waiting = reduceSessionState(createInitialSessionState('s'), {
      type: 'REBUILD_WAITING', blockers: ['turn'], pendingOperationCount: 1,
    })
    expect(reduceSessionState(waiting, { type: 'CLEAR_TRANSCRIPT' }).mirror.rebuildWaiting).toBeNull()
    expect(reduceSessionState(waiting, { type: 'WINDOW_BUMP', generation: 2, headSeq: 0 }).mirror.rebuildWaiting).toBeNull()
  })

  it('the waiting status never touches the intent layer', () => {
    const base = createInitialSessionState('s')
    const state = reduceSessionState(base, { type: 'REBUILD_WAITING', blockers: ['background-task'], pendingOperationCount: 1 })
    expect(state.intent).toBe(base.intent)
  })
})

describe('reducer: optimistic user message + server echo', () => {
  it('replaces the optimistic placeholder in-place (does NOT append a duplicate)', () => {
    // Regression: when insertUserMessage runs BEFORE the POST awaits, the
    // server's manual broadcast arrives while pendingUserMessageIds is
    // still set. The reducer used to replace the optimistic AND then
    // fall through to updateTranscript which unconditionally appends —
    // every user message ended up rendered twice.
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')
    expect(renderedItems(state).length).toBe(1)
    expect(renderedItems(state)[0].sending).toBe(true) // ← drives the spinner UI
    expect(hasId(state.intent.pendingPlaceholders, 'optimistic:abc')).toBe(true)

    state = applyServerEcho(state, 'hello', 'real-xyz')
    expect(renderedItems(state).length).toBe(1)
    expect(renderedItems(state)[0].id).toBe('real-xyz')
    // After the broadcast lands the replaced item has no `sending`
    // — the indicator clears automatically.
    expect(renderedItems(state)[0].sending).toBeUndefined()
    expect(isEmpty(state.intent.pendingPlaceholders)).toBe(true)
  })

  it('replaces correctly for multimodal (array) content — match is by id, not content', () => {
    // Old `content === content` dedup failed for arrays (always !==).
    // The id-based match makes this work for multimodal too.
    const arr = [
      { type: 'text', text: 'caption' },
      { type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } },
    ]
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, arr, 'optimistic:img')
    expect(renderedItems(state).length).toBe(1)

    state = applyServerEcho(state, arr, 'real-img-uuid')
    expect(renderedItems(state).length).toBe(1)
    expect(renderedItems(state)[0].id).toBe('real-img-uuid')
  })

  it('clears sending on REST ack before the WS echo arrives', () => {
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')
    expect(renderedItems(state)[0].sending).toBe(true)

    state = applyAck(state, 'optimistic:abc', 'real-ack-uuid')
    expect(renderedItems(state)).toHaveLength(1)
    expect(renderedItems(state)[0].id).toBe('real-ack-uuid')
    expect(renderedItems(state)[0].sending).toBeUndefined()
    expect(renderedItems(state)[0].deliveryStatus).toBe('queued')
    expect(hasId(state.intent.pendingPlaceholders, 'optimistic:abc')).toBe(false)
    expect(hasId(state.intent.pendingPlaceholders, 'real-ack-uuid')).toBe(true)

    state = applyServerEcho(state, 'hello', 'real-ack-uuid')
    expect(renderedItems(state)).toHaveLength(1)
    expect(renderedItems(state)[0].id).toBe('real-ack-uuid')
    expect(isEmpty(state.intent.pendingPlaceholders)).toBe(true)
  })

  it('acks preserve placeholder Map order so the FIFO echo-merge consumes the right one (two rapid sends)', () => {
    // ackUserMessage re-keys the acked placeholder to its server uuid. That
    // re-key must replace the entry AT ITS ORIGINAL SLOT: a delete+set moves
    // it to the Map's end, so with a second send still pending (a) the
    // rendered order transiently shows the newer un-acked bubble ABOVE the
    // acked one, and (b) applyMessage's echo-merge — which consumes the
    // OLDEST placeholder per top-level user echo in FIFO send order — eats
    // the WRONG placeholder and the acked one lingers as a duplicate render
    // until the turn-end sweep.
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'first', 'optimistic:1')
    state = applyOptimistic(state, 'second', 'optimistic:2')

    // POST 1 resolves before echo 1 is processed.
    state = applyAck(state, 'optimistic:1', 'server-1')
    expect(Array.from(state.intent.pendingPlaceholders.keys())).toEqual(['server-1', 'optimistic:2'])

    // Echo 1: the FIFO merge consumes the oldest placeholder — the acked
    // one — leaving exactly one placeholder and ONE rendered server-1.
    state = applyServerEcho(state, 'first', 'server-1')
    expect(state.intent.pendingPlaceholders.size).toBe(1)
    expect(state.intent.pendingPlaceholders.has('optimistic:2')).toBe(true)
    const rendered = renderedItems(state)
    expect(rendered.filter((it) => it.id === 'server-1')).toHaveLength(1)
    expect(rendered[rendered.length - 1].id).toBe('optimistic:2')
  })

  it('applies a consumed signal that arrives before the REST ack', () => {
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')

    state = reduceSessionState(state, {
      type: 'MESSAGE_CONSUMED',
      uuid: 'real-ack-uuid',
      consumedAt: 456,
    })
    expect(renderedItems(state)[0].sending).toBe(true)

    state = applyAck(state, 'optimistic:abc', 'real-ack-uuid')
    expect(renderedItems(state)).toHaveLength(1)
    expect(renderedItems(state)[0].id).toBe('real-ack-uuid')
    expect(renderedItems(state)[0].deliveryStatus).toBe('consumed')
    expect(renderedItems(state)[0].msg.consumedAt).toBe(456)
    // Placeholder is re-keyed (not removed) — pending awaits the echo.
    expect(hasId(state.intent.pendingPlaceholders, 'optimistic:abc')).toBe(false)
    expect(hasId(state.intent.pendingPlaceholders, 'real-ack-uuid')).toBe(true)
    expect(state.mirror.pendingConsumedMessages.size).toBe(0)
  })

  it('applies a consumed signal that arrives before the user message broadcast', () => {
    let state = createInitialSessionState('s1')

    state = reduceSessionState(state, {
      type: 'MESSAGE_CONSUMED',
      uuid: 'real-1',
      consumedAt: 789,
    })
    expect(state.mirror.pendingConsumedMessages.get('real-1')).toBe(789)

    state = applyServerEcho(state, 'hello', 'real-1')
    expect(renderedItems(state)).toHaveLength(1)
    expect(renderedItems(state)[0].deliveryStatus).toBe('consumed')
    expect(renderedItems(state)[0].msg.consumedAt).toBe(789)
    expect(state.mirror.pendingConsumedMessages.size).toBe(0)
  })

  it('MESSAGE_STEERED injected flips an injecting bubble to injected', () => {
    let state = createInitialSessionState('s1')
    // steered 消息的广播带 steeredAt（server 在 pushToSession 前打戳）
    const message: SdkMessage = {
      type: 'user',
      uuid: 'steer-1',
      message: { role: 'user', content: 'pivot' },
      parent_tool_use_id: null,
      receivedAt: 100,
      steeredAt: 100,
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message })
    expect(renderedItems(state)[0].deliveryStatus).toBe('injecting')

    state = reduceSessionState(state, { type: 'MESSAGE_STEERED', uuid: 'steer-1', state: 'injected' })
    expect(renderedItems(state)[0].deliveryStatus).toBe('injected')
    expect((renderedItems(state)[0].msg as { injectedAt?: number }).injectedAt).toEqual(expect.any(Number))
  })

  it('MESSAGE_STEERED requeued falls back to the queued flow', () => {
    let state = createInitialSessionState('s1')
    const message: SdkMessage = {
      type: 'user',
      uuid: 'steer-2',
      message: { role: 'user', content: 'pivot' },
      parent_tool_use_id: null,
      receivedAt: 100,
      steeredAt: 100,
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message })
    state = reduceSessionState(state, { type: 'MESSAGE_STEERED', uuid: 'steer-2', state: 'requeued' })
    expect(renderedItems(state)[0].deliveryStatus).toBe('queued')
    expect((renderedItems(state)[0].msg as { requeuedAt?: number }).requeuedAt).toEqual(expect.any(Number))
    // requeue 后 consumed 流转照常
    state = reduceSessionState(state, { type: 'MESSAGE_CONSUMED', uuid: 'steer-2', consumedAt: 200 })
    expect(renderedItems(state)[0].deliveryStatus).toBe('consumed')
  })

  it('MESSAGE_STEERED for an unknown uuid is a harmless no-op', () => {
    const state = createInitialSessionState('s1')
    const next = reduceSessionState(state, { type: 'MESSAGE_STEERED', uuid: 'ghost', state: 'injected' })
    expect(next).toBe(state)
  })

  it('does not downgrade an acked consumed row when the user message broadcast arrives later', () => {
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')
    state = applyAck(state, 'optimistic:abc', 'real-ack-uuid')
    state = reduceSessionState(state, {
      type: 'MESSAGE_CONSUMED',
      uuid: 'real-ack-uuid',
      consumedAt: 456,
    })
    expect(renderedItems(state)[0].deliveryStatus).toBe('consumed')

    state = applyServerEcho(state, 'hello', 'real-ack-uuid')
    expect(renderedItems(state)).toHaveLength(1)
    expect(renderedItems(state)[0].id).toBe('real-ack-uuid')
    expect(renderedItems(state)[0].deliveryStatus).toBe('consumed')
    expect(renderedItems(state)[0].msg.consumedAt).toBe(456)
    expect(state.mirror.pendingConsumedMessages.size).toBe(0)
  })

  it('appends normally when no optimistic is pending', () => {
    let state = createInitialSessionState('s1')
    state = applyServerEcho(state, 'hello', 'real-1')
    expect(renderedItems(state).length).toBe(1)
    expect(renderedItems(state)[0].id).toBe('real-1')
    expect(isEmpty(state.intent.pendingPlaceholders)).toBe(true)
  })

  it('does NOT match a subagent tool_result against a pending optimistic', () => {
    // Tool_result frames also arrive as type=user but with
    // parent_tool_use_id set. They must not clobber the optimistic
    // placeholder — without the parent_tool_use_id guard, the user
    // would see their type text replaced by a JSON tool result.
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'real user input', 'optimistic:abc')
    expect(hasId(state.intent.pendingPlaceholders, 'optimistic:abc')).toBe(true)

    // tool_result-shaped user message arrives BEFORE the actual echo
    state = applyServerEcho(state, [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }], 'tool-result-uuid', 'subagent-id')

    // Optimistic survives (still in intent) — the tool_result was appended
    // separately to mirror.items. Render-merged view: tool_result + placeholder.
    const rendered = renderedItems(state)
    expect(rendered.length).toBe(2)
    // The placeholder is rendered AT THE TAIL post-refactor (intent values
    // are appended after mirror.items by buildSnapshot).
    expect(rendered[rendered.length - 1].id).toBe('optimistic:abc')
    expect(hasId(state.intent.pendingPlaceholders, 'optimistic:abc')).toBe(true)
  })

  it('clears pendingUserMessageIds on result frame even if no echo arrived', () => {
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')
    expect(hasId(state.intent.pendingPlaceholders, 'optimistic:abc')).toBe(true)

    const resultMsg: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultMsg })
    expect(isEmpty(state.intent.pendingPlaceholders)).toBe(true)
    // Result frame clears the placeholder entirely (clearSendingPlaceholders),
    // so the render-merged view contains only the result row — no leftover
    // optimistic placeholder.
    const rendered = renderedItems(state)
    expect(rendered.some((it) => it.id === 'optimistic:abc')).toBe(false)
    expect(rendered.every((it) => it.msg.type !== 'user')).toBe(true)
  })
})

describe('reducer: subagent records survive turn end (result frame)', () => {
  const agentToolUse: SdkMessage = {
    type: 'assistant',
    uuid: 'a-1',
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'do work' } },
      ],
    },
  } as unknown as SdkMessage

  it('captures the full input.prompt on the subagent record', () => {
    // The SDK doesn't echo a subagent's input prompt back as a child user
    // frame, so the overlay (which filters by parent_tool_use_id) would
    // have no trace of what was asked. The record carries the full prompt
    // so the overlay can render it as a "you" bubble.
    const longPrompt = 'Investigate the message-list scroll structure. '.repeat(5)
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-prompt',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_prompt', name: 'Agent', input: { description: 'short', prompt: longPrompt } },
        ],
      },
    } as unknown as SdkMessage
    const state = reduceSessionState(createInitialSessionState('s1'), { type: 'MESSAGE', message: toolUse })
    const record = state.mirror.activeSubagents.get('tu_prompt')
    expect(record?.label).toBe('short') // description wins as the label
    expect(record?.prompt).toBe(longPrompt) // full prompt preserved, untruncated
  })

  const agentResult: SdkMessage = {
    type: 'user',
    uuid: 'u-1',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu_agent', content: 'worker output' }],
    },
  } as unknown as SdkMessage

  const resultFrame: SdkMessage = {
    type: 'result',
    subtype: 'success',
    uuid: 'r-1',
  } as unknown as SdkMessage

  it('keeps a completed subagent (with merged result) after the result frame', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentResult })

    // Before turn end: recorded as done, result captured for the merged card.
    const mid = state.mirror.activeSubagents.get('tu_agent')
    expect(mid?.status).toBe('done')
    expect(mid?.result?.content).toBe('worker output')

    // Turn ends. The record (and its result) MUST survive — otherwise
    // SubagentCard falls back to a bare placeholder and the orphan
    // tool_result bubble reappears below it (the bug this guards).
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultFrame })
    const after = state.mirror.activeSubagents.get('tu_agent')
    expect(after?.status).toBe('done')
    expect(after?.result?.content).toBe('worker output')
  })

  it('flips a still-running subagent to interrupted at the result frame (no orphan)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse })
    expect(state.mirror.activeSubagents.get('tu_agent')?.status).toBe('running')

    // Result frame arrives before the subagent's tool_result matched.
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultFrame })
    const after = state.mirror.activeSubagents.get('tu_agent')
    expect(after).toBeDefined()
    expect(after?.status).toBe('interrupted')
  })

  it('sweeps a stranded SYNC subagent at SESSION_TERMINATED — no result frame will ever come', () => {
    // The exact record TASKS_SNAPSHOT deliberately leaves `running`: a sync
    // record's real output arrives as the Agent tool_result, so settling it
    // there would swallow the payload. The turn-end sweep normally covers it —
    // but that sweep hangs off the result frame, and a terminated session
    // never delivers one, so the card used to spin on a dead session forever.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse })
    expect(state.mirror.activeSubagents.get('tu_agent')?.status).toBe('running')

    state = reduceSessionState(state, { type: 'SESSION_TERMINATED' })
    const after = state.mirror.activeSubagents.get('tu_agent')
    expect(after?.status).toBe('interrupted')
    expect(after?.endedAt).toBeGreaterThan(0)
    // Same live-only concerns the result branch clears: the SDK is finished.
    expect(main(state.mirror).liveTurn).toBeNull()
  })

  it('clears the transient apiRetry slot at SESSION_TERMINATED', () => {
    // `apiRetry` lives outside the transcript precisely because it is "only
    // meaningful while a retry is in flight", and its ONLY clearer is the next
    // non-retry message — which a terminated session never delivers. Left
    // alone, the "Retrying in Ns…" divider would hang forever on a session
    // that can never retry.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'system', subtype: 'api_retry', uuid: 'r-1' } as unknown as SdkMessage,
    })
    expect(state.mirror.apiRetry).not.toBeNull()

    state = reduceSessionState(state, { type: 'SESSION_TERMINATED' })
    expect(state.mirror.apiRetry).toBeNull()
  })

  it('clears the transient thinkingTokens slot at SESSION_TERMINATED', () => {
    // Same reasoning as apiRetry above: the slot's terminal clearer is the
    // `result` frame, which a terminated session never delivers.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 26) })
    expect(state.mirror.thinkingTokens).toBe(26)

    state = reduceSessionState(state, { type: 'SESSION_TERMINATED' })
    expect(state.mirror.thinkingTokens).toBeNull()
  })

  it('clears even a server-confirmed queued survivor at SESSION_TERMINATED (no materialization coming)', () => {
    // The result branch keeps a queued-not-published placeholder alive (its
    // materialization echo is still pending). A terminated session never
    // materializes, so SESSION_TERMINATED must clear ALL placeholders — including
    // the queued survivor — via the clear-all helper.
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'image message', 'optimistic:q')
    state = applyAck(state, 'optimistic:q', 'srv-q')
    expect(state.intent.pendingPlaceholders.get('srv-q')?.deliveryStatus).toBe('queued')

    state = reduceSessionState(state, { type: 'MESSAGE', message: { type: 'result', subtype: 'success', uuid: 'r-1' } as unknown as SdkMessage })
    expect(state.intent.pendingPlaceholders.has('srv-q')).toBe(true)

    state = reduceSessionState(state, { type: 'SESSION_TERMINATED' })
    expect(state.intent.pendingPlaceholders.size).toBe(0)
  })

  it('is a true no-op when re-dispatched after the sweep (no subscriber churn)', () => {
    // The dispatcher re-fires after every replay of a terminated session, so
    // a second dispatch must return the IDENTICAL state — otherwise each
    // replay notifies every subscriber and dirties a persist for nothing.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse })
    const settled = reduceSessionState(state, { type: 'SESSION_TERMINATED' })
    expect(reduceSessionState(settled, { type: 'SESSION_TERMINATED' })).toBe(settled)
  })

  it('launch-ack tool_result is skipped entirely (D2-B): record stays running, TASKS_SNAPSHOT flips to background', () => {
    // D2-B: the launch-ack tool_result is skipped (record stays 'running');
    // TASKS_SNAPSHOT (isBackgrounded:true) is the sole authority for
    // flipping running→background. Child frames then advance endedAt.
    const ackAt = 1_000
    const childAt = 6_000 // 5s later — the subagent's real run time
    const childFrame: SdkMessage = {
      type: 'assistant',
      uuid: 'c-1',
      parent_tool_use_id: 'tu_agent',
      receivedAt: childAt,
      message: { role: 'assistant', content: [{ type: 'text', text: 'worker output' }] },
    } as unknown as SdkMessage
    const ackResult: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: ackAt,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_agent', content: 'Async agent launched successfully. (internal metadata.)\nagentId: ace1f1c484c82bcdf', is_error: false }],
      },
    } as unknown as SdkMessage
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ackResult })
    // D2-B: ack skipped — record stays 'running', no isAsync, no result.
    const afterAck = state.mirror.activeSubagents.get('tu_agent')
    expect(afterAck?.status).toBe('running')
    expect(afterAck?.isAsync).toBeUndefined()
    expect(afterAck?.result).toBeUndefined()

    // TASKS_SNAPSHOT flips running→background + isAsync:true.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_agent', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_agent')?.status).toBe('background')
    expect(state.mirror.activeSubagents.get('tu_agent')?.isAsync).toBe(true)

    // The subagent's real output arrives 5s later as a child frame.
    state = reduceSessionState(state, { type: 'MESSAGE', message: childFrame })
    const record = state.mirror.activeSubagents.get('tu_agent')
    expect(record?.endedAt).toBe(childAt)
    // Still 'background' — child frames don't complete an async subagent.
    expect(record?.status).toBe('background')
    // The child text frame is captured as the card's result — the ack is
    // internal metadata, the real output is the subagent's text.
    expect(record?.result?.content).toEqual([{ type: 'text', text: 'worker output' }])
    expect(record?.result?.isError).toBe(false)
  })

  it('TASKS_SNAPSHOT settles a running async record even when isAsync was never stamped (14h WorkingBubble bug)', () => {
    // Repro of the live dump: call_96c34099… sat `status=running`,
    // `endedAt=null`, `startedAt` 14h earlier, `isAsync` undefined. The agent
    // was async (its only tool_result was a launch ack, skipped by D2-B) but
    // the first TASKS_SNAPSHOT that matched its toolUseId was already TERMINAL
    // — flipToBackground never ran, so `record.isAsync` stayed undefined and
    // settleStranded's `record.isAsync === true` guard skipped the settle.
    // SubagentSwarm.oldestStart then painted a 14h (or 38h) timer off the
    // historical startedAt. The snapshot's own `isBackgrounded` is the
    // authority for THIS frame and must drive the settle.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 1_789_993_539_462,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_fast', name: 'Agent', input: { description: 'Fix round 4 review findings' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_789_993_539_500,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_fast', content: 'Async agent launched successfully. (internal metadata)' }],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped — still running, isAsync not yet stamped.
    expect(state.mirror.activeSubagents.get('tu_fast')?.status).toBe('running')
    expect(state.mirror.activeSubagents.get('tu_fast')?.isAsync).toBeUndefined()

    // The only snapshot that ever matches is TERMINAL + isBackgrounded (the
    // async agent finished before any non-terminal snapshot landed).
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 't-fast',
        toolUseId: 'tu_fast',
        description: 'Fix round 4 review findings',
        status: 'completed',
        isBackgrounded: true,
        startedAt: 1_789_993_539_462,
        endedAt: 1_789_994_159_572,
        updatedAt: 0,
      } as TaskRecordUi],
    })
    const record = state.mirror.activeSubagents.get('tu_fast')
    expect(record?.status).toBe('done')
    expect(record?.isAsync).toBe(true)
  })

  it('TASKS_SNAPSHOT still does NOT settle a running SYNC record (its tool_result is still owed)', () => {
    // Safety half of the fix above: a terminal task with isBackgrounded:false
    // is a sync agent whose real output arrives as the Agent tool_result. That
    // merge requires status==='running', so settling here would swallow it.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sync_keep', name: 'Agent', input: { description: 'sync work' } }],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 't-sync',
        toolUseId: 'tu_sync_keep',
        description: 'sync work',
        status: 'completed',
        isBackgrounded: false,
        updatedAt: 0,
      } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_sync_keep')?.status).toBe('running')
    expect(state.mirror.activeSubagents.get('tu_sync_keep')?.isAsync).toBe(false)
  })

  it('flips a background subagent to done when the harness <task-notification> arrives', () => {
    // The real completion signal for an async subagent is a <task-notification>
    // user-role XML injection carrying the originating Agent tool_use_id.
    // It must flip 'background' → 'done', stamp endedAt to the notification's
    // receivedAt, and leave the already-captured child-text result in place
    // (don't clobber the streamed output when the notification repackages it).
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_async', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_async', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const child: SdkMessage = {
      type: 'assistant',
      uuid: 'c-1',
      parent_tool_use_id: 'tu_async',
      receivedAt: 5_000,
      message: { role: 'assistant', content: [{ type: 'text', text: 'real output' }] },
    } as unknown as SdkMessage
    const doneAt = 9_000
    const notification: SdkMessage = {
      type: 'user',
      uuid: 'u-done',
      parent_tool_use_id: null,
      receivedAt: doneAt,
      message: {
        role: 'user',
        content: '<task-notification>\n<task-id>t-1</task-id>\n<tool-use-id>tu_async</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n<result>real output</result>\n</task-notification>',
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_async', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'MESSAGE', message: child })
    expect(state.mirror.activeSubagents.get('tu_async')?.status).toBe('background')

    state = reduceSessionState(state, { type: 'MESSAGE', message: notification })
    const record = state.mirror.activeSubagents.get('tu_async')
    expect(record?.status).toBe('done')
    expect(record?.endedAt).toBe(doneAt)
    // Child-text result is NOT clobbered by the notification's <result>.
    expect(record?.result?.content).toEqual([{ type: 'text', text: 'real output' }])
    expect(record?.result?.isError).toBe(false)
    expect(record?.resultOrigin).toBe('streamed')
  })

  it('flips a background subagent to done via the SDK system/task_notification frame', () => {
    // The SDK's own completion path: a `system`/`task_notification` frame
    // with an optional tool_use_id. When present it must flip 'background'
    // → 'done'. Without child text, the result falls back to the summary.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sys', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_sys', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const doneAt = 8_000
    const sysFrame: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-1',
      task_id: 't-1',
      tool_use_id: 'tu_sys',
      status: 'completed',
      summary: 'all done',
      output_file: '/tmp/x',
      receivedAt: doneAt,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_sys', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_sys')?.status).toBe('background')

    state = reduceSessionState(state, { type: 'MESSAGE', message: sysFrame })
    const record = state.mirror.activeSubagents.get('tu_sys')
    expect(record?.status).toBe('done')
    expect(record?.endedAt).toBe(doneAt)
    // No child text → result falls back to the summary string.
    expect(record?.result?.content).toBe('all done')
    expect(record?.result?.isError).toBe(false)
    expect(record?.resultOrigin).toBe('summary')
  })

  it('recovers a lost ack: completion flips a still-running record to done', () => {
    // If the launch-ack tool_result frame is lost (WS gap / replay hole), the
    // record never flips to 'background' and stays 'running'. The completion
    // signal must still flip it to 'done' (the guard accepts 'running') and
    // stamp isAsync/result so the card doesn't degrade.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_lost', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    // NOTE: no ack frame — it was lost.
    const notification: SdkMessage = {
      type: 'user',
      uuid: 'u-done',
      parent_tool_use_id: null,
      receivedAt: 9_000,
      message: {
        role: 'user',
        content: '<task-notification>\n<task-id>t-1</task-id>\n<tool-use-id>tu_lost</tool-use-id>\n<status>completed</status>\n<summary>recovered</summary>\n</task-notification>',
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    expect(state.mirror.activeSubagents.get('tu_lost')?.status).toBe('running')
    // Feed a TASKS_SNAPSHOT with isBackgrounded:true to set isAsync (the
    // notification no longer stamps isAsync — the snapshot is the authority).
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_lost', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_lost')?.isAsync).toBe(true)

    state = reduceSessionState(state, { type: 'MESSAGE', message: notification })
    const record = state.mirror.activeSubagents.get('tu_lost')
    expect(record?.status).toBe('done')
    expect(record?.endedAt).toBe(9_000)
    expect(record?.isAsync).toBe(true)
    expect(record?.result?.content).toBe('recovered')
  })

  it('does not misfire the ack sniff on a sync result that merely mentions the phrase', () => {
    // The ack regex is anchored to the START of the content and the exact ack
    // phrase, so a synchronous subagent whose real tool_result text contains
    // "async agent launched" mid-sentence must NOT be mistaken for a launch
    // ack (which would strand it on 'background' forever with no result).
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sync', name: 'Agent', input: { description: 'investigate' } }],
      },
    } as unknown as SdkMessage
    const realResult: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_sync', content: 'I found that the async agent launched at 14:32 and completed.' }],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: realResult })
    const record = state.mirror.activeSubagents.get('tu_sync')
    // Not mistaken for an ack → real completion, done with the real result.
    expect(record?.status).toBe('done')
    expect(record?.result?.content).toBe('I found that the async agent launched at 14:32 and completed.')
  })

  it('sweeps a still-background subagent to pending at turn end (not interrupted)', () => {
    // The SDK's background-task completion signal (task_notification) is not
    // reliably emitted for Agent-launched background subagents in all
    // environments, and even when emitted it often arrives AFTER the parent
    // turn ended. A 'background' record that is still mid-flight at the
    // parent's result frame must NOT be marked 'interrupted' — that would
    // conflate "turn ended, completion pending" with "user interrupted", and
    // the completion branch (which excludes 'interrupted') would silently drop
    // the real completion. It flips to 'pending' instead: still in the running
    // set (`getRunningSubagents` includes 'pending'), so the bar keeps the
    // bubble mounted in its Waiting state with the row muted, and the
    // completion branch still accepts it once the signal finally lands.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_bg', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: 2_000,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_bg', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_bg')?.status).toBe('background')
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    // Swept to 'pending' (still in the running set, but NOT interrupted).
    expect(state.mirror.activeSubagents.get('tu_bg')?.status).toBe('pending')
  })

  it('a late task_notification flips a pending (swept) background subagent to done', () => {
    // The core race this fixes: an async subagent outlives the parent turn,
    // so the result frame sweeps background -> pending BEFORE the completion
    // signal arrives. The task_notification lands later (possibly turns
    // later) and must still flip pending -> done with the real output —
    // previously the sweep left the record 'interrupted' and the completion
    // branch dropped the signal, leaving a successfully-finished subagent
    // stuck on a wrong error state.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_late', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_late', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: 2_000,
    } as unknown as SdkMessage
    const lateNotification: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-late',
      task_id: 't-late',
      tool_use_id: 'tu_late',
      status: 'completed',
      summary: 'finished in the background',
      output_file: '/tmp/x',
      receivedAt: 30_000,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // Feed a TASKS_SNAPSHOT with isBackgrounded:true so the snapshot (not the
    // notification) sets isAsync — the notification no longer stamps isAsync.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-late', toolUseId: 'tu_late', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_late')?.isAsync).toBe(true)
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    expect(state.mirror.activeSubagents.get('tu_late')?.status).toBe('pending')
    // The completion signal arrives well after the parent turn ended.
    state = reduceSessionState(state, { type: 'MESSAGE', message: lateNotification })
    const record = state.mirror.activeSubagents.get('tu_late')
    expect(record?.status).toBe('done')
    expect(record?.endedAt).toBe(30_000)
    expect(record?.isAsync).toBe(true)
    expect(record?.result?.content).toBe('finished in the background')
    expect(record?.result?.isError).toBe(false)
  })

  it('a late real completed overrides a synthesized stopped (interrupted) record', () => {
    // The server watcher's maxMs backstop can synthesize a 'stopped'
    // task_notification (status !== 'completed') that flips a still-running
    // background subagent to 'interrupted'. A later REAL completion must
    // override that false stop — otherwise the synthesized 'interrupted'
    // poisons the record permanently (the whole point of accepting
    // 'interrupted' in the completion branch). 'dismissed' stays excluded
    // (an explicit user dismiss is a deliberate terminal state).
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_ovr', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_ovr', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const synthesizedStop: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-stop',
      task_id: 't-ovr',
      tool_use_id: 'tu_ovr',
      status: 'stopped',
      summary: '',
      output_file: '',
      receivedAt: 20_000,
    } as unknown as SdkMessage
    const realCompletion: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-real',
      task_id: 't-ovr',
      tool_use_id: 'tu_ovr',
      status: 'completed',
      summary: 'actually finished',
      output_file: '',
      receivedAt: 30_000,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // The watcher's backstop synthesizes a stop while the subagent is still
    // running (background). The record flips to 'interrupted'.
    state = reduceSessionState(state, { type: 'MESSAGE', message: synthesizedStop })
    expect(state.mirror.activeSubagents.get('tu_ovr')?.status).toBe('interrupted')
    // The real completion arrives later — it MUST override the false stop.
    state = reduceSessionState(state, { type: 'MESSAGE', message: realCompletion })
    const record = state.mirror.activeSubagents.get('tu_ovr')
    expect(record?.status).toBe('done')
    expect(record?.endedAt).toBe(30_000)
    expect(record?.result?.content).toBe('actually finished')
    expect(record?.result?.isError).toBe(false)
  })

  it('a non-end_turn terminal completion (stop_sequence) flips background to done, NOT interrupted', () => {
    // Regression: the server watcher (subagent-watcher.ts) used to map any
    // non-end_turn terminal stop_reason to status:'stopped', which the
    // reducer treated as an error (interrupted → exclamation icon). A
    // subagent that finished via stop_sequence / max_turns / max_tokens is
    // a NORMAL completion (it returned output), so the watcher now maps
    // every terminal stop_reason to 'completed'. This test pins the
    // end-to-end wire shape: a task_notification carrying status:'completed'
    // (the watcher's new output for stop_sequence) must flip background →
    // done with the real output, never interrupted.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-seq',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_seq', name: 'Agent', input: { description: 'do work', run_in_background: true } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-seq',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_seq', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const completion: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-seq',
      task_id: 't-seq',
      tool_use_id: 'tu_seq',
      status: 'completed', // stop_sequence is now 'completed', not 'stopped'
      summary: 'here is my result',
      output_file: '',
      receivedAt: 5_000,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-seq', toolUseId: 'tu_seq', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_seq')?.status).toBe('background')
    state = reduceSessionState(state, { type: 'MESSAGE', message: completion })
    const record = state.mirror.activeSubagents.get('tu_seq')
    expect(record?.status).toBe('done')
    expect(record?.result?.content).toBe('here is my result')
    expect(record?.result?.isError).toBe(false)
  })

  it('DISMISS_SUBAGENT flips a pending record to dismissed and ignores late completion', () => {
    // The Waiting bubble's dismiss affordance lets the user give up on
    // tracking a pending background subagent. It must flip pending ->
    // 'dismissed' (a distinct status, NOT 'interrupted', so the inline card
    // renders neutral instead of a false error) and a later task_notification
    // must NOT override it (the completion branch excludes 'dismissed') — the
    // user explicitly stopped tracking.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_dis', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_dis', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: 2_000,
    } as unknown as SdkMessage
    const lateNotification: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-late',
      task_id: 't-dis',
      tool_use_id: 'tu_dis',
      status: 'completed',
      summary: 'finished after dismiss',
      output_file: '/tmp/x',
      receivedAt: 30_000,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-dis', toolUseId: 'tu_dis', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    expect(state.mirror.activeSubagents.get('tu_dis')?.status).toBe('pending')
    // Dismiss -> 'dismissed' (a distinct status, NOT 'interrupted', so the
    // inline card renders neutral instead of a false error).
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_dis' })
    expect(state.mirror.activeSubagents.get('tu_dis')?.status).toBe('dismissed')
    // Late completion is ignored (dismissed is excluded from the completion
    // branch, like interrupted).
    state = reduceSessionState(state, { type: 'MESSAGE', message: lateNotification })
    expect(state.mirror.activeSubagents.get('tu_dis')?.status).toBe('dismissed')
    // Dismissing a non-pending record is a no-op (identity-stable).
    const before = state
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_dis' })
    expect(state).toBe(before)
    // Dismissing an unknown id is a no-op.
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'nope' })
    expect(state).toBe(before)
  })

  it('DISMISS_SUBAGENT also works for running and background subagents', () => {
    // Dismiss is not limited to `pending` — sync (running) and async
    // (background) subagents can be dismissed from the overlay's × too.
    // For sync the tool_result merge later overwrites to done/interrupted;
    // for async the completion branch excludes dismissed (permanent).
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sync', name: 'Agent', input: { description: 'sync work' } }],
      },
    } as unknown as SdkMessage
    const toolUse2: SdkMessage = {
      type: 'assistant',
      uuid: 'a-2',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_async', name: 'Agent', input: { description: 'async work', run_in_background: true } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_async', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    // Sync subagent: running (no tool_result yet).
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    expect(state.mirror.activeSubagents.get('tu_sync')?.status).toBe('running')
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_sync' })
    expect(state.mirror.activeSubagents.get('tu_sync')?.status).toBe('dismissed')

    // Async subagent: background (TASKS_SNAPSHOT flips running→background).
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse2 })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-async', toolUseId: 'tu_async', description: 'async work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_async')?.status).toBe('background')
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_async' })
    expect(state.mirror.activeSubagents.get('tu_async')?.status).toBe('dismissed')

    // Dismissing an already-settled (done) record is a no-op.
    const before = state
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_sync' })
    expect(state).toBe(before)
  })

  it('DISMISS_SUBAGENT records the id on intent.dismissedSubagents', () => {
    const toolUse: SdkMessage = {
      type: 'assistant', uuid: 'a-1', receivedAt: 0,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_i', name: 'Agent', input: { description: 'w' } }] },
    } as unknown as SdkMessage
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_i' })
    expect(state.mirror.activeSubagents.get('tu_i')?.status).toBe('dismissed')
    expect(state.intent.dismissedSubagents.has('tu_i')).toBe(true)
  })

  it('a dismissed async subagent stays dismissed after refresh-style rebuild + reapply', () => {
    const toolUse: SdkMessage = {
      type: 'assistant', uuid: 'a-1', receivedAt: 0,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_dis', name: 'Agent', input: { description: 'do work' } }] },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user', uuid: 'u-1', parent_tool_use_id: null, receivedAt: 1_000,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_dis', content: 'Async agent launched successfully' }] },
    } as unknown as SdkMessage
    const result: SdkMessage = { type: 'result', subtype: 'success', uuid: 'r-1', receivedAt: 2_000 } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_dis', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    expect(state.mirror.activeSubagents.get('tu_dis')?.status).toBe('pending')

    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_dis' })
    expect(state.intent.dismissedSubagents.has('tu_dis')).toBe(true)

    // Refresh simulation (mirrors SessionStore constructor): fresh mirror,
    // seed the cached transcript, rebuild indexes, re-apply persisted dismiss.
    const fresh = createInitialSessionState('s1')
    const seededMirror: ServerMirror = {
      ...fresh.mirror,
      messages: state.mirror.messages,
      items: state.mirror.items,
      replayReady: true,
    }
    const seeded: SessionState = {
      sessionId: 's1',
      mirror: seededMirror,
      intent: { ...fresh.intent, dismissedSubagents: state.intent.dismissedSubagents },
    }
    const rebuilt = reapplyDismissed(rebuildIndexesFromMessages(seeded, seededMirror.messages))
    expect(rebuilt.mirror.activeSubagents.get('tu_dis')?.status).toBe('dismissed')
  })

  it('reapplyDismissed prunes ids for absent records', () => {
    // Two dismissed in-flight records, then a /clear-style empty mirror: the
    // ids must be pruned from intent (nothing to dismiss against).
    const toolUseA: SdkMessage = {
      type: 'assistant', uuid: 'a-1', receivedAt: 0,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_a', name: 'Agent', input: { description: 'a' } }] },
    } as unknown as SdkMessage
    const toolUseB: SdkMessage = {
      type: 'assistant', uuid: 'a-2', receivedAt: 0,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_b', name: 'Agent', input: { description: 'b' } }] },
    } as unknown as SdkMessage
    let state = createInitialSessionState('s1')
    for (const m of [toolUseA, toolUseB]) state = reduceSessionState(state, { type: 'MESSAGE', message: m })
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_a' })
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_b' })
    expect(state.intent.dismissedSubagents.size).toBe(2)

    const cleared = createInitialSessionState('s1')
    const seeded: SessionState = {
      sessionId: 's1',
      mirror: cleared.mirror,
      intent: { ...cleared.intent, dismissedSubagents: state.intent.dismissedSubagents },
    }
    const reapplied = reapplyDismissed(seeded)
    expect(reapplied.intent.dismissedSubagents.size).toBe(0)
  })

  it('reapplyDismissed is idempotent', () => {
    const toolUse: SdkMessage = {
      type: 'assistant', uuid: 'a-1', receivedAt: 0,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_dis', name: 'Agent', input: { description: 'w' } }] },
    } as unknown as SdkMessage
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_dis' })

    const fresh = createInitialSessionState('s1')
    const seededMirror: ServerMirror = {
      ...fresh.mirror,
      messages: state.mirror.messages,
      items: state.mirror.items,
      replayReady: true,
    }
    const seeded: SessionState = {
      sessionId: 's1',
      mirror: seededMirror,
      intent: { ...fresh.intent, dismissedSubagents: state.intent.dismissedSubagents },
    }
    const once = reapplyDismissed(rebuildIndexesFromMessages(seeded, seededMirror.messages))
    expect(once.mirror.activeSubagents.get('tu_dis')?.status).toBe('dismissed')
    const twice = reapplyDismissed(once)
    expect(twice).toBe(once)
  })

  it('REPLAY re-applies the turn-end sweep (running -> interrupted) on hydration (D2-B)', () => {
    // D2-B: the launch-ack tool_result is skipped, so the record stays
    // 'running' during replay. The result frame's sweep flips running→
    // interrupted. A post-replay TASKS_SNAPSHOT with isBackgrounded:true
    // flips it back to 'background' (rescue: interrupted is accepted).
    // The old test expected 'pending' (ack→background→sweep→pending); now
    // the ack no longer flips, so the sweep produces 'interrupted'.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_replay', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_replay', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: 2_000,
    } as unknown as SdkMessage

    // Hydrate straight from a replay of the full turn (no live applyMessage).
    const state0 = reduceSessionState(createInitialSessionState('s1'), {
      type: 'REPLAY_REPLACE',
      messages: [toolUse, ack, result],
      permissions: [],
    })
    // D2-B: ack skipped → 'running'; sweep flips to 'interrupted'.
    expect(state0.mirror.activeSubagents.get('tu_replay')?.status).toBe('interrupted')
    // TASKS_SNAPSHOT (isBackgrounded) rescues interrupted → background.
    const state = reduceSessionState(state0, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_replay', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_replay')?.status).toBe('background')
  })

  it('post-replay sweep flips running→interrupted; TASKS_SNAPSHOT rescues to background', () => {
    // D2-B: the launch-ack tool_result is skipped, so the record stays
    // 'running'. The post-replay sweep flips running→interrupted.
    // A post-replay TASKS_SNAPSHOT (isBackgrounded) rescues 'interrupted'
    // → 'background' via the rescueSettled path.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      restoredFromDisk: true,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_nores', name: 'Agent', input: { description: 'do work', run_in_background: true } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      restoredFromDisk: true,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_nores', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    // NO result frame — simulates a disk-loaded replay.
    const state0 = reduceSessionState(createInitialSessionState('s1'), {
      type: 'REPLAY_REPLACE',
      messages: [toolUse, ack],
      permissions: [],
    })
    // D2-B: ack skipped, record stays 'running'; post-replay sweep flips
    // running → interrupted (no TASKS_SNAPSHOT in the bare replay).
    expect(state0.mirror.activeSubagents.get('tu_nores')?.status).toBe('interrupted')

    // TASKS_SNAPSHOT (isBackgrounded) rescues interrupted → background
    // via the rescueSettled path in TASKS_SNAPSHOT handling.
    const state = reduceSessionState(state0, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_nores', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_nores')?.status).toBe('background')
  })

  it('does not sweep a live-memory replay while a sync subagent is still running', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'assistant', uuid: 'cached', receivedAt: Date.now() - 1_000,
        message: { role: 'assistant', content: [{ type: 'text', text: 'cached' }] },
      } as unknown as SdkMessage,
    })
    const liveStart = {
      type: 'assistant', uuid: 'sync-live', receivedAt: Date.now(),
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use', id: 'tu_sync_live', name: 'Agent',
          input: { description: 'still running', run_in_background: false },
        }],
      },
    } as unknown as SdkMessage

    state = reduceSessionState(state, {
      type: 'REPLAY_REPLACE', messages: [liveStart], permissions: [],
    })

    expect(state.mirror.activeSubagents.get('tu_sync_live')?.status).toBe('running')
  })

  it('does not sweep a fresh live-memory replay while a sync subagent is still running', () => {
    const liveStart = {
      type: 'assistant', uuid: 'sync-live', receivedAt: Date.now(),
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use', id: 'tu_sync_live', name: 'Agent',
          input: { description: 'still running', run_in_background: false },
        }],
      },
    } as unknown as SdkMessage
    const state = reduceSessionState(createInitialSessionState('s1'), {
      type: 'REPLAY_REPLACE', messages: [liveStart], permissions: [],
    })
    expect(state.mirror.activeSubagents.get('tu_sync_live')?.status).toBe('running')
  })

  it('still sweeps an orphaned sync subagent restored from disk', () => {
    const diskStart = {
      type: 'assistant', uuid: 'sync-disk', restoredFromDisk: true,
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use', id: 'tu_sync_disk', name: 'Agent',
          input: { description: 'orphaned', run_in_background: false },
        }],
      },
    } as unknown as SdkMessage
    const state = reduceSessionState(createInitialSessionState('s1'), {
      type: 'REPLAY_REPLACE', messages: [diskStart], permissions: [],
    })
    expect(state.mirror.activeSubagents.get('tu_sync_disk')?.status).toBe('interrupted')
  })

  it('stale-pending safety net flips a stranded pending record to interrupted', () => {
    // If the server watcher that would synthesize a background subagent's
    // completion is lost (server restart cleared the in-memory watcher map,
    // the SDK's resume replay didn't re-include the launch ack, …) the record
    // strands at `pending` forever. The sweep's stale-pending safety net flips
    // such a record to `interrupted` once its last child-frame activity is
    // older than PENDING_TIMEOUT_MS (30 min), so the WorkingBubble row clears.
    // A late real completion still overrides (the completion branch accepts
    // 'interrupted').
    const recent = Date.now()
    const stale = recent - 31 * 60 * 1000 // 31 min ago — just past the 30-min threshold
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: stale - 2_000,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_stale', name: 'Agent', input: { description: 'do work', run_in_background: true } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: stale - 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_stale', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: stale,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack flips running→background via a TASKS_SNAPSHOT. This scenario
    // models a LOST watcher, so the live task record is then cleared (an empty
    // snapshot) — tasks are in-memory only server-side, so a server restart /
    // dropped watcher leaves NO live task record for this toolUseId. Only with
    // the record gone does the stale-pending net fire (a still-present record
    // means the watcher is alive and the net must defer to it — see the
    // companion "server-watcher-alive guard" test).
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-stale', toolUseId: 'tu_stale', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks: [] })
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    // After the result frame: background → pending (sweep). The record's
    // lastActivity (endedAt) is `stale` (31 min ago) AND no live task record
    // guards it, so the safety net flips pending → interrupted on the SAME
    // sweep.
    expect(state.mirror.activeSubagents.get('tu_stale')?.status).toBe('interrupted')

    // A fresh (recent) pending record is NOT false-stopped.
    const freshToolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-2',
      receivedAt: recent - 2_000,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_fresh', name: 'Agent', input: { description: 'do work', run_in_background: true } }],
      },
    } as unknown as SdkMessage
    const freshAck: SdkMessage = {
      type: 'user',
      uuid: 'u-2',
      parent_tool_use_id: null,
      receivedAt: recent - 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_fresh', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const freshResult: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-2',
      receivedAt: recent,
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message: freshToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: freshAck })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-fresh', toolUseId: 'tu_fresh', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'MESSAGE', message: freshResult })
    expect(state.mirror.activeSubagents.get('tu_fresh')?.status).toBe('pending')
  })

  it('server-watcher-alive guard: a STALE pending record is NOT swept while a live background task still tracks it', () => {
    // The 30-min stale-pending net exists only for a LOST server watcher. If a
    // live (non-terminal, backgrounded) task record still carries the
    // subagent's toolUseId, the server watcher is provably still polling its
    // transcript, so the net must defer to it — otherwise a legitimately long
    // (>30 min) background subagent flaps pending→interrupted and then flips
    // back to done when the watcher's real completion lands, a visible bounce.
    const recent = Date.now()
    const stale = recent - 45 * 60 * 1000 // 45 min ago — well past the 30-min net
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: stale - 2_000,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_long', name: 'Agent', input: { description: 'long job', run_in_background: true } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: stale - 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_long', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: stale,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // The server watcher is ALIVE: it keeps a running, backgrounded task
    // record for the subagent's whole lifetime, and that flows into
    // mirror.tasks. Even though the record's lastActivity is 45 min stale,
    // the live task record must protect it from the net.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-long', toolUseId: 'tu_long', description: 'long job', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    // Guarded: stays pending (waiting on the live watcher), NOT interrupted.
    expect(state.mirror.activeSubagents.get('tu_long')?.status).toBe('pending')
  })

  it('settleStaleLiveSubagents interrupts a rebuilt stranded background/pending row (hydrate path)', () => {
    // LS/IDB hydrate rebuilds indexes from cache. A stranded `background` /
    // `pending` row (async agent whose completion signal is gone) must not
    // come back to life with its historical startedAt — SubagentSwarm would
    // paint 14h/38h onto the pill. `running` is deliberately NOT settled here
    // (a sync tool_result still has to merge — see the helper's doc).
    const stale = Date.now() - 38 * 60 * 60 * 1000
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-old',
      receivedAt: stale,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_old', name: 'Agent', input: { description: 'old work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-old',
      parent_tool_use_id: null,
      receivedAt: stale + 10,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_old', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage

    const fresh = createInitialSessionState('s1')
    const seeded: SessionState = {
      sessionId: 's1',
      mirror: { ...fresh.mirror, messages: [toolUse, ack], replayReady: true },
      intent: fresh.intent,
    }
    let rebuilt = rebuildIndexesFromMessages(seeded, [toolUse, ack])
    expect(rebuilt.mirror.activeSubagents.get('tu_old')?.status).toBe('running')
    // Promote to background the way a live non-terminal snapshot would have.
    rebuilt = reduceSessionState(rebuilt, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 't-old', toolUseId: 'tu_old', description: 'old work',
        status: 'running', isBackgrounded: true, updatedAt: 0,
      } as TaskRecordUi],
    })
    expect(rebuilt.mirror.activeSubagents.get('tu_old')?.status).toBe('background')

    const settled = settleStaleLiveSubagents(rebuilt.mirror)
    expect(settled.activeSubagents.get('tu_old')?.status).toBe('interrupted')
  })

  it('settleStaleLiveSubagents leaves a stale `running` record alone (sync tool_result must still merge)', () => {
    const stale = Date.now() - 35 * 60 * 1000
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-sync',
      receivedAt: stale,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sync_wait', name: 'Agent', input: { description: 'long bash' } }],
      },
    } as unknown as SdkMessage
    const state = reduceSessionState(createInitialSessionState('s1'), { type: 'MESSAGE', message: toolUse })
    const settled = settleStaleLiveSubagents(state.mirror)
    expect(settled.activeSubagents.get('tu_sync_wait')?.status).toBe('running')
    expect(settled).toBe(state.mirror)
  })

  it('settleStaleLiveSubagents keeps a fresh tail record (live in-flight tool survives hydrate)', () => {
    const recent = Date.now() - 5_000
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-new',
      receivedAt: recent,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_new', name: 'Agent', input: { description: 'just started' } }],
      },
    } as unknown as SdkMessage
    const state = reduceSessionState(createInitialSessionState('s1'), { type: 'MESSAGE', message: toolUse })
    const settled = settleStaleLiveSubagents(state.mirror)
    expect(settled.activeSubagents.get('tu_new')?.status).toBe('running')
    // Identity-stable when nothing was stale.
    expect(settled).toBe(state.mirror)
  })

  it('evictMessages prunes activeSubagents whose owner frame was retracted', () => {
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-evict',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_evict', name: 'Agent', input: { description: 'gone' } }],
      },
    } as unknown as SdkMessage
    let state = reduceSessionState(createInitialSessionState('s1'), { type: 'MESSAGE', message: toolUse })
    expect(state.mirror.activeSubagents.has('tu_evict')).toBe(true)

    state = reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: ['a-evict'] })
    expect(state.mirror.activeSubagents.has('tu_evict')).toBe(false)
  })

  it('front-trim keeps an in-flight subagent even when its tool_use frame is trimmed away', () => {
    // A busy tab can trim past an Agent's tool_use while the subagent is still
    // running. Dropping the record would hide live work from the WorkingBubble
    // pill / Waiting gate mid-flight.
    const agentUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-agent-old',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_keep', name: 'Agent', input: { description: 'still going' } }],
      },
    } as unknown as SdkMessage
    let state = reduceSessionState(createInitialSessionState('s1'), { type: 'MESSAGE', message: agentUse })
    // Promote to background so it is unmistakably in-flight.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{
        taskId: 't-keep', toolUseId: 'tu_keep', description: 'still going',
        status: 'running', isBackgrounded: true, updatedAt: 0,
      } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_keep')?.status).toBe('background')

    // Pad past MEMORY_ITEM_CAP + MEMORY_TRIM_SLACK with trim-boundary frames
    // AFTER the agent, so the cut lands on (or before) the agent frame.
    let padded = state
    for (let i = 0; i < 1300; i++) {
      padded = reduceSessionState(padded, {
        type: 'MESSAGE',
        message: {
          type: 'assistant',
          uuid: `pad-${i}`,
          receivedAt: i + 1,
          message: { role: 'assistant', content: [{ type: 'text', text: `pad ${i}` }] },
          parent_tool_use_id: null,
        } as unknown as SdkMessage,
      })
    }
    // The agent's own frame is gone from items (front-trimmed) …
    expect(padded.mirror.items.some((it) => it.id === 'a-agent-old')).toBe(false)
    // … but the live record survives.
    expect(padded.mirror.activeSubagents.get('tu_keep')?.status).toBe('background')
  })

  it('WINDOW_PAGE at:head does NOT sweep live in-flight tools via historical result frames', () => {
    // Regression: the turn-end sweep must NOT run on the prepend/loadOlder
    // path. prependMessages starts from the LIVE mirror (which holds the
    // active turn's running tools) and calls rebuildIndexesFromMessages on the
    // prepended OLDER batch. If a swept result frame there iterated the live
    // maps, an active turn's running tool would flip to 'error' and a
    // background subagent to 'pending' mid-turn. The sweep lives in
    // applyMessage only (which prepend never calls).
    const liveToolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-live',
      receivedAt: 5_000,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_live', name: 'Bash', input: { command: 'echo hi' } }],
      },
    } as unknown as SdkMessage
    // An OLDER turn's result frame, prepended via a head page.
    const oldResult: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-old',
      receivedAt: 1_000,
      num_turns: 1,
      result: 'done',
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    // Seed the tail: live tool_use at seq 1 (seeds toolStatus['tu_live'] = 'running').
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 2,
      messages: [{ seq: 1, msg: liveToolUse }],
      hasMore: false,
      tombstones: [],
    })
    expect(state.mirror.toolStatus.get('tu_live')).toBe('running')
    // User scrolls up: a head page prepends an older result frame at seq 0.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE',
      at: 'head',
      generation: 0,
      headSeq: 2,
      messages: [{ seq: 0, msg: oldResult }],
      hasMore: false,
      tombstones: [],
    })
    // The live tool must NOT have been swept to 'error' by the old result frame.
    expect(state.mirror.toolStatus.get('tu_live')).toBe('running')
  })

  it('does NOT sweep a background subagent that already completed via task_notification', () => {
    // If the completion signal DID arrive during the turn, the record is
    // already 'done' (with its result captured). The turn-end sweep must
    // not downgrade it to 'interrupted'.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-1',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_done', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 1_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_done', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const notification: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'sys-1',
      task_id: 't-1',
      tool_use_id: 'tu_done',
      status: 'completed',
      summary: 'done',
      output_file: '/tmp/x',
      receivedAt: 1_500,
    } as unknown as SdkMessage
    const result: SdkMessage = {
      type: 'result',
      subtype: 'success',
      uuid: 'r-1',
      receivedAt: 2_000,
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_done', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, { type: 'MESSAGE', message: notification })
    expect(state.mirror.activeSubagents.get('tu_done')?.status).toBe('done')
    state = reduceSessionState(state, { type: 'MESSAGE', message: result })
    expect(state.mirror.activeSubagents.get('tu_done')?.status).toBe('done')
  })

  it('keeps the sync tool_result as result when it lands after child text', () => {
    // Synchronous subagent: child text frames stream first, then the Agent
    // tool_result (the canonical output) lands last. The merge branch must
    // re-override `result` so the child's intermediate text doesn't replace
    // the tool_result — guards the sync path against the async-ack override.
    const syncToolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-sync',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sync', name: 'Agent', input: { description: 'do work', run_in_background: false } }],
      },
    } as unknown as SdkMessage
    const childFrame: SdkMessage = {
      type: 'assistant',
      uuid: 'c-1',
      parent_tool_use_id: 'tu_sync',
      receivedAt: 1_000,
      message: { role: 'assistant', content: [{ type: 'text', text: 'intermediate musing' }] },
    } as unknown as SdkMessage
    const agentResult: SdkMessage = {
      type: 'user',
      uuid: 'u-1',
      parent_tool_use_id: null,
      receivedAt: 2_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_sync', content: 'final summary' }],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: syncToolUse })
    // isAsync starts undefined — only TASKS_SNAPSHOT can set it.
    expect(state.mirror.activeSubagents.get('tu_sync')?.isAsync).toBeUndefined()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childFrame })
    // Child text captured mid-flight.
    expect(state.mirror.activeSubagents.get('tu_sync')?.result?.content)
      .toEqual([{ type: 'text', text: 'intermediate musing' }])

    // Tool_result lands last and wins.
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentResult })
    expect(state.mirror.activeSubagents.get('tu_sync')?.result?.content).toBe('final summary')
    expect(state.mirror.activeSubagents.get('tu_sync')?.status).toBe('done')
    // Sync: isAsync stays undefined — TASKS_SNAPSHOT is the sole authority
    // and none was fed.
    expect(state.mirror.activeSubagents.get('tu_sync')?.isAsync).toBeUndefined()
  })

  it('TASKS_SNAPSHOT sets isAsync while child frames advance endedAt', () => {
    // No run_in_background flag on the input — isAsync starts undefined.
    // The ack (tool_result) lands first, then a TASKS_SNAPSHOT flips
    // running→background + isAsync:true, then a child frame arrives and
    // advances endedAt. isAsync is the snapshot's sole authority.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-async',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_async', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const ack: SdkMessage = {
      type: 'user',
      uuid: 'u-async',
      parent_tool_use_id: null,
      receivedAt: 10,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_async', content: 'Async agent launched successfully' }],
      },
    } as unknown as SdkMessage
    const child: SdkMessage = {
      type: 'assistant',
      uuid: 'c-async',
      parent_tool_use_id: 'tu_async',
      receivedAt: 5_000,
      message: { role: 'assistant', content: [{ type: 'text', text: 'real output' }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    expect(state.mirror.activeSubagents.get('tu_async')?.isAsync).toBeUndefined()
    state = reduceSessionState(state, { type: 'MESSAGE', message: ack })
    // D2-B: ack skipped; TASKS_SNAPSHOT flips running→background + isAsync.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-async', toolUseId: 'tu_async', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    expect(state.mirror.activeSubagents.get('tu_async')?.status).toBe('background')
    state = reduceSessionState(state, { type: 'MESSAGE', message: child })
    // isAsync was already set by the TASKS_SNAPSHOT above; child only
    // advances endedAt. Verify the snapshot's value persisted.
    expect(state.mirror.activeSubagents.get('tu_async')?.isAsync).toBe(true)
    expect(state.mirror.activeSubagents.get('tu_async')?.endedAt).toBe(5_000)
  })

  it('does not mislabel a sync subagent as async when child text sets result', () => {
    // Guard: child frames no longer infer isAsync at all — TASKS_SNAPSHOT
    // is the sole authority. Multiple child frames for a running sync
    // subagent must never flip isAsync.
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-sync2',
      receivedAt: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sync2', name: 'Agent', input: { description: 'do work' } }],
      },
    } as unknown as SdkMessage
    const childA: SdkMessage = {
      type: 'assistant',
      uuid: 'c-a',
      parent_tool_use_id: 'tu_sync2',
      receivedAt: 1_000,
      message: { role: 'assistant', content: [{ type: 'text', text: 'first musing' }] },
    } as unknown as SdkMessage
    const childB: SdkMessage = {
      type: 'assistant',
      uuid: 'c-b',
      parent_tool_use_id: 'tu_sync2',
      receivedAt: 2_000,
      message: { role: 'assistant', content: [{ type: 'text', text: 'second musing' }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childA })
    // First child set `result` (text capture) but isAsync must NOT flip.
    expect(state.mirror.activeSubagents.get('tu_sync2')?.result?.content)
      .toEqual([{ type: 'text', text: 'first musing' }])
    expect(state.mirror.activeSubagents.get('tu_sync2')?.isAsync).toBeUndefined()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childB })
    // Second child — still no ack, still not async. This is the regression
    // point: `result` is non-null from childA, but status is still running.
    expect(state.mirror.activeSubagents.get('tu_sync2')?.isAsync).toBeUndefined()
    expect(state.mirror.activeSubagents.get('tu_sync2')?.status).toBe('running')
  })
})

describe('reducer: subagent childToolCalls index (方案B)', () => {
  // Seed a live subagent, then drive its internal tool_use / tool_result
  // child frames (parent_tool_use_id === the subagent id) and assert the
  // structured childToolCalls list SubagentCard renders from.
  const seedSubagent = (): SessionState => {
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-sa',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_sa', name: 'Explore', input: { description: 'analyze auth' } }],
      },
    } as unknown as SdkMessage
    return reduceSessionState(createInitialSessionState('s1'), { type: 'MESSAGE', message: toolUse })
  }

  // A child assistant frame INSIDE the subagent (parent = the subagent id)
  // carrying two internal tool_use blocks.
  const childToolUse: SdkMessage = {
    type: 'assistant',
    uuid: 'a-child',
    parent_tool_use_id: 'tu_sa',
    receivedAt: 2_000,
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'ls server/auth' } },
        { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: 'server/auth/middleware.ts' } },
      ],
    },
  } as unknown as SdkMessage

  it('appends internal tool_use blocks as running childToolCalls with an arg summary', () => {
    let state = seedSubagent()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    const calls = state.mirror.activeSubagents.get('tu_sa')?.childToolCalls
    expect(calls).toHaveLength(2)
    expect(calls?.[0]).toMatchObject({ toolUseId: 'tu_bash', toolName: 'Bash', argSummary: 'ls server/auth', status: 'running' })
    // Path args are shortened to their last two segments for the row preview.
    expect(calls?.[1]).toMatchObject({ toolUseId: 'tu_read', toolName: 'Read', argSummary: 'auth/middleware.ts', status: 'running' })
    // toolCount (the header number) still counts both.
    expect(state.mirror.activeSubagents.get('tu_sa')?.toolCount).toBe(2)
  })

  it('flips a child call to success + captures its result when the tool_result lands', () => {
    let state = seedSubagent()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    // The Bash tool_result — a user frame whose parent is the subagent id.
    const childResult: SdkMessage = {
      type: 'user',
      uuid: 'u-child',
      parent_tool_use_id: 'tu_sa',
      receivedAt: 3_000,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_bash', content: 'middleware.ts  session.ts' }],
      },
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message: childResult })
    const calls = state.mirror.activeSubagents.get('tu_sa')?.childToolCalls
    const bash = calls?.find((c) => c.toolUseId === 'tu_bash')
    const read = calls?.find((c) => c.toolUseId === 'tu_read')
    expect(bash?.status).toBe('success')
    expect(bash?.result?.content).toBe('middleware.ts  session.ts')
    expect(bash?.endedAt).toBe(3_000)
    // The unmatched Read call stays running.
    expect(read?.status).toBe('running')
  })

  it('flips a child call to error when its tool_result carries is_error', () => {
    let state = seedSubagent()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    const errResult: SdkMessage = {
      type: 'user',
      uuid: 'u-err',
      parent_tool_use_id: 'tu_sa',
      receivedAt: 3_500,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_read', content: 'ENOENT', is_error: true }],
      },
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message: errResult })
    const read = state.mirror.activeSubagents.get('tu_sa')?.childToolCalls?.find((c) => c.toolUseId === 'tu_read')
    expect(read?.status).toBe('error')
    expect(read?.result?.isError).toBe(true)
  })

  it('dedups a re-delivered child tool_use (replay) — no duplicate rows, existing status preserved', () => {
    let state = seedSubagent()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    // Settle the Bash call.
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'user', uuid: 'u-x', parent_tool_use_id: 'tu_sa', receivedAt: 3_000,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bash', content: 'ok' }] },
      } as unknown as SdkMessage,
    })
    // Re-deliver the SAME child tool_use frame (a replay / re-broadcast).
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    const calls = state.mirror.activeSubagents.get('tu_sa')?.childToolCalls
    expect(calls).toHaveLength(2) // not 4 — deduped by toolUseId
    // The settled Bash row keeps its success status, not reset to running.
    expect(calls?.find((c) => c.toolUseId === 'tu_bash')?.status).toBe('success')
  })

  it('turn-end sweep flips a still-running child call to error when a sync-orphan subagent settles', () => {
    let state = seedSubagent()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    // No tool_results land; the parent turn's result frame arrives → the sync
    // subagent is an orphan (running → interrupted), and its still-running
    // child calls must flip to error so the card doesn't spin forever.
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'result', subtype: 'success', uuid: 'r-sa' } as unknown as SdkMessage,
    })
    const record = state.mirror.activeSubagents.get('tu_sa')
    expect(record?.status).toBe('interrupted')
    expect(record?.childToolCalls?.every((c) => c.status === 'error')).toBe(true)
  })

  it('does NOT sweep child calls of a still-live background subagent at turn end', () => {
    let state = seedSubagent()
    state = reduceSessionState(state, { type: 'MESSAGE', message: childToolUse })
    // Mark the subagent backgrounded (still live after the turn) via a live
    // task snapshot — the sweep must move it to pending, NOT interrupt it, and
    // must leave its running child calls alone (a later tool_result flips them).
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-sa', toolUseId: 'tu_sa', description: 'analyze auth', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi],
    })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'result', subtype: 'success', uuid: 'r-sa2' } as unknown as SdkMessage,
    })
    const record = state.mirror.activeSubagents.get('tu_sa')
    expect(record?.status).toBe('pending')
    // Children left running — the async subagent is still working.
    expect(record?.childToolCalls?.every((c) => c.status === 'running')).toBe(true)
  })
})

describe('reducer: Workflow indexing', () => {
  // A Workflow tool_use on the MAIN thread. Realistic input shape: the SDK
  // WorkflowInput has no `meta` field — meta lives INSIDE the `script`
  // string as `export const meta = {…}`. The reducer's getWorkflowStarts
  // parses the script to recover name + declared phases.
  const workflowToolUse: SdkMessage = {
    type: 'assistant',
    uuid: 'a-wf',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'tu_workflow',
          name: 'Workflow',
          input: {
            script:
              "export const meta = { name: 'find-flaky-tests', description: 'Find flaky tests', phases: [{ title: 'Scan', detail: 'grep CI logs' }, { title: 'Fix', detail: 'one agent per flaky test' }] }\n" +
              'phase("Scan")\nagent("hi")\n',
          },
        },
      ],
    },
  } as unknown as SdkMessage

  // A child agent spawned by the Workflow — an assistant frame INSIDE the
  // Workflow's sidechain, so parent_tool_use_id = the Workflow's tool_use id.
  // Its input carries the `phase` tag the script assigned.
  const childAgentStart: SdkMessage = {
    type: 'assistant',
    uuid: 'a-child',
    parent_tool_use_id: 'tu_workflow',
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu_child1', name: 'Agent', input: { description: 'scan logs', phase: 'Scan' } },
        { type: 'tool_use', id: 'tu_child2', name: 'Task', input: { description: 'fix test', phase: 'Fix' } },
      ],
    },
  } as unknown as SdkMessage

  // A child's tool_result — lands in the Workflow's sidechain (parent =
  // Workflow id), tool_use_id = the child's id. Should flip that child to done.
  const childResult: SdkMessage = {
    type: 'user',
    uuid: 'u-child',
    parent_tool_use_id: 'tu_workflow',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu_child1', content: 'found 2 flaky' }],
    },
  } as unknown as SdkMessage

  // The Workflow's OWN tool_result — synthesized summary on the MAIN thread
  // (no parent_tool_use_id). Flips the Workflow record to done.
  const workflowResult: SdkMessage = {
    type: 'user',
    uuid: 'u-wf',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tu_workflow', content: 'workflow done' }],
    },
  } as unknown as SdkMessage

  const resultFrame: SdkMessage = {
    type: 'result',
    subtype: 'success',
    uuid: 'r-wf',
  } as unknown as SdkMessage

  it('seeds a Workflow record with parsed phases + label from meta', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf).toBeDefined()
    expect(wf?.status).toBe('running')
    expect(wf?.label).toBe('find-flaky-tests')
    expect(wf?.phases.map((p) => p.title)).toEqual(['Scan', 'Fix'])
    expect(wf?.phases[0].detail).toBe('grep CI logs')
    expect(wf?.childAgents).toEqual([])
  })

  it('indexes child agents with their phase tag (grouped under the Workflow)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childAgentStart })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf?.childAgents.length).toBe(2)
    const scan = wf?.childAgents.find((c) => c.toolUseId === 'tu_child1')
    const fix = wf?.childAgents.find((c) => c.toolUseId === 'tu_child2')
    expect(scan?.phase).toBe('Scan')
    expect(scan?.toolName).toBe('Agent')
    expect(scan?.status).toBe('running')
    expect(fix?.phase).toBe('Fix')
    expect(fix?.toolName).toBe('Task')
  })

  it('flips a child to done when its tool_result lands, and captures the result', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childAgentStart })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childResult })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    const child1 = wf?.childAgents.find((c) => c.toolUseId === 'tu_child1')
    const child2 = wf?.childAgents.find((c) => c.toolUseId === 'tu_child2')
    expect(child1?.status).toBe('done')
    expect(child1?.result?.content).toBe('found 2 flaky')
    expect(child2?.status).toBe('running') // other child untouched
  })

  it('flips the Workflow itself to done when its own tool_result lands (main thread)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowResult })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf?.status).toBe('done')
    expect(wf?.result?.content).toBe('workflow done')
  })

  it('keeps the completed Workflow record (with result + children) after the result frame', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childAgentStart })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childResult })
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowResult })

    state = reduceSessionState(state, { type: 'MESSAGE', message: resultFrame })

    // The record MUST survive so WorkflowCard renders the merged result and
    // the overlay stays reopenable — mirrors the subagent keep-on-complete rule.
    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf?.status).toBe('done')
    expect(wf?.result?.content).toBe('workflow done')
    expect(wf?.childAgents.length).toBe(2)
    expect(wf?.childAgents.find((c) => c.toolUseId === 'tu_child1')?.status).toBe('done')
  })

  it('flips a still-running Workflow + its running children to interrupted at the result frame', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childAgentStart })
    // No tool_results arrive — both the Workflow and child2 are still running.
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultFrame })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf?.status).toBe('interrupted')
    // child1 had no result either -> interrupted; child2 likewise.
    expect(wf?.childAgents.every((c) => c.status === 'interrupted')).toBe(true)
  })

  it('does NOT seed a generic toolStatus badge for the Workflow tool (it owns its card)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    // The Workflow tool_use id must be excluded from the generic toolStatus
    // map — same exclusion as Plan/Subagent/Question (they own their status).
    expect(state.mirror.toolStatus.has('tu_workflow')).toBe(false)
  })

  it('parses a remote WorkflowOutput from the tool_result and marks the record remote', () => {
    // A remote workflow returns sessionUrl immediately; work runs in a CCR
    // cloud session so no local sidechain children arrive. The card should
    // surface the sessionUrl + runId + scriptPath + remote flag.
    const remoteResult: SdkMessage = {
      type: 'user',
      uuid: 'u-wf-remote',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_workflow',
            content: JSON.stringify({
              status: 'remote_launched',
              taskType: 'remote_agent',
              workflowName: 'spec',
              runId: 'wf_abc',
              scriptPath: '/tmp/wf/spec.mjs',
              sessionUrl: 'https://claude.ai/s/xyz',
            }),
          },
        ],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: remoteResult })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf?.status).toBe('done')
    expect(wf?.remote).toBe(true)
    expect(wf?.taskType).toBe('remote_agent')
    expect(wf?.sessionUrl).toBe('https://claude.ai/s/xyz')
    expect(wf?.runId).toBe('wf_abc')
    expect(wf?.scriptPath).toBe('/tmp/wf/spec.mjs')
  })

  it('rescues a still-generic label with WorkflowOutput.workflowName at completion', () => {
    // A Workflow invoked by `name` (no inline script) seeds label as 'Workflow'
    // because there's no script to parse. At completion the WorkflowOutput
    // carries workflowName — the record should adopt it.
    const namedWorkflowUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-wf-named',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_named', name: 'Workflow', input: { name: 'spec' } },
        ],
      },
    } as unknown as SdkMessage
    const namedResult: SdkMessage = {
      type: 'user',
      uuid: 'u-wf-named',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_named',
            content: JSON.stringify({
              status: 'async_launched',
              taskType: 'local_workflow',
              workflowName: 'spec',
              runId: 'wf_1',
            }),
          },
        ],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: namedWorkflowUse })
    // input.name is used as the fallback, so label is 'spec' BEFORE the result
    // — but if the model emitted neither script meta nor input.name, the
    // rescue path is what matters. Here input.name already gives 'spec'.
    expect(state.mirror.activeWorkflows.get('tu_named')?.label).toBe('spec')

    state = reduceSessionState(state, { type: 'MESSAGE', message: namedResult })
    const wf = state.mirror.activeWorkflows.get('tu_named')
    expect(wf?.status).toBe('done')
    expect(wf?.remote).toBe(false)
    expect(wf?.taskType).toBe('local_workflow')
    expect(wf?.runId).toBe('wf_1')
    // label stays 'spec' (not overwritten, since it wasn't generic).
    expect(wf?.label).toBe('spec')
  })

  it('rescues a generic "Workflow" label to workflowName when no script/name was provided', () => {
    // No input.script, no input.name, no input.description → label is 'Workflow'.
    // The result's workflowName should rescue it.
    const bareUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-wf-bare',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_bare', name: 'Workflow', input: {} }],
      },
    } as unknown as SdkMessage
    const bareResult: SdkMessage = {
      type: 'user',
      uuid: 'u-wf-bare',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_bare',
            content: JSON.stringify({
              status: 'async_launched',
              taskType: 'local_workflow',
              workflowName: 'find-bugs',
            }),
          },
        ],
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: bareUse })
    expect(state.mirror.activeWorkflows.get('tu_bare')?.label).toBe('Workflow')

    state = reduceSessionState(state, { type: 'MESSAGE', message: bareResult })
    expect(state.mirror.activeWorkflows.get('tu_bare')?.label).toBe('find-bugs')
  })

  it('leaves the record intact when the tool_result is a plain summary (not WorkflowOutput JSON)', () => {
    // Many local workflows return a plain text summary, not a WorkflowOutput
    // payload. The remote/runId/scriptPath fields must stay undefined and the
    // record must still flip to done.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowToolUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: workflowResult })

    const wf = state.mirror.activeWorkflows.get('tu_workflow')
    expect(wf?.status).toBe('done')
    // remote is `false` (not undefined): the merge expression coerces to a
    // boolean false when parsedOut is null and there was no prior remote flag.
    expect(wf?.remote).toBe(false)
    expect(wf?.sessionUrl).toBeUndefined()
    expect(wf?.runId).toBeUndefined()
    // label stays the parsed script name (not rescued — nothing to rescue).
    expect(wf?.label).toBe('find-flaky-tests')
  })
})

// Note: the prior `reducer: recap dedup` block was deleted along with the
// synthetic-recap-message path. session.recap is now a top-level field on
// SessionInfo (broadcast via session-recap-update / session-update), not
// an entry in the items array — there's nothing for the reducer to dedup.

describe('reducer: ROLLBACK_OPTIMISTIC_USER_MESSAGE', () => {
  it('removes the optimistic placeholder when POST fails', () => {
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')
    expect(renderedItems(state).length).toBe(1)
    expect(state.intent.pendingPlaceholders.has('optimistic:abc')).toBe(true)

    state = reduceSessionState(state, {
      type: 'ROLLBACK_OPTIMISTIC_USER_MESSAGE',
      pendingId: 'optimistic:abc',
    })
    expect(renderedItems(state).length).toBe(0)
    expect(isEmpty(state.intent.pendingPlaceholders)).toBe(true)
  })

  it('is a no-op when the broadcast already cleared pendingUserMessageIds', () => {
    // Race: server broadcast arrives between the failed POST and the
    // catch block dispatching rollback. Rollback must not delete the
    // real message.
    let state = createInitialSessionState('s1')
    state = applyOptimistic(state, 'hello', 'optimistic:abc')
    state = applyServerEcho(state, 'hello', 'real-xyz')
    expect(isEmpty(state.intent.pendingPlaceholders)).toBe(true)
    expect(state.mirror.items[0].id).toBe('real-xyz')

    const before = state
    state = reduceSessionState(state, {
      type: 'ROLLBACK_OPTIMISTIC_USER_MESSAGE',
      pendingId: 'optimistic:abc',
    })
    expect(state).toBe(before)
    expect(state.mirror.items[0].id).toBe('real-xyz')
  })
})

describe('reducer: PERMISSION_RESOLVED → questionAnswers (AskUserQuestion)', () => {
  // Regression: the inline QuestionCard used to remain stuck on 'pending'
  // even after the user submitted answers via QuestionDialog, because
  // updateIndexes() only flips questionAnswers when a parsable
  // tool_result arrives via MESSAGE — but the SDK does not always echo
  // a follow-up tool_result through the Query stream after canUseTool
  // deny+message short-circuits. Decoding the JSON in PERMISSION_RESOLVED
  // closes that gap.
  function seedQuestion(state: ReturnType<typeof createInitialSessionState>, toolUseId: string) {
    const msg: SdkMessage = {
      type: 'assistant',
      uuid: `a-${toolUseId}`,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: toolUseId,
            name: 'AskUserQuestion',
            input: { questions: [{ question: 'OK?', options: [{ label: 'Yes' }] }] },
          },
        ],
      },
    } as unknown as SdkMessage
    return reduceSessionState(state, { type: 'MESSAGE', message: msg })
  }

  function seedPendingPermission(
    state: ReturnType<typeof createInitialSessionState>,
    pid: string,
    toolUseId: string,
  ): ReturnType<typeof createInitialSessionState> {
    const request: PermissionRequest = {
      kind: 'question',
      id: pid,
      toolName: 'AskUserQuestion',
      questions: [{ question: 'OK?', options: [{ label: 'Yes' }] }],
      toolUseID: toolUseId,
      createdAt: 0,
    }
    return reduceSessionState(state, { type: 'PERMISSION_REQUEST', request })
  }

  it('parses the JSON answers payload from decision.message into questionAnswers', () => {
    let state = createInitialSessionState('s1')
    state = seedQuestion(state, 'tu_q')
    expect(state.mirror.questionAnswers.get('tu_q')).toEqual([])

    state = seedPendingPermission(state, 'pid-1', 'tu_q')

    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: {
        behavior: 'deny',
        persisted: false,
        message: JSON.stringify({
          note: 'User answers from AskUserQuestion (...)',
          answers: [{ question: 'OK?', answer: 'Yes' }],
        }),
      },
    })
    expect(state.mirror.questionAnswers.get('tu_q')).toEqual([{ question: 'OK?', answer: 'Yes' }])
  })

  it('encodes a skipped question as answer: null and renders as skipped', () => {
    let state = createInitialSessionState('s1')
    state = seedQuestion(state, 'tu_q')
    state = seedPendingPermission(state, 'pid-1', 'tu_q')

    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: {
        behavior: 'deny',
        persisted: false,
        message: JSON.stringify({
          answers: [{ question: 'OK?', answer: null }],
        }),
      },
    })
    const entries = state.mirror.questionAnswers.get('tu_q')
    expect(entries).toEqual([{ question: 'OK?', answer: null }])
  })

  it('stores an explicit clarified sentinel from the resolution marker', () => {
    let state = createInitialSessionState('s1')
    state = seedQuestion(state, 'tu_q')
    state = seedPendingPermission(state, 'pid-1', 'tu_q')
    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: {
        behavior: 'deny', persisted: false,
        message: 'The user asked for more context.',
        questionResolution: 'clarified',
      },
    })
    expect(state.mirror.questionAnswers.get('tu_q')).toEqual([
      { question: '', answer: null, clarified: true },
    ])
  })

  it('leaves questionAnswers unchanged when the message is not parseable JSON', () => {
    // Plain-deny path (non-question tools): decision.message is a free-form
    // human-readable string, not JSON. Must not corrupt question state.
    let state = createInitialSessionState('s1')
    state = seedQuestion(state, 'tu_q')
    state = seedPendingPermission(state, 'pid-1', 'tu_q')
    const before = state.mirror.questionAnswers

    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: {
        behavior: 'deny',
        persisted: false,
        message: 'aborted',
      },
    })
    expect(state.mirror.questionAnswers).toBe(before)
  })

  it('does not touch questionAnswers when the toolUseId was never seeded as a question', () => {
    // Plain Bash deny: pidToToolUseId points at tu_bash but
    // questionAnswers has no entry for it — the parsing branch must
    // be gated on existing entry, otherwise an unrelated tool deny
    // could spuriously create one.
    let state = createInitialSessionState('s1')
    const bashRequest: PermissionRequest = {
      kind: 'permission',
      id: 'pid-bash',
      toolName: 'Bash',
      input: { command: 'rm -rf /' },
      toolUseID: 'tu_bash',
      createdAt: 0,
    }
    state = reduceSessionState(state, { type: 'PERMISSION_REQUEST', request: bashRequest })

    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-bash',
      decision: {
        behavior: 'deny',
        persisted: false,
        // Even if the message happened to look like JSON, we must not
        // touch questionAnswers — this is a regular tool deny.
        message: JSON.stringify({ answers: [{ question: 'X', answer: 'Y' }] }),
      },
    })
    expect(state.mirror.questionAnswers.has('tu_bash')).toBe(false)
  })
})

describe('reducer: permission state (write-only maps removed, behavior preserved)', () => {
  // Task 2: permissionDecisions and permissionPending were write-only —
  // written by PERMISSION_REQUEST / PERMISSION_RESOLVED but never read by
  // any component or selector. They are gone from the mirror. The permission
  // channel still drives pidToToolUseId cleanup, planStatus flips, and
  // questionAnswers updates exactly as before.

  function seedExitPlanMode(state: ReturnType<typeof createInitialSessionState>, toolUseId: string) {
    const msg: SdkMessage = {
      type: 'assistant',
      uuid: `a-${toolUseId}`,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: toolUseId, name: 'ExitPlanMode', input: {} }],
      },
    } as unknown as SdkMessage
    return reduceSessionState(state, { type: 'MESSAGE', message: msg })
  }

  function seedPermission(state: ReturnType<typeof createInitialSessionState>, pid: string, toolUseId: string) {
    const request: PermissionRequest = {
      kind: 'permission',
      id: pid,
      toolName: 'ExitPlanMode',
      input: {},
      toolUseID: toolUseId,
      createdAt: 0,
    }
    return reduceSessionState(state, { type: 'PERMISSION_REQUEST', request })
  }

  it('mirror no longer carries permissionDecisions', () => {
    const state = createInitialSessionState('s1')
    expect('permissionDecisions' in state.mirror).toBe(false)
  })

  it('mirror no longer carries permissionPending', () => {
    const state = createInitialSessionState('s1')
    expect('permissionPending' in state.mirror).toBe(false)
  })

  it('allow flips an existing plan to approved via planStatus', () => {
    let state = createInitialSessionState('s1')
    state = seedExitPlanMode(state, 'plan-1')
    expect(state.mirror.planStatus.get('plan-1')).toBe('pending')
    state = seedPermission(state, 'pid-1', 'plan-1')
    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: { behavior: 'allow', persisted: false },
    })
    expect(state.mirror.planStatus.get('plan-1')).toBe('approved')
  })

  it('deny flips an existing plan to dismissed via planStatus', () => {
    let state = createInitialSessionState('s1')
    state = seedExitPlanMode(state, 'plan-1')
    state = seedPermission(state, 'pid-1', 'plan-1')
    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: { behavior: 'deny', persisted: false },
    })
    expect(state.mirror.planStatus.get('plan-1')).toBe('dismissed')
  })

  it('PERMISSION_RESOLVED removes the matching pidToToolUseId entry', () => {
    let state = createInitialSessionState('s1')
    state = seedExitPlanMode(state, 'plan-1')
    state = seedPermission(state, 'pid-1', 'plan-1')
    expect(state.mirror.pidToToolUseId.has('pid-1')).toBe(true)
    state = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'pid-1',
      decision: { behavior: 'allow', persisted: false },
    })
    expect(state.mirror.pidToToolUseId.has('pid-1')).toBe(false)
  })

  it('PERMISSION_RESOLVED with no mapping and no plan/question is a no-op (identity-stable)', () => {
    // A resolution for a pid with no toolUseID mapping and no plan/question
    // entry leaves ALL observable mirror fields unchanged — the reducer
    // returns the exact same state reference.
    let state = createInitialSessionState('s1')
    state = seedExitPlanMode(state, 'plan-1') // seed some state to prove it survives
    const before = state
    const after = reduceSessionState(state, {
      type: 'PERMISSION_RESOLVED',
      id: 'unknown-pid',
      decision: { behavior: 'allow', persisted: false },
    })
    expect(after).toBe(before)
  })
})


describe('WINDOW_PAGE at:head (uuid-dedup prepend path)', () => {
  const userMsg = pageUserMsg
  const assistantMsg = pageAssistantMsg

  /** Helper: seed a tail page so the window is non-empty, then dispatch a
   *  head page. WINDOW_PAGE at:'head' calls the internal prependMessages
   *  helper with trustUuidDedup: true — the uuid-dedup prepend path. */
  function seedTail(state: ReturnType<typeof createInitialSessionState>, msgs: SdkMessage[]): ReturnType<typeof createInitialSessionState> {
    const seqMessages = msgs.map((msg, i) => ({ seq: i + 1, msg }))
    return reduceSessionState(state, {
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: msgs.length + 1,
      messages: seqMessages,
      hasMore: false,
      tombstones: [],
    })
  }
  function headPage(state: ReturnType<typeof createInitialSessionState>, msgs: SdkMessage[], oldestSeq: number): ReturnType<typeof createInitialSessionState> {
    const seqMessages = msgs.map((msg, i) => ({ seq: oldestSeq - msgs.length + i, msg }))
    return reduceSessionState(state, {
      type: 'WINDOW_PAGE',
      at: 'head',
      generation: 0,
      headSeq: oldestSeq,
      messages: seqMessages,
      hasMore: false,
      tombstones: [],
    })
  }

  it('unshifts older messages ahead of the current transcript in order', () => {
    let state = createInitialSessionState('s')
    state = seedTail(state, [userMsg('live-1', 'newest')])
    state = headPage(state, [userMsg('old-1', 'a'), assistantMsg('old-2', 'b')], 1)
    expect(state.mirror.items.map((i) => i.id)).toEqual(['old-1', 'old-2', 'live-1'])
    expect(state.mirror.messages.map((m) => m.uuid)).toEqual(['old-1', 'old-2', 'live-1'])
  })

  it('dedupes by uuid against messages already present', () => {
    let state = createInitialSessionState('s')
    state = seedTail(state, [assistantMsg('shared', 'x'), userMsg('live', 'y')])
    // Head page: an older message only — 'shared' is already in the window at
    // seq 1, so the head page carries only seqs below 1.
    state = headPage(state, [userMsg('older', 'z')], 1)
    expect(state.mirror.items.map((i) => i.id)).toEqual(['older', 'shared', 'live'])
  })

  it('rebuilds tool status for prepended tool_use/tool_result pairs', () => {
    let state = createInitialSessionState('s')
    state = seedTail(state, [userMsg('live', 'y')])
    const toolUse: SdkMessage = {
      type: 'assistant',
      uuid: 'old-asst',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
    const toolResult: SdkMessage = {
      type: 'user',
      uuid: 'old-result',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
      parent_tool_use_id: 'tool-1',
    } as unknown as SdkMessage
    state = headPage(state, [toolUse, toolResult], 1)
    expect(state.mirror.toolStatus.get('tool-1')).toBe('success')
  })

  it('an empty head page does not add items or messages', () => {
    let state = createInitialSessionState('s')
    state = seedTail(state, [userMsg('live', 'y')])
    const beforeItems = state.mirror.items
    const beforeMsgs = state.mirror.messages
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'head', generation: 0, headSeq: 2,
      messages: [], hasMore: false, tombstones: [],
    })
    expect(state.mirror.items).toBe(beforeItems)
    expect(state.mirror.messages).toBe(beforeMsgs)
  })

  // Tail-first replay backfill chunks share the ring's uuid space with the
  // on-screen tail, so uuid dedup is exact there. WINDOW_PAGE at:'head'
  // always uses trustUuidDedup: true, so a genuinely distinct older prompt
  // whose text repeats ("continue") survives — the signature check is
  // skipped.
  it('keeps a distinct older prompt with identical text (uuid dedup, backfill boundary)', () => {
    let state = createInitialSessionState('s')
    state = seedTail(state, [userMsg('tail-prompt', 'continue'), assistantMsg('tail-reply', 'ok')])
    // A DIFFERENT, textually-identical older turn at a lower seq.
    state = headPage(state, [userMsg('old-prompt', 'continue')], 1)
    expect(state.mirror.items.map((i) => i.id)).toEqual(['old-prompt', 'tail-prompt', 'tail-reply'])
  })
})

describe('WINDOW_PAGE at:tail (frames older than what is on screen)', () => {
  const userMsg = pageUserMsg
  const assistantMsg = pageAssistantMsg

  // Regression: a reconnect (or a panel reopen over a cached store) can leave
  // the window starting at a mid-transcript seq — the empty page adopted the
  // server generation, then live frames resumed at seq 3 while 0..2 were
  // missed. The recovery tail page carries those older seqs, and they must be
  // PREPENDED (seq order), not appended after the live rows. The reported
  // symptom was the user's own prompt (seq 0) rendering at the bottom of the
  // transcript, after everything it had asked for.
  it('prepends page frames whose seq precedes the on-screen transcript', () => {
    let state = createInitialSessionState('s')
    // The open path's empty tail page adopted the server generation.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 0,
      messages: [], hasMore: false, tombstones: [],
    })
    // A page anchored the on-screen transcript at seq 3 (its prefix is loadable
// history), and a later recovery page carries that prefix.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 5,
      messages: [
        { seq: 3, msg: userMsg('live-3', 'third') },
        { seq: 4, msg: assistantMsg('live-4', 'fourth') },
      ],
      hasMore: false, tombstones: [],
    })
    // Recovery tail page covering the whole transcript.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 5,
      messages: [
        { seq: 0, msg: userMsg('page-0', 'prompt') },
        { seq: 1, msg: assistantMsg('page-1', 'one') },
        { seq: 2, msg: assistantMsg('page-2', 'two') },
      ],
      hasMore: false, tombstones: [],
    })
    expect(state.mirror.items.map((i) => i.id)).toEqual([
      'page-0', 'page-1', 'page-2', 'live-3', 'live-4',
    ])
    expect(state.mirror.messages.map((m) => m.uuid)).toEqual([
      'page-0', 'page-1', 'page-2', 'live-3', 'live-4',
    ])
  })

  it('splits a page that straddles the on-screen front', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 0,
      messages: [], hasMore: false, tombstones: [],
    })
    // The on-screen transcript is anchored at seq 10 by a page.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 12,
      messages: [
        { seq: 10, msg: assistantMsg('live-10', 'ten') },
        { seq: 11, msg: assistantMsg('live-11', 'eleven') },
      ],
      hasMore: false, tombstones: [],
    })
    // Recovery page straddles the live front: 0..9 precede it, 12 follows.
    const messages = [
      { seq: 0, msg: userMsg('page-0', 'prompt') },
      ...Array.from({ length: 9 }, (_, i) => ({ seq: i + 1, msg: assistantMsg(`page-${i + 1}`, `p${i + 1}`) })),
      { seq: 12, msg: assistantMsg('page-12', 'twelve') },
    ]
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 13,
      messages, hasMore: false, tombstones: [],
    })
    expect(state.mirror.items.map((i) => i.id)).toEqual([
      'page-0', 'page-1', 'page-2', 'page-3', 'page-4', 'page-5',
      'page-6', 'page-7', 'page-8', 'page-9', 'live-10', 'live-11', 'page-12',
    ])
    expect(state.mirror.window.oldestSeq).toBe(0)
    expect(state.mirror.window.newestSeq).toBe(12)
  })

  it('drops the acked placeholder whose prompt echo arrives in the older run', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 0,
      messages: [], hasMore: false, tombstones: [],
    })
    // Sent from this tab while the WS echo was missed; the REST ack re-keys
    // the placeholder to the server uuid.
    state = applyOptimistic(state, 'prompt', 'optimistic:1')
    state = reduceSessionState(state, {
      type: 'ACK_USER_MESSAGE', pendingId: 'optimistic:1', serverUuid: 'srv-prompt',
    })
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 4,
      messages: [{ seq: 3, msg: assistantMsg('live-3', 'third') }],
      hasMore: true, tombstones: [],
    })
    // Recovery page carries the prompt echo below the live frame. Without the
    // placeholder drop, buildSnapshot would paint it again at the bottom.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 4,
      messages: [
        { seq: 0, msg: userMsg('srv-prompt', 'prompt') },
        { seq: 1, msg: assistantMsg('page-1', 'one') },
        { seq: 2, msg: assistantMsg('page-2', 'two') },
      ],
      hasMore: false, tombstones: [],
    })
    expect(state.intent.pendingPlaceholders.size).toBe(0)
    expect(renderedItems(state).map((i) => i.id)).toEqual([
      'srv-prompt', 'page-1', 'page-2', 'live-3',
    ])
  })

  it('keeps an unrelated pending placeholder when the older run carries other prompts', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 0,
      messages: [], hasMore: false, tombstones: [],
    })
    // A newer send of THIS tab is still in flight; the recovery page's
    // historical prompt (another turn / another tab) must not pop it.
    state = applyOptimistic(state, 'newer', 'optimistic:new')
    state = reduceSessionState(state, {
      type: 'ACK_USER_MESSAGE', pendingId: 'optimistic:new', serverUuid: 'srv-newer',
    })
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 4,
      messages: [{ seq: 3, msg: assistantMsg('live-3', 'third') }],
      hasMore: true, tombstones: [],
    })
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 4,
      messages: [{ seq: 0, msg: userMsg('srv-old', 'old') }],
      hasMore: false, tombstones: [],
    })
    expect(state.intent.pendingPlaceholders.has('srv-newer')).toBe(true)
    expect(renderedItems(state).map((i) => i.id)).toEqual(['srv-old', 'live-3', 'srv-newer'])
  })

  it('ack drops the placeholder when a page already put the server copy on screen', () => {
    let state = createInitialSessionState('s')
    // The page landed while the POST was still un-acked, so the placeholder
    // was under its optimistic id and the prepend could not match it.
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 1,
      messages: [{ seq: 0, msg: userMsg('srv-prompt', 'prompt') }],
      hasMore: false, tombstones: [],
    })
    state = applyOptimistic(state, 'prompt', 'optimistic:1')
    state = reduceSessionState(state, {
      type: 'ACK_USER_MESSAGE', pendingId: 'optimistic:1', serverUuid: 'srv-prompt',
    })
    expect(state.intent.pendingPlaceholders.size).toBe(0)
    expect(renderedItems(state).map((i) => i.id)).toEqual(['srv-prompt'])
  })
})

describe('REPLAY_REPLACE older slice (signature-dedup prepend path)', () => {
  const userMsg = pageUserMsg
  const assistantMsg = pageAssistantMsg

  /** Helper: seed a cache, then replay with an older slice + an overlap
   *  bracket. The older slice is prepended via prependMessages with
   *  trustUuidDedup: false — the signature/prompt-overlap path. The overlap
   *  anchor (an assistant that IS in the cache) is required so
   *  splitReplayAgainstCache routes the older portion through prependMessages. */
  function replayOlderSlice(cache: SdkMessage[], older: SdkMessage[], overlapAnchor: SdkMessage): SessionState {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'REPLAY_REPLACE', messages: cache, permissions: [] })
    return reduceSessionState(state, { type: 'REPLAY_REPLACE', messages: [...older, overlapAnchor], permissions: [] })
  }

  // The in-memory prompt carries a server-minted uuid; the on-disk copy of the
  // SAME prompt carries the SDK's uuid (the pump drops the SDK's echo).
  // uuid dedup can't bridge that, so the leading prompt(s) above the paging
  // anchor must be deduped by content instead — otherwise they render twice.
  it('dedupes a leading prompt across the server/SDK uuid boundary by content', () => {
    const cache = [userMsg('server-uuid', 'hello'), assistantMsg('asst-1', 'hi')]
    // Older slice: a genuinely older message + the prompt under its SDK uuid.
    // asst-1 is the overlap anchor (it's in the cache).
    const older = [assistantMsg('older-asst', 'earlier'), userMsg('sdk-uuid', 'hello')]
    const state = replayOlderSlice(cache, older, assistantMsg('asst-1', 'hi'))
    // 'hello' must appear exactly once (not duplicated under two uuids).
    const helloCount = state.mirror.items.filter(
      (i) => i.msg.type === 'user' && i.msg.message?.content === 'hello',
    ).length
    expect(helloCount).toBe(1)
    expect(state.mirror.items.map((i) => i.id)).toEqual(['older-asst', 'server-uuid', 'asst-1'])
  })

  it('dedupes multiple consecutive leading prompts at the boundary', () => {
    const cache = [userMsg('srv-a', 'first'), userMsg('srv-b', 'second'), assistantMsg('asst', 'reply')]
    // Older slice: both prompts under SDK uuids. asst is the overlap anchor.
    const older = [userMsg('disk-a', 'first'), userMsg('disk-b', 'second')]
    const state = replayOlderSlice(cache, older, assistantMsg('asst', 'reply'))
    expect(state.mirror.items.map((i) => i.id)).toEqual(['srv-a', 'srv-b', 'asst'])
  })

  it('preserves a genuinely-older prompt with identical text further back', () => {
    const cache = [userMsg('srv-dup', 'repeat'), assistantMsg('asst', 'reply')]
    // Older slice: an OLDER 'repeat' prompt (different turn) + the boundary
    // 'repeat'. Only the boundary one (page tail) overlaps; the older must survive.
    const older = [userMsg('disk-old', 'repeat'), userMsg('disk-boundary', 'repeat')]
    const state = replayOlderSlice(cache, older, assistantMsg('asst', 'reply'))
    expect(state.mirror.items.map((i) => i.id)).toEqual(['disk-old', 'srv-dup', 'asst'])
  })

  it('drops a same-text older prompt when no uuid bridges them (signature overlap)', () => {
    // Pin the contrast: the default (signature) semantics intentionally
    // dedupe the identical-text prompt across the uuid boundary.
    const cache = [userMsg('tail-prompt', 'continue'), assistantMsg('tail-reply', 'ok')]
    const older = [userMsg('old-prompt', 'continue')]
    const state = replayOlderSlice(cache, older, assistantMsg('tail-reply', 'ok'))
    expect(state.mirror.items.map((i) => i.id)).toEqual(['tail-prompt', 'tail-reply'])
  })
})

describe('order-insensitive tool_result pairing (pendingResults)', () => {
  const toolUse = (uuid: string, id: string, name = 'Read'): SdkMessage => ({
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
    parent_tool_use_id: null,
  } as unknown as SdkMessage)
  const toolResult = (uuid: string, toolUseId: string, isError = false): SdkMessage => ({
    type: 'user',
    uuid,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok', is_error: isError }] },
    parent_tool_use_id: toolUseId,
  } as unknown as SdkMessage)

  it('disk paging: a ring result is paired when its tool_use is prepended', () => {
    // Path 2 — the tool_use is older than the ring, so the first-screen replay
    // only carried the result; a head page then prepends the tool_use.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 2,
      messages: [{ seq: 1, msg: toolResult('r', 'tu') }], hasMore: false, tombstones: [],
    })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'head', generation: 0, headSeq: 2,
      messages: [{ seq: 0, msg: toolUse('a', 'tu') }], hasMore: false, tombstones: [],
    })
    expect(state.mirror.toolStatus.get('tu')).toBe('success')
    expect(state.mirror.toolResults.get('tu')).toBeDefined()
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('replay merge: an overlap-dropped result still pairs with a prepended tool_use', () => {
    // Path 3 — the cache holds the orphan result; a full replay whose overlap
    // (the result) is dropped still brings the tool_use in its older slice.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolResult('r', 'tu') })
    state = reduceSessionState(state, {
      type: 'REPLAY_REPLACE',
      messages: [toolUse('a', 'tu'), toolResult('r', 'tu')],
      permissions: [],
    })
    expect(state.mirror.toolStatus.get('tu')).toBe('success')
    expect(state.mirror.toolResults.get('tu')).toBeDefined()
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('hydrate rebuild re-parks a cached orphan result, then pairs it on prepend', () => {
    // A refresh mid-burst: the cache holds only the result (its tool_use was
    // in an unsent backfill chunk). The index rebuild must park it, and the
    // later page-in must settle it — this is what makes the fix survive a
    // refresh without a persisted marker. Modeled here as a first replay
    // carrying only the result, then a second replay whose older slice
    // brings the tool_use (prependMessages path).
    let state = reduceSessionState(
      createInitialSessionState('s'),
      { type: 'REPLAY_REPLACE', messages: [toolResult('r', 'tu')], permissions: [] },
    )
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, {
      type: 'REPLAY_REPLACE',
      messages: [toolUse('a', 'tu'), toolResult('r', 'tu')],
      permissions: [],
    })
    expect(state.mirror.toolStatus.get('tu')).toBe('success')
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('preserves a sidechain record\'s child detail across a parked result', () => {
    // The result is parked, then a head page prepends the Agent tool_use AND one
    // of its child frames in the same batch. Settling must wait for the batch
    // boundary so the child frame lands before the record flips terminal —
    // otherwise the drill-in detail is silently dropped.
    const agentUse = toolUse('a', 'tu', 'Agent')
    const childFrame: SdkMessage = {
      type: 'assistant',
      uuid: 'c1',
      parent_tool_use_id: 'tu',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'child-1', name: 'Bash', input: {} }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 3,
      messages: [{ seq: 2, msg: toolResult('r', 'tu') }], hasMore: false, tombstones: [],
    })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'head', generation: 0, headSeq: 3,
      messages: [{ seq: 0, msg: agentUse }, { seq: 1, msg: childFrame }], hasMore: false, tombstones: [],
    })
    const sub = state.mirror.activeSubagents.get('tu')
    expect(sub?.status).toBe('done')
    expect(sub?.childToolCalls?.length).toBe(1)
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('does not park an in-order result (common path stays allocation-free)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUse('a', 'tu') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolResult('r', 'tu') })
    expect(state.mirror.pendingResults.size).toBe(0)
    expect(state.mirror.toolStatus.get('tu')).toBe('success')
  })

  it('does not park a sidechain child result (nested row, not a top-level map)', () => {
    // Child ids never enter the six top-level maps, so parking them would leak
    // forever and evict real orphans via the cap. Their own branch settles them.
    const agentUse = toolUse('a', 'tu', 'Agent')
    const childUse: SdkMessage = {
      type: 'assistant',
      uuid: 'c1',
      parent_tool_use_id: 'tu',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'child-1', name: 'Bash', input: {} }] },
    } as unknown as SdkMessage
    const childResult: SdkMessage = {
      type: 'user',
      uuid: 'cr1',
      parent_tool_use_id: 'tu',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-1', content: 'done' }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childUse })
    state = reduceSessionState(state, { type: 'MESSAGE', message: childResult })
    expect(state.mirror.pendingResults.size).toBe(0)
    expect(state.mirror.activeSubagents.get('tu')?.childToolCalls?.[0]?.status).toBe('success')
  })

  it('parks a child result that arrives before its child tool_use, then unpairs it', () => {
    // Out-of-order within a sidechain: the child row doesn't exist yet, so the
    // result is parked; once the child tool_use seeds the row, the drain
    // re-applies it and unparks (the settled check now sees the child).
    const agentUse = toolUse('a', 'tu', 'Agent')
    const childUse: SdkMessage = {
      type: 'assistant',
      uuid: 'c1',
      parent_tool_use_id: 'tu',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'child-1', name: 'Bash', input: {} }] },
    } as unknown as SdkMessage
    const childResult: SdkMessage = {
      type: 'user',
      uuid: 'cr1',
      parent_tool_use_id: 'tu',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-1', content: 'done' }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    // Seed the tail: agentUse at seq 2, childResult at seq 3 (lands before
    // the child tool_use, so it's parked).
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 4,
      messages: [{ seq: 2, msg: agentUse }, { seq: 3, msg: childResult }], hasMore: false, tombstones: [],
    })
    expect(state.mirror.pendingResults.size).toBe(1)
    // Head page: the child tool_use at seq 1 (below oldestSeq=2).
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'head', generation: 0, headSeq: 4,
      messages: [{ seq: 1, msg: childUse }], hasMore: false, tombstones: [],
    })
    expect(state.mirror.activeSubagents.get('tu')?.childToolCalls?.[0]?.status).toBe('success')
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('prunes a parked result when its message is evicted', () => {
    // Refusal-fallback retraction: the evicted result must not survive in the
    // park and later settle a tool_use that was not itself evicted.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolResult('r', 'tu') })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: ['r'] })
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('pairs an out-of-order system task_notification with the later Agent tool_use', () => {
    // Same class as an orphan tool_result: the SDK system frame lands before
    // the Agent tool_use seeds the record, so it would otherwise be dropped.
    const agentUse = toolUse('a', 'tu', 'Agent')
    const notif: SdkMessage = {
      type: 'system',
      subtype: 'task_notification',
      uuid: 'n1',
      task_id: 't1',
      tool_use_id: 'tu',
      status: 'completed',
      summary: 'done',
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: notif })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentUse })
    expect(state.mirror.activeSubagents.get('tu')?.status).toBe('done')
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('pairs an out-of-order harness XML task_notification too', () => {
    const agentUse = toolUse('a', 'tu', 'Agent')
    const xmlNotif: SdkMessage = {
      type: 'user',
      uuid: 'n2',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content:
          '<task-notification><tool-use-id>tu</tool-use-id><status>completed</status>' +
          '<summary>done</summary><result>the real output</result></task-notification>',
      },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: xmlNotif })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentUse })
    expect(state.mirror.activeSubagents.get('tu')?.status).toBe('done')
    expect(state.mirror.activeSubagents.get('tu')?.result?.content).toBe('the real output')
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('bounds the park (evicts the oldest entry past the cap)', () => {
    // Module-private PENDING_RESULTS_CAP, mirrored here like the other
    // constant tests. 257 distinct orphans → the first is evicted.
    let state = createInitialSessionState('s')
    for (let i = 0; i < 257; i++) {
      state = reduceSessionState(state, { type: 'MESSAGE', message: toolResult(`r-${i}`, `tu-${i}`) })
    }
    expect(state.mirror.pendingResults.size).toBe(256)
    expect(state.mirror.pendingResults.has('r-0')).toBe(false)
    expect(state.mirror.pendingResults.has('r-256')).toBe(true)
  })

  it('pairs an out-of-order Workflow result', () => {
    const wfUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-wf',
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'wf-1', name: 'Workflow', input: {} }] },
    } as unknown as SdkMessage
    const wfResult: SdkMessage = {
      type: 'user',
      uuid: 'r-wf',
      parent_tool_use_id: 'wf-1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wf-1', content: 'summary' }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: wfResult })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, { type: 'MESSAGE', message: wfUse })
    expect(state.mirror.activeWorkflows.get('wf-1')?.status).toBe('done')
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('pairs an out-of-order Skill result', () => {
    const skUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-sk',
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'sk-1', name: 'Skill', input: { skill: 'code-review' } }] },
    } as unknown as SdkMessage
    const skResult: SdkMessage = {
      type: 'user',
      uuid: 'r-sk',
      parent_tool_use_id: 'sk-1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sk-1', content: 'report' }] },
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: skResult })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, { type: 'MESSAGE', message: skUse })
    expect(state.mirror.activeSkills.get('sk-1')?.status).toBe('done')
    expect(state.mirror.pendingResults.size).toBe(0)
  })

  it('pairs an out-of-order ExitPlanMode decision too (plan lifecycle map)', () => {
    // The same parking covers the plan/question lifecycle maps, not just the
    // generic toolStatus — resultOwnerKnown consults all six.
    const planUse: SdkMessage = {
      type: 'assistant',
      uuid: 'a-plan',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'plan-1', name: 'ExitPlanMode', input: {} }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
    const planResult: SdkMessage = {
      type: 'user',
      uuid: 'r-plan',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'plan-1', content: 'approved' }] },
      parent_tool_use_id: 'plan-1',
    } as unknown as SdkMessage

    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: planResult })
    expect(state.mirror.pendingResults.size).toBe(1)
    state = reduceSessionState(state, { type: 'MESSAGE', message: planUse })
    expect(state.mirror.planStatus.get('plan-1')).toBe('approved')
    expect(state.mirror.pendingResults.size).toBe(0)
  })
})


describe('reducer: front-trim memory bound', () => {
  // Mirror the reducer's constants (kept module-private there).
  const CAP = 1000
  const SLACK = 256

  const userMsg = pageUserMsg
  const assistantMsg = pageAssistantMsg
  function toolUseMsg(uuid: string, toolUseId: string): SdkMessage {
    return {
      type: 'assistant',
      uuid,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: {} }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
  }
  function toolResultMsg(uuid: string, toolUseId: string): SdkMessage {
    return {
      type: 'user',
      uuid,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
      parent_tool_use_id: toolUseId,
    } as unknown as SdkMessage
  }

  /** Push n message-pairs (prompt + assistant reply) so the transcript is a
   *  realistic mix with disk-stable boundaries interleaved. Returns state. */
  function pushTurns(state: ReturnType<typeof createInitialSessionState>, n: number) {
    for (let i = 0; i < n; i++) {
      state = reduceSessionState(state, { type: 'MESSAGE', message: userMsg(`u-${i}`, `q${i}`) })
      state = reduceSessionState(state, { type: 'MESSAGE', message: assistantMsg(`a-${i}`, `r${i}`) })
    }
    return state
  }

  it('does not trim below CAP + SLACK', () => {
    let state = createInitialSessionState('s')
    // 600 turns = 1200 items, under the 1256 threshold.
    state = pushTurns(state, 600)
    expect(state.mirror.items.length).toBe(1200)
  })

  it('trims down to ~CAP once CAP + SLACK is exceeded', () => {
    let state = createInitialSessionState('s')
    // 700 turns = 1400 items; the append that crosses 1256 triggers a trim.
    state = pushTurns(state, 700)
    expect(state.mirror.items.length).toBeGreaterThanOrEqual(CAP)
    expect(state.mirror.items.length).toBeLessThanOrEqual(CAP + SLACK)
    expect(state.mirror.items.length).toBe(state.mirror.messages.length)
  })

  it('lands the new items[0] on a disk-persisted boundary (empty leading prompt run)', () => {
    let state = createInitialSessionState('s')
    state = pushTurns(state, 700)
    // The boundary alignment guarantees items[0] is never a plain top-level
    // prompt — so countPromptOverlap sees a zero-length leading run and can
    // never resurface a trimmed prompt as a duplicate on the next loadOlder.
    expect(isTrimBoundary(state.mirror.items[0].msg)).toBe(true)
  })

  it('prunes toolUseId-keyed maps to ids still referenced by retained items', () => {
    let state = createInitialSessionState('s')
    // An early tool pair that WILL be trimmed away.
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUseMsg('tu-old', 'tool-old') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolResultMsg('tr-old', 'tool-old') })
    expect(state.mirror.toolStatus.get('tool-old')).toBe('success')
    // The result payload was captured for inline rendering too.
    expect(state.mirror.toolResults.has('tool-old')).toBe(true)
    // Bury it under enough turns to force a trim past the early pair.
    state = pushTurns(state, 700)
    // A recent tool pair that must SURVIVE.
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUseMsg('tu-new', 'tool-new') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolResultMsg('tr-new', 'tool-new') })

    // The old tool's status was orphaned by the trim and pruned.
    expect(state.mirror.toolStatus.has('tool-old')).toBe(false)
    // The live tool's status survives.
    expect(state.mirror.toolStatus.get('tool-new')).toBe('success')
    // toolResults is pruned/retained in lockstep with toolStatus — the
    // trimmed tool's payload must not leak; the live tool's must survive.
    expect(state.mirror.toolResults.has('tool-old')).toBe(false)
    expect(state.mirror.toolResults.has('tool-new')).toBe(true)
  })

  it('does not disturb a pending optimistic placeholder at the tail', () => {
    let state = createInitialSessionState('s')
    state = pushTurns(state, 700)
    // Optimistic insert lands at the END of the render-merged view — front-trim
    // must never touch it. Placeholders live in intent.pendingPlaceholders
    // post-refactor; buildSnapshot appends them after mirror.items, so the
    // rendered tail is the placeholder.
    const optimistic: SdkMessage = {
      type: 'user',
      uuid: 'optimistic:tail',
      message: { role: 'user', content: 'pending' },
    } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'OPTIMISTIC_USER_MESSAGE', message: optimistic })
    expect(state.intent.pendingPlaceholders.has('optimistic:tail')).toBe(true)
    const rendered = renderedItems(state)
    expect(rendered[rendered.length - 1].id).toBe('optimistic:tail')
  })

  // --- Regression: items[0] must be a DISK-PERSISTED frame ----------------
  // The server only writes assistant/user (non-sidechain) and system frames
  // with subtype error|compact_boundary|api_retry. A non-persisted frame
  // (system 'init', or a sidechain frame) at items[0] would anchor loadOlder's
  // beforeUuid on a uuid the server can't find → silent fallback to the newest
  // page → reverse-paging stalls. isTrimBoundary excludes those — it accepts
  // only main-thread assistant frames and the three persisted system subtypes.
  function systemInitMsg(uuid: string): SdkMessage {
    // subtype 'init' is broadcast live but NOT persisted to disk.
    return { type: 'system', subtype: 'init', uuid, message: {} } as unknown as SdkMessage
  }

  it('snaps PAST a non-persisted system run to the next real boundary', () => {
    let state = createInitialSessionState('s')
    // 100 turns (200 items), then a 200-frame system:init block (indices
    // 200..399), then enough turns to drive several trims. The first trim's
    // raw cut (length-1000) lands inside the init block; the old predicate
    // would have left an 'init' frame at items[0]. isTrimBoundary must skip
    // forward to the assistant that follows.
    state = pushTurns(state, 100)
    for (let i = 0; i < 200; i++) {
      state = reduceSessionState(state, { type: 'MESSAGE', message: systemInitMsg(`init-${i}`) })
    }
    state = pushTurns(state, 500)

    const head = state.mirror.items[0].msg
    expect(isTrimBoundary(head)).toBe(true)
    // Specifically: never a non-persisted system frame.
    expect(head.type === 'system' && head.subtype === 'init').toBe(false)
    // And no init frame survives at the very front of the retained window.
    expect(state.mirror.items[0].msg.type).toBe('assistant')
  })

  it('skips the trim entirely when the cut zone has no safe boundary', () => {
    // Pathological: a long unbroken run of non-persisted frames covering the
    // whole trim zone. Cutting anywhere in it would strand reverse-paging, so
    // trimFront must skip rather than cut unsafely — memory stays above CAP
    // until a real boundary later re-enables trimming.
    let state = createInitialSessionState('s')
    state = pushTurns(state, 100) // 200 items, oldest
    // 1200 init frames — the entire region the cut could target is unsafe.
    for (let i = 0; i < 1200; i++) {
      state = reduceSessionState(state, { type: 'MESSAGE', message: systemInitMsg(`init-${i}`) })
    }
    // 1400 items total, > CAP+SLACK, yet no trim happened (no safe boundary
    // at/after the cut index — everything from there on is an init frame).
    expect(state.mirror.items.length).toBe(1400)
    // A single real boundary at the tail re-enables trimming on next append.
    state = reduceSessionState(state, { type: 'MESSAGE', message: assistantMsg('a-real', 'reply') })
    expect(state.mirror.items.length).toBeLessThanOrEqual(CAP + SLACK)
    expect(isTrimBoundary(state.mirror.items[0].msg)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Replay-on-top-of-cache reconciliation (resume seed + reconnect overlap).
//
// Regression context: when a dormant session is resumed, the server now seeds
// the live history ring from the on-disk transcript tail, so the first replay
// is NON-EMPTY and OVERLAPS whatever the client cached in localStorage. The
// reducer's incremental-replay branch used to blind-append, rendering every
// overlapping message twice. splitReplayAgainstCache() (and the branch that
// uses it) must drop the overlap while preserving older/newer portions.
// ---------------------------------------------------------------------------

function userMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'user',
    uuid,
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
  } as unknown as SdkMessage
}

function imageMsg(uuid: string, data: string, media_type = 'image/png'): SdkMessage {
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', data, media_type } }],
    },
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

function resultMsg(uuid: string): SdkMessage {
  return { type: 'result', subtype: 'success', uuid } as unknown as SdkMessage
}

function apiRetryMsg(uuid: string, attempt = 1, retryDelayMs = 1000): SdkMessage {
  return {
    type: 'system',
    subtype: 'api_retry',
    uuid,
    attempt,
    max_retries: 3,
    retry_delay_ms: retryDelayMs,
    error_status: 429,
    error: 'rate_limit_error',
  } as unknown as SdkMessage
}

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

function thinkingTokensMsg(uuid: string, estimatedTokens: number): SdkMessage {
  return {
    type: 'system',
    subtype: 'thinking_tokens',
    uuid,
    estimated_tokens: estimatedTokens,
    estimated_tokens_delta: 10,
  } as unknown as SdkMessage
}

function seedCache(messages: SdkMessage[]): ReturnType<typeof createInitialSessionState> {
  // Build a cache exactly as a full replay would, then return state.
  let state = createInitialSessionState('s')
  state = reduceSessionState(state, {
    type: 'REPLAY_REPLACE',
    messages,
    permissions: [],
  })
  return state
}

function replay(
  state: ReturnType<typeof createInitialSessionState>,
  messages: SdkMessage[],
): ReturnType<typeof createInitialSessionState> {
  return reduceSessionState(state, { type: 'REPLAY_REPLACE', messages, permissions: [] })
}

/** Seed a cached transcript, then push one stream_event delta and flush it so
 *  `mirror.liveTurn.flushedText` holds `streamText` — the shape a session is in
 *  mid-turn, right before a reconnect / panel-switch-back REPLAY_REPLACE. */
function seedWithLiveTurn(messages: SdkMessage[], streamText = 'partial'): ReturnType<typeof createInitialSessionState> {
  let state = seedCache(messages)
  state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-live', streamText) })
  state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
  return state
}

const ids = (state: ReturnType<typeof createInitialSessionState>) => state.mirror.items.map((i) => i.id)

describe('splitReplayAgainstCache (pure)', () => {
  it('treats a non-overlapping payload as entirely newer (clean reconnect)', () => {
    const cache = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    const incoming = [asstMsg('a2', 'more'), resultMsg('r2')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual(incoming)
  })

  it('drops the overlapping span and keeps only the newer tail', () => {
    const cache = seedCache([asstMsg('a1', 'one'), asstMsg('a2', 'two')])
    // Disk seed overlaps a1+a2 then adds a3.
    const incoming = [asstMsg('a1', 'one'), asstMsg('a2', 'two'), asstMsg('a3', 'three')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer.map((m) => m.uuid)).toEqual(['a3'])
  })

  it('splits older (below cache) and overlap correctly', () => {
    const cache = seedCache([asstMsg('a2', 'two'), asstMsg('a3', 'three')])
    // Payload reaches further back (a1) and overlaps a2,a3.
    const incoming = [asstMsg('a1', 'one'), asstMsg('a2', 'two'), asstMsg('a3', 'three')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older.map((m) => m.uuid)).toEqual(['a1'])
    expect(newer).toEqual([])
  })

  it('keeps a mid-payload frame absent from the cache (contiguous-bracket, not membership)', () => {
    // Cache trimmed out a2; payload is a1,a2,a3 and cache has a1,a3.
    // a2 sits between the first (a1) and last (a3) overlap, so it is dropped
    // as part of the overlap span — correct, because the cache already shows
    // the surrounding context and re-inserting a2 mid-stream is not supported
    // by an append/prepend split. (Documents the bracket semantics.)
    const cache = seedCache([asstMsg('a1', 'one'), asstMsg('a3', 'three')])
    const incoming = [asstMsg('a1', 'one'), asstMsg('a2', 'two'), asstMsg('a3', 'three')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Time-aware ordering — the 96b4eaaa transcript-reorder regression suite.
//
// Live-verified failure chain (2026-10-12): a no-uuid-overlap payload whose
// content was chronologically OLDER than the cache was blind-appended at the
// transcript tail (splitReplayAgainstCache's "no overlap ⟹ newer" rule), and
// out-of-position application had no way to heal. These tests pin the fixes:
// the time partition (older/mid/newer), the prompt-twin skip, mid-hole fill,
// and the repairChronology pass.
// ---------------------------------------------------------------------------

describe('replay merge: time-aware ordering (96b4eaaa reorder regression)', () => {
  const T = (iso: string) => Date.parse(iso)
  function timedAsst(uuid: string, text: string, receivedAt: number): SdkMessage {
    return {
      type: 'assistant',
      uuid,
      receivedAt,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
  }
  function timedUser(uuid: string, text: string, receivedAt: number): SdkMessage {
    return {
      type: 'user',
      uuid,
      receivedAt,
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
  }

  it('a no-overlap payload OLDER than the cache is prepended, never appended', () => {
    // The smoking gun: the disk-seed head (07:40, two days old) used to land
    // AFTER the 02:05 live message because "no uuid overlap" meant "newer".
    const cache = seedCache([
      timedAsst('x1', 'newer', T('2026-10-12T02:00:00Z')),
      timedAsst('x2', 'newest', T('2026-10-12T02:01:00Z')),
    ])
    const incoming = [
      timedAsst('old1', 'old', T('2026-10-10T07:40:00Z')),
      timedAsst('old2', 'old2', T('2026-10-10T07:41:00Z')),
    ]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['old1', 'old2', 'x1', 'x2'])
  })

  it('a no-overlap payload inside the cache span fills the hole at its time position', () => {
    const cache = seedCache([
      timedAsst('x1', 'a', T('2026-10-12T01:00:00Z')),
      timedAsst('x2', 'c', T('2026-10-12T03:00:00Z')),
    ])
    const incoming = [
      timedAsst('h0', 'before', T('2026-10-12T00:00:00Z')),
      timedAsst('h1', 'hole', T('2026-10-12T02:00:00Z')),
    ]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['h0', 'x1', 'h1', 'x2'])
  })

  it('a uuid-mismatched prompt twin inside the cache span is skipped, not duplicated', () => {
    // Server-minted broadcast uuid ('pu') vs the on-disk SDK uuid
    // ('du-disk') for the same logical prompt — the twin must not paint a
    // second bubble.
    const cache = seedCache([
      timedUser('pu', '拉最新代码并push', T('2026-10-12T02:05:24Z')),
      timedAsst('x1', 'reply', T('2026-10-12T02:06:00Z')),
    ])
    const incoming = [
      timedUser('du-disk', '拉最新代码并push', T('2026-10-12T02:05:24.500Z')),
      timedAsst('n1', 'newer', T('2026-10-12T04:00:00Z')),
    ]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['pu', 'x1', 'n1'])
  })

  it('the repair pass heals a displaced tail (the corrupt-store shape) even from an incremental replay', () => {
    // The 96b4eaaa shape: chronologically-old content stuck at the mirror
    // tail. A full replay would replace it, but an incremental slice (the
    // corrupt tail's uuid still hits the ring) used to keep it there forever.
    const cache = seedCache([
      timedAsst('x1', 'a', T('2026-10-12T01:00:00Z')),
      timedAsst('x2', 'b', T('2026-10-12T02:00:00Z')),
      timedAsst('stale1', 'old', T('2026-10-10T07:40:00Z')),
      timedAsst('stale2', 'old2', T('2026-10-10T07:55:00Z')),
    ])
    const incoming = [timedAsst('n1', 'newer', T('2026-10-12T03:00:00Z'))]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['stale1', 'stale2', 'x1', 'x2', 'n1'])
  })

  it('a null-time mid frame is stamped with its payload predecessor time and repaired into place', () => {
    const cache = seedCache([
      timedAsst('x1', 'a', T('2026-10-12T01:00:00Z')),
      timedAsst('x2', 'c', T('2026-10-12T03:00:00Z')),
    ])
    const incoming = [
      timedAsst('m1', 'mid', T('2026-10-12T02:00:00Z')),
      { ...asstMsg('h1', 'hole') }, // no receivedAt — rides m1's run and time
    ]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['x1', 'm1', 'h1', 'x2'])
  })

  it('a null-time frame riding an older run is prepended with its cluster', () => {
    const cache = seedCache([
      timedAsst('x1', 'a', T('2026-10-12T01:00:00Z')),
      timedAsst('x2', 'b', T('2026-10-12T02:00:00Z')),
    ])
    const incoming = [
      timedAsst('h0', 'before', T('2026-10-10T07:40:00Z')),
      { ...asstMsg('h1', 'old-hole') }, // no receivedAt — rides h0's 'older' run
    ]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['h0', 'h1', 'x1', 'x2'])
  })

  it('a LEADING null-time run rides the payload first timed run, not the tail', () => {
    // History-reader omits receivedAt for lines without a timestamp — a
    // leading timeless frame must not default to 'newer' and split from the
    // cluster it was emitted with.
    const cache = seedCache([
      timedAsst('x1', 'a', T('2026-10-12T02:00:00Z')),
      timedAsst('x2', 'b', T('2026-10-12T03:00:00Z')),
    ])
    const incoming = [
      { ...asstMsg('h1', 'timeless') }, // leading null — rides h0's run
      timedAsst('h0', 'before', T('2026-10-10T07:40:00Z')),
    ]
    const after = replay(cache, incoming)
    expect(ids(after)).toEqual(['h1', 'h0', 'x1', 'x2'])
  })

  it('the repair pass keeps a displaced frame with its TRAILING null-time cluster', () => {
    // [A(10:00), B(09:00), b1(null)]: B is displaced; b1 was emitted right
    // after B and must travel with it — not be left behind after A.
    const cache = seedCache([
      timedAsst('A', 'later', T('2026-10-12T10:00:00Z')),
      timedAsst('B', 'earlier', T('2026-10-12T09:00:00Z')),
      { ...asstMsg('b1', 'cluster') },
    ])
    const after = replay(cache, [timedAsst('n1', 'newer', T('2026-10-12T11:00:00Z'))])
    expect(ids(after)).toEqual(['B', 'b1', 'A', 'n1'])
  })

  it('millisecond-level line jitter is not repaired (tolerance)', () => {
    const base = T('2026-10-12T02:00:00.000Z')
    const cache = seedCache([
      timedAsst('a', 'x', base),
      timedAsst('b', 'y', base + 3),
      timedAsst('c', 'z', base + 1), // 2ms inversion — healthy CLI jitter
    ])
    const after = replay(cache, [timedAsst('n1', 'newer', base + 60_000)])
    expect(ids(after)).toEqual(['a', 'b', 'c', 'n1'])
  })

  it('a mid fill is inserted at its chronological position (not appended at the tail)', () => {
    const cache = seedCache([
      timedAsst('x1', 'a', T('2026-10-12T01:00:00Z')),
      timedAsst('x2', 'c', T('2026-10-12T03:00:00Z')),
    ])
    const incoming = [timedAsst('h1', 'hole', T('2026-10-12T02:00:00Z'))]
    const after = replay(cache, incoming)
    // The hole frame is repositioned between x1 and x2 by repairChronology.
    expect(ids(after)).toEqual(['x1', 'h1', 'x2'])
  })
})

describe('reducer: REPLAY_REPLACE on top of a cache', () => {
  it('empty replay keeps the cache (no blank screen)', () => {
    const cache = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    const after = replay(cache, [])
    expect(ids(after)).toEqual(['u1', 'a1'])
    expect(after.mirror.replayReady).toBe(true)
  })

  it('does NOT double-append when the seed overlaps the cache (the regression)', () => {
    const cache = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'hello'), resultMsg('r1')])
    // Resume seed from disk: same transcript, but result frames are not on
    // disk, so the seed is u1 + a1 (overlap).
    const seed = [userMsg('u1-disk', 'hi'), asstMsg('a1', 'hello')]
    const after = replay(cache, seed)
    // u1 (prompt) dedups by content signature, a1 by uuid → no growth.
    expect(after.mirror.items.length).toBe(3)
    expect(ids(after)).toEqual(['u1', 'a1', 'r1'])
  })

  it('appends genuinely newer messages from the replay tail', () => {
    const cache = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    const seed = [asstMsg('a1', 'hello'), userMsg('u2-disk', 'again'), asstMsg('a2', 'sure')]
    const after = replay(cache, seed)
    expect(ids(after)).toEqual(['u1', 'a1', 'u2-disk', 'a2'])
  })

  it('prepends older messages when the cache was trimmed below the seed', () => {
    const cache = seedCache([asstMsg('a2', 'two'), asstMsg('a3', 'three')])
    const seed = [asstMsg('a1', 'one'), asstMsg('a2', 'two'), asstMsg('a3', 'three')]
    const after = replay(cache, seed)
    expect(ids(after)).toEqual(['a1', 'a2', 'a3'])
  })

  it('does NOT drop a legitimate repeated prompt in the strictly-newer slice', () => {
    // Clean reconnect: cache ends after a turn whose prompt was "ok". The
    // server slices strictly-after and the NEXT turn happens to also start
    // with "ok". Keying overlap on prompt CONTENT (instead of disk-stable
    // uuid) would treat the second "ok" as an overlap and silently eat the
    // whole new turn. Anchoring only on uuid keeps it.
    const cache = seedCache([userMsg('u1', 'ok'), asstMsg('a1', 'done')])
    const slice = [userMsg('u2', 'ok'), asstMsg('a2', 'done again')]
    const after = replay(cache, slice)
    expect(after.mirror.items.length).toBe(4)
    expect(ids(after)).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  it('handles older + overlap + newer in one payload (the common 200-cache / 500-seed case)', () => {
    // localStorage trims to 200 messages but the disk seed takes historyCap
    // (500), so a long session's full replay reaches BOTH further back than
    // the cache AND forward of it. Exercises prepend-then-append in one pass.
    const cache = seedCache([asstMsg('a2', 'two'), asstMsg('a3', 'three')])
    const seed = [
      asstMsg('a1', 'one'), // older
      asstMsg('a2', 'two'), asstMsg('a3', 'three'), // overlap (dropped)
      asstMsg('a4', 'four'), asstMsg('a5', 'five'), // newer
    ]
    const after = replay(cache, seed)
    expect(ids(after)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5'])
  })

  it('preserves an in-progress liveTurn across a benign replay merge (no result in newer)', () => {
    // Switching panels mid-stream unmounts the Chat → unsubscribe → resubscribe
    // → REPLAY_REPLACE. The live turn's partial text lives ONLY in liveTurn
    // (stream_event deltas never enter the history ring, so the replay cannot
    // carry it). Nulling liveTurn on every merge wiped the in-progress draft
    // even though the turn was still running server-side. A replay whose newer slice
    // has no `result` cannot mean the turn ended — keep the accumulated text.
    const state = seedWithLiveTurn([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    const after = replay(state, [userMsg('u1-disk', 'hi'), asstMsg('a1', 'hello')])
    expect(main(after.mirror).liveTurn?.flushedText).toEqual([{ text: 'partial' }])
  })

  it('still clears liveTurn when the replay newer slice carries a result (turn ended)', () => {
    const state = seedWithLiveTurn([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    const after = replay(state, [
      userMsg('u1-disk', 'hi'),
      asstMsg('a1', 'hello'),
      resultMsg('r1'),
    ])
    expect(main(after.mirror).liveTurn).toBeNull()
  })

  it('does NOT clear a current liveTurn on a result in the OLDER (prepended) slice', () => {
    // Cache was trimmed below the seed: the replay reaches back into a PREVIOUS
    // turn whose result lands in the older slice. That result predates the
    // current turn — clearing liveTurn for it would drop the in-progress text.
    const state = seedWithLiveTurn([asstMsg('a2', 'two'), asstMsg('a3', 'three')])
    const after = replay(state, [
      asstMsg('a1', 'one'),
      resultMsg('r1'),
      asstMsg('a2', 'two'),
      asstMsg('a3', 'three'),
    ])
    expect(main(after.mirror).liveTurn?.flushedText).toEqual([{ text: 'partial' }])
  })
})

// ---------------------------------------------------------------------------
// Prompt-only transcripts (no assistant/system/result frame at all — a turn
// that never produced any output, e.g. the model didn't respond before the
// server restarted). With no disk-stable anchor, splitReplayAgainstCache's
// uuid-anchor path finds no overlap, so a restart re-seed replay used to be
// treated as strictly-newer and appended — duplicating the user bubble on
// every reconnect (the "I see three copies of my message" bug).
// ---------------------------------------------------------------------------

describe('splitReplayAgainstCache: no-anchor prompt-only fallback', () => {
  it('drops a re-send of an already-cached prompt (different uuid, same text)', () => {
    // Cache holds the server-minted-uuid copy; the disk seed carries the SDK
    // uuid. Same logical message, no anchor to bridge them.
    const cache = seedCache([userMsg('srv-minted', 'hi')])
    const incoming = [userMsg('disk-sdk-uuid', 'hi')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual([])
  })

  it('drops a full multi-prompt overlap (same sequence, different uuids)', () => {
    const cache = seedCache([userMsg('s1', 'one'), userMsg('s2', 'two')])
    const incoming = [userMsg('d1', 'one'), userMsg('d2', 'two')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual([])
  })

  it('does NOT drop a different-text prompt (append it — could be a new turn)', () => {
    const cache = seedCache([userMsg('s1', 'hi')])
    const incoming = [userMsg('d1', 'totally different')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual(incoming)
  })

  it('does NOT fire when a disk-stable anchor exists (leave it to the anchor path)', () => {
    // An assistant frame is present → the fallback must not signature-match
    // the prompt and swallow a legitimate new same-text turn.
    const cache = seedCache([userMsg('s1', 'ok'), asstMsg('a1', 'done')])
    const incoming = [userMsg('d2', 'ok'), asstMsg('a2', 'again')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    // a2 is not in the cache → no anchor overlap → whole payload is newer.
    expect(older).toEqual([])
    expect(newer).toEqual(incoming)
  })

  it('drops a re-send of an image-only prompt only when the image matches', () => {
    // Regression: plain-text signatures collapse every image-only prompt onto
    // '' and would drop a genuinely different image. The richer fingerprint
    // distinguishes different images, so a different image is appended (not
    // lost), while the same image is still deduped.
    const sameA = imageMsg('d-same', 'AAAA')
    const diffB = imageMsg('d-diff', 'BBBB')
    expect(splitReplayAgainstCache([sameA], seedCache([imageMsg('s', 'AAAA')]).mirror.items).newer).toEqual([])
    expect(splitReplayAgainstCache([diffB], seedCache([imageMsg('s', 'AAAA')]).mirror.items).newer).toEqual([diffB])
  })

  it('does NOT drop a same-text prompt with a different image attachment', () => {
    // text + image-A vs text + image-B: identical text, different image. The
    // fingerprint differs on the image digest, so the new message is appended.
    function textImage(uuid: string, text: string, data: string): SdkMessage {
      return {
        type: 'user',
        uuid,
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'text', text },
            { type: 'image', source: { type: 'base64', data, media_type: 'image/png' } },
          ],
        },
      } as unknown as SdkMessage
    }
    const cache = seedCache([textImage('s1', 'look', 'AAAA')])
    const incoming = [textImage('d1', 'look', 'BBBB')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual(incoming)
  })
})

describe('reducer: prompt-only replay does not stack duplicates', () => {
  it('original prompt + two restart replays stays at one bubble (the 3-copies bug)', () => {
    // 1) The original send broadcasts the prompt under a server-minted uuid.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: userMsg('srv-minted', 'hi') })
    expect(ids(state)).toEqual(['srv-minted'])
    // 2) Server restart re-seeds the ring from disk (SDK uuid) and the client
    //    reconnects — twice (server auto-recover + client resume, the
    //    double-spawn seen in production logs). Each reconnect replays the
    //    same prompt under the disk uuid.
    state = replay(state, [userMsg('disk-sdk-uuid', 'hi')])
    state = replay(state, [userMsg('disk-sdk-uuid', 'hi')])
    expect(ids(state)).toEqual(['srv-minted'])
    expect(state.mirror.items.filter((it) => it.msg.type === 'user')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// uuid-bridged prompt overlap (#3): when the resume-seed rewrite makes the
// replay's prompt uuid match the cache's (server-minted) uuid, the anchor path
// detects the prompt overlap the same way it detects assistant overlap — no
// dup, and the missed assistant reply is appended. Un-bridged (mismatched
// uuid) sessions still rely on the signature fallback below.
// ---------------------------------------------------------------------------

describe('splitReplayAgainstCache: uuid-bridged prompt overlap (#3)', () => {
  it('drops a re-sent prompt and appends the missed assistant (matching uuid)', () => {
    // The #3 shape: cache holds the prompt (no assistant reply landed before a
    // restart); the resume-seed replay carries the SAME prompt uuid (bridged)
    // plus the assistant the client missed. The prompt overlaps → dropped; the
    // assistant is newer → appended. No duplicate prompt.
    const cache = seedCache([userMsg('U-shared', 'hi')])
    const incoming = [userMsg('U-shared', 'hi'), asstMsg('a1', 'reply')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer.map((m) => m.uuid)).toEqual(['a1'])
  })

  it('two same-text turns with different uuids are NOT collapsed (uuid disambiguates)', () => {
    // cache ends in an "ok" prompt; the replay's "ok" is a GENUINE new turn
    // (different uuid). Uuid matching (unlike signatures) keeps it.
    const cache = seedCache([userMsg('u1', 'ok')])
    const incoming = [userMsg('u2', 'ok'), asstMsg('a2', 'again')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    // u2 is a new turn (uuid not in cache) → no overlap → appended alongside a2.
    expect(newer.map((m) => m.uuid)).toEqual(['u2', 'a2'])
  })

  it('un-bridged (mismatched uuid) prompt-only still falls to the signature fallback', () => {
    // Old / desynced session: ring re-seeded from disk carries the SDK uuid
    // (V), cache holds the server-minted uuid (U). Uuid path can't match →
    // no disk-stable anchor on either side → signature fallback drops the dup.
    const cache = seedCache([userMsg('U-server', 'hi')])
    const incoming = [userMsg('V-disk', 'hi')]
    const { older, newer } = splitReplayAgainstCache(incoming, cache.mirror.items)
    expect(older).toEqual([])
    expect(newer).toEqual([])
  })
})

describe('reducer: CLEAR_TRANSCRIPT', () => {
  it('wipes both layers and marks the transcript ready (replayReady=true)', () => {
    // /clear resets the session to a fresh, live, empty state. Unlike RESET
    // (which leaves replayReady=false for the incoming replay), there is no
    // pending replay after a clear — the empty-state should show, not the
    // skeleton.
    let state = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    state = applyOptimistic(state, 'pending turn', 'optimistic:p1')
    expect(renderedItems(state).length).toBeGreaterThan(0)
    expect(state.mirror.pidToToolUseId.size).toBe(0)
    expect(state.mirror.replayReady).toBe(true)

    const after = reduceSessionState(state, { type: 'CLEAR_TRANSCRIPT' })

    expect(after.mirror.items).toEqual([])
    expect(after.mirror.messages).toEqual([])
    expect(after.mirror.replayReady).toBe(true)
    expect(after.intent.pendingPlaceholders.size).toBe(0)
    expect(isEmpty(after.mirror.toolStatus)).toBe(true)
    expect(isEmpty(after.mirror.activeSubagents)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// api_retry is a TRANSIENT frame routed to `mirror.apiRetry`, NOT items /
// messages / IDB — keeping the transcript append-only (no in-place replace,
// no supersession tracking).
// ---------------------------------------------------------------------------

describe('reducer: EVICT_MESSAGES (refusal-fallback retraction)', () => {
  function toolUseMsg(uuid: string, toolUseId: string): SdkMessage {
    return {
      type: 'assistant',
      uuid,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: {} }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
  }

  it('removes the listed uuids from items and messages', () => {
    let state = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'partial'), asstMsg('a2', 'more partial')])
    expect(ids(state)).toEqual(['u1', 'a1', 'a2'])
    state = reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: ['a1', 'a2'] })
    expect(ids(state)).toEqual(['u1'])
    expect(state.mirror.messages.map((m) => m.uuid)).toEqual(['u1'])
  })

  it('drops toolUseId-keyed indexes whose owner frames were evicted, keeps the rest', () => {
    // Live turn: tool t1 (keep) + tool t2 (evicted with its frames).
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: userMsg('u1', 'go') })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: toolUseMsg('a1', 't1'),
    })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'user',
        uuid: 'r1',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        parent_tool_use_id: 't1',
      } as unknown as SdkMessage,
    })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: toolUseMsg('a2', 't2'),
    })
    expect(state.mirror.toolStatus.has('t2')).toBe(true)

    // The refused leg = [a2] (t2's tool_use). Evicting it must drop t2's
    // indexes while t1's survive.
    state = reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: ['a2'] })
    expect(ids(state)).toEqual(['u1', 'a1', 'r1'])
    expect(state.mirror.toolStatus.has('t1')).toBe(true)
    expect(state.mirror.toolStatus.has('t2')).toBe(false)
  })

  it('is identity-stable for absent uuids (late/duplicate frames)', () => {
    const state = seedCache([userMsg('u1', 'hi')])
    const after = reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: ['nope'] })
    expect(after).toBe(state)
  })

  it('empty uuid list is a no-op', () => {
    const state = seedCache([userMsg('u1', 'hi')])
    expect(reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: [] })).toBe(state)
  })
})

describe('reducer: api_retry transient slot', () => {
  it('routes api_retry to the slot, not items/messages', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hi') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: apiRetryMsg('r1') })
    // Slot holds the frame; items/messages untouched.
    expect(state.mirror.apiRetry?.uuid).toBe('r1')
    expect(ids(state)).toEqual(['a1'])
    expect(state.mirror.messages.map((m) => m.uuid)).toEqual(['a1'])
  })

  it('overwrites the slot on consecutive api_retry (latest wins, no in-place replace)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: apiRetryMsg('r1', 1, 1000) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: apiRetryMsg('r2', 2, 2000) })
    expect(state.mirror.apiRetry?.uuid).toBe('r2')
    expect((state.mirror.apiRetry as { attempt?: number }).attempt).toBe(2)
    expect(ids(state)).toEqual([]) // neither retry entered items
  })

  it('clears the slot when a non-retry message lands (retry cycle ended)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: apiRetryMsg('r1') })
    expect(state.mirror.apiRetry).not.toBeNull()
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'done') })
    expect(state.mirror.apiRetry).toBeNull()
    expect(ids(state)).toEqual(['a1']) // the assistant appended; no stale retry in items
  })

  it('replay: api_retry mid-payload sets then clears the slot; trailing api_retry keeps it', () => {
    // [api_retry, assistant] → slot set then cleared; items has only assistant.
    let state = replay(createInitialSessionState('s'), [apiRetryMsg('r1'), asstMsg('a1', 'ok')])
    expect(state.mirror.apiRetry).toBeNull()
    expect(ids(state)).toEqual(['a1'])
    // Replay ending in api_retry (turn in-progress) → slot stays set.
    state = replay(createInitialSessionState('s2'), [asstMsg('a2', 'x'), apiRetryMsg('r2')])
    expect(state.mirror.apiRetry?.uuid).toBe('r2')
    expect(ids(state)).toEqual(['a2'])
  })

  it('head page drops historical api_retry (never an item, never sets the slot)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'tail', generation: 0, headSeq: 3,
      messages: [{ seq: 2, msg: asstMsg('a1', 'anchor') }], hasMore: false, tombstones: [],
    })
    state = reduceSessionState(state, {
      type: 'WINDOW_PAGE', at: 'head', generation: 0, headSeq: 3,
      messages: [{ seq: 0, msg: apiRetryMsg('old-r') }, { seq: 1, msg: asstMsg('old-a', 'older') }], hasMore: false, tombstones: [],
    })
    expect(ids(state)).toEqual(['old-a', 'a1']) // old-r dropped, no slot set
    expect(state.mirror.apiRetry).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// thinking_tokens is a TRANSIENT live progress signal (thinking-block token
// estimate), routed to `mirror.thinkingTokens` for the WorkingBubble — same
// discipline as api_retry: never an item, never in the ordered message log.
// Unlike api_retry it is NOT cleared by every other message (stream_event
// deltas interleave with the estimates during the same thinking phase —
// clearing on them would flicker). It clears at any main-thread block
// boundary (ANY content_block_start — the block it described is over, and a
// stale estimate must not ride into the next tool call — or the per-block
// durable `assistant` finalize, which also covers reconnect replays and
// includePartialMessages:false sessions) and on `result`. NOT on `user`:
// steer echoes / queued-input echoes / <task-notification> injections are
// parentless user frames that arrive mid-block. Sidechain frames never clear
// the slot; SETS are origin-blind (the frame carries no parent).
// ---------------------------------------------------------------------------

describe('reducer: thinking_tokens transient slot', () => {
  it('routes thinking_tokens to the slot, not items', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hi') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 4200) })
    expect(state.mirror.thinkingTokens).toBe(4200)
    expect(ids(state)).toEqual(['a1'])
  })

  it('overwrites the slot on consecutive estimates (latest wins)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 100) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt2', 250) })
    expect(state.mirror.thinkingTokens).toBe(250)
    expect(ids(state)).toEqual([])
  })

  it('keeps the estimate across interleaved stream_event deltas (no flicker)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'delta') })
    expect(state.mirror.thinkingTokens).toBe(500)
  })

  function blockStartMsg(uuid: string, contentBlock: Record<string, unknown>, parent?: string): SdkMessage {
    return {
      type: 'stream_event',
      uuid,
      ...(parent != null ? { parent_tool_use_id: parent } : {}),
      event: { type: 'content_block_start', index: 0, content_block: contentBlock },
    } as unknown as SdkMessage
  }

  it('clears the estimate when a text block starts (the thinking block it described is over)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: blockStartMsg('se1', { type: 'text', text: '' }) })
    expect(state.mirror.thinkingTokens).toBeNull()
  })

  it('clears the estimate when a tool_use block starts (the "~N tok" chip must not ride through a tool call)', () => {
    // Regression: a long tool call (Bash sleep, …) left the last thinking
    // estimate on the WorkingBubble for the whole run ("Calling Bash… ~26
    // tok"), because nothing cleared the slot between the thinking block's
    // end and the tool_result's `user` frame at the very end.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 26) })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: blockStartMsg('se1', { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }),
    })
    expect(state.mirror.thinkingTokens).toBeNull()
  })

  it('clears the estimate when a NEW thinking block starts (one block\'s total must not ride the next)', () => {
    // SDKThinkingTokensMessage: "estimated_tokens is the running total for the
    // current thinking block". A new block start is a block boundary — the old
    // total is stale, and if the new block streams no estimates of its own
    // (not every model digests estimated_tokens) nothing would overwrite it.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: blockStartMsg('se1', { type: 'thinking', thinking: '' }),
    })
    expect(state.mirror.thinkingTokens).toBeNull()
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt2', 76) })
    expect(state.mirror.thinkingTokens).toBe(76)
  })

  it('clears the estimate on a redacted_thinking block start (same block-boundary rule)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: blockStartMsg('se1', { type: 'redacted_thinking', data: '' }),
    })
    expect(state.mirror.thinkingTokens).toBeNull()
  })

  it('a sidechain content_block_start does not clear the main-thread estimate', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: blockStartMsg('se1', { type: 'text', text: '' }, 'toolu_sub_1'),
    })
    expect(state.mirror.thinkingTokens).toBe(500)
  })

  it('clears on the per-block assistant finalize (durable boundary — covers missed stream_events)', () => {
    // SDKAssistantMessage: "one assistant message per completed content block".
    // Unlike stream_events this frame is ring-persisted, so it also runs on a
    // reconnect replay (missed content_block_starts are never re-served) and
    // in includePartialMessages:false sessions — without it a stale "~N tok"
    // rides a whole tool call (the original bug) on those paths.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'text') })
    expect(state.mirror.thinkingTokens).toBeNull()
  })

  it('a sidechain user frame (parent set) does not clear the main-thread estimate', () => {
    // A subagent's tool_result is a `user` frame with parent_tool_use_id set;
    // it must not null the main thread's live estimate. Top-level user frames
    // (new turn) still do — pinned by the result/new-turn test below.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'user',
        uuid: 'u-sub',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_sub', content: '' }] },
        parent_tool_use_id: 'toolu_sub_1',
      } as unknown as SdkMessage,
    })
    expect(state.mirror.thinkingTokens).toBe(500)
  })

  it('a sidechain assistant finalize (parent set) does not clear the main-thread estimate', () => {
    // A subagent's per-block `assistant` finalize must not null the main
    // thread's live estimate — the assistant-clear branch is main-thread-only
    // for the same reason the two sidechain clears above are.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'assistant',
        uuid: 'a-sub',
        message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] },
        parent_tool_use_id: 'toolu_sub_1',
      } as unknown as SdkMessage,
    })
    expect(state.mirror.thinkingTokens).toBe(500)
  })

  it('clears the slot on the result frame (turn end)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 500) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultMsg('r1') })
    expect(state.mirror.thinkingTokens).toBeNull()
  })

  it('a top-level user frame mid-block does NOT clear (steer echo / task-notification injection)', () => {
    // SessionManager.send() broadcasts the user echo immediately — mid-block
    // when the model is still thinking — and the harness injects
    // <task-notification> user frames the same way. Clearing on `user` would
    // wipe a live estimate until the next one (seconds during a ping-only
    // stretch). Real turn changes are covered by `result` + the block
    // boundaries; the new turn's first content_block_start clears anyway.
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: thinkingTokensMsg('tt1', 700) })
    state = reduceSessionState(state, { type: 'MESSAGE', message: userMsg('u1', 'steer') })
    expect(state.mirror.thinkingTokens).toBe(700)
  })

  it('ignores malformed estimates (non-numeric) instead of crashing', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'system', subtype: 'thinking_tokens', uuid: 'tt1', estimated_tokens: 'many' } as unknown as SdkMessage,
    })
    expect(state.mirror.thinkingTokens).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// tool_progress is a per-tool liveness ping — never a transcript item, on
// either the live or the replay path.
// ---------------------------------------------------------------------------

describe('reducer: tool_progress dropped', () => {
  it('never creates an item for tool_progress frames', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'tool_progress', uuid: 'tp1', tool_use_id: 'tu1', tool_name: 'Bash', elapsed_time_seconds: 3 } as unknown as SdkMessage,
    })
    expect(ids(state)).toEqual([])
    expect(state.mirror.messages).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Refusal-fallback retraction runs INSIDE applyMessage: assistant
// `supersedes` and system `model_refusal_fallback.retracted_message_uuids`
// both evict the refused leg's already-streamed partials on arrival, so the
// live path AND replay/disk-loaded transcripts stay consistent.
// ---------------------------------------------------------------------------

describe('reducer: refusal-fallback eviction on message arrival', () => {
  it('model_refusal_fallback evicts retracted uuids but keeps the fallback frame itself', () => {
    let state = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'refused partial'), asstMsg('a2', 'more partial')])
    expect(ids(state)).toEqual(['u1', 'a1', 'a2'])
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'system',
        subtype: 'model_refusal_fallback',
        uuid: 'mrf1',
        trigger: 'refusal',
        direction: 'retry',
        original_model: 'claude-opus-5',
        fallback_model: 'claude-sonnet-5',
        retracted_message_uuids: ['a1', 'a2'],
        content: 'refused; retrying',
      } as unknown as SdkMessage,
    })
    // The notice stays as the canonical record; the refused leg is gone.
    expect(ids(state)).toEqual(['u1', 'mrf1'])
  })

  it('assistant supersedes evicts the superseded uuids on arrival', () => {
    let state = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'refused partial')])
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'assistant',
        uuid: 'a2',
        message: { role: 'assistant', content: [{ type: 'text', text: 'replacement' }] },
        parent_tool_use_id: null,
        supersedes: ['a1'],
      } as unknown as SdkMessage,
    })
    expect(ids(state)).toEqual(['u1', 'a2'])
  })

  it('model_refusal_fallback without retracted uuids is a pure render item (no eviction)', () => {
    let state = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'partial')])
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'system', subtype: 'model_refusal_fallback', uuid: 'mrf1',
        original_model: 'm-a', fallback_model: 'm-b', content: 'older CLI, no uuids',
      } as unknown as SdkMessage,
    })
    expect(ids(state)).toEqual(['u1', 'a1', 'mrf1'])
  })

  it('unknown retracted uuids are a no-op (idempotent eviction)', () => {
    const state = seedCache([userMsg('u1', 'hi')])
    const after = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'system', subtype: 'model_refusal_fallback', uuid: 'mrf1',
        retracted_message_uuids: ['nope-1', 'nope-2'], content: 'x',
      } as unknown as SdkMessage,
    })
    expect(ids(after)).toEqual(['u1', 'mrf1'])
  })
})

describe('reducer: a task_notification for ONE async agent leaves the OTHER background agent untouched', () => {
  const agentToolUse = (id: string, uuid: string): SdkMessage => ({
    type: 'assistant',
    uuid,
    receivedAt: 0,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'do work' } }] },
  }) as unknown as SdkMessage
  const agentAck = (toolUseId: string, uuid: string): SdkMessage => ({
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    receivedAt: 1_000,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Async agent launched successfully' }] },
  }) as unknown as SdkMessage
  const result = (uuid: string): SdkMessage => ({ type: 'result', subtype: 'success', uuid, receivedAt: 2_000 }) as unknown as SdkMessage
  const notif = (toolUseId: string, uuid: string): SdkMessage => ({
    type: 'system',
    subtype: 'task_notification',
    uuid,
    task_id: 't-1',
    tool_use_id: toolUseId,
    status: 'completed',
    summary: 'done',
    output_file: '',
    receivedAt: 3_000,
  }) as unknown as SdkMessage

  it('keeps the second agent pending after the first completes', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentAck('tu_a', 'u1') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_b', 'a2') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentAck('tu_b', 'u2') })
    // D2-B: acks skipped; TASKS_SNAPSHOT flips both running→background.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [
        { taskId: 't-a', toolUseId: 'tu_a', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi,
        { taskId: 't-b', toolUseId: 'tu_b', description: 'do work', status: 'running', isBackgrounded: true, updatedAt: 0 } as TaskRecordUi,
      ],
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('background')
    expect(state.mirror.activeSubagents.get('tu_b')?.status).toBe('background')

    // Parent turn ends → both sweep to pending.
    state = reduceSessionState(state, { type: 'MESSAGE', message: result('r1') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('pending')
    expect(state.mirror.activeSubagents.get('tu_b')?.status).toBe('pending')

    // Agent A completes → its record flips to done; B must STAY pending.
    state = reduceSessionState(state, { type: 'MESSAGE', message: notif('tu_a', 'n1') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('done')
    expect(state.mirror.activeSubagents.get('tu_b')?.status).toBe('pending')

    // WorkingBubble waiting = any pending/background subagent still present.
    const stillRunning = Array.from(state.mirror.activeSubagents.values())
      .filter((s) => s.status === 'pending' || s.status === 'background')
    expect(stillRunning.map((s) => s.toolUseId)).toContain('tu_b')
  })
})

// ---------------------------------------------------------------------------
// TASKS_SNAPSHOT — the dedicated `tasks` WS channel carries full task-list
// snapshots (server-side session.tasks). The reducer stores the list AND
// enriches matching activeSubagent records: taskId / lastToolName join by
// toolUseId, and an isBackgrounded flag flips a
// 'running' record to 'background' (the SDK's backgrounding signal) —
// including RESCUING a record the backgrounding ack tool_result just
// mis-settled to done/interrupted (the tool_result-before-snapshot race).
// ---------------------------------------------------------------------------

describe('reducer: TASKS_SNAPSHOT', () => {
  const agentToolUse = (id: string, uuid: string): SdkMessage => ({
    type: 'assistant',
    uuid,
    receivedAt: 0,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'do work' } }] },
  }) as unknown as SdkMessage

  const task = (overrides: Partial<TaskRecordUi> = {}): TaskRecordUi => ({
    taskId: 't-1',
    description: 'work',
    status: 'running',
    updatedAt: 0,
    ...overrides,
  })

  const result = (uuid: string): SdkMessage =>
    ({ type: 'result', subtype: 'success', uuid, receivedAt: 2_000 }) as unknown as SdkMessage

  it('sweep keeps a running record pending when the server tracks it as a live background task', () => {
    let state = createInitialSessionState('s1')
    // snapshot 先到(mirror.tasks 有任务),seed 后到(记录 running)
    state = reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true, status: 'running' })] })
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('running')
    // result 帧 → turn-end sweep
    state = reduceSessionState(state, { type: 'MESSAGE', message: result('r1') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('pending')
  })

  it('sweep still interrupts a running record with no live background task', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: result('r1') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('interrupted')
  })

  it('sets mirror.tasks and enriches a matching running subagent to background (isBackgrounded)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('running')

    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true, lastToolName: 'Read' })],
    })

    expect(state.mirror.tasks).toHaveLength(1)
    expect(state.mirror.tasks[0]).toMatchObject({ taskId: 't-1', lastToolName: 'Read' })
    expect(state.mirror.activeSubagents.get('tu_a')).toMatchObject({
      taskId: 't-1',
      lastToolName: 'Read',
      status: 'background', // flipped by the SDK's backgrounding signal
    })
  })

  it('flips the enriched record to isAsync:true when backgrounding (running → background)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    // No run_in_background flag on the input → isAsync starts undefined.
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBeUndefined()

    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true })],
    })

    // A record the snapshot flips to 'background' IS async work — the mode
    // badge must say 'async', not the defaulted 'sync'.
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('background')
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBe(true)
  })

  it('marks a rescued record isAsync:true too (done → background rescue)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    // The backgrounding ack tool_result lands first and mis-settles the record.
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'user',
        uuid: 'u1',
        receivedAt: 1_000,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'running in the background', is_error: false }] },
      } as unknown as SdkMessage,
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('done')
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBeUndefined()

    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true })],
    })

    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('background')
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBe(true)
  })

  it('rescues a record the backgrounding ack just mis-settled (done → background, bogus result cleared)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    // The backgrounding ack tool_result lands FIRST (the losing branch of the
    // tool_result / tasks-snapshot race): a synchronous subagent's ack
    // doesn't match the async launch-ack signature, so the result-merge
    // branch settles the record as done with the ack text as its result.
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'user',
        uuid: 'u1',
        receivedAt: 1_000,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'running in the background', is_error: false }] },
      } as unknown as SdkMessage,
    })
    const settled = state.mirror.activeSubagents.get('tu_a')
    expect(settled?.status).toBe('done')
    expect(settled?.result).toMatchObject({ isError: false })

    // The tasks snapshot (task_updated is_backgrounded, still live) arrives
    // after — it must contradict the bogus terminal state and resurrect the
    // record, clearing the ack-written endedAt/result.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true, lastToolName: 'Bash' })],
    })
    const rescued = state.mirror.activeSubagents.get('tu_a')
    expect(rescued?.status).toBe('background')
    expect(rescued?.result).toBeUndefined()
    expect(rescued?.endedAt).toBeUndefined()
    expect(rescued?.lastToolName).toBe('Bash')
  })

  it('rescues an interrupted record when the task was actually backgrounded (turn-end sweep was wrong)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    // Parent turn ends while the subagent is still 'running' → the sweep
    // guesses 'interrupted'…
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'result', subtype: 'success', uuid: 'r1', receivedAt: 1_000 } as unknown as SdkMessage,
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('interrupted')

    // …but the task record says it was backgrounded and is still live —
    // the sweep's guess is overridden.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true })],
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('background')
  })

  it('does NOT resurrect a genuinely settled record when the task record is terminal', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'user',
        uuid: 'u1',
        receivedAt: 1_000,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'all done', is_error: false }] },
      } as unknown as SdkMessage,
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('done')

    // A completed task record — even one that WAS backgrounded before it
    // finished — must not flip a done record back to 'background'.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', status: 'completed', isBackgrounded: true })],
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('done')
    expect(state.mirror.activeSubagents.get('tu_a')?.result).toMatchObject({ isError: false })
  })

  it('enriches without flipping when the record is settled and the task is NOT backgrounded', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'result', subtype: 'success', uuid: 'r1', receivedAt: 1_000 } as unknown as SdkMessage,
    })
    // Result sweep: a still-'running' (no async ack) subagent when the parent
    // turn ends → 'interrupted' by the sweep. The task record is live but
    // NOT backgrounded, so the sweep's verdict stands.
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('interrupted')

    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', lastToolName: 'Bash' })],
    })
    // interrupted stays interrupted (only a backgrounded live task rescues).
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('interrupted')
    expect(state.mirror.activeSubagents.get('tu_a')?.lastToolName).toBe('Bash')
  })

  it('clears lastToolName on the enriched record when the task is terminal', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', lastToolName: 'Bash' })],
    })
    expect(state.mirror.activeSubagents.get('tu_a')?.lastToolName).toBe('Bash')

    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', status: 'completed', lastToolName: 'Bash' })],
    })
    const rec = state.mirror.activeSubagents.get('tu_a')
    expect(rec?.lastToolName).toBeUndefined()
    expect(rec?.taskId).toBe('t-1') // identity joins survive the terminal clear
  })

  it('is identity-stable when the same snapshot arrives twice (no rerender churn)', () => {
    let state = createInitialSessionState('s1')
    const tasks = [task({ toolUseId: 'tu_none' })]
    state = reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks })
    const again = reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks })
    expect(again).toBe(state) // same reference — nothing changed
  })

  it('CLEAR_TRANSCRIPT resets mirror.tasks to []', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks: [task()] })
    expect(state.mirror.tasks).toHaveLength(1)
    state = reduceSessionState(state, { type: 'CLEAR_TRANSCRIPT' })
    expect(state.mirror.tasks).toEqual([])
  })

  // ── terminal snapshot settles a stranded record ────────────────────────
  //
  // The task map is the liveness authority; a terminal entry means the work
  // is over even when no completion signal reached the transcript. Without
  // this the row spins forever and the WorkingBubble sticks on "Waiting..."
  // (the CLI does not reliably emit task_notification for Agent-launched
  // background subagents — see server/subagent-watcher.ts).

  const bg = (toolUseId: string): { state: ReturnType<typeof createInitialSessionState> } => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse(toolUseId, `a-${toolUseId}`) })
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId, isBackgrounded: true })],
    })
    return { state }
  }

  it('settles a background record when the task goes terminal (completed → done)', () => {
    let { state } = bg('tu_a')
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('background')
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_a', isBackgrounded: true, status: 'completed', endedAt: 9_000 })],
    })
    expect(state.mirror.activeSubagents.get('tu_a')).toMatchObject({ status: 'done', endedAt: 9_000 })
  })

  it('settles a pending (post-turn-end) record so Waiting can collapse', () => {
    let { state } = bg('tu_p')
    state = reduceSessionState(state, { type: 'MESSAGE', message: result('r1') })
    expect(state.mirror.activeSubagents.get('tu_p')?.status).toBe('pending')
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_p', isBackgrounded: true, status: 'failed', endedAt: 9_000 })],
    })
    expect(state.mirror.activeSubagents.get('tu_p')?.status).toBe('interrupted')
  })

  it("maps a swept 'stopped' task to done when a result was captured, interrupted otherwise", () => {
    // The Stop-hook sweep uses 'stopped' for "left the in-flight set, outcome
    // unknown". A record that already captured output ended fine — only the
    // bookend was lost — so it must not render as an error.
    let withResult = bg('tu_r').state
    // A child assistant frame is how an async subagent's real output lands in
    // `result` — use the real path rather than seeding the record by hand.
    withResult = reduceSessionState(withResult, {
      type: 'MESSAGE',
      message: {
        type: 'assistant',
        uuid: 'a-child',
        parent_tool_use_id: 'tu_r',
        receivedAt: 5_000,
        message: { role: 'assistant', content: [{ type: 'text', text: 'child output' }] },
      } as unknown as SdkMessage,
    })
    expect(withResult.mirror.activeSubagents.get('tu_r')?.result).toBeDefined()
    withResult = reduceSessionState(withResult, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_r', isBackgrounded: true, status: 'stopped', endedAt: 9_000 })],
    })
    expect(withResult.mirror.activeSubagents.get('tu_r')?.status).toBe('done')

    let noResult = bg('tu_n').state
    noResult = reduceSessionState(noResult, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_n', isBackgrounded: true, status: 'stopped', endedAt: 9_000 })],
    })
    expect(noResult.mirror.activeSubagents.get('tu_n')?.status).toBe('interrupted')
  })

  it('does NOT settle a sync running record (its tool_result still has to merge)', () => {
    // A sync subagent's real output arrives as the Agent tool_result, and that
    // merge branch requires status 'running' — settling here first would
    // swallow the output. Stranded sync records are the turn-end sweep's job.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_s', 'a-s') })
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_s', isBackgrounded: false, status: 'completed', endedAt: 9_000 })],
    })
    expect(state.mirror.activeSubagents.get('tu_s')?.status).toBe('running')
  })

  it('leaves a dismissed record alone', () => {
    let { state } = bg('tu_d')
    state = reduceSessionState(state, { type: 'DISMISS_SUBAGENT', toolUseId: 'tu_d' })
    expect(state.mirror.activeSubagents.get('tu_d')?.status).toBe('dismissed')
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_d', isBackgrounded: true, status: 'completed', endedAt: 9_000 })],
    })
    expect(state.mirror.activeSubagents.get('tu_d')?.status).toBe('dismissed')
  })

  it('a later real task_notification still overwrites a snapshot-settled record', () => {
    // The snapshot settles without completion data; the notification is the
    // only frame carrying the real output, so it must win.
    let { state } = bg('tu_o')
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_o', isBackgrounded: true, status: 'stopped', endedAt: 9_000 })],
    })
    expect(state.mirror.activeSubagents.get('tu_o')?.status).toBe('interrupted')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'system',
        subtype: 'task_notification',
        task_id: 't-1',
        tool_use_id: 'tu_o',
        status: 'completed',
        summary: 'the real output',
        receivedAt: 30_000,
      } as unknown as SdkMessage,
    })
    const settled = state.mirror.activeSubagents.get('tu_o')
    expect(settled?.status).toBe('done')
    expect(settled?.endedAt).toBe(30_000)
    expect(settled?.result?.content).toBe('the real output')
  })
})

// ---------------------------------------------------------------------------
// Replay ordering — a backgrounded synchronous subagent must survive a hard
// refresh. On replay the ring re-applies, in order: the detach ack tool_result
// (which the result-merge branch mis-settles to 'done' with the ack text as
// its result, because the detach ack doesn't match the launch-ack signature),
// then the task_notification (the authoritative completion, carrying the real
// result/summary), then a TERMINAL tasks-snapshot. The rescueSettled path in
// TASKS_SNAPSHOT only fires on a NON-terminal is_backgrounded snapshot, so on
// replay (where the task already finished) it never re-opens the record. If
// the completion branch skips the 'done' record, the real output is lost and
// the card permanently shows the detach ack as its result.
// ---------------------------------------------------------------------------

describe('reducer: replay ordering — backgrounded subagent survives refresh', () => {
  const agentToolUse = (id: string): SdkMessage => ({
    type: 'assistant',
    uuid: `a-${id}`,
    receivedAt: 0,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'do work' } }] },
  }) as unknown as SdkMessage

  const detachAck = (toolUseId: string, at: number): SdkMessage => ({
    type: 'user',
    uuid: 'u-ack',
    receivedAt: at,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Subagent moved to background', is_error: false }],
    },
  }) as unknown as SdkMessage

  const completionNotification = (toolUseId: string, at: number): SdkMessage => ({
    type: 'system',
    subtype: 'task_notification',
    uuid: 'sys-done',
    task_id: 't-1',
    tool_use_id: toolUseId,
    status: 'completed',
    summary: 'the real output',
    output_file: '/tmp/x',
    receivedAt: at,
  }) as unknown as SdkMessage

  it('re-applies the detach ack then the completion notification and keeps the REAL result', () => {
    let state = createInitialSessionState('s1')

    // 1. Sync Agent dispatch (no run_in_background → isAsync undefined).
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a') })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('running')

    // 2. Replay: the backgrounding detach ack tool_result. It does NOT match
    //    the launch-ack signature, so the result-merge branch mis-settles the
    //    record to 'done' with the ack text as its result.
    state = reduceSessionState(state, { type: 'MESSAGE', message: detachAck('tu_a', 1_000) })
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('done')
    expect(state.mirror.activeSubagents.get('tu_a')?.result?.content).toBe('Subagent moved to background')

    // 3. Replay: the real completion task_notification (kept in the ring).
    state = reduceSessionState(state, { type: 'MESSAGE', message: completionNotification('tu_a', 30_000) })

    // 4. Replay tail: terminal tasks-snapshot (no rescue — task is terminal).
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [{ taskId: 't-1', toolUseId: 'tu_a', description: 'work', status: 'completed', isBackgrounded: true, updatedAt: 0 }],
    })

    const rec = state.mirror.activeSubagents.get('tu_a')
    expect(rec?.status).toBe('done')
    expect(rec?.isAsync).toBe(true)
    expect(rec?.endedAt).toBe(30_000)
    // The card must show the REAL completion, not the detach ack text.
    expect(rec?.result?.content).toBe('the real output')
  })
})

describe('live turn segmented accumulator', () => {
  it('tags text deltas with their sidechain origin and flush coalesces adjacent same-origin segments', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-1', 'hello ') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: sidechainStreamEventMsg('se-2', 'child ') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-3', 'world') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    // 段保序:显示顺序与 delta 到达顺序一致
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'hello world' }])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
    // 相邻同源段合并:段数跟随主/子代理交替次数,不随 flush 次数或 delta 数增长
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-4', ' more') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'hello world more' }])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })

  it('unflushed chunks keep their origin tag until the flush moves them', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: sidechainStreamEventMsg('se-1', 'child') })
    expect(sub(state.mirror).liveTurn?.textChunks).toEqual([{ text: 'child' }])
    expect(main(state.mirror).liveTurn).toBeNull()
  })
})

describe('live turn finalized-text pruning', () => {
  function blockStartMsg(uuid: string, blockType: 'text' | 'thinking'): SdkMessage {
    return {
      type: 'stream_event',
      uuid,
      event: { type: 'content_block_start', content_block: { type: blockType } },
    } as unknown as SdkMessage
  }
  function toolUseOnlyMsg(uuid: string, toolUseId: string): SdkMessage {
    return {
      type: 'assistant',
      uuid,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: {} }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
  }
  /** main 'hello ' → side 'child ' → main 'world',一次 flush 落进 flushedText */
  function streamMixedTurn(state: ReturnType<typeof createInitialSessionState>): ReturnType<typeof createInitialSessionState> {
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-1', 'hello ') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: sidechainStreamEventMsg('se-2', 'child ') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-3', 'world') })
    return reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
  }

  it('drops finalized main-thread segments (flushed AND unflushed) but keeps sidechain ones', () => {
    let state = createInitialSessionState('s')
    state = streamMixedTurn(state)
    // ≤80ms flush 窗口内的未定稿尾巴:主线程 delta,尚未 flush
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se-4', ' tail') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hello world tail') })
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
    expect(main(state.mirror).liveTurn?.textChunks).toEqual([])
  })

  it('keeps liveTurn itself alive (phase source) — only text segments are pruned', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: blockStartMsg('se-0', 'text') })
    state = streamMixedTurn(state)
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hello world') })
    expect(main(state.mirror).liveTurn).not.toBeNull()
    expect(main(state.mirror).liveTurn?.phase).toBe('writing')
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })

  it('classifies a redacted_thinking block start as the thinking phase', () => {
    // redacted_thinking is the block the thinking-tokens estimate was built
    // for. Without this the phase stays null/stale and the WorkingBubble
    // labels that estimate's own phase "Working" (or the previous tool's).
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid: 'se-r',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: '' } },
      } as unknown as SdkMessage,
    })
    expect(main(state.mirror).liveTurn?.phase).toBe('thinking')
  })

  it('a flush after pruning cannot resurrect the pruned text', () => {
    let state = createInitialSessionState('s')
    state = streamMixedTurn(state)
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hello world') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })

  it('a tool-use-only main-thread assistant (no text of its own) still prunes — serial-response invariant covers all prior text', () => {
    let state = createInitialSessionState('s')
    state = streamMixedTurn(state)
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolUseOnlyMsg('a1', 'tu_1') })
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'child ' }])
  })

  it('a sidechain assistant finalize prunes only its own scope, never the main scope', () => {
    let state = createInitialSessionState('s')
    state = streamMixedTurn(state)
    const sideAsst = { ...asstMsg('a-side', 'sub output'), parent_tool_use_id: 'toolu_sub_1' } as unknown as SdkMessage
    state = reduceSessionState(state, { type: 'MESSAGE', message: sideAsst })
    expect(main(state.mirror).liveTurn?.flushedText).toEqual([{ text: 'hello world' }])
    expect(sub(state.mirror).liveTurn?.flushedText).toEqual([])
  })

  it('result still nulls the whole liveTurn after pruning', () => {
    let state = createInitialSessionState('s')
    state = streamMixedTurn(state)
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a1', 'hello world') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: sidechainStreamEventMsg('se-9', 'child still streaming') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultMsg('r1') })
    expect(main(state.mirror).liveTurn).toBeNull()
    // The sidechain scope is unknown to activeSubagents and therefore treated
    // as still active — a main result must not clear it.
    expect(sub(state.mirror).liveTurn).not.toBeNull()
  })

  it('prunes via the replay path too: a newer-slice finalized assistant drops its streamed text', () => {
    // REPLAY_REPLACE 的 newer 分片逐帧走 applyMessage(reducer.ts:335-337),
    // 重连回放里出现的定稿 assistant 同样触发裁剪 —— 行为与实时路径一致。
    const state = seedWithLiveTurn([userMsg('u1', 'hi')], 'hello world')
    const after = replay(state, [userMsg('u1-disk', 'hi'), asstMsg('a1', 'hello world')])
    expect(main(after.mirror).liveTurn).not.toBeNull()
    expect(main(after.mirror).liveTurn?.flushedText).toEqual([])
  })
})

describe('reducer: SESSION_STATE', () => {
  it('mirrors the CLI session state onto the snapshot', () => {
    let state = createInitialSessionState('s1')
    expect(state.mirror.sessionState).toBeNull()
    state = reduceSessionState(state, { type: 'SESSION_STATE', state: 'running' })
    expect(state.mirror.sessionState).toBe('running')
    state = reduceSessionState(state, { type: 'SESSION_STATE', state: 'idle' })
    expect(state.mirror.sessionState).toBe('idle')
    // Only the mirror changed — transcript untouched.
    expect(state.mirror.items).toHaveLength(0)
  })
})

describe('reducer: TASKS_SNAPSHOT is the single authority for isAsync (D1/D2)', () => {
  const agentToolUse = (id: string, uuid: string, input: Record<string, unknown> = {}): SdkMessage => ({
    type: 'assistant', uuid, receivedAt: 0,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'do work', ...input } }] },
  }) as unknown as SdkMessage
  const task = (overrides: Partial<TaskRecordUi> = {}): TaskRecordUi => ({
    taskId: 't-1', description: 'work', status: 'running', updatedAt: 0, ...overrides,
  })
  const snap = (state: SessionState, tasks: TaskRecordUi[]) => reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks })

  it('writes isAsync=false from a foreground task record (overrides an existing wrong true)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1', { run_in_background: true }) })
    // 旧值先被 snapshot(后台)置 true……
    state = snap(state, [task({ toolUseId: 'tu_a', isBackgrounded: true })])
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBe(true)
    // ……再被 server 权威的 false 覆盖(前台)
    state = snap(state, [task({ toolUseId: 'tu_a', isBackgrounded: false })])
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBe(false)
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('background') // 已被翻过的状态不因 false 而回退
  })

  it('writes isAsync from a TERMINAL task record AND settles a running async row (replay recovery)', () => {
    // Terminal + isBackgrounded:true is the async agent whose first matching
    // snapshot is already the completion one (fast finish / subscribed late).
    // isAsync must come from the snapshot AND the row must settle — leaving it
    // `running` was the 14h/38h WorkingBubble timer bug.
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = snap(state, [task({ toolUseId: 'tu_a', status: 'completed', isBackgrounded: true })])
    expect(state.mirror.activeSubagents.get('tu_a')).toMatchObject({ status: 'done', isAsync: true })
  })

  it('does NOT flip to background for a foreground (isBackgrounded:false) live record', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = snap(state, [task({ toolUseId: 'tu_a', isBackgrounded: false, status: 'running' })])
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('running')
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBe(false)
  })

  it('writes isAsync=false from a TERMINAL foreground record (no-flag sync, replay)', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = snap(state, [task({ toolUseId: 'tu_a', status: 'completed', isBackgrounded: false })])
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBe(false)
  })

  it('child frames alone (no TASKS_SNAPSHOT) do NOT set isAsync', () => {
    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_a', 'a1') })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'user', uuid: 'u1', receivedAt: 5, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'Async agent launched successfully.\nagentId: xyz', is_error: false }] } } as unknown as SdkMessage,
    })
    // D2-B: ack skipped, record stays running
    expect(state.mirror.activeSubagents.get('tu_a')?.status).toBe('running')
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'assistant', uuid: 'c1', parent_tool_use_id: 'tu_a', receivedAt: 100, message: { role: 'assistant', content: [{ type: 'text', text: 'working...' }] } } as unknown as SdkMessage,
    })
    // No snapshot -> isAsync still undefined (child frames do not flip it)
    expect(state.mirror.activeSubagents.get('tu_a')?.isAsync).toBeUndefined()
  })
})

describe('reducer: a pure foreground (sync) subagent that also gets a task_notification stays sync (D1/D2 regression)', () => {
  const agentToolUse = (id: string, uuid: string, input: Record<string, unknown> = {}): SdkMessage => ({
    type: 'assistant', uuid, receivedAt: 0,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'sync work', ...input } }] },
  }) as unknown as SdkMessage
  const task = (overrides: Partial<TaskRecordUi> = {}): TaskRecordUi => ({
    taskId: 't-1', description: 'work', status: 'running', updatedAt: 0, ...overrides,
  })
  const notification = (toolUseId: string, at: number): SdkMessage => ({
    type: 'system', subtype: 'task_notification', uuid: `n-${toolUseId}`, task_id: 't-1',
    tool_use_id: toolUseId, status: 'completed', summary: 'SYNCPROBE_DONE', output_file: '/tmp/x', receivedAt: at,
  }) as unknown as SdkMessage

  it('keeps isAsync=false when a foreground sync subagent receives its completion notification', () => {
    let state = createInitialSessionState('s1')
    // Wire sequence: tool_use(run_in_background:false) -> snapshot(isBackgrounded:false) -> real output tool_result -> task_notification
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_sync', 'a1', { run_in_background: false }) })
    state = reduceSessionState(state, { type: 'TASKS_SNAPSHOT', tasks: [task({ toolUseId: 'tu_sync', isBackgrounded: false })] })
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: { type: 'user', uuid: 'u1', receivedAt: 10, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_sync', content: 'SYNCPROBE_DONE', is_error: false }] } } as unknown as SdkMessage,
    })
    expect(state.mirror.activeSubagents.get('tu_sync')).toMatchObject({ status: 'done', isAsync: false })
    // task_notification should only complete — must NOT flip sync to async
    state = reduceSessionState(state, { type: 'MESSAGE', message: notification('tu_sync', 20) })
    expect(state.mirror.activeSubagents.get('tu_sync')).toMatchObject({ status: 'done', isAsync: false })
  })

  it('native foreground record + its terminal notification + tool_result settle ONE sync record exactly once', () => {
    // Zero-client-change pin for the native provider's foreground-subagent
    // TasksPanel parity. Native emits the SAME fold vocabulary claude does, in
    // the wire order the task manager produces: a running foreground snapshot
    // (isBackgrounded:false), then a TERMINAL snapshot carrying the inline
    // report, then the task_notification frame, then the Agent tool_result.
    // The terminal snapshot's inline result settles the sync record early
    // (hasTaskOutput), and the later notification + tool_result must merge into
    // that SAME record — never a second terminal card, never an async flip.
    const REPORT = 'NATIVE_FOREGROUND_REPORT'
    const nativeNotification: SdkMessage = {
      type: 'system', subtype: 'task_notification', uuid: 'n-native', task_id: 't-1',
      tool_use_id: 'tu_native', status: 'completed', result: REPORT, receivedAt: 20,
    } as unknown as SdkMessage
    const toolResult: SdkMessage = {
      type: 'user', uuid: 'u-native', parent_tool_use_id: null, receivedAt: 30,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_native', content: REPORT, is_error: false }] },
    } as unknown as SdkMessage
    const resultFrame: SdkMessage = { type: 'result', subtype: 'success', uuid: 'r-native' } as unknown as SdkMessage

    let state = createInitialSessionState('s1')
    state = reduceSessionState(state, { type: 'MESSAGE', message: agentToolUse('tu_native', 'a1') })
    expect(state.mirror.activeSubagents.get('tu_native')?.status).toBe('running')

    // Running foreground snapshot: isAsync stamped false, record stays running
    // (a sync record's real output is still owed as the Agent tool_result).
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_native', taskType: 'subagent', isBackgrounded: false, status: 'running' })],
    })
    expect(state.mirror.activeSubagents.get('tu_native')).toMatchObject({ status: 'running', isAsync: false })

    // Terminal snapshot carrying the inline report settles the record to done.
    state = reduceSessionState(state, {
      type: 'TASKS_SNAPSHOT',
      tasks: [task({ toolUseId: 'tu_native', taskType: 'subagent', isBackgrounded: false, status: 'completed', result: REPORT })],
    })
    expect(state.mirror.activeSubagents.get('tu_native')).toMatchObject({ status: 'done', isAsync: false })
    expect(state.mirror.activeSubagents.get('tu_native')?.result?.content).toBe(REPORT)

    // The completion notification coexists: same single record, still sync,
    // still done — it does not spawn a second terminal entry or flip isAsync.
    state = reduceSessionState(state, { type: 'MESSAGE', message: nativeNotification })
    expect(state.mirror.activeSubagents.get('tu_native')).toMatchObject({ status: 'done', isAsync: false })

    // The canonical Agent tool_result merges into the SAME record (its payload
    // outranks the repackaged notification result), still exactly one entry.
    state = reduceSessionState(state, { type: 'MESSAGE', message: toolResult })
    const settled = state.mirror.activeSubagents.get('tu_native')
    expect(settled).toMatchObject({ status: 'done', isAsync: false, resultOrigin: 'tool_result' })
    expect(settled?.result?.content).toBe(REPORT)
    expect(state.mirror.activeSubagents.size).toBe(1)

    // Turn end keeps the single settled record and its result (no orphan card).
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultFrame })
    expect(state.mirror.activeSubagents.get('tu_native')).toMatchObject({ status: 'done', isAsync: false })
    expect(state.mirror.activeSubagents.get('tu_native')?.result?.content).toBe(REPORT)
    expect(state.mirror.activeSubagents.size).toBe(1)
  })
})

describe('REPLAY_REPLACE payload dedup (superseded-burst concatenation)', () => {
  // A superseded replay burst (server-side write-queue supersede) can leave
  // the client's replay buffer holding [older-burst-prefix][newer-full-burst]
  // — one REPLACE payload with INTERNAL repeated uuids. The cache-split in
  // splitReplayAgainstCache only dedups against the cache, not within the
  // payload, so a cold store would render the overlap twice. replayReplace
  // must dedup the payload itself, keeping the FIRST occurrence.

  it('dedups repeated uuids in a payload on a cold store', () => {
    const state = replay(createInitialSessionState('s'), [
      userMsg('u1', 'hi'),
      asstMsg('a1', 'hello'),
      userMsg('u1', 'hi'),
      asstMsg('a1', 'hello'),
    ])
    expect(ids(state)).toEqual(['u1', 'a1'])
  })

  it('keeps the FIRST occurrence and preserves order', () => {
    const state = replay(createInitialSessionState('s'), [
      userMsg('u1', 'hi'),
      asstMsg('a1', 'hello'),
      asstMsg('a2', 'more'),
      asstMsg('a1', 'hello'),
      asstMsg('a2', 'more'),
      resultMsg('r1'),
    ])
    expect(ids(state)).toEqual(['u1', 'a1', 'a2', 'r1'])
  })

  it('passes uuid-less messages through untouched (pure)', () => {
    // thinking_tokens-style frames carry no uuid and are never transcript
    // items — assert the payload-level contract directly on the pure fn.
    const noUuidA = { type: 'system', subtype: 'thinking_tokens' } as unknown as SdkMessage
    const noUuidB = { type: 'system', subtype: 'informational' } as unknown as SdkMessage
    const out = dedupeReplayPayload([
      userMsg('u1', 'hi'),
      noUuidA,
      userMsg('u1', 'hi'),
      noUuidB,
    ])
    expect(out).toHaveLength(3)
    expect(out.filter((m) => m.uuid === 'u1')).toHaveLength(1)
    expect(out).toContain(noUuidA)
    expect(out).toContain(noUuidB)
  })

  it('a superseded-concatenation payload renders each uuid once on a cold store', () => {
    const noUuid = { type: 'system', subtype: 'thinking_tokens' } as unknown as SdkMessage
    const state = replay(createInitialSessionState('s'), [
      userMsg('u1', 'hi'),
      asstMsg('a1', 'hello'),
      noUuid,
      userMsg('u1', 'hi'),
      asstMsg('a1', 'hello'),
    ])
    // u1/a1 collapse; the uuid-less frame is not a transcript item at all
    // (toTranscriptItem skips it) — the assertion is that dedup did not
    // duplicate anything renderable.
    expect(ids(state)).toEqual(['u1', 'a1'])
  })

  it('a payload with unique uuids produces the same transcript as before', () => {
    const messages = [userMsg('u1', 'hi'), asstMsg('a1', 'hello'), resultMsg('r1')]
    const state = replay(createInitialSessionState('s'), messages)
    expect(ids(state)).toEqual(['u1', 'a1', 'r1'])
  })

  it('dedup also applies on the merge path (payload over an existing cache)', () => {
    const cache = seedCache([userMsg('u1', 'hi'), asstMsg('a1', 'hello')])
    // Superseded concatenation arriving over a warm cache: prefix (already
    // on screen) + full burst.
    const state = replay(cache, [
      userMsg('u1', 'hi'),
      userMsg('u1', 'hi'),
      asstMsg('a1', 'hello'),
      asstMsg('a2', 'more'),
    ])
    expect(ids(state)).toEqual(['u1', 'a1', 'a2'])
  })
  it('keeps one bubble and upgrades a legacy handle to its structured same-uuid copy', () => {
    const ref = { id: 'upload-1', name: 'report.pdf', size: 42 }
    const handle = { type: 'user', uuid: 'u-file', parent_tool_use_id: null, message: { role: 'user', content: fileHandleText(ref, '/tmp/report.pdf') } } as unknown as SdkMessage
    const structured = { type: 'user', uuid: 'u-file', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'file', attachment: ref }] } } as unknown as SdkMessage

    const upgraded = replay(createInitialSessionState('s'), [handle, structured])
    expect(ids(upgraded)).toEqual(['u-file'])
    expect(upgraded.mirror.messages[0]).toBe(structured)

    const notDowngraded = replay(createInitialSessionState('s'), [structured, handle])
    expect(ids(notDowngraded)).toEqual(['u-file'])
    expect(notDowngraded.mirror.messages[0]).toBe(structured)
  })

  it('does not let a same-uuid replay handle overwrite a cached structured copy', () => {
    const ref = { id: 'upload-1', name: 'report.pdf', size: 42 }
    const structured = { type: 'user', uuid: 'u-file', parent_tool_use_id: null, receivedAt: 1, message: { role: 'user', content: [{ type: 'file', attachment: ref }] } } as unknown as SdkMessage
    const handle = { ...structured, message: { role: 'user', content: fileHandleText(ref, '/tmp/report.pdf') } } as unknown as SdkMessage
    const cache = seedCache([structured])

    const state = replay(cache, [handle])
    expect(ids(state)).toEqual(['u-file'])
    expect(state.mirror.messages[0]).toBe(structured)
  })
})

// ─── replay restores projected (image-stripped) cached copies ────────────────
// Regression: projectMessage drops image blocks from the persisted cache on
// the promise that "replay restores them within seconds", but the merge path
// bracketed same-uuid payload frames into the overlap and DROPPED them — so
// the degraded cached copy won and pasted images never came back after a
// reload. The replay copy is authoritative: a cached copy whose content
// differs from the replay copy must be REPLACED, not kept.

describe('reducer: replay restores projected cached copies', () => {
  function richPromptMsg(uuid: string): SdkMessage {
    return {
      type: 'user',
      uuid,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '给你原图片' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'A'.repeat(1000) } },
        ],
      },
    } as unknown as SdkMessage
  }

  const itemContent = (state: ReturnType<typeof createInitialSessionState>, uuid: string) => {
    const it = state.mirror.items.find((i) => i.id === uuid)
    return it ? (it.msg as { message: { content: Array<{ type: string }> } }).message.content : null
  }
  const hasImage = (content: Array<{ type: string }> | null) =>
    Array.isArray(content) && content.some((b) => b.type === 'image')

  it('replaces a projected (image-stripped) cached prompt with the full replay copy', () => {
    const full = richPromptMsg('u-img')
    const cached = degradedProjection(full) // degraded cache copy: image dropped
    expect(hasImage(itemContent(seedCache([cached]), 'u-img'))).toBe(false)

    // Cold load: the hydrated cache meets the server's full replay (restart
    // re-seed, or a subscribe that skipped sinceUuid because the cache holds
    // projected copies). Same uuid, degraded cache copy → must be replaced.
    const after = replay(seedCache([cached, asstMsg('a1', 'ok')]), [full, asstMsg('a1', 'ok')])
    expect(ids(after)).toEqual(['u-img', 'a1']) // no duplicate append
    expect(hasImage(itemContent(after, 'u-img'))).toBe(true) // image restored
  })

  it('leaves identical overlap untouched (no duplicates, no churn)', () => {
    const full = richPromptMsg('u-img')
    const cache = seedCache([full, asstMsg('a1', 'ok')])
    const before = cache.mirror.items
    const after = replay(cache, [full, asstMsg('a1', 'ok')])
    expect(ids(after)).toEqual(['u-img', 'a1'])
    expect(after.mirror.items).toEqual(before)
    expect(hasImage(itemContent(after, 'u-img'))).toBe(true)
  })

  it('replaces only the degraded copy; identical siblings stay untouched', () => {
    const full = richPromptMsg('u-img')
    const a1 = asstMsg('a1', 'ok')
    const cache = seedCache([degradedProjection(full), a1])
    const after = replay(cache, [full, a1])
    expect(ids(after)).toEqual(['u-img', 'a1'])
    // The identical assistant frame's item object survives by reference.
    expect(after.mirror.items.find((i) => i.id === 'a1')?.msg).toBe(a1)
    expect(hasImage(itemContent(after, 'u-img'))).toBe(true)
  })

  it('restores an image-only prompt whose cache copy is the omission marker', () => {
    const full = imageMsg('u-pic', 'B'.repeat(500))
    const cached = degradedProjection(full) // all blocks dropped → text marker
    const cacheText = itemContent(seedCache([cached]), 'u-pic')
    expect(cacheText?.length).toBe(1)
    expect(cacheText?.[0].type).toBe('text')

    const after = replay(seedCache([cached, asstMsg('a1', 'ok')]), [full, asstMsg('a1', 'ok')])
    expect(ids(after)).toEqual(['u-pic', 'a1'])
    expect(hasImage(itemContent(after, 'u-pic'))).toBe(true)
  })
})

describe('reducer: no-anchor fallback with a degraded (marker) cached prompt', () => {
  it('appends the full copy once — the accepted lesser evil — then dedups against it', () => {
    // Prompt-only transcript: no assistant/system/result frame ever landed,
    // so neither side has a disk-stable anchor and the fingerprint fallback
    // runs. The cache copy is the persist projection (marker text, image
    // identity erased); the replay copy is the full image prompt. Projecting
    // the payload before fingerprinting would make these MATCH — but it would
    // also collapse every marker copy onto one fingerprint and false-drop a
    // genuinely different same-shape prompt (data loss promptContentFingerprint
    // exists to prevent). So the mismatch stands and the full copy appends
    // ONCE (cosmetic dup); the second replay dedups against the appended full
    // copy because its fingerprint is now on-screen.
    const full: SdkMessage = {
      type: 'user',
      uuid: 'u-pic-disk',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'C'.repeat(400) } }],
      },
    } as unknown as SdkMessage
    // The cache holds the projection under the SERVER-minted uuid; the replay
    // carries the SDK uuid — a true un-bridged split, so uuid matching cannot
    // connect them and the fingerprint fallback decides.
    const cached = { ...degradedProjection(full), uuid: 'u-pic-ring' } as unknown as SdkMessage
    const cache = seedCache([cached])

    const first = replay(cache, [full])
    expect(ids(first)).toEqual(['u-pic-ring', 'u-pic-disk']) // one-time dup, image present
    const dupContent = (first.mirror.items[1]!.msg as { message: { content: Array<{ type: string }> } }).message.content
    expect(dupContent.some((b) => b.type === 'image')).toBe(true)

    // Steady state: the re-sent prompt's uuid now matches the appended copy.
    const second = replay(first, [full])
    expect(ids(second)).toEqual(['u-pic-ring', 'u-pic-disk'])
  })
})

describe('in-place draft lifecycle (draft / supersede / interrupt-freeze)', () => {
  it('folds main-thread text deltas into the in-place draft (thinking and sidechain excluded)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'hello ') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se2', 'world') })
    // thinking deltas carry delta.thinking — never text, never draft.
    state = reduceSessionState(state, {
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid: 'se3',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } },
      } as unknown as SdkMessage,
    })
    // Sidechain text belongs to subagents, never to the main-thread card.
    state = reduceSessionState(state, { type: 'MESSAGE', message: sidechainStreamEventMsg('se4', 'sub text') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    expect(main(state.mirror).draft).toEqual({ key: 'draft:1', text: 'hello world' })
  })

  it('MESSAGE finalize supersedes the draft: alias uuid to draft key, draft cleared', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'partial') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a-final', 'partial') })
    expect(main(state.mirror).draft).toBeNull()
    expect(main(state.mirror).draftRowKeys).toEqual({ 'a-final': 'draft:1' })
  })

  it('result with a live draft freezes it as an interrupted partial and clears the draft', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'half') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultMsg('r1') })
    expect(main(state.mirror).draft).toBeNull()
    expect(main(state.mirror).frozenDrafts).toEqual([{ kind: 'text', key: 'draft:1', text: 'half', anchorUuid: 'r1' }])
  })

  it('result after a supersede freezes nothing', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'full') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    state = reduceSessionState(state, { type: 'MESSAGE', message: asstMsg('a-final', 'full') })
    state = reduceSessionState(state, { type: 'MESSAGE', message: resultMsg('r1') })
    expect(main(state.mirror).frozenDrafts).toEqual([])
  })

  it('REPLAY_REPLACE preserves draft state across a benign reconnect (like liveTurn)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'half') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    state = replay(state, [])
    expect(main(state.mirror).draft).toEqual({ key: 'draft:1', text: 'half' })
    expect(main(state.mirror).draftSeq).toBe(1)
  })

  it('a replayed result freezes a preserved draft (reconnect that missed the interrupt)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: streamEventMsg('se1', 'half') })
    state = reduceSessionState(state, { type: 'LIVE_TURN_FLUSH' })
    state = replay(state, [resultMsg('r-replay')])
    expect(main(state.mirror).draft).toBeNull()
    expect(main(state.mirror).frozenDrafts).toEqual([{ kind: 'text', key: 'draft:1', text: 'half', anchorUuid: 'r-replay' }])
  })
})

describe('REBASE_TRANSCRIPT / TRANSCRIPT_RESYNC (spec §8.3)', () => {
  it('REBASE preserves ClientIntent (error + pending placeholder) and resets window to the new generation', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'WINDOW_BUMP', generation: 3, headSeq: 5 })
    state = reduceSessionState(state, { type: 'ERROR', message: 'boom' })
    state = applyOptimistic(state, 'pending input', 'optimistic:keep')
    expect(state.intent.pendingPlaceholders.size).toBe(1)
    state = reduceSessionState(state, { type: 'REBASE_TRANSCRIPT', generation: 4, headSeq: 0 })
    expect(state.mirror.window.generation).toBe(4)
    expect(state.intent.error).toBe('boom')
    expect(state.intent.pendingPlaceholders.has('optimistic:keep')).toBe(true)
  })

  it('REBASE fullReset wipes intent (a missed clear must not keep pre-clear intent)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'ERROR', message: 'boom' })
    state = applyOptimistic(state, 'x', 'optimistic:gone')
    state = reduceSessionState(state, { type: 'REBASE_TRANSCRIPT', generation: 9, headSeq: 0, fullReset: true })
    expect(state.intent.error).toBeNull()
    expect(state.intent.pendingPlaceholders.size).toBe(0)
    expect(state.mirror.window.generation).toBe(9)
  })

  it('TRANSCRIPT_RESYNC preserves intent and keeps the same generation', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'WINDOW_BUMP', generation: 7, headSeq: 3 })
    state = reduceSessionState(state, { type: 'ERROR', message: 'keep' })
    state = reduceSessionState(state, { type: 'TRANSCRIPT_RESYNC', generation: 7, headSeq: 3, tombstoneEpoch: 2 })
    expect(state.mirror.window.generation).toBe(7)
    expect(state.intent.error).toBe('keep')
  })
})

describe('MESSAGE_QUEUED (T7b-4 multi-tab queued bubble)', () => {
  const queuedMsg = (uuid: string): SdkMessage => ({
    type: 'user', uuid, parent_tool_use_id: null, receivedAt: 100,
    message: { role: 'user', content: 'hi' },
  } as unknown as SdkMessage)

  it('renders a queued placeholder (no seq) and replaces it on the materialization echo', () => {
    let state = createInitialSessionState('s')
    const headBefore = state.mirror.window.headSeq
    state = reduceSessionState(state, { type: 'MESSAGE_QUEUED', uuid: 'u2', message: queuedMsg('u2') })
    const ph = state.intent.pendingPlaceholders.get('u2')
    expect(ph).toBeDefined()
    expect(ph!.deliveryStatus).toBe('queued')
    // No seq engagement: the queued bubble lives in intent, not the window.
    expect(state.mirror.window.headSeq).toBe(headBefore)
    expect(state.mirror.items.some((it) => it.id === 'u2')).toBe(false)
    // The materialization echo (same uuid) drops the placeholder + appends ONE real item.
    state = reduceSessionState(state, { type: 'MESSAGE', message: queuedMsg('u2') })
    expect(state.intent.pendingPlaceholders.has('u2')).toBe(false)
    expect(renderedItems(state).filter((it) => it.id === 'u2')).toHaveLength(1)
  })

  it('is idempotent against a duplicate message-queued frame', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE_QUEUED', uuid: 'u2', message: queuedMsg('u2') })
    state = reduceSessionState(state, { type: 'MESSAGE_QUEUED', uuid: 'u2', message: queuedMsg('u2') })
    expect(state.intent.pendingPlaceholders.size).toBe(1)
  })

  it('does not duplicate the sending tab\'s own optimistic placeholder (clientOperationId match)', () => {
    let state = createInitialSessionState('s')
    // The sending tab inserted its optimistic placeholder keyed by the
    // clientOperationId it POSTed; the ack has not re-keyed it yet.
    state = applyOptimistic(state, 'hi', 'op-1')
    state = reduceSessionState(state, { type: 'MESSAGE_QUEUED', uuid: 'server-u', message: queuedMsg('server-u'), clientOperationId: 'op-1' })
    expect(state.intent.pendingPlaceholders.size).toBe(1)
    expect(state.intent.pendingPlaceholders.has('op-1')).toBe(true)
    expect(state.intent.pendingPlaceholders.has('server-u')).toBe(false)
    // The ack re-keys the placeholder; the materialization echo replaces it —
    // one bubble throughout.
    state = reduceSessionState(state, { type: 'ACK_USER_MESSAGE', pendingId: 'op-1', serverUuid: 'server-u' })
    state = reduceSessionState(state, { type: 'MESSAGE', message: queuedMsg('server-u') })
    expect(state.intent.pendingPlaceholders.size).toBe(0)
    expect(renderedItems(state).filter((it) => it.id === 'server-u')).toHaveLength(1)
  })

  it('no-ops when the materialized item is already on screen (echo raced ahead)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE', message: queuedMsg('u2') })
    state = reduceSessionState(state, { type: 'MESSAGE_QUEUED', uuid: 'u2', message: queuedMsg('u2') })
    expect(state.intent.pendingPlaceholders.has('u2')).toBe(false)
    expect(renderedItems(state).filter((it) => it.id === 'u2')).toHaveLength(1)
  })

  it('T7b-5: EVICT_MESSAGES prunes a queued bubble living only in pendingPlaceholders (Stop withdraws it)', () => {
    let state = createInitialSessionState('s')
    state = reduceSessionState(state, { type: 'MESSAGE_QUEUED', uuid: 'u2', message: queuedMsg('u2') })
    expect(state.intent.pendingPlaceholders.has('u2')).toBe(true)
    // interrupt(cancelQueued) → messages-withdrawn → EVICT_MESSAGES. The bubble
    // has no mirror.items entry (no seq yet), so eviction must still prune it.
    state = reduceSessionState(state, { type: 'EVICT_MESSAGES', uuids: ['u2'] })
    expect(state.intent.pendingPlaceholders.has('u2')).toBe(false)
    expect(renderedItems(state).some((it) => it.id === 'u2')).toBe(false)
  })
})

describe('STREAM_EVENTS_BATCH parity with sequential MESSAGE stream_event', () => {
  const item = (
    uuid: string,
    event: Record<string, unknown>,
    parent: string | null = null,
  ) => ({ parent_tool_use_id: parent, uuid, event })

  it('folds text, thinking, sidechain scopes, thinkingTokens and apiRetry in one transition', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      let seed = seedCache([userMsg('u1', 'hello')])
      // Seed transient slots that stream events touch: apiRetry clears on any
      // message; thinkingTokens clears on a main-thread content_block_start.
      seed = reduceSessionState(seed, { type: 'MESSAGE', message: apiRetryMsg('retry-1') })
      seed = reduceSessionState(seed, { type: 'MESSAGE', message: thinkingTokensMsg('tt-1', 42) })
      const items = [
        item('se-1', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
        item('se-2', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think ' } }),
        item('se-3', { type: 'content_block_stop', index: 0 }),
        item('se-4', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
        item('se-5', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'main ' } }),
        item('se-6', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub ' } }, 'toolu_sub_1'),
        item('se-7', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
        item('se-8', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'tail' } }),
      ]

      let sequential = seed
      for (const entry of items) {
        sequential = reduceSessionState(sequential, {
          type: 'MESSAGE',
          message: {
            type: 'stream_event',
            uuid: entry.uuid,
            parent_tool_use_id: entry.parent_tool_use_id,
            event: entry.event,
          } as unknown as SdkMessage,
        })
      }
      const batched = reduceSessionState(seed, { type: 'STREAM_EVENTS_BATCH', items })

      expect(batched.mirror).toEqual(sequential.mirror)
      expect(batched.intent).toEqual(sequential.intent)
      expect(batched.mirror.eventCount).toBe(seed.mirror.eventCount + items.length)
      expect(batched.mirror.apiRetry).toBeNull()
      expect(batched.mirror.thinkingTokens).toBeNull()
      expect(batched.mirror.liveScopes.get(MAIN_LIVE_SCOPE)?.liveTurn?.dirty).toBe(true)
      expect(batched.mirror.liveScopes.get(MAIN_LIVE_SCOPE)?.liveTurn?.textChunks.map((c) => c.text)).toEqual(['main ', 'tail'])
      expect(batched.mirror.liveScopes.get(agentLiveScope('toolu_sub_1'))?.liveTurn?.textChunks.map((c) => c.text)).toEqual(['sub '])
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('returns the same state reference for an empty batch', () => {
    const state = createInitialSessionState('s')
    expect(reduceSessionState(state, { type: 'STREAM_EVENTS_BATCH', items: [] })).toBe(state)
  })
})
