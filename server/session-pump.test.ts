import { describe, it, expect, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import {
  applyBackgroundTasksChanged,
  reconcileTasksFromStopHook,
  settleTasksOnProcessExit,
  applyTaskEvent,
  applyTaskNotificationInjection,
  backgroundSubagentLaunches,
  compactingOf,
  fastModeStateOf,
  pluginErrorsOf,
  hookLifecycleMessage,
  liteContextUsageFromAssistant,
  liteContextUsageFromFacts,
  liteContextUsageFromResult,
  liteContextUsageFromSdkUsage,
  resultUsageUnverifiable,
  saneCacheBucket,
  pump,
  applyContextUsage,
  applySdkAutoCompactFacts,
  parseSdkAutoCompactFacts,
  toolResultIds,
  type PumpDeps,
} from './session-pump.js'
import type { LiteContextUsage, SdkAutoCompactFacts } from './session-pump.js'
import type { Session } from './session-types.js'
import { makeSessionRuntime } from './__test-utils__/session.js'
import type { TaskRecordUi } from '../shared/tasks.js'
import { isTaskNotificationUserMessage, userMessageHasToolResult } from '../shared/user-frames.js'
import { isTranscriptMessage, shouldBroadcastMessage, trimLargeToolResults } from './history-utils.js'

// ---------------------------------------------------------------------------
// Drop-filter discriminators
//
// Regression coverage for the "tool stuck on running" bug. In SDK 0.3.143 a
// MAIN-THREAD tool_result arrives as a `user` frame with
// `parent_tool_use_id: null` — indistinguishable from an echoed top-level
// user-input frame by parent alone. The pump must NOT drop tool_result
// frames (the UI needs them to flip the tool card off 'running'), so the
// drop decision keys on whether the message carries a tool_result block.
// ---------------------------------------------------------------------------

function userMsg(content: unknown): SDKMessage {
  return { type: 'user', message: { role: 'user', content } } as unknown as SDKMessage
}

function backgroundAcknowledgement(toolUseId: string, taskId: string, content: string): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: false }],
    },
    tool_use_result: {
      stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId,
    },
  } as unknown as SDKMessage
}

// The pump's teardown tail (clean stream end → terminate) zeroes
// pendingTurns/turnActive, so a stamp can only be observed AT STAMP TIME —
// capture the session state inside the broadcastInfo mock, which the stamp
// calls synchronously on the 0→1 transition.
function captureStampingBroadcasts(session: Session) {
  const seen: Array<{ pendingTurns: number; workingSince?: number; turnActive?: boolean }> = []
  const broadcastInfo = vi.fn(() => {
    seen.push({ pendingTurns: session.runtime.turn.pendingTurns, workingSince: session.runtime.turn.workingSince, turnActive: session.runtime.turn.turnActive })
  })
  return { broadcastInfo, seen }
}

// ---------------------------------------------------------------------------
// Unaccounted main-thread turn stamping
//
// pendingTurns is normally driven by send() (set) and the result handler
// (cleared) — but turns the CLI starts ITSELF never pass through send():
// the harness injects a <task-notification> user prompt internally (written
// straight to the transcript, never streamed to the pump) and runs a full
// turn on it. A main-thread (null-parent) assistant frame while
// pendingTurns === 0 is the stream-level proof such a turn is running; the
// pump must stamp working exactly like pushToSession would, or the whole
// turn reads as 'live' (no WorkingBubble, no stuck-GC watch, phase-gated
// routes accept mid-turn calls).
// ---------------------------------------------------------------------------
describe('pump: unaccounted main-thread turn stamping', () => {
  const asstFrame = (parent: string | null = null, uuid = 'a1'): SDKMessage =>
    ({ type: 'assistant', parent_tool_use_id: parent, uuid, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } } as unknown as SDKMessage)

  it('stamps working on a main-thread assistant frame while pendingTurns is 0', async () => {
    const { session } = makePumpSession([asstFrame()])
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(seen).toHaveLength(1)
    expect(seen[0]!.pendingTurns).toBe(1)
    expect(seen[0]!.turnActive).toBe(true)
    expect(seen[0]!.workingSince).toBeGreaterThan(0)
  })

  it('does not stamp a subagent assistant frame (parent set) — that is waiting, not working', async () => {
    const { session } = makePumpSession([asstFrame('toolu_1')])
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(seen).toEqual([])
    expect(broadcastInfo).not.toHaveBeenCalled()
  })

  it('does not stamp when the turn is already accounted (pendingTurns > 0)', async () => {
    const { session } = makePumpSession([asstFrame()])
    session.runtime.turn.pendingTurns = 1
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(seen).toEqual([])
    expect(broadcastInfo).not.toHaveBeenCalled()
  })

  it('result clears the stamp; a following notification-driven turn re-stamps', async () => {
    const { session } = makePumpSession([
      asstFrame(null, 'a1'),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
      asstFrame(null, 'a2'),
    ])
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    // The result handler saw an empty host queue and zeroed pendingTurns
    // (no broadcast — a clear is not a stamp); the second unaccounted
    // assistant frame re-stamped it. Exactly two stamps, both reading 1.
    expect(broadcastInfo).toHaveBeenCalledTimes(2)
    expect(seen).toEqual([
      { pendingTurns: 1, turnActive: true, workingSince: expect.any(Number) },
      { pendingTurns: 1, turnActive: true, workingSince: expect.any(Number) },
    ])
  })

  it('an EMPTY result (background-task bookend) clears like any result; the next frame re-stamps', async () => {
    // Every queue-empty result clears the turn state — INCLUDING empty
    // bookends (a turn-final empty result must never strand working=true).
    // The blip self-heals at the next main-thread assistant frame.
    const { session } = makePumpSession([
      asstFrame(null, 'a1'),
      { type: 'result', subtype: 'success', num_turns: 0, result: '', uuid: 'r0' } as unknown as SDKMessage,
      asstFrame(null, 'a2'),
    ])
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    // a1 stamped, the bookend cleared, a2 re-stamped — two stamps.
    expect(broadcastInfo).toHaveBeenCalledTimes(2)
    expect(seen).toEqual([
      { pendingTurns: 1, turnActive: true, workingSince: expect.any(Number) },
      { pendingTurns: 1, turnActive: true, workingSince: expect.any(Number) },
    ])
  })

  it('stamps working on a <task-notification> injection frame while pendingTurns is 0', async () => {
    // The injection IS the continuation prompt; stamping on the frame (not
    // the first assistant frame) covers the injection→first-token latency
    // (observed live: 83s).
    const notif = userMsg('<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>')
    const { session } = makePumpSession([notif])
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(seen).toHaveLength(1)
    expect(seen[0]!.pendingTurns).toBe(1)
    expect(seen[0]!.turnActive).toBe(true)
  })

  it('does not stamp a <task-notification> injection while a turn is already accounted', async () => {
    const notif = userMsg('<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>')
    const { session } = makePumpSession([notif])
    session.runtime.turn.pendingTurns = 1
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(seen).toEqual([])
    expect(broadcastInfo).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Background-task terminal notify (spec §8.1, Task 4). The pump folds a
// terminal task signal and notifies the SessionManager's pending-rebuild
// scheduler so a settled background task re-evaluates the quiesce gate.
// ---------------------------------------------------------------------------
describe('pump: background-task terminal notify (Task 4)', () => {
  it('fires onBackgroundTaskSettled after a task_notification fold', async () => {
    const notif = { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed', tool_use_id: 'tu1' } as unknown as SDKMessage
    const { session } = makePumpSession([notif])
    const settled: string[] = []
    await pump(session, makePumpDeps({ onBackgroundTaskSettled: (id) => settled.push(id) }))
    expect(settled).toEqual(['s-pump'])
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('completed')
  })

  it('fires onBackgroundTaskSettled after a background_tasks_changed fold', async () => {
    const frame = { type: 'system', subtype: 'background_tasks_changed', tasks: [] } as unknown as SDKMessage
    const { session } = makePumpSession([frame])
    const settled: string[] = []
    await pump(session, makePumpDeps({ onBackgroundTaskSettled: (id) => settled.push(id) }))
    expect(settled).toEqual(['s-pump'])
  })

  it('does NOT fire on a non-terminal task_progress fold', async () => {
    const frame = { type: 'system', subtype: 'task_progress', task_id: 't1' } as unknown as SDKMessage
    const { session } = makePumpSession([frame])
    const settled: string[] = []
    await pump(session, makePumpDeps({ onBackgroundTaskSettled: (id) => settled.push(id) }))
    expect(settled).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Frame-origin classification at ingestion (agent note
// 2026-11-19-user-frame-origin-identity). Host echoes are identified by
// send-ledger uuid membership; CLI synthetic frames (compact summary,
// <local-command-stdout>, skill injection) are forwarded as themselves with
// server-stamped visibility markers — never paired onto the ledger, never
// arming turn state. Shapes verified live against SDK 0.3.311 / CLI 2.1.311.
// ---------------------------------------------------------------------------
describe('pump: user-frame origin classification', () => {
  const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'cb-1' } as unknown as SDKMessage
  const summaryFrame = {
    type: 'user', uuid: 'sum-1', parent_tool_use_id: null, isSynthetic: true,
    message: { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation.' }] },
  } as unknown as SDKMessage
  const stdoutFrame = {
    type: 'user', uuid: 'out-1', parent_tool_use_id: null, isReplay: true,
    message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' },
  } as unknown as SDKMessage
  const skillFrame = (uuid: string) => ({
    type: 'user', uuid, parent_tool_use_id: null, isSynthetic: true,
    message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /tmp/s' }] },
  } as unknown as SDKMessage)

  it('stamps isCompactSummary on the first synthetic user frame after a compact_boundary and forwards it', async () => {
    const { session } = makePumpSession([boundary, summaryFrame, skillFrame('skill-2')])
    const onPromptEcho = vi.fn()
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ onPromptEcho, broadcastInfo }))

    const sum = session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'sum-1') as { isCompactSummary?: boolean } | undefined
    expect(sum?.isCompactSummary).toBe(true)
    // the flag is consumed: a later synthetic frame is NOT a summary
    const skill = session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'skill-2') as { isCompactSummary?: boolean; isMeta?: boolean } | undefined
    expect(skill?.isCompactSummary).toBeUndefined()
    expect(skill?.isMeta).toBe(true)
    expect(onPromptEcho).not.toHaveBeenCalled()
    expect(seen).toEqual([]) // no turn stamp from synthetic frames
  })

  it('forwards a post-result <local-command-stdout> frame without arming a turn', async () => {
    const result = { type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'ok' } as unknown as SDKMessage
    const { session } = makePumpSession([result, stdoutFrame])
    session.runtime.turn.pendingTurns = 1
    session.runtime.turn.turnActive = true
    const onPromptEcho = vi.fn()
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ onPromptEcho, broadcastInfo }))

    const out = session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'out-1') as { isCompactSummary?: boolean; isMeta?: boolean } | undefined
    expect(out).toBeDefined()
    expect(out?.isCompactSummary).toBeUndefined()
    expect(onPromptEcho).not.toHaveBeenCalled()
    expect(seen).toEqual([]) // the result cleared; the stdout must not re-stamp
  })

  it('stamps isMeta on a synthetic skill-injection frame with no preceding boundary', async () => {
    const { session } = makePumpSession([skillFrame('skill-1')])
    const onPromptEcho = vi.fn()
    await pump(session, makePumpDeps({ onPromptEcho }))

    const skill = session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'skill-1') as { isMeta?: boolean } | undefined
    expect(skill?.isMeta).toBe(true)
    expect(onPromptEcho).not.toHaveBeenCalled()
  })

  it('drops a ledger-uuid echo and pairs it by exact uuid', async () => {
    const echo = { type: 'user', uuid: 'sent-1', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } } as unknown as SDKMessage
    const { session } = makePumpSession([echo])
    session.runtime.dispatch.promptUuids = [{ u: 'sent-1' }]
    const onPromptEcho = vi.fn()
    await pump(session, makePumpDeps({ onPromptEcho }))

    expect(session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'sent-1')).toBeUndefined()
    expect(onPromptEcho).toHaveBeenCalledWith(session, 'sent-1')
  })

  it('forwards a foreign unmarked frame (cli-other) without pairing or stamping', async () => {
    const foreign = { type: 'user', uuid: 'foreign', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'plain' }] } } as unknown as SDKMessage
    const { session } = makePumpSession([foreign])
    session.runtime.dispatch.promptUuids = [{ u: 'sent-1' }]
    const onPromptEcho = vi.fn()
    const { broadcastInfo, seen } = captureStampingBroadcasts(session)
    await pump(session, makePumpDeps({ onPromptEcho, broadcastInfo }))

    const f = session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'foreign') as { isMeta?: boolean; isCompactSummary?: boolean } | undefined
    expect(f).toBeDefined()
    expect(f?.isMeta).toBeUndefined()
    expect(f?.isCompactSummary).toBeUndefined()
    expect(onPromptEcho).not.toHaveBeenCalled()
    expect(seen).toEqual([])
  })

  it('a deduped summary after a boundary consumes the stamp flag (next synthetic is not a summary)', async () => {
    const seed = { type: 'user', uuid: 'seed-app', isSynthetic: true, isCompactSummary: true, message: { role: 'user', content: 'SEED' } } as unknown as SDKMessage
    const seedEcho = { type: 'user', uuid: 'seed-disk', isSynthetic: true, isCompactSummary: true, message: { role: 'user', content: 'SEED' } } as unknown as SDKMessage
    const { session } = makePumpSession([boundary, seedEcho, skillFrame('skill-9')])
    session.runtime.transcript.history.push(seed)
    await pump(session, makePumpDeps({}))

    const skill = session.runtime.transcript.history.find((m) => (m as { uuid?: string }).uuid === 'skill-9') as { isCompactSummary?: boolean; isMeta?: boolean } | undefined
    expect(skill?.isCompactSummary).toBeUndefined()
    expect(skill?.isMeta).toBe(true)
  })

  it('still dedups the SDK echo of an app-broadcast compact seed', async () => {
    const seed = { type: 'user', uuid: 'seed-app', isSynthetic: true, isCompactSummary: true, message: { role: 'user', content: 'SEED' } } as unknown as SDKMessage
    const seedEcho = { type: 'user', uuid: 'seed-disk', isSynthetic: true, isCompactSummary: true, message: { role: 'user', content: 'SEED' } } as unknown as SDKMessage
    const { session } = makePumpSession([seedEcho])
    session.runtime.transcript.history.push(seed)
    await pump(session, makePumpDeps({}))

    expect(session.runtime.transcript.history.filter((m) => (m as { message?: { content?: unknown } }).message?.content === 'SEED')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// shouldBroadcastMessage — which system frames reach the client.
//
// The client reducer's async-subagent completion branch fires on a
// `system`/`task_notification` frame (the SDK's background-task completion
// signal). If that frame is filtered out of the broadcast the reducer never
// sees it, the subagent stays on `background` forever, and its chip never
// leaves the WorkingBubble. Regression coverage for that bug.
// ---------------------------------------------------------------------------
describe('shouldBroadcastMessage', () => {
  it('broadcasts system/task_notification so the reducer can flip a background subagent to done', () => {
    const frame = { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' } as unknown as {
      type?: string
      subtype?: string
    }
    expect(shouldBroadcastMessage(frame)).toBe(true)
  })

  it('still filters unrelated system frames (init, status, task_progress)', () => {
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'init' })).toBe(false)
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'status' })).toBe(false)
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'task_progress' })).toBe(false)
  })

  it('still broadcasts non-system messages and the kept error subtypes', () => {
    expect(shouldBroadcastMessage({ type: 'assistant' })).toBe(true)
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'error' })).toBe(true)
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'api_retry' })).toBe(true)
  })

  it('broadcasts permission_denied / informational / model_refusal_fallback (render + eviction signals)', () => {
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'permission_denied' })).toBe(true)
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'informational' })).toBe(true)
    expect(shouldBroadcastMessage({ type: 'system', subtype: 'model_refusal_fallback' })).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// isTranscriptMessage — which SDK messages enter the durable history ring
// (and therefore the WS full-replay surface).
//
// Regression coverage for the "reload loses a just-sent user message" bug: the
// 500-cap ring used to store ephemeral `stream_event` deltas as if they were
// transcript messages, so a heavy streaming turn (~200 deltas/s) evicted
// durable content (a just-sent user message, assistant messages, tool results)
// from the replay surface within seconds. Deltas are still LIVE-streamed to
// subscribers; they just must never enter the ring.
// ---------------------------------------------------------------------------
describe('isTranscriptMessage', () => {
  it('excludes ephemeral stream_event deltas from the durable ring', () => {
    expect(isTranscriptMessage({ type: 'stream_event' })).toBe(false)
  })

  it('retains every durable message type (user / assistant / result / system)', () => {
    expect(isTranscriptMessage({ type: 'user' })).toBe(true)
    expect(isTranscriptMessage({ type: 'assistant' })).toBe(true)
    expect(isTranscriptMessage({ type: 'result' })).toBe(true)
    expect(isTranscriptMessage({ type: 'system' })).toBe(true)
  })

  it('is defensive when type is missing', () => {
    expect(isTranscriptMessage({})).toBe(true)
  })
})

describe('backgroundSubagentLaunches', () => {
  const ackContent =
    'Async agent launched successfully. (internal metadata.)\nagentId: ace1f1c484c82bcdf\nThe agent is working in the background.'

  it('detects an async launch ack tool_result and parses its agentId + tool_use_id', () => {
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_agent', content: ackContent },
    ]) as unknown as SDKMessage
    const launches = backgroundSubagentLaunches(msg)
    expect(launches).toEqual([{ toolUseId: 'tu_agent', agentId: 'ace1f1c484c82bcdf' }])
  })

  it('ignores a synchronous subagent real tool_result (no ack signature)', () => {
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_sync', content: 'I found that the async agent launched at 14:32.' },
    ]) as unknown as SDKMessage
    expect(backgroundSubagentLaunches(msg)).toEqual([])
  })

  it('ignores non-user messages and tool_results without an agentId', () => {
    expect(backgroundSubagentLaunches({ type: 'assistant' } as unknown as SDKMessage)).toEqual([])
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_x', content: 'Async agent launched successfully but no id here' },
    ]) as unknown as SDKMessage
    expect(backgroundSubagentLaunches(msg)).toEqual([])
  })

  it('handles array-content acks (text blocks)', () => {
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_arr', content: [{ type: 'text', text: ackContent }] },
    ]) as unknown as SDKMessage
    expect(backgroundSubagentLaunches(msg)).toEqual([{ toolUseId: 'tu_arr', agentId: 'ace1f1c484c82bcdf' }])
  })

  it('handles a bare single-text-block ack', () => {
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_bare', content: { type: 'text', text: ackContent } },
    ]) as unknown as SDKMessage
    expect(backgroundSubagentLaunches(msg)).toEqual([{ toolUseId: 'tu_bare', agentId: 'ace1f1c484c82bcdf' }])
  })
})

describe('userMessageHasToolResult', () => {
  it('is true for a main-thread tool_result frame (parent_tool_use_id null)', () => {
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }])
    expect(userMessageHasToolResult(msg)).toBe(true)
  })

  it('is false for an echoed text-only user input', () => {
    expect(userMessageHasToolResult(userMsg('hello'))).toBe(false)
    expect(userMessageHasToolResult(userMsg([{ type: 'text', text: 'hi' }]))).toBe(false)
  })

  it('is false for an image-only user input (multimodal, no tool_result)', () => {
    const msg = userMsg([{ type: 'image', source: { type: 'base64', data: 'x', media_type: 'image/png' } }])
    expect(userMessageHasToolResult(msg)).toBe(false)
  })

  it('is true when a tool_result rides alongside other blocks', () => {
    const msg = userMsg([
      { type: 'text', text: 'see result' },
      { type: 'tool_result', tool_use_id: 'tu_2', content: 'done' },
    ])
    expect(userMessageHasToolResult(msg)).toBe(true)
  })

  it('is defensive against odd shapes', () => {
    expect(userMessageHasToolResult({ type: 'user' } as unknown as SDKMessage)).toBe(false)
    expect(userMessageHasToolResult(userMsg(null))).toBe(false)
    expect(userMessageHasToolResult(userMsg([null, 42, 'x']))).toBe(false)
  })
})

describe('isTaskNotificationUserMessage', () => {
  // The pump's echo drop-filter must NOT drop a <task-notification> user
  // message: it isn't an echo of server-broadcast human input, it's the
  // harness's background-subagent result injection. Forwarding it lets the
  // client render it as a task-result card instead of silently losing it.

  const notification = (body = '<result>ok</result>') =>
    userMsg(`<task-notification>\n<task-id>t1</task-id>\n${body}\n</task-notification>`)

  it('is true for a top-level <task-notification> text user message', () => {
    expect(isTaskNotificationUserMessage(notification())).toBe(true)
  })

  it('is true for a string-content user message that is a full <task-notification> block', () => {
    expect(isTaskNotificationUserMessage(userMsg('  <task-notification>\n<task-id>t1</task-id>\n</task-notification>'))).toBe(true)
  })

  it('is false for a string-content user message that merely starts with <task-notification> (no closing tag)', () => {
    // A human typing "<task-notification>..." (e.g. asking about the format)
    // must NOT be mistaken for a harness injection — the detector requires a
    // well-formed block with a closing tag.
    expect(isTaskNotificationUserMessage(userMsg('  <task-notification>...'))).toBe(false)
  })

  it('is false for a genuine human text input (no injection marker)', () => {
    expect(isTaskNotificationUserMessage(userMsg('hello'))).toBe(false)
    expect(isTaskNotificationUserMessage(userMsg([{ type: 'text', text: 'hi there' }]))).toBe(false)
  })

  it('is false for a tool_result frame (even if its content text mentions task-notification)', () => {
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_1', content: '<task-notification>nested</task-notification>' },
    ])
    expect(isTaskNotificationUserMessage(msg)).toBe(false)
  })

  it('is false for a subagent-internal user frame (parent_tool_use_id set)', () => {
    const msg = {
      type: 'user',
      parent_tool_use_id: 'tu_agent',
      message: { role: 'user', content: '<task-notification>x</task-notification>' },
    } as unknown as SDKMessage
    expect(isTaskNotificationUserMessage(msg)).toBe(false)
  })

  it('only matches at the start of the leading text (not mid-body)', () => {
    expect(
      isTaskNotificationUserMessage(userMsg('see result below\n<task-notification>...</task-notification>')),
    ).toBe(false)
  })

  it('is defensive against odd shapes', () => {
    expect(isTaskNotificationUserMessage({ type: 'user' } as unknown as SDKMessage)).toBe(false)
    expect(isTaskNotificationUserMessage({ type: 'assistant' } as unknown as SDKMessage)).toBe(false)
    expect(isTaskNotificationUserMessage(userMsg(null))).toBe(false)
    expect(isTaskNotificationUserMessage(userMsg([null, 42]))).toBe(false)
  })
})

