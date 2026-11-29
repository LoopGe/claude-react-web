// server/providers/native/task-manager.test.ts
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_TERMINAL_TASKS } from '../../../shared/tasks.js'
import { TaskOutputStore } from '../../task-output-store.js'
import { taskNotificationFrame, taskStartedFrame } from '../native-frames.js'
import { projectNativeEventToSdk } from '../native-host-frame-adapter.js'
import type { OperationalFrame } from './vocabulary/live-frame.js'
import { genericLaunchAcknowledgement, NativeTaskManager, taskNotificationXml, type NativeTaskMetadata, type TaskNotificationFacts } from './task-manager.js'
import {
  classifyTaskNotificationInjection,
  isTaskNotificationUserMessage,
  parseTaskNotificationInjection,
} from '../../../shared/user-frames.js'
import type { ToolOutcome } from './tools/types.js'

type TaskStarted = Extract<OperationalFrame, { type: 'task/started' }>
type TaskNotification = Extract<OperationalFrame, { type: 'task/notification' }>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function metadata(toolUseId: string, taskType: NativeTaskMetadata['taskType'] = 'shell'): NativeTaskMetadata {
  return { toolUseId, taskType, description: `description for ${toolUseId}` }
}

function setup() {
  const frames: OperationalFrame[] = []
  const manager = new NativeTaskManager((frame) => frames.push(frame))
  return { manager, frames }
}

function notifications(frames: OperationalFrame[]): TaskNotification[] {
  return frames.filter((frame): frame is TaskNotification => frame.type === 'task/notification')
}

function started(frames: OperationalFrame[]): TaskStarted[] {
  return frames.filter((frame): frame is TaskStarted => frame.type === 'task/started')
}

