import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { rmRf } from './__test-utils__/index.js'
import { TeamStore } from './team-store.js'
import {
  TeamError,
  TeamService,
  type TeamDeliveryRequest,
  type TeamDeliveryResult,
  type TeamHost,
  type TeamHostSessionState,
  type TeamMemberBinding,
} from './team-service.js'
import {
  TEAM_LEAD_NAME,
  TEAM_MAX_MEMBERS,
  TEAM_MAX_MESSAGES,
  TEAM_MAX_TASKS,
  formatTeamApprovalNoticeText,
  formatTeamMessageText,
  formatTeamNoticeText,
  type TeamErrorCode,
} from '../shared/team.js'

class FakeTeamHost implements TeamHost {
  readonly sessions = new Map<string, TeamHostSessionState>()
  readonly deliveries: TeamDeliveryRequest[] = []
  readonly created: Array<{ rootId: string; name: string; isolation?: string; sessionId: string }> = []
  readonly deleted: string[] = []
  readonly renamed: Array<{ sessionId: string; name: string }> = []
  nextId = 1
  deliveryResult: TeamDeliveryResult = { ok: true }

  addSession(state: TeamHostSessionState): void {
    this.sessions.set(state.id, { ...state })
  }

  sessionState(id: string): TeamHostSessionState | undefined {
    return this.sessions.get(id)
  }

  listMembers(rootId: string): TeamMemberBinding[] {
    const out: TeamMemberBinding[] = []
    for (const state of this.sessions.values()) {
      if (state.id === rootId || state.teamRootId !== rootId || !state.teamName) continue
      out.push({ id: state.id, name: state.teamName, parentId: state.teamParentId ?? rootId })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name))
  }

  isTeamEnabled(rootId: string): boolean {
    return this.sessions.get(rootId)?.teamMode === true
  }

  async createMember(input: { rootId: string; name: string; isolation?: 'shared' | 'worktree' }): Promise<{ sessionId: string }> {
    const sessionId = `member-${this.nextId++}`
    this.created.push({ ...input, sessionId })
    this.sessions.set(sessionId, {
      id: sessionId,
      teamRootId: input.rootId,
      teamName: input.name,
      teamParentId: input.rootId,
      running: true,
      terminated: false,
      phase: 'idle',
    })
    return { sessionId }
  }

  async deleteMember(sessionId: string): Promise<void> {
    this.deleted.push(sessionId)
    this.sessions.delete(sessionId)
  }

  async renameMember(input: { sessionId: string; name: string }): Promise<void> {
    this.renamed.push({ ...input })
    const state = this.sessions.get(input.sessionId)
    if (state) this.sessions.set(input.sessionId, { ...state, teamName: input.name })
  }

  async deliverMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    this.deliveries.push(input)
    return this.deliveryResult
  }
}

