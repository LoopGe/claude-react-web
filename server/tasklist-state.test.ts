import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeSessionLog } from './providers/native/session-log/log.js'
import { nativeHistoryCache } from './providers/native/session-log/cache.js'
import { nativeSessionLogPath } from './providers/native/session-log/paths.js'
import { deriveTaskListFromLines, deriveTaskListForSession } from './tasklist-state.js'

function assistant(blocks: unknown[]): Record<string, unknown> {
  return { type: 'assistant', message: { content: blocks } }
}
function toolResult(toolUseId: string, text: string): Record<string, unknown> {
  return { type: 'user', message: { content: [toolResultBlock(toolUseId, text)] } }
}
function toolResultBlock(toolUseId: string, text: string): Record<string, unknown> {
  return { type: 'tool_result', tool_use_id: toolUseId, content: text }
}
function humanInput(text: string): Record<string, unknown> {
  return { type: 'user', message: { content: [{ type: 'text', text }] } }
}
const create = (id: string, subject: string) => ({ type: 'tool_use', id, name: 'TaskCreate', input: { subject } })
const update = (taskId: string, input: Record<string, unknown>) => ({ type: 'tool_use', id: `u-${taskId}`, name: 'TaskUpdate', input: { taskId, ...input } })

describe('deriveTaskListFromLines (pure)', () => {
  it('derives subjects + rev from a create→result→update chain', () => {
    const lines = [
      humanInput('do it'),
      assistant([create('c1', 'Deploy service')]),
      toolResult('c1', 'Task #3 created successfully: Deploy service'),
      assistant([update('3', { status: 'in_progress' })]),
    ]
    const snap = deriveTaskListFromLines(lines)
    expect(snap.rev).toBe(2)
    expect(snap.tasks).toEqual([
      { id: '3', subject: 'Deploy service', status: 'in_progress', stale: false },
    ])
  })

  it('flags resolved tasks last touched BEFORE the last genuine user input as stale', () => {
    const lines = [
      humanInput('first request'),
      assistant([create('c1', 'old task')]),
      toolResult('c1', 'Task #1 created successfully: old task'),
      assistant([update('1', { status: 'completed' })]),
      humanInput('second request'), // boundary — after the completion
    ]
    const snap = deriveTaskListFromLines(lines)
    expect(snap.tasks[0]!.stale).toBe(true)
  })

  it('a synthetic skill-injection frame after the last real prompt does NOT move the boundary', () => {
    const lines = [
      humanInput('first request'),
      assistant([create('c1', 'current task')]),
      toolResult('c1', 'Task #1 created successfully: current task'),
      humanInput('second request'), // the true boundary
      assistant([update('1', { status: 'completed' })]), // touched in the current turn
      { type: 'user', isSynthetic: true, message: { content: [{ type: 'text', text: 'Base directory for this skill: /tmp/s' }] } },
    ]
    // If the synthetic frame became the boundary, the completion would read stale.
    expect(deriveTaskListFromLines(lines).tasks[0]!.stale).toBe(false)
  })

  it('a task touched in the current turn (at/after the boundary) is NOT stale', () => {
    const lines = [
      humanInput('request'),
      assistant([create('c1', 'current')]),
      toolResult('c1', 'Task #1 created successfully: current'),
      assistant([update('1', { status: 'completed' })]),
    ]
    expect(deriveTaskListFromLines(lines).tasks[0]!.stale).toBe(false)
  })

  it('synthetic user frames do NOT move the boundary (task-notification / tool_result / sidechain)', () => {
    const notification = {
      type: 'user',
      message: { content: [{ type: 'text', text: '<task-notification>bg done</task-notification>' }] },
    }
    const lines = [
      humanInput('request'),
      assistant([create('c1', 't')]),
      toolResult('c1', 'Task #1 created successfully: t'),
      assistant([update('1', { status: 'completed' })]),
      // Any of these three judged genuine would move the boundary past the
      // completion and flip stale to true — so stale:false is what pins the
      // invariant. (The brief's original `.toBe(true)` asserted the opposite
      // of this test's name; see task-2-report.md deviations.)
      notification,
      toolResult('zzz', 'late tool result'),
      { type: 'user', parent_tool_use_id: 'side', message: { content: [{ type: 'text', text: 'sidechain' }] } },
    ]
    expect(deriveTaskListFromLines(lines).tasks[0]!.stale).toBe(false)
  })

  it('a DISK sidechain user line (isSidechain, no parent field) does NOT move the boundary either', () => {
    // Subagent-transcript disk lines carry isSidechain:true but NO
    // parent_tool_use_id — that field only exists on live wire frames. When
    // subagent lines are merged into the fold, their prompt lines must not
    // be mistaken for human input or the stale boundary jumps forward.
    const lines = [
      humanInput('request'),
      assistant([create('c1', 't')]),
      toolResult('c1', 'Task #1 created successfully: t'),
      assistant([update('1', { status: 'completed' })]),
      { type: 'user', isSidechain: true, message: { content: [{ type: 'text', text: 'You are implementing Task 1' }] } },
    ]
    expect(deriveTaskListFromLines(lines).tasks[0]!.stale).toBe(false)
  })

  it('update-only transcript yields the server-side stub subject (create genuinely absent)', () => {
    const lines = [assistant([update('9', { status: 'in_progress' })])]
    const snap = deriveTaskListFromLines(lines)
    expect(snap.rev).toBe(1)
    expect(snap.tasks[0]).toEqual({ id: '9', subject: 'Task #9', status: 'in_progress', stale: false })
  })

  it('deleted tasks are absent; provisional creates (no result yet) are absent', () => {
    const lines = [
      assistant([create('c1', 'gone')]),
      toolResult('c1', 'Task #2 created successfully: gone'),
      assistant([update('2', { status: 'deleted' })]),
      assistant([create('c2', 'inflight')]), // result never lands
    ]
    expect(deriveTaskListFromLines(lines)).toEqual({ rev: 3, tasks: [] })
  })

  it('empty / eventless transcript → { rev: 0, tasks: [] }', () => {
    expect(deriveTaskListFromLines([])).toEqual({ rev: 0, tasks: [] })
    expect(deriveTaskListFromLines([assistant([{ type: 'text', text: 'hi' }])])).toEqual({ rev: 0, tasks: [] })
  })
})