describe('NativeTaskManager', () => {
  it('returns a real foreground outcome without emitting task frames', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const parent = new AbortController()

    const waiting = manager.runForeground(metadata('tu-foreground'), () => execution.promise, parent.signal)
    execution.resolve({ text: 'real foreground output' })

    await expect(waiting).resolves.toEqual({ text: 'real foreground output' })
    expect(frames).toEqual([])
  })

  it('foreground subagent emits task/started at launch and task/notification at settle', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = {
      toolUseId: 'tu-fg-agent', taskType: 'subagent', description: 'research', subagentType: 'Explore',
    }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)

    // The launch frame fires synchronously at registration, before execution settles.
    expect(started(frames)).toHaveLength(1)
    expect(started(frames)[0]).toMatchObject({
      type: 'task/started',
      taskId: 'tu-fg-agent',
      toolUseId: 'tu-fg-agent',
      taskType: 'local_agent',
      description: 'research',
      subagentType: 'Explore',
      isBackgrounded: false,
    })
    expect(typeof started(frames)[0].time).toBe('number')
    expect(notifications(frames)).toHaveLength(0)

    execution.resolve({ text: 'foreground report' })
    await expect(waiting).resolves.toEqual({ text: 'foreground report' })
    await flush()

    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({
      taskId: 'tu-fg-agent',
      toolUseId: 'tu-fg-agent',
      description: 'research',
      status: 'completed',
      result: 'foreground report',
    })
    // Exactly one started (the launch) — no detach frame for a never-backgrounded task.
    expect(started(frames)).toHaveLength(1)
  })

  it('foreground subagent failure emits task/notification with status failed', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = {
      toolUseId: 'tu-fg-fail', taskType: 'subagent', description: 'research', subagentType: 'Explore',
    }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)

    expect(started(frames)).toHaveLength(1)
    expect(notifications(frames)).toHaveLength(0)

    execution.resolve({ text: 'failure details', isError: true })
    await expect(waiting).resolves.toEqual({ text: 'failure details', isError: true })
    await flush()

    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({
      taskId: 'tu-fg-fail',
      toolUseId: 'tu-fg-fail',
      description: 'research',
      status: 'failed',
      result: 'failure details',
    })
    expect(started(frames)).toHaveLength(1)
  })

  it('foreground subagent stopped via destroy emits task/notification with status stopped', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = {
      toolUseId: 'tu-fg-stop', taskType: 'subagent', description: 'research', subagentType: 'Explore',
    }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)

    // destroy() is the stopRequested path a still-foreground record can take
    // (stop() itself rejects foreground tasks).
    const destroyed = manager.destroy()
    execution.resolve({ text: 'partial report' })
    await expect(waiting).resolves.toEqual({ text: 'partial report' })
    await destroyed
    await flush()

    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({
      taskId: 'tu-fg-stop',
      status: 'stopped',
      result: 'partial report',
    })
    expect(started(frames)).toHaveLength(1)
  })

  it('foreground shell emits no task frames and resolves the loop', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-fg-shell'), () => execution.promise, new AbortController().signal)

    expect(frames).toEqual([])
    execution.resolve({ text: 'shell output' })
    await expect(waiting).resolves.toEqual({ text: 'shell output' })
    await flush()
    expect(frames).toEqual([])
  })

  it('foreground subagent backgrounded mid-flight emits exactly one notification', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = {
      toolUseId: 'tu-fg-flip', taskType: 'subagent', description: 'flip', subagentType: 'Explore',
    }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)

    // Foreground launch frame.
    expect(started(frames)).toHaveLength(1)
    expect(started(frames)[0].isBackgrounded).toBe(false)

    expect(manager.background('tu-fg-flip')).toBe(true)
    await waiting

    // Detach frame added; the settle now takes the backgrounded branch.
    expect(started(frames)).toHaveLength(2)
    expect(started(frames)[1].isBackgrounded).toBe(true)

    execution.resolve({ text: 'flipped report' })
    await flush()

    // Exactly ONE notification — the backgrounded branch, never a duplicate foreground one.
    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({
      taskId: 'tu-fg-flip', status: 'completed', result: 'flipped report',
    })
  })

  it('detaches with a TaskOutput acknowledgement while execution remains unresolved', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    let executionSettled = false
    void execution.promise.then(() => { executionSettled = true })
    const parent = new AbortController()

    const waiting = manager.runForeground(metadata('tu-detach'), () => execution.promise, parent.signal)
    expect(manager.background('tu-detach')).toBe(true)

    await expect(waiting).resolves.toEqual({
      text: 'Task tu-detach is running in the background.\n'
        + 'You will be notified with its result when it completes — keep working meanwhile; '
        + 'do not poll, sleep, or end your turn waiting for it. '
        + 'Use TaskOutput with task_id="tu-detach" only if you need its output before that notification arrives. '
        + 'The notification may arrive while you are waiting for the user — it is not their reply.',
      isError: false,
    })
    expect(executionSettled).toBe(false)
    expect(started(frames)).toHaveLength(1)
    expect(started(frames)[0]).toMatchObject({
      type: 'task/started',
      taskId: 'tu-detach',
      toolUseId: 'tu-detach',
      taskType: 'local_bash',
      description: 'description for tu-detach',
    })
    expect(typeof started(frames)[0].time).toBe('number')

    execution.resolve({ text: 'eventual output' })
    await flush()
  })

  it('emits the real completion as a task notification and never as a tool result', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-complete'), () => execution.promise, new AbortController().signal)
    manager.background('tu-complete')
    await waiting

    execution.resolve({ text: 'real final report' })
    await flush()

    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({
      taskId: 'tu-complete',
      toolUseId: 'tu-complete',
      description: 'description for tu-complete',
      status: 'completed',
      result: 'real final report',
    })
    // The manager emits ONLY neutral task frames — never a result frame or a
    // tool_result (the real completion rides the notification, not a tool result).
    expect(frames.every((frame) => frame.type === 'task/started' || frame.type === 'task/notification')).toBe(true)
  })

  it('detaches every foreground record with no id and rejects unknown or terminal ids', async () => {
    const { manager } = setup()
    const first = deferred<ToolOutcome>()
    const second = deferred<ToolOutcome>()
    const firstWait = manager.runForeground(metadata('tu-all-1'), () => first.promise, new AbortController().signal)
    const secondWait = manager.runForeground(metadata('tu-all-2'), () => second.promise, new AbortController().signal)

    expect(manager.background('missing')).toBe(false)
    expect(manager.background()).toBe(true)
    await expect(firstWait).resolves.toMatchObject({ isError: false })
    await expect(secondWait).resolves.toMatchObject({ isError: false })
    expect(manager.background()).toBe(false)

    first.resolve({ text: 'first done' })
    second.resolve({ text: 'second done' })
    await flush()
    expect(manager.background('tu-all-1')).toBe(false)
    expect(manager.background('tu-all-2')).toBe(false)
  })

  it('rejects stop for an unknown or still-foreground task', async () => {
    const { manager } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-not-detached'), () => execution.promise, new AbortController().signal)

    await expect(manager.stop('missing')).rejects.toThrow(/unknown/i)
    await expect(manager.stop('tu-not-detached')).rejects.toThrow(/not backgrounded/i)

    manager.background('tu-not-detached')
    await waiting
    execution.resolve({ text: 'done' })
    await flush()
  })

  it('keeps the parent abort subscription while foreground', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const parent = new AbortController()
    let taskSignal!: AbortSignal
    const waiting = manager.runForeground(metadata('tu-parent-before'), (signal) => {
      taskSignal = signal
      return execution.promise
    }, parent.signal)

    parent.abort()
    expect(taskSignal.aborted).toBe(true)
    execution.resolve({ text: 'aborted', isError: true })
    await expect(waiting).resolves.toEqual({ text: 'aborted', isError: true })
    expect(frames).toEqual([])
  })

  it('removes the parent abort subscription on detach', async () => {
    const { manager } = setup()
    const execution = deferred<ToolOutcome>()
    const parent = new AbortController()
    let taskSignal!: AbortSignal
    const waiting = manager.runForeground(metadata('tu-parent-after'), (signal) => {
      taskSignal = signal
      return execution.promise
    }, parent.signal)
    manager.background('tu-parent-after')
    await waiting

    parent.abort()
    expect(taskSignal.aborted).toBe(false)
    execution.resolve({ text: 'survived interrupt' })
    await flush()
    expect(manager.background('tu-parent-after')).toBe(false)
  })

  it('detaches nested work without detaching its foreground parent', async () => {
    const { manager, frames } = setup()
    const outerExecution = deferred<ToolOutcome>()
    const childExecution = deferred<ToolOutcome>()
    let childWait!: Promise<ToolOutcome>
    const outerWait = manager.runForeground(metadata('tu-outer', 'subagent'), (outerSignal) => {
      childWait = manager.runForeground(metadata('tu-child'), () => childExecution.promise, outerSignal, 'tu-outer')
      return outerExecution.promise
    }, new AbortController().signal)

    expect(manager.background('tu-child')).toBe(true)
    await expect(childWait).resolves.toMatchObject({ isError: false })
    await expect(manager.stop('tu-outer')).rejects.toThrow(/not backgrounded/i)
    // The foreground subagent parent carries only its launch frame (false) —
    // detaching the child never detaches the parent; the child carries its
    // detach frame (true).
    expect(started(frames).map((frame) => [frame.taskId, frame.isBackgrounded])).toEqual([
      ['tu-outer', false],
      ['tu-child', true],
    ])

    outerExecution.resolve({ text: 'outer report' })
    childExecution.resolve({ text: 'child output' })
    await expect(outerWait).resolves.toEqual({ text: 'outer report' })
    await flush()
  })

  it('stopping an outer task aborts attached children but spares an independently detached child', async () => {
    const { manager } = setup()
    const detachedChildExecution = deferred<ToolOutcome>()
    let detachedChildSignal!: AbortSignal
    let attachedChildSignal!: AbortSignal
    let detachedChildWait!: Promise<ToolOutcome>
    let attachedChildWait!: Promise<ToolOutcome>

    const outerWait = manager.runForeground(metadata('tu-outer-stop', 'subagent'), (outerSignal) => {
      detachedChildWait = manager.runForeground(metadata('tu-child-free'), (signal) => {
        detachedChildSignal = signal
        return detachedChildExecution.promise
      }, outerSignal, 'tu-outer-stop')
      attachedChildWait = manager.runForeground(metadata('tu-child-attached'), (signal) => {
        attachedChildSignal = signal
        return new Promise<ToolOutcome>((resolve) => {
          signal.addEventListener('abort', () => resolve({ text: 'child aborted', isError: true }), { once: true })
        })
      }, outerSignal, 'tu-outer-stop')
      return new Promise<ToolOutcome>((resolve) => {
        outerSignal.addEventListener('abort', () => resolve({ text: 'outer aborted', isError: true }), { once: true })
      })
    }, new AbortController().signal)

    manager.background('tu-child-free')
    manager.background('tu-outer-stop')
    await detachedChildWait
    await outerWait
    await manager.stop('tu-outer-stop')

    expect(attachedChildSignal.aborted).toBe(true)
    await expect(attachedChildWait).resolves.toEqual({ text: 'child aborted', isError: true })
    expect(detachedChildSignal.aborted).toBe(false)

    detachedChildExecution.resolve({ text: 'independent result' })
    await flush()
  })

  it('stop waits for observed settlement and maps the terminal status to stopped', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    let taskSignal!: AbortSignal
    const waiting = manager.runForeground(metadata('tu-stop'), (signal) => {
      taskSignal = signal
      return execution.promise
    }, new AbortController().signal)
    manager.background('tu-stop')
    await waiting

    let stopReturned = false
    const stopping = manager.stop('tu-stop').then(() => { stopReturned = true })
    expect(taskSignal.aborted).toBe(true)
    await flush()
    expect(stopReturned).toBe(false)

    execution.resolve({ text: 'partial output before stop' })
    await stopping
    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({ status: 'stopped', result: 'partial output before stop' })
  })

  it('maps error outcomes to failed and successful outcomes to completed', async () => {
    const { manager, frames } = setup()
    const failed = deferred<ToolOutcome>()
    const completed = deferred<ToolOutcome>()
    const failedWait = manager.runForeground(metadata('tu-failed'), () => failed.promise, new AbortController().signal)
    const completedWait = manager.runForeground(metadata('tu-completed'), () => completed.promise, new AbortController().signal)
    manager.background('tu-failed')
    manager.background('tu-completed')
    await failedWait
    await completedWait

    failed.resolve({ text: 'failure details', isError: true })
    completed.resolve({ text: 'success details' })
    await flush()

    const byId = new Map(notifications(frames).map((frame) => [frame.taskId, frame]))
    expect(byId.get('tu-failed')).toMatchObject({ status: 'failed', result: 'failure details' })
    expect(byId.get('tu-completed')).toMatchObject({ status: 'completed', result: 'success details' })
  })

  it('observes execution rejection as a failed outcome after detach', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-rejected'), () => execution.promise, new AbortController().signal)
    manager.background('tu-rejected')
    await waiting

    execution.reject(new Error('worker crashed'))
    await flush()

    expect(notifications(frames)[0]).toMatchObject({ status: 'failed', result: 'worker crashed' })
  })

  it('returns an error for an unknown output task id', async () => {
    const { manager } = setup()

    await expect(manager.output('missing', {}, new AbortController().signal)).resolves.toMatchObject({
      text: expect.stringMatching(/unknown or expired/i),
      isError: true,
    })
  })

  it('reads running and terminal outcomes without blocking', async () => {
    const { manager } = setup()
    const running = deferred<ToolOutcome>()
    const completed = deferred<ToolOutcome>()
    const failed = deferred<ToolOutcome>()
    const waits = [
      manager.runForeground(metadata('tu-running'), () => running.promise, new AbortController().signal),
      manager.runForeground(metadata('tu-read-completed'), () => completed.promise, new AbortController().signal),
      manager.runForeground(metadata('tu-read-failed'), () => failed.promise, new AbortController().signal),
    ]
    manager.background()
    await Promise.all(waits)

    await expect(manager.output('tu-running', {}, new AbortController().signal)).resolves.toEqual({
      // Exact text, not just the status sentence: the anti-poll clause on this
      // reply is what closes the polling loop (the model reads "still running"
      // and decides whether to retry), so pinning only the prefix would let the
      // whole fix regress silently.
      text: 'Task tu-running is still running. Its result arrives on its own in a <task-notification> — '
        + 'do not poll it again; keep working or answer the user, and the notification will wake you.',
      isError: false,
    })
    completed.resolve({ text: 'completed output' })
    failed.resolve({ text: 'failed output', isError: true })
    await flush()
    await expect(manager.output('tu-read-completed', {}, new AbortController().signal)).resolves.toEqual({
      text: 'Task tu-read-completed completed.\ncompleted output',
      isError: false,
    })
    await expect(manager.output('tu-read-failed', {}, new AbortController().signal)).resolves.toEqual({
      text: 'Task tu-read-failed failed.\nfailed output',
      isError: true,
    })

    running.resolve({ text: 'eventually done' })
    await flush()
  })

  it('resolves a blocking output read with the terminal outcome', async () => {
    const { manager } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-blocking'), () => execution.promise, new AbortController().signal)
    manager.background('tu-blocking')
    await waiting

    const reading = manager.output('tu-blocking', { block: true }, new AbortController().signal)
    execution.resolve({ text: 'blocking final output' })

    await expect(reading).resolves.toEqual({
      text: 'Task tu-blocking completed.\nblocking final output',
      isError: false,
    })
  })

  it('times out as a non-error running outcome without changing task state', async () => {
    vi.useFakeTimers()
    try {
      const { manager, frames } = setup()
      const execution = deferred<ToolOutcome>()
      const waiting = manager.runForeground(metadata('tu-timeout'), () => execution.promise, new AbortController().signal)
      manager.background('tu-timeout')
      await waiting

      let settled = false
      const reading = manager.output('tu-timeout', { block: true, timeout: 25 }, new AbortController().signal)
        .then((outcome) => { settled = true; return outcome })
      await vi.advanceTimersByTimeAsync(24)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)

      await expect(reading).resolves.toEqual({
        text: expect.stringMatching(/^Task tu-timeout is still running\./),
        isError: false,
      })
      await expect(manager.output('tu-timeout', {}, new AbortController().signal)).resolves.toMatchObject({
        text: expect.stringContaining('still running'),
        isError: false,
      })
      expect(notifications(frames)).toEqual([])
      expect(vi.getTimerCount()).toBe(0)

      execution.resolve({ text: 'completed after timeout' })
      await flush()
      expect(notifications(frames)[0]).toMatchObject({ status: 'completed', result: 'completed after timeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts only the blocking output read and leaves the task running', async () => {
    const { manager } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-output-abort'), () => execution.promise, new AbortController().signal)
    manager.background('tu-output-abort')
    await waiting
    const caller = new AbortController()

    const reading = manager.output('tu-output-abort', { block: true }, caller.signal)
    caller.abort()

    await expect(reading).resolves.toEqual({ text: 'TaskOutput aborted', isError: true })
    await expect(manager.output('tu-output-abort', {}, new AbortController().signal)).resolves.toMatchObject({
      text: expect.stringContaining('still running'),
      isError: false,
    })
    execution.resolve({ text: 'survived output abort' })
    await flush()
  })

  it('returns stopped status and output produced before the stop', async () => {
    const { manager } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-stopped-output'), () => execution.promise, new AbortController().signal)
    manager.background('tu-stopped-output')
    await waiting

    const stopping = manager.stop('tu-stopped-output')
    execution.resolve({ text: 'partial stopped output', isError: true })
    await stopping

    await expect(manager.output('tu-stopped-output', {}, new AbortController().signal)).resolves.toEqual({
      text: 'Task tu-stopped-output stopped.\npartial stopped output',
      isError: false,
    })
  })

  it('evicts the oldest of 51 terminal outputs while an older active task survives', async () => {
    const { manager } = setup()
    const active = deferred<ToolOutcome>()
    const executions = Array.from({ length: 51 }, () => deferred<ToolOutcome>())
    const waits = [
      manager.runForeground(metadata('tu-active-survivor'), () => active.promise, new AbortController().signal),
      ...executions.map((execution, index) => manager.runForeground(
        metadata(`tu-terminal-${index}`),
        () => execution.promise,
        new AbortController().signal,
      )),
    ]
    manager.background()
    await Promise.all(waits)

    for (const execution of executions) execution.resolve({ text: 'terminal output' })
    await flush()

    await expect(manager.output('tu-terminal-0', {}, new AbortController().signal)).resolves.toMatchObject({
      text: expect.stringMatching(/unknown or expired/i),
      isError: true,
    })
    await expect(manager.output('tu-terminal-1', {}, new AbortController().signal)).resolves.toMatchObject({
      text: expect.stringContaining('completed'),
      isError: false,
    })
    await expect(manager.output('tu-active-survivor', {}, new AbortController().signal)).resolves.toEqual({
      text: expect.stringMatching(/^Task tu-active-survivor is still running\./),
      isError: false,
    })

    active.resolve({ text: 'active completed' })
    await flush()
  })

  it('destroy aborts all active records, awaits them, and emits only detached terminal frames', async () => {
    const { manager, frames } = setup()
    const foregroundExecution = deferred<ToolOutcome>()
    const detachedExecution = deferred<ToolOutcome>()
    let foregroundSignal!: AbortSignal
    let detachedSignal!: AbortSignal
    const foregroundWait = manager.runForeground(metadata('tu-destroy-foreground'), (signal) => {
      foregroundSignal = signal
      return foregroundExecution.promise
    }, new AbortController().signal)
    const detachedWait = manager.runForeground(metadata('tu-destroy-detached'), (signal) => {
      detachedSignal = signal
      return detachedExecution.promise
    }, new AbortController().signal)
    manager.background('tu-destroy-detached')
    await detachedWait

    let destroyReturned = false
    const destroying = manager.destroy().then(() => { destroyReturned = true })
    expect(foregroundSignal.aborted).toBe(true)
    expect(detachedSignal.aborted).toBe(true)
    await flush()
    expect(destroyReturned).toBe(false)

    foregroundExecution.resolve({ text: 'foreground stopped', isError: true })
    detachedExecution.resolve({ text: 'detached stopped', isError: true })
    await destroying
    await expect(foregroundWait).resolves.toEqual({ text: 'foreground stopped', isError: true })

    expect(started(frames).map((frame) => frame.taskId)).toEqual(['tu-destroy-detached'])
    expect(notifications(frames)).toHaveLength(1)
    expect(notifications(frames)[0]).toMatchObject({ taskId: 'tu-destroy-detached', status: 'stopped' })
  })
})

describe('NativeTaskManager neutral emission projects to the identical legacy SDK task frames', () => {
  // Behavior-preserving pin (T16): the manager emits NEUTRAL operational frames
  // and the host adapter owns the SDK projection. Projecting the manager's
  // ACTUAL emission must equal the legacy frames.ts golden field-for-field (the
  // full native task field set — is_backgrounded / subagent_type / result /
  // reason / receivedAt). patch/summary/last_tool_name/output_file/run_id/
  // resource_links are claude-only task fields native never emits (R6), so they
  // are absent on both sides of the comparison.

  it('detach of a shell task → task/started → SDK task_started (local_bash, no subagent_type)', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-bash'), () => execution.promise, new AbortController().signal)
    manager.background('tu-bash')
    await waiting

    const neutral = started(frames)[0]
    expect(projectNativeEventToSdk(neutral)).toEqual(taskStartedFrame({
      taskId: 'tu-bash', toolUseId: 'tu-bash', taskType: 'local_bash',
      description: 'description for tu-bash', receivedAt: neutral.time,
    }))
    execution.resolve({ text: 'done' })
    await flush()
  })

  it('detach of a subagent task → task/started → SDK task_started (local_agent + subagent_type)', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = { toolUseId: 'tu-agent', taskType: 'subagent', description: 'research', subagentType: 'Explore' }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)
    manager.background('tu-agent')
    await waiting

    // The foreground launch frame (isBackgrounded:false) now precedes the
    // detach frame; this pin projects the DETACH frame (isBackgrounded:true).
    const neutral = started(frames).find((frame) => frame.isBackgrounded)!
    expect(neutral.subagentType).toBe('Explore')
    expect(projectNativeEventToSdk(neutral)).toEqual(taskStartedFrame({
      taskId: 'tu-agent', toolUseId: 'tu-agent', taskType: 'local_agent',
      description: 'research', subagentType: 'Explore', receivedAt: neutral.time,
    }))
    execution.resolve({ text: 'report' })
    await flush()
  })

  it('backgrounded completion → task/notification → SDK task_notification (completed + result)', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-ok'), () => execution.promise, new AbortController().signal)
    manager.background('tu-ok')
    await waiting
    execution.resolve({ text: 'final report' })
    await flush()

    const neutral = notifications(frames)[0]
    expect(projectNativeEventToSdk(neutral)).toEqual(taskNotificationFrame({
      taskId: 'tu-ok', toolUseId: 'tu-ok', description: 'description for tu-ok',
      status: 'completed', result: 'final report', receivedAt: neutral.time,
    }))
  })

  it('backgrounded failure → task/notification → SDK task_notification (failed + result)', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-err'), () => execution.promise, new AbortController().signal)
    manager.background('tu-err')
    await waiting
    execution.resolve({ text: 'boom', isError: true })
    await flush()

    const neutral = notifications(frames)[0]
    expect(projectNativeEventToSdk(neutral)).toEqual(taskNotificationFrame({
      taskId: 'tu-err', toolUseId: 'tu-err', description: 'description for tu-err',
      status: 'failed', result: 'boom', receivedAt: neutral.time,
    }))
  })

  it('stop → task/notification → SDK task_notification (stopped + partial result)', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-stop'), () => execution.promise, new AbortController().signal)
    manager.background('tu-stop')
    await waiting
    const stopping = manager.stop('tu-stop')
    execution.resolve({ text: 'partial', isError: true })
    await stopping

    const neutral = notifications(frames)[0]
    expect(projectNativeEventToSdk(neutral)).toEqual(taskNotificationFrame({
      taskId: 'tu-stop', toolUseId: 'tu-stop', description: 'description for tu-stop',
      status: 'stopped', result: 'partial', receivedAt: neutral.time,
    }))
  })

  it('an empty result is omitted from the projected SDK notification', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-empty'), () => execution.promise, new AbortController().signal)
    manager.background('tu-empty')
    await waiting
    execution.resolve({ text: '' })
    await flush()

    const neutral = notifications(frames)[0]
    const projected = projectNativeEventToSdk(neutral) as Record<string, unknown>
    expect(projected).toEqual(taskNotificationFrame({
      taskId: 'tu-empty', toolUseId: 'tu-empty', description: 'description for tu-empty',
      status: 'completed', result: '', receivedAt: neutral.time,
    }))
    expect('result' in projected).toBe(false)
  })
})

