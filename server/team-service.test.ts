import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, promises as fs } from 'node:fs'
import { join, parse, resolve } from 'node:path'
import { rmRf } from './__test-utils__/index.js'
import { HttpError } from './errors.js'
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
  TEAM_BOARD_NAME,
  TEAM_LEAD_NAME,
  TEAM_MAX_MEMBERS,
  TEAM_MAX_MESSAGES,
  TEAM_MAX_TASKS,
  TEAM_PERMISSION_REQUESTS_MAX,
  TEAM_REPORT_EVIDENCE_FILES_MAX,
  TEAM_REPORT_EVIDENCE_TESTS_MAX,
  TEAM_REPORT_FEEDBACK_MAX,
  TEAM_REPORT_SUMMARY_MAX,
  TEAM_SHUTDOWN_REQUESTS_MAX,
  TEAM_TASK_ACCEPTANCE_ITEM_MAX,
  TEAM_TASK_ACCEPTANCE_MAX,
  TEAM_WAIT_RETURN_MAX,
  TEAM_WORKTREE_MESSAGE_MAX,
  formatTaskAutoClaimText,
  formatTaskChangesRequestedText,
  formatTeamApprovalNoticeText,
  formatTeamMessageText,
  formatTeamMemberConfigChangeText,
  formatTeamNoticeText,
  formatTeamPermissionDecisionText,
  formatTeamPermissionModeChangeText,
  formatTeamReportNoticeText,
  formatTeamShutdownCompletedText,
  formatTeamShutdownRequestText,
  formatTeamShutdownResponseText,
  parseTeamDeliveryBatch,
  type TeamErrorCode,
  type TeamMemberComposition,
  type TeamMemberConfigChange,
  type TeamMemberConfigPatch,
  type TeamMemberPermissionMode,
  type TeamSpawnContext,
  type TeamPermissionRequest,
  type TeamShutdownRequest,
  type TeamWorktreeDiscardResult,
  type TeamWorktreeMergeResult,
  type TeamWorktreeStatus,
} from '../shared/team.js'

class FakeTeamHost implements TeamHost {
  readonly sessions = new Map<string, TeamHostSessionState>()
  readonly deliveries: TeamDeliveryRequest[] = []
  readonly created: Array<{
    rootId: string
    name: string
    isolation?: string
    context?: TeamSpawnContext
    sessionId: string
  } & TeamMemberComposition> = []
  readonly deleted: string[] = []
  readonly renamed: Array<{ sessionId: string; name: string }> = []
  readonly interrupted: string[] = []
  readonly slept: string[] = []
  readonly resumed: string[] = []
  /** Set by the host when a lead stop suppressed the idle-boundary flush. */
  readonly stopSuppressed: string[] = []
  deleteHook?: (sessionId: string) => Promise<void>
  deliverHook?: (input: TeamDeliveryRequest) => Promise<void>
  interruptError?: Error
  sleepError?: Error
  resumeError?: Error
  nextId = 1
  deliveryResult: TeamDeliveryResult = { ok: true }
  markBusyOnDeliver = false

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

  async createMember(
    input: { rootId: string; name: string; isolation?: 'shared' | 'worktree'; context?: TeamSpawnContext } & TeamMemberComposition,
  ): Promise<{ sessionId: string }> {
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

  async interruptMember(sessionId: string): Promise<void> {
    if (this.interruptError) throw this.interruptError
    this.interrupted.push(sessionId)
    const state = this.sessions.get(sessionId)
    if (state && (state.phase === 'working' || state.turnInFlight === true)) {
      state.phase = 'idle'
      state.turnInFlight = false
      // Mirrors the SessionManager contract: the lead stop suppresses the
      // TeamService idle-boundary flush (no inbox flush, no new turn).
      this.stopSuppressed.push(sessionId)
    }
  }

  async sleepMember(sessionId: string): Promise<void> {
    if (this.sleepError) throw this.sleepError
    this.slept.push(sessionId)
    const state = this.sessions.get(sessionId)
    if (state) {
      state.running = false
      state.slept = true
      state.phase = 'dormant'
      state.turnInFlight = false
    }
  }

  async resumeMember(sessionId: string): Promise<void> {
    if (this.resumeError) throw this.resumeError
    this.resumed.push(sessionId)
    const state = this.sessions.get(sessionId)
    if (state) {
      state.running = true
      state.slept = false
      state.phase = 'idle'
    }
  }

  async renameMember(input: { sessionId: string; name: string }): Promise<void> {
    this.renamed.push({ ...input })
    const state = this.sessions.get(input.sessionId)
    if (state) this.sessions.set(input.sessionId, { ...state, teamName: input.name })
  }

  async deleteMember(sessionId: string): Promise<void> {
    if (this.deleteErrorAt !== undefined && this.deleted.length === this.deleteErrorAt) {
      throw this.deleteError ?? new Error('delete failed')
    }
    this.deleted.push(sessionId)
    this.sessions.delete(sessionId)
    if (this.deleteHook) await this.deleteHook(sessionId)
  }

  async deliverMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    this.deliveries.push(input)
    if (this.deliverHook) await this.deliverHook(input)
    if (this.markBusyOnDeliver && this.deliveryResult.ok) {
      const state = this.sessions.get(input.sessionId)
      if (state) state.turnInFlight = true
    }
    return this.deliveryResult
  }

  // Worktree delivery stubs: TeamService owns auth/host forwarding; the git
  // semantics live in server/team-worktree.ts and are tested there.
  readonly worktreeCalls: Array<{
    method: 'status' | 'merge' | 'discard'
    rootId: string
    member?: { id: string; name: string }
    input?: Record<string, unknown>
  }> = []
  worktreeStatusResult: TeamWorktreeStatus = { target: null, worktrees: [] }
  mergeWorktreeResult: TeamWorktreeMergeResult = {
    merged: true, alreadyMerged: false, memberId: 'worker-session', branch: 'crw/x', targetBranch: 'main',
    headSha: 'abc', files: 1, insertions: 2, deletions: 0,
  }
  discardWorktreeResult: TeamWorktreeDiscardResult = {
    memberId: 'worker-session', branch: 'crw/x', branchDeleted: true, worktreeRemoved: true,
    merged: false, discardedCommits: 0, discardedDirtyFiles: 0, cwd: '/repo',
  }
  worktreeError?: unknown

  async worktreeStatus(rootId: string, member?: { id: string; name: string }): Promise<TeamWorktreeStatus> {
    this.worktreeCalls.push({ method: 'status', rootId, ...(member ? { member } : {}) })
    if (this.worktreeError) throw this.worktreeError
    return this.worktreeStatusResult
  }

  async mergeMemberWorktree(input: {
    rootId: string
    memberId: string
    memberName: string
    commitUncommitted?: boolean
    message?: string
  }): Promise<TeamWorktreeMergeResult> {
    this.worktreeCalls.push({
      method: 'merge',
      rootId: input.rootId,
      member: { id: input.memberId, name: input.memberName },
      input: { ...input },
    })
    if (this.worktreeError) throw this.worktreeError
    return this.mergeWorktreeResult
  }

  async discardMemberWorktree(input: {
    rootId: string
    memberId: string
    memberName: string
    confirm: boolean
  }): Promise<TeamWorktreeDiscardResult> {
    this.worktreeCalls.push({
      method: 'discard',
      rootId: input.rootId,
      member: { id: input.memberId, name: input.memberName },
      input: { ...input },
    })
    if (this.worktreeError) throw this.worktreeError
    return this.discardWorktreeResult
  }

  // Team lifecycle stubs (disband / lead clear migration).
  readonly clearedBindings: string[] = []
  readonly rehomed: Array<{ oldRoot: string; newRoot: string }> = []
  deleteMemberError?: Error
  deleteErrorAt?: number
  deleteError?: Error
  clearBindingError?: Error

  async clearTeamBinding(rootId: string): Promise<void> {
    if (this.clearBindingError) throw this.clearBindingError
    this.clearedBindings.push(rootId)
    const root = this.sessions.get(rootId)
    if (root) {
      delete root.teamRootId
      delete root.teamName
      delete root.teamParentId
      delete root.teamMode
    }
  }

  async rehomeTeamMembers(oldRoot: string, newRoot: string): Promise<void> {
    this.rehomed.push({ oldRoot, newRoot })
    for (const state of this.sessions.values()) {
      if (state.id === oldRoot || state.teamRootId !== oldRoot) continue
      state.teamRootId = newRoot
      state.teamParentId = newRoot
    }
  }

  // Permission collaboration stubs (Phase C-2).
  readonly permissionModeSets: Array<{ memberId: string; mode: TeamMemberPermissionMode }> = []
  readonly allowedPathsAdded: Array<{ memberId: string; path: string }> = []
  setPermissionModeError?: Error
  addAllowedPathError?: Error

  async setMemberPermissionMode(memberId: string, mode: TeamMemberPermissionMode): Promise<void> {
    if (this.setPermissionModeError) throw this.setPermissionModeError
    this.permissionModeSets.push({ memberId, mode })
    const state = this.sessions.get(memberId)
    if (state) state.permissionMode = mode
  }

  async addMemberAllowedPath(memberId: string, path: string): Promise<void> {
    if (this.addAllowedPathError) throw this.addAllowedPathError
    this.allowedPathsAdded.push({ memberId, path })
    const state = this.sessions.get(memberId)
    if (state) {
      const current = state.additionalDirectories ?? []
      if (!current.includes(path)) state.additionalDirectories = [...current, path]
    }
  }

  // Member config edit stubs (Phase C-4).
  readonly memberConfigCalls: Array<{ memberId: string; patch: TeamMemberConfigPatch }> = []
  memberConfigResult: TeamMemberConfigChange = {}
  memberConfigError?: Error

  async updateMemberConfig(memberId: string, patch: TeamMemberConfigPatch): Promise<TeamMemberConfigChange> {
    this.memberConfigCalls.push({ memberId, patch })
    if (this.memberConfigError) throw this.memberConfigError
    return this.memberConfigResult
  }
}

