import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { rmRf } from './__test-utils__/index.js'
import { TeamStore, TeamStoreCorruptError, TeamStoreLockedError } from './team-store.js'

function tmpDir(): string {
  return join(process.env.TEMP ?? process.env.TMP ?? '/tmp', `crw-team-store-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}

describe('TeamStore', () => {
  let dir: string
  let store: TeamStore

  beforeEach(async () => {
    dir = tmpDir()
    await fs.mkdir(dir, { recursive: true })
    store = new TeamStore({ stateDir: dir })
  })

  afterEach(() => {
    rmRf(dir)
  })

  it('ensure creates an empty record on disk and read returns a copy', async () => {
    const rootId = 'root-1'
    const created = await store.ensure(rootId)
    expect(created).toMatchObject({
      schema: 1,
      rootId,
      rev: 0,
      nextTaskNumber: 1,
      nextMessageSeq: 1,
      tasks: [],
      messages: [],
    })
    const raw = JSON.parse(await fs.readFile(join(dir, 'teams', `${rootId}.json`), 'utf8'))
    expect(raw.rootId).toBe(rootId)

    const copy = await store.read(rootId)
    expect(copy).not.toBeNull()
    copy!.tasks.push({
      id: 'task-99', subject: 'tamper', description: '', status: 'pending', createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    })
    const reread = await store.read(rootId)
    expect(reread!.tasks).toHaveLength(0)
  })

  it('serializes concurrent mutations and persists the final state', async () => {
    const rootId = 'root-serial'
    await store.ensure(rootId)
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        store.mutate(rootId, (draft) => {
          draft.messages.push({
            seq: draft.nextMessageSeq++,
            kind: 'message',
            from: 'lead',
            to: 'worker',
            text: `m${i}`,
            createdAt: Date.now(),
            delivered: true,
          })
          return i
        }),
      ),
    )
    const record = await store.read(rootId)
    expect(record!.rev).toBe(12)
    expect(record!.messages).toHaveLength(12)
    expect(record!.messages.map((m) => m.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))

    const disk = JSON.parse(await fs.readFile(join(dir, 'teams', `${rootId}.json`), 'utf8'))
    expect(disk.rev).toBe(12)
    expect(disk.messages).toHaveLength(12)
  })

  it('leaves the cached record intact when a mutation throws', async () => {
    const rootId = 'root-throw'
    await store.ensure(rootId)
    await expect(store.mutate(rootId, (draft) => {
      draft.nextTaskNumber = 5
      throw new Error('boom')
    })).rejects.toThrow('boom')
    const record = await store.read(rootId)
    expect(record!.nextTaskNumber).toBe(1)
    expect(record!.rev).toBe(0)
    const disk = JSON.parse(await fs.readFile(join(dir, 'teams', `${rootId}.json`), 'utf8'))
    expect(disk.nextTaskNumber).toBe(1)
  })

  it('fails visible on a corrupt team file and refuses overwriting it', async () => {
    const rootId = 'root-corrupt'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    await fs.writeFile(file, '{not json', 'utf8')

    await expect(store.read(rootId)).rejects.toBeInstanceOf(TeamStoreCorruptError)
    await expect(store.mutate(rootId, (d) => { d.nextTaskNumber = 9 })).rejects.toBeInstanceOf(TeamStoreCorruptError)
    expect(await fs.readFile(file, 'utf8')).toBe('{not json')
  })

  it('rejects an invalid schema or mismatched root id', async () => {
    const rootId = 'root-bad-schema'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    await fs.writeFile(file, JSON.stringify({ schema: 2, rootId }), 'utf8')
    await expect(store.read(rootId)).rejects.toBeInstanceOf(TeamStoreCorruptError)

    await fs.writeFile(file, JSON.stringify({
      schema: 1, rootId: 'someone-else', createdAt: 1, updatedAt: 1, rev: 0,
      nextTaskNumber: 1, nextMessageSeq: 1, tasks: [], messages: [],
    }), 'utf8')
    await expect(store.read(rootId)).rejects.toBeInstanceOf(TeamStoreCorruptError)
  })

  it('loads old schema-1 task records without the additive verification fields', async () => {
    const rootId = 'root-old-file'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    await fs.writeFile(file, JSON.stringify({
      schema: 1, rootId, createdAt: 1, updatedAt: 2, rev: 3, nextTaskNumber: 2, nextMessageSeq: 1,
      tasks: [{
        id: 'task-1', subject: 'legacy', description: '', status: 'in_progress', owner: 'worker', createdBy: 'lead',
        blockedBy: [], writeScopes: ['src/a.ts'], createdAt: 1, updatedAt: 1, revision: 1,
      }],
      messages: [],
    }), 'utf8')
    const record = await store.read(rootId)
    expect(record!.tasks[0]).toEqual({
      id: 'task-1', subject: 'legacy', description: '', status: 'in_progress', owner: 'worker', createdBy: 'lead',
      blockedBy: [], writeScopes: ['src/a.ts'], createdAt: 1, updatedAt: 1, revision: 1,
    })
    expect(record!.tasks[0]!.acceptanceCriteria).toBeUndefined()
    expect(record!.tasks[0]!.report).toBeUndefined()
    expect(record!.tasks[0]!.verification).toBeUndefined()
  })

  it('round-trips pending_review tasks with acceptanceCriteria, report and verification', async () => {
    const rootId = 'root-report'
    await store.ensure(rootId)
    const report = {
      outcome: 'done' as const,
      summary: 'Implemented parser',
      evidence: {
        files: ['src/a.ts'],
        tests: [{ command: 'npm test', ok: true }],
        commit: 'abc123',
        branch: 'main',
      },
      by: 'worker',
      at: 10,
    }
    const verification = { decision: 'changes_requested' as const, feedback: 'add tests', by: 'lead', at: 11 }
    await store.mutate(rootId, (draft) => {
      draft.tasks.push({
        id: 'task-1', subject: 'parser', description: '', status: 'pending_review', owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [],
        acceptanceCriteria: ['tests pass', 'no regressions'],
        report, verification, createdAt: 1, updatedAt: 11, revision: 3,
      })
    })
    const record = await store.read(rootId)
    expect(record!.tasks[0]).toMatchObject({
      status: 'pending_review',
      acceptanceCriteria: ['tests pass', 'no regressions'],
      report,
      verification,
    })
  })

  it('treats malformed report, verification or acceptanceCriteria fields as corrupt', async () => {
    const rootId = 'root-bad-fields'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    const baseTask = {
      id: 'task-1', subject: 's', description: '', status: 'in_progress', owner: 'worker', createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const write = async (patch: Record<string, unknown>) => {
      await fs.writeFile(file, JSON.stringify({
        schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 2, nextMessageSeq: 1,
        tasks: [{ ...baseTask, ...patch }], messages: [],
      }), 'utf8')
      // Fresh instance: bypass the mtime+size read fast path on same-tick rewrites.
      return new TeamStore({ stateDir: dir }).read(rootId)
    }
    const bad: Array<Record<string, unknown>> = [
      { acceptanceCriteria: 'tests pass' },
      { acceptanceCriteria: ['ok', 2] },
      { report: { outcome: 'maybe', summary: 'x', by: 'worker', at: 1 } },
      { report: { outcome: 'done', summary: 'x', by: 'worker' } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, extra: true } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, evidence: 'nope' } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, evidence: { files: 'src/a.ts' } } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, evidence: { tests: [{ command: 'npm test' }] } } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, evidence: { tests: [{ command: 'npm test', ok: 'yes' }] } } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, evidence: { other: [] } } },
      { report: { outcome: 'done', summary: 'x', by: 'worker', at: 1, evidence: { tests: [{ command: 'x', ok: true, extra: 1 }] } } },
      { verification: { decision: 'approved', by: 'lead', at: 1 } },
      { verification: { decision: 'accepted', by: 'lead' } },
      { verification: { decision: 'accepted', by: 'lead', at: 1, feedback: 5 } },
      { verification: { decision: 'accepted', by: 'lead', at: 1, extra: true } },
    ]
    for (const patch of bad) {
      await expect(write(patch)).rejects.toBeInstanceOf(TeamStoreCorruptError)
    }
    // A valid additive shape still loads after the malformed ones.
    await expect(write({
      acceptanceCriteria: ['ok'],
      report: { outcome: 'blocked', summary: 'x', blocker: 'waiting', by: 'worker', at: 1 },
    })).resolves.toMatchObject({ tasks: [{ report: { outcome: 'blocked', blocker: 'waiting' } }] })
  })

  it('delete removes the file and clears cached state', async () => {
    const rootId = 'root-delete'
    await store.ensure(rootId)
    await store.delete(rootId)
    expect(await store.read(rootId)).toBeNull()
    await store.delete(rootId)
  })

  it('rejects unsafe root ids', async () => {
    await expect(store.read('../escape')).rejects.toThrow('Invalid team root id')
  })

  it('returns null for a missing team', async () => {
    expect(await store.read('missing-root')).toBeNull()
  })

  it('re-reads under the lock so a stale cache in another instance never overwrites newer writes', async () => {
    const rootId = 'root-two-hosts'
    const other = new TeamStore({ stateDir: dir })
    await store.ensure(rootId)
    await store.mutate(rootId, (draft) => { draft.nextTaskNumber = 2 })
    // `other` caches rev 1; `store` then advances the file to rev 2.
    expect((await other.read(rootId))!.rev).toBe(1)
    await store.mutate(rootId, (draft) => { draft.nextTaskNumber = 5 })
    // A stale-cache write must merge onto the on-disk rev 2, not clobber it.
    await other.mutate(rootId, (draft) => { draft.nextMessageSeq = 4 })
    const record = await store.read(rootId)
    expect(record!.rev).toBe(3)
    expect(record!.nextTaskNumber).toBe(5)
    expect(record!.nextMessageSeq).toBe(4)

    // ensure on the second instance must return the existing record untouched.
    const ensured = await other.ensure(rootId)
    expect(ensured.rev).toBe(3)
    expect(ensured.tasks).toEqual(record!.tasks)
  })

  it('does not trust the mtime+size cache on writes (same-size change)', async () => {
    const rootId = 'root-same-size'
    await store.ensure(rootId)
    const file = join(dir, 'teams', `${rootId}.json`)
    const info = await fs.stat(file)
    const raw = await fs.readFile(file, 'utf8')
    const changed = raw.replace('"nextTaskNumber": 1', '"nextTaskNumber": 7')
    expect(changed).not.toBe(raw)
    expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(raw))
    await store.read(rootId) // cache the pre-change copy
    await fs.writeFile(file, changed, 'utf8')
    await fs.utimes(file, info.atime, info.mtime)
    await store.mutate(rootId, (draft) => { draft.nextMessageSeq = 2 })
    const record = await store.read(rootId)
    expect(record!.nextTaskNumber).toBe(7)
    expect(record!.nextMessageSeq).toBe(2)
  })

  it('invalidates the cache when refreshIfStale observes a foreign write or deletion', async () => {
    const rootId = 'root-poll'
    await store.ensure(rootId)
    await store.read(rootId)
    expect(await store.refreshIfStale(rootId)).toEqual({ changed: false, exists: true })

    const other = new TeamStore({ stateDir: dir })
    await other.mutate(rootId, (draft) => { draft.nextTaskNumber = 3 })
    expect(await store.refreshIfStale(rootId)).toEqual({ changed: true, exists: true })
    expect((await store.read(rootId))!.nextTaskNumber).toBe(3)
    expect(await store.refreshIfStale(rootId)).toEqual({ changed: false, exists: true })

    await other.delete(rootId)
    expect(await store.refreshIfStale(rootId)).toEqual({ changed: true, exists: false })
    expect(await store.refreshIfStale(rootId)).toEqual({ changed: false, exists: false })
    expect(await store.read(rootId)).toBeNull()
  })

  it('throws TeamStoreLockedError when another process holds the team file lock', async () => {
    const rootId = 'root-locked'
    const teamsDir = join(dir, 'teams')
    await fs.mkdir(teamsDir, { recursive: true })
    // A valid gate owned by a different hostname classifies as held.
    await fs.writeFile(join(teamsDir, `${rootId}.json.lock`), JSON.stringify({
      v: 1, pid: process.pid, hostname: 'other-host', token: 't', mechanism: 'pidfile', createdAt: Date.now(),
    }), 'utf8')
    const locked = new TeamStore({ stateDir: dir, lockWaitMs: 40 })
    await expect(locked.mutate(rootId, (draft) => { draft.nextTaskNumber = 2 }))
      .rejects.toBeInstanceOf(TeamStoreLockedError)
    await expect(locked.ensure(rootId)).rejects.toBeInstanceOf(TeamStoreLockedError)
    await expect(locked.delete(rootId)).rejects.toBeInstanceOf(TeamStoreLockedError)
  })

  it('round-trips optional autoClaim/staleReminders booleans and defaults old files to absent', async () => {
    const rootId = 'root-settings-fields'
    await store.ensure(rootId)
    expect((await store.read(rootId))!.autoClaim).toBeUndefined()
    expect((await store.read(rootId))!.staleReminders).toBeUndefined()

    await store.mutate(rootId, (draft) => {
      draft.autoClaim = true
      draft.staleReminders = true
    })
    const enabled = await store.read(rootId)
    expect(enabled!.autoClaim).toBe(true)
    expect(enabled!.staleReminders).toBe(true)

    await store.mutate(rootId, (draft) => {
      draft.autoClaim = false
      draft.staleReminders = false
    })
    const disabled = await new TeamStore({ stateDir: dir }).read(rootId)
    expect(disabled!.autoClaim).toBe(false)
    expect(disabled!.staleReminders).toBe(false)

    // Old files without the fields, and explicit undefined, load fine.
    await fs.writeFile(join(dir, 'teams', `${rootId}.json`), JSON.stringify({
      schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
      tasks: [], messages: [],
    }), 'utf8')
    const legacy = await new TeamStore({ stateDir: dir }).read(rootId)
    expect(legacy!.autoClaim).toBeUndefined()
    expect(legacy!.staleReminders).toBeUndefined()
  })

  it('treats non-boolean autoClaim/staleReminders as corrupt', async () => {
    const rootId = 'root-bad-settings-fields'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    for (const extra of [
      { autoClaim: 'yes' },
      { autoClaim: 1 },
      { autoClaim: null },
      { staleReminders: 'yes' },
      { staleReminders: 0 },
      { staleReminders: null },
    ]) {
      await fs.writeFile(file, JSON.stringify({
        schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
        tasks: [], messages: [], ...extra,
      }), 'utf8')
      await expect(new TeamStore({ stateDir: dir }).read(rootId)).rejects.toBeInstanceOf(TeamStoreCorruptError)
    }
  })

  it('round-trips optional shutdownRequests and treats an empty array as absent', async () => {
    const rootId = 'root-shutdown'
    await store.ensure(rootId)
    const requests = [
      { id: 'shutdown-aa11bb22', memberId: 'm-1', memberName: 'worker', state: 'pending' as const, reason: 'wrap up', requestedAt: 10 },
      { id: 'shutdown-cc33dd44', memberId: 'm-2', memberName: 'worker2', state: 'approved' as const, responseReason: 'done', requestedAt: 11, respondedAt: 12 },
      { id: 'shutdown-ee55ff66', memberId: 'm-3', memberName: 'worker3', state: 'rejected' as const, responseReason: 'busy', requestedAt: 13, respondedAt: 14 },
    ]
    await store.mutate(rootId, (draft) => { draft.shutdownRequests = requests })
    const record = await store.read(rootId)
    expect(record!.shutdownRequests).toEqual(requests)

    // An explicit empty array loads as absent (and old files without the field
    // keep loading normally).
    await fs.writeFile(join(dir, 'teams', `${rootId}.json`), JSON.stringify({
      schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
      tasks: [], messages: [], shutdownRequests: [],
    }), 'utf8')
    const fresh = new TeamStore({ stateDir: dir })
    expect((await fresh.read(rootId))!.shutdownRequests).toBeUndefined()
  })

  it('treats malformed shutdownRequests as corrupt', async () => {
    const rootId = 'root-bad-shutdown'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    const good = { id: 'shutdown-aa11bb22', memberId: 'm-1', memberName: 'worker', state: 'pending', requestedAt: 1 }
    const write = async (shutdownRequests: unknown) => {
      await fs.writeFile(file, JSON.stringify({
        schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
        tasks: [], messages: [], shutdownRequests,
      }), 'utf8')
      return new TeamStore({ stateDir: dir }).read(rootId)
    }
    const bad: unknown[] = [
      'nope',
      {},
      [null],
      [{ ...good, extra: true }],
      [{ ...good, id: '' }],
      [{ ...good, memberId: '' }],
      [{ ...good, memberName: '' }],
      [{ ...good, state: 'halting' }],
      [{ ...good, reason: 5 }],
      [{ ...good, reason: 'x'.repeat(501) }],
      [{ ...good, responseReason: 'x'.repeat(501) }],
      [{ ...good, requestedAt: '1' }],
      [{ ...good, respondedAt: '1' }],
      Array.from({ length: 17 }, (_, i) => ({ ...good, id: `shutdown-${String(i).padStart(8, '0')}` })),
    ]
    for (const value of bad) await expect(write(value)).rejects.toBeInstanceOf(TeamStoreCorruptError)
    await expect(write([good])).resolves.toMatchObject({ shutdownRequests: [good] })
  })

  it('round-trips optional permissionRequests, drops an empty array and defaults old files to absent', async () => {
    const rootId = 'root-permission'
    await store.ensure(rootId)
    expect((await store.read(rootId))!.permissionRequests).toBeUndefined()

    const requests = [
      {
        id: 'perm-aa11bb22', kind: 'permission_mode' as const, memberId: 'm-1', memberName: 'worker',
        permissionMode: 'auto' as const, reason: 'needs auto', state: 'pending' as const, requestedAt: 10,
      },
      {
        id: 'perm-cc33dd44', kind: 'allowed_path' as const, memberId: 'm-2', memberName: 'worker2',
        allowedPath: '/tmp/extra', state: 'approved' as const, responseReason: 'ok', requestedAt: 11, respondedAt: 12,
      },
      {
        id: 'perm-ee55ff66', kind: 'permission_mode' as const, memberId: 'm-1', memberName: 'worker',
        permissionMode: 'bypassPermissions' as const, state: 'rejected' as const, responseReason: 'too broad',
        requestedAt: 13, respondedAt: 14,
      },
    ]
    await store.mutate(rootId, (draft) => { draft.permissionRequests = requests })
    expect((await store.read(rootId))!.permissionRequests).toEqual(requests)

    // An explicit empty array loads as absent (old files without the field
    // keep loading normally too).
    await fs.writeFile(join(dir, 'teams', `${rootId}.json`), JSON.stringify({
      schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
      tasks: [], messages: [], permissionRequests: [],
    }), 'utf8')
    const fresh = new TeamStore({ stateDir: dir })
    expect((await fresh.read(rootId))!.permissionRequests).toBeUndefined()

    await fs.writeFile(join(dir, 'teams', `${rootId}.json`), JSON.stringify({
      schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
      tasks: [], messages: [],
    }), 'utf8')
    expect((await new TeamStore({ stateDir: dir }).read(rootId))!.permissionRequests).toBeUndefined()
  })

  it('treats malformed permissionRequests as corrupt', async () => {
    const rootId = 'root-bad-permission'
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    const file = join(dir, 'teams', `${rootId}.json`)
    const modeReq = {
      id: 'perm-aa11bb22', kind: 'permission_mode', memberId: 'm-1', memberName: 'worker',
      permissionMode: 'auto', state: 'pending', requestedAt: 1,
    }
    const pathReq = {
      id: 'perm-cc33dd44', kind: 'allowed_path', memberId: 'm-1', memberName: 'worker',
      allowedPath: '/tmp/extra', state: 'pending', requestedAt: 1,
    }
    const write = async (permissionRequests: unknown) => {
      await fs.writeFile(file, JSON.stringify({
        schema: 1, rootId, createdAt: 1, updatedAt: 1, rev: 0, nextTaskNumber: 1, nextMessageSeq: 1,
        tasks: [], messages: [], permissionRequests,
      }), 'utf8')
      return new TeamStore({ stateDir: dir }).read(rootId)
    }
    const bad: unknown[] = [
      'nope',
      {},
      [null],
      [{ ...modeReq, extra: true }],
      [{ ...modeReq, id: '' }],
      [{ ...modeReq, memberId: '' }],
      [{ ...modeReq, memberName: '' }],
      [{ ...modeReq, kind: 'other' }],
      [{ ...modeReq, state: 'done' }],
      [{ ...modeReq, permissionMode: 'acceptEdits' }],
      [{ ...modeReq, permissionMode: undefined }],
      [{ ...modeReq, allowedPath: '/tmp/extra' }],
      [{ ...pathReq, allowedPath: '' }],
      [{ ...pathReq, allowedPath: 'x'.repeat(1025) }],
      [{ ...pathReq, allowedPath: undefined }],
      [{ ...pathReq, permissionMode: 'auto' }],
      [{ ...modeReq, reason: 5 }],
      [{ ...modeReq, reason: 'x'.repeat(501) }],
      [{ ...modeReq, responseReason: 'x'.repeat(501) }],
      [{ ...modeReq, requestedAt: '1' }],
      [{ ...modeReq, respondedAt: '1' }],
      Array.from({ length: 17 }, (_, i) => ({ ...modeReq, id: `perm-${String(i).padStart(8, '0')}` })),
    ]
    for (const value of bad) await expect(write(value)).rejects.toBeInstanceOf(TeamStoreCorruptError)
    await expect(write([modeReq, pathReq])).resolves.toMatchObject({ permissionRequests: [modeReq, pathReq] })
  })

  it('transferRoot moves the file, preserves rev, and moves both caches to the new root id', async () => {
    const oldId = 'root-old'
    const newId = 'root-new'
    await store.ensure(oldId)
    await store.mutate(oldId, (draft) => {
      draft.writeScopesMode = 'enforced'
      draft.tasks.push({
        id: 'task-1', subject: 's', description: '', status: 'pending', createdBy: 'lead',
        blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      })
      draft.messages.push({ seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'hi', createdAt: 1, delivered: true })
      draft.shutdownRequests = [{ id: 'shutdown-aa11bb22', memberId: 'm-1', memberName: 'worker', state: 'pending', requestedAt: 2 }]
      draft.permissionRequests = [{
        id: 'perm-aa11bb22', kind: 'permission_mode', memberId: 'm-1', memberName: 'worker',
        permissionMode: 'auto', state: 'pending', requestedAt: 2,
      }]
    })
    const before = (await store.read(oldId))!
    // Prime both cache slots before the transfer.
    expect(await store.read(newId)).toBeNull()
    await store.transferRoot(oldId, newId)

    expect(await store.read(oldId)).toBeNull()
    expect(existsSync(join(dir, 'teams', `${oldId}.json`))).toBe(false)
    expect(existsSync(join(dir, 'teams', `${newId}.json`))).toBe(true)
    const moved = (await store.read(newId))!
    expect(moved.rootId).toBe(newId)
    expect(moved.rev).toBe(before.rev)
    expect(moved.updatedAt).toBeGreaterThanOrEqual(before.updatedAt)
    expect(moved.tasks).toEqual(before.tasks)
    expect(moved.messages).toEqual(before.messages)
    expect(moved.writeScopesMode).toBe('enforced')
    expect(moved.shutdownRequests).toEqual(before.shutdownRequests)
    expect(moved.permissionRequests).toEqual(before.permissionRequests)

    // The moved file stays the live file for the new root, readable elsewhere.
    await store.mutate(newId, (draft) => { draft.nextTaskNumber = 9 })
    expect((await new TeamStore({ stateDir: dir }).read(newId))!.nextTaskNumber).toBe(9)
    await expect(store.mutate(oldId, () => {})).resolves.toBeDefined()
    // Mutating the old root afterwards starts a fresh record, never the moved one.
    const oldAfter = (await new TeamStore({ stateDir: dir }).read(oldId))!
    expect(oldAfter.tasks).toHaveLength(0)
  })

  it('transferRoot is a no-op for a missing source and refuses an existing target', async () => {
    await store.transferRoot('missing-old', 'fresh-new')
    expect(existsSync(join(dir, 'teams', 'fresh-new.json'))).toBe(false)

    await store.ensure('src-a')
    await store.ensure('dst-b')
    await expect(store.transferRoot('src-a', 'dst-b')).rejects.toBeInstanceOf(TeamStoreCorruptError)
    expect((await store.read('src-a'))!.rootId).toBe('src-a')
    expect((await store.read('dst-b'))!.rootId).toBe('dst-b')
  })

  it('transferRoot rejects a corrupt source without writing a target', async () => {
    await fs.mkdir(join(dir, 'teams'), { recursive: true })
    await fs.writeFile(
      join(dir, 'teams', 'bad-src.json'),
      JSON.stringify({ schema: 1, rootId: 'someone-else' }),
      'utf8',
    )
    await expect(store.transferRoot('bad-src', 'bad-dst')).rejects.toBeInstanceOf(TeamStoreCorruptError)
    expect(existsSync(join(dir, 'teams', 'bad-dst.json'))).toBe(false)
  })

  it('transferRoot leaves the source intact when writing the target fails', async () => {
    await store.ensure('wr-src')
    await store.mutate('wr-src', (draft) => {
      draft.tasks.push({
        id: 'task-1', subject: 's', description: '', status: 'pending', createdBy: 'lead',
        blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      })
    })
    // A directory at the destination path makes the atomic rename fail.
    await fs.mkdir(join(dir, 'teams', 'wr-dst.json'), { recursive: true })
    await expect(store.transferRoot('wr-src', 'wr-dst')).rejects.toThrow()
    expect((await store.read('wr-src'))!.tasks).toHaveLength(1)
    expect(existsSync(join(dir, 'teams', 'wr-src.json'))).toBe(true)
  })

  it('transferRoot removes the written target when deleting the source fails', async () => {
    await store.ensure('rm-src')
    await store.read('rm-src')
    const rmSpy = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('rm boom'))
    try {
      await expect(store.transferRoot('rm-src', 'rm-dst')).rejects.toThrow('rm boom')
    } finally {
      rmSpy.mockRestore()
    }
    // No two files remain: the target is gone (file + cache), the source stays.
    expect(existsSync(join(dir, 'teams', 'rm-dst.json'))).toBe(false)
    expect(existsSync(join(dir, 'teams', 'rm-src.json'))).toBe(true)
    expect(await store.read('rm-dst')).toBeNull()
    expect((await store.read('rm-src'))!.rootId).toBe('rm-src')
  })
})