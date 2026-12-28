import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError } from './errors.js'
import { TaskResultStore } from './task-result-store.js'
import { makeTestHandle, makeTestSession } from './__test-utils__/session.js'
import type { ProviderCapabilities, ProviderSessionHandle } from './providers/types.js'
import type { Session } from './session-types.js'
import { SessionTaskWorkService, type SessionTaskWorkHost } from './session-task-work.js'
import type { TaskRecordUi } from '../shared/tasks.js'

function makeService(overrides: Partial<SessionTaskWorkHost> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'crw-task-work-'))
  const sessions = new Map<string, Session>()
  const known = new Set<string>()
  const host: SessionTaskWorkHost = {
    getSession: (id) => sessions.get(id),
    requireKnownSession: (id) => {
      if (!sessions.has(id) && !known.has(id)) throw new HttpError(404, `session ${id} not found`)
    },
    requireLive: (id) => {
      const session = sessions.get(id)
      if (!session) throw new HttpError(404, `session ${id} not found`)
      return session
    },
    requireHandleMethod: (session, method, action) => {
      const fn = session.services.handle[method]
      if (typeof fn !== 'function') throw new HttpError(501, `provider ${session.meta.provider} does not support ${action}`)
      return fn.bind(session.services.handle) as never
    },
    capsOf: (provider) => ({ tasksSurviveRestart: provider !== 'native' } as unknown as ProviderCapabilities),
    touchMeta: vi.fn(),
    persist: vi.fn(),
    broadcastGlobal: vi.fn(),
    info: vi.fn((session: Session) => ({ id: session.meta.id } as never)),
    schedulePendingRebuilds: vi.fn(),
    ...overrides,
  }
  const service = new SessionTaskWorkService({ stateDir, historyCap: 100, host })
  return {
    service,
    host,
    stateDir,
    sessions,
    known,
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  }
}

const rec = (over: Partial<TaskRecordUi> & { taskId: string }): TaskRecordUi => ({
  description: 'work',
  status: 'running',
  updatedAt: 1,
  ...over,
})

describe('SessionTaskWorkService persistence', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  it('hydrates missing records, reconciles native restart records and queues the reminder', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const queueStartupContext = vi.fn()
    const session = makeTestSession({
      meta: { id: 's1', provider: 'native' },
      services: { handle: makeTestHandle({ queueStartupContext } as unknown as Partial<ProviderSessionHandle>) },
    })
    session.runtime.tasks.tasks.set('live', rec({ taskId: 'live', status: 'completed', result: 'LIVE' }))
    ctx.sessions.set('s1', session)
    await new TaskResultStore(ctx.stateDir).save('s1', [
      rec({ taskId: 'live', status: 'completed', result: 'STALE' }),
      rec({ taskId: 'stale', status: 'running', isBackgrounded: true, description: 'stale task' }),
    ])

    ctx.service.hydrate('s1', session)
    await session.runtime.tasks.hydration

    expect(session.runtime.tasks.tasks.get('live')?.result).toBe('LIVE')
    expect(session.runtime.tasks.tasks.get('stale')).toMatchObject({
      status: 'stopped',
      reason: 'worker_restart',
      restartNoticedAt: expect.any(Number),
    })
    expect(queueStartupContext).toHaveBeenCalledWith(expect.stringContaining('stale task'))
  })

  it('does not fold hydration into a session object that was unloaded or replaced', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const session = makeTestSession({ meta: { id: 's1', provider: 'native' } })
    ctx.sessions.set('s1', session)
    await new TaskResultStore(ctx.stateDir).save('s1', [rec({ taskId: 't1', status: 'running' })])
    ctx.service.hydrate('s1', session)
    ctx.sessions.delete('s1')
    await session.runtime.tasks.hydration
    expect(session.runtime.tasks.tasks.size).toBe(0)
  })

  it('copies task records for a fork and removes durable stores', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const source = makeTestSession({ meta: { id: 'source', provider: 'test' } })
    ctx.sessions.set('source', source)
    const record = rec({ taskId: 'done', status: 'completed', result: 'RESULT' })
    source.runtime.tasks.tasks.set('done', record)
    ctx.service.persist(source)
    await vi.waitFor(async () => {
      expect(await new TaskResultStore(ctx.stateDir).load('source')).toEqual([record])
    })

    await ctx.service.copyForFork('source', 'fork')
    expect(await new TaskResultStore(ctx.stateDir).load('fork')).toEqual([record])

    const writer = ctx.service.taskOutputStore.writer('fork', 'done')
    expect(writer).not.toBeNull()
    writer!.append([{ at: 0, bytes: 4, channel: 'stdout', text: 'body' }])
    await writer!.finalize()

    await ctx.service.remove('source')
    expect(await new TaskResultStore(ctx.stateDir).load('source')).toBeNull()
    await ctx.service.remove('fork')
    expect(await new TaskResultStore(ctx.stateDir).load('fork')).toBeNull()
    expect(await ctx.service.taskOutputStore.read('fork', 'done')).toMatchObject({ available: false })
  })

  it('settles stranded tasks on process exit and persists the change', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const session = makeTestSession({ meta: { id: 's1', provider: 'test' } })
    session.runtime.tasks.tasks.set('t1', rec({ taskId: 't1', status: 'running' }))
    ctx.sessions.set('s1', session)
    expect(ctx.service.settleOnProcessExit(session)).toBe(true)
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('stopped')
    await vi.waitFor(async () => {
      expect(await new TaskResultStore(ctx.stateDir).load('s1')).toEqual([
        expect.objectContaining({ taskId: 't1', status: 'stopped' }),
      ])
    })
    expect(ctx.service.settleOnProcessExit(session)).toBe(false)
  })
})