describe('toolResultIds', () => {
  it('extracts tool_use_id from each tool_result block (not parent_tool_use_id)', () => {
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_a', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'tu_b', content: 'ok' },
    ])
    expect(toolResultIds(msg)).toEqual(['tu_a', 'tu_b'])
  })

  it('ignores non-tool_result blocks and non-string ids', () => {
    const msg = userMsg([
      { type: 'text', text: 'hi' },
      { type: 'tool_result', tool_use_id: 123, content: 'ok' },
      { type: 'tool_result', tool_use_id: 'tu_ok', content: 'ok' },
    ])
    expect(toolResultIds(msg)).toEqual(['tu_ok'])
  })

  it('returns empty for text-only / string content', () => {
    expect(toolResultIds(userMsg('hello'))).toEqual([])
    expect(toolResultIds(userMsg([{ type: 'text', text: 'x' }]))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// /clear is driven by SessionManager.clear() — it unloads the pre-clear
// session X (transcript preserved on disk so it stays resumable; meta removed
// from the store so X leaves the sidebar) and spawns a brand-new fresh
// session Y under a new id (no `resume:`). The
// pump no longer captures a `clearBoundaryUuid` (separate ids mean there is
// no boundary to anchor), and clear() no longer broadcasts `session-cleared`
// (Y has no pre-clear content to hide; that frame's only remaining producer
// is the SDK's own in-band `cleared` control event, forwarded in ws.ts).
// ---------------------------------------------------------------------------

function makeResult(overrides: {
  usage?: Record<string, unknown>
  modelUsage?: Record<string, { contextWindow?: number; maxOutputTokens?: number }>
} = {}): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: false,
    num_turns: 1,
    result: '',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: overrides.usage,
    modelUsage: overrides.modelUsage,
    permission_denials: [],
    uuid: '00000000-0000-0000-0000-000000000000',
    session_id: 's1',
  } as unknown as SDKMessage
}

describe('liteContextUsageFromResult', () => {
  it('returns null for non-result messages', () => {
    const msg = { type: 'assistant', message: { content: [] } } as unknown as SDKMessage
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('returns null when usage is missing', () => {
    const msg = makeResult({ modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } } })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('returns null when modelUsage is missing', () => {
    const msg = makeResult({ usage: { input_tokens: 1000 } })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('returns null when no model entry has a contextWindow', () => {
    const msg = makeResult({
      usage: { input_tokens: 1000 },
      modelUsage: { 'claude-opus-4-7': {} },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('sums all three input-token buckets', () => {
    const msg = makeResult({
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 5000,
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(6200)
    expect(out!.maxTokens).toBe(200000)
    expect(out!.rawMaxTokens).toBe(200000)
    expect(out!.percentage).toBeCloseTo((6200 / 200000) * 100, 5)
    expect(out!.model).toBe('claude-opus-4-7')
    // Cache buckets are surfaced from the top-level usage (no iterations).
    expect(out!.cacheCreationTokens).toBe(200)
    expect(out!.cacheReadTokens).toBe(5000)
  })

  it('treats missing token buckets as zero', () => {
    const msg = makeResult({
      usage: { input_tokens: 500 }, // no cache fields
      modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out!.totalTokens).toBe(500)
    // Missing cache buckets → keys omitted (not set to 0), so the UI can
    // distinguish "no cache reported" from "zero cache hit".
    expect(out!.cacheCreationTokens).toBeUndefined()
    expect(out!.cacheReadTokens).toBeUndefined()
  })

  it('uses the last iteration when usage.iterations is present', () => {
    // Multi-iteration turn (server-tool-use loop, subagent recursion).
    // Top-level usage sums across iterations and would massively
    // overstate context fill — we want only the last call's prompt.
    const msg = makeResult({
      usage: {
        // Cumulative — what we MUST NOT use.
        input_tokens: 1808000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 600000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1000 },
          { type: 'message', input_tokens: 700000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1000 },
          // Last iteration — the real context-window number.
          { type: 'message', input_tokens: 50000, cache_creation_input_tokens: 100, cache_read_input_tokens: 400000, output_tokens: 1000 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 1000000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out!.totalTokens).toBe(450100)
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.percentage).toBeCloseTo((450100 / 1000000) * 100, 5)
    // Cache buckets come from the PICKED iteration (last 'message'), not
    // the cumulative top-level usage.
    expect(out!.cacheCreationTokens).toBe(100)
    expect(out!.cacheReadTokens).toBe(400000)
  })

  it('returns null on the empty-iterations wire (unverifiable — the reconcile probe is the source there)', () => {
    // On this wire the top-level usage is a turn BILLING SUM on aggregate
    // backends and an honest single-call prompt elsewhere — indistinguishable.
    // Deriving would broadcast a possibly-inflated number that the turn-end
    // reconcile probe then corrects, flickering the bar every turn; the probe
    // alone feeds the bar on this wire instead.
    const msgEmpty = makeResult({
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 5000,
        iterations: [],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msgEmpty)).toBeNull()
  })

  it('refuses a null iterations array too (the SDK type allows it — same unverifiable class)', () => {
    const msgNull = makeResult({
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 5000,
        iterations: null,
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msgNull)).toBeNull()
  })

  it('handles iteration cache fields that are explicitly null', () => {
    // The Anthropic Beta types declare cache_*_input_tokens as `number | null`
    // on the top-level Usage; the iteration variants are `number` but defensive
    // coalescing matches the top-level path.
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 1500, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 0 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)!.totalTokens).toBe(1500)
  })

  it('skips compaction iterations and picks the last message iteration', () => {
    // The compaction iteration's `input_tokens` is the size of the
    // SUMMARIZED SOURCE MATERIAL (millions of tokens of pre-compact
    // history) — not what was sent to the model in one shot. The bar
    // must reflect the user-facing message iteration, not the internal
    // compaction operation.
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 12000, cache_creation_input_tokens: 0, cache_read_input_tokens: 30000, output_tokens: 500 },
          // Compaction reads everything to summarize. We must skip it.
          { type: 'compaction', input_tokens: 2300000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5000 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out!.totalTokens).toBe(42000) // 12000 + 30000 from the message iter
    expect(out!.maxTokens).toBe(200000)
  })

  it('skips advisor_message iterations as well', () => {
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 5000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 200 },
          { type: 'advisor_message', input_tokens: 999999, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 100 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)!.totalTokens).toBe(5000)
  })

  it('returns null when only compaction iterations exist (no message iteration)', () => {
    // No 'message' iteration in the turn — only compaction. Previously
    // this would clamp to contextWindow, producing a false 100% reading.
    // Now we return null so the bar shows the last known good value.
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { type: 'compaction', input_tokens: 2337000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5000 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('returns null when iterations have no type field', () => {
    // SDK may return iterations without a `type` field — all iterations
    // would fail the type === 'message' check. Return null to avoid
    // falling back to a potentially-cumulative value.
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { input_tokens: 50000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1000 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('returns null when raw total exceeds context window (unparseable SDK data)', () => {
    // The SDK reported more tokens than the context window can hold —
    // the data is unparseable. Return null rather than clamping to 100%.
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 500000, cache_creation_input_tokens: 0, cache_read_input_tokens: 600000, output_tokens: 1000 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('picks the first model entry with a positive contextWindow', () => {
    const msg = makeResult({
      usage: { input_tokens: 100 },
      modelUsage: {
        'fallback-model': { contextWindow: 0 },
        'real-model': { contextWindow: 100000 },
      },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out!.model).toBe('real-model')
    expect(out!.maxTokens).toBe(100000)
  })

  it('surfaces outputTokens from the picked message iteration', () => {
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4321 },
        ],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)!.outputTokens).toBe(4321)
  })

  it('computes autoCompactThreshold from contextWindow and maxOutputTokens', () => {
    // effectiveContextWindow = 200000 - min(32000, 20000) = 180000
    // threshold            = 180000 - 13000 = 167000
    const msg = makeResult({
      usage: { input_tokens: 1000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000, maxOutputTokens: 32000 } },
    })
    expect(liteContextUsageFromResult(msg)!.autoCompactThreshold).toBe(167000)
  })

  it('falls back to the 20000 output floor when maxOutputTokens is absent', () => {
    // effectiveContextWindow = 200000 - 20000 = 180000; threshold = 167000
    const msg = makeResult({
      usage: { input_tokens: 1000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)!.autoCompactThreshold).toBe(167000)
  })

  it('caps maxOutputTokens at the 20000 floor even when it is smaller', () => {
    // maxOutputTokens 8000 < 20000, so effective = 200000 - 8000 = 192000
    // threshold = 192000 - 13000 = 179000
    const msg = makeResult({
      usage: { input_tokens: 1000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000, maxOutputTokens: 8000 } },
    })
    expect(liteContextUsageFromResult(msg)!.autoCompactThreshold).toBe(179000)
  })

  it('surfaces the model maxOutputTokens on the lite snapshot', () => {
    const msg = makeResult({
      usage: { input_tokens: 50000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000, maxOutputTokens: 32000 } },
    })
    expect(liteContextUsageFromResult(msg)!.maxOutputTokens).toBe(32000)
  })

  it('omits maxOutputTokens when the model does not report it', () => {
    const msg = makeResult({
      usage: { input_tokens: 50000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)!.maxOutputTokens).toBeUndefined()
  })

  it('returns null for a spawn/restart warm-up result with all-zero usage', () => {
    // The SDK emits a placeholder `result` at spawn/restart with iterations=[]
    // and every bucket zero. Broadcasting it would clobber the last good
    // snapshot with `0 / N · 0.0%` — keep the last good value instead.
    const msg = makeResult({
      usage: {
        input_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        iterations: [],
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('drops a corrupt cache_read bucket and reports the non-cached input total', () => {
    // Some proxies return a garbage conversation counter in
    // cache_read_input_tokens (4M for a long chat) instead of a per-request
    // value. A single bucket can never exceed the window in a valid response,
    // so the payload is provably corrupt — drop the bucket and report the
    // surviving non-cached input_tokens. `input_tokens` alone under-reports a
    // genuinely cached conversation, but a bucket over the window is *by
    // definition* not a legitimate cache hit (the full prompt must fit in the
    // window), so this is the best non-blocking estimate for a corrupt turn.
    const msg = makeResult({
      usage: { input_tokens: 50000, cache_read_input_tokens: 4000000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(50000)
    expect(out!.percentage).toBe(25)
    expect(out!.cacheReadTokens).toBeUndefined()
    expect(out!.degraded).toBe(true)
  })

  it('drops a corrupt cache_creation bucket and reports the non-cached input total', () => {
    const msg = makeResult({
      usage: { input_tokens: 1000, cache_creation_input_tokens: 3000000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(1000)
    expect(out!.cacheCreationTokens).toBeUndefined()
    expect(out!.degraded).toBe(true)
  })

  it('drops both corrupt cache buckets and reports the non-cached input total', () => {
    const msg = makeResult({
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 4000000,
        cache_read_input_tokens: 5000000,
      },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(1000)
    expect(out!.cacheCreationTokens).toBeUndefined()
    expect(out!.cacheReadTokens).toBeUndefined()
    expect(out!.degraded).toBe(true)
  })

  it('reports the input-only fallback for the production corruption shape (small input + cache_read over window)', () => {
    // Regression: session 8481f67b flip-flopped between 67% (cache_read 0.67M
    // kept) and 0.04% (cache_read 1.3M dropped → input-only fallback of 400).
    // The tiny reading is the best non-blocking estimate for a corrupt turn —
    // the authoritative breakdown comes from the on-demand SettingsPanel REST
    // endpoint. Rejecting the whole snapshot instead froze the bar empty on a
    // proxy that returns a corrupt bucket on EVERY turn (no last-good to keep).
    const msg = makeResult({
      usage: { input_tokens: 400, cache_read_input_tokens: 1326080 },
      modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(400)
    expect(out!.percentage).toBeCloseTo(0.04, 10)
    expect(out!.cacheReadTokens).toBeUndefined()
    expect(out!.degraded).toBe(true)
  })

  it('returns null when input_tokens alone exceeds the context window', () => {
    // Guard 1 only drops cache buckets; a real input_tokens over the window
    // is still unparseable and must keep the last good value (never a false
    // 100% reading).
    const msg = makeResult({
      usage: { input_tokens: 300000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })

  it('keeps a cache bucket exactly at the context window (not dropped)', () => {
    // Guard 1 drops buckets strictly GREATER than the window (`>`), so a
    // bucket exactly equal to it is legitimate — prompt fully in cache at
    // exactly 100%. Pin the boundary so the `>` vs `>=` choice stays.
    const msg = makeResult({
      usage: { input_tokens: 0, cache_read_input_tokens: 200000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    const out = liteContextUsageFromResult(msg)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(200000)
    expect(out!.percentage).toBe(100)
    expect(out!.cacheReadTokens).toBe(200000)
    // Bucket at the window is legitimate, not degraded.
    expect(out!.degraded).toBeUndefined()
  })

  it('rejects a corrupt bucket whose survivors total zero (Guard 2 zero-total)', () => {
    // input=0 with a cache_read bucket over the window: Guard 1 drops the
    // bucket, the recomputed total is 0, and Guard 2 (zero-total) returns
    // null — so a dropped corrupt bucket can never broadcast a false 0%.
    const msg = makeResult({
      usage: { input_tokens: 0, cache_read_input_tokens: 4000000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })
    expect(liteContextUsageFromResult(msg)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// liteContextUsageFromAssistant — mid-turn refresh from each `assistant`
// message, reusing the context window cached on the last `result` snapshot.
// ---------------------------------------------------------------------------

function makeAssistant(overrides: {
  usage?: Record<string, unknown>
  parent_tool_use_id?: string | null
} = {}): SDKMessage {
  return {
    type: 'assistant',
    parent_tool_use_id: overrides.parent_tool_use_id ?? null,
    message: { role: 'assistant', content: [], usage: overrides.usage },
  } as unknown as SDKMessage
}

describe('liteContextUsageFromAssistant', () => {
  const cached: LiteContextUsage = {
    totalTokens: 1000,
    maxTokens: 200000,
    rawMaxTokens: 200000,
    percentage: 0.5,
    model: 'claude-opus-4-7',
    autoCompactThreshold: 167000,
    maxOutputTokens: 32000,
  }

  it('returns null for non-assistant messages', () => {
    expect(liteContextUsageFromAssistant({ type: 'result' } as unknown as SDKMessage, cached)).toBeNull()
  })

  it('returns null when no cached snapshot exists (first turn, pre-result)', () => {
    const msg = makeAssistant({ usage: { input_tokens: 1000 } })
    expect(liteContextUsageFromAssistant(msg, undefined)).toBeNull()
  })

  it('returns null when cached snapshot lacks a usable context window', () => {
    const msg = makeAssistant({ usage: { input_tokens: 1000 } })
    expect(liteContextUsageFromAssistant(msg, { ...cached, maxTokens: 0 })).toBeNull()
  })

  it('returns null when the assistant message lacks a usage payload', () => {
    const msg = { type: 'assistant', parent_tool_use_id: null, message: { content: [] } } as unknown as SDKMessage
    expect(liteContextUsageFromAssistant(msg, cached)).toBeNull()
  })

  it('skips subagent frames (parent_tool_use_id set)', () => {
    // A subagent has its own context window; updating the main-thread bar
    // from it would misrepresent the main conversation.
    const msg = makeAssistant({
      usage: { input_tokens: 500 },
      parent_tool_use_id: 'tu_subagent',
    })
    expect(liteContextUsageFromAssistant(msg, cached)).toBeNull()
  })

  it('sums all three input buckets and reuses the cached window/model/threshold', () => {
    const msg = makeAssistant({
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 5000,
        output_tokens: 4321,
      },
    })
    const out = liteContextUsageFromAssistant(msg, cached)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(6200)
    expect(out!.maxTokens).toBe(200000)
    expect(out!.rawMaxTokens).toBe(200000)
    expect(out!.percentage).toBeCloseTo((6200 / 200000) * 100, 5)
    expect(out!.model).toBe('claude-opus-4-7')
    expect(out!.outputTokens).toBe(4321)
    expect(out!.autoCompactThreshold).toBe(167000)
    expect(out!.maxOutputTokens).toBe(32000)
    // Cache buckets forwarded from the assistant message's own usage.
    expect(out!.cacheCreationTokens).toBe(200)
    expect(out!.cacheReadTokens).toBe(5000)
    // All buckets fit in the window — a healthy snapshot, not degraded.
    expect(out!.degraded).toBeUndefined()
  })

  it('omits cache/output keys when the assistant usage lacks them', () => {
    const msg = makeAssistant({ usage: { input_tokens: 500 } })
    const out = liteContextUsageFromAssistant(msg, cached)
    expect(out!.totalTokens).toBe(500)
    expect(out!.cacheCreationTokens).toBeUndefined()
    expect(out!.cacheReadTokens).toBeUndefined()
    expect(out!.outputTokens).toBeUndefined()
  })

  it('returns null when the prompt size exceeds the cached context window', () => {
    const msg = makeAssistant({
      usage: { input_tokens: 500000, cache_read_input_tokens: 600000 },
    })
    expect(liteContextUsageFromAssistant(msg, cached)).toBeNull()
  })

  it('returns null for an all-zero usage payload (opening assistant frame)', () => {
    // Every turn's opening assistant message carries a usage object that is
    // present but all-zero. Broadcasting it would drop the bar to 0%.
    expect(liteContextUsageFromAssistant(makeAssistant({ usage: {} }), cached)).toBeNull()
  })

  it('returns null when input and output tokens are both zero', () => {
    const msg = makeAssistant({ usage: { input_tokens: 0, output_tokens: 0 } })
    expect(liteContextUsageFromAssistant(msg, cached)).toBeNull()
  })

  it('drops a corrupt cache_read bucket and reports the non-cached input total', () => {
    const msg = makeAssistant({
      usage: { input_tokens: 1000, cache_read_input_tokens: 3000000 },
    })
    const out = liteContextUsageFromAssistant(msg, cached)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(1000)
    expect(out!.cacheReadTokens).toBeUndefined()
    expect(out!.degraded).toBe(true)
  })

  it('carries autoCompactEnabled forward from the cached snapshot', () => {
    const msg = makeAssistant({ usage: { input_tokens: 500 } })
    expect(
      liteContextUsageFromAssistant(msg, { ...cached, autoCompactEnabled: false })!.autoCompactEnabled,
    ).toBe(false)
    expect(
      liteContextUsageFromAssistant(msg, { ...cached, autoCompactEnabled: true })!.autoCompactEnabled,
    ).toBe(true)
    expect(liteContextUsageFromAssistant(msg, cached)!.autoCompactEnabled).toBeUndefined()
  })
})


describe('fastModeStateOf', () => {
  it('extracts on/off/cooldown from a message', () => {
    expect(fastModeStateOf({ type: 'result', fast_mode_state: 'on' } as never)).toBe('on')
    expect(fastModeStateOf({ type: 'system', subtype: 'init', fast_mode_state: 'off' } as never)).toBe('off')
    expect(fastModeStateOf({ type: 'result', fast_mode_state: 'cooldown' } as never)).toBe('cooldown')
  })

  it('returns undefined when the field is absent or unrecognized', () => {
    expect(fastModeStateOf({ type: 'assistant' } as never)).toBeUndefined()
    expect(fastModeStateOf({ type: 'result', fast_mode_state: 'bogus' } as never)).toBeUndefined()
    expect(fastModeStateOf({ type: 'result' } as never)).toBeUndefined()
  })
})

describe('compactingOf', () => {
  it('extracts true/false from system/status frames', () => {
    expect(compactingOf(sysFrame('status', { status: 'compacting' }))).toBe(true)
    expect(compactingOf(sysFrame('status', { status: null }))).toBe(false)
    expect(compactingOf(sysFrame('status', { status: 'requesting' }))).toBe(false)
  })

  it('returns undefined for anything that is not a system/status frame', () => {
    expect(compactingOf({ type: 'system', subtype: 'init' } as never)).toBeUndefined()
    expect(compactingOf({ type: 'assistant' } as never)).toBeUndefined()
    expect(compactingOf({ type: 'result', subtype: 'success' } as never)).toBeUndefined()
  })

  it('narrows plugin load errors off system/init frames', () => {
    expect(pluginErrorsOf(sysFrame('init', {
      plugin_errors: [
        { plugin: 'translator@crw-official', type: 'path-not-found', message: 'no such directory', path: '/plugins/translator' },
        { plugin: 'broken@mp', type: 'manifest-validation-error', message: 'invalid manifest' },
      ],
    }))).toEqual([
      { plugin: 'translator@crw-official', type: 'path-not-found', message: 'no such directory', path: '/plugins/translator' },
      { plugin: 'broken@mp', type: 'manifest-validation-error', message: 'invalid manifest' },
    ])
  })

  it('returns [] when the key is absent on a real init frame (clean load / older CLI)', () => {
    expect(pluginErrorsOf(sysFrame('init'))).toEqual([])
    expect(pluginErrorsOf(sysFrame('init', { plugin_errors: [] }))).toEqual([])
  })

  it('drops malformed entries and defaults a missing type', () => {
    expect(pluginErrorsOf(sysFrame('init', {
      plugin_errors: [
        null,
        42,
        { plugin: 'x' },
        { message: 'no plugin name' },
        { plugin: 'y', message: 'm', type: 7 },
      ],
    }))).toEqual([{ plugin: 'y', type: 'generic-error', message: 'm' }])
  })

  it('returns undefined for anything that is not a system/init frame', () => {
    expect(pluginErrorsOf({ type: 'system', subtype: 'status' } as never)).toBeUndefined()
    expect(pluginErrorsOf({ type: 'assistant' } as never)).toBeUndefined()
    expect(pluginErrorsOf({ type: 'result', subtype: 'success' } as never)).toBeUndefined()
  })

  it('treats a status frame with an absent/unrecognized status as not compacting', () => {
    // `status` is required on SDK status frames, but defensively an absent or
    // unknown value means "not compacting" (same as `null` / `requesting`).
    expect(compactingOf({ type: 'system', subtype: 'status' } as never)).toBe(false)
    expect(compactingOf(sysFrame('status', { status: 'bogus' }))).toBe(false)
  })
})

describe('hookLifecycleMessage', () => {
  it('maps hook responses to completed runtime events', () => {
    const event = hookLifecycleMessage({
      type: 'system',
      subtype: 'hook_response',
      hook_id: 'h1',
      hook_name: 'audit',
      hook_event: 'Stop',
      outcome: 'error',
      output: 'failed',
      stdout: '',
      stderr: 'failed',
    } as unknown as SDKMessage)

    expect(event).toMatchObject({
      kind: 'completed',
      run: { id: 'h1', hookName: 'audit', event: 'Stop', status: 'error', output: 'failed' },
    })
  })

  it('trims very large hook outputs before retaining them', () => {
    const output = 'a'.repeat(30_000)
    const event = hookLifecycleMessage({
      type: 'system',
      subtype: 'hook_progress',
      hook_id: 'h1',
      hook_name: 'audit',
      hook_event: 'Stop',
      output,
      stdout: output,
      stderr: '',
    } as unknown as SDKMessage)

    expect(event?.run.output?.length).toBeLessThan(output.length)
    expect(event?.run.output).toContain('chars omitted')
  })
})

// ---------------------------------------------------------------------------
// trimLargeToolResults
// ---------------------------------------------------------------------------

describe('trimLargeToolResults', () => {
  it('trims a string tool_result content exceeding 50K chars', () => {
    const big = 'x'.repeat(80_000)
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_1', content: big }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: string }> } })
      .message.content[0]
    expect(block.content.length).toBeLessThan(big.length)
    expect(block.content).toContain('chars omitted')
  })

  it('trims a text block inside an array tool_result content', () => {
    const big = 'y'.repeat(80_000)
    const msg = userMsg([{
      type: 'tool_result',
      tool_use_id: 'tu_2',
      content: [{ type: 'text', text: big }],
    }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: Array<{ text: string }> }> } })
      .message.content[0]
    expect(block.content[0].text.length).toBeLessThan(big.length)
    expect(block.content[0].text).toContain('chars omitted')
  })

  it('leaves small tool_result content untouched', () => {
    const small = 'hello world'
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_3', content: small }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: string }> } })
      .message.content[0]
    expect(block.content).toBe(small)
  })

  it('ignores non-user messages entirely', () => {
    const msg = { type: 'assistant', message: { content: [] } } as unknown as SDKMessage
    // Should not throw
    trimLargeToolResults(msg)
  })

  it('ignores text-only user messages (no tool_result blocks)', () => {
    const msg = userMsg([{ type: 'text', text: 'a'.repeat(80_000) }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ text: string }> } })
      .message.content[0]
    expect(block.text).toBe('a'.repeat(80_000)) // untouched — not a tool_result
  })

  it('handles mixed content: only tool_result blocks are trimmed', () => {
    const big = 'z'.repeat(80_000)
    const msg = userMsg([
      { type: 'text', text: 'context' },
      { type: 'tool_result', tool_use_id: 'tu_4', content: big },
    ])
    trimLargeToolResults(msg)
    const content = (msg as { message: { content: Array<unknown> } }).message.content
    // Text block untouched
    expect((content[0] as { text: string }).text).toBe('context')
    // tool_result trimmed
    expect((content[1] as { content: string }).content.length).toBeLessThan(big.length)
    expect((content[1] as { content: string }).content).toContain('chars omitted')
  })

  it('preserves head and tail in trimmed output', () => {
    const head = 'START_MARKER_' + 'a'.repeat(30_000)
    const tail = 'b'.repeat(20_000) + '_END_MARKER'
    const big = head + tail
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_5', content: big }])
    trimLargeToolResults(msg)
    const result = (msg as { message: { content: Array<{ content: string }> } })
      .message.content[0].content
    expect(result).toContain('START_MARKER_')
    expect(result).toContain('_END_MARKER')
    expect(result).toContain('chars omitted')
  })

  // --- Boundary tests ---

  it('does not trim content at exactly the 50K limit', () => {
    const exact = 'a'.repeat(50_000)
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_b1', content: exact }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: string }> } })
      .message.content[0]
    expect(block.content).toBe(exact) // same reference, untouched
  })

  it('trims content one char over the limit', () => {
    const over = 'a'.repeat(50_001)
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_b2', content: over }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: string }> } })
      .message.content[0]
    expect(block.content.length).toBeLessThan(50_001)
    expect(block.content).toContain('chars omitted')
  })

  // --- Exact output size ---

  it('produces expected output size: head(30K) + marker + tail(15K)', () => {
    const big = 'x'.repeat(80_000)
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_s1', content: big }])
    trimLargeToolResults(msg)
    const result = (msg as { message: { content: Array<{ content: string }> } })
      .message.content[0].content
    // 30_000 (head) + "\n\n[... 35000 chars omitted ...]\n\n" (29 chars) + 15_000 (tail)
    const marker = '\n\n[... 35000 chars omitted ...]\n\n'
    expect(result.length).toBe(30_000 + marker.length + 15_000)
  })

  // --- Null / empty content ---

  it('handles tool_result with null content without throwing', () => {
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_n1', content: null }])
    expect(() => trimLargeToolResults(msg)).not.toThrow()
  })

  it('handles tool_result with undefined content without throwing', () => {
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_n2' }])
    expect(() => trimLargeToolResults(msg)).not.toThrow()
  })

  it('handles tool_result with empty array content without throwing', () => {
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_n3', content: [] }])
    expect(() => trimLargeToolResults(msg)).not.toThrow()
  })

  // --- Multiple tool_result blocks ---

  it('trims only the oversized block when multiple tool_results exist', () => {
    const small = 'small output'
    const big = 'z'.repeat(80_000)
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_m1', content: small },
      { type: 'tool_result', tool_use_id: 'tu_m2', content: big },
      { type: 'tool_result', tool_use_id: 'tu_m3', content: small },
    ])
    trimLargeToolResults(msg)
    const blocks = (msg as { message: { content: Array<{ content: string }> } })
      .message.content
    expect(blocks[0].content).toBe(small) // untouched
    expect(blocks[1].content.length).toBeLessThan(big.length) // trimmed
    expect(blocks[1].content).toContain('chars omitted')
    expect(blocks[2].content).toBe(small) // untouched
  })

  // --- Negative: assistant messages ---

  it('does not touch tool_result-like blocks inside assistant messages', () => {
    const big = 'a'.repeat(80_000)
    const msg = {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu', input: { data: big } }] },
    } as unknown as SDKMessage
    trimLargeToolResults(msg)
    // The big string inside input.data should be untouched — the function
    // only processes user messages.
    const content = (msg as { message: { content: unknown[] } }).message.content
    const block = content[0] as { input: { data: string } }
    expect(block.input.data).toBe(big)
  })

  // --- Top-level `tool_use_result` ---
  //
  // The SDK ALSO writes the full tool output at the TOP LEVEL of a user
  // frame (`tool_use_result`, snake_case on the live Query stream — the CLI's
  // on-disk JSONL spells it `toolUseResult`), separate from the
  // `message.content` tool_result block. trimLargeToolResultBlock above only
  // shrinks the in-content block; without this drop a multi-MB tool output
  // (e.g. a WebFetch page) rides into the history ring and WS replay in full,
  // blowing past MAX_QUEUE_CHARS on every subscribe → 1011 force-close → the
  // "Stream reconnecting…" loop. The field is read nowhere in the app.

  it('drops a large top-level tool_use_result on a user message', () => {
    const msg = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_tr1', content: 'small' }] },
      tool_use_result: [{ type: 'text', text: 'x'.repeat(2_000_000) }],
    } as unknown as SDKMessage
    trimLargeToolResults(msg)
    expect((msg as { tool_use_result?: unknown }).tool_use_result).toBeUndefined()
    // The in-content tool_result block is untouched when small.
    const block = (msg as { message: { content: Array<{ content: string }> } }).message.content[0]
    expect(block.content).toBe('small')
  })

  it('drops tool_use_result even when the content block is also trimmed', () => {
    const big = 'z'.repeat(80_000)
    const msg = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_tr2', content: big }] },
      tool_use_result: [{ type: 'text', text: big }],
    } as unknown as SDKMessage
    trimLargeToolResults(msg)
    expect((msg as { tool_use_result?: unknown }).tool_use_result).toBeUndefined()
    const block = (msg as { message: { content: Array<{ content: string }> } }).message.content[0]
    expect(block.content).toContain('chars omitted')
  })

  it('only drops tool_use_result on user messages (non-user frames untouched)', () => {
    const msg = {
      type: 'assistant',
      message: { content: [] },
      tool_use_result: [{ type: 'text', text: 'stays' }],
    } as unknown as SDKMessage
    trimLargeToolResults(msg)
    expect((msg as { tool_use_result?: unknown }).tool_use_result).toBeDefined()
  })

  // --- Oversized base64 `image` blocks inside tool_result content ---
  //
  // A screenshot / MCP image result puts a base64 `image` block in the
  // tool_result content array (the client RENDERS these as real <img>s — see
  // ToolResultDetails), so unlike the persist path we must NOT drop all
  // images. But an un-capped multi-MB image is the same 8M WS-frame poison as
  // the top-level tool_use_result above. Oversized images are REPLACED with a
  // text marker (truncating base64 would decode-fail and render as a broken
  // <img>); small images pass through untouched so screenshots keep working.

  it('replaces an oversized base64 image block inside array tool_result content with a text marker', () => {
    const msg = userMsg([{
      type: 'tool_result',
      tool_use_id: 'tu_img1',
      content: [
        { type: 'text', text: 'screenshot:' },
        { type: 'image', source: { type: 'base64', data: 'x'.repeat(2_500_000), media_type: 'image/png' } },
      ],
    }])
    trimLargeToolResults(msg)
    const content = (msg as { message: { content: Array<{ content: Array<{ type: string; text?: string }> }> } })
      .message.content[0].content
    expect(content[0].text).toBe('screenshot:') // text neighbor untouched
    expect(content[1].type).toBe('text')
    expect(content[1].text).toContain('image omitted')
    // The multi-MB base64 must not survive anywhere in the message.
    expect(JSON.stringify(msg)).not.toContain('x'.repeat(100))
  })

  it('replaces an oversized image-only tool_result (single object content) with a text marker', () => {
    const msg = userMsg([{
      type: 'tool_result',
      tool_use_id: 'tu_img2',
      content: { type: 'image', source: { type: 'base64', data: 'x'.repeat(2_500_000), media_type: 'image/png' } },
    }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: unknown }> } }).message.content[0]
    expect(block.content).toEqual({ type: 'text', text: '[image omitted — too large to sync]' })
  })

  it('head+tail truncates a bare single-object text tool_result content', () => {
    const big = 'z'.repeat(80_000)
    const msg = userMsg([{
      type: 'tool_result',
      tool_use_id: 'tu_singletxt',
      content: { type: 'text', text: big },
    }])
    trimLargeToolResults(msg)
    const block = (msg as { message: { content: Array<{ content: { type: string; text: string } }> } })
      .message.content[0]
    // Single-object shape preserved, text head+tail truncated in place.
    expect(block.content.type).toBe('text')
    expect(block.content.text.length).toBeLessThan(big.length)
    expect(block.content.text).toContain('chars omitted')
  })

  it('keeps small base64 image blocks untouched (screenshot tools keep rendering)', () => {
    const img = { type: 'image', source: { type: 'base64', data: 'small-img', media_type: 'image/png' } }
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_img3', content: [img] }])
    trimLargeToolResults(msg)
    const content = (msg as { message: { content: Array<{ content: Array<unknown> }> } })
      .message.content[0].content
    expect(content[0]).toBe(img) // same reference — untouched
  })

  it('keeps durable image ref blocks untouched (no base64 to cap)', () => {
    const refBlock = {
      type: 'image',
      attachment: { id: `sha256:${'ef'.repeat(32)}`, mediaType: 'image/png', bytes: 4, width: 10, height: 20 },
    }
    const msg = userMsg([{ type: 'tool_result', tool_use_id: 'tu_refimg', content: [{ type: 'text', text: 'shot' }, refBlock] }])
    trimLargeToolResults(msg)
    const content = (msg as { message: { content: Array<{ content: Array<unknown> }> } })
      .message.content[0].content
    expect(content[1]).toBe(refBlock)
  })

  it('keeps an image at exactly the 2M cap and replaces one char over', () => {
    const atLimit = 'a'.repeat(2_000_000)
    const over = 'b'.repeat(2_000_001)
    const msg = userMsg([
      { type: 'tool_result', tool_use_id: 'tu_img4', content: [
        { type: 'image', source: { type: 'base64', data: atLimit, media_type: 'image/png' } },
      ] },
      { type: 'tool_result', tool_use_id: 'tu_img5', content: [
        { type: 'image', source: { type: 'base64', data: over, media_type: 'image/png' } },
      ] },
    ])
    trimLargeToolResults(msg)
    const blocks = (msg as { message: { content: Array<{ content: Array<{ type: string }> }> } })
      .message.content
    expect(blocks[0].content[0].type).toBe('image') // at limit → kept
    expect(blocks[1].content[0].type).toBe('text') // one over → replaced
  })

  it('does not cap url-source image blocks', () => {
    const msg = userMsg([{
      type: 'tool_result',
      tool_use_id: 'tu_img6',
      content: [{ type: 'image', source: { type: 'url', url: 'http://x' } }],
    }])
    trimLargeToolResults(msg)
    const content = (msg as { message: { content: Array<{ content: Array<{ type: string }> }> } })
      .message.content[0].content
    expect(content[0].type).toBe('image')
  })
})

// ---------------------------------------------------------------------------
// applyTaskEvent — fold one SDK task_* system frame into `session.runtime.tasks.tasks`
// and push a full snapshot to the session's taskSubscribers.
//
// Upsert semantics are the core contract: task_updated / task_progress /
// task_notification may arrive WITHOUT a prior task_started (frame loss,
// late subscribe, CLI quirks), so a missing record must be created as a
// stub from whatever the frame carries — the TasksPanel shows partial
// state rather than a hole.
// ---------------------------------------------------------------------------

function makeTaskSession(): { session: Session; snapshots: TaskRecordUi[][] } {
  const snapshots: TaskRecordUi[][] = []
  const runtime = makeSessionRuntime()
  runtime.tasks.tasks = new Map<string, TaskRecordUi>()
  runtime.channels.taskSubscribers = new Set([{ push: (t: TaskRecordUi[]) => snapshots.push(t) }]) as unknown as Session['runtime']['channels']['taskSubscribers']
  const session = {
    meta: { id: 's-task', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false },
    runtime,
    services: { handle: {} },
  } as unknown as Session
  return { session, snapshots }
}

function sysFrame(subtype: string, extra: Record<string, unknown> = {}): SDKMessage {
  return { type: 'system', subtype, ...extra } as unknown as SDKMessage
}

describe('applyTaskEvent', () => {
  it('projects large results once at the production task fan-out', () => {
    const { session, snapshots } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1', status: 'completed', result: 'x'.repeat(100_000),
    }))
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0][0].result).toBeUndefined()
    expect(snapshots[0][0].resultRef).toMatchObject({ projection: 'partial', totalChars: 100_000 })
    expect(session.runtime.tasks.tasks.get('t1')?.result).toHaveLength(100_000)
  })

  it('opens the delivery ledger on a terminal frame and lets the injection settle it', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't1', tool_use_id: 'tu1', description: 'bg agent', task_type: 'local_agent',
      is_backgrounded: true,
    }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1', tool_use_id: 'tu1', status: 'completed', result: 'OUT', is_backgrounded: true,
    }))
    // The terminal frame proves the result EXISTS, not that the model saw it.
    expect(session.runtime.tasks.tasks.get('t1')!.deliveredToModel).toBe(false)

    applyTaskNotificationInjection(session, {
      type: 'user', parent_tool_use_id: null,
      message: { content: [{ type: 'text', text:
        '<task-notification><task-id>t1</task-id><tool-use-id>tu1</tool-use-id>' +
        '<status>completed</status><result>OUT</result></task-notification>' }] },
    } as unknown as SDKMessage)
    expect(session.runtime.tasks.tasks.get('t1')!.deliveredToModel).toBe(true)
  })

  it('treats a terminal task_updated patch as unread until an injection folds it', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't1', description: 'bg agent', is_backgrounded: true,
    }))
    applyTaskEvent(session, sysFrame('task_updated', {
      task_id: 't1', patch: { status: 'failed', end_time: 5 }, is_backgrounded: true,
    }))
    expect(session.runtime.tasks.tasks.get('t1')!.deliveredToModel).toBe(false)
  })

  it('resets the delivery ledger on a new run of the same task', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd', run_id: 'run-a', is_backgrounded: true }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1', status: 'completed', result: 'OLD', run_id: 'run-a', is_backgrounded: true,
    }))
    session.runtime.tasks.tasks.set('t1', { ...session.runtime.tasks.tasks.get('t1')!, deliveredToModel: true, restartNoticedAt: 7 })
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd2', run_id: 'run-b', is_backgrounded: true }))
    const rec = session.runtime.tasks.tasks.get('t1')!
    expect(rec.deliveredToModel).toBeUndefined()
    expect(rec.restartNoticedAt).toBeUndefined()
  })

  it('carries run_id (SDK 0.3.295) onto the record and advances it on a newer run', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd', run_id: 'run-b' }))
    expect(session.runtime.tasks.tasks.get('t1')?.runId).toBe('run-b')

    // A frame from a run sorting AFTER the record's run opened later —
    // accept and advance.
    applyTaskEvent(session, sysFrame('task_updated', { task_id: 't1', patch: { status: 'completed' }, run_id: 'run-c' }))
    expect(session.runtime.tasks.tasks.get('t1')?.runId).toBe('run-c')
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('completed')
  })

  it('clears the previous run result when a new run starts', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd', run_id: 'run-a' }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1', status: 'completed', result: 'old output', run_id: 'run-a',
    }))

    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd', run_id: 'run-b' }))

    expect(session.runtime.tasks.tasks.get('t1')?.runId).toBe('run-b')
    expect(session.runtime.tasks.tasks.get('t1')?.result).toBeUndefined()
  })

  it('drops a late frame from a superseded run (run_id sorts before the record)', () => {
    const { session, snapshots } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd', run_id: 'run-b' }))
    applyTaskEvent(session, sysFrame('task_updated', { task_id: 't1', patch: { status: 'completed' }, run_id: 'run-b' }))
    const before = snapshots.length

    // run-a opened before run-b: a task_updated (or terminal) from it is a
    // late event from the dead run and must flip nothing.
    applyTaskEvent(session, sysFrame('task_updated', { task_id: 't1', patch: { status: 'running' }, run_id: 'run-a' }))
    applyTaskEvent(session, sysFrame('task_notification', { task_id: 't1', status: 'failed', run_id: 'run-a' }))

    expect(snapshots.length).toBe(before)
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('completed')
    expect(session.runtime.tasks.tasks.get('t1')?.runId).toBe('run-b')
  })

  it('folds the run exit code onto the record and keeps the last known one', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1', status: 'completed', result: 'OUT', exit_code: 2,
    }))
    expect(session.runtime.tasks.tasks.get('t1')?.exitCode).toBe(2)

    // A later frame without a code (a monitor notification, an older producer)
    // must not erase it.
    applyTaskEvent(session, sysFrame('task_notification', { task_id: 't1', status: 'completed' }))
    expect(session.runtime.tasks.tasks.get('t1')?.exitCode).toBe(2)

    // A non-numeric value is ignored rather than folded as `undefined`.
    applyTaskEvent(session, sysFrame('task_notification', { task_id: 't2', status: 'failed', exit_code: 'killed' }))
    expect(session.runtime.tasks.tasks.get('t2')?.exitCode).toBeUndefined()
  })

  it('passes frames without run_id through (older CLIs, watcher-synthesized notifications)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'd', run_id: 'run-b' }))
    applyTaskEvent(session, sysFrame('task_notification', { task_id: 't1', status: 'completed' }))

    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('completed')
    // The record keeps its known run — an untagged frame says nothing about runs.
    expect(session.runtime.tasks.tasks.get('t1')?.runId).toBe('run-b')
  })

  it('task_started creates a running record with the frame fields narrowed', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't1',
      tool_use_id: 'tu1',
      description: 'run sleep 300',
      subagent_type: 'Explore',
      task_type: 'shell',
      workflow_name: 'wf',
      skip_transcript: true,
      ambient: true,
      receivedAt: 111,
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      taskId: 't1',
      toolUseId: 'tu1',
      description: 'run sleep 300',
      subagentType: 'Explore',
      taskType: 'shell',
      workflowName: 'wf',
      status: 'running',
      skipTranscript: true,
      ambient: true,
      startedAt: 111,
      endedAt: undefined,
    })
  })

  it('normalizes the frame task_type onto the friendly label the UI matches on', () => {
    // The frames say local_bash / local_agent / local_workflow; TasksPanel's
    // TypeIcon matches shell / subagent / workflow. Records used to carry
    // whichever spelling their creating writer happened to use, so the same
    // kind of task rendered differently depending on who created it first.
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'bash', task_type: 'local_bash', receivedAt: 1 }))
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'agent', task_type: 'local_agent', receivedAt: 2 }))
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'wf', task_type: 'local_workflow', receivedAt: 3 }))
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'odd', task_type: 'brand_new_kind', receivedAt: 4 }))
    expect(session.runtime.tasks.tasks.get('bash')?.taskType).toBe('shell')
    expect(session.runtime.tasks.tasks.get('agent')?.taskType).toBe('subagent')
    expect(session.runtime.tasks.tasks.get('wf')?.taskType).toBe('workflow')
    // Unknown discriminants survive rather than being dropped.
    expect(session.runtime.tasks.tasks.get('odd')?.taskType).toBe('brand_new_kind')
  })

  it('task_started keeps ambient undefined when the frame omits it (older CLIs)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't2', description: 'plain task', receivedAt: 5,
    }))
    const rec = session.runtime.tasks.tasks.get('t2')!
    expect(rec.ambient).toBeUndefined()
    expect(rec.skipTranscript).toBeUndefined()
  })

  it('task_started folds is_backgrounded (true for async, false for foreground)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't-bg', tool_use_id: 'tu-bg', description: 'bg agent',
      task_type: 'local_agent', is_backgrounded: true, receivedAt: 1,
    }))
    expect(session.runtime.tasks.tasks.get('t-bg')).toMatchObject({ taskId: 't-bg', isBackgrounded: true })

    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't-fg', tool_use_id: 'tu-fg', description: 'fg agent',
      task_type: 'local_agent', is_backgrounded: false, receivedAt: 2,
    }))
    expect(session.runtime.tasks.tasks.get('t-fg')).toMatchObject({ taskId: 't-fg', isBackgrounded: false })
  })

  it('task_started leaves isBackgrounded undefined when the frame omits it (older CLIs)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't-x', description: 'plain', receivedAt: 3,
    }))
    expect(session.runtime.tasks.tasks.get('t-x')?.isBackgrounded).toBeUndefined()
  })

  it('ignores non-system frames, non-task subtypes, and frames without a task_id', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, { type: 'assistant' } as unknown as SDKMessage)
    applyTaskEvent(session, sysFrame('init'))
    applyTaskEvent(session, sysFrame('task_started', { task_id: '' }))
    applyTaskEvent(session, sysFrame('task_progress', { task_id: 42 }))
    expect(session.runtime.tasks.tasks.size).toBe(0)
  })

  it('upserts a stub when task_updated arrives before task_started (frame loss)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_updated', {
      task_id: 't1',
      tool_use_id: 'tu9',
      patch: {
        status: 'completed',
        description: 'late description',
        is_backgrounded: true,
        end_time: 123,
      },
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      taskId: 't1',
      toolUseId: 'tu9',
      description: 'late description',
      status: 'completed',
      isBackgrounded: true,
      endedAt: 123,
    })
  })

  it('upserts a stub when task_progress arrives first, carrying last_tool_name', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_progress', {
      task_id: 't1',
      tool_use_id: 'tu1',
      description: 'd',
      subagent_type: 'Explore',
      last_tool_name: 'Read',
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      taskId: 't1',
      toolUseId: 'tu1',
      description: 'd',
      subagentType: 'Explore',
      lastToolName: 'Read',
      status: 'running',
    })
  })

  it('task_updated merges the patch over an existing record; invalid status keeps the old one', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', description: 'orig' }))
    applyTaskEvent(session, sysFrame('task_updated', {
      task_id: 't1',
      patch: { is_backgrounded: true, status: 'bogus' },
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      description: 'orig', // patch carried no description — preserved
      status: 'running', // invalid patch status ignored
      isBackgrounded: true,
    })
  })

  it('a late task_started preserves state earlier frames established (upsert, not replace)', () => {
    const { session } = makeTaskSession()
    // task_updated + task_progress land FIRST (upsert stubs — frame loss or
    // the watcher-seed path), then a task_started arrives for the same
    // task_id: it must not erase isBackgrounded / lastToolName an earlier
    // frame already established.
    applyTaskEvent(session, sysFrame('task_updated', {
      task_id: 't1',
      patch: { is_backgrounded: true },
    }))
    applyTaskEvent(session, sysFrame('task_progress', {
      task_id: 't1',
      last_tool_name: 'Grep',
    }))
    applyTaskEvent(session, sysFrame('task_started', {
      task_id: 't1',
      description: 'sleep',
      receivedAt: 500,
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      description: 'sleep',
      status: 'running',
      isBackgrounded: true,
      lastToolName: 'Grep',
    })
  })

  it('task_notification settles a terminal status and stamps endedAt from the frame receivedAt', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', receivedAt: 100 }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1',
      status: 'failed',
      summary: 'boom',
      receivedAt: 999,
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      status: 'failed',
      endedAt: 999,
    })
  })

  it('task_notification preserves its inline result', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1', receivedAt: 100 }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1',
      status: 'completed',
      result: 'final output',
      receivedAt: 999,
    }))

    expect(session.runtime.tasks.tasks.get('t1')?.result).toBe('final output')
  })

  it('task_notification with a non-terminal status keeps the record status', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1' }))
    applyTaskEvent(session, sysFrame('task_notification', { task_id: 't1', status: 'running' }))
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('running')
  })

  it('folds the worker_restart reason and resource_links from a notification', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1' }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1',
      status: 'stopped',
      reason: 'worker_restart',
      resource_links: [
        { uri: 'file:///tmp/report.md', name: 'report.md', title: 'Report', mimeType: 'text/markdown' },
        { name: 'missing-uri' },
      ],
    }))
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      status: 'stopped',
      reason: 'worker_restart',
      resourceLinks: [{ uri: 'file:///tmp/report.md', name: 'report.md', title: 'Report', mimeType: 'text/markdown' }],
    })
  })

  it('ignores an unknown reason and malformed resource_links', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1',
      status: 'completed',
      reason: 'something_else',
      resource_links: 'nope',
    }))
    expect(session.runtime.tasks.tasks.get('t1')?.reason).toBeUndefined()
    expect(session.runtime.tasks.tasks.get('t1')?.resourceLinks).toBeUndefined()
  })

  it('pushes a full snapshot to every taskSubscriber on each fold', () => {
    const { session, snapshots } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 't1' }))
    applyTaskEvent(session, sysFrame('task_progress', { task_id: 't1', last_tool_name: 'Read' }))
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0]).toHaveLength(1)
    expect(snapshots[1][0]).toMatchObject({ taskId: 't1', lastToolName: 'Read' })
  })

  it('evicts the oldest terminal records beyond 50; active tasks are never evicted', () => {
    const { session } = makeTaskSession()
    for (let i = 0; i < 52; i++) {
      applyTaskEvent(session, sysFrame('task_started', { task_id: `t${i}` }))
      applyTaskEvent(session, sysFrame('task_updated', { task_id: `t${i}`, patch: { status: 'completed' } }))
    }
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'active-1' }))
    // 52 terminals → capped at 50, oldest evicted; the active record survives.
    expect(session.runtime.tasks.tasks.size).toBe(51)
    expect(session.runtime.tasks.tasks.has('t0')).toBe(false)
    expect(session.runtime.tasks.tasks.has('t1')).toBe(false)
    expect(session.runtime.tasks.tasks.has('t2')).toBe(true)
    expect(session.runtime.tasks.tasks.has('t51')).toBe(true)
    expect(session.runtime.tasks.tasks.has('active-1')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// applyTaskNotificationInjection — fold a harness `<task-notification>`
// user-role XML injection into `session.runtime.tasks.tasks` (the task map's XML path;
// applyTaskEvent only handles the system-frame shape).
// ---------------------------------------------------------------------------

describe('applyTaskNotificationInjection', () => {
  const xml = (inner: string) =>
    ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'text', text: inner }] } }) as unknown as SDKMessage

  it('folds a full injection into session.runtime.tasks.tasks with its result body', () => {
    const { session } = makeTaskSession()
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>t1</task-id><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><summary>did a thing</summary><result>THE-OUTPUT</result></task-notification>'))
    const rec = session.runtime.tasks.tasks.get('t1')!
    expect(rec.toolUseId).toBe('tu1')
    expect(rec.status).toBe('completed')
    expect(rec.result).toBe('THE-OUTPUT')
  })

  it('seeds the description from the injection summary when no task_started arrived', () => {
    const { session } = makeTaskSession()
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>t1</task-id><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><summary>Background command "x" completed</summary>' +
      '<result>R</result></task-notification>'))
    const rec = session.runtime.tasks.tasks.get('t1')!
    expect(rec.description).toBe('Background command "x" completed')
  })

  it('keeps the restart-notice marker the host already wrote', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 't1', tool_use_id: 'tu1', status: 'completed', result: 'R', is_backgrounded: true,
    }))
    session.runtime.tasks.tasks.set('t1', { ...session.runtime.tasks.tasks.get('t1')!, deliveredToModel: false, restartNoticedAt: 11 })
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>t1</task-id><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><result>R</result></task-notification>'))
    expect(session.runtime.tasks.tasks.get('t1')!.restartNoticedAt).toBe(11)
    expect(session.runtime.tasks.tasks.get('t1')!.deliveredToModel).toBe(true)
  })

  it('keys the record by tool-use-id when task-id is absent', () => {
    const { session } = makeTaskSession()
    applyTaskNotificationInjection(session, xml(
      '<task-notification><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><result>R</result></task-notification>'))
    expect(session.runtime.tasks.tasks.get('tu1')).toBeTruthy()
    expect(session.runtime.tasks.tasks.get('tu1')!.toolUseId).toBe('tu1')
  })

  it('does NOT create a second record when task_started already keyed by task_id (Review Focus #1)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, {
      type: 'system', subtype: 'task_started', task_id: 'abc123',
      tool_use_id: 'tu1', description: 'bg cmd', task_type: 'local_bash',
    } as unknown as SDKMessage)
    // Injection carries NO <task-id> — its own key would be 'tu1'.
    applyTaskNotificationInjection(session, xml(
      '<task-notification><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><result>R</result></task-notification>'))
    expect(session.runtime.tasks.tasks.size).toBe(1)          // one task, one row
    expect(session.runtime.tasks.tasks.get('abc123')).toBeTruthy()  // still under the task_id key
    expect(session.runtime.tasks.tasks.get('abc123')!.status).toBe('completed')
    expect(session.runtime.tasks.tasks.get('abc123')!.result).toBe('R')
    expect(session.runtime.tasks.tasks.get('tu1')).toBeUndefined()
  })

  it('normalises a missing status to failed and keeps the record terminal', () => {
    const { session } = makeTaskSession()
    applyTaskNotificationInjection(session, xml(
      '<task-notification><tool-use-id>tu1</tool-use-id><result>R</result></task-notification>'))
    expect(session.runtime.tasks.tasks.get('tu1')!.status).toBe('failed')
  })

  it('upserts an existing record rather than clobbering its metadata', () => {
    const { session, snapshots } = makeTaskSession()
    applyTaskEvent(session, {
      type: 'system', subtype: 'task_started', task_id: 't1',
      tool_use_id: 'tu1', description: 'launch desc', task_type: 'local_bash',
    } as unknown as SDKMessage)
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>t1</task-id><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><result>R</result></task-notification>'))
    const rec = session.runtime.tasks.tasks.get('t1')!
    expect(rec.description).toBe('launch desc')
    expect(rec.taskType).toBe('shell')
    expect(rec.result).toBe('R')
    expect(rec.status).toBe('completed')
    expect(snapshots.at(-1)).toBeTruthy()
  })

  it('upsert preserves workflowName and reason set by earlier system frames', () => {
    const { session } = makeTaskSession()
    // task_started registers the workflow's name; a later task_notification
    // carries the stop reason — both pre-date the XML completion.
    applyTaskEvent(session, {
      type: 'system', subtype: 'task_started', task_id: 't1',
      tool_use_id: 'tu1', task_type: 'local_workflow', workflow_name: 'wf-x',
    } as unknown as SDKMessage)
    applyTaskEvent(session, {
      type: 'system', subtype: 'task_notification', task_id: 't1',
      tool_use_id: 'tu1', status: 'stopped', reason: 'worker_restart',
    } as unknown as SDKMessage)
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>t1</task-id><tool-use-id>tu1</tool-use-id>' +
      '<status>completed</status><result>R</result></task-notification>'))
    const rec = session.runtime.tasks.tasks.get('t1')!
    expect(rec.result).toBe('R')
    expect(rec.status).toBe('completed')
    // Upsert, not replace: the system frames' metadata survives the fold.
    expect(rec.workflowName).toBe('wf-x')
    expect(rec.reason).toBe('worker_restart')
  })

  it('ignores a non-notification frame', () => {
    const { session } = makeTaskSession()
    applyTaskNotificationInjection(session, xml('plain text'))
    expect(session.runtime.tasks.tasks.size).toBe(0)
  })

  // Unroutable completions: a background agent that stops again (e.g. after a
  // SendMessage resume) notifies with only <task-id> — no fresh launch
  // tool_use to key on. Conservative contract: merge into an EXISTING record
  // keyed by that task-id; never create one.
  it('folds a result-bearing no-tool-use-id completion into the existing task-id record', () => {
    const { session, snapshots } = makeTaskSession()
    applyTaskEvent(session, {
      type: 'system', subtype: 'task_started', task_id: 'a1',
      tool_use_id: 'tu1', description: 'bg agent', task_type: 'local_bash',
    } as unknown as SDKMessage)
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>completed</status>' +
      '<summary>Agent "x" finished</summary><result>THE-REPORT</result></task-notification>'))
    expect(session.runtime.tasks.tasks.size).toBe(1)
    const rec = session.runtime.tasks.tasks.get('a1')!
    expect(rec.status).toBe('completed')
    expect(rec.result).toBe('THE-REPORT')
    // Upsert, not replace: the launch metadata survives the fold.
    expect(rec.toolUseId).toBe('tu1')
    expect(rec.description).toBe('bg agent')
    expect(rec.taskType).toBe('shell')
    expect(rec.endedAt).toBeTypeOf('number')
    expect(snapshots.at(-1)).toBeTruthy()
  })

  it('creates a terminal record keyed by task-id when none exists', () => {
    const { session, snapshots } = makeTaskSession()
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>completed</status>' +
      '<summary>Agent "x" finished</summary><result>THE-REPORT</result></task-notification>'))
    expect(session.runtime.tasks.tasks.size).toBe(1)
    const rec = session.runtime.tasks.tasks.get('a1')!
    expect(rec.taskId).toBe('a1')
    expect(rec.status).toBe('completed')
    expect(rec.result).toBe('THE-REPORT')
    expect(rec.description).toBe('Agent "x" finished')
    expect(rec.taskType).toBe('subagent')
    expect(rec.isBackgrounded).toBe(true)
    // No launch tool_use exists for a re-notification — the record keys the
    // disk transcript by taskId (agentId), not by toolUseId.
    expect(rec.toolUseId).toBeUndefined()
    expect(rec.endedAt).toBeTypeOf('number')
    expect(snapshots.at(-1)).toBeTruthy()
  })

  it('leaves description empty for a created record with no summary', () => {
    const { session } = makeTaskSession()
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>completed</status>' +
      '<result>R</result></task-notification>'))
    expect(session.runtime.tasks.tasks.get('a1')!.description).toBe('')
  })

  it('leaves an existing record untouched for a monitor event-only notification', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'm1', tool_use_id: 'tu1', task_type: 'local_bash' }))
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>m1</task-id><summary>Monitor event: "build"</summary>' +
      '<event>exe produced</event></task-notification>'))
    const rec = session.runtime.tasks.tasks.get('m1')!
    expect(rec.status).toBe('running')
    expect(rec.result).toBeUndefined()
  })

  it('leaves an existing record untouched for a status-only recovery notice', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_bash' }))
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>stopped</status>' +
      '<summary>Background agent "x" didn\'t finish before the previous session ended</summary>' +
      '</task-notification>'))
    const rec = session.runtime.tasks.tasks.get('a1')!
    expect(rec.status).toBe('running')
    expect(rec.result).toBeUndefined()
  })

  it('lets a later no-tool-use-id completion overwrite the result (resume re-notification)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_bash' }))
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>completed</status><result>FIRST</result></task-notification>'))
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>completed</status><result>SECOND</result></task-notification>'))
    expect(session.runtime.tasks.tasks.get('a1')!.result).toBe('SECOND')
  })

  it('does not fold a whitespace-only result body', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'a1', tool_use_id: 'tu1', task_type: 'local_bash' }))
    applyTaskNotificationInjection(session, xml(
      '<task-notification><task-id>a1</task-id><status>completed</status>' +
      '<result>\n  </result></task-notification>'))
    expect(session.runtime.tasks.tasks.get('a1')!.result).toBeUndefined()
  })

  // Pump-level: the live loop must REACH the unroutable fold. The call site
  // once gated the call behind parseTaskNotificationInjection (non-null only
  // with a <tool-use-id>), which made the fold dead code while every direct
  // unit test stayed green.
  it('pump folds a no-tool-use-id completion into an existing record and persists the sidecar', async () => {
    const notif = userMsg(
      '<task-notification><task-id>a1</task-id><status>completed</status>' +
      '<summary>Agent "x" finished</summary><result>REPORT</result></task-notification>')
    const { session, taskSnapshots } = makePumpSession([notif])
    session.runtime.tasks.tasks.set('a1', { taskId: 'a1', toolUseId: 'tu1', description: 'bg agent', status: 'running', updatedAt: 0 })
    const recordTasksSnapshot = vi.fn()
    await pump(session, makePumpDeps({ recordTasksSnapshot }))
    expect(session.runtime.tasks.tasks.get('a1')!.result).toBe('REPORT')
    expect(session.runtime.tasks.tasks.get('a1')!.status).toBe('completed')
    expect(recordTasksSnapshot).toHaveBeenCalledWith('s-pump')
    expect(taskSnapshots.length).toBeGreaterThan(0)
  })

  it('pump leaves the sidecar untouched for a monitor event-only notification', async () => {
    const notif = userMsg(
      '<task-notification><task-id>m1</task-id><summary>Monitor event: "build"</summary>' +
      '<event>exe produced</event></task-notification>')
    const { session } = makePumpSession([notif])
    // Terminal seed so the pump's process-exit settle (which stops running
    // records and persists) stays out of the way — this pins the
    // notification's OWN effect: no fold, no sidecar write.
    session.runtime.tasks.tasks.set('m1', { taskId: 'm1', description: 'watch', status: 'completed', updatedAt: 0 })
    const recordTasksSnapshot = vi.fn()
    await pump(session, makePumpDeps({ recordTasksSnapshot }))
    expect(session.runtime.tasks.tasks.get('m1')!.result).toBeUndefined()
    expect(recordTasksSnapshot).not.toHaveBeenCalled()
  })

  it('pump creates a record for a no-tool-use-id completion when none exists and persists the sidecar', async () => {
    // The late re-notification case: the original record was evicted by the
    // terminal cap (or never seeded). The fold backfills a record so the
    // report has a home and the transcript row can hide.
    const notif = userMsg(
      '<task-notification><task-id>a1</task-id><status>completed</status>' +
      '<summary>Agent "x" finished</summary><result>REPORT</result></task-notification>')
    const { session } = makePumpSession([notif])
    const recordTasksSnapshot = vi.fn()
    await pump(session, makePumpDeps({ recordTasksSnapshot }))
    expect(session.runtime.tasks.tasks.get('a1')!.result).toBe('REPORT')
    expect(session.runtime.tasks.tasks.get('a1')!.taskType).toBe('subagent')
    expect(recordTasksSnapshot).toHaveBeenCalledWith('s-pump')
  })

  it('pump creates nothing for a monitor event with no record', async () => {
    const notif = userMsg(
      '<task-notification><task-id>m1</task-id><event>exe produced</event></task-notification>')
    const { session } = makePumpSession([notif])
    const recordTasksSnapshot = vi.fn()
    await pump(session, makePumpDeps({ recordTasksSnapshot }))
    expect(session.runtime.tasks.tasks.size).toBe(0)
    expect(recordTasksSnapshot).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// applyBackgroundTasksChanged — REPLACE-semantics live-set snapshot.
// ---------------------------------------------------------------------------

describe('applyBackgroundTasksChanged', () => {
  it('seeds run_id (SDK 0.3.295) on new records and back-fills only when the record lacks one', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'a0', description: 'seeded', run_id: 'run-b' }))
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [
        { task_id: 'a0', description: 'seeded', run_id: 'run-b' },
        { task_id: 'a1', description: 'fresh', run_id: 'run-z' },
      ],
    }))

    // Forward-only: the record's known run is never overwritten; the fresh
    // seed takes the entry's run.
    expect(session.runtime.tasks.tasks.get('a0')?.runId).toBe('run-b')
    expect(session.runtime.tasks.tasks.get('a1')?.runId).toBe('run-z')
  })

  it('advances runId to a LATER snapshot run (reconnect reconciliation for a missed new-run start)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'a0', description: 'v1', run_id: 'run-b' }))
    applyTaskEvent(session, sysFrame('task_notification', {
      task_id: 'a0', status: 'completed', result: 'old run output', run_id: 'run-b',
    }))

    // The task resumes as run-c while disconnected: run-c's task_started is
    // lost, so the background_tasks_changed snapshot is the only signal.
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [{ task_id: 'a0', description: 'v1', run_id: 'run-c' }],
    }))
    expect(session.runtime.tasks.tasks.get('a0')?.runId).toBe('run-c')
    expect(session.runtime.tasks.tasks.get('a0')?.result).toBeUndefined()

    // Now a late frame from the dead run-b must trip the stale guard —
    // without the runId advance above, it would pass by equality.
    applyTaskEvent(session, sysFrame('task_updated', { task_id: 'a0', patch: { status: 'running' }, run_id: 'run-b' }))
    expect(session.runtime.tasks.tasks.get('a0')?.status).toBe('completed')
  })

  it('skips a snapshot entry naming a run older than the record (stale-run guard)', () => {
    const { session } = makeTaskSession()
    applyTaskEvent(session, sysFrame('task_started', { task_id: 'a0', description: 'seeded', run_id: 'run-b' }))

    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [{ task_id: 'a0', description: 'stale run', run_id: 'run-a' }],
    }))

    // The snapshot push itself is unconditional (pre-existing behavior) —
    // the guard must keep the RECORD untouched: no back-fill from the
    // superseded run.
    expect(session.runtime.tasks.tasks.get('a0')?.description).toBe('seeded')
    expect(session.runtime.tasks.tasks.get('a0')?.runId).toBe('run-b')
  })

  it('seeds missing records as running + backgrounded and pushes a snapshot', () => {
    const { session, snapshots } = makeTaskSession()
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [
        { task_id: 'a1', task_type: 'subagent', description: 'research', ambient: false },
        { task_id: 'a2', task_type: 'shell', description: 'build', ambient: true },
      ],
    }))
    expect(session.runtime.tasks.tasks.get('a1')).toMatchObject({
      taskId: 'a1', taskType: 'subagent', description: 'research',
      status: 'running', isBackgrounded: true, ambient: false,
    })
    expect(session.runtime.tasks.tasks.get('a2')?.ambient).toBe(true)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toHaveLength(2)
  })

  it('never demotes or deletes existing records (forward-only reconcile)', () => {
    const { session } = makeTaskSession()
    // A completed foreground task and a running background task both predate the snapshot.
    session.runtime.tasks.tasks.set('done-1', { taskId: 'done-1', description: 'done', status: 'completed', updatedAt: 1 })
    session.runtime.tasks.tasks.set('bg-1', {
      taskId: 'bg-1', description: 'keep', status: 'running', isBackgrounded: true,
      lastToolName: 'Bash', updatedAt: 1,
    })
    // Snapshot lists only bg-1 (still live) and a NEW bg-2.
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [
        { task_id: 'bg-1', task_type: 'shell', description: 'keep' },
        { task_id: 'bg-2', task_type: 'subagent', description: 'new' },
      ],
    }))
    // done-1 absent from the live set is NOT deleted.
    expect(session.runtime.tasks.tasks.get('done-1')?.status).toBe('completed')
    // bg-1 keeps its lastToolName + status; description already present is untouched.
    expect(session.runtime.tasks.tasks.get('bg-1')).toMatchObject({ status: 'running', lastToolName: 'Bash', description: 'keep' })
    // bg-2 is seeded running.
    expect(session.runtime.tasks.tasks.get('bg-2')).toMatchObject({ taskId: 'bg-2', status: 'running', isBackgrounded: true })
  })

  it('back-fills only missing fields on an existing record', () => {
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('x', { taskId: 'x', description: '', status: 'running', updatedAt: 1 })
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [{ task_id: 'x', task_type: 'shell', description: 'late desc' }],
    }))
    expect(session.runtime.tasks.tasks.get('x')).toMatchObject({ description: 'late desc', taskType: 'shell', status: 'running' })
  })

  it('normalizes task_type on both the seed and the back-fill path', () => {
    // The level frame uses the same local_* vocabulary as the edge frames
    // (probe-verified), so both writers here must fold it too — otherwise a
    // record's icon depends on which frame created it.
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('has-none', { taskId: 'has-none', description: 'x', status: 'running', updatedAt: 1 })
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [
        { task_id: 'seeded', task_type: 'local_bash', description: 'sleep 40' },
        { task_id: 'has-none', task_type: 'local_agent', description: 'x' },
      ],
    }))
    expect(session.runtime.tasks.tasks.get('seeded')?.taskType).toBe('shell')
    expect(session.runtime.tasks.tasks.get('has-none')?.taskType).toBe('subagent')
  })

  it('seeds and back-fills subagent_type from the snapshot entries (SDK 0.3.293), never overwriting', () => {
    const { session } = makeTaskSession()
    // A record created by the task_started edge stream already knows its type.
    session.runtime.tasks.tasks.set('has-type', { taskId: 'has-type', description: 'x', status: 'running', subagentType: 'Plan', updatedAt: 1 })
    session.runtime.tasks.tasks.set('no-type', { taskId: 'no-type', description: 'y', status: 'running', updatedAt: 1 })
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [
        { task_id: 'seeded', task_type: 'subagent', subagent_type: 'Explore', description: 'research' },
        { task_id: 'has-type', task_type: 'subagent', subagent_type: 'general-purpose' },
        { task_id: 'no-type', task_type: 'subagent', subagent_type: 'Explore' },
        { task_id: 'bare', task_type: 'shell', description: 'build' },
      ],
    }))
    // Seed path adopts subagent_type.
    expect(session.runtime.tasks.tasks.get('seeded')?.subagentType).toBe('Explore')
    // Back-fill adopts it only when the record lacked one (forward-only).
    expect(session.runtime.tasks.tasks.get('no-type')?.subagentType).toBe('Explore')
    expect(session.runtime.tasks.tasks.get('has-type')?.subagentType).toBe('Plan')
    // Entries without subagent_type leave the field untouched.
    expect(session.runtime.tasks.tasks.get('bare')?.subagentType).toBeUndefined()
  })

  it("rejects 'main-session' and empty-string subagent_type values", () => {
    // sdk.d.ts (0.3.293): subagent_type is the agent type for local_agent
    // tasks, but 'main-session' for a backgrounded MAIN session — adopting
    // that value would surface it as an agent type (TasksPanel's row label
    // prefers subagentType over taskType). An empty string must stay
    // undefined so the UI's ?? fallback chain survives.
    const { session } = makeTaskSession()
    applyBackgroundTasksChanged(session, sysFrame('background_tasks_changed', {
      tasks: [
        { task_id: 'main', task_type: 'local_bash', subagent_type: 'main-session', description: 'watcher' },
        { task_id: 'empty', task_type: 'local_agent', subagent_type: '' },
      ],
    }))
    expect(session.runtime.tasks.tasks.get('main')?.subagentType).toBeUndefined()
    expect(session.runtime.tasks.tasks.get('empty')?.subagentType).toBeUndefined()
  })

  it('ignores non-system frames, other subtypes, and malformed tasks arrays', () => {
    const { session } = makeTaskSession()
    applyBackgroundTasksChanged(session, { type: 'assistant' } as unknown as SDKMessage)
    applyBackgroundTasksChanged(session, sysFrame('task_started', { task_id: 't1' }))
    applyBackgroundTasksChanged(session, { type: 'system', subtype: 'background_tasks_changed', tasks: 'nope' } as unknown as SDKMessage)
    applyBackgroundTasksChanged(session, { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: '' }] } as unknown as SDKMessage)
    expect(session.runtime.tasks.tasks.size).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// reconcileTasksFromStopHook