function tmpDir(): string {
  return join(process.env.TEMP ?? process.env.TMP ?? '/tmp', `crw-team-service-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function waiterCount(svc: TeamService, rootId: string): number {
  const states = (svc as unknown as { waitStates: Map<string, { waiters: Set<unknown> }> }).waitStates
  return states.get(rootId)?.waiters.size ?? 0
}

async function waitForWaiter(svc: TeamService, rootId: string): Promise<void> {
  const ok = await waitFor(() => waiterCount(svc, rootId) > 0)
  if (!ok) throw new Error(`team_wait waiter for ${rootId} was not registered`)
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
    // Canonical base (Windows 8.3 short names expand under realpath), so
    // allowed-path assertions compare against the realpath the service stores.
    dir = await fs.realpath(dir)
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
        rootId: 'plain', rev: 0, enabled: false, writeScopesMode: 'advisory',
        autoClaim: false, staleReminders: false, tasks: [], messages: [],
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

    it('validates and forwards the spawn context', async () => {
      await expectCode(
        service.spawnMember(LEAD, { name: 'bad-context', context: 'branch' } as never),
        'TEAM_MEMBER_CONFIG_INVALID',
        400,
      )
      expect(host.created.some((entry) => entry.name === 'bad-context')).toBe(false)

      const res = await service.spawnMember(LEAD, { name: 'forked', context: 'fork' })
      expect(host.created.at(-1)).toMatchObject({
        rootId: ROOT,
        name: 'forked',
        isolation: 'shared',
        context: 'fork',
        sessionId: res.sessionId,
      })
      await service.spawnMember(LEAD, { name: 'fresh-one', context: 'fresh' })
      expect(host.created.at(-1)).toMatchObject({ name: 'fresh-one', context: 'fresh' })
      await service.spawnMember(LEAD, { name: 'default-one' })
      expect(host.created.at(-1)?.context).toBeUndefined()
      expect(host.created.at(-1)).not.toHaveProperty('context')
    })

    it('forwards composition overrides to the host without inventing defaults', async () => {
      const res = await service.spawnMember(LEAD, {
        name: 'reviewer',
        model: 'm-strong',
        effort: 'max',
        agent: 'reviewer',
        permissionMode: 'default',
      })
      expect(host.created.at(-1)).toEqual({
        rootId: ROOT,
        name: 'reviewer',
        isolation: 'shared',
        model: 'm-strong',
        effort: 'max',
        agent: 'reviewer',
        permissionMode: 'default',
        sessionId: res.sessionId,
      })
      // Inherit-only spawn leaves absent fields absent.
      await service.spawnMember(LEAD, { name: 'plain-worker' })
      expect(host.created.at(-1)).toEqual({ rootId: ROOT, name: 'plain-worker', isolation: 'shared', sessionId: 'member-2' })
    })

    it('propagates a host composition validation error before any delivery', async () => {
      const original = host.createMember.bind(host)
      host.createMember = async () => {
        throw new TeamError('TEAM_MEMBER_CONFIG_INVALID', 'model override "x" is not one of this session\'s available models (m1)', 400)
      }
      const err = await expectCode(
        service.spawnMember(LEAD, { name: 'bad-model', model: 'x', prompt: 'work' }),
        'TEAM_MEMBER_CONFIG_INVALID',
        400,
      )
      expect(err.message).toContain('model override "x"')
      expect(host.deliveries).toHaveLength(0)
      expect(host.listMembers(ROOT).some((m) => m.name === 'bad-model')).toBe(false)
      host.createMember = original
    })

    it('reports each session worktree branch/path and effective config from listAgents', async () => {
      host.sessions.get(WORKER)!.worktreeBranch = 'crw/abcdef12'
      host.sessions.get(WORKER)!.worktreePath = '/tmp/worktrees/worker'
      host.sessions.get(WORKER)!.model = 'm-strong'
      host.sessions.get(WORKER)!.effortLevel = 'max'
      host.sessions.get(WORKER)!.permissionMode = 'default'
      host.sessions.get(WORKER)!.agent = 'reviewer'
      const agents = await service.listAgents(LEAD)
      expect(agents.find((a) => a.name === 'worker')).toMatchObject({
        branch: 'crw/abcdef12',
        worktree: '/tmp/worktrees/worker',
        model: 'm-strong',
        effort: 'max',
        permissionMode: 'default',
        agent: 'reviewer',
      })
      expect(agents.find((a) => a.name === 'lead')?.branch).toBeUndefined()
      expect(agents.find((a) => a.name === 'lead')?.model).toBeUndefined()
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

    it('authorizes owner vs lead edits, claim ownership and lead-only owner changes', async () => {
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
        service.updateTask(WORKER, { taskId: task.id, action: 'edit', owner: 'worker2' }),
        'TEAM_LEAD_REQUIRED', 403,
      )
      const reassigned = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: 'worker2' })
      expect(reassigned.owner).toBe('worker2')
      const cleared = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: null })
      expect(cleared.owner).toBeUndefined()
      await expectCode(
        service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: 'ghost' }),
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
      await service.updateTask(LEAD, { taskId: b.id, action: 'edit', blockedBy: [a.id] })
      await expectCode(
        service.updateTask(LEAD, { taskId: a.id, action: 'edit', blockedBy: [b.id] }),
        'TEAM_TASK_DEPENDENCY_CYCLE', 400,
      )
      await expectCode(
        service.updateTask(LEAD, { taskId: a.id, action: 'edit', blockedBy: [a.id] }),
        'TEAM_TASK_DEPENDENCY_CYCLE', 400,
      )
      await expectCode(
        service.updateTask(LEAD, { taskId: a.id, action: 'edit', blockedBy: ['task-999'] }),
        'TEAM_TASK_NOT_FOUND', 400,
      )
    })

    it('applies a combined edit atomically in one revision bump', async () => {
      const dep = await service.createTask(LEAD, { subject: 'dep' })
      const task = await service.createTask(LEAD, { subject: 'old', owner: 'worker' })
      const beforeSnap = await service.snapshotForSession(LEAD)
      const edited = await service.updateTask(LEAD, {
        taskId: task.id,
        action: 'edit',
        expectedRevision: task.revision,
        subject: 'new subject',
        description: 'new description',
        writeScopes: ['src/a.ts'],
        acceptanceCriteria: ['tests pass'],
        blockedBy: [dep.id],
        owner: 'worker2',
      })
      expect(edited).toMatchObject({
        id: task.id,
        subject: 'new subject',
        description: 'new description',
        writeScopes: ['src/a.ts'],
        acceptanceCriteria: ['tests pass'],
        blockedBy: [dep.id],
        owner: 'worker2',
        revision: task.revision + 1,
      })
      const afterSnap = await service.snapshotForSession(LEAD)
      expect(afterSnap.rev).toBe(beforeSnap.rev + 1)
      expect(afterSnap.tasks.find((candidate) => candidate.id === task.id)).toEqual(edited)

      // Empty acceptanceCriteria clears the optional field in the same edit.
      const cleared = await service.updateTask(LEAD, {
        taskId: task.id, action: 'edit', acceptanceCriteria: [],
      })
      expect(cleared.acceptanceCriteria).toBeUndefined()
      expect(cleared.revision).toBe(edited.revision + 1)
    })

    it('leaves the task untouched when any field of a combined edit fails validation', async () => {
      const a = await service.createTask(LEAD, { subject: 'A', owner: 'worker' })
      const b = await service.createTask(LEAD, { subject: 'B', owner: 'worker', blockedBy: [a.id] })
      const revBefore = (await store.read(ROOT))!.rev

      // Cycle in blockedBy after a valid subject change: nothing applies.
      await expectCode(service.updateTask(LEAD, {
        taskId: a.id, action: 'edit', subject: 'half applied', blockedBy: [b.id],
      }), 'TEAM_TASK_DEPENDENCY_CYCLE', 400)
      let current = await service.getTask(LEAD, a.id)
      expect(current.subject).toBe('A')
      expect(current.blockedBy).toEqual([])
      expect(current.revision).toBe(1)
      expect((await store.read(ROOT))!.rev).toBe(revBefore)

      // Unknown owner after a valid subject change: nothing applies.
      await expectCode(service.updateTask(LEAD, {
        taskId: a.id, action: 'edit', subject: 'also half', owner: 'ghost',
      }), 'TEAM_MEMBER_NOT_FOUND', 404)
      current = await service.getTask(LEAD, a.id)
      expect(current.subject).toBe('A')
      expect(current.owner).toBe('worker')
      expect((await store.read(ROOT))!.rev).toBe(revBefore)

      // Invalid subject after valid owner/blockedBy fields: nothing applies.
      await expectCode(service.updateTask(LEAD, {
        taskId: a.id, action: 'edit', owner: 'worker2', blockedBy: [b.id], subject: '',
      }), 'TEAM_TASK_INVALID', 400)
      current = await service.getTask(LEAD, a.id)
      expect(current.owner).toBe('worker')
      expect(current.blockedBy).toEqual([])
      expect((await store.read(ROOT))!.rev).toBe(revBefore)
    })

    it('rejects owner changes from members and on pending_review; edit without owner still works', async () => {
      const task = await service.createTask(LEAD, { subject: 'owned', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      // A member owning the task can edit blockedBy/subject...
      const memberEdit = await service.updateTask(WORKER, {
        taskId: task.id, action: 'edit', subject: 'member subject', blockedBy: [],
      })
      expect(memberEdit).toMatchObject({ subject: 'member subject', owner: 'worker', revision: 3 })
      // ...but carrying owner (even their own name) is lead-only as a whole.
      await expectCode(service.updateTask(WORKER, {
        taskId: task.id, action: 'edit', subject: 'should not apply', owner: 'worker',
      }), 'TEAM_LEAD_REQUIRED', 403)
      const unchanged = await service.getTask(LEAD, task.id)
      expect(unchanged.subject).toBe('member subject')
      expect(unchanged.revision).toBe(3)

      // Empty edit, unknown owner, owner: null and '' clearing (in_progress task).
      await expectCode(service.updateTask(LEAD, { taskId: task.id, action: 'edit' }), 'TEAM_TASK_INVALID', 400)
      await expectCode(service.updateTask(LEAD, {
        taskId: task.id, action: 'edit', owner: 'nobody',
      }), 'TEAM_MEMBER_NOT_FOUND', 404)
      const cleared = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: null })
      expect(cleared.owner).toBeUndefined()
      const reassigned = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: 'worker2' })
      expect(reassigned.owner).toBe('worker2')
      const clearedEmpty = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: '' })
      expect(clearedEmpty.owner).toBeUndefined()

      await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: 'worker' })
      await service.reportTask(WORKER, { taskId: task.id, outcome: 'done', summary: 'done' })
      // pending_review: owner change refused, other fields still editable.
      await expectCode(service.updateTask(LEAD, {
        taskId: task.id, action: 'edit', subject: 'blocked by owner', owner: 'worker2',
      }), 'TEAM_TASK_INVALID', 409)
      expect((await service.getTask(LEAD, task.id)).subject).toBe('member subject')
      const pendingEdit = await service.updateTask(LEAD, {
        taskId: task.id, action: 'edit', subject: 'edited while pending review',
      })
      expect(pendingEdit.subject).toBe('edited while pending review')
      expect(pendingEdit.owner).toBe('worker')
    })

    it('rejects the removed set_dependencies and reassign actions as unknown', async () => {
      const task = await service.createTask(LEAD, { subject: 'old actions' })
      await expectCode(service.updateTask(LEAD, {
        taskId: task.id, action: 'set_dependencies', blockedBy: [],
      } as never), 'TEAM_TASK_INVALID', 400)
      await expectCode(service.updateTask(LEAD, {
        taskId: task.id, action: 'reassign', owner: 'worker',
      } as never), 'TEAM_TASK_INVALID', 400)
      expect(await service.getTask(LEAD, task.id)).toMatchObject({ subject: 'old actions', revision: 1 })
    })

    it('clearing owner via edit still lets auto-claim pick the ready task', async () => {
      const task = await service.createTask(LEAD, { subject: 'clear me', owner: 'worker' })
      await service.updateSettings(LEAD, { autoClaim: true })
      const cleared = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', owner: null })
      expect(cleared).toMatchObject({ owner: 'worker', status: 'in_progress' })
    })

    it('tombstones deleted tasks, refuses deleting dependencies, and keeps snapshots clean', async () => {
      const dep = await service.createTask(LEAD, { subject: 'dep' })
      const dependent = await service.createTask(LEAD, { subject: 'dependent', blockedBy: [dep.id] })
      await expectCode(
        service.updateTask(LEAD, { taskId: dep.id, action: 'delete' }),
        'TEAM_TASK_HAS_DEPENDENTS', 409,
      )
      await service.updateTask(LEAD, { taskId: dependent.id, action: 'edit', blockedBy: [] })
      const deleted = await service.updateTask(LEAD, { taskId: dep.id, action: 'delete' })
      expect(deleted.deletedAt).toBeTypeOf('number')
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.tasks.map((t) => t.id)).toEqual([dependent.id])
      await expectCode(service.getTask(LEAD, dep.id), 'TEAM_TASK_NOT_FOUND', 404)
      // Deleted tasks cannot be referenced as new dependencies.
      await expectCode(
        service.updateTask(LEAD, { taskId: dependent.id, action: 'edit', blockedBy: [dep.id] }),
        'TEAM_TASK_NOT_FOUND', 400,
      )
      // The id is never reused.
      const next = await service.createTask(LEAD, { subject: 'next' })
      expect(next.id).toBe('task-3')

      // An unowned task's creator can delete it (TaskCreated hook rollback);
      // another member still cannot.
      const own = await service.createTask(WORKER, { subject: 'rollback-me' })
      await expectCode(
        service.updateTask(WORKER2, { taskId: own.id, action: 'delete' }),
        'TEAM_TASK_UNAUTHORIZED', 403,
      )
      const rolledBack = await service.updateTask(WORKER, { taskId: own.id, action: 'delete' })
      expect(rolledBack.deletedAt).toBeTypeOf('number')

      // The internal discard path bypasses a concurrent claim and drops the
      // id from dependent blockedBy lists (TaskCreated hook rollback).
      const pendingCreate = await service.createTask(WORKER, { subject: 'hook-blocked' })
      const hookedDependent = await service.createTask(LEAD, { subject: 'depending', blockedBy: [pendingCreate.id] })
      await service.updateTask(WORKER2, { taskId: pendingCreate.id, action: 'claim' })
      await expectCode(service.discardTask(WORKER2, pendingCreate.id), 'TEAM_TASK_UNAUTHORIZED', 403)
      await service.discardTask(WORKER, pendingCreate.id)
      const afterDiscard = await service.getTask(LEAD, hookedDependent.id)
      expect(afterDiscard.blockedBy).toEqual([])
      await expectCode(service.getTask(LEAD, pendingCreate.id), 'TEAM_TASK_NOT_FOUND', 404)
      // Idempotent when the task is already gone/tombstoned.
      await service.discardTask(WORKER, pendingCreate.id)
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

  describe('task reports and verification', () => {
    const claimOwned = async (subject: string, extra: Record<string, unknown> = {}) => {
      const task = await service.createTask(LEAD, { subject, owner: 'worker', ...extra })
      return service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
    }

    it('normalizes and stores acceptanceCriteria on create and edit', async () => {
      const task = await service.createTask(LEAD, {
        subject: 'criteria',
        acceptanceCriteria: [' tests pass ', 'tests pass', '', 'no regressions'],
      })
      expect(task.acceptanceCriteria).toEqual(['tests pass', 'no regressions'])
      const empty = await service.createTask(LEAD, { subject: 'empty criteria', acceptanceCriteria: [] })
      expect(empty.acceptanceCriteria).toBeUndefined()

      // acceptanceCriteria alone is a valid edit patch; [] / blanks clear it.
      const edited = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', acceptanceCriteria: [' only one ', 'only one'] })
      expect(edited.acceptanceCriteria).toEqual(['only one'])
      const cleared = await service.updateTask(LEAD, { taskId: task.id, action: 'edit', acceptanceCriteria: ['  '] })
      expect(cleared.acceptanceCriteria).toBeUndefined()

      await expectCode(service.createTask(LEAD, { subject: 'x', acceptanceCriteria: 'nope' as never }), 'TEAM_TASK_INVALID', 400)
      await expectCode(service.createTask(LEAD, { subject: 'x', acceptanceCriteria: [1] as never }), 'TEAM_TASK_INVALID', 400)
      await expectCode(
        service.createTask(LEAD, { subject: 'x', acceptanceCriteria: Array.from({ length: TEAM_TASK_ACCEPTANCE_MAX + 1 }, (_, i) => `c${i}`) }),
        'TEAM_TASK_INVALID', 400,
      )
      await expectCode(
        service.createTask(LEAD, { subject: 'x', acceptanceCriteria: ['x'.repeat(TEAM_TASK_ACCEPTANCE_ITEM_MAX + 1)] }),
        'TEAM_TASK_INVALID', 400,
      )
      await expectCode(
        service.updateTask(LEAD, { taskId: task.id, action: 'edit', acceptanceCriteria: 'nope' as never }),
        'TEAM_TASK_INVALID', 400,
      )
    })

    it('reportTask authorizes owner/lead, requires in_progress, validates input and CAS', async () => {
      const task = await service.createTask(LEAD, { subject: 'report', owner: 'worker' })
      // pending task has not been claimed yet
      await expectCode(service.reportTask(WORKER, { taskId: task.id, outcome: 'done', summary: 'x' }), 'TEAM_TASK_INVALID', 409)
      const claimed = await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      // another member cannot report on someone else's task
      await expectCode(service.reportTask(WORKER2, { taskId: task.id, outcome: 'done', summary: 'x' }), 'TEAM_TASK_UNAUTHORIZED', 403)
      // an unowned task has no member reporter
      const unowned = await service.createTask(LEAD, { subject: 'unowned' })
      await expectCode(service.reportTask(WORKER, { taskId: unowned.id, outcome: 'done', summary: 'x' }), 'TEAM_TASK_UNAUTHORIZED', 403)

      await expectCode(service.reportTask(WORKER, { taskId: claimed.id, outcome: 'nope' as never, summary: 'x' }), 'TEAM_REPORT_INVALID', 400)
      await expectCode(service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: '   ' }), 'TEAM_REPORT_INVALID', 400)
      await expectCode(
        service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'x'.repeat(TEAM_REPORT_SUMMARY_MAX + 1) }),
        'TEAM_REPORT_INVALID', 400,
      )
      await expectCode(service.reportTask(WORKER, { taskId: claimed.id, outcome: 'blocked', summary: 'x' }), 'TEAM_REPORT_INVALID', 400)
      await expectCode(service.reportTask(WORKER, { taskId: claimed.id, outcome: 'blocked', summary: 'x', blocker: '  ' }), 'TEAM_REPORT_INVALID', 400)
      await expectCode(service.reportTask(WORKER, { taskId: claimed.id, outcome: 'question', summary: 'x', question: '  ' }), 'TEAM_REPORT_INVALID', 400)
      await expectCode(service.reportTask(WORKER, { taskId: 'task-404', outcome: 'done', summary: 'x' }), 'TEAM_TASK_NOT_FOUND', 404)
      await expectCode(
        service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'x', expectedRevision: 1 }),
        'TEAM_TASK_STALE_REVISION', 409,
      )
      expect(host.deliveries).toHaveLength(0)
    })

    it('validates report evidence strictly', async () => {
      const claimed = await claimOwned('evidence')
      const invalid: Array<Record<string, unknown>> = [
        { files: 'src/a.ts' },
        { files: [1] },
        { files: Array.from({ length: TEAM_REPORT_EVIDENCE_FILES_MAX + 1 }, (_, i) => `f${i}.ts`) },
        { files: ['x'.repeat(501)] },
        { tests: 'npm test' },
        { tests: [{ command: 'npm test' }] },
        { tests: [{ command: 'npm test', ok: 'yes' }] },
        { tests: [{ command: '', ok: true }] },
        { tests: [{ command: 'x'.repeat(501), ok: true }] },
        { tests: Array.from({ length: TEAM_REPORT_EVIDENCE_TESTS_MAX + 1 }, () => ({ command: 'npm test', ok: true })) },
        { tests: [{ command: 'npm test', ok: true, extra: true }] },
        { commit: 42 },
        { branch: ['main'] },
        { unknown: true },
      ]
      for (const evidence of invalid) {
        await expectCode(
          service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'x', evidence: evidence as never }),
          'TEAM_REPORT_INVALID', 400,
        )
      }
      await expectCode(
        service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'x', evidence: 'nope' as never }),
        'TEAM_REPORT_INVALID', 400,
      )
      // The task was never mutated by the rejected reports.
      expect((await service.getTask(WORKER, claimed.id)).status).toBe('in_progress')
    })

    it('done moves the task to pending_review, notifies the lead once, and suppresses the completion notice', async () => {
      const claimed = await claimOwned('report')
      const questioned = await service.reportTask(WORKER, {
        taskId: claimed.id, outcome: 'question', summary: ' which branch? ', question: 'main or dev?',
        expectedRevision: claimed.revision,
      })
      expect(questioned.status).toBe('in_progress')
      expect(questioned.revision).toBe(claimed.revision + 1)
      expect(questioned.report).toMatchObject({ outcome: 'question', summary: 'which branch?', question: 'main or dev?', by: 'worker' })
      expect(questioned.report!.blocker).toBeUndefined()
      expect(questioned.report!.evidence).toBeUndefined()
      expect(questioned.report!.at).toBeTypeOf('number')
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamReportNoticeText('worker', questioned, questioned.report!),
        origin: { kind: 'team-notice', from: 'worker' },
      }])

      const done = await service.reportTask(WORKER, {
        taskId: claimed.id, outcome: 'done', summary: 'implemented', blocker: 'ignored for done',
        evidence: { files: [' src/a.ts ', ''], tests: [{ command: ' npm test ', ok: true }], commit: ' abc ', branch: ' feat ' },
        expectedRevision: questioned.revision,
      })
      expect(done.status).toBe('pending_review')
      expect(done.report).toMatchObject({
        outcome: 'done', summary: 'implemented', by: 'worker',
        evidence: { files: ['src/a.ts'], tests: [{ command: 'npm test', ok: true }], commit: 'abc', branch: 'feat' },
      })
      expect(done.report!.blocker).toBeUndefined()
      expect(host.deliveries).toHaveLength(2)
      expect(host.deliveries[1]).toMatchObject({
        sessionId: LEAD,
        text: formatTeamReportNoticeText('worker', done, done.report!),
        origin: { kind: 'team-notice', from: 'worker' },
      })

      // The report already notified the lead; the settle adds no completion notice.
      await service.onTurnSettled(WORKER, { summary: 'finished' })
      expect(host.deliveries).toHaveLength(2)
      const notices = (await service.snapshotForSession(LEAD)).messages.filter((m) => m.kind === 'notice')
      expect(notices).toHaveLength(2)
      expect(notices[0]).toMatchObject({ from: 'worker', to: 'lead', delivered: true })

      // blocked keeps the task in progress and stores the blocker.
      const blockedTask = await claimOwned('blocked')
      const blocked = await service.reportTask(WORKER, {
        taskId: blockedTask.id, outcome: 'blocked', summary: 'stuck', blocker: 'waiting on API key', question: 'ignored',
      })
      expect(blocked.status).toBe('in_progress')
      expect(blocked.report).toMatchObject({ outcome: 'blocked', summary: 'stuck', blocker: 'waiting on API key', by: 'worker' })
      expect(blocked.report!.question).toBeUndefined()
    })

    it('a fresh report clears the previous verification', async () => {
      const claimed = await claimOwned('cycle')
      await service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'v1' })
      const changes = await service.updateTask(LEAD, { taskId: claimed.id, action: 'request_changes', feedback: 'revise' })
      expect(changes.verification).toMatchObject({ decision: 'changes_requested', feedback: 'revise' })
      const again = await service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'v2' })
      expect(again.status).toBe('pending_review')
      expect(again.verification).toBeUndefined()
      expect(again.report).toMatchObject({ outcome: 'done', summary: 'v2' })
    })

    it('lead reports send no notice; a failed member report notice is recorded, not thrown', async () => {
      const claimed = await claimOwned('lead reads')
      const leadReported = await service.reportTask(LEAD, { taskId: claimed.id, outcome: 'done', summary: 'lead verified' })
      expect(leadReported.status).toBe('pending_review')
      expect(leadReported.report).toMatchObject({ outcome: 'done', by: 'lead' })
      expect(host.deliveries).toHaveLength(0)

      const second = await claimOwned('failure')
      host.deliveryResult = { ok: false, error: 'offline' }
      const failed = await service.reportTask(WORKER, { taskId: second.id, outcome: 'done', summary: 'done anyway' })
      expect(failed.status).toBe('pending_review')
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({ kind: 'notice', from: 'worker', delivered: false, error: 'offline' })
      // The completion notice stays suppressed even though the report notice failed.
      await service.onTurnSettled(WORKER, { summary: 'finished' })
      expect(host.deliveries).toHaveLength(1)
    })

    it('accept is lead-only, needs pending_review and unblocked dependencies, and records verification', async () => {
      const claimed = await claimOwned('review')
      const reported = await service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'ready' })
      await expectCode(service.updateTask(WORKER, { taskId: claimed.id, action: 'accept' }), 'TEAM_LEAD_REQUIRED', 403)
      const open = await service.createTask(LEAD, { subject: 'open', owner: 'worker' })
      await expectCode(service.updateTask(LEAD, { taskId: open.id, action: 'accept' }), 'TEAM_TASK_INVALID', 409)
      await expectCode(
        service.updateTask(LEAD, { taskId: claimed.id, action: 'accept', feedback: 'x'.repeat(TEAM_REPORT_FEEDBACK_MAX + 1) }),
        'TEAM_TASK_INVALID', 400,
      )
      const accepted = await service.updateTask(LEAD, { taskId: claimed.id, action: 'accept', expectedRevision: reported.revision })
      expect(accepted.status).toBe('completed')
      expect(accepted.verification).toMatchObject({ decision: 'accepted', by: 'lead' })
      expect(accepted.verification!.feedback).toBeUndefined()
      expect(accepted.verification!.at).toBeTypeOf('number')
      expect(accepted.report).toMatchObject({ outcome: 'done', summary: 'ready' })
      expect(host.deliveries).toHaveLength(1) // only the report notice above

      // A whitespace-only accept feedback is treated as absent; a real one is kept.
      const withFeedback = await claimOwned('feedback')
      await service.reportTask(WORKER, { taskId: withFeedback.id, outcome: 'done', summary: 'ready' })
      const blank = await service.updateTask(LEAD, { taskId: withFeedback.id, action: 'accept', feedback: '   ' })
      expect(blank.verification).toMatchObject({ decision: 'accepted', by: 'lead' })
      expect(blank.verification!.feedback).toBeUndefined()

      // Uncompleted dependencies block accept (direct dep and via pending_review).
      const dep = await service.createTask(LEAD, { subject: 'dep', owner: 'worker' })
      const dependent = await claimOwned('dep-blocked')
      await service.reportTask(WORKER, { taskId: dependent.id, outcome: 'done', summary: 'ready' })
      await service.updateTask(LEAD, { taskId: dependent.id, action: 'edit', blockedBy: [dep.id] })
      await expectCode(service.updateTask(LEAD, { taskId: dependent.id, action: 'accept', feedback: 'looks good' }), 'TEAM_TASK_BLOCKED', 409)
      // A pending_review dependency does not count as completed.
      await service.updateTask(WORKER, { taskId: dep.id, action: 'claim' })
      await service.reportTask(WORKER, { taskId: dep.id, outcome: 'done', summary: 'dep ready' })
      const after = await service.createTask(LEAD, { subject: 'after dep', owner: 'worker', blockedBy: [dep.id] })
      await expectCode(service.updateTask(WORKER, { taskId: after.id, action: 'claim' }), 'TEAM_TASK_BLOCKED', 409)
      await service.updateTask(LEAD, { taskId: dep.id, action: 'accept', feedback: 'ok' })
      const acceptedDependent = await service.updateTask(LEAD, { taskId: dependent.id, action: 'accept', feedback: 'looks good' })
      expect(acceptedDependent.status).toBe('completed')
      expect(acceptedDependent.verification).toMatchObject({ decision: 'accepted', feedback: 'looks good', by: 'lead' })
    })

    it('request_changes is lead-only, requires feedback, returns to in_progress and messages the owner', async () => {
      const claimed = await claimOwned('review')
      const reported = await service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'v1' })
      await expectCode(
        service.updateTask(WORKER, { taskId: claimed.id, action: 'request_changes', feedback: 'x' }),
        'TEAM_LEAD_REQUIRED', 403,
      )
      await expectCode(service.updateTask(LEAD, { taskId: claimed.id, action: 'request_changes' }), 'TEAM_TASK_INVALID', 400)
      await expectCode(service.updateTask(LEAD, { taskId: claimed.id, action: 'request_changes', feedback: '   ' }), 'TEAM_TASK_INVALID', 400)
      await expectCode(
        service.updateTask(LEAD, { taskId: claimed.id, action: 'request_changes', feedback: 'x'.repeat(TEAM_REPORT_FEEDBACK_MAX + 1) }),
        'TEAM_TASK_INVALID', 400,
      )
      const open = await service.createTask(LEAD, { subject: 'open', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: open.id, action: 'claim' })
      await expectCode(
        service.updateTask(LEAD, { taskId: open.id, action: 'request_changes', feedback: 'x' }),
        'TEAM_TASK_INVALID', 409,
      )

      const changes = await service.updateTask(LEAD, {
        taskId: claimed.id, action: 'request_changes', feedback: ' add tests ', expectedRevision: reported.revision,
      })
      expect(changes.status).toBe('in_progress')
      expect(changes.verification).toMatchObject({ decision: 'changes_requested', feedback: 'add tests', by: 'lead' })
      expect(changes.report).toMatchObject({ outcome: 'done', summary: 'v1' })
      const body = formatTaskChangesRequestedText(changes, 'add tests')
      expect(host.deliveries).toEqual([
        { sessionId: LEAD, text: formatTeamReportNoticeText('worker', reported, reported.report!), origin: { kind: 'team-notice', from: 'worker' } },
        { sessionId: WORKER, text: formatTeamMessageText('lead', body), origin: { kind: 'team-message', from: 'lead' } },
      ])
      expect((await service.snapshotForSession(LEAD)).messages.at(-1)).toMatchObject({
        kind: 'message', from: 'lead', to: 'worker', text: body, delivered: true,
      })

      // Delivery failure is recorded on the message record and does not fail the transition.
      const second = await claimOwned('review2')
      await service.reportTask(WORKER, { taskId: second.id, outcome: 'done', summary: 'v1' })
      host.deliveryResult = { ok: false, error: 'offline' }
      const failedChanges = await service.updateTask(LEAD, { taskId: second.id, action: 'request_changes', feedback: 'revise' })
      expect(failedChanges.status).toBe('in_progress')
      expect(failedChanges.verification).toMatchObject({ decision: 'changes_requested', feedback: 'revise' })
      expect((await service.snapshotForSession(LEAD)).messages.at(-1)).toMatchObject({
        kind: 'message', from: 'lead', to: 'worker', delivered: false, error: 'offline',
      })
    })

    it('request_changes does not message a lead-owned task', async () => {
      const task = await service.createTask(LEAD, { subject: 'lead owned' })
      await service.updateTask(LEAD, { taskId: task.id, action: 'claim' })
      await service.reportTask(LEAD, { taskId: task.id, outcome: 'done', summary: 'mine' })
      const changes = await service.updateTask(LEAD, { taskId: task.id, action: 'request_changes', feedback: 'self' })
      expect(changes.status).toBe('in_progress')
      expect(changes.verification).toMatchObject({ decision: 'changes_requested', feedback: 'self' })
      expect(host.deliveries).toHaveLength(0)
    })

    it('pending_review tasks reject claim/release/complete/owner change/report but still cancel and delete', async () => {
      const claimed = await claimOwned('locked')
      await service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'done' })
      await expectCode(service.updateTask(WORKER, { taskId: claimed.id, action: 'claim' }), 'TEAM_TASK_INVALID', 409)
      await expectCode(service.updateTask(WORKER, { taskId: claimed.id, action: 'release' }), 'TEAM_TASK_INVALID', 409)
      await expectCode(service.updateTask(WORKER, { taskId: claimed.id, action: 'complete' }), 'TEAM_TASK_INVALID', 409)
      await expectCode(service.updateTask(LEAD, { taskId: claimed.id, action: 'complete' }), 'TEAM_TASK_INVALID', 409)
      await expectCode(service.updateTask(LEAD, { taskId: claimed.id, action: 'edit', owner: 'worker2' }), 'TEAM_TASK_INVALID', 409)
      await expectCode(service.reportTask(WORKER, { taskId: claimed.id, outcome: 'done', summary: 'again' }), 'TEAM_TASK_INVALID', 409)
      const cancelled = await service.updateTask(LEAD, { taskId: claimed.id, action: 'cancel' })
      expect(cancelled.status).toBe('cancelled')
      const deleted = await service.updateTask(LEAD, { taskId: claimed.id, action: 'delete' })
      expect(deleted.deletedAt).toBeTypeOf('number')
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

      host.sessions.get(WORKER)!.turnInFlight = true
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(0)

      host.sessions.get(WORKER)!.turnInFlight = false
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
      const underReview = await service.createTask(LEAD, { subject: 'review', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: underReview.id, action: 'claim' })
      await service.reportTask(WORKER, { taskId: underReview.id, outcome: 'done', summary: 'ready' })

      await service.handleMemberRemoved(ROOT, 'worker')

      expect(await service.getTask(LEAD, inProgress.id)).toMatchObject({ status: 'pending', owner: undefined })
      expect(await service.getTask(LEAD, pending.id)).toMatchObject({ status: 'pending', owner: undefined })
      expect(await service.getTask(LEAD, done.id)).toMatchObject({ status: 'completed', owner: 'worker' })
      // A task under review keeps its review state/report but loses the stale owner.
      const review = await service.getTask(LEAD, underReview.id)
      expect(review).toMatchObject({ status: 'pending_review' })
      expect(review.owner).toBeUndefined()
      expect(review.report).toMatchObject({ outcome: 'done', summary: 'ready', by: 'worker' })
      // The lead can still request changes (to the unowned in-progress state) or accept.
      const changes = await service.updateTask(LEAD, {
        taskId: underReview.id, action: 'request_changes', feedback: 'needs tests',
      })
      expect(changes).toMatchObject({ status: 'in_progress' })
      expect(changes.owner).toBeUndefined()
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
      const snap = await service.updateSettings(LEAD, { writeScopesMode: 'enforced' })
      expect(snap).toMatchObject({ rootId: ROOT, rev: 1, writeScopesMode: 'enforced' })
      expect(service.writeScopesModeOf(ROOT)).toBe('enforced')
      expect((await store.read(ROOT))?.writeScopesMode).toBe('enforced')
      await expectCode(service.updateSettings(WORKER, { writeScopesMode: 'advisory' }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.updateSettings(LEAD, { writeScopesMode: 'bogus' }), 'TEAM_SETTINGS_INVALID', 400)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.updateSettings(LEAD, { writeScopesMode: 'advisory' }), 'TEAM_DISABLED', 409)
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
      await service.updateSettings(LEAD, { writeScopesMode: 'enforced' })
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
      await service.updateSettings(LEAD, { writeScopesMode: 'enforced' })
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

  describe('member lifecycle tools', () => {
    it('stops a busy member via the host interrupt and returns its updated state', async () => {
      const worker = host.sessions.get(WORKER)!
      worker.phase = 'working'
      worker.turnInFlight = true
      const agent = await service.updateMember(LEAD, { member: 'worker', action: 'stop' })
      expect(host.interrupted).toEqual([WORKER])
      expect(host.stopSuppressed).toEqual([WORKER])
      expect(agent).toMatchObject({ name: 'worker', sessionId: WORKER, role: 'member', phase: 'idle', live: true })
    })

    it('treats stop on an idle or dormant member as an idempotent no-op', async () => {
      const idle = await service.updateMember(LEAD, { member: 'worker', action: 'stop' })
      expect(idle).toMatchObject({ name: 'worker', phase: 'idle' })
      const worker = host.sessions.get(WORKER)!
      worker.running = false
      worker.phase = 'dormant'
      const dormant = await service.updateMember(LEAD, { member: 'worker', action: 'stop' })
      expect(dormant).toMatchObject({ name: 'worker', phase: 'dormant', live: false })
      expect(host.interrupted).toEqual([])
    })

    it('treats stop as a no-op when phase is working but no turn is in flight (background subagent/terminal/approval)', async () => {
      const worker = host.sessions.get(WORKER)!
      worker.phase = 'working'
      worker.turnInFlight = false
      const agent = await service.updateMember(LEAD, { member: 'worker', action: 'stop' })
      // No assistant turn or queued input to abort: the host interrupt is not
      // called and the working state is left untouched.
      expect(host.interrupted).toEqual([])
      expect(agent).toMatchObject({ name: 'worker', phase: 'working', live: true })
      // Sleep still refuses the wider phase-based busy state.
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'sleep' }),
        'TEAM_MEMBER_NOT_IDLE',
        409,
      )
      expect(host.slept).toEqual([])
    })

    it('keeps queued deliveries pending across a stopped turn and flushes them on a later genuine boundary', async () => {
      const worker = host.sessions.get(WORKER)!
      worker.phase = 'working'
      worker.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued while busy' })
      expect(host.deliveries).toEqual([])

      await service.updateMember(LEAD, { member: 'worker', action: 'stop' })
      // Host settle for the stopped turn passes skipDelivery: no completion
      // notice and no inbox flush, so no new turn starts.
      worker.turnInFlight = false
      worker.lastTurnSummary = 'interrupted by user'
      await service.onTurnSettled(WORKER, { summary: 'interrupted by user' }, { skipDelivery: true })
      expect(host.deliveries).toEqual([])
      expect(host.stopSuppressed).toEqual([WORKER])

      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({ text: 'queued while busy', delivered: true })
      expect(snapshot.messages.some((m) => m.kind === 'notice')).toBe(false)

      // A later genuine idle boundary flushes the retained pending inbox.
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
      expect(host.deliveries[0]).toMatchObject({
        sessionId: WORKER,
        text: formatTeamMessageText('lead', 'queued while busy'),
      })
      expect((await service.snapshotForSession(LEAD)).messages.some((m) => m.kind === 'notice')).toBe(false)
      expect(worker.phase).toBe('idle')
    })

    it('clears the per-turn report flag even when a stopped settle skips delivery', async () => {
      await service.sendMessage(WORKER, { to: 'lead', text: 'progress' })
      host.deliveries.length = 0
      await service.onTurnSettled(WORKER, { summary: 'stopped' }, { skipDelivery: true })
      expect(host.deliveries).toEqual([])
      host.sessions.get(WORKER)!.lastTurnSummary = 'real finish'
      await service.onTurnSettled(WORKER)
      expect(host.deliveries[0]).toMatchObject({
        sessionId: LEAD,
        text: formatTeamNoticeText('worker', 'real finish'),
      })
    })

    it('sleeps an idle member via the host and refuses a working member with TEAM_MEMBER_NOT_IDLE', async () => {
      const agent = await service.updateMember(LEAD, { member: 'worker', action: 'sleep' })
      expect(host.slept).toEqual([WORKER])
      expect(agent).toMatchObject({ name: 'worker', phase: 'dormant', live: false })
      // Sleeping an already-dormant member is an idempotent no-op.
      await service.updateMember(LEAD, { member: 'worker', action: 'sleep' })
      expect(host.slept).toEqual([WORKER])

      const worker2 = host.sessions.get(WORKER2)!
      worker2.phase = 'working'
      worker2.turnInFlight = true
      const err = await expectCode(
        service.updateMember(LEAD, { member: 'worker2', action: 'sleep' }),
        'TEAM_MEMBER_NOT_IDLE',
        409,
      )
      expect(err.message).toContain('teammate "worker2" is not idle')
      expect(host.slept).toEqual([WORKER])
    })

    it('wakes a dormant/slept member without starting a turn and treats a live member as a no-op', async () => {
      const worker = host.sessions.get(WORKER)!
      worker.running = false
      worker.slept = true
      worker.phase = 'dormant'
      const woken = await service.updateMember(LEAD, { member: 'worker', action: 'wake' })
      expect(host.resumed).toEqual([WORKER])
      expect(woken).toMatchObject({ name: 'worker', phase: 'idle', live: true })
      // Waking never sends a message or starts a turn.
      expect(host.deliveries).toEqual([])

      const live = await service.updateMember(LEAD, { member: 'worker', action: 'wake' })
      expect(live).toMatchObject({ name: 'worker', phase: 'idle', live: true })
      expect(host.resumed).toEqual([WORKER])
    })

    it('refuses to control a member hosted in another host or a terminated member', async () => {
      const worker = host.sessions.get(WORKER)!
      worker.running = false
      worker.phase = 'dormant'
      worker.hostedElsewhere = true
      for (const action of ['stop', 'sleep', 'wake'] as const) {
        const hosted = await expectCode(
          service.updateMember(LEAD, { member: 'worker', action }),
          'TEAM_TARGET_UNAVAILABLE',
          409,
        )
        expect(hosted.message).toContain('another host')
      }
      expect(host.resumed).toEqual([])
      expect(host.slept).toEqual([])
      expect(host.interrupted).toEqual([]) // hosted check runs before the live/dormant branching

      worker.hostedElsewhere = false
      worker.terminated = true
      worker.phase = 'terminated'
      for (const action of ['stop', 'sleep', 'wake'] as const) {
        await expectCode(
          service.updateMember(LEAD, { member: 'worker', action }),
          'TEAM_TARGET_UNAVAILABLE',
          409,
        )
      }
    })

    it('validates actor, action, target name, membership and team mode', async () => {
      await expectCode(service.updateMember(WORKER, { member: 'worker2', action: 'stop' }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.removeMember(WORKER, 'worker2'), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'explode' as never }),
        'TEAM_MEMBER_ACTION_INVALID',
        400,
      )
      await expectCode(service.updateMember(LEAD, { member: '', action: 'stop' }), 'TEAM_MEMBER_NOT_FOUND', 400)
      await expectCode(service.updateMember(LEAD, { member: 'lead', action: 'stop' }), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.removeMember(LEAD, 'lead'), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.updateMember(LEAD, { member: 'ghost', action: 'stop' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.removeMember(LEAD, 'ghost'), 'TEAM_MEMBER_NOT_FOUND', 404)
      host.addSession({ id: 'stranger', teamRootId: 'other-root', teamName: 'stranger', running: true, terminated: false, phase: 'idle' })
      await expectCode(service.updateMember(LEAD, { member: 'stranger', action: 'stop' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.removeMember(LEAD, 'stranger'), 'TEAM_MEMBER_NOT_FOUND', 404)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.updateMember(LEAD, { member: 'worker', action: 'stop' }), 'TEAM_DISABLED')
      await expectCode(service.removeMember(LEAD, 'worker'), 'TEAM_DISABLED')
      expect(host.interrupted).toEqual([])
      expect(host.slept).toEqual([])
      expect(host.deleted).toEqual([])
    })

    it('maps host HttpError failures to meaningful TeamError codes', async () => {
      const worker = host.sessions.get(WORKER)!
      host.sleepError = new HttpError(409, 'session worker-session is working — wait for the turn to finish before sleeping')
      const sleepErr = await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'sleep' }),
        'TEAM_MEMBER_NOT_IDLE',
        409,
      )
      expect(sleepErr.message).toContain('teammate "worker" is not idle')
      host.sleepError = undefined

      host.resumeError = new HttpError(410, 'session worker-session has ended and cannot be resumed')
      worker.running = false
      worker.phase = 'dormant'
      const wakeErr = await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'wake' }),
        'TEAM_TARGET_UNAVAILABLE',
        409,
      )
      expect(wakeErr.message).toContain('has ended and cannot be resumed')
      host.resumeError = undefined

      host.interruptError = new HttpError(409, 'interrupt rejected')
      worker.running = true
      worker.phase = 'working'
      worker.turnInFlight = true
      const stopErr = await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'stop' }),
        'TEAM_TARGET_UNAVAILABLE',
        409,
      )
      expect(stopErr.message).toContain('interrupt rejected')
      host.interruptError = undefined
    })

    it('revalidates the member inside the exclusive section against concurrent removal or rename', async () => {
      const gate = service.runExclusive(ROOT, async () => {
        // Simulate a concurrent member delete that wins the lock first.
        host.sessions.delete(WORKER)
      })
      const stop = service.updateMember(LEAD, { member: 'worker', action: 'stop' })
      await gate
      await expectCode(stop, 'TEAM_MEMBER_NOT_FOUND', 404)
      expect(host.interrupted).toEqual([])

      const renameGate = service.runExclusive(ROOT, async () => {
        const state = host.sessions.get(WORKER2)!
        state.teamName = 'renamed'
      })
      const stopped = service.updateMember(LEAD, { member: 'worker2', action: 'stop' })
      await renameGate
      await expectCode(stopped, 'TEAM_MEMBER_NOT_FOUND', 404)
      const renamed = await service.updateMember(LEAD, { member: 'renamed', action: 'sleep' })
      expect(renamed).toMatchObject({ name: 'renamed', phase: 'dormant' })
    })

    it('removeMember deletes the member via the host and releases its open tasks without deadlock', async () => {
      await service.sendMessage(LEAD, { to: 'worker', text: 'history stays' })
      const open = await service.createTask(LEAD, { subject: 'open', owner: 'worker' })
      const done = await service.createTask(LEAD, { subject: 'done', owner: 'worker' })
      await service.updateTask(LEAD, { taskId: done.id, action: 'complete' })
      // The real host's delete cascade calls TeamService.handleMemberRemoved
      // after deleting the session; it must not re-enter runExclusive.
      host.deleteHook = async () => {
        await service.handleMemberRemoved(ROOT, 'worker')
      }
      const result = await Promise.race([
        service.removeMember(LEAD, 'worker'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('removeMember deadlocked')), 1_000)),
      ])
      expect(result).toEqual({ sessionId: WORKER, name: 'worker' })
      expect(host.deleted).toEqual([WORKER])
      expect(host.sessions.has(WORKER)).toBe(false)
      const tasks = await service.listTasks(LEAD)
      expect(tasks.find((t) => t.id === open.id)).toMatchObject({ status: 'pending', owner: undefined })
      expect(tasks.find((t) => t.id === open.id)?.revision).toBe(open.revision + 1)
      expect(tasks.find((t) => t.id === done.id)).toMatchObject({ status: 'completed', owner: 'worker' })
      // Message history stays and the removed member is gone from the roster.
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.map((m) => m.text)).toContain('history stays')
      await expectCode(service.removeMember(LEAD, 'worker'), 'TEAM_MEMBER_NOT_FOUND', 404)
    })

    it('maps a host delete failure to TEAM_TARGET_UNAVAILABLE', async () => {
      host.deleteHook = async () => {
        throw new HttpError(409, 'session busy')
      }
      const err = await expectCode(service.removeMember(LEAD, 'worker'), 'TEAM_TARGET_UNAVAILABLE', 409)
      expect(err.message).toContain('failed to remove teammate "worker"')
      expect(err.message).toContain('session busy')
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

  describe('worktree delivery loop', () => {
    it('requires the lead and an enabled team, and validates member names', async () => {
      await expectCode(service.worktreeStatus(WORKER), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.mergeWorktree(WORKER, { member: 'worker' }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.discardWorktree(WORKER, { member: 'worker', confirm: true }), 'TEAM_LEAD_REQUIRED', 403)
      host.addSession({ id: 'plain', running: true, terminated: false, phase: 'idle' })
      await expectCode(service.worktreeStatus('plain'), 'TEAM_DISABLED')
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.worktreeStatus(LEAD), 'TEAM_DISABLED', 409)
      await expectCode(service.mergeWorktree(LEAD, { member: 'worker' }), 'TEAM_DISABLED', 409)
      await expectCode(service.discardWorktree(LEAD, { member: 'worker', confirm: true }), 'TEAM_DISABLED', 409)
      host.sessions.get(LEAD)!.teamMode = true
      expect(host.worktreeCalls).toHaveLength(0)
    })

    it('forwards status to the host and filters to the requested known member', async () => {
      const delivery = (memberId: string, name: string) => ({
        memberId, name, branch: 'crw/x', path: '/wt', baseSha: 'a', ahead: 1, behind: 0, merged: false,
        available: true, known: true, worktreeExists: true, dirty: null, diff: null, files: [], filesTruncated: false,
        conflicts: null, busy: false,
      })
      host.worktreeStatusResult = {
        target: { sessionId: LEAD, cwd: '/repo', branch: 'main', headSha: 'abc', dirty: false },
        worktrees: [delivery(WORKER, 'worker'), delivery(WORKER2, 'worker2')],
      }
      const all = await service.worktreeStatus(LEAD)
      expect(all.worktrees.map((w) => w.memberId)).toEqual([WORKER, WORKER2])
      expect(host.worktreeCalls.at(-1)).toEqual({ method: 'status', rootId: ROOT })

      const one = await service.worktreeStatus(LEAD, { member: 'worker2' })
      expect(one.worktrees.map((w) => w.memberId)).toEqual([WORKER2])
      expect(one.target).toEqual(all.target)
      expect(host.worktreeCalls.at(-1)).toEqual({
        method: 'status', rootId: ROOT, member: { id: WORKER2, name: 'worker2' },
      })

      // A known member without a worktree yields an empty list.
      host.worktreeStatusResult = { target: all.target, worktrees: [] }
      expect(await service.worktreeStatus(LEAD, { member: 'worker' })).toEqual({
        target: all.target, worktrees: [],
      })

      await expectCode(service.worktreeStatus(LEAD, { member: 'ghost' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.worktreeStatus(LEAD, { member: 'lead' }), 'TEAM_NAME_INVALID', 400)
    })

    it('forwards merge input, validates it and maps host errors', async () => {
      const merged = await service.mergeWorktree(LEAD, { member: 'worker', commitUncommitted: true, message: ' msg ' })
      expect(merged).toEqual(host.mergeWorktreeResult)
      expect(host.worktreeCalls.at(-1)).toEqual({
        method: 'merge',
        rootId: ROOT,
        member: { id: WORKER, name: 'worker' },
        input: { rootId: ROOT, memberId: WORKER, memberName: 'worker', commitUncommitted: true, message: ' msg ' },
      })
      await expectCode(
        service.mergeWorktree(LEAD, { member: 'worker', commitUncommitted: 'yes' as never }),
        'TEAM_WORKTREE_INVALID', 400,
      )
      await expectCode(service.mergeWorktree(LEAD, { member: 'worker', message: 5 as never }), 'TEAM_WORKTREE_INVALID', 400)
      await expectCode(
        service.mergeWorktree(LEAD, { member: 'worker', message: 'x'.repeat(TEAM_WORKTREE_MESSAGE_MAX + 1) }),
        'TEAM_WORKTREE_INVALID', 400,
      )
      await expectCode(
        service.mergeWorktree(LEAD, {
          member: 'worker',
          message: '汉'.repeat(Math.floor(TEAM_WORKTREE_MESSAGE_MAX / 3) + 1),
        }),
        'TEAM_WORKTREE_INVALID', 400,
      )
      const before = host.worktreeCalls.length
      await expectCode(service.mergeWorktree(LEAD, { member: 'ghost' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.mergeWorktree(LEAD, { member: 'lead' }), 'TEAM_NAME_INVALID', 400)
      expect(host.worktreeCalls).toHaveLength(before)

      // HttpError from the host maps to TEAM_WORKTREE_UNAVAILABLE; TeamError passes through.
      host.worktreeError = new HttpError(500, 'git exited 128: boom')
      await expectCode(service.mergeWorktree(LEAD, { member: 'worker' }), 'TEAM_WORKTREE_UNAVAILABLE', 409)
      host.worktreeError = new TeamError('TEAM_WORKTREE_CONFLICT', 'conflicts: b.txt', 409)
      const conflict = await expectCode(service.mergeWorktree(LEAD, { member: 'worker' }), 'TEAM_WORKTREE_CONFLICT', 409)
      expect(conflict.message).toBe('conflicts: b.txt')
      host.worktreeError = undefined
    })

    it('requires confirm: true for discard and forwards to the host', async () => {
      await expectCode(
        service.discardWorktree(LEAD, { member: 'worker', confirm: false }),
        'TEAM_WORKTREE_CONFIRM_REQUIRED', 400,
      )
      await expectCode(
        service.discardWorktree(LEAD, { member: 'worker', confirm: 'yes' as never }),
        'TEAM_WORKTREE_CONFIRM_REQUIRED', 400,
      )
      expect(host.worktreeCalls).toHaveLength(0)
      const result = await service.discardWorktree(LEAD, { member: 'worker', confirm: true })
      expect(result).toEqual(host.discardWorktreeResult)
      expect(host.worktreeCalls).toEqual([{
        method: 'discard',
        rootId: ROOT,
        member: { id: WORKER, name: 'worker' },
        input: { rootId: ROOT, memberId: WORKER, memberName: 'worker', confirm: true },
      }])
      await expectCode(service.discardWorktree(LEAD, { member: 'ghost', confirm: true }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.discardWorktree(LEAD, { member: 'lead', confirm: true }), 'TEAM_NAME_INVALID', 400)
      host.worktreeError = new HttpError(500, 'boom')
      await expectCode(
        service.discardWorktree(LEAD, { member: 'worker', confirm: true }),
        'TEAM_WORKTREE_UNAVAILABLE', 409,
      )
      host.worktreeError = undefined
    })

    it('reportTask auto-fills evidence.branch from a worktree-isolated member when absent or empty', async () => {
      host.sessions.get(WORKER)!.worktreeBranch = 'crw/worker-1'
      const task = await service.createTask(LEAD, { subject: 'branch report', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      const reported = await service.reportTask(WORKER, { taskId: task.id, outcome: 'done', summary: 'done' })
      expect(reported.report?.evidence).toEqual({ branch: 'crw/worker-1' })

      // An empty branch string is normalized away and then auto-filled.
      const task2 = await service.createTask(LEAD, { subject: 'empty branch', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: task2.id, action: 'claim' })
      const reported2 = await service.reportTask(WORKER, {
        taskId: task2.id, outcome: 'done', summary: 'done', evidence: { branch: '   ', files: ['src/a.ts'] },
      })
      expect(reported2.report?.evidence).toEqual({ files: ['src/a.ts'], branch: 'crw/worker-1' })

      // An explicit branch is kept; non-worktree members get no branch.
      const task3 = await service.createTask(LEAD, { subject: 'explicit', owner: 'worker2' })
      await service.updateTask(WORKER2, { taskId: task3.id, action: 'claim' })
      const reported3 = await service.reportTask(WORKER2, {
        taskId: task3.id, outcome: 'done', summary: 'done', evidence: { branch: 'feature/x' },
      })
      expect(reported3.report?.evidence).toEqual({ branch: 'feature/x' })
      delete host.sessions.get(WORKER)!.worktreeBranch
      const task4 = await service.createTask(LEAD, { subject: 'no wt', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: task4.id, action: 'claim' })
      const reported4 = await service.reportTask(WORKER, { taskId: task4.id, outcome: 'done', summary: 'done' })
      expect(reported4.report?.evidence).toBeUndefined()

      // Lead reports never auto-fill.
      host.sessions.get(LEAD)!.worktreeBranch = 'crw/lead-wt'
      const task5 = await service.createTask(LEAD, { subject: 'lead report', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: task5.id, action: 'claim' })
      const reported5 = await service.reportTask(LEAD, { taskId: task5.id, outcome: 'done', summary: 'done' })
      expect(reported5.report?.evidence).toBeUndefined()
      delete host.sessions.get(LEAD)!.worktreeBranch
    })
  })

  describe('queued team delivery coalescing and dedupe', () => {
    it('buffers messages for a busy target and delivers one coalesced turn on settle', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'first' })
      await service.sendMessage(LEAD, { to: 'worker', text: 'second' })
      expect(host.deliveries).toHaveLength(0)
      const queuedSnapshot = await service.snapshotForSession(LEAD)
      expect(queuedSnapshot.messages.slice(-2)).toMatchObject([
        { kind: 'message', from: 'lead', to: 'worker', text: 'first', delivered: true },
        { kind: 'message', from: 'lead', to: 'worker', text: 'second', delivered: true },
      ])

      host.sessions.get(WORKER)!.turnInFlight = false
      host.sessions.get(WORKER)!.lastTurnSummary = 'ack'
      await service.onTurnSettled(WORKER)
      expect(host.deliveries.map((d) => d.sessionId)).toEqual([LEAD, WORKER])
      const batch = host.deliveries.find((d) => d.sessionId === WORKER)!
      expect(batch.origin).toEqual({ kind: 'team-message', from: 'lead' })
      expect(batch.steer).toBeUndefined()
      expect(parseTeamDeliveryBatch(batch.text)).toEqual([
        { kind: 'message', from: 'lead', body: 'first' },
        { kind: 'message', from: 'lead', body: 'second' },
      ])
    })

    it('flushes queued deliveries on a non-settle idle transition without a notice', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      expect(host.deliveries).toHaveLength(0)
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
      expect(host.deliveries[0]).toMatchObject({
        sessionId: WORKER,
        text: formatTeamMessageText('lead', 'queued'),
      })
      expect(host.deliveries[0]!.origin).toEqual({ kind: 'team-message', from: 'lead' })
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
    })

    it('bypasses the inbox for steer:true deliveries', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'now', steer: true })
      expect(host.deliveries).toHaveLength(1)
      expect(host.deliveries[0]).toMatchObject({
        sessionId: WORKER,
        steer: true,
        text: formatTeamMessageText('lead', 'now'),
      })
    })

    it('batches queued notices to a busy lead and flushes them on lead settle', async () => {
      host.sessions.get(LEAD)!.turnInFlight = true
      host.sessions.get(WORKER)!.lastTurnSummary = 'A done'
      host.sessions.get(WORKER2)!.lastTurnSummary = 'B done'
      await service.onTurnSettled(WORKER)
      await service.onTurnSettled(WORKER2)
      expect(host.deliveries).toHaveLength(0)
      host.sessions.get(LEAD)!.turnInFlight = false
      await service.onTurnSettled(LEAD)
      expect(host.deliveries).toHaveLength(1)
      const batch = host.deliveries[0]!
      expect(batch.sessionId).toBe(LEAD)
      expect(batch.origin).toEqual({ kind: 'team-notice', from: 'worker' })
      expect(parseTeamDeliveryBatch(batch.text)).toEqual([
        { kind: 'notice', from: 'worker', body: 'teammate "worker" finished a turn.\nA done' },
        { kind: 'notice', from: 'worker2', body: 'teammate "worker2" finished a turn.\nB done' },
      ])
    })

    it('suppresses the completion notice when the member already messaged the lead this turn', async () => {
      host.sessions.get(WORKER)!.lastTurnSummary = 'Finished the audit'
      await service.sendMessage(WORKER, { to: 'lead', text: 'all done' })
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamMessageText('worker', 'all done'),
        origin: { kind: 'team-message', from: 'worker' },
      }])
      let snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.some((m) => m.kind === 'notice')).toBe(false)

      host.sessions.get(WORKER)!.lastTurnSummary = 'More work'
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(2)
      snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({ kind: 'notice', from: 'worker', delivered: true })
    })

    it('still notifies when the member report failed to deliver', async () => {
      host.sessions.get(WORKER)!.lastTurnSummary = 'Fixed'
      host.deliveryResult = { ok: false, error: 'offline' }
      await expectCode(service.sendMessage(WORKER, { to: 'lead', text: 'report' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.deliveryResult = { ok: true }
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(2)
      expect(host.deliveries[0]).toMatchObject({
        sessionId: LEAD,
        text: formatTeamMessageText('worker', 'report'),
      })
      expect(host.deliveries[1]).toMatchObject({
        sessionId: LEAD,
        text: formatTeamNoticeText('worker', 'Fixed'),
      })
    })

    it('clears the report flag on a non-settle idle transition', async () => {
      await service.sendMessage(WORKER, { to: 'lead', text: 'report' })
      await service.onSessionIdle(WORKER)
      host.sessions.get(WORKER)!.lastTurnSummary = 'After interrupt'
      await service.onTurnSettled(WORKER)
      expect(host.deliveries.map((d) => d.sessionId)).toEqual([LEAD, LEAD])
      expect(host.deliveries[1]).toMatchObject({
        text: formatTeamNoticeText('worker', 'After interrupt'),
      })
    })

    it('is a no-op for onSessionIdle while the session is still busy', async () => {
      await service.sendMessage(WORKER, { to: 'lead', text: 'report' })
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      expect(host.deliveries).toHaveLength(1) // only the report to the lead

      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
      host.sessions.get(WORKER)!.turnInFlight = false
      host.sessions.get(WORKER)!.lastTurnSummary = 'Finished'
      await service.onTurnSettled(WORKER)
      // The report flag survived the busy idle hook, so the notice stays
      // suppressed; the queued lead→worker message still flushes.
      expect(host.deliveries.find((d) => d.text.startsWith('Team notice:'))).toBeUndefined()
      expect(host.deliveries.some(
        (d) => d.sessionId === WORKER && d.text === formatTeamMessageText('lead', 'queued'),
      )).toBe(true)
    })

    it('uses the settle-time summary passed by the host', async () => {
      host.sessions.get(WORKER)!.lastTurnSummary = 'stale summary'
      await service.onTurnSettled(WORKER, { summary: 'captured at settle' })
      expect(host.deliveries[0]).toMatchObject({
        text: formatTeamNoticeText('worker', 'captured at settle'),
      })
    })

    it('marks queued records failed and drops the inbox when the flush fails', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'one' })
      await service.sendMessage(LEAD, { to: 'worker', text: 'two' })
      host.sessions.get(WORKER)!.turnInFlight = false
      host.deliveryResult = { ok: false, error: 'offline' }
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.slice(-2)).toMatchObject([
        { text: 'one', delivered: false, error: 'offline' },
        { text: 'two', delivered: false, error: 'offline' },
      ])
      host.deliveryResult = { ok: true }
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
    })

    it('discardPendingForSession fails pending records and clears the inbox', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      await service.discardPendingForSession(WORKER, 'target session is asleep')
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        text: 'queued',
        delivered: false,
        error: 'target session is asleep',
      })
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(0)
    })

    it('splits batches at the item cap and flushes the remainder on the next idle boundary', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      for (let i = 0; i < 22; i += 1) {
        await service.sendMessage(LEAD, { to: 'worker', text: `m${i}` })
      }
      expect(host.deliveries).toHaveLength(0)
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
      const firstBlocks = parseTeamDeliveryBatch(host.deliveries[0]!.text)!
      expect(firstBlocks).toHaveLength(20)
      expect(firstBlocks[0]).toEqual({ kind: 'message', from: 'lead', body: 'm0' })
      expect(firstBlocks[19]).toEqual({ kind: 'message', from: 'lead', body: 'm19' })
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(2)
      const secondBlocks = parseTeamDeliveryBatch(host.deliveries[1]!.text)!
      expect(secondBlocks.map((b) => b.body)).toEqual(['m20', 'm21'])
    })

    it('serializes concurrent deliveries to one target so only one starts a turn', async () => {
      host.markBusyOnDeliver = true
      await Promise.all([
        service.sendMessage(LEAD, { to: 'worker', text: 'a' }),
        service.sendMessage(LEAD, { to: 'worker', text: 'b' }),
      ])
      expect(host.deliveries).toHaveLength(1)
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(2)
      const texts = host.deliveries.map((d) => d.text)
      expect(new Set(texts)).toEqual(new Set([
        formatTeamMessageText('lead', 'a'),
        formatTeamMessageText('lead', 'b'),
      ]))
    })

    it('drops pending deliveries when the team is removed', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      await service.removeTeam(ROOT)
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(0)
    })

    it('reports failure when the immediate post-buffer flush fails', async () => {
      const workerState = host.sessions.get(WORKER)!
      workerState.turnInFlight = true
      let reads = 0
      const original = host.sessionState.bind(host)
      vi.spyOn(host, 'sessionState').mockImplementation((id) => {
        const state = original(id)
        if (id === WORKER && state) {
          reads += 1
          // First read (buffer decision) is busy; later reads simulate the
          // target going idle during the record append (inline flush).
          if (reads >= 2) state.turnInFlight = false
        }
        return state
      })
      host.deliveryResult = { ok: false, error: 'offline' }
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: 'one' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({ text: 'one', delivered: false, error: 'offline' })
      expect(host.deliveries).toHaveLength(1)
      vi.restoreAllMocks()
    })

    it('suppresses the notice even when the member report is buffered for a busy lead', async () => {
      host.sessions.get(LEAD)!.turnInFlight = true
      host.sessions.get(WORKER)!.lastTurnSummary = 'done'
      await service.sendMessage(WORKER, { to: 'lead', text: 'report' })
      await service.onTurnSettled(WORKER)
      expect(host.deliveries).toHaveLength(0)
      expect((await service.snapshotForSession(LEAD)).messages.map((m) => m.kind)).toEqual(['message'])
      host.sessions.get(LEAD)!.turnInFlight = false
      await service.onTurnSettled(LEAD)
      expect(host.deliveries).toHaveLength(1)
      expect(host.deliveries[0]).toMatchObject({
        sessionId: LEAD,
        text: formatTeamMessageText('worker', 'report'),
      })
    })

    it('discards queued deliveries when a target terminates before settle', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      host.sessions.get(WORKER)!.terminated = true
      host.sessions.get(WORKER)!.running = false
      await service.onTurnSettled(WORKER)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        text: 'queued',
        delivered: false,
        error: 'target session is terminated',
      })
      expect(host.deliveries).toHaveLength(0)
    })

    it('fails pending deliveries when the target is no longer running', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      host.sessions.get(WORKER)!.turnInFlight = false
      host.sessions.get(WORKER)!.running = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(0)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        delivered: false,
        error: 'target session is unavailable',
      })
    })

    it('falls back to the host summary when settled carries no summary', async () => {
      host.sessions.get(WORKER)!.lastTurnSummary = 'from state'
      await service.onTurnSettled(WORKER, {})
      expect(host.deliveries[0]).toMatchObject({
        text: formatTeamNoticeText('worker', 'from state'),
      })
    })

    it('fails the remainder too when a capped batch flush fails', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      for (let i = 0; i < 21; i += 1) {
        await service.sendMessage(LEAD, { to: 'worker', text: `f${i}` })
      }
      host.sessions.get(WORKER)!.turnInFlight = false
      host.deliveryResult = { ok: false, error: 'offline' }
      await service.onSessionIdle(WORKER)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.slice(-21).every((m) => m.delivered === false && m.error === 'offline')).toBe(true)
      host.deliveryResult = { ok: true }
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(1)
    })

    it('does not resurrect a buffered delivery after the root is removed mid-append', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      const internals = service as unknown as { dropPendingForRoot: (rootId: string, reason: string) => void }
      const originalMutate = store.mutate.bind(store)
      let bumped = false
      vi.spyOn(store, 'mutate').mockImplementation(async (rootId, mutator) => {
        if (!bumped) {
          bumped = true
          internals.dropPendingForRoot(ROOT, 'test removal')
        }
        return originalMutate(rootId, mutator)
      })
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: 'queued' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        text: 'queued',
        delivered: false,
        error: 'target session is unavailable',
      })
      vi.restoreAllMocks()
    })

    it('dispose clears pending inboxes without delivering', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued' })
      expect(() => service.dispose()).not.toThrow()
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(0)
    })

    it('does not resurrect a buffered delivery appended during dispose', async () => {
      host.sessions.get(WORKER)!.turnInFlight = true
      let disposed = false
      const originalMutate = store.mutate.bind(store)
      vi.spyOn(store, 'mutate').mockImplementation(async (rootId, mutator) => {
        if (!disposed) {
          disposed = true
          service.dispose()
        }
        return originalMutate(rootId, mutator)
      })
      await expectCode(service.sendMessage(LEAD, { to: 'worker', text: 'queued' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.deliveries).toHaveLength(0)
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        text: 'queued',
        delivered: false,
        error: 'target session is unavailable',
      })
      vi.restoreAllMocks()
    })
  })

  describe('graceful shutdown, disband and team migration', () => {
    it('renames a teammate through updateMember, syncing task owners and shutdown request names', async () => {
      const task = await service.createTask(LEAD, { subject: 'owned', owner: 'worker' })
      const requested = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request', reason: 'wrap up' })
      expect(requested.shutdown).toMatchObject({ state: 'pending' })

      const renamed = await service.updateMember(LEAD, { member: 'worker', action: 'rename', name: 'dev' })
      expect(renamed.name).toBe('dev')
      expect(renamed.shutdown).toMatchObject({ state: 'pending' })
      expect(host.sessions.get(WORKER)!.teamName).toBe('dev')
      expect(host.renamed.at(-1)).toEqual({ sessionId: WORKER, name: 'dev' })
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.tasks.find((t) => t.id === task.id)?.owner).toBe('dev')
      expect(snapshot.shutdownRequests?.[0]).toMatchObject({ memberName: 'dev', memberId: WORKER })

      // Same name is an idempotent no-op (no extra host rename).
      const hostRenames = host.renamed.length
      const noop = await service.updateMember(LEAD, { member: 'dev', action: 'rename', name: 'dev' })
      expect(noop.name).toBe('dev')
      expect(host.renamed).toHaveLength(hostRenames)

      await expectCode(service.updateMember(LEAD, { member: 'dev', action: 'rename', name: 'Lead' }), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.updateMember(LEAD, { member: 'dev', action: 'rename' }), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.updateMember(LEAD, { member: 'dev', action: 'rename', name: 'worker2' }), 'TEAM_NAME_TAKEN', 409)
      await expectCode(service.updateMember(LEAD, { member: 'ghost', action: 'rename', name: 'x' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.updateMember(WORKER, { member: 'dev', action: 'rename', name: 'x' }), 'TEAM_LEAD_REQUIRED', 403)
    })

    it('shutdown_request records a pending request, notifies the member, and supersedes active requests', async () => {
      const first = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request', reason: ' wrap up ' })
      const requestId = first.shutdown!.requestId
      expect(first.shutdown).toEqual({ requestId, state: 'pending' })
      expect(requestId).toMatch(/^shutdown-[0-9a-f]{8}$/)
      let snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests).toHaveLength(1)
      expect(snapshot.shutdownRequests![0]).toMatchObject({
        id: requestId, memberId: WORKER, memberName: 'worker', state: 'pending', reason: 'wrap up',
      })
      expect(snapshot.shutdownRequests![0]!.requestedAt).toBeTypeOf('number')
      expect(host.deliveries.at(-1)).toEqual({
        sessionId: WORKER,
        text: formatTeamShutdownRequestText(requestId, 'wrap up'),
        origin: { kind: 'team-notice', from: 'lead' },
      })
      // listAgents exposes the active shutdown request on the member only.
      const agents = await service.listAgents(LEAD)
      expect(agents.find((a) => a.name === 'worker')?.shutdown).toEqual({ requestId, state: 'pending' })
      expect(agents.find((a) => a.name === 'lead')?.shutdown).toBeUndefined()
      expect(agents.find((a) => a.name === 'worker2')?.shutdown).toBeUndefined()

      // A new request supersedes the member's active one.
      const second = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      expect(second.shutdown).toMatchObject({ state: 'pending' })
      expect(second.shutdown!.requestId).not.toBe(requestId)
      snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests?.map((r) => r.id)).toEqual([second.shutdown!.requestId])
      expect(snapshot.shutdownRequests?.[0]!.reason).toBeUndefined()

      // Reason validation, unavailable members, lead-only.
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request', reason: 'x'.repeat(501) }),
        'TEAM_SHUTDOWN_INVALID', 400,
      )
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request', reason: 5 as never }),
        'TEAM_SHUTDOWN_INVALID', 400,
      )
      host.sessions.get(WORKER)!.terminated = true
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' }),
        'TEAM_TARGET_UNAVAILABLE', 409,
      )
      host.sessions.get(WORKER)!.terminated = false
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' }),
        'TEAM_TARGET_UNAVAILABLE', 409,
      )
      host.sessions.get(WORKER)!.hostedElsewhere = false
      await expectCode(
        service.updateMember(WORKER, { member: 'worker', action: 'shutdown_request' }),
        'TEAM_LEAD_REQUIRED', 403,
      )
    })

    it('rolls back a shutdown request when its notice cannot be delivered', async () => {
      host.deliveryResult = { ok: false, error: 'offline' }
      await expectCode(
        service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' }),
        'TEAM_TARGET_UNAVAILABLE', 409,
      )
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests).toBeUndefined()
      expect((await service.listAgents(LEAD)).find((a) => a.name === 'worker')?.shutdown).toBeUndefined()
      // The failed delivery is still recorded in the message log.
      expect(snapshot.messages.at(-1)).toMatchObject({ kind: 'notice', delivered: false, error: 'offline' })
    })

    it('caps the shutdown request list at TEAM_SHUTDOWN_REQUESTS_MAX, dropping rejected first then oldest', async () => {
      await store.mutate(ROOT, (draft) => {
        draft.shutdownRequests = Array.from(
          { length: TEAM_SHUTDOWN_REQUESTS_MAX },
          (_, i): TeamShutdownRequest => ({
            id: `shutdown-${String(i).padStart(8, '0')}`,
            memberId: `gone-${i}`,
            memberName: `gone${i}`,
            state: i === 0 || i === 5 ? 'rejected' : 'pending',
            requestedAt: 100 + i,
          }),
        )
      })
      const res = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      let list = (await service.snapshotForSession(LEAD)).shutdownRequests!
      expect(list).toHaveLength(TEAM_SHUTDOWN_REQUESTS_MAX)
      expect(list.some((r) => r.id === 'shutdown-00000000')).toBe(false) // oldest rejected dropped first
      expect(list.some((r) => r.id === 'shutdown-00000005')).toBe(true) // the other rejected entry survives
      expect(list.some((r) => r.id === 'shutdown-00000001')).toBe(true)
      expect(list.at(-1)!.id).toBe(res.shutdown!.requestId)

      await store.mutate(ROOT, (draft) => {
        draft.shutdownRequests = Array.from({ length: TEAM_SHUTDOWN_REQUESTS_MAX }, (_, i) => ({
          id: `shutdown-${String(i + 10).padStart(8, '0')}`,
          memberId: `gone-${i + 10}`,
          memberName: `gone${i + 10}`,
          state: 'pending' as const,
          requestedAt: 200 + i,
        }))
      })
      await service.updateMember(LEAD, { member: 'worker2', action: 'shutdown_request' })
      list = (await service.snapshotForSession(LEAD)).shutdownRequests!
      expect(list).toHaveLength(TEAM_SHUTDOWN_REQUESTS_MAX)
      expect(list.some((r) => r.id === 'shutdown-00000010')).toBe(false) // oldest entry dropped
      expect(list.some((r) => r.id === 'shutdown-00000011')).toBe(true)
      expect(list.at(-1)!.memberId).toBe(WORKER2)
    })

    it('respondShutdown enforces ownership and state and notifies the lead', async () => {
      const { shutdown } = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      const requestId = shutdown!.requestId

      await expectCode(service.respondShutdown(WORKER, { requestId: '', decision: 'approve' }), 'TEAM_SHUTDOWN_INVALID', 400)
      await expectCode(service.respondShutdown(WORKER, { requestId, decision: 'maybe' as never }), 'TEAM_SHUTDOWN_INVALID', 400)
      // Reject requires a non-empty reason; approve's reason is optional.
      await expectCode(service.respondShutdown(WORKER, { requestId, decision: 'reject' }), 'TEAM_SHUTDOWN_INVALID', 400)
      await expectCode(
        service.respondShutdown(WORKER, { requestId, decision: 'reject', reason: '   ' }),
        'TEAM_SHUTDOWN_INVALID', 400,
      )
      await expectCode(
        service.respondShutdown(WORKER, { requestId, decision: 'approve', reason: 'x'.repeat(501) }),
        'TEAM_SHUTDOWN_INVALID', 400,
      )
      // The lead and other teammates cannot answer someone else's request.
      await expectCode(service.respondShutdown(LEAD, { requestId, decision: 'approve' }), 'TEAM_SHUTDOWN_UNAUTHORIZED', 403)
      await expectCode(service.respondShutdown(WORKER2, { requestId, decision: 'approve' }), 'TEAM_SHUTDOWN_UNAUTHORIZED', 403)

      const rejected = await service.respondShutdown(WORKER, { requestId, decision: 'reject', reason: ' still fixing ' })
      expect(rejected).toMatchObject({ id: requestId, state: 'rejected', responseReason: 'still fixing' })
      expect(rejected.respondedAt).toBeTypeOf('number')
      expect(host.deliveries.at(-1)).toEqual({
        sessionId: LEAD,
        text: formatTeamShutdownResponseText('worker', requestId, 'reject', 'still fixing'),
        origin: { kind: 'team-notice', from: 'worker' },
      })
      // Answered requests cannot be answered again; unknown ids are reported the same way.
      await expectCode(service.respondShutdown(WORKER, { requestId, decision: 'approve' }), 'TEAM_SHUTDOWN_NOT_FOUND', 409)
      await expectCode(
        service.respondShutdown(WORKER, { requestId: 'shutdown-00000000', decision: 'approve' }),
        'TEAM_SHUTDOWN_NOT_FOUND', 409,
      )

      const second = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      const secondId = second.shutdown!.requestId
      const approved = await service.respondShutdown(WORKER, { requestId: secondId, decision: 'approve' })
      expect(approved).toMatchObject({ id: secondId, state: 'approved' })
      expect(approved.responseReason).toBeUndefined()
      expect(host.deliveries.at(-1)).toEqual({
        sessionId: LEAD,
        text: formatTeamShutdownResponseText('worker', secondId, 'approve', undefined),
        origin: { kind: 'team-notice', from: 'worker' },
      })

      // A failing response notice is recorded but does not fail the response.
      const third = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      host.deliveryResult = { ok: false, error: 'lead offline' }
      const approvedOffline = await service.respondShutdown(WORKER, {
        requestId: third.shutdown!.requestId, decision: 'approve', reason: 'done',
      })
      expect(approvedOffline.state).toBe('approved')
      expect(approvedOffline.responseReason).toBe('done')
      expect((await service.snapshotForSession(LEAD)).messages.at(-1)).toMatchObject({
        kind: 'notice', from: 'worker', to: 'lead', delivered: false, error: 'lead offline',
      })
      host.deliveryResult = { ok: true }

      // Disabled team refuses responses.
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(
        service.respondShutdown(WORKER, { requestId: third.shutdown!.requestId, decision: 'approve' }),
        'TEAM_DISABLED', 409,
      )
      host.sessions.get(LEAD)!.teamMode = true
    })

    it('auto-sleeps a member after an approved shutdown settles, suppressing the generic notice and queue flush', async () => {
      const { shutdown } = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      const requestId = shutdown!.requestId
      await service.respondShutdown(WORKER, { requestId, decision: 'approve' })
      host.deliveries.length = 0

      // A queued message for the busy member is held in the inbox; the settle
      // boundary for the approved shutdown must not flush it into a new turn.
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'one more thing' })
      expect(host.deliveries).toHaveLength(0)
      host.sessions.get(WORKER)!.turnInFlight = false
      host.sessions.get(WORKER)!.lastTurnSummary = 'Finished the final report'

      await service.onTurnSettled(WORKER)
      expect(host.slept).toEqual([WORKER])
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamShutdownCompletedText('worker', requestId),
        origin: { kind: 'team-notice', from: 'worker' },
      }])
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests).toBeUndefined()
      // No generic completion notice was recorded.
      expect(snapshot.messages.some((m) => m.text.includes('finished a turn'))).toBe(false)
    })

    it('keeps an approved shutdown when sleeping fails and retries on a later idle boundary', async () => {
      const { shutdown } = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      const requestId = shutdown!.requestId
      await service.respondShutdown(WORKER, { requestId, decision: 'approve' })
      host.deliveries.length = 0
      host.sessions.get(WORKER)!.lastTurnSummary = 'Still busy with background work'
      host.sleepError = new TeamError('TEAM_MEMBER_NOT_IDLE', 'not idle', 409)

      await service.onTurnSettled(WORKER)
      expect(host.slept).toEqual([])
      expect(host.deliveries).toHaveLength(0) // generic completion notice suppressed
      let snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests?.[0]).toMatchObject({ id: requestId, state: 'approved' })

      // A queued turn keeps the request approved without attempting a sleep.
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.onTurnSettled(WORKER)
      expect(host.slept).toEqual([])
      expect(host.deliveries).toHaveLength(0)

      // An idle boundary whose sleep is still deferred must not flush queued
      // deliveries either (same rule as onTurnSettled).
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'held while sleeping' })
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onSessionIdle(WORKER)
      expect(host.slept).toEqual([])
      expect(host.deliveries).toHaveLength(0)

      // A truly idle boundary retries and completes once sleeping works.
      host.sessions.get(WORKER)!.turnInFlight = false
      host.sleepError = undefined
      await service.onSessionIdle(WORKER)
      expect(host.slept).toEqual([WORKER])
      snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests).toBeUndefined()
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamShutdownCompletedText('worker', requestId),
        origin: { kind: 'team-notice', from: 'worker' },
      }])
    })

    it('a manual lead sleep completes an approved shutdown that was deferred by background work', async () => {
      const { shutdown } = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      const requestId = shutdown!.requestId
      await service.respondShutdown(WORKER, { requestId, decision: 'approve' })
      host.deliveries.length = 0
      host.sleepError = new TeamError('TEAM_MEMBER_NOT_IDLE', 'not idle', 409)
      await service.onSessionIdle(WORKER)
      expect(host.slept).toEqual([])
      let snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests?.[0]).toMatchObject({ id: requestId, state: 'approved' })

      // Lead retries with an explicit sleep once the member is idle: the request
      // completes (removed, badge cleared, shutdown notice sent) instead of
      // staying approved.
      host.sleepError = undefined
      const agent = await service.updateMember(LEAD, { member: 'worker', action: 'sleep' })
      expect(agent.shutdown).toBeUndefined()
      expect(host.slept).toEqual([WORKER])
      expect(host.sessions.get(WORKER)!.slept).toBe(true)
      snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests).toBeUndefined()
      expect(host.deliveries).toEqual([{
        sessionId: LEAD,
        text: formatTeamShutdownCompletedText('worker', requestId),
        origin: { kind: 'team-notice', from: 'worker' },
      }])

      // Waking the member later does not re-trigger the completed shutdown.
      await service.updateMember(LEAD, { member: 'worker', action: 'wake' })
      host.deliveries.length = 0
      await service.onTurnSettled(WORKER)
      expect(host.slept).toEqual([WORKER])
    })

    it('delivers the manual-sleep shutdown notice outside runExclusive(root) (no opLock/runExclusive ABBA)', async () => {
      const { shutdown } = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      const requestId = shutdown!.requestId
      await service.respondShutdown(WORKER, { requestId, decision: 'approve' })
      host.deliveries.length = 0
      // Probe the lock order: delivering to the lead takes opLock(root) in
      // SessionManager, so while that delivery is in flight a concurrent
      // runExclusive(root) must not be blocked behind the caller (a holder of
      // opLock(root) waiting for runExclusive(root) would then deadlock).
      let exclusiveAcquired = false
      host.deliverHook = async (input) => {
        if (input.sessionId !== LEAD) return
        await Promise.race([
          service.runExclusive(ROOT, async () => { exclusiveAcquired = true }),
          new Promise<void>((_, reject) => {
            setTimeout(() => reject(new Error('runExclusive blocked during lead delivery')), 500)
          }),
        ])
      }
      try {
        const agent = await service.updateMember(LEAD, { member: 'worker', action: 'sleep' })
        expect(agent.shutdown).toBeUndefined()
        expect(exclusiveAcquired).toBe(true)
        expect(host.deliveries).toContainEqual(expect.objectContaining({
          sessionId: LEAD,
          text: formatTeamShutdownCompletedText('worker', requestId),
        }))
      } finally {
        host.deliverHook = undefined
      }
    })

    it('disbandTeam deletes members, clears the binding and removes the store (lead-only, confirm required)', async () => {
      await service.createTask(LEAD, { subject: 't' })
      await expectCode(service.disbandTeam(WORKER, { confirm: true }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.disbandTeam(LEAD, { confirm: false }), 'TEAM_DISBAND_CONFIRM_REQUIRED', 400)
      await expectCode(service.disbandTeam(LEAD, { confirm: 'yes' as never }), 'TEAM_DISBAND_CONFIRM_REQUIRED', 400)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.disbandTeam(LEAD, { confirm: true }), 'TEAM_DISABLED', 409)
      host.sessions.get(LEAD)!.teamMode = true

      const result = await service.disbandTeam(LEAD, { confirm: true })
      expect(result).toEqual({ removedMembers: 2, removedNames: ['worker', 'worker2'] })
      expect(new Set(host.deleted)).toEqual(new Set([WORKER, WORKER2]))
      expect(host.clearedBindings).toEqual([ROOT])
      expect(host.sessions.get(LEAD)?.teamMode).toBeUndefined()
      expect(host.sessions.get(LEAD)?.teamRootId).toBeUndefined()
      expect(existsSync(join(dir, 'teams', `${ROOT}.json`))).toBe(false)
      expect(await service.snapshotForSession(LEAD)).toMatchObject({ enabled: false, tasks: [], messages: [] })
      await expectCode(service.disbandTeam(LEAD, { confirm: true }), 'TEAM_DISABLED', 409)
    })

    it('disbandTeam stops on the first member delete failure and leaves the binding and store intact', async () => {
      host.deleteErrorAt = 1 // the second delete fails
      host.deleteError = new Error('delete boom')
      await expectCode(service.disbandTeam(LEAD, { confirm: true }), 'TEAM_DISBAND_FAILED', 409)
      expect(host.deleted).toEqual([WORKER])
      expect(host.clearedBindings).toHaveLength(0)
      expect(host.sessions.get(LEAD)?.teamMode).toBe(true)
      expect(existsSync(join(dir, 'teams', `${ROOT}.json`))).toBe(true)
      // The failure is clean enough to retry.
      host.deleteErrorAt = undefined
      const retry = await service.disbandTeam(LEAD, { confirm: true })
      expect(retry.removedMembers).toBe(1)
      expect(host.clearedBindings).toEqual([ROOT])
    })

    it('transferTeamRoot moves the store record and mode and ends old subscriptions', async () => {
      const NEW_ROOT = 'root-2'
      host.addSession({
        id: NEW_ROOT, teamRootId: NEW_ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      await service.updateSettings(LEAD, { writeScopesMode: 'enforced' })
      await service.createTask(LEAD, { subject: 'migrated', owner: 'worker' })
      await service.sendMessage(LEAD, { to: 'worker', text: 'hello' })
      const before = await service.snapshotForSession(LEAD)
      const sub = await service.subscribe(ROOT)

      await service.transferTeamRoot(ROOT, NEW_ROOT)
      expect(await store.read(ROOT)).toBeNull()
      const record = await store.read(NEW_ROOT)
      expect(record?.rootId).toBe(NEW_ROOT)
      expect(record?.tasks.map((t) => t.subject)).toEqual(['migrated'])
      expect(record?.rev).toBe(before.rev)
      expect(service.writeScopesModeOf(NEW_ROOT)).toBe('enforced')
      const reader = sub.iterable[Symbol.asyncIterator]()
      expect((await reader.next()).done).toBe(true)

      await service.rehomeTeamMembers(ROOT, NEW_ROOT)
      expect(host.rehomed).toEqual([{ oldRoot: ROOT, newRoot: NEW_ROOT }])
      expect(host.sessions.get(WORKER)?.teamRootId).toBe(NEW_ROOT)
      expect(host.sessions.get(WORKER2)?.teamRootId).toBe(NEW_ROOT)
      const migrated = await service.snapshotForSession(NEW_ROOT)
      expect(migrated).toMatchObject({ rootId: NEW_ROOT, enabled: true, writeScopesMode: 'enforced', rev: before.rev })
      expect(migrated.tasks.map((t) => t.subject)).toEqual(['migrated'])
      expect(migrated.messages.some((m) => m.text === 'hello')).toBe(true)
    })

    it('transferTeamRoot re-keys queued member deliveries, drops old-lead deliveries and moves report flags', async () => {
      const NEW_ROOT = 'root-2'
      host.addSession({
        id: NEW_ROOT, teamRootId: NEW_ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      // Queue a message for the busy member and a report for the busy lead.
      host.sessions.get(WORKER)!.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued member msg' })
      host.sessions.get(LEAD)!.turnInFlight = true
      await service.sendMessage(WORKER, { to: 'lead', text: 'queued lead msg' })
      expect(host.deliveries).toHaveLength(0)

      await service.transferTeamRoot(ROOT, NEW_ROOT)
      // Deliveries targeted at the old lead session are dropped and recorded as
      // failed on the migrated record.
      const migrated = (await store.read(NEW_ROOT))!
      expect(migrated.messages.find((m) => m.text === 'queued lead msg')).toMatchObject({
        delivered: false, error: 'team root migrated',
      })

      await service.rehomeTeamMembers(ROOT, NEW_ROOT)
      host.deliveries.length = 0
      host.sessions.get(WORKER)!.turnInFlight = false
      await service.onTurnSettled(WORKER, { summary: 'worker settled' })
      // The queued member delivery flushes against the new root; the per-turn
      // report flag moved with the root, so no generic completion notice fires.
      expect(host.deliveries).toEqual([{
        sessionId: WORKER,
        text: formatTeamMessageText('lead', 'queued member msg'),
        origin: { kind: 'team-message', from: 'lead' },
      }])
    })

    it('a store-only transfer keeps the old root live so a failed migration rolls back cleanly', async () => {
      const NEW_ROOT = 'root-2'
      host.addSession({
        id: NEW_ROOT, teamRootId: NEW_ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      // Queue a message for the busy lead and subscribe to the old root.
      host.sessions.get(LEAD)!.turnInFlight = true
      await service.sendMessage(WORKER, { to: 'lead', text: 'queued lead msg' })
      const sub = await service.subscribe(ROOT)
      const reader = sub.iterable[Symbol.asyncIterator]()

      // Step 1 only moves the store file: the old root's subscription and its
      // queued lead delivery are still alive (unlike the combined transfer).
      await service.transferTeamStore(ROOT, NEW_ROOT)
      const moved = (await store.read(NEW_ROOT))!
      expect(moved.messages.find((m) => m.text === 'queued lead msg')?.delivered).not.toBe(false)

      // A rehome/bind failure rolls the store back; the old subscription still
      // streams and a new write lands on the old root.
      await service.transferTeamStore(NEW_ROOT, ROOT)
      await service.createTask(LEAD, { subject: 'after rollback' })
      const next = await Promise.race([
        reader.next(),
        new Promise<IteratorResult<unknown>>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 100)),
      ])
      expect(next.done).toBe(false)
      expect((await store.read(ROOT))?.tasks.map((t) => t.subject)).toEqual(['after rollback'])

      // The explicit in-memory commit still ends subscriptions and drops the
      // old-lead delivery on the migrated record.
      await service.transferTeamStore(ROOT, NEW_ROOT)
      await service.commitTeamTransfer(ROOT, NEW_ROOT)
      expect((await reader.next()).done).toBe(true)
      const migrated = (await store.read(NEW_ROOT))!
      expect(migrated.messages.find((m) => m.text === 'queued lead msg')).toMatchObject({
        delivered: false, error: 'team root migrated',
      })
    })

    it('prunes shutdown requests for a removed member (by id, with a name fallback)', async () => {
      await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      await service.updateMember(LEAD, { member: 'worker2', action: 'shutdown_request' })
      await service.handleMemberRemoved(ROOT, 'worker', WORKER)
      let snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests?.map((r) => r.memberId)).toEqual([WORKER2])
      // Records matched by name when the caller has no id (legacy signature).
      await service.handleMemberRemoved(ROOT, 'worker2')
      snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.shutdownRequests).toBeUndefined()
    })

    it('retires a migrated/torn-down root against in-flight writes and reactivates on rollback or ensure', async () => {
      const NEW_ROOT = 'root-2'
      host.addSession({
        id: NEW_ROOT, teamRootId: NEW_ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      const oldFile = join(dir, 'teams', `${ROOT}.json`)
      await service.transferTeamRoot(ROOT, NEW_ROOT)
      // A writer that resolved its actor before/during the migration must not
      // recreate `<oldRoot>.json` through TeamStore.mutate's freshRecord.
      await expectCode(service.createTask(LEAD, { subject: 'stale write' }), 'TEAM_DISABLED', 409)
      expect(existsSync(oldFile)).toBe(false)
      expect(await store.read(ROOT)).toBeNull()

      // Rollback re-activates the old root and retires the replacement.
      await service.transferTeamRoot(NEW_ROOT, ROOT)
      expect((await service.createTask(LEAD, { subject: 'after rollback' })).subject).toBe('after rollback')
      await expectCode(service.createTask(NEW_ROOT, { subject: 'stale new' }), 'TEAM_DISABLED', 409)

      // removeTeam retires too; re-enabling Team mode (ensureTeam) starts fresh.
      await service.removeTeam(ROOT)
      await expectCode(service.createTask(LEAD, { subject: 'after remove' }), 'TEAM_DISABLED', 409)
      expect(existsSync(oldFile)).toBe(false)
      await service.ensureTeam(ROOT)
      expect((await service.createTask(LEAD, { subject: 'fresh team' })).subject).toBe('fresh team')
    })

    it('assertTeamReadable refuses migration while a member is live in another host', async () => {
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(service.assertTeamReadable(ROOT), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.hostedElsewhere = false
      await expect(service.assertTeamReadable(ROOT)).resolves.toBeUndefined()
    })
  })

  describe('team settings (C-1)', () => {
    it('defaults autoClaim/staleReminders to false and persists + broadcasts partial patches', async () => {
      const sub = await service.subscribe(ROOT)
      const reader = sub.iterable[Symbol.asyncIterator]()
      expect(sub.snapshot.autoClaim).toBe(false)
      expect(sub.snapshot.staleReminders).toBe(false)
      expect(service.settingsOf(ROOT)).toEqual({ writeScopesMode: 'advisory', autoClaim: false, staleReminders: false })
      expect(service.settingsOf('unknown-root')).toEqual({
        writeScopesMode: 'advisory', autoClaim: false, staleReminders: false,
      })

      const auto = await service.updateSettings(LEAD, { autoClaim: true })
      expect(auto).toMatchObject({ autoClaim: true, staleReminders: false, writeScopesMode: 'advisory' })
      expect(service.settingsOf(ROOT)).toMatchObject({ autoClaim: true, staleReminders: false })
      expect((await reader.next()).value).toMatchObject({ autoClaim: true, staleReminders: false })
      // Persisted on disk and readable by a fresh service.
      expect((await store.read(ROOT))!.autoClaim).toBe(true)
      expect((await new TeamStore({ stateDir: dir }).read(ROOT))!.autoClaim).toBe(true)

      const both = await service.updateSettings(LEAD, {
        autoClaim: false, staleReminders: true, writeScopesMode: 'enforced',
      })
      expect(both).toMatchObject({ autoClaim: false, staleReminders: true, writeScopesMode: 'enforced' })
      expect(service.settingsOf(ROOT)).toEqual({
        writeScopesMode: 'enforced', autoClaim: false, staleReminders: true,
      })
      expect(service.writeScopesModeOf(ROOT)).toBe('enforced')

      // A writeScopes-only patch leaves the other settings untouched.
      const modeOnly = await service.updateSettings(LEAD, { writeScopesMode: 'advisory' })
      expect(modeOnly).toMatchObject({ writeScopesMode: 'advisory', autoClaim: false, staleReminders: true })
      sub.unsubscribe()
    })

    it('validates patches and enforces lead-only + enabled team', async () => {
      for (const patch of [
        {},
        { nope: true },
        { writeScopesMode: 'sometimes' },
        { writeScopesMode: 1 },
        { autoClaim: 'yes' },
        { autoClaim: 1 },
        { staleReminders: 0 },
        { staleReminders: null },
        'not-object',
        null,
      ]) {
        const err = await expectCode(service.updateSettings(LEAD, patch), 'TEAM_SETTINGS_INVALID', 400)
        expect(err.message).toBeTruthy()
      }
      await expectCode(service.updateSettings(WORKER, { autoClaim: true }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.updateSettings(WORKER, { writeScopesMode: 'enforced' }), 'TEAM_LEAD_REQUIRED', 403)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.updateSettings(LEAD, { autoClaim: true }), 'TEAM_DISABLED', 409)
    })

    it('keeps settings across team migration and reload', async () => {
      const NEW_ROOT = 'root-migrated'
      host.addSession({
        id: NEW_ROOT, teamRootId: NEW_ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      await service.updateSettings(LEAD, { autoClaim: true, staleReminders: true, writeScopesMode: 'enforced' })
      await service.transferTeamRoot(ROOT, NEW_ROOT)
      const snapshot = await service.snapshotForSession(NEW_ROOT)
      expect(snapshot).toMatchObject({
        rootId: NEW_ROOT, writeScopesMode: 'enforced', autoClaim: true, staleReminders: true,
      })
      expect(service.settingsOf(NEW_ROOT)).toEqual({
        writeScopesMode: 'enforced', autoClaim: true, staleReminders: true,
      })
      expect(service.settingsOf(ROOT)).toEqual({
        writeScopesMode: 'advisory', autoClaim: false, staleReminders: false,
      })
      const reloaded = new TeamService({ store: new TeamStore({ stateDir: dir }), host })
      try {
        expect(await reloaded.snapshotForSession(NEW_ROOT)).toMatchObject({
          autoClaim: true, staleReminders: true, writeScopesMode: 'enforced',
        })
      } finally {
        reloaded.dispose()
      }
    })
  })

  describe('team_wait events (C-1)', () => {
    it('times out with the current seq, leaks no waiter and does not write the store', async () => {
      const before = await store.read(ROOT)
      const res = await service.waitForTeam(LEAD, { timeoutMs: 20 })
      expect(res.status).toBe('timeout')
      expect(res.events).toEqual([])
      expect(res.seq).toBe(0)
      expect(res.truncated).toBe(false)
      expect(res.elapsedMs).toBeGreaterThanOrEqual(10)
      expect(waiterCount(service, ROOT)).toBe(0)
      expect((await store.read(ROOT))!.rev).toBe(before!.rev)

      const immediate = await service.waitForTeam(LEAD, { timeoutMs: 0 })
      expect(immediate).toMatchObject({ status: 'timeout', events: [], seq: 0 })
    })

    it('validates input, requires the lead and exposes a corrupt store', async () => {
      for (const input of [
        { timeoutMs: -1 },
        { timeoutMs: 60_001 },
        { timeoutMs: 1.5 },
        { sinceSeq: -1 },
        { sinceSeq: 1.2 },
        { kinds: ['nope'] },
        { kinds: 'task' },
        { taskId: '' },
        { taskId: 5 },
      ]) {
        await expectCode(service.waitForTeam(LEAD, input as never), 'TEAM_WAIT_INVALID', 400)
      }
      await expectCode(service.waitForTeam(WORKER, { timeoutMs: 0 }), 'TEAM_LEAD_REQUIRED', 403)

      await fs.writeFile(join(dir, 'teams', `${ROOT}.json`), '{not json', 'utf8')
      const corrupt = new TeamService({ store: new TeamStore({ stateDir: dir }), host })
      try {
        await expectCode(corrupt.waitForTeam(LEAD, { timeoutMs: 0 }), 'TEAM_STORE_CORRUPT', 409)
      } finally {
        corrupt.dispose()
      }
    })

    it('returns timeout immediately when the team file does not exist yet', async () => {
      host.addSession({
        id: 'root-empty', teamRootId: 'root-empty', teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      const res = await service.waitForTeam('root-empty', { timeoutMs: 5_000 })
      expect(res).toMatchObject({ status: 'timeout', events: [], seq: 0, truncated: false })
      expect(res.elapsedMs).toBeLessThan(1_000)
    })

    it('wakes on task changes and replays retained events immediately with sinceSeq', async () => {
      const wait = service.waitForTeam(LEAD, { timeoutMs: 2_000 })
      await waitForWaiter(service, ROOT)
      const created = await service.createTask(LEAD, { subject: 'wake me' })
      const res = await wait
      expect(res.status).toBe('event')
      expect(res.events).toHaveLength(1)
      expect(res.events[0]).toMatchObject({ kind: 'task', taskId: created.id })
      expect(res.events[0]!.summary).toBe('task "wake me" (task-1) created')
      expect(res.seq).toBe(res.events[0]!.seq)
      expect(waiterCount(service, ROOT)).toBe(0)

      const replay = await service.waitForTeam(LEAD, { sinceSeq: 0, timeoutMs: 5_000 })
      expect(replay.status).toBe('event')
      expect(replay.events.map((event) => event.seq)).toEqual([res.seq])
      expect(replay.seq).toBe(res.seq)
      expect(replay.truncated).toBe(false)

      // A sinceSeq beyond the ring is treated as the current seq (waits/times out).
      const after = await service.waitForTeam(LEAD, { sinceSeq: 99, timeoutMs: 10 })
      expect(after).toMatchObject({ status: 'timeout', events: [], seq: res.seq })
    })

    it('wakes on messages, member settles, approvals and shutdown requests', async () => {
      let wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['message'] })
      await waitForWaiter(service, ROOT)
      await service.sendMessage(LEAD, { to: 'worker', text: 'hello there' })
      let res = await wait
      expect(res.status).toBe('event')
      expect(res.events[0]).toMatchObject({ kind: 'message', member: 'lead' })
      expect(res.events[0]!.summary).toContain('message from lead to worker (message): hello there')

      wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['member'] })
      await waitForWaiter(service, ROOT)
      await service.onTurnSettled(WORKER, { summary: 'done auditing' })
      res = await wait
      expect(res.events[0]).toMatchObject({ kind: 'member', member: 'worker' })
      expect(res.events[0]!.summary).toBe('teammate "worker" finished a turn: done auditing')

      wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['approval'] })
      await waitForWaiter(service, ROOT)
      await service.onMemberWaitingApproval(WORKER, 'Bash: npm test')
      res = await wait
      expect(res.events[0]).toMatchObject({ kind: 'approval', member: 'worker' })
      expect(res.events[0]!.summary).toContain('waiting for approval')

      wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['shutdown'] })
      await waitForWaiter(service, ROOT)
      await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request', reason: 'wrap up' })
      res = await wait
      expect(res.events[0]).toMatchObject({ kind: 'shutdown', member: 'worker' })
      expect(res.events[0]!.summary).toMatch(/^shutdown request shutdown-[0-9a-f]+ for worker pending$/)
    })

    it('filters by kinds/taskId and wakes on settings changes', async () => {
      let wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['message'] })
      await waitForWaiter(service, ROOT)
      await service.createTask(LEAD, { subject: 'ignored by filter' })
      expect(waiterCount(service, ROOT)).toBe(1)
      await service.updateSettings(LEAD, { autoClaim: true })
      expect(waiterCount(service, ROOT)).toBe(1)
      await service.sendMessage(LEAD, { to: 'worker', text: 'finally' })
      let res = await wait
      expect(res.events.map((event) => event.kind)).toEqual(['message'])
      await service.updateSettings(LEAD, { autoClaim: false })

      // task-1 already exists from the first part, so the filtered creation is
      // task-2 and the matching one is task-3.
      wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['task'], taskId: 'task-3' })
      await waitForWaiter(service, ROOT)
      await service.createTask(LEAD, { subject: 'task two' })
      expect(waiterCount(service, ROOT)).toBe(1)
      await service.createTask(LEAD, { subject: 'task three' })
      res = await wait
      expect(res.events).toHaveLength(1)
      expect(res.events[0]).toMatchObject({ kind: 'task', taskId: 'task-3' })
      expect(waiterCount(service, ROOT)).toBe(0)

      wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['settings'] })
      await waitForWaiter(service, ROOT)
      await service.updateSettings(LEAD, { staleReminders: true })
      res = await wait
      expect(res.events[0]).toMatchObject({ kind: 'settings' })
      expect(res.events[0]!.summary).toBe('team settings: staleReminders=true')
    })

    it('caps one return at TEAM_WAIT_RETURN_MAX, pages with sinceSeq, and flags evicted sinceSeq', async () => {
      const wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['task'] })
      await waitForWaiter(service, ROOT)
      // Simulate a burst of 25 ready tasks appearing in one snapshot.
      await store.mutate(ROOT, (draft) => {
        for (let i = 1; i <= 25; i++) {
          draft.tasks.push({
            id: `task-${i}`, subject: `burst ${i}`, description: '', status: 'pending', createdBy: 'lead',
            blockedBy: [], writeScopes: [], createdAt: 1_000 + i, updatedAt: 1_000 + i, revision: 1,
          })
        }
        draft.nextTaskNumber = 26
      })
      await service.broadcastSnapshot(ROOT)
      const first = await wait
      expect(first.status).toBe('event')
      expect(first.events).toHaveLength(TEAM_WAIT_RETURN_MAX)
      expect(first.events[0]!.seq).toBe(1)
      expect(first.seq).toBe(TEAM_WAIT_RETURN_MAX)
      expect(first.truncated).toBe(true)

      const rest = await service.waitForTeam(LEAD, { sinceSeq: first.seq, timeoutMs: 0, kinds: ['task'] })
      expect(rest.status).toBe('event')
      expect(rest.events).toHaveLength(5)
      expect(rest.events.map((event) => event.taskId)).toEqual(['task-21', 'task-22', 'task-23', 'task-24', 'task-25'])
      expect(rest.seq).toBe(25)
      expect(rest.truncated).toBe(false)

      // Push the ring past TEAM_WAIT_RING_MAX: sinceSeq 0 now flags eviction.
      await store.mutate(ROOT, (draft) => {
        for (let i = 26; i <= 70; i++) {
          draft.tasks.push({
            id: `task-${i}`, subject: `burst ${i}`, description: '', status: 'pending', createdBy: 'lead',
            blockedBy: [], writeScopes: [], createdAt: 1_000 + i, updatedAt: 1_000 + i, revision: 1,
          })
        }
        draft.nextTaskNumber = 71
      })
      await service.broadcastSnapshot(ROOT)
      const evicted = await service.waitForTeam(LEAD, { sinceSeq: 0, timeoutMs: 0, kinds: ['task'] })
      expect(evicted.status).toBe('event')
      expect(evicted.events[0]!.seq).toBe(21)
      expect(evicted.events).toHaveLength(TEAM_WAIT_RETURN_MAX)
      expect(evicted.truncated).toBe(true)
    })

    it('aborts via AbortSignal, removeTeam and dispose without leaking waiters', async () => {
      const controller = new AbortController()
      const abortedWait = service.waitForTeam(LEAD, { timeoutMs: 5_000 }, controller.signal)
      await waitForWaiter(service, ROOT)
      controller.abort()
      const aborted = await abortedWait
      expect(aborted).toMatchObject({ status: 'aborted', events: [], seq: 0 })
      expect(waiterCount(service, ROOT)).toBe(0)

      const pre = await service.waitForTeam(LEAD, { timeoutMs: 5_000 }, AbortSignal.abort())
      expect(pre).toMatchObject({ status: 'aborted', events: [] })

      const removedWait = service.waitForTeam(LEAD, { timeoutMs: 5_000 })
      await waitForWaiter(service, ROOT)
      await service.removeTeam(ROOT)
      await expect(removedWait).resolves.toMatchObject({ status: 'aborted', events: [] })
      expect(waiterCount(service, ROOT)).toBe(0)

      await service.ensureTeam(ROOT)
      const disposedWait = service.waitForTeam(LEAD, { timeoutMs: 5_000 })
      await waitForWaiter(service, ROOT)
      service.dispose()
      await expect(disposedWait).resolves.toMatchObject({ status: 'aborted', events: [] })
    })

    it('produces events from cross-host changes while waiting via pollOnce', async () => {
      const wait = service.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['task'] })
      await waitForWaiter(service, ROOT)
      const otherStore = new TeamStore({ stateDir: dir })
      await otherStore.mutate(ROOT, (draft) => {
        draft.tasks.push({
          id: 'task-1', subject: 'from another host', description: '', status: 'pending', createdBy: 'lead',
          blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        })
        draft.nextTaskNumber = 2
      })
      await service.pollOnce()
      const res = await wait
      expect(res.status).toBe('event')
      expect(res.events[0]).toMatchObject({ kind: 'task', taskId: 'task-1' })
    })
  })

  describe('auto-claim (C-1)', () => {
    it('is off by default: a settle leaves ready tasks untouched', async () => {
      const created = await service.createTask(LEAD, { subject: 'stay pending' })
      await service.onTurnSettled(WORKER, { summary: 'idle' })
      const after = await service.getTask(LEAD, created.id)
      expect(after).toMatchObject({ status: 'pending', revision: 1 })
      expect(after.owner).toBeUndefined()
      expect(host.deliveries.some((delivery) => delivery.sessionId === WORKER)).toBe(false)
    })

    it('auto-claims a ready task for the settled idle member and delivers the auto-claim message', async () => {
      const created = await service.createTask(LEAD, { subject: 'claimed later' })
      await service.updateSettings(LEAD, { autoClaim: true })
      expect((await service.getTask(LEAD, created.id)).owner).toBeUndefined()

      await service.onTurnSettled(WORKER, { summary: 'idle' })
      const claimed = await service.getTask(LEAD, created.id)
      expect(claimed).toMatchObject({ owner: 'worker', status: 'in_progress', revision: 2 })
      const autoMsgs = host.deliveries.filter((delivery) => delivery.sessionId === WORKER)
      expect(autoMsgs).toHaveLength(1)
      expect(autoMsgs[0]).toMatchObject({
        origin: { kind: 'team-message', from: 'lead' },
        text: formatTeamMessageText('lead', formatTaskAutoClaimText(claimed)),
      })
      const snapshot = await service.snapshotForSession(LEAD)
      expect(snapshot.messages.at(-1)).toMatchObject({
        kind: 'message', from: 'lead', to: 'worker',
        text: formatTaskAutoClaimText(claimed), delivered: true,
      })
    })

    it('does not auto-claim on an owned create and defers unowned creates until the caller releases them', async () => {
      await service.updateSettings(LEAD, { autoClaim: true })
      // An owned create must not wake an idle member for some other ready task.
      const earlier = await service.createTask(LEAD, { subject: 'earlier ready' }, { deferAutoClaim: true })
      const owned = await service.createTask(LEAD, { subject: 'owned', owner: 'worker' })
      expect(owned).toMatchObject({ owner: 'worker', status: 'pending' })
      expect((await service.getTask(LEAD, earlier.id)).owner).toBeUndefined()
      expect(host.deliveries.filter((delivery) => delivery.sessionId === WORKER)).toHaveLength(0)

      // A deferred unowned create stays unclaimed until the caller triggers it
      // (the task tool waits for the TaskCreated hook first).
      const deferred = await service.createTask(LEAD, { subject: 'deferred' }, { deferAutoClaim: true })
      expect((await service.getTask(LEAD, deferred.id)).owner).toBeUndefined()
      expect(host.deliveries.filter((delivery) => delivery.sessionId === WORKER)).toHaveLength(0)

      const claimed = await service.autoClaimBoard(LEAD)
      expect(claimed?.id).toBe(earlier.id)
      expect(claimed).toMatchObject({ owner: 'worker', status: 'in_progress' })
      const autoMsgs = host.deliveries.filter((delivery) => delivery.sessionId === WORKER)
      expect(autoMsgs).toHaveLength(1)
      expect(autoMsgs[0]!.text).toBe(formatTeamMessageText('lead', formatTaskAutoClaimText(claimed!)))

      // A member session may trigger the deferred claim too (a member-created
      // unowned task still advances the board for another idle member).
      const claimedDeferred = await service.autoClaimBoard(WORKER)
      expect(claimedDeferred?.id).toBe(deferred.id)
      expect(claimedDeferred).toMatchObject({ owner: 'worker2', status: 'in_progress' })
    })

    it('removeMember advances the board after the exclusive section (released task auto-claimed)', async () => {
      await service.updateSettings(LEAD, { autoClaim: true })
      await store.mutate(ROOT, (draft) => {
        draft.tasks.push({
          id: 'task-90', subject: 'owned', description: '', status: 'in_progress', owner: 'worker',
          createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 2,
        })
        draft.nextTaskNumber = 91
      })
      host.deliveries.length = 0
      host.deleteHook = async (sessionId) => {
        if (sessionId === WORKER) await service.handleMemberRemoved(ROOT, 'worker', WORKER)
      }
      try {
        await service.removeMember(LEAD, 'worker')
      } finally {
        host.deleteHook = undefined
      }
      expect(await service.getTask(LEAD, 'task-90')).toMatchObject({ owner: 'worker2', status: 'in_progress' })
      const msgs = host.deliveries.filter((delivery) => delivery.sessionId === WORKER2)
      expect(msgs).toHaveLength(1)
      expect(msgs[0]!.text).toContain('auto-claimed')
    })

    it('prefers the settled member over other idle members and also claims at onSessionIdle', async () => {
      const first = await service.createTask(LEAD, { subject: 'for worker2' })
      await service.updateSettings(LEAD, { autoClaim: true })
      await service.onTurnSettled(WORKER2, { summary: 'idle' })
      expect((await service.getTask(LEAD, first.id)).owner).toBe('worker2')

      const second = await service.createTask(LEAD, { subject: 'for worker' })
      // createTask auto-claimed the second task for the first idle member.
      expect((await service.getTask(LEAD, second.id)).owner).toBe('worker')

      // Move both tasks to pending_review (does not block new claims).
      await service.reportTask(WORKER2, { taskId: first.id, outcome: 'done', summary: 'done' })
      await service.reportTask(WORKER, { taskId: second.id, outcome: 'done', summary: 'done' })
      const { result: third } = await store.mutate(ROOT, (draft) => {
        // Insert a task directly (no auto-claim hook) to exercise the idle path.
        const task = {
          id: 'task-99', subject: 'idle claim', description: '', status: 'pending' as const, createdBy: 'lead',
          blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        }
        draft.tasks.push(task)
        draft.nextTaskNumber = 100
        return task
      })
      await service.onSessionIdle(WORKER2)
      expect((await service.getTask(LEAD, third.id)).owner).toBe('worker2')
    })

    it('flushes queued deliveries before auto-claim; a delivered batch skips claiming', async () => {
      const task = await service.createTask(LEAD, { subject: 'after queue' })
      await service.updateSettings(LEAD, { autoClaim: true })
      const ws = host.sessions.get(WORKER)!
      const ws2 = host.sessions.get(WORKER2)!
      ws.turnInFlight = true
      ws.phase = 'working'
      await service.sendMessage(LEAD, { to: 'worker', text: 'queued work' })
      ws2.slept = true
      ws2.running = false
      ws2.phase = 'dormant'
      ws.turnInFlight = false
      ws.phase = 'idle'

      await service.onSessionIdle(WORKER)
      expect(host.deliveries.filter((delivery) => delivery.sessionId === WORKER).map((delivery) => delivery.text))
        .toEqual([formatTeamMessageText('lead', 'queued work')])
      expect(await service.getTask(LEAD, task.id)).toMatchObject({ status: 'pending', revision: 1 })
    })

    it('skips busy, sleeping, permission-waiting and asleep-worktree members', async () => {
      const task = await service.createTask(LEAD, { subject: 'waits' })
      await service.updateSettings(LEAD, { autoClaim: true })
      const ws = host.sessions.get(WORKER)!
      const ws2 = host.sessions.get(WORKER2)!
      ws.phase = 'working'
      ws.turnInFlight = true
      ws2.slept = true
      ws2.running = false
      ws2.phase = 'dormant'
      await service.maybeAutoClaim(ROOT)
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()

      ws.phase = 'idle'
      ws.turnInFlight = true
      await service.maybeAutoClaim(ROOT)
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()

      ws.turnInFlight = false
      ws.pendingPermissionCount = 1
      await service.maybeAutoClaim(ROOT)
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()

      ws.pendingPermissionCount = 0
      await service.maybeAutoClaim(ROOT)
      expect(await service.getTask(LEAD, task.id)).toMatchObject({ owner: 'worker', status: 'in_progress' })
    })

    it('skips members with an approved shutdown request or a pending delivery inbox', async () => {
      const task = await service.createTask(LEAD, { subject: 'waits more' })
      await service.updateSettings(LEAD, { autoClaim: true })
      const agent = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      await service.respondShutdown(WORKER, { requestId: agent.shutdown!.requestId, decision: 'approve' })
      const ws2 = host.sessions.get(WORKER2)!
      ws2.turnInFlight = true
      await service.sendMessage(LEAD, { to: 'worker2', text: 'queued' })
      ws2.turnInFlight = false
      ws2.phase = 'idle'

      await service.maybeAutoClaim(ROOT)
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()

      // Flushing the queued batch skips auto-claim on the delivered boundary…
      await service.onSessionIdle(WORKER2)
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()
      // …but a later idle check can claim for the now-empty-inbox member.
      await service.maybeAutoClaim(ROOT)
      expect((await service.getTask(LEAD, task.id)).owner).toBe('worker2')
    })

    it('skips a member with an in_progress task; pending_review does not block; createTask returns the claimed clone', async () => {
      const first = await service.createTask(LEAD, { subject: 'first', owner: 'worker' })
      await service.updateTask(WORKER, { taskId: first.id, action: 'claim' })
      const second = await service.createTask(LEAD, { subject: 'second' })
      await service.updateSettings(LEAD, { autoClaim: true })
      await service.maybeAutoClaim(ROOT)
      expect(await service.getTask(LEAD, second.id)).toMatchObject({ owner: 'worker2', status: 'in_progress' })

      await service.reportTask(WORKER, { taskId: first.id, outcome: 'done', summary: 'done' })
      const third = await service.createTask(LEAD, { subject: 'third' })
      expect(third).toMatchObject({ owner: 'worker', status: 'in_progress', revision: 2 })
      expect(await service.getTask(LEAD, third.id)).toMatchObject({ owner: 'worker', status: 'in_progress' })
    })

    it('claims newly ready tasks when dependencies complete, and after release returns the claimed clone', async () => {
      const dep = await service.createTask(LEAD, { subject: 'dep', owner: 'worker' })
      const blocked = await service.createTask(LEAD, { subject: 'blocked', blockedBy: [dep.id] })
      await service.updateSettings(LEAD, { autoClaim: true })
      await service.maybeAutoClaim(ROOT)
      expect((await service.getTask(LEAD, blocked.id)).owner).toBeUndefined()

      await service.updateTask(LEAD, { taskId: dep.id, action: 'complete' })
      const unlocked = await service.getTask(LEAD, blocked.id)
      expect(unlocked).toMatchObject({ owner: 'worker', status: 'in_progress' })

      const released = await service.updateTask(WORKER, { taskId: blocked.id, action: 'release' })
      expect(released).toMatchObject({
        owner: 'worker', status: 'in_progress', revision: unlocked.revision + 2,
      })
    })

    it('does not auto-claim on a lead-suppressed settle or an approved-shutdown boundary', async () => {
      const task = await service.createTask(LEAD, { subject: 'not now' })
      await service.updateSettings(LEAD, { autoClaim: true })
      await service.onTurnSettled(WORKER, { summary: 'stopped' }, { skipDelivery: true })
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()
    })

    it('skips auto-claim on an approved-shutdown idle boundary', async () => {
      const task = await service.createTask(LEAD, { subject: 'after sleep' })
      await service.updateSettings(LEAD, { autoClaim: true })
      const agent = await service.updateMember(LEAD, { member: 'worker', action: 'shutdown_request' })
      await service.respondShutdown(WORKER, { requestId: agent.shutdown!.requestId, decision: 'approve' })
      const ws2 = host.sessions.get(WORKER2)!
      ws2.slept = true
      ws2.running = false
      ws2.phase = 'dormant'
      await service.onTurnSettled(WORKER, { summary: 'bye' })
      expect(host.slept).toContain(WORKER)
      expect((await service.getTask(LEAD, task.id)).owner).toBeUndefined()
    })

    it('logs and ignores auto-claim failures without failing the triggering mutation', async () => {
      await service.updateSettings(LEAD, { autoClaim: true })
      const originalMutate = store.mutate.bind(store)
      let calls = 0
      const spy = vi.spyOn(store, 'mutate').mockImplementation(async (rootId, mutator) => {
        calls += 1
        // 1: createTask, 2: the auto-claim claim write.
        if (calls === 2) throw new Error('locked by another process')
        return originalMutate(rootId, mutator)
      })
      try {
        const created = await service.createTask(LEAD, { subject: 'still created' })
        expect(created).toMatchObject({ subject: 'still created', status: 'pending', revision: 1 })
        expect(created.owner).toBeUndefined()
        expect(await service.getTask(LEAD, created.id)).toMatchObject({ status: 'pending' })
      } finally {
        spy.mockRestore()
      }
    })

    it('does not write the store when there is no candidate or only lead-owned tasks', async () => {
      await service.updateSettings(LEAD, { autoClaim: true })
      const before = (await store.read(ROOT))!.rev
      await service.maybeAutoClaim(ROOT)
      expect((await store.read(ROOT))!.rev).toBe(before)

      const leadTask = await service.createTask(LEAD, { subject: 'lead owned', owner: 'lead' })
      const afterCreate = (await store.read(ROOT))!.rev
      await service.maybeAutoClaim(ROOT)
      expect((await store.read(ROOT))!.rev).toBe(afterCreate)
      expect((await service.getTask(LEAD, leadTask.id)).owner).toBe('lead')
    })

    it('suspends auto-claim while members are being cascade-deleted (disband / lead delete)', async () => {
      await service.updateSettings(LEAD, { autoClaim: true })
      // worker owns an in_progress task; worker2 sits idle.
      await store.mutate(ROOT, (draft) => {
        draft.tasks.push({
          id: 'task-90', subject: 'in flight', description: '', status: 'in_progress', owner: 'worker',
          createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 2,
        })
        draft.tasks.push({
          id: 'task-91', subject: 'ready', description: '', status: 'pending',
          createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        })
        draft.nextTaskNumber = 92
      })
      host.deliveries.length = 0
      // SessionManager.delete runs handleMemberRemoved for each deleted member
      // inside the disband cascade.
      host.deleteHook = async (sessionId) => {
        if (sessionId === WORKER) await service.handleMemberRemoved(ROOT, 'worker', WORKER)
        if (sessionId === WORKER2) await service.handleMemberRemoved(ROOT, 'worker2', WORKER2)
      }
      try {
        await service.disbandTeam(LEAD, { confirm: true })
      } finally {
        host.deleteHook = undefined
      }
      // The released task was not auto-claimed for the member that was itself
      // about to be deleted, and no auto-claim message went out mid-teardown.
      expect(host.deliveries).toEqual([])
    })

    it('runTeardown suspends auto-claim only inside the section', async () => {
      await service.updateSettings(LEAD, { autoClaim: true })
      await store.mutate(ROOT, (draft) => {
        draft.tasks.push({
          id: 'task-90', subject: 'owned', description: '', status: 'in_progress', owner: 'worker',
          createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 2,
        })
        draft.tasks.push({
          id: 'task-91', subject: 'ready later', description: '', status: 'pending',
          createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        })
        draft.nextTaskNumber = 92
      })
      host.deliveries.length = 0
      await service.runTeardown(ROOT, async () => {
        await service.handleMemberRemoved(ROOT, 'worker', WORKER)
      })
      // Released inside the section: task-90 is pending again but nothing was
      // claimed or delivered.
      expect(await service.getTask(LEAD, 'task-90')).toMatchObject({ status: 'pending', revision: 3 })
      expect((await service.getTask(LEAD, 'task-91')).owner).toBeUndefined()
      expect(host.deliveries).toEqual([])
      // Once the section ends the next trigger advances the board (board order:
      // the released task-90 goes first).
      const claimed = await service.maybeAutoClaim(ROOT)
      expect(claimed?.id).toBe('task-90')
      expect((await service.getTask(LEAD, 'task-90')).owner).toBe('worker')
      expect(host.deliveries.filter((delivery) => delivery.sessionId === WORKER)).toHaveLength(1)
    })
  })

  describe('stale reminders (C-1)', () => {
    let stale: TeamService
    const boardNotices = async (svc: TeamService) =>
      (await svc.snapshotForSession(LEAD)).messages.filter(
        (message) => message.kind === 'notice' && message.from === TEAM_BOARD_NAME,
      )

    beforeEach(() => {
      // A long scan interval keeps the timer out of the manual-scan tests;
      // the timer test constructs its own service with a short interval.
      stale = new TeamService({ store, host, staleAfterMs: 80, staleScanMs: 600_000 })
    })

    afterEach(() => {
      stale.dispose()
    })

    it('sends one deduped board notice per stale episode and records a stale wait event', async () => {
      await stale.updateSettings(LEAD, { staleReminders: true })
      const task = await stale.createTask(LEAD, { subject: 'stuck unowned' })
      const wait = stale.waitForTeam(LEAD, { timeoutMs: 2_000, kinds: ['stale'] })
      await waitForWaiter(stale, ROOT)
      await sleep(90)
      await stale.scanStale(ROOT)
      const res = await wait
      expect(res.status).toBe('event')
      expect(res.events[0]).toMatchObject({ kind: 'stale', taskId: task.id })
      expect(res.events[0]!.summary).toBe('task "stuck unowned" (task-1) is stale (unclaimed)')

      const notices = await boardNotices(stale)
      expect(notices).toHaveLength(1)
      expect(notices[0]!.to).toBe(TEAM_LEAD_NAME)
      expect(notices[0]!.text.startsWith('Team notice: task board: ')).toBe(true)
      expect(notices[0]!.text).toContain('Task "stuck unowned" (task-1) [pending, unowned] is stale (unclaimed, 1m).')
      expect(host.deliveries.some(
        (delivery) => delivery.sessionId === LEAD
          && delivery.origin.kind === 'team-notice'
          && delivery.origin.from === TEAM_BOARD_NAME,
      )).toBe(true)

      // Same revision + reason is not reminded twice.
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(1)

      // Progress (a revision bump) yields a fresh dedupe key → reminds again.
      await stale.updateTask(LEAD, { taskId: task.id, action: 'edit', subject: 'still stuck' })
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(2)
    })

    it('clears the dedupe key when the owner resumes work so a later stall reminds again', async () => {
      await stale.updateSettings(LEAD, { staleReminders: true })
      const ws = host.sessions.get(WORKER)!
      ws.phase = 'working'
      ws.turnInFlight = true
      const task = await stale.createTask(LEAD, { subject: 'owned work', owner: 'worker' })
      await stale.updateTask(WORKER, { taskId: task.id, action: 'claim' })
      await sleep(90)

      // Owner active → not stale.
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(0)

      // Owner idle long enough → stale, one reminder.
      ws.phase = 'idle'
      ws.turnInFlight = false
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(1)

      // Owner resumes work → key cleared, no new reminder.
      ws.phase = 'working'
      ws.turnInFlight = true
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(1)

      // Owner stalls again → a fresh episode reminds again.
      ws.phase = 'idle'
      ws.turnInFlight = false
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(2)
    })

    it('never marks lead-owned, completed, cancelled or fresh tasks as stale', async () => {
      const slow = new TeamService({ store, host, staleAfterMs: 60_000, staleScanMs: 600_000 })
      try {
        await slow.updateSettings(LEAD, { staleReminders: true })
        await slow.createTask(LEAD, { subject: 'lead task', owner: 'lead' })
        const done = await slow.createTask(LEAD, { subject: 'done task' })
        await slow.updateTask(LEAD, { taskId: done.id, action: 'complete' })
        const cancelled = await slow.createTask(LEAD, { subject: 'cancelled task' })
        await slow.updateTask(LEAD, { taskId: cancelled.id, action: 'cancel' })
        await slow.createTask(LEAD, { subject: 'fresh task' })
        await slow.scanStale(ROOT)
        expect(await boardNotices(slow)).toHaveLength(0)
      } finally {
        slow.dispose()
      }
    })

    it('sends no notice when the feature is off or the team is disabled', async () => {
      await stale.updateSettings(LEAD, { staleReminders: true })
      await stale.createTask(LEAD, { subject: 'would be stale' })
      await sleep(90)

      // Feature off: scan skips and the root leaves staleRoots.
      await stale.updateSettings(LEAD, { staleReminders: false })
      const states = stale as unknown as { staleRoots: Set<string> }
      expect(states.staleRoots.has(ROOT)).toBe(false)
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(0)

      // Disabled team: even with the setting persisted, scan skips.
      await stale.updateSettings(LEAD, { staleReminders: true })
      host.sessions.get(LEAD)!.teamMode = false
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(0)
    })

    it('retries a stale reminder when delivery fails and skips while the lead cannot receive', async () => {
      await stale.updateSettings(LEAD, { staleReminders: true })
      await stale.createTask(LEAD, { subject: 'retry stale' })
      await sleep(90)

      // Lead asleep: nothing is attempted and nothing is marked reminded.
      host.sessions.get(LEAD)!.slept = true
      await stale.scanStale(ROOT)
      expect(await boardNotices(stale)).toHaveLength(0)

      // A failed delivery is recorded but not marked reminded; the next scan retries.
      host.sessions.get(LEAD)!.slept = false
      host.deliveryResult = { ok: false, error: 'lead offline' }
      await stale.scanStale(ROOT)
      expect((await boardNotices(stale)).filter((m) => m.delivered === true)).toHaveLength(0)
      host.deliveryResult = { ok: true }
      await stale.scanStale(ROOT)
      expect((await boardNotices(stale)).filter((m) => m.delivered === true)).toHaveLength(1)
      // Once delivered, the same revision is not reminded again.
      await stale.scanStale(ROOT)
      expect((await boardNotices(stale)).filter((m) => m.delivered === true)).toHaveLength(1)
    })

    it('scans automatically on a timer while staleReminders is on and stops when disabled or removed', async () => {
      const ticker = new TeamService({ store, host, staleAfterMs: 15, staleScanMs: 15 })
      const states = ticker as unknown as { staleTimer: unknown; staleRoots: Set<string> }
      try {
        await ticker.updateSettings(LEAD, { staleReminders: true })
        expect(states.staleRoots.has(ROOT)).toBe(true)
        expect(states.staleTimer).not.toBeNull()
        await ticker.createTask(LEAD, { subject: 'timer task' })
        expect(await waitFor(async () => (await boardNotices(ticker)).length > 0)).toBe(true)

        await ticker.updateSettings(LEAD, { staleReminders: false })
        // An in-flight timer scan that read the old record may briefly re-add
        // the root; the next tick clears it.
        expect(await waitFor(() => !states.staleRoots.has(ROOT) && states.staleTimer === null)).toBe(true)

        await ticker.updateSettings(LEAD, { staleReminders: true })
        await ticker.removeTeam(ROOT)
        expect(await waitFor(() => !states.staleRoots.has(ROOT) && states.staleTimer === null)).toBe(true)
      } finally {
        ticker.dispose()
      }
    })

    it('runs a stale scan at a member idle boundary when reminders are on', async () => {
      const noTimer = new TeamService({ store, host, staleAfterMs: 15, staleScanMs: 600_000 })
      try {
        await noTimer.updateSettings(LEAD, { staleReminders: true })
        await noTimer.createTask(LEAD, { subject: 'idle stale' })
        await sleep(25)
        await noTimer.onTurnSettled(WORKER, { summary: 'idle' })
        expect(await waitFor(async () => (await boardNotices(noTimer)).length > 0)).toBe(true)
      } finally {
        noTimer.dispose()
      }
    })

    it('follows the team across a root migration', async () => {
      const NEW_ROOT = 'root-stale-migrated'
      host.addSession({
        id: NEW_ROOT, teamRootId: NEW_ROOT, teamName: TEAM_LEAD_NAME, teamMode: true,
        running: true, terminated: false, phase: 'idle',
      })
      await stale.updateSettings(LEAD, { staleReminders: true })
      await stale.createTask(LEAD, { subject: 'migrated stale' })
      await sleep(90)
      await stale.transferTeamRoot(ROOT, NEW_ROOT)
      const states = stale as unknown as { staleRoots: Set<string> }
      expect(states.staleRoots.has(NEW_ROOT)).toBe(true)
      expect(states.staleRoots.has(ROOT)).toBe(false)

      await stale.scanStale(NEW_ROOT)
      const notices = (await stale.snapshotForSession(NEW_ROOT)).messages.filter(
        (message) => message.kind === 'notice' && message.from === TEAM_BOARD_NAME,
      )
      expect(notices).toHaveLength(1)
      expect(notices[0]!.text).toContain('Task "migrated stale" (task-1)')
    })
  })

  describe('permission collaboration (C-2)', () => {
    let workDir: string
    let extraDir: string
    let extraDir2: string
    let filePath: string

    beforeEach(async () => {
      workDir = join(dir, 'work')
      extraDir = join(dir, 'extra')
      extraDir2 = join(dir, 'extra2')
      filePath = join(dir, 'a-file.txt')
      await fs.mkdir(workDir, { recursive: true })
      await fs.mkdir(extraDir, { recursive: true })
      await fs.mkdir(extraDir2, { recursive: true })
      await fs.writeFile(filePath, 'x', 'utf8')
      const worker = host.sessions.get(WORKER)!
      worker.baseCwd = workDir
      worker.permissionMode = 'default'
      worker.additionalDirectories = []
    })

    const leadNotices = async (svc = service) =>
      (await svc.snapshotForSession(LEAD)).messages.filter((message) => message.kind === 'notice')

    it('validates lead proposals and rejects invalid/unknown/unsafe targets without writing the store', async () => {
      const before = (await store.read(ROOT))!.rev
      await expectCode(service.requestPermission(WORKER, { member: 'worker2', permissionMode: 'auto' }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.requestPermission(LEAD, { member: 'nobody', permissionMode: 'auto' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      await expectCode(service.requestPermission(LEAD, { member: 'lead', permissionMode: 'auto' }), 'TEAM_NAME_INVALID', 400)
      await expectCode(service.requestPermission(LEAD, { member: 'worker' }), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto', allowedPath: extraDir }), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto', reason: 5 as never }), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto', reason: 'x'.repeat(501) }), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'acceptEdits' as never }), 'TEAM_PERMISSION_INVALID', 400)
      // Already in that mode.
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'default' }), 'TEAM_PERMISSION_INVALID', 400)
      // Lead cap: lead defaults to ask, so a member cannot be proposed auto.
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' }), 'TEAM_PERMISSION_INVALID', 400)
      // Preset pin wins.
      host.sessions.get(WORKER)!.agentPermissionPin = 'default'
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' }), 'TEAM_PERMISSION_PINNED', 409)
      host.sessions.get(WORKER)!.agentPermissionPin = undefined
      // Terminated / hosted elsewhere.
      host.sessions.get(WORKER)!.terminated = true
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.terminated = false
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.hostedElsewhere = false

      expect((await store.read(ROOT))!.rev).toBe(before)
      expect((await service.snapshotForSession(LEAD)).permissionRequests).toBeUndefined()
    })

    it('creates a mode proposal when capped by the lead mode, persists it to the snapshot, and sends no message', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'auto'
      const req = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto', reason: ' speed ' })
      expect(req.id).toMatch(/^perm-[0-9a-f]{8}$/)
      expect(req).toMatchObject({
        kind: 'permission_mode', memberId: WORKER, memberName: 'worker', permissionMode: 'auto',
        reason: 'speed', state: 'pending',
      })
      expect(req.allowedPath).toBeUndefined()
      expect(req.requestedAt).toBeTypeOf('number')

      const snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests).toEqual([req])
      expect(snap.messages).toEqual([])
      expect(host.deliveries).toEqual([])
      expect((await store.read(ROOT))!.permissionRequests).toEqual([req])

      // A wider lead permits a wider proposal; bypass on the lead caps nothing.
      host.sessions.get(LEAD)!.permissionMode = 'default'
      await expectCode(service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' }), 'TEAM_PERMISSION_INVALID', 400)
      host.sessions.get(LEAD)!.permissionMode = 'bypassPermissions'
      const bypass = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'bypassPermissions' })
      expect(bypass).toMatchObject({ permissionMode: 'bypassPermissions', state: 'pending' })
    })

    it('validates allowed-path proposals against the member workspace', async () => {
      const before = (await store.read(ROOT))!.rev
      for (const input of [
        { member: 'worker', allowedPath: '' },
        { member: 'worker', allowedPath: 5 as never },
        { member: 'worker', allowedPath: join(dir, 'missing') },
        { member: 'worker', allowedPath: filePath },
        { member: 'worker', allowedPath: workDir },
        { member: 'worker', allowedPath: resolve('/') },
        { member: 'worker', allowedPath: 'x'.repeat(1030) },
      ]) {
        await expectCode(service.requestPermission(LEAD, input as never), 'TEAM_PERMISSION_INVALID', 400)
      }
      host.sessions.get(WORKER)!.additionalDirectories = [extraDir]
      await expectCode(service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir }), 'TEAM_PERMISSION_INVALID', 400)
      host.sessions.get(WORKER)!.additionalDirectories = []
      expect((await store.read(ROOT))!.rev).toBe(before)

      // Relative paths resolve against the member's base cwd and normalize.
      const relativeDir = join(workDir, 'rel-extra')
      await fs.mkdir(relativeDir, { recursive: true })
      const req = await service.requestPermission(LEAD, { member: 'worker', allowedPath: 'rel-extra', reason: ' extra data ' })
      expect(req).toMatchObject({
        kind: 'allowed_path', memberId: WORKER, memberName: 'worker', allowedPath: relativeDir,
        reason: 'extra data', state: 'pending',
      })
      expect(req.permissionMode).toBeUndefined()
      expect((await service.snapshotForSession(LEAD)).permissionRequests).toEqual([req])
    })

    it('canonicalizes allowed paths: links to a root, the member cwd, or an already-allowed dir are refused', async () => {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      const root = parse(dir).root
      const linkRoot = join(dir, 'link-root')
      const linkCwd = join(dir, 'link-cwd')
      const linkAllowed = join(dir, 'link-allowed')
      await fs.symlink(root, linkRoot, linkType)
      await fs.symlink(workDir, linkCwd, linkType)
      await fs.symlink(extraDir, linkAllowed, linkType)
      try {
        // Lexically these are ordinary subdirectories of the temp dir, but
        // the realpath is a filesystem root / the member cwd / an allowed dir.
        await expectCode(
          service.requestPermission(LEAD, { member: 'worker', allowedPath: linkRoot }),
          'TEAM_PERMISSION_INVALID',
          400,
        )
        await expectCode(
          service.requestPermission(LEAD, { member: 'worker', allowedPath: linkCwd }),
          'TEAM_PERMISSION_INVALID',
          400,
        )
        host.sessions.get(WORKER)!.additionalDirectories = [extraDir]
        await expectCode(
          service.requestPermission(LEAD, { member: 'worker', allowedPath: linkAllowed }),
          'TEAM_PERMISSION_INVALID',
          400,
        )
        host.sessions.get(WORKER)!.additionalDirectories = []

        // A link to a fresh directory stores the canonical target, so the
        // user approves (and the member receives) the real directory.
        const linkExtra = join(workDir, 'link-extra')
        await fs.symlink(extraDir2, linkExtra, linkType)
        const req = await service.requestPermission(LEAD, { member: 'worker', allowedPath: linkExtra })
        expect(req).toMatchObject({ kind: 'allowed_path', allowedPath: extraDir2 })
        const approved = await service.approvePermissionRequest(LEAD, req.id)
        expect(approved.request.state).toBe('approved')
        expect(host.allowedPathsAdded).toEqual([{ memberId: WORKER, path: extraDir2 }])
      } finally {
        await fs.unlink(linkRoot).catch(() => {})
        await fs.unlink(linkCwd).catch(() => {})
        await fs.unlink(linkAllowed).catch(() => {})
      }
    })

    it('re-runs the canonical path checks at approval time (swapped link, hand-edited root link)', async () => {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      const linkRoot = join(dir, 'link-root')
      await fs.symlink(parse(dir).root, linkRoot, linkType)
      try {
        // The proposed directory is swapped for a link to another directory.
        const req1 = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
        await fs.rm(extraDir, { recursive: true })
        await fs.symlink(extraDir2, extraDir, linkType)
        await expectCode(service.approvePermissionRequest(LEAD, req1.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)
        expect(host.allowedPathsAdded).toEqual([])

        // A record hand-edited to a link that resolves to a filesystem root.
        const req2 = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir2 })
        await store.mutate(ROOT, (draft) => {
          draft.permissionRequests = (draft.permissionRequests ?? []).map((r) =>
            r.id === req2.id ? { ...r, allowedPath: linkRoot } : r,
          )
        })
        await expectCode(service.approvePermissionRequest(LEAD, req2.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)
        expect(host.allowedPathsAdded).toEqual([])
        const snap = await service.snapshotForSession(LEAD)
        expect(snap.permissionRequests?.find((r) => r.id === req1.id)?.state).toBe('pending')
        expect(snap.permissionRequests?.find((r) => r.id === req2.id)?.state).toBe('pending')
      } finally {
        await fs.unlink(linkRoot).catch(() => {})
      }
    })

    it("caps proposals and approvals by the lead's effective mode (a preset pin beats stale meta)", async () => {
      const lead = host.sessions.get(LEAD)!
      // Stale meta is wide, but the lead's preset pins it to default.
      lead.permissionMode = 'bypassPermissions'
      lead.agentPermissionPin = 'default'
      await expectCode(
        service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' }),
        'TEAM_PERMISSION_INVALID',
        400,
      )

      // Pin wider than stale meta: auto is allowed, bypass is not.
      lead.agentPermissionPin = 'auto'
      lead.permissionMode = 'default'
      const req = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      await expectCode(
        service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'bypassPermissions' }),
        'TEAM_PERMISSION_INVALID',
        400,
      )

      // Approval re-checks the lead's effective mode: the pin narrows before
      // the user decides, so the stale proposal is refused and stays pending.
      lead.agentPermissionPin = 'default'
      await expectCode(service.approvePermissionRequest(LEAD, req.id), 'TEAM_PERMISSION_INVALID', 400)
      expect(host.permissionModeSets).toEqual([])
      const snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.find((r) => r.id === req.id)?.state).toBe('pending')
    })

    it('closes a pending proposal on retry after the host mode change applied but the record write failed', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'auto'
      const req = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      const originalMutate = store.mutate.bind(store)
      let failed = false
      const spy = vi.spyOn(store, 'mutate').mockImplementation((rootId, mutator) => {
        if (!failed) {
          failed = true
          return Promise.reject(new Error('store busy'))
        }
        return originalMutate(rootId, mutator)
      })
      try {
        await expect(service.setMemberPermissionMode(LEAD, WORKER, 'auto')).rejects.toThrow()
      } finally {
        spy.mockRestore()
      }
      // The host change landed, but the record still holds the pending proposal.
      expect(host.sessions.get(WORKER)!.permissionMode).toBe('auto')
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.find((r) => r.id === req.id)?.state).toBe(
        'pending',
      )

      // Retry: the mode is already applied (host not touched again), but the
      // stale proposal is superseded and the lead is notified.
      const snap = await service.setMemberPermissionMode(LEAD, WORKER, 'auto')
      expect(host.permissionModeSets).toEqual([{ memberId: WORKER, mode: 'auto' }])
      expect(snap.permissionRequests?.find((r) => r.id === req.id)).toMatchObject({
        state: 'rejected',
        responseReason: 'superseded by a direct permission-mode change',
      })
      expect(host.deliveries.at(-1)?.text).toBe(formatTeamPermissionModeChangeText('worker', 'auto'))
    })

    it('supersedes pending requests for the same member/target and caps the list at TEAM_PERMISSION_REQUESTS_MAX', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'bypassPermissions'
      await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      const second = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'bypassPermissions' })
      let snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.map((r) => r.id)).toEqual([second.id])

      // Different allowed paths stay alongside; the same path supersedes.
      const pathA = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      const pathB = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir2 })
      const pathA2 = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.map((r) => r.id).sort()).toEqual([pathA2.id, pathB.id, second.id].sort())
      expect(snap.permissionRequests?.some((r) => r.id === pathA.id)).toBe(false)

      // Another member's proposal is untouched.
      const w2 = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })
      snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.some((r) => r.id === w2.id)).toBe(true)
      expect(snap.permissionRequests?.some((r) => r.id === second.id)).toBe(true)

      // Fill the record with pending records, then add one: the oldest is evicted.
      await store.mutate(ROOT, (draft) => {
        const filler: TeamPermissionRequest[] = Array.from({ length: TEAM_PERMISSION_REQUESTS_MAX }, (_, i) => ({
          id: `perm-f${String(i).padStart(8, '0')}`,
          kind: 'permission_mode' as const,
          memberId: `gone-${i}`,
          memberName: `gone${i}`,
          permissionMode: 'auto' as const,
          state: 'pending' as const,
          requestedAt: 100 + i,
        }))
        draft.permissionRequests = filler
      })
      const newest = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'bypassPermissions' })
      snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests).toHaveLength(TEAM_PERMISSION_REQUESTS_MAX)
      expect(snap.permissionRequests?.some((r) => r.id === 'perm-f00000000')).toBe(false)
      expect(snap.permissionRequests?.at(-1)?.id).toBe(newest.id)

      // A rejected entry is evicted before still-pending older ones.
      await store.mutate(ROOT, (draft) => {
        const target = draft.permissionRequests?.find((r) => r.id === 'perm-f00000015')
        if (target) {
          target.state = 'rejected'
          target.respondedAt = 200
        }
      })
      const newest2 = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })
      snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests).toHaveLength(TEAM_PERMISSION_REQUESTS_MAX)
      expect(snap.permissionRequests?.some((r) => r.id === 'perm-f00000015')).toBe(false)
      expect(snap.permissionRequests?.some((r) => r.id === 'perm-f00000001')).toBe(true)
      expect(snap.permissionRequests?.at(-1)?.id).toBe(newest2.id)
    })

    it('syncs member names on rename and prunes requests when a member is removed', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'bypassPermissions'
      const modeReq = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      const pathReq = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      const w2Req = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })

      await service.updateMember(LEAD, { member: 'worker', action: 'rename', name: 'dev' })
      let snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.map((r) => r.memberName)).toEqual(['dev', 'dev', 'worker2'])
      expect(snap.permissionRequests?.map((r) => r.id)).toEqual([modeReq.id, pathReq.id, w2Req.id])

      await service.handleMemberRemoved(ROOT, 'dev', WORKER)
      snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.map((r) => r.id)).toEqual([w2Req.id])

      // Rename again to exercise the name-only fallback when no id is passed.
      await service.updateMember(LEAD, { member: 'worker2', action: 'rename', name: 'ops' })
      await service.handleMemberRemoved(ROOT, 'ops')
      snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests).toBeUndefined()
    })

    it('validates direct permission-mode changes and is idempotent when the mode is unchanged', async () => {
      await expectCode(service.setMemberPermissionMode(LEAD, WORKER, 'bogus'), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.setMemberPermissionMode(WORKER, WORKER, 'auto'), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.setMemberPermissionMode(LEAD, 'missing-member', 'auto'), 'TEAM_MEMBER_NOT_FOUND', 404)
      host.sessions.get(WORKER)!.agentPermissionPin = 'default'
      await expectCode(service.setMemberPermissionMode(LEAD, WORKER, 'auto'), 'TEAM_PERMISSION_PINNED', 409)
      host.sessions.get(WORKER)!.agentPermissionPin = undefined
      host.sessions.get(WORKER)!.terminated = true
      await expectCode(service.setMemberPermissionMode(LEAD, WORKER, 'auto'), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.terminated = false
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(service.setMemberPermissionMode(LEAD, WORKER, 'auto'), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.hostedElsewhere = false

      host.sessions.get(WORKER)!.permissionMode = 'auto'
      const revBefore = (await store.read(ROOT))!.rev
      const snap = await service.setMemberPermissionMode(LEAD, WORKER, 'auto')
      expect(snap.permissionRequests).toBeUndefined()
      expect(host.permissionModeSets).toEqual([])
      expect((await store.read(ROOT))!.rev).toBe(revBefore)
      expect(host.deliveries).toEqual([])
    })

    it('applies a direct mode change, supersedes pending mode proposals and notifies the lead after the lock', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'bypassPermissions'
      const modeReq = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      const pathReq = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      const w2Req = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })

      // The user's direct switch is NOT capped by the lead's current mode.
      host.sessions.get(LEAD)!.permissionMode = 'default'
      const originalRunExclusive = service.runExclusive.bind(service)
      let depth = 0
      let hostApplyDepth: number | undefined
      let deliveryDepth: number | undefined
      const runSpy = vi.spyOn(service, 'runExclusive').mockImplementation((rootId, fn) =>
        originalRunExclusive(rootId, async () => {
          depth += 1
          try {
            return await fn()
          } finally {
            depth -= 1
          }
        }),
      )
      const originalHostSet = host.setMemberPermissionMode.bind(host)
      const hostSpy = vi.spyOn(host, 'setMemberPermissionMode').mockImplementation(async (memberId, mode) => {
        hostApplyDepth = depth
        await originalHostSet(memberId, mode)
      })
      host.deliverHook = async (input) => {
        if (input.sessionId === LEAD && input.origin.kind === 'team-notice' && input.origin.from === 'worker') {
          deliveryDepth = depth
        }
      }
      let snap
      try {
        snap = await service.setMemberPermissionMode(LEAD, WORKER, 'bypassPermissions')
      } finally {
        runSpy.mockRestore()
        hostSpy.mockRestore()
        host.deliverHook = undefined
      }

      expect(hostApplyDepth).toBe(1)
      expect(deliveryDepth).toBe(0)
      expect(host.permissionModeSets).toEqual([{ memberId: WORKER, mode: 'bypassPermissions' }])
      expect(host.sessions.get(WORKER)!.permissionMode).toBe('bypassPermissions')
      expect(snap.permissionRequests?.find((r) => r.id === modeReq.id)).toMatchObject({
        state: 'rejected', responseReason: 'superseded by a direct permission-mode change',
      })
      expect(snap.permissionRequests?.find((r) => r.id === modeReq.id)?.respondedAt).toBeTypeOf('number')
      expect(snap.permissionRequests?.find((r) => r.id === pathReq.id)?.state).toBe('pending')
      expect(snap.permissionRequests?.find((r) => r.id === w2Req.id)?.state).toBe('pending')

      const text = formatTeamPermissionModeChangeText('worker', 'bypassPermissions')
      expect(host.deliveries).toEqual([expect.objectContaining({
        sessionId: LEAD, text, origin: { kind: 'team-notice', from: 'worker' },
      })])
      const notices = await leadNotices()
      expect(notices.at(-1)).toMatchObject({ from: 'worker', kind: 'notice', text, delivered: true })
    })

    it('reports host apply failures on a direct mode change without notifying', async () => {
      host.setPermissionModeError = new Error('boom')
      await expectCode(service.setMemberPermissionMode(LEAD, WORKER, 'auto'), 'TEAM_PERMISSION_APPLY_FAILED', 409)
      expect(host.permissionModeSets).toEqual([])
      expect(host.deliveries).toEqual([])
      host.setPermissionModeError = new TeamError('TEAM_MEMBER_NOT_FOUND', 'gone', 404)
      await expectCode(service.setMemberPermissionMode(LEAD, WORKER, 'auto'), 'TEAM_MEMBER_NOT_FOUND', 404)
      expect(host.deliveries).toEqual([])
    })

    it('approves a pending mode request by applying it through the host and notifying the lead', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'auto'
      const req = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      const res = await service.approvePermissionRequest(ROOT, req.id)
      expect(res.request).toMatchObject({ id: req.id, state: 'approved' })
      expect(res.request.respondedAt).toBeTypeOf('number')
      expect(host.permissionModeSets).toEqual([{ memberId: WORKER, mode: 'auto' }])
      expect(host.sessions.get(WORKER)!.permissionMode).toBe('auto')

      const snap = await service.snapshotForSession(LEAD)
      expect(snap.permissionRequests?.[0]).toMatchObject({ id: req.id, state: 'approved' })
      const text = formatTeamPermissionDecisionText('worker', res.request, 'approved')
      expect(host.deliveries.at(-1)).toMatchObject({
        sessionId: ROOT, origin: { kind: 'team-notice', from: 'worker' }, text,
      })
      expect(snap.messages.at(-1)).toMatchObject({
        kind: 'notice', from: 'worker', to: TEAM_LEAD_NAME, text, delivered: true,
      })

      // A second decision on the same request is refused with no extra apply.
      await expectCode(service.approvePermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_NOT_FOUND', 409)
      expect(host.permissionModeSets).toHaveLength(1)
      expect(host.deliveries).toHaveLength(1)
    })

    it('validates approval preconditions and leaves the request pending on apply failure', async () => {
      await expectCode(service.approvePermissionRequest(ROOT, ''), 'TEAM_PERMISSION_INVALID', 400)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.approvePermissionRequest(ROOT, 'perm-whatever'), 'TEAM_DISABLED', 409)
      host.sessions.get(LEAD)!.teamMode = true
      await expectCode(service.approvePermissionRequest(ROOT, 'perm-unknown'), 'TEAM_PERMISSION_NOT_FOUND', 409)

      host.sessions.get(LEAD)!.permissionMode = 'auto'
      const modeReq = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })

      host.setPermissionModeError = new Error('mid-turn')
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.[0]).toMatchObject({
        id: modeReq.id, state: 'pending',
      })
      expect(host.deliveries).toEqual([])
      host.setPermissionModeError = undefined

      // A TeamError from the host propagates unchanged.
      host.setPermissionModeError = new TeamError('TEAM_PERMISSION_PINNED', 'pinned', 409)
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_PERMISSION_PINNED', 409)
      host.setPermissionModeError = undefined

      // Pin at approval time.
      host.sessions.get(WORKER)!.agentPermissionPin = 'default'
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_PERMISSION_PINNED', 409)
      host.sessions.get(WORKER)!.agentPermissionPin = undefined

      // The lead cap is re-checked at approval time.
      host.sessions.get(LEAD)!.permissionMode = 'default'
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_PERMISSION_INVALID', 400)
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.[0]).toMatchObject({ state: 'pending' })
      host.sessions.get(LEAD)!.permissionMode = 'auto'

      // Terminated / hosted elsewhere.
      host.sessions.get(WORKER)!.terminated = true
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.terminated = false
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.hostedElsewhere = false

      // Member gone → NOT_FOUND; re-adding the session lets the approval land.
      host.sessions.delete(WORKER)
      await expectCode(service.approvePermissionRequest(ROOT, modeReq.id), 'TEAM_PERMISSION_NOT_FOUND', 409)
      host.sessions.set(WORKER, {
        id: WORKER, teamRootId: ROOT, teamName: 'worker', teamParentId: ROOT,
        running: true, terminated: false, phase: 'idle', permissionMode: 'default', baseCwd: workDir,
      })
      const approved = await service.approvePermissionRequest(ROOT, modeReq.id)
      expect(approved.request.state).toBe('approved')
      expect(host.permissionModeSets).toEqual([{ memberId: WORKER, mode: 'auto' }])
      expect(host.deliveries).toHaveLength(1)
    })

    it('approves an allowed-path request, re-checking the directory at decision time', async () => {
      const req = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      await fs.rm(extraDir, { recursive: true })
      await expectCode(service.approvePermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)
      expect(host.allowedPathsAdded).toEqual([])
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.[0]).toMatchObject({ state: 'pending' })

      // Replaced by a regular file → APPLY_FAILED.
      await fs.writeFile(extraDir, 'not a dir', 'utf8')
      await expectCode(service.approvePermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)

      // A host failure is wrapped as APPLY_FAILED and leaves the request pending.
      await fs.rm(extraDir)
      await fs.mkdir(extraDir, { recursive: true })
      host.addAllowedPathError = new Error('busy')
      await expectCode(service.approvePermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)
      host.addAllowedPathError = undefined

      const res = await service.approvePermissionRequest(ROOT, req.id)
      expect(res.request).toMatchObject({ state: 'approved', allowedPath: extraDir })
      expect(host.allowedPathsAdded).toEqual([{ memberId: WORKER, path: extraDir }])
      expect(host.sessions.get(WORKER)!.additionalDirectories).toContain(extraDir)
      expect(host.deliveries.at(-1)?.text).toBe(formatTeamPermissionDecisionText('worker', res.request, 'approved'))
    })

    it('refuses an allowed-path approval when the path became allowed out-of-band', async () => {
      const req = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      // Added out-of-band between proposal and approval (e.g. from the member session settings).
      host.sessions.get(WORKER)!.additionalDirectories = [extraDir]
      await expectCode(service.approvePermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_APPLY_FAILED', 409)
      expect(host.allowedPathsAdded).toEqual([])
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.[0]).toMatchObject({ state: 'pending' })
    })

    it('requires a lead actor for approve/reject', async () => {
      const req = await service.requestPermission(LEAD, { member: 'worker', allowedPath: extraDir })
      await expectCode(service.approvePermissionRequest(WORKER, req.id), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.rejectPermissionRequest(WORKER, req.id), 'TEAM_LEAD_REQUIRED', 403)
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.[0]).toMatchObject({ state: 'pending' })
    })

    it('refuses approval when a request was superseded mid-apply; notice failure never fails approval', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'bypassPermissions'
      const req = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      const originalSet = host.setMemberPermissionMode.bind(host)
      const spy = vi.spyOn(host, 'setMemberPermissionMode').mockImplementation(async (memberId, mode) => {
        await originalSet(memberId, mode)
        // A concurrent direct mode change / replacement supersedes the request.
        await store.mutate(ROOT, (draft) => {
          const target = draft.permissionRequests?.find((r) => r.id === req.id)
          if (target) {
            target.state = 'rejected'
            target.respondedAt = Date.now()
          }
        })
      })
      try {
        await expectCode(service.approvePermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_NOT_FOUND', 409)
      } finally {
        spy.mockRestore()
      }
      expect(host.deliveries).toEqual([])

      const req2 = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })
      host.deliveryResult = { ok: false, error: 'lead offline' }
      try {
        const res = await service.approvePermissionRequest(ROOT, req2.id)
        expect(res.request.state).toBe('approved')
      } finally {
        host.deliveryResult = { ok: true }
      }
      const snap = await service.snapshotForSession(LEAD)
      expect(snap.messages.at(-1)).toMatchObject({
        from: 'worker2', kind: 'notice', delivered: false, error: 'lead offline',
      })
    })

    it('rejects pending requests with an optional bounded reason and notifies the lead', async () => {
      host.sessions.get(LEAD)!.permissionMode = 'auto'
      await expectCode(service.rejectPermissionRequest(ROOT, ''), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.rejectPermissionRequest(ROOT, 'perm-unknown'), 'TEAM_PERMISSION_NOT_FOUND', 409)
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.rejectPermissionRequest(ROOT, 'perm-unknown'), 'TEAM_DISABLED', 409)
      host.sessions.get(LEAD)!.teamMode = true

      const req = await service.requestPermission(LEAD, { member: 'worker', permissionMode: 'auto' })
      await expectCode(service.rejectPermissionRequest(ROOT, req.id, { reason: 'x'.repeat(501) }), 'TEAM_PERMISSION_INVALID', 400)
      await expectCode(service.rejectPermissionRequest(ROOT, req.id, { reason: 5 as never }), 'TEAM_PERMISSION_INVALID', 400)
      expect((await service.snapshotForSession(LEAD)).permissionRequests?.[0]?.state).toBe('pending')

      const rejected = await service.rejectPermissionRequest(ROOT, req.id, { reason: ' not needed ' })
      expect(rejected.request).toMatchObject({ id: req.id, state: 'rejected', responseReason: 'not needed' })
      expect(rejected.request.respondedAt).toBeTypeOf('number')
      expect(host.permissionModeSets).toEqual([])
      expect(host.deliveries.at(-1)).toMatchObject({
        sessionId: ROOT,
        origin: { kind: 'team-notice', from: 'worker' },
        text: formatTeamPermissionDecisionText('worker', rejected.request, 'rejected', 'not needed'),
      })
      await expectCode(service.rejectPermissionRequest(ROOT, req.id), 'TEAM_PERMISSION_NOT_FOUND', 409)

      // No reason supplied: no responseReason, notice without a note.
      const req2 = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })
      const rejected2 = await service.rejectPermissionRequest(ROOT, req2.id)
      expect(rejected2.request.state).toBe('rejected')
      expect(rejected2.request.responseReason).toBeUndefined()
      expect(host.deliveries.at(-1)?.text).toBe(
        formatTeamPermissionDecisionText('worker2', rejected2.request, 'rejected'),
      )

      // Delivery failure is recorded without failing the rejection.
      const req3 = await service.requestPermission(LEAD, { member: 'worker2', permissionMode: 'auto' })
      host.deliveryResult = { ok: false, error: 'offline' }
      try {
        const rejected3 = await service.rejectPermissionRequest(ROOT, req3.id, { reason: 'later' })
        expect(rejected3.request.state).toBe('rejected')
      } finally {
        host.deliveryResult = { ok: true }
      }
      expect((await service.snapshotForSession(LEAD)).messages.at(-1)).toMatchObject({
        delivered: false, error: 'offline',
      })
    })
  })

  describe('member configuration edit (C-4)', () => {
    it('validates lead-only access, member existence and target state', async () => {
      await expectCode(service.setMemberConfig(WORKER, WORKER, { model: 'm-strong' }), 'TEAM_LEAD_REQUIRED', 403)
      await expectCode(service.setMemberConfig(LEAD, 'missing-member', { model: 'm-strong' }), 'TEAM_MEMBER_NOT_FOUND', 404)
      host.sessions.get(WORKER)!.terminated = true
      await expectCode(service.setMemberConfig(LEAD, WORKER, { model: 'm-strong' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.terminated = false
      host.sessions.get(WORKER)!.hostedElsewhere = true
      await expectCode(service.setMemberConfig(LEAD, WORKER, { model: 'm-strong' }), 'TEAM_TARGET_UNAVAILABLE', 409)
      host.sessions.get(WORKER)!.hostedElsewhere = false
      host.sessions.get(LEAD)!.teamMode = false
      await expectCode(service.setMemberConfig(LEAD, WORKER, { model: 'm-strong' }), 'TEAM_DISABLED', 409)
      host.sessions.get(LEAD)!.teamMode = true
      expect(host.memberConfigCalls).toEqual([])
      expect(host.deliveries).toEqual([])
    })

    it('forwards the patch, sends one lead notice outside the lock, and never touches team records', async () => {
      const change: TeamMemberConfigChange = { model: 'm-strong', effort: null, agent: 'reviewer' }
      host.memberConfigResult = change
      const before = (await store.read(ROOT))!
      const originalRunExclusive = service.runExclusive.bind(service)
      let depth = 0
      let applyDepth: number | undefined
      let deliveryDepth: number | undefined
      const runSpy = vi.spyOn(service, 'runExclusive').mockImplementation((rootId, fn) =>
        originalRunExclusive(rootId, async () => {
          depth += 1
          try {
            return await fn()
          } finally {
            depth -= 1
          }
        }),
      )
      const originalUpdate = host.updateMemberConfig.bind(host)
      const hostSpy = vi.spyOn(host, 'updateMemberConfig').mockImplementation(async (memberId, patch) => {
        applyDepth = depth
        return originalUpdate(memberId, patch)
      })
      host.deliverHook = async (input) => {
        if (input.sessionId === ROOT && input.origin.kind === 'team-notice' && input.origin.from === 'worker') {
          deliveryDepth = depth
        }
      }
      try {
        await service.setMemberConfig(LEAD, WORKER, { model: 'm-strong', effort: null, agent: 'reviewer' })
      } finally {
        runSpy.mockRestore()
        hostSpy.mockRestore()
        host.deliverHook = undefined
      }

      expect(applyDepth).toBe(1)
      expect(deliveryDepth).toBe(0)
      expect(host.memberConfigCalls).toEqual([{
        memberId: WORKER,
        patch: { model: 'm-strong', effort: null, agent: 'reviewer' },
      }])
      const text = formatTeamMemberConfigChangeText('worker', change)
      expect(host.deliveries).toEqual([expect.objectContaining({
        sessionId: LEAD, text, origin: { kind: 'team-notice', from: 'worker' },
      })])
      const after = (await store.read(ROOT))!
      expect(after.tasks).toEqual(before.tasks)
      expect(after.permissionRequests).toBeUndefined()
      expect(after.shutdownRequests).toBeUndefined()
      expect(after.messages).toHaveLength(before.messages.length + 1)
      expect(after.messages.at(-1)).toMatchObject({
        kind: 'notice', from: 'worker', to: TEAM_LEAD_NAME, text, delivered: true,
      })
    })

    it('sends no notice and writes nothing when the host reports no change', async () => {
      host.memberConfigResult = {}
      const before = (await store.read(ROOT))!.rev
      await service.setMemberConfig(LEAD, WORKER, { model: 'm-strong' })
      expect(host.memberConfigCalls).toEqual([{ memberId: WORKER, patch: { model: 'm-strong' } }])
      expect(host.deliveries).toEqual([])
      expect((await store.read(ROOT))!.rev).toBe(before)
      expect((await service.snapshotForSession(LEAD)).messages).toEqual([])
    })

    it('propagates host validation and apply errors without notifying', async () => {
      host.memberConfigError = new TeamError('TEAM_MEMBER_CONFIG_INVALID', 'model override bad', 400)
      await expectCode(service.setMemberConfig(LEAD, WORKER, { model: 'bad' }), 'TEAM_MEMBER_CONFIG_INVALID', 400)
      host.memberConfigError = new TeamError('TEAM_MEMBER_CONFIG_APPLY_FAILED', 'failed to update', 409)
      await expectCode(service.setMemberConfig(LEAD, WORKER, { model: 'm-strong' }), 'TEAM_MEMBER_CONFIG_APPLY_FAILED', 409)
      expect(host.deliveries).toEqual([])
      expect((await service.snapshotForSession(LEAD)).messages).toEqual([])
    })

    it('does not fail the edit when the lead notice cannot be delivered', async () => {
      host.memberConfigResult = { model: 'm-strong' }
      host.deliveryResult = { ok: false, error: 'lead offline' }
      try {
        await expect(service.setMemberConfig(LEAD, WORKER, { model: 'm-strong' })).resolves.toBeUndefined()
      } finally {
        host.deliveryResult = { ok: true }
      }
      const after = await service.snapshotForSession(LEAD)
      expect(after.messages.at(-1)).toMatchObject({ delivered: false, error: 'lead offline' })
    })
  })

})