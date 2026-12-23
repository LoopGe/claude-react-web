import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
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
})