describe('SessionTaskWorkService control and reads', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  it('delegates backgroundTasks and stopTask through live provider guards', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const backgroundTasks = vi.fn(async () => true)
    const stopTask = vi.fn(async () => {})
    const session = makeTestSession({
      meta: { id: 's1', provider: 'test' },
      services: { handle: makeTestHandle({ backgroundTasks, stopTask }) },
    })
    ctx.sessions.set('s1', session)

    await expect(ctx.service.backgroundTasks('s1', 'tu1')).resolves.toBe(true)
    expect(backgroundTasks).toHaveBeenCalledWith('tu1')
    await ctx.service.stopTask('s1', 't1')
    expect(stopTask).toHaveBeenCalledWith('t1')
    expect(ctx.host.touchMeta).toHaveBeenCalledTimes(2)
    expect(ctx.host.persist).toHaveBeenCalledTimes(2)
  })

  it('reports subscribeTaskOutput unavailable causes and live streams', () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    ctx.known.add('dormant')
    expect(ctx.service.subscribeTaskOutput('dormant', 't1')).toEqual({ kind: 'unavailable', reason: 'session-dormant' })
    expect(() => ctx.service.subscribeTaskOutput('missing', 't1')).toThrow(HttpError)

    const unsupported = makeTestSession({ meta: { id: 's-unsupported', provider: 'test' } })
    ctx.sessions.set('s-unsupported', unsupported)
    expect(ctx.service.subscribeTaskOutput('s-unsupported', 't1')).toEqual({ kind: 'unavailable', reason: 'unsupported' })

    const iterable = { async *[Symbol.asyncIterator]() {} }
    const unsubscribe = vi.fn()
    const live = makeTestSession({
      meta: { id: 's-live', provider: 'test' },
      services: { handle: makeTestHandle({ subscribeTaskOutput: (id: string) => id === 't1' ? { iterable, unsubscribe } : null }) },
    })
    ctx.sessions.set('s-live', live)
    expect(ctx.service.subscribeTaskOutput('s-live', 't2')).toEqual({ kind: 'unavailable', reason: 'task-not-live' })
    expect(ctx.service.subscribeTaskOutput('s-live', 't1')).toEqual({ kind: 'subscribed', iterable, unsubscribe })
  })

  it('reads result pages and durable output from the live task map', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const session = makeTestSession({ meta: { id: 's1', provider: 'test' } })
    session.runtime.tasks.tasks.set('t1', rec({
      taskId: 't1', status: 'completed', runId: 'run-1', result: 'hello world',
    }))
    ctx.sessions.set('s1', session)
    ctx.known.add('s1')

    const page = await ctx.service.readTaskResult('s1', 't1', { runId: 'run-1', offset: 0, limit: 5 })
    expect(page).toMatchObject({ available: true, runId: 'run-1', result: 'hello' })
    await expect(ctx.service.readTaskResult('s1', 't1', { runId: 'other', offset: 0, limit: 5 }))
      .rejects.toMatchObject({ status: 409 })
    await expect(ctx.service.readTaskResult('s1', 'missing', { offset: 0, limit: 5 }))
      .rejects.toMatchObject({ status: 404 })

    const writer = ctx.service.taskOutputStore.writer('s1', 't1')
    writer!.append([{ at: 0, bytes: 4, channel: 'stdout', text: 'out!' }])
    await writer!.finalize()
    const out = await ctx.service.readTaskOutput('s1', 't1', { runId: 'run-1' })
    expect(out).toMatchObject({ available: true, taskId: 't1' })
    if (!out.available) throw new Error('expected available output')
    expect(out.chunks.map((chunk) => chunk.text)).toEqual(['out!'])
    await expect(ctx.service.readTaskOutput('s1', 't1', { runId: 'wrong' }))
      .rejects.toMatchObject({ status: 409 })
  })

  it('reads dormant task records from the sidecar without a live session', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    ctx.known.add('dormant')
    const record = rec({ taskId: 't1', status: 'completed', result: 'disk result' })
    await new TaskResultStore(ctx.stateDir).save('dormant', [record])
    const page = await ctx.service.readTaskResult('dormant', 't1', { offset: 0, limit: 4 })
    expect(page).toMatchObject({ available: true, taskId: 't1', result: 'disk' })
  })
})

