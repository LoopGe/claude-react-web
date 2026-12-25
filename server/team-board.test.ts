import { describe, expect, it } from 'vitest'
import { diffTeamSnapshots, pickAutoClaimTask } from './team-board.js'
import type { TeamMessage, TeamSnapshot, TeamTask } from '../shared/team.js'

function task(overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id: 'task-1',
    subject: 'Do the thing',
    description: '',
    status: 'pending',
    createdBy: 'lead',
    blockedBy: [],
    writeScopes: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    revision: 1,
    ...overrides,
  }
}

function snapshot(overrides: Partial<TeamSnapshot> = {}): TeamSnapshot {
  return {
    rootId: 'lead',
    rev: 1,
    enabled: true,
    writeScopesMode: 'advisory',
    autoClaim: false,
    staleReminders: false,
    tasks: [],
    messages: [],
    ...overrides,
  }
}

describe('diffTeamSnapshots', () => {
  it('emits a created event with owner/blocked hints and nothing for an unchanged snapshot', () => {
    const prev = snapshot()
    const next = snapshot({
      tasks: [
        task({ id: 'task-1', subject: 'Free' }),
        task({ id: 'task-2', subject: 'Owned', owner: 'worker', revision: 1 }),
        task({ id: 'task-3', subject: 'Blocked', blockedBy: ['task-1'] }),
      ],
    })
    const events = diffTeamSnapshots(prev, next)
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({ kind: 'task', taskId: 'task-1' })
    expect(events[0]!.summary).toBe('task "Free" (task-1) created')
    expect(events[1]!.summary).toBe('task "Owned" (task-2) created — assigned to worker')
    expect(events[2]!.summary).toBe('task "Blocked" (task-3) created — blocked by task-1')
    expect(diffTeamSnapshots(next, next)).toEqual([])
  })

  it('describes task state changes', () => {
    const run = (before: TeamTask, after: TeamTask): string => {
      const events = diffTeamSnapshots(snapshot({ tasks: [before] }), snapshot({ tasks: [after] }))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ kind: 'task', taskId: after.id })
      return events[0]!.summary
    }

    expect(run(
      task({ status: 'pending' }),
      task({ status: 'in_progress', owner: 'worker', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "Do the thing" (task-1) claimed by worker')

    expect(run(
      task({ status: 'in_progress', owner: 'worker' }),
      task({ status: 'pending', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "Do the thing" (task-1) released')

    expect(run(
      task({ status: 'in_progress', owner: 'worker' }),
      task({
        status: 'pending_review',
        owner: 'worker',
        revision: 2,
        updatedAt: 2_000,
        report: { outcome: 'done', summary: 'finished', by: 'worker', at: 2_000 },
      }),
    )).toBe('task "Do the thing" (task-1) pending review — awaiting lead verification')

    expect(run(
      task({ status: 'in_progress', owner: 'worker' }),
      task({
        status: 'in_progress',
        owner: 'worker',
        revision: 2,
        updatedAt: 2_000,
        report: { outcome: 'blocked', summary: 'stuck', blocker: 'missing key', by: 'worker', at: 2_000 },
      }),
    )).toBe('task "Do the thing" (task-1) reported blocked by worker')

    const reportedDone = task({
      status: 'pending_review',
      owner: 'worker',
      revision: 2,
      updatedAt: 2_000,
      report: { outcome: 'done', summary: 'finished', by: 'worker', at: 2_000 },
    })
    expect(run(
      reportedDone,
      task({
        ...reportedDone,
        status: 'completed',
        revision: 3,
        updatedAt: 3_000,
        verification: { decision: 'accepted', by: 'lead', at: 3_000 },
      }),
    )).toBe('task "Do the thing" (task-1) accepted by lead')

    expect(run(
      reportedDone,
      task({
        ...reportedDone,
        status: 'in_progress',
        revision: 3,
        updatedAt: 3_000,
        verification: { decision: 'changes_requested', feedback: 'more tests', by: 'lead', at: 3_000 },
      }),
    )).toBe('task "Do the thing" (task-1) changes requested by lead')

    expect(run(
      task({ status: 'in_progress', owner: 'worker' }),
      task({ status: 'in_progress', owner: 'dev', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "Do the thing" (task-1) reassigned to dev')

    expect(run(
      task({ status: 'pending', owner: 'worker' }),
      task({ status: 'completed', owner: 'worker', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "Do the thing" (task-1) completed')

    expect(run(
      task({ status: 'in_progress', owner: 'worker' }),
      task({ status: 'cancelled', owner: 'worker', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "Do the thing" (task-1) cancelled')

    expect(run(
      task({ status: 'completed', owner: 'worker' }),
      task({ status: 'pending', owner: 'worker', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "Do the thing" (task-1) reopened')

    expect(run(
      task({ subject: 'Old' }),
      task({ subject: 'New', revision: 2, updatedAt: 2_000 }),
    )).toBe('task "New" (task-1) updated')

    const unblockedBefore = task({ id: 'task-2', blockedBy: ['task-1'] })
    const events = diffTeamSnapshots(
      snapshot({ tasks: [task({ id: 'task-1', status: 'in_progress' }), unblockedBefore] }),
      snapshot({ tasks: [task({ id: 'task-1', status: 'completed', revision: 2 }), unblockedBefore] }),
    )
    expect(events.map((event) => event.taskId)).toEqual(['task-1'])
  })

  it('emits exactly one task event for a combined edit, preferring reassign precedence', () => {
    const dep = task({ id: 'task-2', subject: 'Dependency' })
    const before = task({ id: 'task-1', subject: 'Old', owner: 'worker', blockedBy: [] })
    const after = task({
      id: 'task-1', subject: 'New', owner: 'worker2', blockedBy: ['task-2'], revision: 2, updatedAt: 2_000,
    })
    const events = diffTeamSnapshots(
      snapshot({ tasks: [before, dep] }),
      snapshot({ tasks: [after, dep] }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'task', taskId: 'task-1' })
    expect(events[0]!.summary).toBe('task "New" (task-1) reassigned to worker2')
  })

  it('emits deletion only for tasks that left the active set', () => {
    const gone = task({ id: 'task-2', subject: 'Gone' })
    const events = diffTeamSnapshots(
      snapshot({ tasks: [task({ id: 'task-1' }), gone] }),
      snapshot({ tasks: [task({ id: 'task-1' })] }),
    )
    expect(events).toEqual([{ kind: 'task', taskId: 'task-2', summary: 'task "Gone" (task-2) deleted' }])
  })

  it('emits one message event per new message with a clipped preview', () => {
    const message = (seq: number, text: string): TeamMessage => ({
      seq, kind: 'message', from: 'worker', to: 'lead', text, createdAt: 1_000 + seq,
    })
    const long = 'x'.repeat(300)
    const events = diffTeamSnapshots(
      snapshot({ messages: [message(1, 'old')] }),
      snapshot({ messages: [message(1, 'old'), message(2, 'hello\nworld'), message(3, long)] }),
    )
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ kind: 'message', member: 'worker' })
    expect(events[0]!.summary).toBe('message from worker to lead (message): hello world')
    expect(events[1]!.summary.length).toBeLessThan(260)
    expect(events[1]!.summary.endsWith('…')).toBe(true)
  })

  it('emits shutdown events for new requests and state changes only', () => {
    const request = {
      id: 'shutdown-1', memberId: 'm-1', memberName: 'worker', state: 'pending' as const, requestedAt: 1,
    }
    expect(diffTeamSnapshots(snapshot(), snapshot({ shutdownRequests: [request] }))).toEqual([{
      kind: 'shutdown',
      member: 'worker',
      summary: 'shutdown request shutdown-1 for worker pending',
    }])
    expect(diffTeamSnapshots(
      snapshot({ shutdownRequests: [request] }),
      snapshot({ shutdownRequests: [request] }),
    )).toEqual([])
    const approved = { ...request, state: 'approved' as const, respondedAt: 2 }
    expect(diffTeamSnapshots(
      snapshot({ shutdownRequests: [request] }),
      snapshot({ shutdownRequests: [approved] }),
    )).toEqual([{
      kind: 'shutdown',
      member: 'worker',
      summary: 'shutdown request shutdown-1 for worker approved',
    }])
  })

  it('emits one settings event listing the changed fields and nothing for rev-only bumps', () => {
    const events = diffTeamSnapshots(
      snapshot({ rev: 1 }),
      snapshot({ rev: 9, autoClaim: true, staleReminders: true, writeScopesMode: 'enforced' }),
    )
    expect(events).toEqual([{
      kind: 'settings',
      summary: 'team settings: writeScopesMode=enforced, autoClaim=true, staleReminders=true',
    }])
    expect(diffTeamSnapshots(snapshot({ rev: 1 }), snapshot({ rev: 2 }))).toEqual([])
    expect(diffTeamSnapshots(
      snapshot({ enabled: true }),
      snapshot({ enabled: false }),
    )).toEqual([{ kind: 'settings', summary: 'team settings: enabled=false' }])
  })
})

describe('pickAutoClaimTask', () => {
  it('picks the first ready unowned pending task in board order', () => {
    const tasks = [
      task({ id: 'task-1', status: 'in_progress', owner: 'a' }),
      task({ id: 'task-2', status: 'pending', owner: 'b' }),
      task({ id: 'task-3', status: 'pending', owner: 'lead' }),
      task({ id: 'task-4', status: 'pending', blockedBy: ['task-1'] }),
      task({ id: 'task-5', status: 'pending', blockedBy: ['task-9'] }),
      task({ id: 'task-6', status: 'pending', revision: 2 }),
      task({ id: 'task-7', status: 'pending', deletedAt: 5 }),
      task({ id: 'task-8', status: 'pending', revision: 1, blockedBy: ['task-2'] }),
    ]
    expect(pickAutoClaimTask(tasks)?.id).toBe('task-6')
  })

  it('unblocks dependents once their dependency is completed and returns undefined when nothing is ready', () => {
    const dep = task({ id: 'task-1', status: 'in_progress', owner: 'worker' })
    const dependent = task({ id: 'task-2', status: 'pending', blockedBy: ['task-1'] })
    expect(pickAutoClaimTask([dep, dependent])).toBeUndefined()
    const done = task({ id: 'task-1', status: 'completed', owner: 'worker', revision: 2 })
    expect(pickAutoClaimTask([done, dependent])?.id).toBe('task-2')
  })
})
