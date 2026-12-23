import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import type { Session } from './session-types.js'
import { makeSessionRuntime } from './__test-utils__/session.js'
import type { TaskRecordUi } from '../shared/tasks.js'
import {
  applyBackgroundTasksChanged,
  applyTaskEvent,
  applyTaskNotificationInjection,
  applyTaskToolResults,
  reconcileTasksFromStopHook,
  settleTasksOnProcessExit,
  taskNotificationWithOutput,
} from './session-task-events.js'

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
// applyTaskToolResults / taskNotificationWithOutput
// ---------------------------------------------------------------------------

describe('applyTaskToolResults', () => {
  const taskRec = (over: Partial<TaskRecordUi> & { taskId: string }): TaskRecordUi => ({
    description: 'work', status: 'running', updatedAt: 1, ...over,
  })

  it('joins a foreground shell tool_result to its task record and broadcasts', () => {
    const { session, snapshots } = makeTaskSession()
    session.runtime.tasks.tasks.set('shell-1', taskRec({ taskId: 'shell-1', taskType: 'shell', toolUseId: 'tu-1' }))
    const msg = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'hello from shell' }],
      },
    } as unknown as SDKMessage
    expect(applyTaskToolResults(session, msg)).toBe(true)
    expect(session.runtime.tasks.tasks.get('shell-1')?.result).toBe('hello from shell')
    expect(snapshots).toHaveLength(1)
  })

  it('skips backgrounded shell records and launch acknowledgements', () => {
    const { session, snapshots } = makeTaskSession()
    session.runtime.tasks.tasks.set('shell-bg', taskRec({
      taskId: 'shell-bg', taskType: 'shell', toolUseId: 'tu-bg', isBackgrounded: true,
    }))
    session.runtime.tasks.tasks.set('shell-ack', taskRec({ taskId: 'shell-ack', taskType: 'shell', toolUseId: 'tu-ack' }))
    const bg = {
      type: 'user',
      tool_use_result: { backgroundTaskId: 'shell-ack' },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-ack', content: 'ack body' }],
      },
    } as unknown as SDKMessage
    expect(applyTaskToolResults(session, bg)).toBe(false)
    expect(session.runtime.tasks.tasks.get('shell-bg')?.result).toBeUndefined()
    expect(session.runtime.tasks.tasks.get('shell-ack')?.result).toBeUndefined()
    expect(snapshots).toHaveLength(0)
  })
})

describe('taskNotificationWithOutput', () => {
  it('reads a non-empty output_file into a clone without mutating the frame', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crw-task-output-'))
    try {
      const file = join(dir, 'out.txt')
      await writeFile(file, 'FILE OUTPUT', 'utf8')
      const { session } = makeTaskSession()
      const msg = { type: 'system', subtype: 'task_notification', task_id: 't1', output_file: file } as unknown as SDKMessage
      const hydrated = await taskNotificationWithOutput(session, msg)
      expect(hydrated).not.toBe(msg)
      expect((hydrated as { result?: unknown }).result).toBe('FILE OUTPUT')
      expect((msg as { result?: unknown }).result).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns the original frame when inline result exists or the file is unreadable', async () => {
    const { session } = makeTaskSession()
    const inline = { type: 'system', subtype: 'task_notification', task_id: 't1', result: 'INLINE', output_file: '/nope' } as unknown as SDKMessage
    expect(await taskNotificationWithOutput(session, inline)).toBe(inline)
    const missing = { type: 'system', subtype: 'task_notification', task_id: 't1', output_file: join(tmpdir(), 'crw-missing-task-output-file') } as unknown as SDKMessage
    expect(await taskNotificationWithOutput(session, missing)).toBe(missing)
  })
})