describe('background-completion injection sink (TaskNotificationFacts)', () => {
  function setupWithSink() {
    const frames: OperationalFrame[] = []
    const injected: TaskNotificationFacts[] = []
    const manager = new NativeTaskManager(
      (frame) => frames.push(frame),
      (notification) => injected.push(notification),
    )
    return { manager, frames, injected }
  }

  it('a backgrounded settle injects the completion facts alongside the operational frame', async () => {
    const { manager, frames, injected } = setupWithSink()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-inject'), () => execution.promise, new AbortController().signal)
    manager.background('tu-inject')
    await waiting
    execution.resolve({ text: 'final output' })
    await flush()

    expect(notifications(frames)).toHaveLength(1)
    expect(injected).toEqual([{
      taskId: 'tu-inject',
      toolUseId: 'tu-inject',
      description: 'description for tu-inject',
      status: 'completed',
      result: 'final output',
    }])
  })

  it('a foreground shell settle does NOT inject (no operational frame either)', async () => {
    const { manager, injected } = setupWithSink()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-fg-shell'), () => execution.promise, new AbortController().signal)
    execution.resolve({ text: 'foreground output' })
    await waiting
    await flush()
    expect(injected).toEqual([])
  })

  it('a foreground subagent settle does NOT inject (the parent holds the report via tool_result)', async () => {
    const { manager, frames, injected } = setupWithSink()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = { toolUseId: 'tu-fg-agent', taskType: 'subagent', description: 'research' }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)
    execution.resolve({ text: 'foreground report' })
    await waiting
    await flush()
    expect(notifications(frames)).toHaveLength(1)
    expect(injected).toEqual([])
  })

  it('a backgrounded subagent settle injects its real report', async () => {
    const { manager, injected } = setupWithSink()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = { toolUseId: 'tu-bg-agent', taskType: 'subagent', description: 'research' }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)
    manager.background('tu-bg-agent')
    await waiting
    execution.resolve({ text: 'background report' })
    await flush()
    expect(injected).toEqual([{
      taskId: 'tu-bg-agent',
      toolUseId: 'tu-bg-agent',
      description: 'research',
      status: 'completed',
      result: 'background report',
    }])
  })

  it('a stopped backgrounded task injects stopped facts with the partial result', async () => {
    const { manager, injected } = setupWithSink()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-stop-inject'), () => execution.promise, new AbortController().signal)
    manager.background('tu-stop-inject')
    await waiting
    const stopping = manager.stop('tu-stop-inject')
    execution.resolve({ text: 'partial', isError: true })
    await stopping
    expect(injected).toHaveLength(1)
    expect(injected[0]).toMatchObject({ status: 'stopped', result: 'partial' })
  })

  it('a settle with no sink wired stays operational-frame-only (standalone manager)', async () => {
    const { manager, frames } = setup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-no-sink'), () => execution.promise, new AbortController().signal)
    manager.background('tu-no-sink')
    await waiting
    execution.resolve({ text: 'output' })
    await flush()
    expect(notifications(frames)).toHaveLength(1)
  })
})