describe('deriveTaskListForSession native source (neutral v3 log)', () => {
  // Native sessions keep their transcript in <stateDir>/native-sessions/<id>/
  // session.v1.jsonl (neutral v3 events), NOT the CLI JSONL — the derive must
  // read it through the existing host read cache (events → SDK RawLines via
  // the adapter seam) and fold with the SAME deriveTaskListFromLines. Every
  // fixture here is written and CLOSED before deriving: the snapshot path
  // needs no live session (dormant parity).
  let dir: string
  const sid = '44444444-4444-4444-8444-444444444444'
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tasklist-native-'))
  })
  afterEach(async () => {
    nativeHistoryCache.invalidate(sid)
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  let ts = 0
  const stamp = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, ts++)).toISOString()
  beforeEach(() => { ts = 0 })

  function userEvent(content: unknown[], parent: string | null = null) {
    return {
      type: 'user' as const, uuid: `u-${ts}`, session_id: sid,
      parent_tool_use_id: parent, timestamp: stamp(),
      message: { role: 'user' as const, content },
    }
  }
  function assistantEvent(blocks: unknown[], parent: string | null = null) {
    return {
      type: 'assistant' as const, uuid: `a-${ts}`, session_id: sid,
      parent_tool_use_id: parent, timestamp: stamp(),
      message: { role: 'assistant' as const, content: blocks },
    }
  }
  const human = (text: string) => userEvent([{ type: 'text', text }])
  const createResult = (toolUseId: string, text: string) => userEvent([toolResultBlock(toolUseId, text)])

  async function writeLog(events: Parameters<NativeSessionLog['append']>[0][]): Promise<void> {
    const log = NativeSessionLog.open({ stateDir: dir, id: sid, cwd: '/repo', resume: false })
    for (const e of events) log.append(e)
    await log.flush()
    await log.close()
  }

  it('derives id/subject/status from a create→result→update chain (id parsed from result text)', async () => {
    await writeLog([
      human('do it'),
      assistantEvent([create('c1', 'Deploy service')]),
      createResult('c1', 'Task #3 created successfully: Deploy service'),
      assistantEvent([update('3', { status: 'in_progress' })]),
    ])
    const snap = await deriveTaskListForSession(sid, { stateDir: dir })
    expect(snap).toEqual({
      rev: 2,
      tasks: [{ id: '3', subject: 'Deploy service', status: 'in_progress', stale: false }],
    })
  })

  it('computes the stale boundary from genuine human inputs only', async () => {
    await writeLog([
      human('first request'),
      assistantEvent([create('c1', 'old task')]),
      createResult('c1', 'Task #1 created successfully: old task'),
      assistantEvent([update('1', { status: 'completed' })]),
      human('second request'), // boundary — after the completion
      assistantEvent([create('c2', 'current task')]),
      createResult('c2', 'Task #2 created successfully: current task'),
      assistantEvent([update('2', { status: 'completed' })]), // touched in the current turn
    ])
    const snap = await deriveTaskListForSession(sid, { stateDir: dir })
    expect(snap.rev).toBe(4)
    expect(snap.tasks).toEqual([
      { id: '1', subject: 'old task', status: 'completed', stale: true },
      { id: '2', subject: 'current task', status: 'completed', stale: false },
    ])
  })

  it('folds sidechain Task* events; a sidechain prompt does NOT move the boundary', async () => {
    // Native sidechain frames live in the SAME log (parent_tool_use_id set) —
    // the read cache keeps them, so the fold sees the subagent's completion
    // without a second file. The subagent's prompt is not the user moving on.
    await writeLog([
      human('do it'),
      assistantEvent([create('c1', 'A')]),
      createResult('c1', 'Task #1 created successfully: A'),
      assistantEvent([update('1', { status: 'in_progress' })]),
      userEvent([{ type: 'text', text: 'You are implementing Task 1' }], 'agent-tool'),
      assistantEvent([update('1', { status: 'completed' })], 'agent-tool'),
    ])
    const snap = await deriveTaskListForSession(sid, { stateDir: dir })
    expect(snap.rev).toBe(3)
    expect(snap.tasks).toEqual([
      { id: '1', subject: 'A', status: 'completed', stale: false },
    ])
  })

  it('matches deriveTaskListFromLines over the projected SDK lines', async () => {
    await writeLog([
      human('do it'),
      assistantEvent([create('c1', 'Deploy')]),
      createResult('c1', 'Task #7 created successfully: Deploy'),
      assistantEvent([update('7', { status: 'in_progress', activeForm: 'Deploying' })]),
      human('next'),
    ])
    const loaded = await nativeHistoryCache.load(dir, sid)
    expect(loaded).not.toBeNull()
    const snap = await deriveTaskListForSession(sid, { stateDir: dir })
    expect(snap).toEqual(deriveTaskListFromLines(loaded!.lines))
  })

  it('a missing native log degrades to empty (no CLI fallback)', async () => {
    expect(await deriveTaskListForSession(sid, { stateDir: dir })).toEqual({ rev: 0, tasks: [] })
  })

  it('a corrupt native log degrades to empty (contained failure)', async () => {
    const p = nativeSessionLogPath(dir, sid)
    await mkdir(join(dir, 'native-sessions', sid), { recursive: true })
    await writeFile(p, 'this is not a session log\n')
    expect(await deriveTaskListForSession(sid, { stateDir: dir })).toEqual({ rev: 0, tasks: [] })
  })

  it('no native source yields the empty snapshot', async () => {
    expect(await deriveTaskListForSession(sid)).toEqual({ rev: 0, tasks: [] })
  })
})