function tmpDir(): string {
  return join(process.env.TEMP ?? process.env.TMP ?? '/tmp', `crw-team-service-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

async function caught(p: Promise<unknown>): Promise<TeamError> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(TeamError)
    return err as TeamError
  }
  throw new Error('expected a TeamError')
}

async function expectCode(p: Promise<unknown>, code: TeamErrorCode, status?: number): Promise<TeamError> {
  const err = await caught(p)
  expect(err.code).toBe(code)
  if (status !== undefined) expect(err.status).toBe(status)
  return err
}

describe('TeamService', () => {
  const ROOT = 'root-1'
  const LEAD = ROOT
  const WORKER = 'worker-session'
  const WORKER2 = 'worker-2-session'
  let dir: string
  let store: TeamStore
  let host: FakeTeamHost
  let service: TeamService

  beforeEach(async () => {
    dir = tmpDir()
    await fs.mkdir(dir, { recursive: true })
    store = new TeamStore({ stateDir: dir })
    host = new FakeTeamHost()
    host.addSession({
      id: LEAD, teamRootId: ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
      running: true, terminated: false, phase: 'idle',
    })
    host.addSession({
      id: WORKER, teamRootId: ROOT, teamName: 'worker', teamParentId: ROOT,
      running: true, terminated: false, phase: 'idle',
    })
    host.addSession({
      id: WORKER2, teamRootId: ROOT, teamName: 'worker2', teamParentId: ROOT,
      running: true, terminated: false, phase: 'idle',
    })
    service = new TeamService({ store, host })
    await service.ensureTeam(ROOT)
  })

  afterEach(() => {
    service.dispose()
    rmRf(dir)
  })

  describe('snapshots and subscriptions', () => {
    it('returns an empty disabled snapshot for a plain session', async () => {
      host.addSession({ id: 'plain', running: true, terminated: false, phase: 'idle' })
      const snapshot = await service.snapshotForSession('plain')
      expect(snapshot).toEqual({
        rootId: 'plain', rev: 0, enabled: false, writeScopesMode: 'advisory', tasks: [], messages: [],
      })
    })

    it('resolves a member id to its lead root', async () => {
      await service.createTask(LEAD, { subject: 'first' })
      const snapshot = await service.snapshotForSession(WORKER)
      expect(snapshot.rootId).toBe(ROOT)
      expect(snapshot.enabled).toBe(true)
      expect(snapshot.tasks.map((t) => t.subject)).toEqual(['first'])
    })

    it('pushes a fresh snapshot to subscribers on mutation and stops after unsubscribe', async () => {
      const sub = await service.subscribe(ROOT)
      expect(sub.snapshot.rev).toBe(0)
      const reader = sub.iterable[Symbol.asyncIterator]()
      await service.createTask(LEAD, { subject: 'one' })
      const first = await reader.next()
      expect(first.done).toBe(false)
      expect(first.value.tasks).toHaveLength(1)
      expect(first.value.rev).toBe(1)

      await service.broadcastSnapshot(ROOT)
      const second = await reader.next()
      expect(second.value.rev).toBe(1)

      sub.unsubscribe()
      expect((await reader.next()).done).toBe(true)
    })

    it('surfaces a corrupt store as snapshot.failure and refuses mutations', async () => {
      await fs.mkdir(join(dir, 'teams'), { recursive: true })
      await fs.writeFile(join(dir, 'teams', `${ROOT}.json`), 'not-json', 'utf8')
      const corrupt = new TeamService({ store: new TeamStore({ stateDir: dir }), host })
      const snapshot = await corrupt.snapshotForSession(LEAD)
      expect(snapshot.failure).toContain('JSON')
      expect(snapshot.tasks).toEqual([])
      expect(await expectCode(corrupt.createTask(LEAD, { subject: 'x' }), 'TEAM_STORE_CORRUPT', 409)).toBeInstanceOf(TeamError)
      // Side effects must not run when the store cannot record them.
      await expectCode(corrupt.sendMessage(LEAD, { to: 'worker', text: 'hi' }), 'TEAM_STORE_CORRUPT', 409)
      await expectCode(corrupt.spawnMember(LEAD, { name: 'newbie', prompt: 'x' }), 'TEAM_STORE_CORRUPT', 409)
      expect(host.deliveries).toHaveLength(0)
      expect(host.created).toHaveLength(0)
      expect(await fs.readFile(join(dir, 'teams', `${ROOT}.json`), 'utf8')).toBe('not-json')
    })
  })

  describe('cross-host snapshot polling', () => {
    it('broadcasts a remote write after invalidating the cached snapshot', async () => {
      const other = new TeamService({ store: new TeamStore({ stateDir: dir }), host })
      const sub = await service.subscribe(ROOT)
      const reader = sub.iterable[Symbol.asyncIterator]()
      await other.createTask(LEAD, { subject: 'remote task' })
      await service.pollOnce()
      const frame = await reader.next()
      expect(frame.done).toBe(false)
      expect(frame.value.tasks.map((t: { subject: string }) => t.subject)).toEqual(['remote task'])
      expect(frame.value.rev).toBe(1)
      expect((await service.snapshotForSession(LEAD)).tasks).toHaveLength(1)
      sub.unsubscribe()
      other.dispose()
    })

    it('broadcasts an empty snapshot when another host deletes the team file', async () => {
      const other = new TeamService({ store: new TeamStore({ stateDir: dir }), host })
      const sub = await service.subscribe(ROOT)
      await service.createTask(LEAD, { subject: 'x' })
      const reader = sub.iterable[Symbol.asyncIterator]()
      await reader.next() // consume the local mutation broadcast
      await other.removeTeam(ROOT)
      await service.pollOnce()
      const frame = await reader.next()
      expect(frame.value).toMatchObject({ rootId: ROOT, rev: 0, enabled: false, writeScopesMode: 'advisory', tasks: [], messages: [] })
      // A missing file is only reported once.
      const probe = vi.spyOn(store, 'refreshIfStale')
      await service.pollOnce()
      expect(probe).toHaveBeenCalledTimes(1)
      sub.unsubscribe()
      other.dispose()
    })

    it('polls only roots with active subscriptions and stops on unsubscribe/dispose', async () => {
      const spy = vi.spyOn(store, 'refreshIfStale')
      await service.pollOnce()
      expect(spy).not.toHaveBeenCalled()

      const sub = await service.subscribe(ROOT)
      spy.mockClear()
      await service.pollOnce()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(ROOT)
      expect((service as unknown as { pollTimer: unknown }).pollTimer).not.toBeNull()

      sub.unsubscribe()
      expect((service as unknown as { pollTimer: unknown }).pollTimer).toBeNull()

      const sub2 = await service.subscribe(ROOT)
      expect((service as unknown as { pollTimer: unknown }).pollTimer).not.toBeNull()
      service.dispose()
      expect((service as unknown as { pollTimer: unknown }).pollTimer).toBeNull()
      const reader = sub2.iterable[Symbol.asyncIterator]()
      await expect(reader.next()).resolves.toMatchObject({ done: true })
      spy.mockClear()
      await service.pollOnce()
      expect(spy).not.toHaveBeenCalled()
    })
  })

  describe('team mode', () => {
    it('refuses actor operations while Team mode is disabled', async () => {
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.createTask(LEAD, { subject: 'x' }), 'TEAM_DISABLED', 409)
      await expectCode(service.sendMessage(WORKER, { to: 'lead', text: 'hi' }), 'TEAM_DISABLED', 409)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.enabled).toBe(false)
    })

    it('rejects a session that is not part of a team', async () => {
      host.addSession({ id: 'plain', running: true, terminated: false, phase: 'idle' })
      await expectCode(service.createTask('plain', { subject: 'x' }), 'TEAM_DISABLED')
    })
  })

  describe('spawnMember', () => {
    it('creates an independent teammate and delivers the initial task with a sender prefix', async () => {
      const res = await service.spawnMember(LEAD, { name: 'worker3', prompt: 'Do the thing' })
      expect(res.name).toBe('worker3')
      expect(host.created).toEqual([{ rootId: ROOT, name: 'worker3', isolation: 'shared', sessionId: res.sessionId }])
      expect(host.deliveries).toEqual([
        { sessionId: res.sessionId, text: formatTeamMessageText('lead', 'Do the thing'), origin: { kind: 'team-message', from: 'lead' } },
      ])
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages[0]).toMatchObject({
        kind: 'message', from: 'lead', to: 'worker3', text: 'Do the thing', delivered: true,
      })
    })

    it('lets a spawned teammate without a prompt stay idle', async () => {
      const res = await service.spawnMember(LEAD, { name: 'idle-one' })
      expect(host.deliveries).toHaveLength(0)
      expect(host.sessions.get(res.sessionId)?.phase).toBe('idle')
    })

    it('validates isolation and forwards worktree isolation to the host', async () => {
      await expectCode(service.spawnMember(LEAD, { name: 'wt', isolation: 'remote' as never }), 'TEAM_ISOLATION_INVALID', 400)
      const res = await service.spawnMember(LEAD, { name: 'wt', isolation: 'worktree' })
      expect(host.created.at(-1)).toMatchObject({ rootId: ROOT, name: 'wt', isolation: 'worktree', sessionId: res.sessionId })
    })

    it('reports each session worktree branch/path from listAgents', async () => {
      host.sessions.get(WORKER)!.worktreeBranch = 'crw/abcdef12'
      host.sessions.get(WORKER)!.worktreePath = '/tmp/worktrees/worker'
      const agents = await service.listAgents(LEAD)
      expect(agents.find((a) => a.name === 'worker')).toMatchObject({
        branch: 'crw/abcdef12',
        worktree: '/tmp/worktrees/worker',
      })
      expect(agents.find((a) => a.name === 'lead')?.branch).toBeUndefined()
    })

    it('validates actor, name, duplicates and member cap', async () => {
      await expectCode(service.spawnMember(WORKER, { name: 'x' }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.spawnMember(LEAD, { name: 'lead' }), 'TEAM_NAME_INVALID')
      await expectCode(service.spawnMember(LEAD, { name: 'Bad_Name' }), 'TEAM_NAME_INVALID')
      await expectCode(service.spawnMember(LEAD, { name: 'worker' }), 'TEAM_NAME_TAKEN', 409)

      for (let i = 2; i < TEAM_MAX_MEMBERS; i++) {
        await service.spawnMember(LEAD, { name: `extra-${i}` })
      }
      expect(host.listMembers(ROOT)).toHaveLength(TEAM_MAX_MEMBERS)
      await expectCode(service.spawnMember(LEAD, { name: 'overflow' }), 'TEAM_MEMBER_LIMIT', 409)
    })

    it('rolls back the new session when initial task delivery fails, recording the error', async () => {
      host.deliveryResult = { ok: false, error: 'offline' }
      const err = await expectCode(service.spawnMember(LEAD, { name: 'doomed', prompt: 'work' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      expect(err.message).toContain('offline')
      expect(host.deleted).toHaveLength(1)
      expect(host.listMembers(ROOT).some((m) => m.name === 'doomed')).toBe(false)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        kind: 'message', to: 'doomed', delivered: false, error: 'offline',
      })
    })

    it('lists agents with session-derived state', async () => {
      host.sessions.get(WORKER)!.phase = 'working'
      host.sessions.get(WORKER)!.pendingPermissionCount = 2
      const agents = await service.listAgents(WORKER)
      expect(agents.map((a) => [a.name, a.role, a.phase])).toEqual([
        ['lead', 'lead', 'idle'],
        ['worker', 'member', 'working'],
        ['worker2', 'member', 'idle'],
      ])
      expect(agents.find((a) => a.name === 'worker')?.pendingPermissionCount).toBe(2)
    })
  })

  describe('task board', () => {
    it('creates sequential task ids with revision 1 and never wakes a teammate', async () => {
      const a = await service.createTask(LEAD, { subject: ' A ', description: 'desc', writeScopes: [' src/a ', 'src/a', ''] })
      const b = await service.createTask(LEAD, { subject: 'B', owner: 'worker' })
      expect(a).toMatchObject({
        id: 'task-1', subject: 'A', description: 'desc', status: 'pending', createdBy: 'lead',
        blockedBy: [], writeScopes: ['src/a'], revision: 1,
      })
      expect(b.id).toBe('task-2')
      expect(b.owner).toBe('worker')
      expect(host.deliveries).toHaveLength(0)
      await expectCode(service.createTask(LEAD, { subject: '' }), 'TEAM_TASK_INVALID')
      await expectCode(service.createTask(LEAD, { subject: 'x', owner: 'nobody' }), 'TEAM_MEMBER_NOT_FOUND', 404)
    })

    it('enforces CAS revisions and bumps revision on every update', async () => {
      const task = await service.createTask(LEAD, { subject: 'cas' })
      const claimed = await service.updateTask(WORKER, {
        taskId: task.id, action: 'claim', expectedRevision: 1,
      })
      expect(claimed).toMatchObject({ owner: 'worker', status: 'in_progress', revision: 2 })
      await expectCode(
        service.updateTask(WORKER, { taskId: task.id, action: 'complete', expectedRevision: 1 }),
        'TEAM_TASK_STALE_REVISION', 409,
      )
    })

    it('authorizes owner vs lead edits, claim ownership and lead-only reassign', async () => {
      const task = await service.createTask(LEAD, { subject: 'owned' })
      // An unowned task can be claimed by any member, but only edit after claim.
      await expectCode(service.updateTask(WORKER, { taskId: task.id, action: 'edit', subject: 'x' }), 'TEAM_TASK_UNAUTHORIZED', 403)
      await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      await expectCode(service.updateTask(WORKER2, { taskId: task.id, action: 'claim' }), 'TEAM_TASK_UNAUTHORIZED', 403)
      await expectCode(service.updateTask(WORKER2, { taskId: task.id, action: 'edit', subject: 'x' }), 'TEAM_TASK_UNAUTHORIZED', 403)
      const edited = await service.updateTask(WORKER, { taskId: task.id, action: 'edit', subject: 'renamed' })
      expect(edited.subject).toBe('renamed')
      const leadEdited = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', description: 'lead edit' })
      expect(leadEdited.description).toBe('lead edit')
      // A member cannot bypass lead-only reassignment by creating a task
      // owned by someone else; self-assignment is allowed.
      await expectCode(
        service.createTask(WORKER, { subject: 'assigned', owner: 'worker2' }),
        'TEAM_LEAD_REQUIRED', 403,
      )
      expect((await service.createTask(WORKER, { subject: 'self-assigned', owner: 'worker' })).owner).toBe('worker')
      await expectCode(
        service.updateTask(WORKER, { taskId: task.id, action: 'reassign', owner: 'worker2' }),
        'TEAM_LEAD_REQUIRED', 403,
      )
      const reassigned = await service.updateTask(LEAD, { taskId: task.id, action: 'reassign', owner: 'worker2' })
      expect(reassigned.owner).toBe('worker2')
      const cleared = await service.updateTask(LEAD, { taskId: task.id, action: 'reassign', owner: null })
      expect(cleared.owner).toBeUndefined()
      await expectCode(
        service.updateTask(LEAD, { taskId: task.id, action: 'reassign', owner: 'ghost' }),
        'TEAM_MEMBER_NOT_FOUND', 404,
      )
    })

    it('enforces blockedBy dependencies (claim/complete blocked until blockers complete)', async () => {
      const dep = await service.createTask(LEAD, { subject: 'dep', owner: 'worker' })
      const task = await service.createTask(LEAD, { subject: 'main', owner: 'worker', blockedBy: [dep.id] })
      await expectCode(service.updateTask(WORKER, { taskId: task.id, action: 'claim' }), 'TEAM_TASK_BLOCKED', 409)
      await service.updateTask(WORKER, { taskId: dep.id, action: 'complete' })
      const claimed = await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      expect(claimed.status).toBe('in_progress')
      const completed = await service.updateTask(WORKER, { taskId: task.id, action: 'complete' })
      expect(completed.status).toBe('completed')
      // Reopening the dependency makes the dependent blocked again, even when the
      // dependent was already completed (it must be reopened, not re-completed
      // around the reopened dependency).
      await service.updateTask(WORKER, { taskId: dep.id, action: 'reopen' })
      await expectCode(service.updateTask(WORKER, { taskId: task.id, action: 'complete' }), 'TEAM_TASK_BLOCKED', 409)
      await service.updateTask(WORKER, { taskId: task.id, action: 'reopen' })
      await expectCode(service.updateTask(WORKER, { taskId: task.id, action: 'complete' }), 'TEAM_TASK_BLOCKED', 409)
    })

    it('supports cancel, release and reopen transitions', async () => {
      const task = await service.createTask(LEAD, { subject: 'lifecycle', owner: 'worker' })
      const claimed = await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      const released = await service.updateTask(WORKER, { taskId: task.id, action: 'release', expectedRevision: claimed.revision })
      expect(released).toMatchObject({ id: task.id, status: 'pending' })
      expect(released.owner).toBeUndefined()
      const cancelled = await service.updateTask(LEAD, { taskId: task.id, action: 'cancel' })
      expect(cancelled.status).toBe('cancelled')
      await expectCode(service.updateTask(WORKER, { taskId: task.id, action: 'claim' }), 'TEAM_TASK_INVALID', 409)
      const reopened = await service.updateTask(LEAD, { taskId: task.id, action: 'reopen' })
      expect(reopened.status).toBe('pending')
      const done = await service.updateTask(LEAD, { taskId: task.id, action: 'complete' })
      expect(done.status).toBe('completed')
      await expectCode(service.updateTask(LEAD, { taskId: task.id, action: 'cancel' }), 'TEAM_TASK_INVALID', 409)
    })

    it('validates dependency ids and rejects cycles and self-dependencies', async () => {
      const a = await service.createTask(LEAD, { subject: 'A' })
      const b = await service.createTask(LEAD, { subject: 'B' })
      await service.updateTask(LEAD, { taskId: b.id, action: 'set_dependencies', blockedBy: [a.id] })
      await expectCode(
        service.updateTask(LEAD, { taskId: a.id, action: 'set_dependencies', blockedBy: [b.id] }),
        'TEAM_TASK_DEPENDENCY_CYCLE', 400,
      )
      await expectCode(
        service.updateTask(LEAD, { taskId: a.id, action: 'set_dependencies', blockedBy: [a.id] }),
        'TEAM_TASK_DEPENDENCY_CYCLE', 400,
      )
      await expectCode(
        service.updateTask(LEAD, { taskId: a.id, action: 'set_dependencies', blockedBy: ['task-999'] }),
        'TEAM_TASK_NOT_FOUND', 400,
      )
    })

    it('tombstones deleted tasks, refuses deleting dependencies, and keeps snapshots clean', async () => {
      const dep = await service.createTask(LEAD, { subject: 'dep' })
      const dependent = await service.createTask(LEAD, { subject: 'dependent', blockedBy: [dep.id] })
      await expectCode(
        service.updateTask(LEAD, { taskId: dep.id, action: 'delete' }),
        'TEAM_TASK_HAS_DEPENDENTS', 409,
      )
      await service.updateTask(LEAD, { taskId: dependent.id, action: 'set_dependencies', blockedBy: [] })
      const deleted = await service.updateTask(LEAD, { taskId: dep.id, action: 'delete' })
      expect(deleted.deletedAt).toBeTypeOf('number')
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.tasks.map((t) => t.id)).toEqual([dependent.id])
      await expectCode(service.getTask(LEAD, dep.id), 'TEAM_TASK_NOT_FOUND', 404)
      // Deleted tasks cannot be referenced as new dependencies.
      await expectCode(
        service.updateTask(LEAD, { taskId: dependent.id, action: 'set_dependencies', blockedBy: [dep.id] }),
        'TEAM_TASK_NOT_FOUND', 400,
      )
      // The id is never reused.
      const next = await service.createTask(LEAD, { subject: 'next' })
      expect(next.id).toBe('task-3')
    })

    it('lists and filters tasks, excluding tombstones', async () => {
      const a = await service.createTask(LEAD, { subject: 'A', owner: 'worker' })
      const b = await service.createTask(LEAD, { subject: 'B' })
      await service.updateTask(WORKER, { taskId: a.id, action: 'complete' })
      expect((await service.listTasks(LEAD)).map((t) => t.id)).toEqual([a.id, b.id])
      expect((await service.listTasks(LEAD, { status: 'completed' })).map((t) => t.id)).toEqual([a.id])
      expect((await service.listTasks(LEAD, { owner: 'worker' })).map((t) => t.id)).toEqual([a.id])
      expect(await service.listTasks(LEAD, { owner: 'nobody' })).toEqual([])
      expect((await service.snapshotForSession(LEAD)).tasks).toHaveLength(2)
    })

    it('caps active tasks at TEAM_MAX_TASKS', async () => {
      await store.mutate(ROOT, (draft) => {
        for (let i = 0; i < TEAM_MAX_TASKS; i++) {
          draft.tasks.push({
            id: `task-${i + 1}`, subject: `seed ${i}`, description: '', status: 'pending', createdBy: 'lead',
            blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
          })
        }
        draft.nextTaskNumber = TEAM_MAX_TASKS + 1
      })
      await expectCode(service.createTask(LEAD, { subject: 'one too many' }), 'TEAM_TASK_LIMIT', 409)
    })
  })

  describe('messages and notices', () => {
    it('delivers a prefixed message and records it in the team log', async () => {
      const msg = await service.sendMessage(WORKER, { to: 'lead', text: 'status update' })
      expect(host.deliveries).toEqual([
        { sessionId: LEAD, text: formatTeamMessageText('worker', 'status update'), origin: { kind: 'team-message', from: 'worker' } },
      ])
      expect(msg).toMatchObject({
        kind: 'message', from: 'worker', to: 'lead', text: 'status update', delivered: true,
      })
      const second = await service.sendMessage(LEAD, { to: 'worker', text: 'go', steer: true })
      expect(host.deliveries[1]).toEqual({
        sessionId: WORKER, text: formatTeamMessageText('lead', 'go'), steer: true, origin: { kind: 'team-message', from: 'lead' },
      })
      expect(second.to).toBe('worker')
    })

    it('validates text and target names', async () => {
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: '   ' }), 'TEAM_MESSAGE_EMPTY')
      await expectCode(service.sendMessage(LEAD, { to: 'ghost', text: 'hi' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: 'x'.repeat(20_000) }), 'TEAM_MESSAGE_TOO_LONG')
    })

    it('records delivery failure and throws TEAM_TARGET_UNAVAILABLE', async () => {
      host.deliveryResult = { ok: false, error: 'sleeping' }
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: 'hello' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        kind: 'message', from: 'lead', to: 'worker', delivered: false, error: 'sleeping',
      })
    })

    it('refuses lead→member delivery when the member is live on another host', async () => {
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: 'hello' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      expect(host.deliveries).toHaveLength(0)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        kind: 'message', from: 'lead', to: 'worker', delivered: false,
      })
      expect(snapshot.messages.at(-1)!.error).toContain('another host instance')
    })

    it('records member→lead notice failures when the lead is live on another host', async () => {
      host.sessions.get(LEAD)!.hostedElsewhere = true
      await service.onTurnSettled(WORKER)
      await service.onMemberWaitingApproval(WORKER, 'Bash')
      expect(host.deliveries).toHaveLength(0)
      const snapshot = await service.snapshotForSession(LEAD)
      const notices = snapshot.messages.filter((m) => m.kind === 'notice')
      expect(notices).toHaveLength(2)
      for (const notice of notices) {
        expect(notice).toMatchObject({ from: 'worker', to: 'lead', delivered: false })
        expect(notice.error).toContain('another host instance')
      }
    })

    it('keeps the message log bounded to TEAM_MAX_MESSAGES', async () => {
      await store.mutate(ROOT, (draft) => {
        for (let i = 0; i < TEAM_MAX_MESSAGES; i++) {
          draft.messages.push({
            seq: i + 1, kind: 'notice', from: 'worker', to: 'lead', text: `n${i}`, createdAt: 1, delivered: true,
          })
        }
        draft.nextMessageSeq = TEAM_MAX_MESSAGES + 1
      })
      const msg = await service.sendMessage(LEAD, { to: 'worker', text: 'newest' })
      expect(msg.seq).toBe(TEAM_MAX_MESSAGES + 1)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages).toHaveLength(TEAM_MAX_MESSAGES)
      expect(snapshot.messages[0].text).toBe('n1')
      expect(snapshot.messages.at(-1)?.text).toBe('newest')
    })

    it('injects a completion notice into the lead when a member settles idle', async () => {
      host.sessions.get(WORKER)!.lastTurnSummary = 'Finished the audit'
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamNoticeText('worker', 'Finished the audit'),
        origin: { kind: 'team-notice', from: 'worker' },
      }])
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        kind: 'notice', from: 'worker', to: 'lead', delivered: true,
      })
    })

    it('notifies the lead when a member is waiting for approval', async () => {
      await service.onMemberWaitingApproval(WORKER, 'Install helper')
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamApprovalNoticeText('worker', 'Install helper'),
        origin: { kind: 'team-notice', from: 'worker' },
      }])
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        kind: 'notice', from: 'worker', to: 'lead', delivered: true,
      })
    })

    it('skips approval notices for leads and disabled teams', async () => {
      await service.onMemberWaitingApproval(LEAD, 'x')
      expect(host.deliveries).toHaveLength(0)
      host.sessions.get(LEAD)!.teamMode = false
      await service.onMemberWaitingApproval(WORKER, 'x')
      expect(host.deliveries).toHaveLength(0)
    })

    it('skips notices for leads, working members, disabled teams and terminated roots', async () => {
      await service.onTurnSettled(LEAD)
      expect(host.deliveries).toHaveLength(0)

      host.sessions.get(WORKER)!.phase = 'working'
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(0)

      host.sessions.get(WORKER)!.phase = 'idle'
      host.sessions.get(LEAD)!.teamMode = false
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(0)

      host.sessions.get(LEAD)!.teamMode = true
      host.sessions.get(LEAD)!.terminated = true
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(0)
    })
  })

  describe('member removal', () => {
    it('releases owned pending/in_progress tasks back to the unowned pending pool', async () => {
      const inProgress = await service.createTask(LEAD, { subject: 'active', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: inProgress.id, action: 'claim' })
      const pending = await service.createTask(LEAD, { subject: 'queued', owner: 'worker' })
      const done = await service.createTask(LEAD, { subject: 'done', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: done.id, action: 'complete' })

      await service.handleMemberRemoved(ROOT, 'worker')

      expect(await service.getTask(LEAD, inProgress.id)).toMatchObject({ status: 'pending', owner: undefined })
      expect(await service.getTask(LEAD, pending.id)).toMatchObject({ status: 'pending', owner: undefined })
      expect(await service.getTask(LEAD, done.id)).toMatchObject({ status: 'completed', owner: 'worker' })
    })
  })

  describe('removeTeam', () => {
    it('ends subscribers and removes the persisted team file', async () => {
      const sub = await service.subscribe(ROOT)
      const reader = sub.iterable[Symbol.asyncIterator]()
      await service.removeTeam(ROOT)
      expect((await reader.next()).done).toBe(true)
      expect(await store.read(ROOT)).toBeNull()
    })
  })

  describe('writeScopes settings and enforcement', () => {
    it('lets the lead switch writeScopesMode and exposes it in snapshots', async () => {
      expect((await service.snapshotForSession(LEAD)).writeScopesMode).toBe('advisory')
      const snap = await service.setWriteScopesMode(LEAD, 'enforced')
      expect(snap).toMatchObject({ rootId: ROOT, rev: 1, writeScopesMode: 'enforced' })
      expect(service.writeScopesModeOf(ROOT)).toBe('enforced')
      expect((await store.read(ROOT))?.writeScopesMode).toBe('enforced')
      await expectCode(service.setWriteScopesMode(WORKER, 'advisory'), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.setWriteScopesMode(LEAD, 'bogus'), 'TEAM_SETTINGS_INVALID', 400)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.setWriteScopesMode(LEAD, 'advisory'), 'TEAM_DISABLED', 409)
    })

    it('normalizes and validates writeScopes on create and edit', async () => {
      const task = await service.createTask(LEAD, {
        subject: 'a',
        writeScopes: [' ./src\\**/ ', 'docs/*.md', 'docs/*.md'],
      })
      expect(task.writeScopes).toEqual(['src/**', 'docs/*.md'])
      await expectCode(service.createTask(LEAD, { subject: 'b', writeScopes: ['../escape'] }), 'TEAM_TASK_INVALID', 400)
      await expectCode(service.createTask(LEAD, { subject: 'b', writeScopes: ['/abs'] }), 'TEAM_TASK_INVALID', 400)
      await expectCode(
        service.updateTask(LEAD, { taskId: task.id, action: 'edit', writeScopes: ['src/../x'] }),
        'TEAM_TASK_INVALID',
        400,
      )
    })

    it('enforces writeScopes for members only in enforced mode', async () => {
      const rawWork = join(dir, 'work')
      await fs.mkdir(rawWork, { recursive: true })
      const work = await fs.realpath(rawWork)
      host.sessions.get(WORKER)!.baseCwd = work
      const target = join(work, 'src', 'a.ts')
      // Advisory (default) allows anything even with no task.
      expect(await service.checkWriteScope(WORKER, target)).toBeNull()
      await service.setWriteScopesMode(LEAD, 'enforced')
      expect(await service.checkWriteScope(WORKER, target)).toContain('claim an in_progress team task')
      expect(await service.checkWriteScope(LEAD, target)).toBeNull()

      const task = await service.createTask(LEAD, { subject: 'impl', owner: 'worker', writeScopes: ['src/**'] })
      expect(await service.checkWriteScope(WORKER, target)).toContain('claim an in_progress team task')
      await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      expect(await service.checkWriteScope(WORKER, target)).toBeNull()
      expect(await service.checkWriteScope(WORKER, join(work, 'src/nested/b.ts'))).toBeNull()
      expect(await service.checkWriteScope(WORKER, join(work, 'docs/readme.md'))).toContain('not covered')

      // Outside the member's base root is denied even with a catch-all scope.
      await service.updateTask(LEAD, { taskId: task.id, action: 'edit', writeScopes: ['**'] })
      expect(await service.checkWriteScope(WORKER, join(work, '..', 'outside.txt'))).toContain('outside teammate')

      await service.updateTask(LEAD, { taskId: task.id, action: 'edit', writeScopes: ['src/**'] })
      await service.updateTask(WORKER, { taskId: task.id, action: 'complete' })
      expect(await service.checkWriteScope(WORKER, target)).toContain('claim an in_progress team task')
    })

    it('empty writeScopes authorize nothing and Windows matching folds case', async () => {
      const rawWork = join(dir, 'work2')
      await fs.mkdir(rawWork, { recursive: true })
      const work = await fs.realpath(rawWork)
      host.sessions.get(WORKER)!.baseCwd = work
      await service.setWriteScopesMode(LEAD, 'enforced')
      const empty = await service.createTask(LEAD, { subject: 'empty', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: empty.id, action: 'claim' })
      expect(await service.checkWriteScope(WORKER, join(work, 'a.txt'))).toContain('claim an in_progress team task')

      const scoped = await service.createTask(LEAD, { subject: 'upper', owner: 'worker', writeScopes: ['SRC/**'] })
      await service.updateTask(WORKER, { taskId: scoped.id, action: 'claim' })
      const target = join(work, 'src', 'A.ts')
      if (process.platform === 'win32') expect(await service.checkWriteScope(WORKER, target)).toBeNull()
      else expect(await service.checkWriteScope(WORKER, target)).toContain('not covered')
    })

    it('fails open when the team store is corrupt during a write check', async () => {
      host.sessions.get(WORKER)!.baseCwd = dir
      await fs.writeFile(join(dir, 'teams', `${ROOT}.json`), 'not-json', 'utf8')
      const corrupt = new TeamService({ store: new TeamStore({ stateDir: dir }), host })
      expect(await corrupt.checkWriteScope(WORKER, join(dir, 'a.txt'))).toBeNull()
    })
  })

  describe('renameMember', () => {
    it('rewrites task owners and asks the host to rename the binding', async () => {
      const open = await service.createTask(LEAD, { subject: 'open', owner: 'worker' })
      const done = await service.createTask(LEAD, { subject: 'done', owner: 'worker' })
      await service.updateTask(LEAD, { taskId: done.id, action: 'complete' })
      const other = await service.createTask(LEAD, { subject: 'other', owner: 'worker2' })

      const res = await service.renameMember(LEAD, WORKER, 'renamed')
      expect(res).toEqual({ sessionId: WORKER, name: 'renamed' })
      expect(host.renamed).toEqual([{ sessionId: WORKER, name: 'renamed' }])
      expect(host.sessions.get(WORKER)?.teamName).toBe('renamed')
      const tasks = await service.listTasks(LEAD)
      expect(tasks.find((t) => t.id === open.id)?.owner).toBe('renamed')
      expect(tasks.find((t) => t.id === done.id)?.owner).toBe('renamed')
      expect(tasks.find((t) => t.id === other.id)?.owner).toBe('worker2')
      expect(tasks.find((t) => t.id === open.id)?.revision).toBe(open.revision + 1)
    })

    it('validates name, uniqueness, membership, lead-only and team mode', async () => {
      await expectCode(service.renameMember(LEAD, WORKER, 'Bad Name'), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.renameMember(LEAD, WORKER, 'lead'), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.renameMember(LEAD, WORKER, 'worker2'), 'TEAM_NAME_TAKEN', 409)
      await expectCode(service.renameMember(LEAD, 'missing', 'x'), 'TEAM_MEMBER_NOT_FOUND', 404)
      host.addSession({ id: 'stranger', teamRootId: 'other-root', teamName: 'stranger', running: true, terminated: false, phase: 'idle' })
      await expectCode(service.renameMember(LEAD, 'stranger', 'x'), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.renameMember(LEAD, LEAD, 'x'), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.renameMember(WORKER, WORKER2, 'x'), 'TEAM_LEAD_REQUIRED', 403)
      await service.renameMember(LEAD, WORKER, 'worker')
      expect(host.renamed).toEqual([])
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.renameMember(LEAD, WORKER, 'renamed'), 'TEAM_DISABLED')
    })
  })

  it('maps cross-process lock contention to TEAM_STORE_BUSY (409)', async () => {
    await fs.writeFile(join(dir, 'teams', `${ROOT}.json.lock`), JSON.stringify({
      v: 1, pid: process.pid, hostname: 'other-host', token: 't', mechanism: 'pidfile', createdAt: Date.now(),
    }), 'utf8')
    const lockedService = new TeamService({
      store: new TeamStore({ stateDir: dir, lockWaitMs: 40 }),
      host,
    })
    await expectCode(lockedService.createTask(LEAD, { subject: 'x' }), 'TEAM_STORE_BUSY', 409)
  })
})