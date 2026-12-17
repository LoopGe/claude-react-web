import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { rmRf } from './__test-utils__/index.js'
import { TeamStore, TeamStoreCorruptError } from './team-store.js'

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
})