//
// The Stop hook's `background_tasks` is the only LEVEL signal carrying
// per-task status, so it is the one place a record stranded by a lost
// task_notification can be settled. The sweep is deliberately narrow —
// ambient / paused records and already-settled records are off limits.
// ---------------------------------------------------------------------------

describe('reconcileTasksFromStopHook', () => {
  const rec = (over: Partial<TaskRecordUi> & { taskId: string }): TaskRecordUi => ({
    description: 'work', status: 'running', updatedAt: 1, ...over,
  })

  it('settles a stranded record as stopped when the CLI reports nothing in flight', () => {
    const { session, snapshots } = makeTaskSession()
    session.runtime.tasks.tasks.set('t1', rec({ taskId: 't1', lastToolName: 'Bash' }))
    expect(reconcileTasksFromStopHook(session, [])).toBe(true)
    const after = session.runtime.tasks.tasks.get('t1')!
    // stopped, not completed: it left the in-flight set, which is not proof
    // that it succeeded.
    expect(after.status).toBe('stopped')
    expect(after.endedAt).toBeGreaterThan(0)
    expect(after.lastToolName).toBeUndefined()
    expect(snapshots).toHaveLength(1)
  })

  it('keeps records the CLI still lists, and adopts their reported status', () => {
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('live', rec({ taskId: 'live', status: 'pending' }))
    session.runtime.tasks.tasks.set('gone', rec({ taskId: 'gone' }))
    reconcileTasksFromStopHook(session, [{ id: 'live', status: 'running' }])
    expect(session.runtime.tasks.tasks.get('live')?.status).toBe('running')
    expect(session.runtime.tasks.tasks.get('gone')?.status).toBe('stopped')
  })

  it('never sweeps ambient / skipTranscript records', () => {
    // Their in-flight membership in this list is not something the SDK
    // guarantees, so absence must not kill a live watcher row.
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('amb', rec({ taskId: 'amb', ambient: true }))
    session.runtime.tasks.tasks.set('skip', rec({ taskId: 'skip', skipTranscript: true }))
    expect(reconcileTasksFromStopHook(session, [])).toBe(false)
    expect(session.runtime.tasks.tasks.get('amb')?.status).toBe('running')
    expect(session.runtime.tasks.tasks.get('skip')?.status).toBe('running')
  })

  it('never sweeps a paused record', () => {
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('p', rec({ taskId: 'p', status: 'paused' }))
    expect(reconcileTasksFromStopHook(session, [])).toBe(false)
    expect(session.runtime.tasks.tasks.get('p')?.status).toBe('paused')
  })

  it('never resurrects an already-settled record the CLI still lists', () => {
    // The edge that settled it carried real completion data; this level
    // snapshot carries none, so the settled record wins.
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('d', rec({ taskId: 'd', status: 'completed', endedAt: 500 }))
    expect(reconcileTasksFromStopHook(session, [{ id: 'd', status: 'running' }])).toBe(false)
    expect(session.runtime.tasks.tasks.get('d')).toMatchObject({ status: 'completed', endedAt: 500 })
  })

  it('bails on a non-empty list whose ids match nothing (id-space guard)', () => {
    // Acting on an unrecognisable id space would sweep every live row.
    const { session, snapshots } = makeTaskSession()
    session.runtime.tasks.tasks.set('t1', rec({ taskId: 't1' }))
    expect(reconcileTasksFromStopHook(session, [{ id: 'agent_abc', status: 'running' }])).toBe(false)
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('running')
    expect(snapshots).toHaveLength(0)
  })

  it('is a no-op (no snapshot) when nothing needs changing', () => {
    const { session, snapshots } = makeTaskSession()
    session.runtime.tasks.tasks.set('live', rec({ taskId: 'live' }))
    expect(reconcileTasksFromStopHook(session, [{ id: 'live', status: 'running' }])).toBe(false)
    expect(snapshots).toHaveLength(0)
  })

  it('ignores a garbage status and malformed entries', () => {
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('live', rec({ taskId: 'live', status: 'pending' }))
    reconcileTasksFromStopHook(session, [
      { id: 'live', status: 'not-a-status' },
      { id: '' },
    ] as unknown as Array<{ id: string; status?: string }>)
    expect(session.runtime.tasks.tasks.get('live')?.status).toBe('pending')
  })

  it('does not adopt a terminal status from the in-flight list', () => {
    // A listed task is by definition still in flight; a terminal status there
    // is self-contradictory, so it must not settle the record without the
    // completion data a real notification carries.
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('live', rec({ taskId: 'live' }))
    reconcileTasksFromStopHook(session, [{ id: 'live', status: 'completed' }])
    expect(session.runtime.tasks.tasks.get('live')?.status).toBe('running')
  })
})

