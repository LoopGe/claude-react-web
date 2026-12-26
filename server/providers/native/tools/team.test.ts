import { describe, expect, it, vi } from 'vitest'
import { TeamToolError, type TeamToolContext, type TeamToolPort } from '../../team-port.js'
import { ToolInputError } from './types.js'
import type { ToolHookPort } from './hook-port.js'
import {
  TEAM_LEAD_ONLY_TOOL_NAMES,
  TEAM_TOOL_NAMES,
  createTeamTools,
  renderTeamPolicy,
} from './team.js'
import type { HookDecision } from '../../../../shared/hooks.js'
import type {
  TeamAgent,
  TeamMessage,
  TeamPermissionRequest,
  TeamPermissionRequestInput,
  TeamShutdownRequest,
  TeamShutdownResponseInput,
  TeamTask,
  TeamWaitEvent,
  TeamWaitResult,
} from '../../../../shared/team.js'

const CTX = { cwd: process.cwd(), signal: new AbortController().signal }

function task(overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id: 'task-1', subject: 'do it', description: '', status: 'pending', createdBy: 'lead',
    blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1, ...overrides,
  }
}

function fakeHooks(decision: HookDecision = { action: 'continue', additionalContext: [] }) {
  return {
    configured: vi.fn(() => false),
    dispatch: vi.fn(async () => decision),
  }
}

function blocked(reason: string): HookDecision {
  return { action: 'block', block: { reason, target: 'model' }, additionalContext: [] }
}