describe('SessionTaskWorkService watchers and counts', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  it('keeps subagent count separate from all background work and honours exclusions', () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const session = makeTestSession({ meta: { id: 's1', provider: 'test' } })
    session.runtime.tasks.tasks.set('sub', rec({ taskId: 'sub', taskType: 'subagent' }))
    session.runtime.tasks.tasks.set('shell', rec({ taskId: 'shell', taskType: 'shell' }))
    session.runtime.tasks.tasks.set('fg', rec({ taskId: 'fg', taskType: 'shell', isBackgrounded: false }))
    session.runtime.tasks.tasks.set('ambient', rec({ taskId: 'ambient', taskType: 'subagent', ambient: true }))
    session.runtime.tasks.tasks.set('done', rec({ taskId: 'done', taskType: 'subagent', status: 'completed' }))
    expect(ctx.service.backgroundSubagentCount(session)).toBe(1)
    expect(ctx.service.backgroundWorkCount(session)).toBe(2)
  })

  it('reconciles Stop-hook task state, persists and broadcasts changed info', async () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const session = makeTestSession({ meta: { id: 's1', provider: 'test' } })
    session.runtime.tasks.tasks.set('t1', rec({ taskId: 't1', status: 'running' }))
    ctx.sessions.set('s1', session)

    await ctx.service.reconcileFromStopHook('s1', [])
    expect(session.runtime.tasks.tasks.get('t1')?.status).toBe('stopped')
    expect(ctx.host.broadcastGlobal).toHaveBeenCalledWith({
      kind: 'update',
      session: expect.objectContaining({ id: 's1' }),
    })
    await vi.waitFor(async () => {
      expect(await new TaskResultStore(ctx.stateDir).load('s1')).toEqual([
        expect.objectContaining({ taskId: 't1', status: 'stopped' }),
      ])
    })
  })

  it('seeds a watcher task record and cancels it on real notification', () => {
    const ctx = makeService()
    cleanups.push(ctx.cleanup)
    const session = makeTestSession({ meta: { id: 's1', provider: 'test', cwd: ctx.stateDir } })
    ctx.sessions.set('s1', session)

    ctx.service.startWatcher('s1', 'tu1', 'agent1')
    expect(session.runtime.tasks.tasks.get('agent1')).toMatchObject({
      taskId: 'agent1',
      toolUseId: 'tu1',
      taskType: 'subagent',
      status: 'running',
    })
    ctx.service.cancelWatcher('s1', 'tu1')
    expect(session.runtime.tasks.tasks.has('agent1')).toBe(false)
    ctx.service.stopWatchers('s1')
  })
})