// ---------------------------------------------------------------------------
// settleTasksOnProcessExit
//
// The counterpart for a CLI that is GONE: unlike the stop-hook sweep above it
// takes no list and honours no exemptions, because once the process has exited
// there is no in-flight set to be absent from and nothing left that could
// resume. Every non-terminal record is orphaned and must be settled, or it
// spins in the TasksPanel for the rest of the session's life.
// ---------------------------------------------------------------------------

describe('settleTasksOnProcessExit', () => {
  const rec = (over: Partial<TaskRecordUi> & { taskId: string }): TaskRecordUi => ({
    description: 'work', status: 'running', updatedAt: 1, ...over,
  })

  it('settles EVERY non-terminal record, including the ones the sweep exempts', () => {
    const { session, snapshots } = makeTaskSession()
    session.runtime.tasks.tasks.set('plain', rec({ taskId: 'plain', lastToolName: 'Bash' }))
    session.runtime.tasks.tasks.set('amb', rec({ taskId: 'amb', ambient: true }))
    session.runtime.tasks.tasks.set('skip', rec({ taskId: 'skip', skipTranscript: true }))
    session.runtime.tasks.tasks.set('paused', rec({ taskId: 'paused', status: 'paused' }))
    expect(settleTasksOnProcessExit(session)).toBe(true)
    for (const id of ['plain', 'amb', 'skip', 'paused']) {
      const after = session.runtime.tasks.tasks.get(id)!
      expect(after.status).toBe('stopped')
      expect(after.endedAt).toBeGreaterThan(0)
    }
    // The stale progress affordance is dropped, as in the sweep.
    expect(session.runtime.tasks.tasks.get('plain')!.lastToolName).toBeUndefined()
    expect(snapshots).toHaveLength(1)
  })

  it('leaves terminal records alone', () => {
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('done', rec({ taskId: 'done', status: 'completed', endedAt: 500 }))
    session.runtime.tasks.tasks.set('failed', rec({ taskId: 'failed', status: 'failed' }))
    expect(settleTasksOnProcessExit(session)).toBe(false)
    expect(session.runtime.tasks.tasks.get('done')).toMatchObject({ status: 'completed', endedAt: 500 })
    expect(session.runtime.tasks.tasks.get('failed')?.status).toBe('failed')
  })

  it('keeps an already-recorded endedAt rather than overwriting it', () => {
    const { session } = makeTaskSession()
    session.runtime.tasks.tasks.set('t', rec({ taskId: 't', status: 'paused', endedAt: 42 }))
    expect(settleTasksOnProcessExit(session)).toBe(true)
    expect(session.runtime.tasks.tasks.get('t')?.endedAt).toBe(42)
  })

  it('is a no-op (no snapshot) when there is nothing to settle', () => {
    const { session, snapshots } = makeTaskSession()
    expect(settleTasksOnProcessExit(session)).toBe(false)
    expect(snapshots).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// pump: task lifecycle frames
//
// task_started / task_updated / task_progress are EPHEMERAL — they fold into
// session.runtime.tasks.tasks and ride the dedicated `tasks` snapshot channel, but must
// NEVER enter the history ring or the message broadcast (ring slots are for
// durable transcript content; task_progress fires ~every 30s per subagent).
// task_notification folds the SAME task state but keeps flowing through the
// ring + broadcast path (the client reducer's async-subagent completion
// branch matches on it) and notifies the manager so the subagent watcher
// can be cancelled (real frame beats the synthesized backstop).
// ---------------------------------------------------------------------------

function makePumpSession(msgs: SDKMessage[]): {
  session: Session
  broadcasts: SDKMessage[]
  pluginBroadcasts: SDKMessage[]
  taskSnapshots: TaskRecordUi[][]
} {
  let i = 0
  const messages = {
    [Symbol.asyncIterator]() {
      return {
        next: () => Promise.resolve(
          i < msgs.length
            ? { value: msgs[i++], done: false as const }
            : { value: undefined, done: true as const },
        ),
      }
    },
  }
  const broadcasts: SDKMessage[] = []
  const pluginBroadcasts: SDKMessage[] = []
  const taskSnapshots: TaskRecordUi[][] = []
  const runtime = makeSessionRuntime()
  runtime.channels.subscribers = new Map([['c1', { push: (m: SDKMessage) => broadcasts.push(m) }]]) as unknown as Session['runtime']['channels']['subscribers']
  runtime.channels.pluginSubscribers = new Map([['p1', { push: (m: SDKMessage) => pluginBroadcasts.push(m) }]]) as unknown as Session['runtime']['channels']['pluginSubscribers']
  runtime.channels.taskSubscribers = new Set([{ push: (t: TaskRecordUi[]) => taskSnapshots.push(t) }]) as unknown as Session['runtime']['channels']['taskSubscribers']
  runtime.compaction.autoCompacting = false
  runtime.turn.clearing = false
  const session = {
    meta: {
      id: 's-pump',
      provider: 'test',
      createdAt: 0,
      lastActivityAt: 0,
      messageCount: 0,
      terminated: false,
      terminatedReason: undefined,
      error: undefined,
      lastTurnAt: undefined,
    },
    // The claude provider's handle exposes getContextUsage — the reconcile
    // fire gate checks for it (a provider WITHOUT it falls back to the
    // unverifiable derivation instead of freezing the bar). Tests that need
    // the no-probe provider delete it.
    runtime,
    services: {
      handle: { messages, abortSignal: new AbortController().signal, queueDepth: 0, getContextUsage: vi.fn(async () => ({})) },
    },
  } as unknown as Session
  return { session, broadcasts, pluginBroadcasts, taskSnapshots }
}

function makePumpDeps(overrides: Partial<PumpDeps> = {}): PumpDeps {
  return {
    historyCap: 100,
    subagentHistoryCap: 100,
    pendingPermissionCount: () => 0,
    persist: () => {},
    // The lifecycle decision lives in the manager (handlePumpExit); pump-level
    // tests get a no-op hand-off unless a case overrides it.
    onPumpExit: async () => {},
    broadcastCommandsChanged: () => {},
    ...overrides,
  }
}

describe('liteContextUsageFromFacts', () => {
  it('builds a snapshot from the adapter context facts (same percentage math as the derivation)', () => {
    const usage = liteContextUsageFromFacts({ totalTokens: 50000, maxTokens: 1000000, model: 'm' })
    expect(usage).toMatchObject({ totalTokens: 50000, maxTokens: 1000000, percentage: 5, model: 'm' })
  })
  it('returns null on malformed facts', () => {
    expect(liteContextUsageFromFacts(null)).toBeNull()
    expect(liteContextUsageFromFacts({ totalTokens: 1, maxTokens: 0, model: 'm' })).toBeNull()
    expect(liteContextUsageFromFacts({ totalTokens: -1, maxTokens: 100, model: 'm' })).toBeNull()
    expect(liteContextUsageFromFacts({ totalTokens: NaN, maxTokens: 100, model: 'm' })).toBeNull()
    expect(liteContextUsageFromFacts({ totalTokens: Infinity, maxTokens: 100, model: 'm' })).toBeNull()
    expect(liteContextUsageFromFacts({ maxTokens: 100, model: 'm' })).toBeNull()
    expect(liteContextUsageFromFacts({ totalTokens: 100, model: 'm' })).toBeNull()
    expect(liteContextUsageFromFacts({ totalTokens: 100, maxTokens: 100 })).toBeNull()
    // Over-window total is garbage, same guard as the derivation.
    expect(liteContextUsageFromFacts({ totalTokens: 200, maxTokens: 100, model: 'm' })).toBeNull()
  })
})

describe('pump: context_usage_lite stamp', () => {
  const assistant = {
    type: 'assistant', parent_tool_use_id: null, uuid: 'a1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
  } as unknown as SDKMessage
  const stampOf = (m: SDKMessage) => (m as { context_usage_lite?: { percentage: number; totalTokens: number; maxTokens: number } }).context_usage_lite

  it('stamps the derivation on every publication path (durable ingest, ring, broadcast, sidecar)', async () => {
    const result = makeResult({
      usage: { input_tokens: 1000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 1000, output_tokens: 50 },
      modelUsage: { m: { contextWindow: 200000 } },
    })
    const { session, broadcasts } = makePumpSession([assistant, result])
    const durable: SDKMessage[] = []
    const sidecar: SDKMessage[] = []
    await pump(session, makePumpDeps({
      onDurableMessage: (_s, m) => { durable.push(m); return undefined },
      recordResultFrame: (_id, _r, _a, m) => { sidecar.push(m) },
    }))
    const expected = { percentage: 21, totalTokens: 42000, maxTokens: 200000 }
    expect(stampOf(durable[1]!)).toEqual(expected)
    expect(stampOf(session.runtime.transcript.history.at(-1)!)).toEqual(expected)
    expect(stampOf(broadcasts.find((m) => m.type === 'result')!)).toEqual(expected)
    expect(stampOf(sidecar[0]!)).toEqual(expected)
  })

  it('stamps from adapter facts when the derivation has no input (native result)', async () => {
    const result = makeResult({ usage: { input_tokens: 10, output_tokens: 5 } })
    ;(result as { context_usage_facts?: unknown }).context_usage_facts = { totalTokens: 50000, maxTokens: 1000000, model: 'm' }
    const { session } = makePumpSession([assistant, result])
    await pump(session, makePumpDeps())
    expect(stampOf(session.runtime.transcript.history.at(-1)!)).toEqual({ percentage: 5, totalTokens: 50000, maxTokens: 1000000 })
  })

  it('no stamp on the aggregate wire (derivation null, no facts) — reconcile probe still fires', async () => {
    const result = makeResult({
      usage: { input_tokens: 142000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: [] },
      modelUsage: { m: { contextWindow: 200000 } },
    })
    const { session } = makePumpSession([assistant, result])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))
    expect('context_usage_lite' in (session.runtime.transcript.history.at(-1) as object)).toBe(false)
    expect(reconcileContextUsage).toHaveBeenCalled()
  })

  it('malformed facts never stamp', async () => {
    for (const facts of [
      { totalTokens: 1, maxTokens: 0, model: 'm' },
      { totalTokens: -1, maxTokens: 100, model: 'm' },
      { totalTokens: NaN, maxTokens: 100, model: 'm' },
      { maxTokens: 100, model: 'm' },
    ]) {
      const result = makeResult({ usage: { input_tokens: 10 } })
      ;(result as { context_usage_facts?: unknown }).context_usage_facts = facts
      const { session } = makePumpSession([assistant, result])
      await pump(session, makePumpDeps())
      expect('context_usage_lite' in (session.runtime.transcript.history.at(-1) as object)).toBe(false)
    }
  })

  it('a result with no stamp source passes through ingest unchanged (old sidecar entries)', async () => {
    const result = makeResult({ usage: { input_tokens: 10 } })
    const { session } = makePumpSession([assistant, result])
    const durable: SDKMessage[] = []
    await pump(session, makePumpDeps({ onDurableMessage: (_s, m) => { durable.push(m); return undefined } }))
    expect(durable).toHaveLength(2)
    expect('context_usage_lite' in (durable[1] as object)).toBe(false)
  })

  it('facts-derived stamp does NOT silence the reconcile probe (native bar keeps probe authority)', async () => {
    const result = makeResult({ usage: { input_tokens: 10, output_tokens: 5 } })
    ;(result as { context_usage_facts?: unknown }).context_usage_facts = { totalTokens: 50000, maxTokens: 1000000, model: 'm' }
    const { session } = makePumpSession([assistant, result])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))
    expect(stampOf(session.runtime.transcript.history.at(-1)!)).toMatchObject({ totalTokens: 50000 })
    expect(reconcileContextUsage).toHaveBeenCalled()
  })
})