function fakePort(overrides: Partial<TeamToolPort> = {}) {
  const message: TeamMessage = {
    seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'hi', createdAt: 1, delivered: true,
  }
  const member: TeamAgent = {
    name: 'worker', sessionId: 'member-1', role: 'member', phase: 'idle', live: true,
  }
  const port: TeamToolPort = {
    context: vi.fn(() => null),
    spawnMember: vi.fn(async () => ({ sessionId: 'member-1', name: 'worker' })),
    updateMember: vi.fn(async () => member),
    removeMember: vi.fn(async () => ({ sessionId: 'member-1', name: 'worker' })),
    listAgents: vi.fn(async () => [{
      name: 'lead', sessionId: 'lead-1', role: 'lead' as const, phase: 'idle' as const, live: true,
    }]),
    sendMessage: vi.fn(async () => message),
    createTask: vi.fn(async () => task()),
    autoClaim: vi.fn(async () => null),
    listTasks: vi.fn(async () => [task()]),
    getTask: vi.fn(async () => task()),
    updateTask: vi.fn(async () => task({ status: 'completed', revision: 2 })),
    reportTask: vi.fn(async (_sessionId, input) => task({ status: 'pending_review', revision: 2, report: {
      outcome: input.outcome, summary: input.summary, by: 'worker', at: 2,
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      ...(input.blocker !== undefined ? { blocker: input.blocker } : {}),
      ...(input.question !== undefined ? { question: input.question } : {}),
    } })),
    discardTask: vi.fn(async () => {}),
    checkWriteScope: vi.fn(async () => null),
    worktreeStatus: vi.fn(async () => ({
      target: { sessionId: 'lead-1', cwd: '/repo', branch: 'main', headSha: 'abc123', dirty: false },
      worktrees: [{
        memberId: 'member-1', name: 'worker', branch: 'crw/abcdef12', path: '/state/worktrees/member-1',
        baseSha: 'base', headSha: 'tip', ahead: 2, behind: 0, merged: false, available: true, known: true,
        worktreeExists: true, dirty: null, diff: null, files: [], filesTruncated: false, conflicts: [], busy: false,
      }],
    })),
    mergeWorktree: vi.fn(async () => ({
      merged: true, alreadyMerged: false, memberId: 'member-1', branch: 'crw/abcdef12',
      targetBranch: 'main', headSha: 'newsha', files: 1, insertions: 2, deletions: 0,
    })),
    discardWorktree: vi.fn(async () => ({
      memberId: 'member-1', branch: 'crw/abcdef12', branchDeleted: true, worktreeRemoved: true,
      merged: true, discardedCommits: 0, discardedDirtyFiles: 0, cwd: '/repo',
    })),
    respondShutdown: vi.fn(async (_sessionId: string, input: TeamShutdownResponseInput): Promise<TeamShutdownRequest> => ({
      id: input.requestId, memberId: 'member-1', memberName: 'worker',
      state: input.decision === 'approve' ? 'approved' : 'rejected',
      ...(input.reason !== undefined ? { responseReason: input.reason } : {}),
      requestedAt: 1, respondedAt: 2,
    })),
    disbandTeam: vi.fn(async () => ({ removedMembers: 1, removedNames: ['worker'] })),
    waitForTeam: vi.fn(async (): Promise<TeamWaitResult> => ({
      status: 'timeout', elapsedMs: 5, seq: 3, events: [], truncated: false,
    })),
    requestPermission: vi.fn(async (_sessionId: string, input: TeamPermissionRequestInput): Promise<TeamPermissionRequest> => ({
      id: 'perm-1a2b3c4d',
      kind: input.permissionMode !== undefined ? 'permission_mode' : 'allowed_path',
      memberId: 'member-1',
      memberName: input.member,
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      ...(input.allowedPath !== undefined ? { allowedPath: input.allowedPath } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      state: 'pending',
      requestedAt: 1,
    })),
    ...overrides,
  }
  return port
}

function toolOf(port: TeamToolPort, name: string, hooks?: ToolHookPort) {
  const tool = createTeamTools(port, 'lead-1', hooks).find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool
}

describe('createTeamTools', () => {
  it('exposes the seventeen team tools with stable schemas', () => {
    const port = fakePort()
    const tools = createTeamTools(port, 'lead-1')
    expect(tools.map((t) => t.name)).toEqual([
      'team_spawn', 'team_member_update', 'team_remove_member', 'team_list_agents', 'team_send_message',
      'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'team_report',
      'team_worktree_status', 'team_worktree_merge', 'team_worktree_discard',
      'team_shutdown_response', 'team_disband', 'team_wait', 'team_permission_request',
    ])
    expect(new Set(tools.map((t) => t.name))).toEqual(new Set(TEAM_TOOL_NAMES))
    expect(new Set(TEAM_LEAD_ONLY_TOOL_NAMES)).toEqual(
      new Set([
        'team_spawn', 'team_member_update', 'team_remove_member',
        'team_worktree_status', 'team_worktree_merge', 'team_worktree_discard',
        'team_disband', 'team_wait', 'team_permission_request',
      ]),
    )
    const readOnlyNames = new Set([
      'team_list_agents', 'team_task_list', 'team_task_get', 'team_worktree_status', 'team_wait',
    ])
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.guidance.length).toBeGreaterThan(10)
      expect(tool.promptOrder).toBe(190)
      expect(tool.schema).toMatchObject({ type: 'object' })
      expect(tool.readOnlyHint).toBe(readOnlyNames.has(tool.name) ? true : undefined)
    }
    expect(TEAM_LEAD_ONLY_TOOL_NAMES.has('team_report')).toBe(false)
    expect(TEAM_LEAD_ONLY_TOOL_NAMES.has('team_shutdown_response')).toBe(false)
    expect(TEAM_LEAD_ONLY_TOOL_NAMES.has('team_disband')).toBe(true)
    expect(TEAM_LEAD_ONLY_TOOL_NAMES.has('team_wait')).toBe(true)
    expect(TEAM_LEAD_ONLY_TOOL_NAMES.has('team_permission_request')).toBe(true)
    expect(toolOf(port, 'team_permission_request').schema).toMatchObject({
      required: ['member'],
      properties: {
        member: { type: 'string' },
        permissionMode: { type: 'string', enum: ['default', 'auto', 'bypassPermissions'] },
        allowedPath: { type: 'string' },
        reason: { type: 'string' },
      },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_permission_request').readOnlyHint).toBeUndefined()
    expect(toolOf(port, 'team_permission_request').description).toContain('USER')
    expect(toolOf(port, 'team_permission_request').description).toContain('exactly one')
    expect(toolOf(port, 'team_wait').schema).toMatchObject({
      properties: {
        timeoutMs: { type: 'number' },
        sinceSeq: { type: 'number' },
        kinds: {
          type: 'array',
          items: { enum: ['task', 'message', 'shutdown', 'member', 'approval', 'stale', 'settings'] },
        },
        taskId: { type: 'string' },
      },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_wait').description).toContain('timeoutMs')
    expect(toolOf(port, 'team_wait').description).toContain('sinceSeq')
    expect(toolOf(port, 'team_shutdown_response').schema).toMatchObject({
      required: ['requestId', 'decision'],
      properties: {
        requestId: { type: 'string' },
        decision: { enum: ['approve', 'reject'] },
        reason: { type: 'string' },
      },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_disband').schema).toMatchObject({
      required: ['confirm'],
      properties: { confirm: { type: 'boolean' } },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_disband').description).toContain('Destructive')
    expect(toolOf(port, 'team_disband').description).toContain('confirm:true')
    expect(toolOf(port, 'team_shutdown_response').description).toContain('requestId')
    expect(toolOf(port, 'team_member_update').description).toContain('rename')
    expect(toolOf(port, 'team_member_update').description).toContain('shutdown_request')
    expect(toolOf(port, 'team_worktree_status').schema).toMatchObject({
      properties: { member: { type: 'string' } },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_worktree_merge').schema).toMatchObject({
      required: ['member'],
      properties: {
        member: { type: 'string' },
        commitUncommitted: { type: 'boolean' },
        message: { type: 'string' },
      },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_worktree_discard').schema).toMatchObject({
      required: ['member', 'confirm'],
      properties: { member: { type: 'string' }, confirm: { type: 'boolean' } },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_worktree_merge').description).toContain('--no-ff')
    expect(toolOf(port, 'team_worktree_discard').description).toContain('Destructive')
    expect(toolOf(port, 'team_worktree_discard').description).toContain('confirm:true')
    expect(toolOf(port, 'team_list_agents').description).toContain('team_worktree_status')
    expect(toolOf(port, 'team_task_update').schema).toMatchObject({
      required: ['taskId', 'action'],
    })
    expect(toolOf(port, 'team_report').schema).toMatchObject({
      required: ['taskId', 'outcome', 'summary'],
      properties: { outcome: { enum: ['done', 'blocked', 'question'] } },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_task_create').schema).toMatchObject({
      properties: { acceptanceCriteria: { type: 'array', items: { type: 'string' } } },
    })
    expect(toolOf(port, 'team_task_update').schema).toMatchObject({
      properties: {
        acceptanceCriteria: { type: 'array', items: { type: 'string' } },
        feedback: { type: 'string' },
        action: { enum: ['claim', 'release', 'edit', 'complete', 'accept', 'request_changes', 'cancel', 'reopen', 'delete'] },
      },
    })
    expect(toolOf(port, 'team_task_update').description).not.toContain('set_dependencies')
    expect(toolOf(port, 'team_task_update').description).not.toContain('reassign')
    expect(toolOf(port, 'team_task_update').description).toContain('edit with owner')
    expect(toolOf(port, 'team_task_update').description).toContain('lead only')
    expect(toolOf(port, 'team_member_update').schema).toMatchObject({
      required: ['member', 'action'],
      properties: {
        action: { enum: ['stop', 'sleep', 'wake', 'rename', 'shutdown_request'] },
        name: { type: 'string' },
        reason: { type: 'string' },
      },
      additionalProperties: false,
    })
    expect(toolOf(port, 'team_remove_member').schema).toMatchObject({
      required: ['member'],
    })
    expect(toolOf(port, 'team_remove_member').description).toContain('Destructive')
    expect(toolOf(port, 'team_remove_member').description).toContain('permission')
  })

  it('team_spawn forwards name/prompt and returns compact JSON', async () => {
    const port = fakePort()
    const out = await toolOf(port, 'team_spawn').run({ name: 'worker', prompt: 'audit' }, CTX)
    expect(port.spawnMember).toHaveBeenCalledWith('lead-1', { name: 'worker', prompt: 'audit' })
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toEqual({ sessionId: 'member-1', name: 'worker' })
  })

  it('team_spawn forwards isolation and rejects invalid values', async () => {
    const port = fakePort()
    await toolOf(port, 'team_spawn').run({ name: 'worker', isolation: 'worktree' }, CTX)
    expect(port.spawnMember).toHaveBeenCalledWith('lead-1', { name: 'worker', isolation: 'worktree' })
    await expect(toolOf(port, 'team_spawn').run({ name: 'worker', isolation: 'remote' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
  })

  it('team_spawn forwards per-member composition overrides and null clears', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_spawn')
    expect(tool.schema).toMatchObject({
      properties: {
        model: { type: 'string' },
        effort: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        agent: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        permissionMode: { enum: ['default', 'auto', 'bypassPermissions'] },
      },
    })
    await tool.run({
      name: 'worker',
      model: 'm-strong',
      effort: 'high',
      agent: 'reviewer',
      permissionMode: 'default',
    }, CTX)
    expect(port.spawnMember).toHaveBeenCalledWith('lead-1', {
      name: 'worker', model: 'm-strong', effort: 'high', agent: 'reviewer', permissionMode: 'default',
    })

    await tool.run({ name: 'worker', effort: null, agent: null }, CTX)
    expect(port.spawnMember).toHaveBeenLastCalledWith('lead-1', {
      name: 'worker', effort: null, agent: null,
    })
  })

  it('team_spawn rejects malformed composition option types', async () => {
    const tool = toolOf(fakePort(), 'team_spawn')
    await expect(tool.run({ name: 'worker', model: 42 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', effort: true }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', agent: 7 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', permissionMode: 3 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', permissionMode: 'acceptEdits' }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', permissionMode: 'bogus' }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', context: 'branch' }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ name: 'worker', context: 5 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
  })

  it('team_spawn forwards context fresh/fork only when provided and maps TEAM_FORK_UNAVAILABLE', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_spawn')
    expect(tool.schema).toMatchObject({
      properties: { context: { type: 'string', enum: ['fresh', 'fork'] } },
      additionalProperties: false,
    })
    expect(tool.description).toContain('context')
    expect(tool.description).toContain('fork')
    expect(tool.guidance).toContain('context')

    await tool.run({ name: 'worker', context: 'fork', prompt: 'audit' }, CTX)
    expect(port.spawnMember).toHaveBeenLastCalledWith('lead-1', {
      name: 'worker', context: 'fork', prompt: 'audit',
    })
    await tool.run({ name: 'worker', context: 'fresh' }, CTX)
    expect(port.spawnMember).toHaveBeenLastCalledWith('lead-1', { name: 'worker', context: 'fresh' })

    // Omitted context is NOT forwarded to the port.
    vi.mocked(port.spawnMember).mockClear()
    await tool.run({ name: 'worker' }, CTX)
    expect(vi.mocked(port.spawnMember).mock.calls[0][1]).toEqual({ name: 'worker' })
    expect(vi.mocked(port.spawnMember).mock.calls[0][1]).not.toHaveProperty('context')

    // Invalid context is rejected before the port is called.
    vi.mocked(port.spawnMember).mockClear()
    await expect(tool.run({ name: 'worker', context: 'branch' }, CTX))
      .rejects.toThrow('context must be "fresh" or "fork"')
    await expect(tool.run({ name: 'worker', context: 5 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    expect(port.spawnMember).not.toHaveBeenCalled()

    const failing = fakePort({
      spawnMember: vi.fn(async () => {
        throw new TeamToolError('TEAM_FORK_UNAVAILABLE', 'the lead has no completed turn to fork from')
      }),
    })
    const out = await toolOf(failing, 'team_spawn').run({ name: 'worker', context: 'fork' }, CTX)
    expect(out).toEqual({
      text: JSON.stringify({
        error: { code: 'TEAM_FORK_UNAVAILABLE', message: 'the lead has no completed turn to fork from' },
      }),
      isError: true,
    })
  })

  it('team_list_agents and team_send_message call the port', async () => {
    const port = fakePort()
    const listed = await toolOf(port, 'team_list_agents').run({}, CTX)
    expect(JSON.parse(listed.text).agents).toHaveLength(1)
    const sent = await toolOf(port, 'team_send_message').run({ to: 'worker', text: 'go', steer: true }, CTX)
    expect(port.sendMessage).toHaveBeenCalledWith('lead-1', { to: 'worker', text: 'go', steer: true })
    expect(JSON.parse(sent.text).message).toMatchObject({ from: 'lead', to: 'worker' })
  })

  it('team_task_* forwards create/list/get/update shapes', async () => {
    const port = fakePort()
    await toolOf(port, 'team_task_create').run({
      subject: 'A', description: 'desc', owner: 'worker', blockedBy: ['task-0'], writeScopes: ['src/a'],
    }, CTX)
    expect(port.createTask).toHaveBeenCalledWith('lead-1', {
      subject: 'A', description: 'desc', owner: 'worker', blockedBy: ['task-0'], writeScopes: ['src/a'],
    })

    await toolOf(port, 'team_task_list').run({ status: 'pending', owner: 'worker' }, CTX)
    expect(port.listTasks).toHaveBeenCalledWith('lead-1', { status: 'pending', owner: 'worker' })
    await toolOf(port, 'team_task_list').run({}, CTX)
    expect(port.listTasks).toHaveBeenLastCalledWith('lead-1', undefined)

    await toolOf(port, 'team_task_get').run({ taskId: 'task-1' }, CTX)
    expect(port.getTask).toHaveBeenCalledWith('lead-1', 'task-1')

    const updated = await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'edit', subject: 'B', blockedBy: ['task-0'], owner: null,
    }, CTX)
    expect(port.updateTask).toHaveBeenCalledWith('lead-1', {
      taskId: 'task-1', action: 'edit', subject: 'B', blockedBy: ['task-0'], owner: null,
    })
    expect(JSON.parse(updated.text).task).toMatchObject({ id: 'task-1', revision: 2 })

    await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'edit', blockedBy: [], owner: 'worker', acceptanceCriteria: ['x'], notify: false,
    }, CTX)
    expect(port.updateTask).toHaveBeenLastCalledWith('lead-1', {
      taskId: 'task-1', action: 'edit', blockedBy: [], owner: 'worker', acceptanceCriteria: ['x'],
    })
  })

  it('team_task_update rejects the removed set_dependencies and reassign actions', async () => {
    const port = fakePort()
    for (const action of ['set_dependencies', 'reassign']) {
      await expect(toolOf(port, 'team_task_update').run({
        taskId: 'task-1', action, blockedBy: [], owner: 'worker',
      }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(port.updateTask).not.toHaveBeenCalled()
  })

  it('team_task_create notifies a teammate owner by default and skips on notify:false or lead', async () => {
    const port = fakePort({
      createTask: vi.fn(async (_sessionId, input) => task({
        id: 'task-3', subject: 'Ship it', owner: typeof input.owner === 'string' && input.owner !== '' ? input.owner : undefined,
      })),
    })
    const out = await toolOf(port, 'team_task_create').run({ subject: 'Ship it', owner: 'worker' }, CTX)
    expect(port.sendMessage).toHaveBeenCalledTimes(1)
    expect(port.sendMessage).toHaveBeenCalledWith('lead-1', {
      to: 'worker',
      text: 'Task "Ship it" (task-3) has been assigned to you. Claim it and start working.',
    })
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toMatchObject({ task: { id: 'task-3' }, message: { from: 'lead', to: 'worker' } })

    vi.mocked(port.sendMessage).mockClear()
    await toolOf(port, 'team_task_create').run({ subject: 'Quiet', owner: 'worker', notify: false }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    await toolOf(port, 'team_task_create').run({ subject: 'Self', owner: 'lead' }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    await toolOf(port, 'team_task_create').run({ subject: 'Unowned' }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
  })

  it('team_task_create defers auto-claim behind the TaskCreated hook and never double-notifies an auto-claimed owner', async () => {
    const deferred = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-10', subject: 'Auto', status: 'pending' })),
      autoClaim: vi.fn(async () => task({ id: 'task-10', subject: 'Auto', owner: 'worker', status: 'in_progress', revision: 2 })),
    })
    const hooks = fakeHooks()
    const out = await toolOf(deferred, 'team_task_create', hooks).run({ subject: 'Auto' }, CTX)
    expect(deferred.createTask).toHaveBeenCalledWith('lead-1', { subject: 'Auto' }, { deferAutoClaim: true })
    expect(hooks.dispatch).toHaveBeenCalledTimes(1)
    expect(deferred.autoClaim).toHaveBeenCalledTimes(1)
    expect(hooks.dispatch.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deferred.autoClaim).mock.invocationCallOrder[0])
    // The auto-claimed owner already got the auto-claim message — no assignment notice.
    expect(deferred.sendMessage).not.toHaveBeenCalled()
    expect(JSON.parse(out.text)).toMatchObject({ task: { id: 'task-10', owner: 'worker' } })

    // A blocking hook rolls the task back without ever auto-claiming it.
    const blockedPort = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-11', subject: 'Blocked', status: 'pending' })),
      autoClaim: vi.fn(async () => task({ id: 'task-11', owner: 'worker' })),
    })
    const blockedOut = await toolOf(blockedPort, 'team_task_create', fakeHooks(blocked('no'))).run({ subject: 'Blocked' }, CTX)
    expect(blockedOut.isError).toBe(true)
    expect(blockedPort.autoClaim).not.toHaveBeenCalled()
    expect(blockedPort.discardTask).toHaveBeenCalledWith('lead-1', 'task-11')

    // No hook port: no deferral; a task the service already auto-claimed returns as-is with no extra notice.
    const bare = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-12', subject: 'Bare', owner: 'worker', status: 'in_progress', revision: 2 })),
    })
    const bareOut = await toolOf(bare, 'team_task_create').run({ subject: 'Bare' }, CTX)
    expect(bare.createTask).toHaveBeenCalledWith('lead-1', { subject: 'Bare' })
    expect(bare.autoClaim).not.toHaveBeenCalled()
    expect(bare.sendMessage).not.toHaveBeenCalled()
    expect(JSON.parse(bareOut.text)).toMatchObject({ task: { id: 'task-12', owner: 'worker' } })

    // An owned create never defers or triggers auto-claim.
    const owned = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-13', subject: 'Owned', owner: 'worker' })),
    })
    await toolOf(owned, 'team_task_create', fakeHooks()).run({ subject: 'Owned', owner: 'worker' }, CTX)
    expect(owned.createTask).toHaveBeenCalledWith('lead-1', { subject: 'Owned', owner: 'worker' })
    expect(owned.autoClaim).not.toHaveBeenCalled()
  })

  it('team_task_update does not notify an auto-claimed owner after edit with owner:null', async () => {
    const port = fakePort({
      updateTask: vi.fn(async () => task({
        id: 'task-1', subject: 'Edited', owner: 'worker', status: 'in_progress', revision: 2,
      })),
    })
    const out = await toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'edit', owner: null }, CTX)
    expect(port.updateTask).toHaveBeenCalledWith('lead-1', { taskId: 'task-1', action: 'edit', owner: null })
    expect(port.sendMessage).not.toHaveBeenCalled()
    expect(JSON.parse(out.text)).toMatchObject({ task: { id: 'task-1', owner: 'worker' } })
  })

  it('team_task_create keeps the created task when the assignment notice fails to deliver', async () => {
    const port = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-4', subject: 'Audit', owner: 'worker' })),
      sendMessage: vi.fn(async () => {
        throw new TeamToolError('TEAM_TARGET_UNAVAILABLE', 'teammate "worker" is unavailable: asleep')
      }),
    })
    const out = await toolOf(port, 'team_task_create').run({ subject: 'Audit', owner: 'worker' }, CTX)
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toEqual({
      task: expect.objectContaining({ id: 'task-4', owner: 'worker' }),
      notificationError: { code: 'TEAM_TARGET_UNAVAILABLE', message: 'teammate "worker" is unavailable: asleep' },
    })
  })

  it('team_task_update notifies only on edit with an explicit teammate owner', async () => {
    const port = fakePort({
      updateTask: vi.fn(async (_sessionId, input) => task({
        id: 'task-1', subject: 'Audit', owner: input.owner === null ? undefined : (input.owner ?? undefined), revision: 2,
      })),
    })
    const out = await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'edit', owner: 'worker',
    }, CTX)
    expect(port.sendMessage).toHaveBeenCalledWith('lead-1', {
      to: 'worker',
      text: 'Task "Audit" (task-1) has been assigned to you. Claim it and start working.',
    })
    expect(JSON.parse(out.text)).toMatchObject({ task: { id: 'task-1' }, message: { to: 'worker' } })

    vi.mocked(port.sendMessage).mockClear()
    await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'edit', owner: 'worker', notify: false,
    }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    await toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'edit', owner: null }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    // edit without owner (even with notify:true) never notifies.
    await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'edit', subject: 'Renamed', notify: true,
    }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    // assigning to the lead never notifies.
    await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'edit', owner: 'lead',
    }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    // other actions never notify.
    await toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'complete', notify: true }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    await toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'claim', owner: 'worker' }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
  })

  it('maps TeamToolError to compact JSON with a stable code and isError', async () => {
    const port = fakePort({
      updateTask: vi.fn(async () => {
        throw new TeamToolError('TEAM_TASK_STALE_REVISION', 'revision is 2')
      }),
    })
    const out = await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'complete', expectedRevision: 1,
    }, CTX)
    expect(out.isError).toBe(true)
    expect(JSON.parse(out.text)).toEqual({
      error: { code: 'TEAM_TASK_STALE_REVISION', message: 'revision is 2' },
    })
  })

  it('team_member_update forwards member/action and returns the updated member', async () => {
    const port = fakePort()
    for (const action of ['stop', 'sleep', 'wake'] as const) {
      const out = await toolOf(port, 'team_member_update').run({ member: 'worker', action }, CTX)
      expect(port.updateMember).toHaveBeenLastCalledWith('lead-1', { member: 'worker', action })
      expect(out.isError).toBeUndefined()
      expect(JSON.parse(out.text)).toEqual({
        member: { name: 'worker', sessionId: 'member-1', role: 'member', phase: 'idle', live: true },
      })
    }
    // name/reason are ignored for actions that do not use them.
    await toolOf(port, 'team_member_update').run({ member: 'worker', action: 'stop', name: 'x', reason: 'y' }, CTX)
    expect(port.updateMember).toHaveBeenLastCalledWith('lead-1', { member: 'worker', action: 'stop' })
  })

  it('team_member_update forwards rename (name required, trimmed) and shutdown_request (reason)', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_member_update')
    const renamed = await tool.run({ member: 'worker', action: 'rename', name: ' reviewer ' }, CTX)
    expect(port.updateMember).toHaveBeenLastCalledWith('lead-1', {
      member: 'worker', action: 'rename', name: 'reviewer',
    })
    expect(renamed.isError).toBeUndefined()

    await tool.run({ member: 'worker', action: 'shutdown_request', reason: 'wrap up the task' }, CTX)
    expect(port.updateMember).toHaveBeenLastCalledWith('lead-1', {
      member: 'worker', action: 'shutdown_request', reason: 'wrap up the task',
    })
    await tool.run({ member: 'worker', action: 'shutdown_request' }, CTX)
    expect(port.updateMember).toHaveBeenLastCalledWith('lead-1', {
      member: 'worker', action: 'shutdown_request',
    })

    vi.mocked(port.updateMember).mockClear()
    for (const input of [
      { member: 'worker', action: 'rename' },
      { member: 'worker', action: 'rename', name: '' },
      { member: 'worker', action: 'rename', name: '   ' },
    ]) {
      await expect(tool.run(input, CTX)).rejects.toThrow('name is required for rename')
    }
    await expect(tool.run({ member: 'worker', action: 'rename', name: 42 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 'worker', action: 'shutdown_request', reason: 9 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    expect(port.updateMember).not.toHaveBeenCalled()
  })

  it('team_remove_member forwards the member and returns a compact removal result', async () => {
    const port = fakePort()
    const out = await toolOf(port, 'team_remove_member').run({ member: 'worker' }, CTX)
    expect(port.removeMember).toHaveBeenCalledWith('lead-1', 'worker')
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toEqual({ removed: true, member: { sessionId: 'member-1', name: 'worker' } })
  })

  it('maps lifecycle TeamToolError codes to compact JSON with isError', async () => {
    const port = fakePort({
      updateMember: vi.fn(async () => {
        throw new TeamToolError('TEAM_MEMBER_NOT_IDLE', 'teammate "worker" is not idle')
      }),
      removeMember: vi.fn(async () => {
        throw new TeamToolError('TEAM_LEAD_REQUIRED', 'only the lead can perform this action')
      }),
    })
    const sleepOut = await toolOf(port, 'team_member_update').run({ member: 'worker', action: 'sleep' }, CTX)
    expect(sleepOut.isError).toBe(true)
    expect(JSON.parse(sleepOut.text)).toEqual({
      error: { code: 'TEAM_MEMBER_NOT_IDLE', message: 'teammate "worker" is not idle' },
    })
    const removeOut = await toolOf(port, 'team_remove_member').run({ member: 'worker' }, CTX)
    expect(removeOut.isError).toBe(true)
    expect(JSON.parse(removeOut.text)).toEqual({
      error: { code: 'TEAM_LEAD_REQUIRED', message: 'only the lead can perform this action' },
    })
  })

  it('team_report forwards the structured report and returns the updated task', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_report')
    const out = await tool.run({
      taskId: 'task-1',
      outcome: 'done',
      summary: 'Implemented and tested',
      evidence: { files: ['src/a.ts'], tests: [{ command: 'npm test', ok: true }], commit: 'abc123', branch: 'feat/x' },
      expectedRevision: 3,
    }, CTX)
    expect(port.reportTask).toHaveBeenCalledWith('lead-1', {
      taskId: 'task-1',
      outcome: 'done',
      summary: 'Implemented and tested',
      evidence: { files: ['src/a.ts'], tests: [{ command: 'npm test', ok: true }], commit: 'abc123', branch: 'feat/x' },
      expectedRevision: 3,
    })
    expect(out.isError).toBeUndefined()
    const parsed = JSON.parse(out.text)
    expect(parsed.task).toMatchObject({ id: 'task-1', status: 'pending_review', revision: 2 })
    expect(parsed.task.report).toMatchObject({ outcome: 'done', summary: 'Implemented and tested' })

    vi.mocked(port.reportTask).mockClear()
    await tool.run({ taskId: 'task-2', outcome: 'blocked', summary: 'stuck', blocker: 'needs an API key' }, CTX)
    expect(port.reportTask).toHaveBeenLastCalledWith('lead-1', {
      taskId: 'task-2', outcome: 'blocked', summary: 'stuck', blocker: 'needs an API key',
    })
    await tool.run({ taskId: 'task-3', outcome: 'question', summary: 'which branch?', question: 'feat or main?' }, CTX)
    expect(port.reportTask).toHaveBeenLastCalledWith('lead-1', {
      taskId: 'task-3', outcome: 'question', summary: 'which branch?', question: 'feat or main?',
    })
  })

  it('team_report rejects malformed input shapes and maps TEAM_REPORT_INVALID', async () => {
    const port = fakePort({
      reportTask: vi.fn(async () => {
        throw new TeamToolError('TEAM_REPORT_INVALID', 'summary must not be empty')
      }),
    })
    const tool = toolOf(port, 'team_report')
    for (const bad of [
      { taskId: 42, outcome: 'done', summary: 'x' },
      { taskId: 'task-1', outcome: 'shipped', summary: 'x' },
      { taskId: 'task-1', outcome: 'done', summary: 7 },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: null },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: ['a.ts'] },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: { files: 'a.ts' } },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: { tests: 'npm test' } },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: { tests: [{ command: 1, ok: true }] } },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: { tests: [{ command: 'npm test', ok: 'yes' }] } },
      { taskId: 'task-1', outcome: 'done', summary: 'x', evidence: { commit: 9 } },
      { taskId: 'task-1', outcome: 'done', summary: 'x', blocker: 3 },
      { taskId: 'task-1', outcome: 'done', summary: 'x', question: true },
      { taskId: 'task-1', outcome: 'done', summary: 'x', expectedRevision: '3' },
    ]) {
      await expect(tool.run(bad, CTX)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(port.reportTask).not.toHaveBeenCalled()

    const out = await tool.run({ taskId: 'task-1', outcome: 'done', summary: '' }, CTX)
    expect(out).toEqual({
      text: JSON.stringify({ error: { code: 'TEAM_REPORT_INVALID', message: 'summary must not be empty' } }),
      isError: true,
    })
  })

  it('team_task_create forwards acceptanceCriteria and dispatches TaskCreated before the assignment notice', async () => {
    const port = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-5', subject: 'Scoped', description: 'do scoped', owner: 'worker' })),
    })
    const hooks = fakeHooks()
    const out = await toolOf(port, 'team_task_create', hooks).run({
      subject: 'Scoped', description: 'do scoped', owner: 'worker', acceptanceCriteria: ['tests pass', 'no regressions'],
    }, CTX)
    expect(port.createTask).toHaveBeenCalledWith('lead-1', {
      subject: 'Scoped', description: 'do scoped', owner: 'worker', acceptanceCriteria: ['tests pass', 'no regressions'],
    })
    expect(hooks.dispatch).toHaveBeenCalledWith('TaskCreated', {
      task_id: 'task-5', task_subject: 'Scoped', task_description: 'do scoped',
    }, CTX.signal)
    expect(hooks.dispatch.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(port.sendMessage).mock.invocationCallOrder[0])
    expect(port.updateTask).not.toHaveBeenCalled()
    expect(port.discardTask).not.toHaveBeenCalled()
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toMatchObject({ task: { id: 'task-5' }, message: { to: 'worker' } })

    // No hook port: nothing is dispatched and nothing is rolled back.
    const bare = fakePort({ createTask: vi.fn(async () => task({ id: 'task-6' })) })
    await toolOf(bare, 'team_task_create').run({ subject: 'Bare' }, CTX)
    expect(bare.discardTask).not.toHaveBeenCalled()
  })

  it('team_task_create rolls the task back on a blocking TaskCreated hook and never notifies the owner', async () => {
    const port = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-7', subject: 'Blocked', owner: 'worker' })),
    })
    const hooks = fakeHooks(blocked('policy says no'))
    const out = await toolOf(port, 'team_task_create', hooks).run({ subject: 'Blocked', owner: 'worker' }, CTX)
    expect(out).toEqual({
      text: 'Task "Blocked" (task-7) was not created: policy says no',
      isError: true,
    })
    expect(port.discardTask).toHaveBeenCalledWith('lead-1', 'task-7')
    expect(port.sendMessage).not.toHaveBeenCalled()
  })

  it('team_task_create rolls back even when the hook dispatch throws or the rollback fails', async () => {
    const port = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-8', subject: 'Throws', owner: 'worker' })),
    })
    const hooks = fakeHooks()
    hooks.dispatch.mockRejectedValueOnce(new Error('hook runner exploded'))
    await expect(toolOf(port, 'team_task_create', hooks).run({ subject: 'Throws', owner: 'worker' }, CTX))
      .rejects.toThrow('hook runner exploded')
    expect(port.discardTask).toHaveBeenCalledWith('lead-1', 'task-8')
    expect(port.sendMessage).not.toHaveBeenCalled()

    const failingRollback = fakePort({
      createTask: vi.fn(async () => task({ id: 'task-9', subject: 'Stuck', owner: 'worker' })),
      discardTask: vi.fn(async () => {
        throw new TeamToolError('TEAM_TASK_UNAUTHORIZED', 'nope')
      }),
    })
    const blockedHooks = fakeHooks(blocked('still no'))
    const out = await toolOf(failingRollback, 'team_task_create', blockedHooks).run({ subject: 'Stuck', owner: 'worker' }, CTX)
    expect(out).toEqual({
      text: 'Task "Stuck" (task-9) was not created: still no',
      isError: true,
    })
    expect(failingRollback.sendMessage).not.toHaveBeenCalled()
  })

  it('team_task_update forwards acceptanceCriteria and feedback', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_task_update')
    await tool.run({
      taskId: 'task-1', action: 'edit', acceptanceCriteria: ['unit tests green'],
    }, CTX)
    expect(port.updateTask).toHaveBeenLastCalledWith('lead-1', {
      taskId: 'task-1', action: 'edit', acceptanceCriteria: ['unit tests green'],
    })
    await tool.run({
      taskId: 'task-1', action: 'request_changes', feedback: 'add a regression test',
    }, CTX)
    expect(port.updateTask).toHaveBeenLastCalledWith('lead-1', {
      taskId: 'task-1', action: 'request_changes', feedback: 'add a regression test',
    })
    await tool.run({ taskId: 'task-1', action: 'accept', feedback: 'looks good' }, CTX)
    expect(port.updateTask).toHaveBeenLastCalledWith('lead-1', {
      taskId: 'task-1', action: 'accept', feedback: 'looks good',
    })
  })

  it('team_task_update dispatches TaskCompleted before complete and accept', async () => {
    const leadCtx = { rootId: 'lead-1', selfId: 'lead-1', name: 'lead', role: 'lead' as const, enabled: true, writeScopesMode: 'advisory' as const, autoClaim: false, staleReminders: false }
    const port = fakePort({
      context: vi.fn(() => leadCtx),
      getTask: vi.fn()
        .mockResolvedValueOnce(task({ id: 'task-2', subject: 'Existing', description: 'old desc', status: 'in_progress' }))
        .mockResolvedValueOnce(task({ id: 'task-2', subject: 'Existing', description: 'old desc', status: 'pending_review' })),
    })
    const hooks = fakeHooks()
    const out = await toolOf(port, 'team_task_update', hooks).run({
      taskId: 'task-2', action: 'complete', subject: 'Renamed',
    }, CTX)
    expect(port.getTask).toHaveBeenCalledWith('lead-1', 'task-2')
    expect(hooks.dispatch).toHaveBeenCalledWith('TaskCompleted', {
      task_id: 'task-2', task_subject: 'Existing', task_description: 'old desc',
    }, CTX.signal)
    expect(hooks.dispatch.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(port.updateTask).mock.invocationCallOrder[0])
    expect(out.isError).toBeUndefined()

    vi.mocked(hooks.dispatch).mockClear()
    vi.mocked(port.updateTask).mockClear()
    await toolOf(port, 'team_task_update', hooks).run({ taskId: 'task-2', action: 'accept' }, CTX)
    expect(hooks.dispatch).toHaveBeenCalledWith('TaskCompleted', {
      task_id: 'task-2', task_subject: 'Existing', task_description: 'old desc',
    }, CTX.signal)
    expect(port.updateTask).toHaveBeenCalledWith('lead-1', { taskId: 'task-2', action: 'accept' })
  })

  it('team_task_update returns a hook block without mutating the task', async () => {
    const leadCtx = { rootId: 'lead-1', selfId: 'lead-1', name: 'lead', role: 'lead' as const, enabled: true, writeScopesMode: 'advisory' as const, autoClaim: false, staleReminders: false }
    for (const action of ['complete', 'accept'] as const) {
      const port = fakePort({
        context: vi.fn(() => leadCtx),
        getTask: vi.fn(async () => task({
          id: 'task-3', subject: 'Gated', status: action === 'accept' ? 'pending_review' : 'in_progress',
        })),
      })
      vi.mocked(port.updateTask).mockClear()
      const hooks = fakeHooks(blocked('criteria unmet'))
      const out = await toolOf(port, 'team_task_update', hooks).run({ taskId: 'task-3', action }, CTX)
      expect(out).toEqual({
        text: 'Task "Gated" (task-3) was not completed: criteria unmet',
        isError: true,
      })
      expect(port.updateTask).not.toHaveBeenCalled()
    }
  })

  it('team_task_update skips TaskCompleted hooks for transitions the backend will refuse', async () => {
    const leadCtx = { rootId: 'lead-1', selfId: 'lead-1', name: 'lead', role: 'lead' as const, enabled: true, writeScopesMode: 'advisory' as const, autoClaim: false, staleReminders: false }
    const memberCtx = { rootId: 'lead-1', selfId: 'member-1', name: 'worker', role: 'member' as const, enabled: true, writeScopesMode: 'advisory' as const, autoClaim: false, staleReminders: false }
    const hooks = fakeHooks()

    // A member attempting accept never reaches the TaskCompleted hook.
    const memberAccept = fakePort({
      context: vi.fn(() => memberCtx),
      getTask: vi.fn(async () => task({ id: 'task-4', status: 'pending_review', owner: 'worker' })),
    })
    await toolOf(memberAccept, 'team_task_update', hooks).run({ taskId: 'task-4', action: 'accept' }, CTX)
    expect(hooks.dispatch).not.toHaveBeenCalled()

    // complete on pending_review / cancelled, stale CAS, incomplete deps, or
    // a non-owner member all skip the hook.
    for (const [overrides, input] of [
      [{ getTask: vi.fn(async () => task({ id: 'task-5', status: 'pending_review' })) }, { taskId: 'task-5', action: 'complete' }],
      [{ getTask: vi.fn(async () => task({ id: 'task-5', status: 'cancelled' })) }, { taskId: 'task-5', action: 'complete' }],
      [{ getTask: vi.fn(async () => task({ id: 'task-5', status: 'in_progress', revision: 3 })) }, { taskId: 'task-5', action: 'complete', expectedRevision: 2 }],
      [{
        getTask: vi.fn(async () => task({ id: 'task-5', status: 'in_progress', blockedBy: ['task-1'] })),
        listTasks: vi.fn(async () => [task({ id: 'task-1', status: 'in_progress' })]),
      }, { taskId: 'task-5', action: 'complete' }],
    ] as const) {
      vi.mocked(hooks.dispatch).mockClear()
      const port = fakePort({ context: vi.fn(() => leadCtx), ...overrides })
      await toolOf(port, 'team_task_update', hooks).run(input as Record<string, unknown>, CTX)
      expect(hooks.dispatch).not.toHaveBeenCalled()
    }

    const nonOwner = fakePort({
      context: vi.fn(() => memberCtx),
      getTask: vi.fn(async () => task({ id: 'task-6', status: 'in_progress', owner: 'other' })),
    })
    await toolOf(nonOwner, 'team_task_update', hooks).run({ taskId: 'task-6', action: 'complete' }, CTX)
    expect(hooks.dispatch).not.toHaveBeenCalled()
  })

  it('team_task_update does not dispatch TaskCompleted for other actions', async () => {
    const port = fakePort()
    const hooks = fakeHooks()
    for (const input of [
      { taskId: 'task-1', action: 'request_changes', feedback: 'nope' },
      { taskId: 'task-1', action: 'edit', owner: 'worker' },
      { taskId: 'task-1', action: 'claim' },
    ]) {
      await toolOf(port, 'team_task_update', hooks).run(input, CTX)
    }
    expect(hooks.dispatch).not.toHaveBeenCalled()
    expect(port.getTask).not.toHaveBeenCalled()
  })

  it('team_worktree_status forwards the optional member filter and returns target + worktrees', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_worktree_status')
    const all = await tool.run({}, CTX)
    expect(port.worktreeStatus).toHaveBeenCalledWith('lead-1', undefined)
    expect(all.isError).toBeUndefined()
    expect(JSON.parse(all.text)).toMatchObject({
      target: { sessionId: 'lead-1', branch: 'main' },
      worktrees: [{ memberId: 'member-1', name: 'worker', branch: 'crw/abcdef12', ahead: 2, merged: false }],
    })

    await tool.run({ member: 'worker' }, CTX)
    expect(port.worktreeStatus).toHaveBeenLastCalledWith('lead-1', { member: 'worker' })
  })

  it('team_worktree_merge forwards member/commitUncommitted/message and returns the merge result', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_worktree_merge')
    const plain = await tool.run({ member: 'worker' }, CTX)
    expect(port.mergeWorktree).toHaveBeenCalledWith('lead-1', { member: 'worker' })
    expect(plain.isError).toBeUndefined()
    expect(JSON.parse(plain.text)).toMatchObject({
      merged: true, alreadyMerged: false, memberId: 'member-1', branch: 'crw/abcdef12', targetBranch: 'main',
    })

    await tool.run({ member: 'worker', commitUncommitted: true, message: 'team: worker worktree' }, CTX)
    expect(port.mergeWorktree).toHaveBeenLastCalledWith('lead-1', {
      member: 'worker', commitUncommitted: true, message: 'team: worker worktree',
    })
    await tool.run({ member: 'worker', commitUncommitted: false }, CTX)
    expect(port.mergeWorktree).toHaveBeenLastCalledWith('lead-1', { member: 'worker', commitUncommitted: false })
  })

  it('team_worktree_discard requires confirm:true and forwards member/confirm', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_worktree_discard')
    const out = await tool.run({ member: 'worker', confirm: true }, CTX)
    expect(port.discardWorktree).toHaveBeenCalledWith('lead-1', { member: 'worker', confirm: true })
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toMatchObject({
      memberId: 'member-1', branch: 'crw/abcdef12', branchDeleted: true, worktreeRemoved: true, merged: true,
    })

    for (const confirm of [false, undefined, 'true', 1]) {
      vi.mocked(port.discardWorktree).mockClear()
      await expect(tool.run({ member: 'worker', ...(confirm !== undefined ? { confirm } : {}) }, CTX))
        .rejects.toThrow('confirm must be true to discard a teammate worktree')
      expect(port.discardWorktree).not.toHaveBeenCalled()
    }
  })

  it('team_shutdown_response forwards approve/reject and returns the updated request', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_shutdown_response')
    const approved = await tool.run({ requestId: 'shutdown-1a2b3c4d', decision: 'approve' }, CTX)
    expect(port.respondShutdown).toHaveBeenCalledWith('lead-1', {
      requestId: 'shutdown-1a2b3c4d', decision: 'approve',
    })
    expect(approved.isError).toBeUndefined()
    expect(JSON.parse(approved.text)).toEqual({
      request: {
        id: 'shutdown-1a2b3c4d', memberId: 'member-1', memberName: 'worker',
        state: 'approved', requestedAt: 1, respondedAt: 2,
      },
    })

    await tool.run({
      requestId: 'shutdown-1a2b3c4d', decision: 'reject', reason: 'still testing',
    }, CTX)
    expect(port.respondShutdown).toHaveBeenLastCalledWith('lead-1', {
      requestId: 'shutdown-1a2b3c4d', decision: 'reject', reason: 'still testing',
    })
  })

  it('team_shutdown_response rejects malformed input and maps TeamToolError codes', async () => {
    const port = fakePort({
      respondShutdown: vi.fn(async () => {
        throw new TeamToolError('TEAM_SHUTDOWN_UNAUTHORIZED', 'only the requested teammate can respond')
      }),
    })
    const tool = toolOf(port, 'team_shutdown_response')
    for (const bad of [
      { requestId: 42, decision: 'approve' },
      { requestId: 'shutdown-1', decision: 'maybe' },
      { requestId: 'shutdown-1' },
      { requestId: 'shutdown-1', decision: 'reject', reason: 5 },
    ]) {
      await expect(tool.run(bad, CTX)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(port.respondShutdown).not.toHaveBeenCalled()

    const out = await tool.run({ requestId: 'shutdown-1', decision: 'approve' }, CTX)
    expect(out).toEqual({
      text: JSON.stringify({
        error: { code: 'TEAM_SHUTDOWN_UNAUTHORIZED', message: 'only the requested teammate can respond' },
      }),
      isError: true,
    })
  })

  it('team_disband requires confirm:true, forwards and returns the disband result', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_disband')
    const out = await tool.run({ confirm: true }, CTX)
    expect(port.disbandTeam).toHaveBeenCalledWith('lead-1', { confirm: true })
    expect(out.isError).toBeUndefined()
    expect(JSON.parse(out.text)).toEqual({ removedMembers: 1, removedNames: ['worker'] })

    for (const confirm of [false, undefined, 'true', 1]) {
      vi.mocked(port.disbandTeam).mockClear()
      await expect(tool.run({ ...(confirm !== undefined ? { confirm } : {}) }, CTX))
        .rejects.toThrow('confirm must be true to disband the team')
      expect(port.disbandTeam).not.toHaveBeenCalled()
    }
  })

  it('maps disband TeamToolError codes to compact JSON with isError', async () => {
    const port = fakePort({
      disbandTeam: vi.fn(async () => {
        throw new TeamToolError('TEAM_LEAD_REQUIRED', 'only the lead can disband the team')
      }),
    })
    const out = await toolOf(port, 'team_disband').run({ confirm: true }, CTX)
    expect(out).toEqual({
      text: JSON.stringify({
        error: { code: 'TEAM_LEAD_REQUIRED', message: 'only the lead can disband the team' },
      }),
      isError: true,
    })
  })

  it('maps worktree TeamToolError codes to compact JSON with isError', async () => {
    const port = fakePort({
      worktreeStatus: vi.fn(async () => {
        throw new TeamToolError('TEAM_WORKTREE_UNAVAILABLE', 'teammate "ghost" is not worktree-isolated')
      }),
      mergeWorktree: vi.fn(async () => {
        throw new TeamToolError('TEAM_WORKTREE_CONFLICT', 'merge conflict in 1 file: src/a.ts')
      }),
      discardWorktree: vi.fn(async () => {
        throw new TeamToolError('TEAM_WORKTREE_BUSY', 'teammate "worker" is working')
      }),
    })
    const statusOut = await toolOf(port, 'team_worktree_status').run({ member: 'ghost' }, CTX)
    expect(statusOut).toEqual({
      text: JSON.stringify({
        error: { code: 'TEAM_WORKTREE_UNAVAILABLE', message: 'teammate "ghost" is not worktree-isolated' },
      }),
      isError: true,
    })
    const mergeOut = await toolOf(port, 'team_worktree_merge').run({ member: 'worker' }, CTX)
    expect(mergeOut.isError).toBe(true)
    expect(JSON.parse(mergeOut.text)).toEqual({
      error: { code: 'TEAM_WORKTREE_CONFLICT', message: 'merge conflict in 1 file: src/a.ts' },
    })
    const discardOut = await toolOf(port, 'team_worktree_discard').run({ member: 'worker', confirm: true }, CTX)
    expect(discardOut.isError).toBe(true)
    expect(JSON.parse(discardOut.text)).toEqual({
      error: { code: 'TEAM_WORKTREE_BUSY', message: 'teammate "worker" is working' },
    })
  })

  it('team_wait forwards timeoutMs/sinceSeq/kinds/taskId and ctx.signal', async () => {
    const events: TeamWaitEvent[] = [
      { seq: 4, at: 10, kind: 'task', taskId: 'task-1', member: 'worker', summary: 'task "A" (task-1) reported done by worker' },
    ]
    const port = fakePort({
      waitForTeam: vi.fn(async (): Promise<TeamWaitResult> => ({
        status: 'event', elapsedMs: 12, seq: 4, events, truncated: false,
      })),
    })
    const tool = toolOf(port, 'team_wait')
    const bare = await tool.run({}, CTX)
    expect(port.waitForTeam).toHaveBeenCalledWith('lead-1', {}, CTX.signal)
    expect(bare.isError).toBeUndefined()
    expect(JSON.parse(bare.text)).toEqual({ status: 'event', elapsedMs: 12, seq: 4, events, truncated: false })

    await tool.run({ timeoutMs: 0, sinceSeq: 3, kinds: ['task', 'message'], taskId: 'task-1' }, CTX)
    expect(port.waitForTeam).toHaveBeenLastCalledWith('lead-1', {
      timeoutMs: 0, sinceSeq: 3, kinds: ['task', 'message'], taskId: 'task-1',
    }, CTX.signal)
  })

  it('team_wait rejects malformed input and maps TEAM_WAIT_INVALID', async () => {
    const port = fakePort({
      waitForTeam: vi.fn(async () => {
        throw new TeamToolError('TEAM_WAIT_INVALID', 'timeoutMs must be an integer between 0 and 60000')
      }),
    })
    const tool = toolOf(port, 'team_wait')
    for (const bad of [
      { timeoutMs: '30000' },
      { timeoutMs: Number.NaN },
      { sinceSeq: '1' },
      { sinceSeq: Number.POSITIVE_INFINITY },
      { kinds: 'task' },
      { kinds: ['task', 'bogus'] },
      { kinds: [1] },
      { taskId: 42 },
    ]) {
      await expect(tool.run(bad, CTX)).rejects.toBeInstanceOf(ToolInputError)
    }
    expect(port.waitForTeam).not.toHaveBeenCalled()

    const out = await tool.run({ timeoutMs: -1 }, CTX)
    expect(out).toEqual({
      text: JSON.stringify({
        error: { code: 'TEAM_WAIT_INVALID', message: 'timeoutMs must be an integer between 0 and 60000' },
      }),
      isError: true,
    })
  })

  it('team_permission_request forwards a mode or path proposal and returns { request }', async () => {
    const port = fakePort()
    const tool = toolOf(port, 'team_permission_request')
    const modeOut = await tool.run({ member: 'worker', permissionMode: 'auto', reason: 'needs to run tests' }, CTX)
    expect(port.requestPermission).toHaveBeenCalledWith('lead-1', {
      member: 'worker', permissionMode: 'auto', reason: 'needs to run tests',
    })
    expect(modeOut.isError).toBeUndefined()
    expect(JSON.parse(modeOut.text)).toEqual({
      request: {
        id: 'perm-1a2b3c4d', kind: 'permission_mode', memberId: 'member-1', memberName: 'worker',
        permissionMode: 'auto', reason: 'needs to run tests', state: 'pending', requestedAt: 1,
      },
    })

    const pathOut = await tool.run({ member: 'worker', allowedPath: '/repo/shared' }, CTX)
    expect(port.requestPermission).toHaveBeenLastCalledWith('lead-1', {
      member: 'worker', allowedPath: '/repo/shared',
    })
    expect(JSON.parse(pathOut.text)).toMatchObject({
      request: { kind: 'allowed_path', allowedPath: '/repo/shared', state: 'pending' },
    })
  })

  it('team_permission_request rejects malformed input and maps TeamToolError codes', async () => {
    const port = fakePort({
      requestPermission: vi.fn(async () => {
        throw new TeamToolError('TEAM_PERMISSION_PINNED', 'permissionMode is pinned by the agent preset')
      }),
    })
    const tool = toolOf(port, 'team_permission_request')
    await expect(tool.run({}, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 42, permissionMode: 'auto' }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 'worker' }, CTX)).rejects.toThrow('provide exactly one of permissionMode or allowedPath')
    await expect(tool.run({ member: 'worker', permissionMode: 'auto', allowedPath: '/repo' }, CTX))
      .rejects.toThrow('provide exactly one of permissionMode or allowedPath')
    await expect(tool.run({ member: 'worker', permissionMode: 'acceptEdits' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 'worker', permissionMode: 'bogus' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 'worker', permissionMode: 1 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 'worker', allowedPath: 7 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(tool.run({ member: 'worker', permissionMode: 'auto', reason: 5 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    expect(port.requestPermission).not.toHaveBeenCalled()

    const out = await tool.run({ member: 'worker', permissionMode: 'auto' }, CTX)
    expect(out).toEqual({
      text: JSON.stringify({
        error: { code: 'TEAM_PERMISSION_PINNED', message: 'permissionMode is pinned by the agent preset' },
      }),
      isError: true,
    })
  })

  it('maps TEAM_PERMISSION_INVALID to compact JSON with isError', async () => {
    const port = fakePort({
      requestPermission: vi.fn(async () => {
        throw new TeamToolError('TEAM_PERMISSION_INVALID', 'mode is broader than the lead\'s own')
      }),
    })
    const out = await toolOf(port, 'team_permission_request').run({
      member: 'worker', permissionMode: 'bypassPermissions',
    }, CTX)
    expect(out.isError).toBe(true)
    expect(JSON.parse(out.text)).toEqual({
      error: { code: 'TEAM_PERMISSION_INVALID', message: 'mode is broader than the lead\'s own' },
    })
  })

  it('rejects malformed worktree tool input with ToolInputError', async () => {
    const port = fakePort()
    await expect(toolOf(port, 'team_worktree_status').run({ member: 42 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_worktree_merge').run({}, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_worktree_merge').run({ member: 42 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_worktree_merge').run({ member: 'worker', commitUncommitted: 'yes' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_worktree_merge').run({ member: 'worker', message: 7 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_worktree_discard').run({ member: 7, confirm: true }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_worktree_discard').run({ member: 'worker' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    expect(port.worktreeStatus).not.toHaveBeenCalled()
    expect(port.mergeWorktree).not.toHaveBeenCalled()
    expect(port.discardWorktree).not.toHaveBeenCalled()
  })

  it('rejects malformed tool input with ToolInputError', async () => {
    const port = fakePort()
    await expect(toolOf(port, 'team_spawn').run({ name: 42 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'explode' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_create').run({ subject: 'x', blockedBy: 'task-1' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_create').run({ subject: 'x', notify: 'yes' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'edit', notify: 1 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_member_update').run({ member: 42, action: 'stop' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_member_update').run({ member: 'worker', action: 'explode' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_member_update').run({ member: 'worker' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_remove_member').run({ member: 42 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_remove_member').run({}, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_create').run({ subject: 'x', acceptanceCriteria: 'tests pass' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'edit', acceptanceCriteria: [1] }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'request_changes', feedback: 42 }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
  })
})

describe('renderTeamPolicy', () => {
  const lead: TeamToolContext = {
    rootId: 'lead-1', selfId: 'lead-1', name: 'lead', role: 'lead', enabled: true,
    writeScopesMode: 'advisory', autoClaim: false, staleReminders: false,
  }
  const member: TeamToolContext = {
    rootId: 'lead-1', selfId: 'member-1', name: 'worker', role: 'member', enabled: true,
    writeScopesMode: 'advisory', autoClaim: false, staleReminders: false,
  }

  it('differentiates lead and member responsibilities', () => {
    const leadText = renderTeamPolicy(lead)
    expect(leadText).toContain('# Agent Team')
    expect(leadText).toContain('You are the team lead')
    expect(leadText).toContain('team_spawn')
    expect(leadText).toContain('writeScopes')
    expect(leadText).toContain('team_member_update')
    expect(leadText).toContain('`stop` interrupts')
    expect(leadText).toContain('`sleep` unloads an idle teammate')
    expect(leadText).toContain('`wake` restores a dormant/slept teammate without starting a turn')
    expect(leadText).toContain('team_remove_member')
    expect(leadText).toContain('destructive')
    expect(leadText).toContain('user permission')
    expect(leadText).toContain('Per-member composition')
    expect(leadText).toContain('bypassPermissions')
    expect(leadText).toContain('pins win')
    expect(leadText).toContain('effective configuration (model, effort, permissionMode, agent)')
    expect(leadText).toContain('team_report')
    expect(leadText).toContain('pending_review')
    expect(leadText).toContain('accept')
    expect(leadText).toContain('request_changes')
    expect(leadText).toContain('acceptanceCriteria')
    expect(leadText).toContain('team_worktree_status')
    expect(leadText).toContain('team_worktree_merge')
    expect(leadText).toContain('team_worktree_discard')
    expect(leadText).toContain('--no-ff')
    expect(leadText).toContain('commitUncommitted:true')
    expect(leadText).toContain('TEAM_WORKTREE_')
    expect(leadText).toContain('`rename`')
    expect(leadText).toContain('shutdown_request')
    expect(leadText).toContain('team_shutdown_response')
    expect(leadText).toContain('team_disband')
    expect(leadText).toContain('confirm:true')
    expect(leadText).toContain('keeps your lead session')
    expect(leadText).toContain('team_wait')
    expect(leadText).toContain('sinceSeq')
    expect(leadText).toContain('team_permission_request')
    expect(leadText).toContain('ask the USER')
    expect(leadText).toContain('must not be broader than your own')
    expect(leadText).toContain('pins permissionMode')
    expect(leadText).toContain('approves or rejects on the Team page')
    expect(leadText).toContain('`context`')
    expect(leadText).toContain('`"fork"` inherits your completed conversation history')
    expect(leadText).toContain('needs at least one completed turn and costs more tokens')
    expect(leadText).not.toContain('Auto-claim is ON')
    expect(leadText).not.toContain('Stale reminders are ON')

    const memberText = renderTeamPolicy(member)
    expect(memberText).toContain('You are teammate "worker"')
    expect(memberText).toContain('You cannot spawn more teammates')
    expect(memberText).not.toContain('team_spawn')
    expect(memberText).toContain('cannot manage members')
    expect(memberText).toContain('shared team task board')
    expect(memberText).toContain('team_report')
    expect(memberText).toContain('pending_review')
    expect(memberText).toContain('team_shutdown_response')
    expect(memberText).toContain('Graceful shutdown')
    expect(memberText).toContain('requires a `reason`')
    expect(memberText).toContain('explain the need to the lead')
    expect(memberText).toContain('members cannot request permissions themselves')
    expect(memberText).not.toContain('team_member_update')
    expect(memberText).not.toContain('team_remove_member')
    expect(memberText).not.toContain('team_disband')
    expect(memberText).not.toContain('team_wait')
    expect(memberText).not.toContain('team_permission_request')
    expect(memberText).not.toContain('Per-member composition')
    expect(memberText).not.toContain('team_worktree_status')
    expect(memberText).not.toContain('team_worktree_merge')
    expect(memberText).not.toContain('team_worktree_discard')
    expect(memberText).not.toContain('Auto-claim is ON')
    expect(memberText).not.toContain('Stale reminders are ON')
  })

  it('mentions auto-claim and stale-reminder settings only when they are enabled', () => {
    const leadClaim = renderTeamPolicy({ ...lead, autoClaim: true })
    expect(leadClaim).toContain('Auto-claim is ON: when a teammate finishes a turn it automatically claims the next ready unowned pending task')
    expect(leadClaim).not.toContain('Stale reminders are ON')

    const memberClaim = renderTeamPolicy({ ...member, autoClaim: true })
    expect(memberClaim).toContain('Auto-claim is ON: while you are idle the board may auto-claim the next ready unowned pending task for you')
    expect(memberClaim).toContain('team_report')

    const leadStale = renderTeamPolicy({ ...lead, staleReminders: true })
    expect(leadStale).toContain('Stale reminders are ON: you receive a `Team notice: task board: ...` notice')
    expect(leadStale).not.toContain('Auto-claim is ON')

    const memberStale = renderTeamPolicy({ ...member, staleReminders: true })
    expect(memberStale).not.toContain('Stale reminders are ON')
    expect(memberStale).not.toContain('Auto-claim is ON')
  })

  it('states the coordination invariants: advisory scopes, no wake on task changes, no team ops in nested runs', () => {
    for (const ctx of [lead, member]) {
      const text = renderTeamPolicy(ctx)
      expect(text).toContain('advisory coordination hints')
      expect(text).toContain('Assigning a task to a teammate')
      expect(text).toContain('team_task_update` edit with owner')
      expect(text).toContain('notify:false')
      expect(text).toContain('Other task changes (edits without owner, status, dependencies) do not wake anyone')
      expect(text).toContain('only the lead can change a task\'s owner (edit with owner)')
      expect(text).toContain('cannot be claimed, released, have its owner changed, or completed')
      expect(text).toContain('Nested `Agent`/`Task` runs have no Team tools')
      expect(text).toContain('team_send_message')
      expect(text).toContain('team_task_update')
      expect(text).toContain('expectedRevision')
      expect(text).toContain('answered by the user')
      expect(text).toContain('cannot approve')
      expect(text).toContain('Task hooks')
      expect(text).toContain('TaskCreated')
      expect(text).toContain('TaskCompleted')
      expect(text).toContain('pending_review')
      expect(text).toContain('acceptanceCriteria')
    }
    expect(renderTeamPolicy(lead)).toContain('team_wait')
    expect(renderTeamPolicy(lead)).toContain('Do not poll in a tight loop')
  })

  it('describes enforced writeScopes for both roles, including the tool boundary', () => {
    const leadText = renderTeamPolicy({ ...lead, writeScopesMode: 'enforced' })
    expect(leadText).toContain('enforcement is ON for teammates')
    expect(leadText).toContain('Write/Edit/NotebookEdit')
    expect(leadText).toContain('You (the lead) are not restricted')
    expect(leadText).toContain('Bash, PowerShell, MCP and other tools are NOT constrained')
    expect(leadText).not.toContain('advisory coordination hints')

    const memberText = renderTeamPolicy({ ...member, writeScopesMode: 'enforced' })
    expect(memberText).toContain('your Write/Edit/NotebookEdit calls are checked')
    expect(memberText).toContain('without non-empty `writeScopes` authorize nothing')
    expect(memberText).toContain('Bash, PowerShell, MCP and other tools are NOT constrained')
    expect(memberText).not.toContain('advisory coordination hints')
  })

  it('describes worktree isolation instead of claiming members always share a directory', () => {
    const sharedMemberText = renderTeamPolicy(member)
    expect(sharedMemberText).toContain("You share the lead's working directory")
    const worktree = { branch: 'crw/abcdef12', path: '/state/worktrees/member-1' }
    const isolatedText = renderTeamPolicy({ ...member, worktree })
    expect(isolatedText).toContain('own git worktree at "/state/worktrees/member-1" on branch "crw/abcdef12"')
    expect(isolatedText).not.toContain('Team members share the same working directory')

    const leadText = renderTeamPolicy({ ...lead, worktree })
    expect(leadText).toContain('own git worktree at "/state/worktrees/member-1"')
    expect(leadText).toContain('isolation: "worktree"')
  })
})