describe('taskNotificationXml (the host parser is the oracle)', () => {
  function userFrame(text: string) {
    return { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } }
  }

  it('round-trips through the host injection parser, markup in fields intact', () => {
    const facts: TaskNotificationFacts = {
      taskId: 't1',
      toolUseId: 'tu1',
      description: 'run "a < b" & c > d',
      status: 'completed',
      result: 'line1\n<result>nested</result> & "quoted" \'single\'',
    }
    const xml = taskNotificationXml(facts)
    const frame = userFrame(xml)
    expect(isTaskNotificationUserMessage(frame)).toBe(true)
    expect(parseTaskNotificationInjection(frame)).toEqual({
      taskId: 't1',
      toolUseId: 'tu1',
      status: 'completed',
      summary: 'run "a < b" & c > d',
      result: 'line1\n<result>nested</result> & "quoted" \'single\'',
    })
    expect(classifyTaskNotificationInjection(frame)).toEqual({ foldable: true, hasPayload: true })
  })

  it('carries the status verbatim (failed / stopped are not normalized away)', () => {
    for (const status of ['failed', 'stopped'] as const) {
      const frame = userFrame(taskNotificationXml({
        taskId: 't1', toolUseId: 'tu1', description: 'd', status, result: 'r',
      }))
      expect(parseTaskNotificationInjection(frame)?.status).toBe(status)
    }
  })

  it('omits <tool-use-id> when the facts carry none (unroutable-completion shape)', () => {
    const xml = taskNotificationXml({ taskId: 'a1', description: 'd', status: 'completed', result: 'the report' })
    expect(xml).not.toContain('<tool-use-id>')
    const frame = userFrame(xml)
    expect(parseTaskNotificationInjection(frame)).toBeNull()
    expect(classifyTaskNotificationInjection(frame)).toEqual({ foldable: false, hasPayload: true })
  })

  it('renders one <event> line per monitor event; events alone carry payload', () => {
    const xml = taskNotificationXml({
      taskId: 'm1', description: 'watch', status: 'completed', result: '', events: ['line one', 'line <two> & three'],
    })
    const frame = userFrame(xml)
    expect(xml).toContain('<event>line one</event>')
    expect(xml).toContain('<event>line &lt;two&gt; &amp; three</event>')
    expect(classifyTaskNotificationInjection(frame)).toEqual({ foldable: false, hasPayload: true })
  })
})