describe('pump: turn-complete summary', () => {
  it('stores the result text on the session, cleaned for one-line display', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'success', result: '  第一行\n\n第二行  ', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())

    expect(session.runtime.turn.lastTurnSummary).toBe('第一行 第二行')
  })

  it('truncates the summary to the default budget', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'success', result: '字'.repeat(300), uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())

    expect(Array.from(session.runtime.turn.lastTurnSummary!)).toHaveLength(201)
  })

  it('writes the summary BEFORE persist so the session-update carries it', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'success', result: '本轮回复', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const seen: Array<string | undefined> = []
    await pump(session, makePumpDeps({ persist: (s) => { seen.push(s.runtime.turn.lastTurnSummary) } }))

    // The result path's persist carries the summary (the pump-exit persist
    // lives in the manager now, and this fixture's onPumpExit is a no-op).
    expect(seen[0]).toBe('本轮回复')
  })

  it('clears a previous summary when the next result has no text', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], uuid: 'r2' } as unknown as SDKMessage,
    ])
    session.runtime.turn.lastTurnSummary = '上一轮的回复'
    await pump(session, makePumpDeps())

    expect(session.runtime.turn.lastTurnSummary).toBeUndefined()
  })

  it('clears a previous summary when a CLI-driven turn starts', async () => {
    const { session } = makePumpSession([
      {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'a1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      } as unknown as SDKMessage,
    ])
    session.runtime.turn.lastTurnSummary = '上一轮的回复'
    await pump(session, makePumpDeps())

    // stampUnaccountedTurn is the only turn-start signal for a turn the CLI
    // started itself (e.g. a task-notification injection); leaving the slot
    // set would let it ride this turn's completion toast.
    expect(session.runtime.turn.lastTurnSummary).toBeUndefined()
  })
})

