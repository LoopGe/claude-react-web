import { describe, expect, it, vi } from 'vitest'
import { TeamToolError, type TeamToolContext, type TeamToolPort } from '../../team-port.js'
import { ToolInputError } from './types.js'
import {
  TEAM_LEAD_ONLY_TOOL_NAMES,
  TEAM_TOOL_NAMES,
  createTeamTools,
  renderTeamPolicy,
} from './team.js'
import type { TeamAgent, TeamMessage, TeamTask } from '../../../../shared/team.js'

const CTX = { cwd: process.cwd(), signal: new AbortController().signal }

function task(overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id: 'task-1', subject: 'do it', description: '', status: 'pending', createdBy: 'lead',
    blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1, ...overrides,
  }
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
    listTasks: vi.fn(async () => [task()]),
    getTask: vi.fn(async () => task()),
    updateTask: vi.fn(async () => task({ status: 'completed', revision: 2 })),
    checkWriteScope: vi.fn(async () => null),
    ...overrides,
  }
  return port
}

function toolOf(port: TeamToolPort, name: string) {
  const tool = createTeamTools(port, 'lead-1').find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool
}

describe('createTeamTools', () => {
  it('exposes the nine team tools with stable schemas', () => {
    const port = fakePort()
    const tools = createTeamTools(port, 'lead-1')
    expect(tools.map((t) => t.name)).toEqual([
      'team_spawn', 'team_member_update', 'team_remove_member', 'team_list_agents', 'team_send_message',
      'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
    ])
    expect(new Set(tools.map((t) => t.name))).toEqual(new Set(TEAM_TOOL_NAMES))
    expect(new Set(TEAM_LEAD_ONLY_TOOL_NAMES)).toEqual(
      new Set(['team_spawn', 'team_member_update', 'team_remove_member']),
    )
    const readOnlyNames = new Set(['team_list_agents', 'team_task_list', 'team_task_get'])
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.guidance.length).toBeGreaterThan(10)
      expect(tool.promptOrder).toBe(190)
      expect(tool.schema).toMatchObject({ type: 'object' })
      expect(tool.readOnlyHint).toBe(readOnlyNames.has(tool.name) ? true : undefined)
    }
    expect(toolOf(port, 'team_task_update').schema).toMatchObject({
      required: ['taskId', 'action'],
    })
    expect(toolOf(port, 'team_member_update').schema).toMatchObject({
      required: ['member', 'action'],
      properties: { action: { enum: ['stop', 'sleep', 'wake'] } },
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
      taskId: 'task-1', action: 'reassign', owner: null,
    }, CTX)
    expect(port.updateTask).toHaveBeenCalledWith('lead-1', { taskId: 'task-1', action: 'reassign', owner: null })
    expect(JSON.parse(updated.text).task).toMatchObject({ id: 'task-1', revision: 2 })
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

  it('team_task_update notifies only on reassign to a teammate', async () => {
    const port = fakePort({
      updateTask: vi.fn(async (_sessionId, input) => task({
        id: 'task-1', subject: 'Audit', owner: input.owner ?? undefined, revision: 2,
      })),
    })
    const out = await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'reassign', owner: 'worker',
    }, CTX)
    expect(port.sendMessage).toHaveBeenCalledWith('lead-1', {
      to: 'worker',
      text: 'Task "Audit" (task-1) has been assigned to you. Claim it and start working.',
    })
    expect(JSON.parse(out.text)).toMatchObject({ task: { id: 'task-1' }, message: { to: 'worker' } })

    vi.mocked(port.sendMessage).mockClear()
    await toolOf(port, 'team_task_update').run({
      taskId: 'task-1', action: 'reassign', owner: 'worker', notify: false,
    }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    await toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'reassign', owner: null }, CTX)
    expect(port.sendMessage).not.toHaveBeenCalled()
    await toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'complete', notify: true }, CTX)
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

  it('rejects malformed tool input with ToolInputError', async () => {
    const port = fakePort()
    await expect(toolOf(port, 'team_spawn').run({ name: 42 }, CTX)).rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'explode' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_create').run({ subject: 'x', blockedBy: 'task-1' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_create').run({ subject: 'x', notify: 'yes' }, CTX))
      .rejects.toBeInstanceOf(ToolInputError)
    await expect(toolOf(port, 'team_task_update').run({ taskId: 'task-1', action: 'reassign', notify: 1 }, CTX))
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
  })
})

describe('renderTeamPolicy', () => {
  const lead: TeamToolContext = {
    rootId: 'lead-1', selfId: 'lead-1', name: 'lead', role: 'lead', enabled: true,
    writeScopesMode: 'advisory',
  }
  const member: TeamToolContext = {
    rootId: 'lead-1', selfId: 'member-1', name: 'worker', role: 'member', enabled: true,
    writeScopesMode: 'advisory',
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

    const memberText = renderTeamPolicy(member)
    expect(memberText).toContain('You are teammate "worker"')
    expect(memberText).toContain('You cannot spawn more teammates')
    expect(memberText).toContain('cannot manage members')
    expect(memberText).toContain('shared team task board')
    expect(memberText).not.toContain('team_member_update')
    expect(memberText).not.toContain('team_remove_member')
    expect(memberText).not.toContain('Per-member composition')
  })

  it('states the coordination invariants: advisory scopes, no wake on task changes, no team ops in nested runs', () => {
    for (const ctx of [lead, member]) {
      const text = renderTeamPolicy(ctx)
      expect(text).toContain('advisory coordination hints')
      expect(text).toContain('Assigning a task to a teammate')
      expect(text).toContain('notify:false')
      expect(text).toContain('Other task changes (edits, status, dependencies) do not wake anyone')
      expect(text).toContain('Nested `Agent`/`Task` runs have no Team tools')
      expect(text).toContain('team_send_message')
      expect(text).toContain('team_task_update')
      expect(text).toContain('expectedRevision')
      expect(text).toContain('answered by the user')
      expect(text).toContain('cannot approve')
    }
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