describe('generic launch acknowledgement', () => {
  // The old ack said only "Use TaskOutput … to retrieve its final output",
  // which reads as an instruction to go fetch the result. The model complied by
  // spending rounds on `sleep` and blocking TaskOutput calls, so the wording is
  // pinned here as a contract: the CLI's "you will be notified" comes first, and
  // TaskOutput is framed as the exception.
  it('tells the model the completion arrives on its own', () => {
    const text = genericLaunchAcknowledgement('task-9')
    expect(text).toContain('You will be notified with its result when it completes')
    expect(text).toMatch(/do not poll, sleep, or end your turn waiting for it/i)
    expect(text).toMatch(/only if you need its output before that notification/i)
    expect(text).toMatch(/it is not their reply/i)
  })

  // MonitorBar.parseMonitorTaskId matches /task\s+([A-Za-z0-9_-]+)/i against the
  // ack text: the id must stay in the LEADING sentence, or a detached Monitor
  // row never settles.
  it('keeps the leading "Task <id>" sentence the client parser reads', () => {
    expect(genericLaunchAcknowledgement('toolu_01ABC')).toMatch(
      /^Task toolu_01ABC is running in the background\./,
    )
    expect(genericLaunchAcknowledgement('toolu_01ABC').match(/task\s+([A-Za-z0-9_-]+)/i)?.[1]).toBe('toolu_01ABC')
  })
})