describe('pump: compacting state tracking', () => {
  it('sets session.compacting on a status frame and broadcasts a session-update', async () => {
    const { session } = makePumpSession([
      sysFrame('status', { status: 'compacting' }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    // Transition in (compacting) + lifecycle clear on result.
    expect(broadcastInfo).toHaveBeenCalledTimes(2)
    expect(broadcastInfo).toHaveBeenCalledWith(session)
    // The result cleared the flag — compaction is a mid-turn phenomenon.
    expect(session.runtime.compaction.compacting).toBeUndefined()
  })

  it('clears compacting when a later status frame reports not-compacting', async () => {
    const { session } = makePumpSession([
      sysFrame('status', { status: 'compacting' }),
      sysFrame('status', { status: null }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    // Two transitions: set (compacting) then clear (null) — the result had
    // nothing left to clear, so no third broadcast.
    expect(broadcastInfo).toHaveBeenCalledTimes(2)
    expect(session.runtime.compaction.compacting).toBe(false)
  })

  it('treats a duplicate compacting frame as a no-op and does not re-broadcast', async () => {
    const { session } = makePumpSession([
      sysFrame('status', { status: 'compacting' }),
      sysFrame('status', { status: 'compacting' }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    // One transition from the set; the duplicate frame is a no-op; the
    // result clears it.
    expect(broadcastInfo).toHaveBeenCalledTimes(2)
    expect(session.runtime.compaction.compacting).toBeUndefined()
  })

  it('leaves compacting untouched when no status frame is seen', async () => {
    const { session } = makePumpSession([
      sysFrame('init'),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(broadcastInfo).not.toHaveBeenCalled()
    expect(session.runtime.compaction.compacting).toBeUndefined()
  })
})

describe('pump: plugin load error tracking (init plugin_errors, SDK 0.3.295)', () => {
  it('stores the latest init frame\'s errors and broadcasts a session-update', async () => {
    const { session } = makePumpSession([
      sysFrame('init', { plugin_errors: [{ plugin: 'a@mp', type: 'path-not-found', message: 'gone' }] }),
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(session.runtime.capabilities.pluginErrors).toEqual([{ plugin: 'a@mp', type: 'path-not-found', message: 'gone' }])
    expect(broadcastInfo).toHaveBeenCalledWith(session)
  })

  it('re-emitting the same list on a later init frame is a no-op (no re-broadcast)', async () => {
    const errs = [{ plugin: 'a@mp', type: 'generic-error', message: 'boom' }]
    const { session } = makePumpSession([
      sysFrame('init', { plugin_errors: errs }),
      sysFrame('init', { plugin_errors: [{ ...errs[0] }] }), // fresh array, same content
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(broadcastInfo).toHaveBeenCalledTimes(1)
    expect(session.runtime.capabilities.pluginErrors).toEqual(errs)
  })

  it('a clean init frame (absent key) clears the list and broadcasts the transition', async () => {
    const { session } = makePumpSession([
      sysFrame('init', { plugin_errors: [{ plugin: 'a@mp', type: 'generic-error', message: 'boom' }] }),
      sysFrame('init'),
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    // Latest-wins: the SDK omits the key on a clean load.
    expect(session.runtime.capabilities.pluginErrors).toEqual([])
    expect(broadcastInfo).toHaveBeenCalledTimes(2)
  })

  it('leaves pluginErrors untouched when no init frame is seen', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    expect(session.runtime.capabilities.pluginErrors).toBeUndefined()
    expect(broadcastInfo).not.toHaveBeenCalled()
  })

  it('a native session\'s pluginErrors are owned by the onPluginErrors callback, not the init fold', async () => {
    const { session } = makePumpSession([sysFrame('init')])
    session.meta.provider = 'native'
    const errs = [{ plugin: 'parity@mp', type: 'mcpb', message: 'MCPB/DXT binary bundles are not supported on the native provider' }]
    session.runtime.capabilities.pluginErrors = errs
    const broadcastInfo = vi.fn()
    await pump(session, makePumpDeps({ broadcastInfo }))

    // The native init frame carries no plugin_errors; folding it would read []
    // and clear the callback's state (every init/respawn). Native's field has a
    // single writer — the discovery-commit callback — so the pump leaves it.
    expect(session.runtime.capabilities.pluginErrors).toEqual(errs)
    expect(broadcastInfo).not.toHaveBeenCalled()
  })
})

describe('pump: session_state_changed', () => {
  it('mirrors state CHANGES to subscribers only; duplicates no-op; never ring/broadcast', async () => {
    const { session, broadcasts } = makePumpSession([
      sysFrame('session_state_changed', { state: 'running' }),
      sysFrame('session_state_changed', { state: 'running' }), // duplicate — no re-broadcast
      sysFrame('session_state_changed', { state: 'idle' }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())

    // Two transitions reached the message channel (running, idle); the
    // duplicate was skipped. The result also broadcast.
    const states = broadcasts
      .filter((m) => (m as { subtype?: string }).subtype === 'session_state_changed')
      .map((m) => (m as { state?: string }).state)
    expect(states).toEqual(['running', 'idle'])
    expect(session.runtime.turn.lastSessionState).toBe('idle')
    // Ephemeral — never entered the durable ring.
    const ringSubtypes = session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)
    expect(ringSubtypes).toEqual(['success'])
  })

  it('early-continues a malformed state frame (never ring) but mirrors nothing', async () => {
    const { session, broadcasts } = makePumpSession([
      sysFrame('session_state_changed', { state: 'bogus' }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())

    expect(broadcasts).toHaveLength(1) // only the result
    expect(session.runtime.turn.lastSessionState).toBeUndefined()
    expect(session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
  })
})

describe('pump: files_persisted probe', () => {
  it('early-continues the frame (never ring/broadcast) without throwing', async () => {
    const { session, broadcasts } = makePumpSession([
      {
        type: 'system',
        subtype: 'files_persisted',
        files: [{ filename: 'out.png', file_id: 'file_1' }],
        failed: [],
        processed_at: '2026-09-03T00:00:00Z',
      } as unknown as SDKMessage,
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())

    // Probe branch is ephemeral — only the result hit the message channel and
    // the durable ring.
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
    expect(session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
  })
})

describe('pump: cold-start timing', () => {
  it('ignores the spawn/restart zero-usage warm-up result when stamping the first turn', async () => {
    const { session } = makePumpSession([
      sysFrame('init'),
      makeResult({
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          iterations: [],
        },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
    ])
    await pump(session, makePumpDeps())
    expect(session.runtime.misc.initAtMs).toBeTypeOf('number')
    // The warm-up placeholder is NOT the user-visible first turn — timing must
    // not fire on it (otherwise "first result" ≈ init time, meaningless).
    expect(session.runtime.misc.firstTurnAtMs).toBeUndefined()
  })

  it('stamps the first turn on a real result (usage > 0)', async () => {
    const { session } = makePumpSession([
      sysFrame('init'),
      makeResult({
        usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000, maxOutputTokens: 32000 } },
      }),
    ])
    await pump(session, makePumpDeps())
    expect(session.runtime.misc.initAtMs).toBeTypeOf('number')
    expect(session.runtime.misc.firstTurnAtMs).toBeTypeOf('number')
  })
})

describe('pump: context-usage seed on init', () => {
  it('fires seedContextUsage exactly once when the first init lands', async () => {
    const { session } = makePumpSession([
      sysFrame('init'),
      sysFrame('init'), // duplicate init (respawn edge) — must not re-fire
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const seedContextUsage = vi.fn()
    await pump(session, makePumpDeps({ seedContextUsage }))

    expect(seedContextUsage).toHaveBeenCalledTimes(1)
    expect(seedContextUsage).toHaveBeenCalledWith(session)
  })

  it('never fires the seed dep when no init frame lands', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const seedContextUsage = vi.fn()
    await pump(session, makePumpDeps({ seedContextUsage }))

    expect(seedContextUsage).not.toHaveBeenCalled()
  })

  it('a throwing seed dep does not break the pump (later frames still process)', async () => {
    const { session, broadcasts } = makePumpSession([
      sysFrame('init'),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const seedContextUsage = vi.fn(() => { throw new Error('seed blew up') })
    await pump(session, makePumpDeps({ seedContextUsage }))

    // The result still reached the message channel; the ring keeps init
    // (by design — fastModeState extraction) and the result.
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
    expect(session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)).toEqual(['init', 'success'])
  })
})

describe('pump: aggregate-wire mid-turn context gate', () => {
  // On the aggregate-reporting wire (e.g. the Mify proxy) the live assistant
  // frame carries the message_start usage — a NON-zero input_tokens with no
  // cache buckets — which under-reports the prompt. Deriving the bar from it
  // mid-turn drags the bar down, then the turn-end reconcile probe corrects it:
  // a per-turn oscillation (live-reproduced: a 142k prompt painted as 57k).
  // The pump latches the wire from the first unverifiable result and lets the
  // probe be the sole authority, so the bar holds its last-good value mid-turn.
  const partialAssistant = {
    type: 'assistant',
    parent_tool_use_id: null,
    uuid: 'a1',
    message: { role: 'assistant', content: [], usage: { input_tokens: 57781, output_tokens: 0 } },
  } as unknown as SDKMessage

  it('latches from the turn result and ignores partial assistant frames after it (live order)', async () => {
    // Live wire order: assistant frames precede their turn's result. The first
    // turn's partial frame still derives (the documented first-turn dip); the
    // result latches the wire and its probe corrects the bar; every LATER
    // partial frame is ignored, so the bar holds steady.
    const { session } = makePumpSession([
      partialAssistant, // turn 1 mid-turn — pre-latch, dips to 57781
      makeResult({
        usage: { input_tokens: 142000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: [] },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
      partialAssistant, // turn 2 mid-turn — post-latch, must be ignored
    ])
    session.runtime.usage.lastContextUsage = {
      totalTokens: 142000, maxTokens: 200000, rawMaxTokens: 200000,
      percentage: 71, model: 'claude-opus-4-7', source: 'probe',
    }
    const seen: number[] = []
    session.runtime.channels.contextUsageSubscribers = new Set([
      { push: (u: LiteContextUsage) => { seen.push(u.totalTokens) } },
    ]) as unknown as Session['runtime']['channels']['contextUsageSubscribers']
    // Stand in for the turn-end reconcile probe: restore the CLI's accounting.
    const reconcileContextUsage = vi.fn((s: Session) => {
      applyContextUsage(s, {
        totalTokens: 142000, maxTokens: 200000, rawMaxTokens: 200000,
        percentage: 71, model: 'claude-opus-4-7', source: 'probe',
      })
    })
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(session.runtime.usage.aggregateUsageWire).toBe(true)
    expect(reconcileContextUsage).toHaveBeenCalled()
    // The dip happened exactly once (turn 1), was corrected, and the post-latch
    // turn-2 frame did NOT drag the bar down again.
    expect(seen).toEqual([57781, 142000])
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(142000)
    expect(session.runtime.usage.lastContextUsage!.source).toBe('probe')
  })

  it('still derives mid-turn from assistant frames on a normal (derivable) wire', async () => {
    const { session } = makePumpSession([
      // No `iterations` field → the top-level usage IS the one call's prompt;
      // the result derives normally and the wire is NOT flagged aggregate.
      makeResult({
        usage: { input_tokens: 6, cache_read_input_tokens: 140000, cache_creation_input_tokens: 1000 },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
      {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'a2',
        message: {
          role: 'assistant', content: [],
          usage: { input_tokens: 6, cache_read_input_tokens: 142000, cache_creation_input_tokens: 500, output_tokens: 100 },
        },
      } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())

    expect(session.runtime.usage.aggregateUsageWire).toBeFalsy()
    // The mid-turn refresh this helper exists for still works on normal wires.
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(142506)
    expect(session.runtime.usage.lastContextUsage!.source).toBe('assistant')
  })

  it('does not latch the wire when the handle cannot probe (fallback stays live)', async () => {
    const { session } = makePumpSession([
      makeResult({
        usage: { input_tokens: 50000, iterations: [] },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
      {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'a3',
        message: { role: 'assistant', content: [], usage: { input_tokens: 60000 } },
      } as unknown as SDKMessage,
    ])
    // A provider without getContextUsage can never be probed — the unverifiable
    // fallback derivation stays available, so the gate must not disable it.
    delete (session.services.handle as { getContextUsage?: unknown }).getContextUsage
    await pump(session, makePumpDeps())

    expect(session.runtime.usage.aggregateUsageWire).toBeFalsy()
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(60000)
  })

  it('does NOT latch on the spawn warm-up placeholder (normal wire keeps mid-turn refresh)', async () => {
    // The spawn/restart warm-up result ALSO carries iterations=[] but with
    // all-zero buckets. Latching on it would flag EVERY session (including
    // normal wires) at spawn and permanently disable mid-turn refresh.
    const { session } = makePumpSession([
      makeResult({
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: [] },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
      {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'a-warm',
        message: {
          role: 'assistant', content: [],
          usage: { input_tokens: 6, cache_read_input_tokens: 142000, cache_creation_input_tokens: 500, output_tokens: 100 },
        },
      } as unknown as SDKMessage,
    ])
    session.runtime.usage.lastContextUsage = {
      totalTokens: 141000, maxTokens: 200000, rawMaxTokens: 200000,
      percentage: 70.5, model: 'claude-opus-4-7', source: 'probe',
    }
    await pump(session, makePumpDeps())

    expect(session.runtime.usage.aggregateUsageWire).toBeFalsy()
    // The real assistant frame still refreshes the bar mid-turn.
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(142506)
    expect(session.runtime.usage.lastContextUsage!.source).toBe('assistant')
  })

  it('does NOT latch on an error result (a failed turn does not establish the wire)', async () => {
    const { session } = makePumpSession([
      {
        type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1,
        usage: { input_tokens: 142000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: [] },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
        uuid: 'r-err',
      } as unknown as SDKMessage,
      partialAssistant,
    ])
    session.runtime.usage.lastContextUsage = {
      totalTokens: 142000, maxTokens: 200000, rawMaxTokens: 200000,
      percentage: 71, model: 'claude-opus-4-7', source: 'probe',
    }
    await pump(session, makePumpDeps())

    expect(session.runtime.usage.aggregateUsageWire).toBeFalsy()
    // Not latched → the assistant derivation still runs (normal path).
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(57781)
  })
})

describe('pump: task lifecycle frames', () => {
  it('early-continues task_started/updated/progress: folds state + snapshot, skips ring + broadcast', async () => {
    const { session, broadcasts, taskSnapshots } = makePumpSession([
      sysFrame('task_started', { task_id: 't1', tool_use_id: 'tu1', description: 'sleep', task_type: 'shell' }),
      sysFrame('task_progress', { task_id: 't1', last_tool_name: 'Bash' }),
      sysFrame('task_updated', { task_id: 't1', patch: { is_backgrounded: true } }),
      sysFrame('task_notification', { task_id: 't1', tool_use_id: 'tu1', status: 'completed' }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const onTaskNotification = vi.fn()
    const onTaskListChanged = vi.fn()
    await pump(session, makePumpDeps({ onTaskNotification, onTaskListChanged }))

    // Ephemeral frames never entered the ring; notification + result did.
    const ringSubtypes = session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)
    expect(ringSubtypes).toEqual(['task_notification', 'success'])
    // Only the notification + the result turn were broadcast on the message
    // channel (the three ephemeral frames never reached it).
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual(['task_notification', 'success'])
    // All four frames folded task state and each pushed a full snapshot.
    expect(taskSnapshots).toHaveLength(4)
    expect(session.runtime.tasks.tasks.get('t1')).toMatchObject({
      status: 'completed',
      isBackgrounded: true,
      lastToolName: 'Bash',
      description: 'sleep',
      taskType: 'shell',
    })
    // The real notification reached the manager (cancels the subagent watcher).
    expect(onTaskNotification).toHaveBeenCalledTimes(1)
    expect(onTaskNotification).toHaveBeenCalledWith('s-pump', 'tu1')
    // The notification is also a tasklist re-derive trigger: a background
    // subagent's TaskUpdate lives ONLY in its sidechain file (no live
    // frames), so without this the snapshot stays in_progress until the
    // next user message.
    expect(onTaskListChanged).toHaveBeenCalledTimes(1)
    expect(onTaskListChanged).toHaveBeenCalledWith('s-pump')
  })

  it('folds a foreground subagent shell tool_result into the task and persists it before completion', async () => {
    const output = 'Exit code 2\nserver/providers/native/tools/web.ts(188,70): error TS1128: Declaration or statement expected.'
    const bashResult = {
      type: 'user',
      parent_tool_use_id: 'agent-1',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_90997a764b314bdfbd37d028',
          content: output,
          is_error: true,
        }],
      },
    } as unknown as SDKMessage
    const { session } = makePumpSession([
      sysFrame('task_started', {
        task_id: 'b0qa0uex5',
        tool_use_id: 'toolu_90997a764b314bdfbd37d028',
        description: 'Both typechecks',
        task_type: 'local_bash',
        is_backgrounded: false,
      }),
      bashResult,
      sysFrame('task_notification', {
        task_id: 'b0qa0uex5',
        tool_use_id: 'toolu_90997a764b314bdfbd37d028',
        status: 'failed',
        output_file: '',
        summary: 'Both typechecks',
      }),
    ])
    const persistedResults: Array<string | undefined> = []
    await pump(session, makePumpDeps({
      recordTasksSnapshot: () => {
        persistedResults.push(session.runtime.tasks.tasks.get('b0qa0uex5')?.result)
      },
    }))

    expect(session.runtime.tasks.tasks.get('b0qa0uex5')).toMatchObject({
      status: 'failed',
      result: output,
    })
    expect(persistedResults).toEqual([undefined, output, output])
  })

  it('captures a bare text-block foreground shell tool_result', async () => {
    const { session } = makePumpSession([
      sysFrame('task_started', {
        task_id: 't-bare', tool_use_id: 'tu-bare', task_type: 'local_bash', is_backgrounded: false,
      }),
      userMsg([{
        type: 'tool_result',
        tool_use_id: 'tu-bare',
        content: { type: 'text', text: 'bare block output' },
      }]),
      sysFrame('task_notification', {
        task_id: 't-bare', tool_use_id: 'tu-bare', status: 'completed', output_file: '',
      }),
    ])
    await pump(session, makePumpDeps())

    expect(session.runtime.tasks.tasks.get('t-bare')?.result).toBe('bare block output')
  })

  it('captures foreground output when is_backgrounded is absent', async () => {
    const { session } = makePumpSession([
      sysFrame('task_started', {
        task_id: 't-legacy', tool_use_id: 'tu-legacy', task_type: 'local_bash',
      }),
      userMsg([{
        type: 'tool_result', tool_use_id: 'tu-legacy', content: 'legacy foreground output',
      }]),
      sysFrame('task_notification', {
        task_id: 't-legacy', tool_use_id: 'tu-legacy', status: 'completed', output_file: '',
      }),
    ])
    await pump(session, makePumpDeps())

    expect(session.runtime.tasks.tasks.get('t-legacy')?.result).toBe('legacy foreground output')
  })

  it.each([
    'Command running in background with ID: t-detach.',
    'Command running in background with ID: t-detach',
    'Command did not complete within its 2s timeout and was moved to the background (ID: t-detach).',
  ])('does not retain a detach acknowledgement while the task is still marked foreground: %s', async (acknowledgement) => {
    const { session } = makePumpSession([
      sysFrame('task_started', {
        task_id: 't-detach', tool_use_id: 'tu-detach', task_type: 'local_bash', is_backgrounded: false,
      }),
      backgroundAcknowledgement('tu-detach', 't-detach', acknowledgement),
      sysFrame('task_updated', {
        task_id: 't-detach', patch: { is_backgrounded: true },
      }),
      sysFrame('task_notification', {
        task_id: 't-detach', tool_use_id: 'tu-detach', status: 'completed', output_file: '',
      }),
    ])
    const persistedResults: Array<string | undefined> = []
    await pump(session, makePumpDeps({
      recordTasksSnapshot: () => {
        persistedResults.push(session.runtime.tasks.tasks.get('t-detach')?.result)
      },
    }))

    expect(session.runtime.tasks.tasks.get('t-detach')?.result).toBeUndefined()
    expect(persistedResults).toEqual([undefined, undefined, undefined])
  })

  it('reads a background shell output_file before folding and persisting its notification', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pump-task-output-'))
    try {
      const outputFile = join(dir, 'task.output')
      const output = 'Tests: 41 failed, 2013 passed\n[exit code: 1]'
      await writeFile(outputFile, output, 'utf8')
      const { session } = makePumpSession([
        sysFrame('task_started', {
          task_id: 'bygdsikzs',
          tool_use_id: 'Bash_210_ac3ef276',
          description: 'Run final full test suite',
          task_type: 'local_bash',
          is_backgrounded: true,
        }),
        backgroundAcknowledgement(
          'Bash_210_ac3ef276',
          'bygdsikzs',
          'Command running in background with ID: bygdsikzs',
        ),
        sysFrame('task_notification', {
          task_id: 'bygdsikzs',
          tool_use_id: 'Bash_210_ac3ef276',
          status: 'failed',
          output_file: outputFile,
          summary: 'Background command "Run final full test suite" failed with exit code 1',
        }),
      ])
      const persistedResults: Array<string | undefined> = []
      await pump(session, makePumpDeps({
        recordTasksSnapshot: () => {
          persistedResults.push(session.runtime.tasks.tasks.get('bygdsikzs')?.result)
        },
      }))

      expect(session.runtime.tasks.tasks.get('bygdsikzs')).toMatchObject({
        status: 'failed',
        isBackgrounded: true,
        result: output,
      })
      expect(persistedResults).toEqual([undefined, output])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('skips the onTaskNotification dep when the notification carries no tool_use_id', async () => {
    const { session } = makePumpSession([
      sysFrame('task_notification', { task_id: 't1', status: 'completed' }),
    ])
    const onTaskNotification = vi.fn()
    await pump(session, makePumpDeps({ onTaskNotification }))
    expect(onTaskNotification).not.toHaveBeenCalled()
    // The frame itself still folded + broadcast as usual.
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('completed')
  })
})

// ---------------------------------------------------------------------------
// pump: recordTasksSnapshot persist hook
//
// The manager's durable task sidecar is written ONLY through this dep —
// every pump-loop site that mutates session.runtime.tasks.tasks must fire it, or that
// mutation is silently lost across a restart.
// ---------------------------------------------------------------------------

describe('pump: recordTasksSnapshot persist hook', () => {
  it('fires after every pump-loop site that mutates session.runtime.tasks.tasks', async () => {
    const notifXml: SDKMessage = {
      type: 'user', parent_tool_use_id: null,
      message: {
        content: [{
          type: 'text',
          text: '<task-notification><tool-use-id>tu9</tool-use-id>' +
            '<status>completed</status><result>R</result></task-notification>',
        }],
      },
    } as unknown as SDKMessage
    const { session } = makePumpSession([
      sysFrame('task_started', { task_id: 't1', tool_use_id: 'tu1' }),
      sysFrame('task_progress', { task_id: 't1' }),
      sysFrame('background_tasks_changed', { tasks: [{ task_id: 't1' }] }),
      sysFrame('task_notification', { task_id: 't1', tool_use_id: 'tu1', status: 'completed' }),
      notifXml,
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const recordTasksSnapshot = vi.fn()
    await pump(session, makePumpDeps({ recordTasksSnapshot }))

    // One fire per mutating frame: task_started, task_progress,
    // background_tasks_changed, task_notification, and the XML fold.
    expect(recordTasksSnapshot).toHaveBeenCalledTimes(5)
    expect(recordTasksSnapshot).toHaveBeenCalledWith('s-pump')
    // The XML fold landed (tool-use-id fallback key) before its persist fired.
    expect(session.runtime.tasks.tasks.get('tu9')?.result).toBe('R')
    expect(session.runtime.tasks.tasks.size).toBe(2)
  })

  // The clean-exit settle (settleTasksOnProcessExit on a stream end that
  // declines to resume) moved with the terminate decision into
  // SessionManager.closePumpExit — it is pinned at the manager level
  // ('persists the clean-exit settle to the sidecar when the pump ends'),
  // not here: the pump no longer owns any lifecycle tail.
})

// ---------------------------------------------------------------------------
// pump: empty result frames
//
// SDK 0.3.274 emits one result per queued background-task completion — all but
// the last empty (num_turns: 0, no text). Those are not real turns: the pump
// must still run its turn bookkeeping (so the working indicator settles) but
// must not promote them to a resume anchor or persist them to the
// result-frames sidecar (which would replay duplicate footers on resume).
// ---------------------------------------------------------------------------

describe('pump: onTurnSettling settlesTurn classification', () => {
  // The pump owns result classification: an empty result is a background
  // bookend ONLY when it carries no local_command. A local-command result
  // (manual /compact) settles its turn — steering admission must close.
  const settleCalls = async (frames: SDKMessage[]) => {
    const { session } = makePumpSession(frames)
    const calls: Array<[unknown, boolean]> = []
    await pump(session, makePumpDeps({ onTurnSettling: (s, settles) => calls.push([s, settles]) }))
    return calls
  }

  it('a non-empty result settles the turn', async () => {
    const calls = await settleCalls([
      { type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'ok' } as unknown as SDKMessage,
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]![1]).toBe(true)
  })

  it('an empty local-command result settles the turn (manual /compact)', async () => {
    const calls = await settleCalls([
      { type: 'result', subtype: 'success', uuid: 'r2', num_turns: 0, result: '', local_command: 'compact' } as unknown as SDKMessage,
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]![1]).toBe(true)
  })

  it('an empty background bookend does NOT settle the turn', async () => {
    const calls = await settleCalls([
      { type: 'result', subtype: 'success', uuid: 'r3', num_turns: 0, result: '' } as unknown as SDKMessage,
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]![1]).toBe(false)
  })

  // Pins the pump's AWAIT contract (an async hook that raises queueDepth must be
  // awaited before moreQueued). The production manager hook is synchronous — it
  // returns queuedCount and materializes fire-and-forget — so its continuity
  // mechanism (materialized > 0) is pinned by the manager 'result keeps
  // working=true' test, not here.
  it('awaits async onTurnSettling before moreQueued so a materialized queued prompt keeps pendingTurns=1 (D3)', async () => {
    const { session } = makePumpSession([
      { type: 'result', subtype: 'success', uuid: 'r1', num_turns: 1, result: 'ok' } as unknown as SDKMessage,
    ])
    // The manager's pump-exit tail clears pendingTurns when the stream ends,
    // so observe the result handler's own persist (fired AFTER the moreQueued
    // decision, BEFORE the exit hand-off) rather than the post-pump state.
    const persistSnapshots: number[] = []
    let raised = false
    await pump(session, makePumpDeps({
      persist: (s) => { persistSnapshots.push(s.runtime.turn.pendingTurns) },
      onTurnSettling: async (s, settles) => {
        if (!settles) return
        // Simulate materializeQueued: an async durable commit + provider
        // enqueue that raises queueDepth only AFTER a microtask boundary. If
        // the pump does not await this, moreQueued reads queueDepth=0 and the
        // working state flashes idle between back-to-back turns.
        await Promise.resolve()
        ;(s.services.handle as { queueDepth: number }).queueDepth = 1
        raised = true
      },
    }))
    expect(raised).toBe(true)
    // The result handler kept pendingTurns=1 because moreQueued saw the raised
    // queueDepth. Without the await, no persist would ever observe 1.
    expect(persistSnapshots).toContain(1)
  })

  // workingSince re-anchor: an empty local-command result IS a real turn
  // boundary (it settles), so with input queued behind it the next turn's
  // timer must re-anchor here — not inherit the stale /compact-send anchor.
  const anchorSnapshots = async (result: SDKMessage) => {
    const { session } = makePumpSession([result])
    session.runtime.turn.workingSince = 1000 // stale anchor from the control turn's send
    const anchors: Array<number | undefined> = []
    await pump(session, makePumpDeps({
      persist: (s) => { anchors.push(s.runtime.turn.workingSince) },
      onTurnSettling: async (s) => {
        await Promise.resolve()
        ;(s.services.handle as { queueDepth: number }).queueDepth = 1 // input queued behind
      },
    }))
    return anchors
  }

  it('an empty local-command result re-anchors workingSince when input is queued behind', async () => {
    const anchors = await anchorSnapshots(
      { type: 'result', subtype: 'success', uuid: 'r1', num_turns: 0, result: '', local_command: 'compact' } as unknown as SDKMessage,
    )
    expect(anchors.some((a) => a !== undefined && a > 1000)).toBe(true)
  })

  it('an empty background bookend does NOT re-anchor workingSince (not a turn boundary)', async () => {
    const anchors = await anchorSnapshots(
      { type: 'result', subtype: 'success', uuid: 'r1', num_turns: 0, result: '' } as unknown as SDKMessage,
    )
    expect(anchors.every((a) => a === undefined || a === 1000)).toBe(true)
  })
})

describe('pump: empty result frames', () => {
  const assistant = {
    type: 'assistant',
    uuid: 'a1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage
  const emptyResult = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 0,
    result: '',
    total_cost_usd: 0,
    uuid: 'r-empty',
  } as unknown as SDKMessage
  const realResult = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    result: 'done',
    total_cost_usd: 0.01,
    uuid: 'r-real',
  } as unknown as SDKMessage

  it('does not anchor or persist an empty completion, but still broadcasts it', async () => {
    const { session, broadcasts } = makePumpSession([assistant, emptyResult])
    const recordResultFrame = vi.fn()
    const recordTurnAnchor = vi.fn()
    await pump(session, makePumpDeps({ recordResultFrame, recordTurnAnchor }))

    expect(recordTurnAnchor).not.toHaveBeenCalled()
    expect(recordResultFrame).not.toHaveBeenCalled()
    // Kept on the wire so the client's turn-end sweep still runs.
    expect(broadcasts.map((m) => (m as { uuid?: string }).uuid)).toContain('r-empty')
  })

  it('anchors and persists a real result as before', async () => {
    const { session } = makePumpSession([assistant, realResult])
    const recordResultFrame = vi.fn()
    const recordTurnAnchor = vi.fn()
    await pump(session, makePumpDeps({ recordResultFrame, recordTurnAnchor }))

    expect(recordTurnAnchor).toHaveBeenCalledWith('s-pump', 'a1', expect.any(Number))
    expect(recordResultFrame).toHaveBeenCalledWith('s-pump', 'r-real', 'a1', realResult)
  })
})

// ---------------------------------------------------------------------------
// pump: reconcile probe after a purely-compaction result (manual /compact)
//
// The CLI 2.1.278 manual-compact wire (probed live; also captured in a real
// incident transcript): the /compact turn ends with a result that is
// num_turns: 0, empty result text, ALL-ZERO usage, `local_command: 'compact'`,
// and NO terminal_reason — isEmptyResultFrame() classifies it empty. The
// reconcile fire gate used to sit inside `if (!emptyResult)`, so the probe
// never ran and the ContextBar kept the stale PRE-compact total until the
// next ordinary turn — the "recap ran, context dropped, the bar didn't move"
// bug. The compact result itself can never yield a snapshot (all-zero usage
// → the zero guard; the aggregate wire's iterations:[] → the empty-iterations
// gate), so the CLI's own accounting via the probe is the ONLY post-compact
// source.
// ---------------------------------------------------------------------------

describe('pump: reconcile probe after a purely-compaction result', () => {
  // A real main-thread assistant message so the turn has content; the
  // compact result below closes it.
  const assistant = {
    type: 'assistant',
    uuid: 'a-compact',
    message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage

  // The real /compact result shape, verified against a live CLI 2.1.278
  // capture (fields the classifier reads + the all-zero usage payload).
  const compactResult = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 0,
    result: '',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    duration_ms: 0,
    duration_api_ms: 0,
    usage: {
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    local_command: 'compact',
    uuid: 'r-compact',
  } as unknown as SDKMessage

  it('fires the reconcile probe for a compact-shaped empty result', async () => {
    const { session } = makePumpSession([assistant, compactResult])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    // The derivation failed (all-zero usage) on a turn that DID change the
    // context — the probe is the bar's only way to learn the post-compact
    // total.
    expect(reconcileContextUsage).toHaveBeenCalledTimes(1)
    expect(reconcileContextUsage).toHaveBeenCalledWith(session)
  })

  it('still records nothing for the compact result (empty-frame recording skip holds)', async () => {
    const { session } = makePumpSession([assistant, compactResult])
    const recordResultFrame = vi.fn()
    const recordTurnAnchor = vi.fn()
    await pump(session, makePumpDeps({ recordResultFrame, recordTurnAnchor }))

    expect(recordResultFrame).not.toHaveBeenCalled()
    expect(recordTurnAnchor).not.toHaveBeenCalled()
  })

  it('does NOT fire the probe for an equally-empty result without local_command (warm-up/bookkeeping)', async () => {
    // Negative control for the local_command gate: the warm-up placeholder
    // and background-task bookkeeping shapes carry the same zero-turn,
    // empty-text, all-zero-usage payload but no slash-command stamp — they
    // must keep skipping the probe (redundant with seedContextUsage).
    const { session } = makePumpSession([
      assistant,
      { ...compactResult, local_command: undefined, uuid: 'r-warmup' } as unknown as SDKMessage,
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// pump: context-usage degraded-snapshot guard
//
// Guard 1 (assembleLiteUsage) DROPS a corrupt cache bucket that exceeds the
// context window and reports the surviving input-only total, flagging the
// snapshot `degraded`. applyContextUsage refuses to let a degraded snapshot
// overwrite a healthy last-good value — otherwise an intermittently corrupt
// proxy flip-flops the ContextBar between the true fill level and the near-0%
// fallback on every turn. The regression is the 8481f67b shape: 67% one turn
// (bogus 0.67M cache_read under the window), 0.04% the next (1.3M cache_read
// dropped → input-only 400).
// ---------------------------------------------------------------------------

function addContextSubscriber(
  session: Session,
  pushes: LiteContextUsage[],
): void {
  ;(session.runtime.channels.contextUsageSubscribers as Set<{ push: (u: LiteContextUsage) => void }>).add({
    push: (u: LiteContextUsage) => pushes.push(u),
  })
}

describe('pump: context-usage degraded-snapshot guard', () => {
  it('keeps the last healthy snapshot when a corrupt result arrives (flip-flop guard)', async () => {
    const { session } = makePumpSession([
      // Healthy turn: cache_read 0.67M is under the 1M window → 804k/1M ≈ 80%.
      makeResult({
        usage: { input_tokens: 134000, cache_read_input_tokens: 670000 },
        modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
      }),
      // Corrupt turn: cache_read 1.33M exceeds the window → dropped, leaving
      // the degraded input-only fallback of 400. Must NOT clobber the 80%.
      makeResult({
        usage: { input_tokens: 400, cache_read_input_tokens: 1326080 },
        modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
      }),
    ])
    const contextPushes: LiteContextUsage[] = []
    addContextSubscriber(session, contextPushes)
    await pump(session, makePumpDeps())

    expect(session.runtime.usage.lastContextUsage).not.toBeUndefined()
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(804000)
    expect(session.runtime.usage.lastContextUsage!.degraded).toBeUndefined()
    // Subscribers saw only the healthy snapshot — the degraded 0.04% blip
    // never reached the ContextBar.
    expect(contextPushes).toHaveLength(1)
    expect(contextPushes[0].totalTokens).toBe(804000)
    expect(contextPushes[0].degraded).toBeUndefined()
  })

  it('drops a NEGATIVE cache bucket via the shared saneCacheBucket rule (degraded fallback)', async () => {
    // Guard 1 historically only checked the >window direction; the shared
    // predicate also rejects negative buckets (same corruption class) on the
    // result path, matching the reconcile builder.
    const { session } = makePumpSession([
      makeResult({
        usage: { input_tokens: 400, cache_creation_input_tokens: -5 },
        modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
      }),
    ])
    await pump(session, makePumpDeps())

    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(400)
    expect(session.runtime.usage.lastContextUsage!.cacheCreationTokens).toBeUndefined()
    expect(session.runtime.usage.lastContextUsage!.degraded).toBe(true)
  })

  it('applies a degraded snapshot when no healthy last-good exists (always-corrupt proxy)', async () => {
    const { session } = makePumpSession([
      makeResult({
        usage: { input_tokens: 400, cache_read_input_tokens: 1326080 },
        modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
      }),
    ])
    const contextPushes: LiteContextUsage[] = []
    addContextSubscriber(session, contextPushes)
    await pump(session, makePumpDeps())

    // No prior healthy value to protect → the input-only estimate lands so
    // the bar shows *something* instead of freezing empty (the 1dd57aa fix).
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(400)
    expect(session.runtime.usage.lastContextUsage!.degraded).toBe(true)
    expect(contextPushes).toHaveLength(1)
    expect(contextPushes[0].degraded).toBe(true)
  })

  it('lets a healthy snapshot replace a prior degraded one (recovery)', async () => {
    const { session } = makePumpSession([
      // Corrupt first turn → degraded lands (no last-good to protect).
      makeResult({
        usage: { input_tokens: 400, cache_read_input_tokens: 1326080 },
        modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
      }),
      // Healthy next turn → replaces the degraded fallback with the real fill.
      makeResult({
        usage: { input_tokens: 134000, cache_read_input_tokens: 670000 },
        modelUsage: { 'deepseek/deepseek-v4-flash': { contextWindow: 1000000 } },
      }),
    ])
    const contextPushes: LiteContextUsage[] = []
    addContextSubscriber(session, contextPushes)
    await pump(session, makePumpDeps())

    expect(contextPushes).toHaveLength(2)
    expect(contextPushes[0].degraded).toBe(true)
    expect(contextPushes[1].degraded).toBeUndefined()
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(804000)
    expect(session.runtime.usage.lastContextUsage!.degraded).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// liteContextUsageFromSdkUsage — the CLI-authoritative correction snapshot.
//
// On SDK 0.3.278 + aggregate-reporting backends (e.g. mify proxies), a result's
// top-level `usage` is the turn's BILLING SUM across all API calls (proven:
// reported input_tokens == per-call inputs summed, cache_read == per-call
// cache_reads summed), with `iterations: []`. liteContextUsageFromResult's
// empty-iterations fallback treats it as "the final call's prompt size",
// inflating totalTokens by the call count — a ~35-call first turn landed at
// 995,023/1M = 99.5% while the CLI's own accounting said 16%. The reconcile
// probe re-reads getContextUsage() (the CLI's own lens) after each result and
// this builder turns that payload into the corrected snapshot.
// ---------------------------------------------------------------------------

describe('liteContextUsageFromSdkUsage', () => {
  /** The real mify payload shape from session 73a4960a's turn-1 result. */
  const cliPayload = {
    categories: [],
    totalTokens: 155641,
    maxTokens: 1000000,
    rawMaxTokens: 1000000,
    percentage: 16,
    model: 'zhipuai/glm-5.3-flash',
    autoCompactThreshold: 967000,
    isAutoCompactEnabled: true,
    apiUsage: null,
  }
  /** The polluted aggregate-derived snapshot the pump cached from the result. */
  const aggregateLast = (): LiteContextUsage => ({
    totalTokens: 995023,
    maxTokens: 1000000,
    rawMaxTokens: 1000000,
    percentage: 99.5023,
    model: 'zhipuai/glm-5.3-flash',
    autoCompactThreshold: 967000,
    maxOutputTokens: 32000,
    cacheReadTokens: 913472,
    outputTokens: 10372,
  })

  it('preserves a confirmed zero threshold instead of carrying the previous positive value', () => {
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, autoCompactThreshold: 0 },
      aggregateLast(),
    )

    expect(out).not.toBeNull()
    expect(out!.autoCompactThreshold).toBe(0)
  })

  it('builds the corrected snapshot from the CLI payload (per-call buckets only from apiUsage)', () => {
    const out = liteContextUsageFromSdkUsage(cliPayload, aggregateLast())
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(155641)
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.rawMaxTokens).toBe(1000000)
    expect(out!.percentage).toBeCloseTo((155641 / 1000000) * 100, 5)
    expect(out!.model).toBe('zhipuai/glm-5.3-flash')
    // The CLI's own threshold wins.
    expect(out!.autoCompactThreshold).toBe(967000)
    // maxOutputTokens carries forward (model limit, not a billing sum).
    expect(out!.maxOutputTokens).toBe(32000)
    // NO bucket carry-forward: on the aggregate wire `last`'s buckets are
    // themselves billing sums (913k cache-read "reads" against a 155k
    // context), and the response reported no apiUsage — the readout is
    // omitted rather than shown inconsistent.
    expect(out!.cacheReadTokens).toBeUndefined()
    expect(out!.outputTokens).toBeUndefined()
    // Authoritative → never flagged degraded.
    expect(out!.degraded).toBeUndefined()
  })

  it('takes per-call buckets from apiUsage when present', () => {
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, apiUsage: { input_tokens: 147, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 120128 } },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.cacheReadTokens).toBe(120128)
    expect(out!.outputTokens).toBe(900)
  })

  it('omits buckets a partial apiUsage does not report (no carry from an aggregate last)', () => {
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: undefined } },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.outputTokens).toBe(900)
    // last's 913472 cache-read is a billing sum on this wire — it must NOT
    // resurface next to the corrected 155k context total.
    expect(out!.cacheReadTokens).toBeUndefined()
  })

  it('drops corrupt apiUsage buckets (negative or window-sized) instead of applying them', () => {
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: -5, cache_read_input_tokens: 9e9 } },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.cacheCreationTokens).toBeUndefined()
    expect(out!.cacheReadTokens).toBeUndefined()
    // The authoritative totals still land.
    expect(out!.totalTokens).toBe(155641)
  })

  it('bounds apiUsage buckets by BOTH lenses (response window and rendered window)', () => {
    // Carried advertised 1M + response resolved 200k: a 500k bucket exceeds
    // the response lens → garbage (Guard 1's rule).
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 200000, rawMaxTokens: 200000, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 500000 } },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.cacheReadTokens).toBeUndefined()
    // A bucket that fits the response lens still lands — INCLUDING one equal
    // to it (Guard 1 keeps bucket == window; only a strict excess is garbage).
    const out2 = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 200000, rawMaxTokens: 200000, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 120000 } },
      aggregateLast(),
    )
    expect(out2!.cacheReadTokens).toBe(120000)
    const out3 = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 200000, rawMaxTokens: 200000, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 200000 } },
      aggregateLast(),
    )
    expect(out3!.cacheReadTokens).toBe(200000)
    // Mirror case — carried 200k UNDER a response 1M: a 500k bucket fits the
    // response lens but towers over the rendered 200k denominator; it must
    // not land either.
    const out4 = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 1000000, rawMaxTokens: 1000000, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 500000 } },
      { ...aggregateLast(), source: 'result', maxTokens: 200000, rawMaxTokens: 200000 },
    )
    expect(out4!.cacheReadTokens).toBeUndefined()
    const out5 = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 1000000, rawMaxTokens: 1000000, apiUsage: { input_tokens: 0, output_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 150000 } },
      { ...aggregateLast(), source: 'result', maxTokens: 200000, rawMaxTokens: 200000 },
    )
    expect(out5!.cacheReadTokens).toBe(150000)
  })

  it('keeps a carried threshold when the response reports auto-compact DISABLED', () => {
    // isAutoCompactEnabled: false with no threshold is the CLI's "compact will
    // not fire" — but the marker is the drag handle that re-enables + pins, so
    // it still needs a position. The readout says "off".
    const { autoCompactThreshold: _dropped, ...noThreshold } = cliPayload
    const out = liteContextUsageFromSdkUsage(
      { ...noThreshold, isAutoCompactEnabled: false },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.autoCompactThreshold).toBe(967000)
    expect(out!.autoCompactEnabled).toBe(false)
  })

  it('surfaces isAutoCompactEnabled as autoCompactEnabled on the snapshot', () => {
    expect(liteContextUsageFromSdkUsage(cliPayload, aggregateLast())!.autoCompactEnabled).toBe(true)
    expect(
      liteContextUsageFromSdkUsage({ ...cliPayload, isAutoCompactEnabled: false }, aggregateLast())!
        .autoCompactEnabled,
    ).toBe(false)
  })

  it('omits autoCompactEnabled when the response does not report it', () => {
    const { isAutoCompactEnabled: _dropped, ...rest } = cliPayload
    expect(liteContextUsageFromSdkUsage(rest, aggregateLast())!.autoCompactEnabled).toBeUndefined()
  })

  it('omits a carried threshold that does not fit the adopted window (no marker past 100%)', () => {
    // Same-model threshold carry, but the response's window SHRANK (CLI
    // resolved a compaction policy) and the response reports no threshold:
    // 967000 over a 200k denominator would render the compact marker at
    // 483% — drop it instead.
    const { autoCompactThreshold: _dropped, ...noThreshold } = cliPayload
    const out = liteContextUsageFromSdkUsage(
      { ...noThreshold, maxTokens: 200000, rawMaxTokens: 200000 },
      { ...aggregateLast(), source: 'probe' },
    )
    expect(out).not.toBeNull()
    expect(out!.maxTokens).toBe(200000)
    expect(out!.autoCompactThreshold).toBeUndefined()
  })

  it('falls back to the last snapshot for an absent threshold / model (same model)', () => {
    const out = liteContextUsageFromSdkUsage(
      { totalTokens: 50000, maxTokens: 200000 },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.autoCompactThreshold).toBe(967000)
    expect(out!.model).toBe('zhipuai/glm-5.3-flash')
    // aggregateLast has no source → treated as derived-lens → the advertised
    // window carries (the reading fits it). rawMaxTokens tracks maxTokens.
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.rawMaxTokens).toBe(1000000)
    expect(out!.percentage).toBeCloseTo((50000 / 1000000) * 100, 5)
  })

  it('uses the response\'s own window when the last snapshot was probe-sourced (no stale-carried window)', () => {
    // Probe-only wire (no modelUsage): every snapshot comes from a probe, so
    // the response refreshes the window each time — carrying would pin a
    // stale window forever (a 200k seed under a 1M response would read 75%
    // instead of 15%).
    const probeLast: LiteContextUsage = { ...aggregateLast(), source: 'probe', maxTokens: 200000, rawMaxTokens: 200000 }
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, totalTokens: 155641, maxTokens: 1000000, rawMaxTokens: 1000000 },
      probeLast,
    )
    expect(out).not.toBeNull()
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.source).toBe('probe')
  })

  it('carries the derived window on a deriving wire (no denominator oscillation around compaction cycles)', () => {
    // On a wire whose results DO derive, the cached window is the advertised
    // modelUsage one and refreshes every ordinary turn — a probe fired for a
    // compaction-only/degraded result must not swap the denominator to the
    // CLI's (possibly compaction-shrunk) lens for one reading.
    const derivedLast: LiteContextUsage = { ...aggregateLast(), source: 'result' }
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 200000, rawMaxTokens: 200000 },
      derivedLast,
    )
    expect(out).not.toBeNull()
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.rawMaxTokens).toBe(1000000)
    expect(out!.percentage).toBeCloseTo((155641 / 1000000) * 100, 5)
    expect(out!.source).toBe('probe')
  })

  it('adopts the response window when the reading exceeds the carried one (window grew, no modelUsage backend)', () => {
    // `last` was seeded by an earlier correction on a 200k-window model; the
    // user switched to a 1M-window model and the CLI now reports 300k.
    // Carrying the 200k denominator would print 150% — the same
    // impossible-reading class the result path rejects.
    const seededLast: LiteContextUsage = { ...aggregateLast(), maxTokens: 200000, rawMaxTokens: 200000 }
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, totalTokens: 300000, maxTokens: 1000000, rawMaxTokens: 1000000 },
      seededLast,
    )
    expect(out).not.toBeNull()
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.rawMaxTokens).toBe(1000000)
    expect(out!.percentage).toBeCloseTo((300000 / 1000000) * 100, 5)
  })

  it('adopts the response window on a model switch even at low usage (carry is model-keyed)', () => {
    // Same no-modelUsage backend: model A (200k window) → model B (1M). The
    // reading is small, so a magnitude-only carry would keep A's 200k
    // denominator under B's model label — 77.8% instead of 15.6%.
    const seededLast: LiteContextUsage = { ...aggregateLast(), model: 'old-model', maxTokens: 200000, rawMaxTokens: 200000 }
    // A threshold-less response (auto-compact off at the CLI) — otherwise the
    // raw threshold would legitimately fill the field.
    const { autoCompactThreshold: _dropped, ...noThreshold } = cliPayload
    const out = liteContextUsageFromSdkUsage(
      { ...noThreshold, model: 'zhipuai/glm-5.3-flash', totalTokens: 155641, maxTokens: 1000000, rawMaxTokens: 1000000 },
      seededLast,
    )
    expect(out).not.toBeNull()
    expect(out!.model).toBe('zhipuai/glm-5.3-flash')
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.percentage).toBeCloseTo((155641 / 1000000) * 100, 5)
    // A's CLI threshold (and A's output cap) must NOT tag along onto model B
    // — the client renders the marker at threshold/maxTokens with no clamp,
    // and a cross-model threshold pins it somewhere it was never computed
    // for.
    expect(out!.autoCompactThreshold).toBeUndefined()
    expect(out!.maxOutputTokens).toBeUndefined()
  })

  it('always pairs rawMaxTokens with maxTokens (the client divides by rawMaxTokens when present)', () => {
    // A resolved-shrunk rawMaxTokens (200k) under a 1M maxTokens would make
    // the client render 77.8% while the served percentage says 15.6% — the
    // builder therefore never emits a divergent pair (matching the derived
    // snapshots, where both equal the context window).
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 1000000, rawMaxTokens: 200000 },
      aggregateLast(),
    )
    expect(out).not.toBeNull()
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.rawMaxTokens).toBe(1000000)
    const standalone = liteContextUsageFromSdkUsage(
      { ...cliPayload, maxTokens: 1000000, rawMaxTokens: 200000 },
      undefined,
    )
    expect(standalone).not.toBeNull()
    expect(standalone!.maxTokens).toBe(1000000)
    expect(standalone!.rawMaxTokens).toBe(1000000)
  })

  it('returns null when totalTokens exceeds the RESPONSE\'s own maxTokens — even under a larger carried window', () => {
    // Over the response's own window: rejected like assembleLiteUsage's
    // impossible-reading guard.
    const out = liteContextUsageFromSdkUsage(
      { ...cliPayload, totalTokens: 1200000 },
      aggregateLast(),
    )
    expect(out).toBeNull()
    // The review's exact scenario: the CLI is over its own (shrunk) window
    // while the carried advertised window is 1M — validating against the
    // carried window would show a false 21%; validating against the lens the
    // CLI measured in rejects it.
    const out2 = liteContextUsageFromSdkUsage(
      { ...cliPayload, totalTokens: 210000, maxTokens: 200000, rawMaxTokens: 200000 },
      aggregateLast(),
    )
    expect(out2).toBeNull()
  })

  it('builds a standalone snapshot with no last (seeds a bar on backends whose results lack modelUsage)', () => {
    const out = liteContextUsageFromSdkUsage({ ...cliPayload }, undefined)
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(155641)
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.model).toBe('zhipuai/glm-5.3-flash')
    expect(out!.autoCompactThreshold).toBe(967000)
    expect(out!.cacheReadTokens).toBeUndefined()
  })

  it('returns null for a standalone payload with no model (an unattributable reading never lands)', () => {
    const { model: _model, ...noModel } = cliPayload
    expect(liteContextUsageFromSdkUsage(noModel, undefined)).toBeNull()
    // With a last snapshot the model carries forward instead.
    const out = liteContextUsageFromSdkUsage(noModel, aggregateLast())
    expect(out).not.toBeNull()
    expect(out!.model).toBe('zhipuai/glm-5.3-flash')
  })

  it.each([
    ['non-object', 'nope'],
    ['missing totalTokens', { maxTokens: 1000 }],
    ['zero totalTokens', { totalTokens: 0, maxTokens: 1000 }],
    ['NaN totalTokens', { totalTokens: Number.NaN, maxTokens: 1000 }],
    ['fractional totalTokens that rounds to zero', { totalTokens: 0.4, maxTokens: 1000 }],
    ['missing maxTokens', { totalTokens: 500 }],
    ['negative maxTokens', { totalTokens: 500, maxTokens: -1 }],
  ])('returns null for %s', (_name, raw) => {
    expect(liteContextUsageFromSdkUsage(raw, aggregateLast())).toBeNull()
  })

  it('a zero-total reading lands when the caller allows it (the zero-turn seed)', () => {
    // Native's getContextUsage reports totalTokens 0 before the first turn
    // (lastUsage is turn-end accounting). The SEED path accepts that reading —
    // the cache is empty by definition there, so the zero guard's clobber
    // protection has nothing to protect — and the painted window gives the
    // mid-turn assistant derivation its denominator from round 1. Without
    // this, a fresh native session's bar stayed empty its whole first turn.
    const zero = { ...cliPayload, totalTokens: 0, percentage: 0 }
    // Default (reconcile) path keeps refusing zero.
    expect(liteContextUsageFromSdkUsage(zero, undefined)).toBeNull()
    const out = liteContextUsageFromSdkUsage(zero, undefined, { allowZeroTotal: true })
    expect(out).not.toBeNull()
    expect(out!.totalTokens).toBe(0)
    expect(out!.percentage).toBe(0)
    expect(out!.maxTokens).toBe(1000000)
    expect(out!.rawMaxTokens).toBe(1000000)
    expect(out!.model).toBe('zhipuai/glm-5.3-flash')
    expect(out!.autoCompactThreshold).toBe(967000)
    expect(out!.source).toBe('probe')
  })

  it('allowZeroTotal still refuses a missing/negative/non-finite total, a fraction rounding to zero, and an unusable window/model', () => {
    for (const raw of [
      { maxTokens: 1000, model: 'm' },
      { totalTokens: -1, maxTokens: 1000, model: 'm' },
      { totalTokens: Number.NaN, maxTokens: 1000, model: 'm' },
      { totalTokens: 0.4, maxTokens: 1000, model: 'm' },
      { totalTokens: 0, maxTokens: 0, model: 'm' },
      { totalTokens: 0, maxTokens: 1000 },
    ]) {
      expect(liteContextUsageFromSdkUsage(raw, undefined, { allowZeroTotal: true })).toBeNull()
    }
  })
})

describe('resultUsageUnverifiable', () => {
  it('is true when the wire cannot verify the top-level usage (iterations absent-null, or present-empty)', () => {
    expect(resultUsageUnverifiable(makeResult({ usage: { input_tokens: 1, iterations: [] } }))).toBe(true)
    expect(resultUsageUnverifiable(makeResult({ usage: { input_tokens: 1, iterations: null } }))).toBe(true)
    expect(resultUsageUnverifiable(makeResult({ usage: { input_tokens: 1 } }))).toBe(false)
    expect(resultUsageUnverifiable(makeResult({ usage: { input_tokens: 1, iterations: [{ type: 'message' }] } }))).toBe(false)
    expect(resultUsageUnverifiable(makeResult({}))).toBe(false)
    expect(resultUsageUnverifiable(null)).toBe(false)
  })
})

describe('saneCacheBucket', () => {
  it('keeps finite non-negative buckets up to and including the lens window', () => {
    expect(saneCacheBucket(120000, 200000)).toBe(120000)
    expect(saneCacheBucket(200000, 200000)).toBe(200000)
    expect(saneCacheBucket(0, 200000)).toBe(0)
  })
  it.each([
    ['negative', -5],
    ['over-window', 200001],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['non-number', '120000'],
    ['undefined', undefined],
  ])('drops %s buckets', (_name, value) => {
    expect(saneCacheBucket(value, 200000)).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// pump: reconcileContextUsage dep — fire-and-forget probe request per result.
//
// The aggregate pollution lands WITH the result, so the correction probe must
// fire at the same moment (the manager owns the actual getContextUsage call).
// Fire gate: pollution happens ONLY through liteContextUsageFromResult's
// empty-iterations fallback — a wire that reports `iterations: []` cannot be
// told apart from an aggregate, while a wire that POPULATES iterations gave
// the derivation an exact last-iteration snapshot (nothing to correct) and an
// older wire omits the field entirely (top-level IS the one call's prompt).
// So the probe fires exactly when iterations is present and empty. Empty
// warm-up results (num_turns: 0, NO local_command) are not turns — no probe
// for them either. The ONE empty shape that DOES probe: a local-command
// turn's result (manual /compact — see the purely-compaction suite below),
// whose CLI accounting is the only post-compact context source.
// ---------------------------------------------------------------------------

describe('pump: reconcileContextUsage dep', () => {
  const realResultWith = (usage: Record<string, unknown>) =>
    makeResult({
      usage,
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
    })

  it('fires the reconcile dep after a non-empty result on the empty-iterations wire', async () => {
    const { session } = makePumpSession([
      realResultWith({ input_tokens: 1000, cache_read_input_tokens: 5000, iterations: [] }),
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).toHaveBeenCalledTimes(1)
    expect(reconcileContextUsage).toHaveBeenCalledWith(session)
  })

  it('does not fire when iterations is populated (exact last-iteration snapshot — nothing to correct)', async () => {
    const { session } = makePumpSession([
      realResultWith({
        input_tokens: 1000,
        cache_read_input_tokens: 5000,
        iterations: [{ type: 'message', input_tokens: 1000, cache_read_input_tokens: 5000 }],
      }),
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).not.toHaveBeenCalled()
  })

  it('does not fire when the result reports no iterations field at all', async () => {
    const { session } = makePumpSession([
      realResultWith({ input_tokens: 1000, cache_read_input_tokens: 5000 }),
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).not.toHaveBeenCalled()
  })

  it('fires the reconcile dep when the derivation fails on a populated-but-messageless turn (compaction-only)', async () => {
    // A purely-compaction turn yields no snapshot AND no empty-iterations
    // shape — the stale pre-turn number would otherwise sit on the bar until
    // the next ordinary result. "Derivation failed" is the fire condition.
    const { session } = makePumpSession([
      makeResult({
        usage: {
          input_tokens: 999,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          iterations: [
            { type: 'compaction', input_tokens: 2337000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
          ],
        },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).toHaveBeenCalledTimes(1)
  })

  it('fires the reconcile dep when the derivation lands DEGRADED (suspect turn → let the CLI answer)', async () => {
    // A degraded snapshot (corrupt bucket dropped) is refused over a healthy
    // last-good by applyContextUsage — without firing the probe the bar
    // would freeze at the last-good forever on a persistently-corrupt
    // backend.
    const { session } = makePumpSession([
      makeResult({
        usage: { input_tokens: 400, cache_creation_input_tokens: -5 },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 200000 } },
      }),
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).toHaveBeenCalledTimes(1)
  })

  it('does not fire the reconcile dep for an error result (the CLI context did not change)', async () => {
    // An error loop would otherwise spend one control request (and one 10s
    // timer) per failed turn; the next successful turn probes instead.
    const { session } = makePumpSession([
      {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        num_turns: 1,
        result: 'boom',
        total_cost_usd: 0,
        uuid: 'r-err',
      } as unknown as SDKMessage,
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).not.toHaveBeenCalled()
  })

  it('falls back to the unverifiable derivation when the provider has no getContextUsage (a live bar beats a frozen one)', async () => {
    // A third-party provider without the optional handle method can never be
    // probed — refusing the aggregate wire would leave the bar empty for the
    // session's whole life. Derive anyway (possibly inflated) instead.
    const { session } = makePumpSession([
      makeResult({
        usage: { input_tokens: 81551, cache_read_input_tokens: 913472, iterations: [] },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 1000000 } },
      }),
    ])
    delete (session.services.handle as { getContextUsage?: unknown }).getContextUsage
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    // The old fallback ran (bar live, possibly inflated) and no probe was
    // spent — there is nothing to probe with.
    expect(session.runtime.usage.lastContextUsage!.totalTokens).toBe(995023)
    expect(reconcileContextUsage).not.toHaveBeenCalled()
  })

  it('stamps firstTurnAtMs on the first non-empty result even when the derivation refuses the wire', async () => {
    // The cold-start anchor used to gate on derivation success — on the
    // aggregate wire the gate refuses every real result, which would silence
    // the spawn→first-response latency measurement for those sessions.
    const { session } = makePumpSession([
      realResultWith({ input_tokens: 1000, cache_read_input_tokens: 5000, iterations: [] }),
    ])
    await pump(session, makePumpDeps())

    expect(session.runtime.misc.firstTurnAtMs).toBeDefined()
  })

  it('does not fire the reconcile dep for an empty warm-up result', async () => {
    const { session } = makePumpSession([
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 0,
        result: '',
        total_cost_usd: 0,
        usage: { input_tokens: 1, iterations: [] },
        uuid: 'r-empty',
      } as unknown as SDKMessage,
    ])
    const reconcileContextUsage = vi.fn()
    await pump(session, makePumpDeps({ reconcileContextUsage }))

    expect(reconcileContextUsage).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Authoritative auto-compact facts (SdkAutoCompactFacts)
//
// The threshold the ContextBar renders used to be a local replica of a
// CLI-INTERNAL formula (window − min(maxOutput, 20000) − 13000) with nothing
// verifying it: if the CLI changed its buffer, the marker silently lied. The
// SDK does expose the real numbers on getContextUsage()'s response
// (autoCompactThreshold / isAutoCompactEnabled / rawMaxTokens), so we harvest
// them whenever that call happens and prefer them over the replica. These
// tests pin the parse, the model gating, and the fold-into-snapshot path.
// ---------------------------------------------------------------------------

describe('parseSdkAutoCompactFacts', () => {
  it('picks model / threshold / rawMaxTokens / enabled out of a response', () => {
    const facts = parseSdkAutoCompactFacts({
      model: 'claude-opus-4-7',
      totalTokens: 50000,
      maxTokens: 187000,
      rawMaxTokens: 200000,
      autoCompactThreshold: 164500,
      isAutoCompactEnabled: true,
      categories: [],
    })
    expect(facts).toEqual({
      model: 'claude-opus-4-7',
      threshold: 164500,
      rawMaxTokens: 200000,
      enabled: true,
    })
  })

  it('returns null without a usable model to gate the facts on', () => {
    expect(parseSdkAutoCompactFacts(null)).toBeNull()
    expect(parseSdkAutoCompactFacts('nope')).toBeNull()
    expect(parseSdkAutoCompactFacts({})).toBeNull()
    expect(parseSdkAutoCompactFacts({ model: '' })).toBeNull()
  })

  it('keeps the model when the optional numbers are missing or malformed', () => {
    // A backend that reports no threshold still gives us a usable
    // model + enabled pair; the threshold simply falls back to the formula.
    expect(parseSdkAutoCompactFacts({ model: 'm', isAutoCompactEnabled: false })).toEqual({
      model: 'm',
      enabled: false,
    })
    expect(
      parseSdkAutoCompactFacts({
        model: 'm',
        autoCompactThreshold: -1,
        rawMaxTokens: -1,
        isAutoCompactEnabled: 'yes',
      }),
    ).toEqual({ model: 'm' })
  })

  it('distinguishes a confirmed zero threshold from a missing threshold', () => {
    expect(parseSdkAutoCompactFacts({ model: 'm', autoCompactThreshold: 0 })).toEqual({
      model: 'm',
      threshold: 0,
    })
  })

  it('rounds fractional token counts', () => {
    expect(parseSdkAutoCompactFacts({ model: 'm', autoCompactThreshold: 164500.6, rawMaxTokens: 200000.4 })).toEqual({
      model: 'm',
      threshold: 164501,
      rawMaxTokens: 200000,
    })
  })
})

describe('liteContextUsageFromResult with authoritative facts', () => {
  const result = () =>
    makeResult({
      usage: { input_tokens: 50000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000, maxOutputTokens: 32000 } },
    })

  it("prefers the CLI's zero threshold over the locally derived one", () => {
    const facts: SdkAutoCompactFacts = { model: 'claude-opus-4-7', threshold: 0 }
    const out = liteContextUsageFromResult(result(), facts)
    expect(out!.autoCompactThreshold).toBe(0)
  })

  it("prefers the CLI's threshold over the locally derived one", () => {
    // Formula would say 200000 − 20000 − 13000 = 167000; the CLI says 164500.
    const facts: SdkAutoCompactFacts = { model: 'claude-opus-4-7', threshold: 164500 }
    const out = liteContextUsageFromResult(result(), facts)
    expect(out!.autoCompactThreshold).toBe(164500)
  })

  it('falls back to the formula when no facts are cached', () => {
    expect(liteContextUsageFromResult(result())!.autoCompactThreshold).toBe(167000)
  })

  it('derives the fallback threshold against the spawn-intent window (opts.windowOverride)', () => {
    // A 1M model spawned with Options.settings.autoCompactWindow = 200000
    // (the only channel the CLI honors). When facts are absent the fallback
    // must derive against the PINNED window, not the model window — otherwise
    // the marker sits at ~97% while the CLI compacts at ~83%.
    const msg = makeResult({
      usage: { input_tokens: 1000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 1000000 } },
    })
    expect(liteContextUsageFromResult(msg, undefined, { windowOverride: 200000 })!.autoCompactThreshold).toBe(167000)
  })

  it('keeps an authoritative facts threshold over the claude formula replica under a spawn pin', () => {
    // Shared authority rule: a facts threshold for the matching model always
    // wins over the claude formula replica — the replica is a fallback only.
    // The fixture is claude-shaped: native result frames carry no modelUsage,
    // so this function returns null for them and a native threshold reaches
    // the bar through the probe fold (applySdkAutoCompactFacts) into the same
    // facts cache read here. The facts value 120000 is what native's ratio
    // policy derives at pin 150000 (min(floor(150000×0.8), 150000−16384));
    // the claude replica against that same pin would say 150000 −
    // min(32000,20000) − 13000 = 117000. The fold keeps the authoritative
    // value even when the two policies disagree on the pin.
    const msg = makeResult({
      usage: { input_tokens: 1000 },
      modelUsage: { 'claude-opus-4-7': { contextWindow: 200000, maxOutputTokens: 32000 } },
    })
    const facts: SdkAutoCompactFacts = { model: 'claude-opus-4-7', threshold: 120000 }
    const out = liteContextUsageFromResult(msg, facts, { windowOverride: 150000 })
    expect(out!.autoCompactThreshold).toBe(120000)
    // The pin rides the marker, not the denominator: the bar keeps the model
    // window (the same convention the unpinned facts case pins above).
    expect(out!.maxTokens).toBe(200000)
  })

  it('ignores facts computed for a different model', () => {
    // A model switch (or a CLI-side fallback) changes the window, so the
    // cached number describes something that is no longer in play.
    const facts: SdkAutoCompactFacts = { model: 'claude-haiku-4-7', threshold: 90000 }
    expect(liteContextUsageFromResult(result(), facts)!.autoCompactThreshold).toBe(167000)
  })

  it('ignores facts that carry no threshold', () => {
    const facts: SdkAutoCompactFacts = { model: 'claude-opus-4-7', enabled: true }
    expect(liteContextUsageFromResult(result(), facts)!.autoCompactThreshold).toBe(167000)
  })

  it('leaves the bar denominator on the model window, not the resolved one', () => {
    // rawMaxTokens is recorded for diagnostics only: switching the bar's
    // reference frame to the CLI's resolved window would silently change every
    // percentage the user reads, so maxTokens/rawMaxTokens stay the model's.
    const facts: SdkAutoCompactFacts = { model: 'claude-opus-4-7', threshold: 164500, rawMaxTokens: 120000 }
    const out = liteContextUsageFromResult(result(), facts)
    expect(out!.maxTokens).toBe(200000)
    expect(out!.rawMaxTokens).toBe(200000)
  })

  it('carries autoCompactEnabled from matching facts', () => {
    // Three-state: true / false are CLI-authoritative; absent stays absent so
    // the bar never claims "off" from a formula-only reading.
    expect(
      liteContextUsageFromResult(result(), { model: 'claude-opus-4-7', enabled: true })!
        .autoCompactEnabled,
    ).toBe(true)
    expect(
      liteContextUsageFromResult(result(), { model: 'claude-opus-4-7', enabled: false })!
        .autoCompactEnabled,
    ).toBe(false)
  })

  it('omits autoCompactEnabled when facts do not report it, mismatch the model, or are missing', () => {
    expect(
      liteContextUsageFromResult(result(), { model: 'claude-opus-4-7', threshold: 164500 })!
        .autoCompactEnabled,
    ).toBeUndefined()
    expect(
      liteContextUsageFromResult(result(), { model: 'claude-haiku-4-7', enabled: false })!
        .autoCompactEnabled,
    ).toBeUndefined()
    expect(liteContextUsageFromResult(result())!.autoCompactEnabled).toBeUndefined()
  })

  it('carries autoCompactEnabled from the cached snapshot when facts cannot stamp it', () => {
    // A probe painted `off` (threshold-less response — fold records enabled
    // only). The next result must not wipe that back to unknown.
    const cached = { model: 'claude-opus-4-7', autoCompactEnabled: false }
    expect(
      liteContextUsageFromResult(result(), undefined, { cached })!.autoCompactEnabled,
    ).toBe(false)
    // Facts that know better win over the cached carry.
    expect(
      liteContextUsageFromResult(result(), { model: 'claude-opus-4-7', enabled: true }, { cached })!
        .autoCompactEnabled,
    ).toBe(true)
    // Mismatched-model facts fall back to the cached carry, not `undefined`.
    expect(
      liteContextUsageFromResult(result(), { model: 'claude-haiku-4-7', enabled: true }, { cached })!
        .autoCompactEnabled,
    ).toBe(false)
  })

  it('does not carry autoCompactEnabled across a model switch', () => {
    // cached describes model A's CLI config; the result is for model B. The
    // old model's on/off must not paint onto the new model's bar.
    const cached = { model: 'claude-haiku-4-7', autoCompactEnabled: false }
    expect(
      liteContextUsageFromResult(result(), undefined, { cached })!.autoCompactEnabled,
    ).toBeUndefined()
  })
})

describe('applySdkAutoCompactFacts', () => {
  const snapshot = (): LiteContextUsage => ({
    totalTokens: 50000,
    maxTokens: 200000,
    rawMaxTokens: 200000,
    percentage: 25,
    model: 'claude-opus-4-7',
    autoCompactThreshold: 167000,
    maxOutputTokens: 32000,
  })

  it('folds the CLI threshold into the cached snapshot and rebroadcasts', () => {
    const { session } = makePumpSession([])
    session.runtime.usage.lastContextUsage = snapshot()
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-opus-4-7', threshold: 164500, enabled: true })

    expect(session.runtime.usage.lastContextUsage!.autoCompactThreshold).toBe(164500)
    expect(pushes).toHaveLength(1)
    expect(pushes[0].autoCompactThreshold).toBe(164500)
    // Nothing else in the snapshot is disturbed.
    expect(pushes[0].totalTokens).toBe(50000)
    expect(pushes[0].maxTokens).toBe(200000)
  })

  it('lets a same-model zero threshold replace the previous positive facts and snapshot', () => {
    const { session } = makePumpSession([])
    session.runtime.usage.lastSdkAutoCompact = { model: 'claude-opus-4-7', threshold: 164500, enabled: true }
    session.runtime.usage.lastContextUsage = { ...snapshot(), autoCompactThreshold: 164500 }
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-opus-4-7', threshold: 0 })

    expect(session.runtime.usage.lastSdkAutoCompact).toEqual({ model: 'claude-opus-4-7', threshold: 0, enabled: true })
    expect(session.runtime.usage.lastContextUsage!.autoCompactThreshold).toBe(0)
    expect(pushes).toHaveLength(1)
    expect(pushes[0].autoCompactThreshold).toBe(0)
  })

  it('caches the facts even with no snapshot yet, so the next turn uses them', () => {
    const { session } = makePumpSession([])
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-opus-4-7', threshold: 164500 })

    expect(session.runtime.usage.lastSdkAutoCompact).toEqual({ model: 'claude-opus-4-7', threshold: 164500 })
    expect(pushes).toHaveLength(0)
  })

  it('does not broadcast when the CLI agrees with what we already show', () => {
    const { session } = makePumpSession([])
    session.runtime.usage.lastContextUsage = snapshot()
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-opus-4-7', threshold: 167000 })

    expect(pushes).toHaveLength(0)
  })

  it('folds autoCompactEnabled into the snapshot even when the threshold is unchanged', () => {
    // enabled flips without moving the threshold — the bar must still switch
    // to the "off" state and every live tab needs the push.
    const { session } = makePumpSession([])
    session.runtime.usage.lastContextUsage = snapshot()
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-opus-4-7', threshold: 167000, enabled: false })

    expect(session.runtime.usage.lastContextUsage!.autoCompactEnabled).toBe(false)
    expect(pushes).toHaveLength(1)
    expect(pushes[0].autoCompactEnabled).toBe(false)
    expect(pushes[0].autoCompactThreshold).toBe(167000)
  })

  it('stamps enabled-only facts without clobbering a real threshold to the formula', () => {
    // Threshold-less response (the disabled shape). Folding it must record
    // `off` and KEEP the CLI's real threshold — resolving the formula here
    // would overwrite a real number with the local replica. The facts CACHE
    // must also keep the threshold, or the next result resolves the formula.
    const { session } = makePumpSession([])
    session.runtime.usage.lastSdkAutoCompact = { model: 'claude-opus-4-7', threshold: 164500, enabled: true }
    session.runtime.usage.lastContextUsage = { ...snapshot(), autoCompactThreshold: 164500 }
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-opus-4-7', enabled: false })

    expect(session.runtime.usage.lastContextUsage!.autoCompactThreshold).toBe(164500)
    expect(session.runtime.usage.lastContextUsage!.autoCompactEnabled).toBe(false)
    expect(session.runtime.usage.lastSdkAutoCompact).toEqual({
      model: 'claude-opus-4-7',
      threshold: 164500,
      enabled: false,
    })
    expect(pushes).toHaveLength(1)
    expect(pushes[0].autoCompactThreshold).toBe(164500)
    expect(pushes[0].autoCompactEnabled).toBe(false)
  })

  it('caches but does not apply facts for a different model', () => {
    const { session } = makePumpSession([])
    session.runtime.usage.lastContextUsage = snapshot()
    const pushes: LiteContextUsage[] = []
    addContextSubscriber(session, pushes)

    applySdkAutoCompactFacts(session, { model: 'claude-haiku-4-7', threshold: 90000 })

    expect(session.runtime.usage.lastContextUsage!.autoCompactThreshold).toBe(167000)
    expect(pushes).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// pump: thinking_tokens / tool_progress / refusal-fallback system frames
//
// thinking_tokens is a transient live-only progress signal (thinking-block
// token estimate): forwarded to live subscribers, never stored in the ring
// (a long thinking phase emits one frame per delta — ring slots are for
// durable content) and never replayed. tool_progress is a per-tool liveness
// ping nothing renders — dropped entirely. permission_denied /
// informational / model_refusal_fallback are DURABLE: ring + broadcast, so
// they render and (for the fallback) drive client-side eviction of the
// refused leg's retracted uuids.
// ---------------------------------------------------------------------------

describe('pump: thinking_tokens + tool_progress + refusal frames', () => {
  it('forwards thinking_tokens live-only: broadcast but never ring', async () => {
    const { session, broadcasts } = makePumpSession([
      sysFrame('thinking_tokens', { estimated_tokens: 4200, estimated_tokens_delta: 120 }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual([
      'thinking_tokens',
      'success',
    ])
    // Live-only: the ring holds just the result.
    expect(session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
  })

  it('drops tool_progress entirely: no broadcast, no ring slot', async () => {
    const { session, broadcasts } = makePumpSession([
      { type: 'tool_progress', tool_use_id: 'tu1', tool_name: 'Bash', elapsed_time_seconds: 3 } as unknown as SDKMessage,
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
    expect(session.runtime.transcript.history).toHaveLength(1)
  })

  it('rings + broadcasts tool_use_summary (compact recap line)', async () => {
    const { session, broadcasts } = makePumpSession([
      { type: 'tool_use_summary', summary: 'ran 3 searches', preceding_tool_use_ids: ['a', 'b'] } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps())
    expect(broadcasts.map((m) => (m as { type?: string }).type)).toEqual(['tool_use_summary'])
    expect(session.runtime.transcript.history).toHaveLength(1)
  })

  it('rings + broadcasts permission_denied / informational / model_refusal_fallback with top-level payloads intact', async () => {
    const frames: SDKMessage[] = [
      sysFrame('permission_denied', {
        tool_name: 'Bash', tool_use_id: 'tu1', decision_reason_type: 'rule',
        decision_reason: 'denied by settings', message: 'Bash is not allowed',
      }),
      sysFrame('informational', { content: 'hook blocked the prompt', level: 'warning' }),
      sysFrame('model_refusal_fallback', {
        trigger: 'refusal', direction: 'retry',
        original_model: 'claude-opus-5', fallback_model: 'claude-sonnet-5',
        retracted_message_uuids: ['u1', 'u2'], content: 'refused; retrying',
      }),
    ]
    const { session, broadcasts } = makePumpSession(frames)
    await pump(session, makePumpDeps())
    // All three broadcast in order...
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual([
      'permission_denied',
      'informational',
      'model_refusal_fallback',
    ])
    // ...and all three are durable ring content (replay + disk parity).
    expect(session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)).toEqual([
      'permission_denied',
      'informational',
      'model_refusal_fallback',
    ])
    // The frames pass through UNMUTATED — the top-level payloads the client
    // renders/evicts on ride along verbatim.
    expect(session.runtime.transcript.history[2]).toMatchObject({
      retracted_message_uuids: ['u1', 'u2'],
      original_model: 'claude-opus-5',
      fallback_model: 'claude-sonnet-5',
    })
  })
})

// ---------------------------------------------------------------------------
// pump: CLI notification frames (SDK system/notification)
//
// These are transient UI signals ("waiting for your input", idle nudges) —
// NOT transcript content. The pump narrows them, hands the payload to the
// manager (which mirrors it onto the global WS channel), and early-continues:
// no ring slot, no message-channel broadcast. Malformed frames (missing
// text/priority) are dropped with a warn rather than forwarded.
// ---------------------------------------------------------------------------

describe('pump: cli notification frames', () => {
  it('narrows a notification frame, fires the dep, and skips ring + broadcast', async () => {
    const { session, broadcasts } = makePumpSession([
      sysFrame('notification', {
        key: 'idle',
        text: 'Claude is waiting for your input',
        priority: 'medium',
        timeout_ms: 5000,
      }),
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    const onCliNotification = vi.fn()
    await pump(session, makePumpDeps({ onCliNotification }))

    expect(onCliNotification).toHaveBeenCalledTimes(1)
    expect(onCliNotification).toHaveBeenCalledWith('s-pump', {
      key: 'idle',
      text: 'Claude is waiting for your input',
      priority: 'medium',
      timeoutMs: 5000,
    })
    // Ephemeral: only the result entered the ring / message broadcast.
    const ringSubtypes = session.runtime.transcript.history.map((m) => (m as { subtype?: string }).subtype)
    expect(ringSubtypes).toEqual(['success'])
    expect(broadcasts.map((m) => (m as { subtype?: string }).subtype)).toEqual(['success'])
  })

  it('drops a malformed notification frame (no text) without firing the dep', async () => {
    const { session } = makePumpSession([
      sysFrame('notification', { priority: 'high' }),
    ])
    const onCliNotification = vi.fn()
    await pump(session, makePumpDeps({ onCliNotification }))
    expect(onCliNotification).not.toHaveBeenCalled()
    expect(session.runtime.transcript.history).toHaveLength(0)
  })

  it('drops a notification frame with an unknown priority', async () => {
    const { session } = makePumpSession([
      sysFrame('notification', { text: 'hi', priority: 'urgent' }),
    ])
    const onCliNotification = vi.fn()
    await pump(session, makePumpDeps({ onCliNotification }))
    expect(onCliNotification).not.toHaveBeenCalled()
    expect(session.runtime.transcript.history).toHaveLength(0)
  })
})

describe('pump: broadcasts to plugin subscribers', () => {
  it('sends broadcastable messages to both regular and plugin subscribers', async () => {
    const testMessage = sysFrame('task_notification', { task_id: 't1', status: 'completed' })
    const { session, broadcasts, pluginBroadcasts } = makePumpSession([
      testMessage,
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage
    ])
    await pump(session, makePumpDeps())

    expect(broadcasts).toHaveLength(2)
    expect(broadcasts[0]).toMatchObject(testMessage)
    expect((broadcasts[1] as { subtype?: string }).subtype).toBe('success')

    expect(pluginBroadcasts).toHaveLength(2)
    expect(pluginBroadcasts[0]).toMatchObject(testMessage)
    expect((pluginBroadcasts[1] as { subtype?: string }).subtype).toBe('success')
  })

  it('does not send non-broadcastable messages to plugin subscribers', async () => {
    const nonBroadcastMessage = sysFrame('task_progress', { task_id: 't1' })
    const { session, broadcasts, pluginBroadcasts } = makePumpSession([
      nonBroadcastMessage,
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage
    ])
    await pump(session, makePumpDeps())

    expect(broadcasts).toHaveLength(1)
    expect((broadcasts[0] as { subtype?: string }).subtype).toBe('success')
    expect(pluginBroadcasts).toHaveLength(1)
    expect((pluginBroadcasts[0] as { subtype?: string }).subtype).toBe('success')
  })
})

// ---------------------------------------------------------------------------
// pump: onTaskListChanged (tasklist snapshot re-derive triggers)
//
// The pump remembers TaskCreate/TaskUpdate tool_use ids off assistant frames
// and fires onTaskListChanged when the matching tool_result lands (the fold
// can only parse the server-assigned `#N` once the result text exists), plus
// once per genuine top-level user message (the snapshot's precomputed stale
// flags are relative to the last human input). tool_result frames that don't
// answer a Task* call must NOT fire — a full re-derive per Bash result would
// be pure waste.
// ---------------------------------------------------------------------------

describe('pump: onTaskListChanged', () => {
  const taskToolUse = (id: string, name: 'TaskCreate' | 'TaskUpdate', input: Record<string, unknown>): SDKMessage =>
    ({
      type: 'assistant',
      parent_tool_use_id: null,
      uuid: `a-${id}`,
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    }) as unknown as SDKMessage
  const create = (id: string, subject: string) => taskToolUse(id, 'TaskCreate', { subject })
  const update = (toolUseId: string, input: Record<string, unknown>) => taskToolUse(toolUseId, 'TaskUpdate', input)
  const toolResult = (toolUseId: string, content: string): SDKMessage =>
    userMsg([{ type: 'tool_result', tool_use_id: toolUseId, content }])

  it('fires onTaskListChanged when a Task* tool_result lands', async () => {
    const onTaskListChanged = vi.fn()
    const { session } = makePumpSession([
      create('c1', 'x'),
      toolResult('c1', 'Task #1 created successfully: x'),
    ])
    await pump(session, makePumpDeps({ onTaskListChanged }))

    expect(onTaskListChanged).toHaveBeenCalledWith(session.meta.id) // TaskCreate 结果落地
  })

  it('fires onTaskListChanged when a TaskUpdate(deleted) result lands (tombstone broadcast)', async () => {
    const onTaskListChanged = vi.fn()
    const { session } = makePumpSession([
      update('u-1', { taskId: '1', status: 'deleted' }),
      toolResult('u-1', 'Task #1 deleted'),
    ])
    await pump(session, makePumpDeps({ onTaskListChanged }))

    expect(onTaskListChanged).toHaveBeenCalledWith(session.meta.id)
  })

  it('keeps a compact summary out of the top-level user echo drop', async () => {
    const summary = {
      ...userMsg('This session is being continued from a previous conversation.'),
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
    } as unknown as SDKMessage
    const { session, broadcasts } = makePumpSession([summary])
    await pump(session, makePumpDeps())

    expect(session.runtime.transcript.history).toContain(summary)
    expect(broadcasts).toContain(summary)
  })

  it('does not duplicate an app-generated seed when its SDK echo arrives', async () => {
    const summary = {
      ...userMsg('HAND-OFF SUMMARY'),
      isSynthetic: true,
      isCompactSummary: true,
    } as unknown as SDKMessage
    const { session, broadcasts } = makePumpSession([summary])
    session.runtime.transcript.history.push(summary)
    await pump(session, makePumpDeps())

    expect(session.runtime.transcript.history).toHaveLength(1)
    expect(broadcasts).not.toContain(summary)
  })

  it('deduplicates an app-seed echo after the SDK normalizes its text to content blocks', async () => {
    const seed = {
      ...userMsg('HAND-OFF SUMMARY'),
      isSynthetic: true,
      isCompactSummary: true,
    } as unknown as SDKMessage
    const echo = {
      ...userMsg([{ type: 'text', text: 'HAND-OFF SUMMARY' }]),
      uuid: 'sdk-echo-2',
      isSynthetic: true,
      isCompactSummary: true,
    } as unknown as SDKMessage
    const { session, broadcasts } = makePumpSession([echo])
    session.runtime.transcript.history.push(seed)
    await pump(session, makePumpDeps())

    expect(session.runtime.transcript.history).toHaveLength(1)
    expect(broadcasts).not.toContain(echo)
  })

  it('does not discard a distinct native compaction summary with the same text', async () => {
    const appSeed = {
      ...userMsg('SUMMARY'),
      isSynthetic: true,
      isCompactSummary: true,
    } as unknown as SDKMessage
    const nativeSummary = { ...appSeed, uuid: 'native-summary-2', isSynthetic: undefined } as unknown as SDKMessage
    const { session, broadcasts } = makePumpSession([nativeSummary])
    session.runtime.transcript.history.push(appSeed)
    await pump(session, makePumpDeps())

    expect(session.runtime.transcript.history).toHaveLength(2)
    expect(broadcasts).toContain(nativeSummary)
  })

  it('fires onTaskListChanged when a genuine user echo lands (stale-boundary refresh)', async () => {
    const onTaskListChanged = vi.fn()
    const { session } = makePumpSession([
      // Null-parent text-only user frame → the echo-drop branch (which is
      // exactly the "genuine top-level user message landed" discriminator).
      userMsg([{ type: 'text', text: 'hello' }]),
    ])
    await pump(session, makePumpDeps({ onTaskListChanged }))

    expect(onTaskListChanged).toHaveBeenCalledWith(session.meta.id)
  })

  it('does NOT fire for a tool_result-carrying user frame alone', async () => {
    const onTaskListChanged = vi.fn()
    const { session } = makePumpSession([
      toolResult('t1', 'ok'), // no preceding Task* tool_use
    ])
    await pump(session, makePumpDeps({ onTaskListChanged }))

    expect(onTaskListChanged).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// model_refusal_fallback retraction (transcript seq refactor, Task 5)
//
// The CLI retracts the already-streamed refused leg by uuid
// (retracted_message_uuids). The pump's only job is to narrow the list and
// hand it to the manager's eviction hook (seq-store tombstoning +
// messages-evicted broadcast live there).
// ---------------------------------------------------------------------------
describe('pump: model_refusal_fallback retraction hook', () => {
  it('hands narrowed retracted_message_uuids to onTranscriptEvict', async () => {
    const onTranscriptEvict = vi.fn()
    const { session } = makePumpSession([
      sysFrame('model_refusal_fallback', { retracted_message_uuids: ['u1', 'u2', 42, null] }),
    ])
    await pump(session, makePumpDeps({ onTranscriptEvict }))

    expect(onTranscriptEvict).toHaveBeenCalledTimes(1)
    expect(onTranscriptEvict).toHaveBeenCalledWith(session.meta.id, ['u1', 'u2'])
  })

  it('does not fire without a retraction list; a thrower dep does not kill the pump', async () => {
    const onTranscriptEvict = vi.fn()
    const { session } = makePumpSession([
      sysFrame('model_refusal_fallback'),
      sysFrame('model_refusal_fallback', { retracted_message_uuids: 'not-an-array' }),
    ])
    await pump(session, makePumpDeps({ onTranscriptEvict }))
    expect(onTranscriptEvict).not.toHaveBeenCalled()

    const { session: s2 } = makePumpSession([
      sysFrame('model_refusal_fallback', { retracted_message_uuids: ['u1'] }),
    ])
    await pump(s2, makePumpDeps({ onTranscriptEvict: () => { throw new Error('boom') } }))
  })
})

describe('pump: session stats refresh trigger', () => {
  const streamEvent = {
    type: 'stream_event', uuid: 'se-1', parent_tool_use_id: null,
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } },
  } as unknown as SDKMessage
  const assistant = {
    type: 'assistant', uuid: 'a-1', parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
  } as unknown as SDKMessage
  const toolResult = {
    type: 'user', uuid: 'u-1', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] },
  } as unknown as SDKMessage
  const plainUser = {
    type: 'user', uuid: 'u-2', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  } as unknown as SDKMessage
  const result = { type: 'result', subtype: 'success', uuid: 'r-1', is_error: false, num_turns: 1 } as unknown as SDKMessage

  it('refreshes on assistant, tool-result user, and result frames only', async () => {
    const refreshSessionStats = vi.fn()
    const { session } = makePumpSession([streamEvent, assistant, toolResult, plainUser, result])
    await pump(session, makePumpDeps({ refreshSessionStats }))
    expect(refreshSessionStats).toHaveBeenCalledTimes(3)
    expect(refreshSessionStats.mock.calls.every((call) => call[0] === 's-pump')).toBe(true)
  })

  it('a throwing refresh dep does not kill the pump', async () => {
    const { session, broadcasts } = makePumpSession([
      { type: 'result', subtype: 'success', uuid: 'r1' } as unknown as SDKMessage,
    ])
    await pump(session, makePumpDeps({ refreshSessionStats: () => { throw new Error('boom') } }))
    expect(broadcasts.length).toBeGreaterThan(0)
  })
})