describe('NativeTaskManager live output', () => {
  async function drain(iterable: AsyncIterable<import('../../../shared/task-output.js').TaskOutputDelta>) {
    const items: import('../../../shared/task-output.js').TaskOutputDelta[] = []
    for await (const item of iterable) items.push(item)
    return items
  }

  it('snapshots the retained tail then streams coalesced increments until closed', async () => {
    vi.useFakeTimers()
    try {
      const { manager } = setup()
      const execution = deferred<ToolOutcome>()
      manager.runForeground(metadata('tu-live'), () => execution.promise, new AbortController().signal)

      manager.pushOutput('tu-live', 'stdout', Buffer.from('a'))
      const sub = manager.subscribeOutput('tu-live')!
      const items = drain(sub.iterable)

      manager.pushOutput('tu-live', 'stderr', Buffer.from('b'))
      await vi.advanceTimersByTimeAsync(100)
      manager.pushOutput('tu-live', 'stdout', Buffer.from('c'))
      execution.resolve({ text: 'done' })

      const frames = await items
      expect(frames[0]).toMatchObject({ reset: true, total: 1, lossy: false })
      expect(frames[0].chunks).toMatchObject([{ at: 0, bytes: 1, channel: 'stdout', text: 'a' }])
      // One delta covers the two coalesced pushes; the last delta == closed.
      expect(frames[1]).toMatchObject({ reset: false, total: 2, chunks: [{ at: 1, bytes: 1, channel: 'stderr', text: 'b' }] })
      expect(frames.at(-1)).toMatchObject({ closed: true, total: 3 })
      expect(frames.filter((f) => f.closed === true)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers a settled run with its snapshot and a closed frame', async () => {
    const { manager } = setup()
    manager.runForeground(metadata('tu-after'), () => Promise.resolve({ text: 'ok' }), new AbortController().signal)
    manager.pushOutput('tu-after', 'stdout', Buffer.from('early'))
    await flush()
    const items = await drain(manager.subscribeOutput('tu-after')!.iterable)
    expect(items[0]).toMatchObject({ reset: true, total: 5 })
    expect(items[0].chunks.map((c) => c.text).join('')).toBe('early')
    expect(items[1]).toMatchObject({ closed: true })
    expect(items).toHaveLength(2)
  })

  it('returns null for an unknown id and for a subagent run', async () => {
    const { manager } = setup()
    expect(manager.subscribeOutput('nope')).toBeNull()
    const execution = deferred<ToolOutcome>()
    manager.runForeground(metadata('tu-agent', 'subagent'), () => execution.promise, new AbortController().signal)
    expect(manager.subscribeOutput('tu-agent')).toBeNull()
    execution.resolve({ text: 'ok' })
  })

  it('ignores bytes that arrive after settle', async () => {
    const { manager } = setup()
    manager.runForeground(metadata('tu-late'), () => Promise.resolve({ text: 'ok' }), new AbortController().signal)
    await flush()
    manager.pushOutput('tu-late', 'stdout', Buffer.from('late'))
    const items = await drain(manager.subscribeOutput('tu-late')!.iterable)
    expect(items[0]).toMatchObject({ reset: true, total: 0, chunks: [] })
  })

  it('stops streaming when the only observer unsubscribes', async () => {
    vi.useFakeTimers()
    try {
      const { manager } = setup()
      const execution = deferred<ToolOutcome>()
      manager.runForeground(metadata('tu-unsub'), () => execution.promise, new AbortController().signal)
      const sub = manager.subscribeOutput('tu-unsub')!
      const items = drain(sub.iterable)
      sub.unsubscribe()
      manager.pushOutput('tu-unsub', 'stdout', Buffer.from('ignored'))
      execution.resolve({ text: 'done' })
      expect(await items).toEqual([{ reset: true, earliest: 0, total: 0, lossy: false, chunks: [] }])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('NativeTaskManager durable output spool', () => {
  async function spoolSetup() {
    const dir = await fs.mkdtemp(join(tmpdir(), 'task-manager-spool-'))
    roots.push(dir)
    const store = new TaskOutputStore(dir, { sessionPruneDebounceMs: 0 })
    const frames: OperationalFrame[] = []
    const manager = new NativeTaskManager(
      (frame) => frames.push(frame),
      undefined,
      {
        openWriter: (taskId) => store.writer('spool-session', taskId),
        removeRun: (taskId) => { void store.removeRun('spool-session', taskId) },
      },
    )
    return { manager, frames, store }
  }

  it('spools a backgrounded shell run and seals it with the exit code', async () => {
    const { manager, frames, store } = await spoolSetup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-spool'), () => execution.promise, new AbortController().signal)
    manager.pushOutput('tu-spool', 'stdout', Buffer.from('before detach\n'))
    expect(manager.background('tu-spool')).toBe(true)
    await waiting
    manager.pushOutput('tu-spool', 'stderr', Buffer.from('after detach\n'))
    execution.resolve({ text: 'done', exitCode: 2 })

    await vi.waitFor(async () => {
      const page = await store.read('spool-session', 'tu-spool')
      expect(page).toMatchObject({ available: true, complete: true, exitCode: 2 })
    })
    const page = await store.read('spool-session', 'tu-spool')
    if (page.available !== true) throw new Error('unavailable')
    expect(page.chunks.map((chunk) => chunk.text).join('')).toBe('before detach\nafter detach\n')
    // The model-facing result is untouched — the spool is an observation surface.
    expect(notifications(frames)[0]).toMatchObject({
      status: 'completed',
      result: 'done',
      exitCode: 2,
    })
  })

  it('writes nothing for a foreground shell that never detaches', async () => {
    const { manager, store } = await spoolSetup()
    const execution = deferred<ToolOutcome>()
    manager.runForeground(metadata('tu-fg'), () => execution.promise, new AbortController().signal)
    manager.pushOutput('tu-fg', 'stdout', Buffer.from('foreground only\n'))
    execution.resolve({ text: 'done', exitCode: 0 })
    await vi.waitFor(() => expect(store.enabled).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(store.read('spool-session', 'tu-fg')).resolves.toMatchObject({ available: false })
  })

  it('never spools a subagent run (its progress rides the transcript)', async () => {
    const { manager, store } = await spoolSetup()
    const execution = deferred<ToolOutcome>()
    const meta: NativeTaskMetadata = { toolUseId: 'tu-agent', taskType: 'subagent', description: 'research' }
    const waiting = manager.runForeground(meta, () => execution.promise, new AbortController().signal)
    manager.pushOutput('tu-agent', 'stdout', Buffer.from('ignored'))
    manager.background('tu-agent')
    await waiting
    execution.resolve({ text: 'report' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await expect(store.read('spool-session', 'tu-agent')).resolves.toMatchObject({ available: false })
  })

  it('omits the exit code from the frame when the run has none', async () => {
    const { manager, frames } = await spoolSetup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-no-code'), () => execution.promise, new AbortController().signal)
    manager.background('tu-no-code')
    await waiting
    execution.resolve({ text: 'done' })
    await flush()
    expect('exitCode' in notifications(frames)[0]).toBe(false)
  })

  it('drops the run directory when the record is evicted past the cap', async () => {
    const removed: string[] = []
    const frames: OperationalFrame[] = []
    const manager = new NativeTaskManager(
      (frame) => frames.push(frame),
      undefined,
      { openWriter: () => null, removeRun: (taskId) => removed.push(taskId) },
    )
    for (let i = 0; i <= MAX_TERMINAL_TASKS; i++) {
      const execution = deferred<ToolOutcome>()
      const waiting = manager.runForeground(metadata(`tu-evict-${i}`), () => execution.promise, new AbortController().signal)
      manager.background(`tu-evict-${i}`)
      await waiting
      execution.resolve({ text: 'done' })
    }
    await flush()
    expect(removed).toEqual(['tu-evict-0'])
  })
})

describe('NativeTaskManager output cursor', () => {
  async function cursorSetup(opts: { runBytes?: number; segmentBytes?: number } = {}) {
    const dir = await fs.mkdtemp(join(tmpdir(), 'task-manager-cursor-'))
    roots.push(dir)
    const store = new TaskOutputStore(dir, { sessionPruneDebounceMs: 0, ...opts })
    const frames: OperationalFrame[] = []
    const manager = new NativeTaskManager(
      (frame) => frames.push(frame),
      undefined,
      {
        openWriter: (taskId) => store.writer('cursor-session', taskId),
        removeRun: (taskId) => { void store.removeRun('cursor-session', taskId) },
        readFrom: (taskId, readOpts) => store.readFrom('cursor-session', taskId, readOpts),
        facts: (taskId) => store.facts('cursor-session', taskId),
      },
    )
    return { manager, frames, store }
  }

  async function settledRun(
    manager: NativeTaskManager,
    toolUseId: string,
    parts: Array<{ channel?: 'stdout' | 'stderr'; text: string }>,
    result: ToolOutcome,
  ): Promise<void> {
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata(toolUseId), () => execution.promise, new AbortController().signal)
    const beforeDetach = parts[0]
    if (beforeDetach) manager.pushOutput(toolUseId, beforeDetach.channel ?? 'stdout', Buffer.from(beforeDetach.text))
    manager.background(toolUseId)
    await waiting
    for (const part of parts.slice(1)) {
      manager.pushOutput(toolUseId, part.channel ?? 'stdout', Buffer.from(part.text))
    }
    execution.resolve(result)
    await vi.waitFor(() => expect(manager).toBeDefined())
    await flush()
  }

  it('serves forward pages with a continuation cursor until the end', async () => {
    const { manager, store } = await cursorSetup()
    await settledRun(
      manager,
      'tu-page',
      [{ text: 'a'.repeat(3000) }, { text: 'b'.repeat(3000) }, { text: 'c'.repeat(3000) }],
      { text: 'done', exitCode: 0 },
    )
    await vi.waitFor(async () => {
      expect(await store.facts('cursor-session', 'tu-page')).toMatchObject({ total: 9000, complete: true })
    })
    const signal = new AbortController().signal

    const first = await manager.output('tu-page', { offset: 0, limit: 3000 }, signal)
    expect(first.text).toMatch(/^Task tu-page completed, exit 0\./)
    expect(first.text).toContain('a'.repeat(3000))
    expect(first.text).toContain('[bytes 0–3000 of 9000; continue with offset=3000]')
    expect(first.text).not.toContain('b'.repeat(3000))

    const second = await manager.output('tu-page', { offset: 3000, limit: 3000 }, signal)
    expect(second.text).toContain('b'.repeat(3000))
    expect(second.text).toContain('continue with offset=6000')

    const last = await manager.output('tu-page', { offset: 6000, limit: 3000 }, signal)
    expect(last.text).toContain('c'.repeat(3000))
    expect(last.text).toContain('end of output')
    expect(last.text).not.toContain('continue with offset=')
  })

  it('points a truncated terminal reply at the full output, and leaves an untruncated one alone', async () => {
    const { manager, store } = await cursorSetup()
    // A real capped result: `capToolText` only trims past 25 000 + 5 000 chars.
    await settledRun(manager, 'tu-loc', [{ text: 'x'.repeat(4000) }], {
      text: `${'h'.repeat(25_000)}\n...[truncated]...\n${'t'.repeat(5_000)}`,
    })
    await vi.waitFor(async () => {
      expect(await store.facts('cursor-session', 'tu-loc')).toMatchObject({ total: 4000, complete: true })
    })
    const truncated = await manager.output('tu-loc', {}, new AbortController().signal)
    expect(truncated.text).toContain('Full output is 4000 bytes')
    expect(truncated.text).toContain('offset=0')
    expect(truncated.text).toContain('8 KiB per page')

    await settledRun(manager, 'tu-short', [{ text: 'only a line' }], { text: 'done' })
    const plain = await manager.output('tu-short', {}, new AbortController().signal)
    expect(plain.text).toBe('Task tu-short completed.\ndone')

    // A command that prints the marker itself is not a truncated result.
    await settledRun(manager, 'tu-literal', [{ text: 'printed by the command' }], {
      text: 'grep matched ...[truncated]... in my log',
    })
    const literal = await manager.output('tu-literal', {}, new AbortController().signal)
    expect(literal.text).not.toContain('Full output is')
  })

  it('answers a retained-failure for a run that never spooled', async () => {
    const { manager } = await cursorSetup()
    const execution = deferred<ToolOutcome>()
    // Never detached: the pre-detach buffer is discarded at settle, so a
    // foreground shell leaves no spool behind.
    manager.runForeground(metadata('tu-nospool'), () => execution.promise, new AbortController().signal)
    manager.pushOutput('tu-nospool', 'stdout', Buffer.from('foreground only'))
    execution.resolve({ text: 'done' })
    const signal = new AbortController().signal
    await vi.waitFor(async () => {
      expect((await manager.output('tu-nospool', {}, signal)).text).toContain('completed')
    })
    const page = await manager.output('tu-nospool', { offset: 0 }, signal)
    expect(page.text).toContain('no longer retained')
    expect(page.isError).toBe(false)
  })

  it('answers past the end without relocating the cursor', async () => {
    const { manager } = await cursorSetup()
    await settledRun(manager, 'tu-ahead', [{ text: 'short run' }], { text: 'done' })
    await flush()
    const page = await manager.output('tu-ahead', { offset: 9999 }, new AbortController().signal)
    expect(page.text).toContain('offset 9999 is past the end')
    expect(page.text).toContain('Start again with offset=0')
  })

  it('answers a blocking page read with the whole run, after the last flush', async () => {
    const { manager } = await cursorSetup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-block-page'), () => execution.promise, new AbortController().signal)
    manager.background('tu-block-page')
    await waiting
    manager.pushOutput('tu-block-page', 'stdout', Buffer.from('a'.repeat(3000)))
    const reading = manager.output('tu-block-page', { block: true, offset: 0 }, new AbortController().signal)
    // These bytes are still in the recorder's pending batch when the read starts:
    // the waiter must not be answered before the spool is sealed.
    manager.pushOutput('tu-block-page', 'stdout', Buffer.from('b'.repeat(3000)))
    execution.resolve({ text: 'done', exitCode: 0 })

    const page = await reading
    expect(page.text).toContain('b'.repeat(3000))
    expect(page.text).toContain('end of output')
    expect(page.text).not.toContain('still running')
    expect(page.isError).toBe(false)
    await flush()
  })

  it('serves a page while the run is still streaming and says it is running', async () => {
    const { manager, store } = await cursorSetup()
    const execution = deferred<ToolOutcome>()
    const waiting = manager.runForeground(metadata('tu-live'), () => execution.promise, new AbortController().signal)
    manager.pushOutput('tu-live', 'stdout', Buffer.from('live bytes'))
    manager.background('tu-live')
    await waiting
    await vi.waitFor(async () => {
      expect(await store.facts('cursor-session', 'tu-live')).toMatchObject({ total: 10 })
    })
    const page = await manager.output('tu-live', { offset: 0 }, new AbortController().signal)
    expect(page.text).toMatch(/^Task tu-live is still running\./)
    expect(page.text).toContain('live bytes')
    expect(page.text).toContain('end so far')
    execution.resolve({ text: 'done' })
    await flush()
  })

  it('says the head was dropped when the page starts at a pruned boundary', async () => {
    const { manager, store } = await cursorSetup({ runBytes: 60, segmentBytes: 64 })
    const parts: Array<{ channel: 'stdout' | 'stderr'; text: string }> = []
    for (let i = 0; i < 20; i++) {
      // Alternating channels keep the recorder from merging them into one record.
      parts.push({ channel: i % 2 === 0 ? 'stdout' : 'stderr', text: 'abc' })
    }
    await settledRun(manager, 'tu-pruned', parts, { text: 'done' })
    await vi.waitFor(async () => {
      const facts = await store.facts('cursor-session', 'tu-pruned')
      expect(facts?.complete).toBe(true)
      expect(facts?.earliest ?? 0).toBeGreaterThan(0)
    })
    const page = await manager.output('tu-pruned', { offset: 0 }, new AbortController().signal)
    expect(page.text).toMatch(/The first \d+ bytes were dropped to keep the run bounded\./)
    expect(page.text).toContain('[bytes ')
  })
})
