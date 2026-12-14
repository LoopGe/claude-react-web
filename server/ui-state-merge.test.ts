import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { rm } from 'node:fs/promises'
import { UiStateStore } from './ui-state-store.js'
import type { UiStateGroup } from '../shared/ui-state.js'
import { tempDir } from './__test-utils__/index.js'

interface Pair {
  dir: string
  a: UiStateStore
  b: UiStateStore
}

async function makePair(name: string): Promise<Pair> {
  const dir = tempDir(name)
  const a = new UiStateStore({ stateDir: dir })
  const b = new UiStateStore({ stateDir: dir })
  await a.load()
  await b.load()
  return { dir, a, b }
}

function add(store: UiStateStore, group: UiStateGroup, index?: number): void {
  store.applyOps([{ type: 'group.add', group, ...(index === undefined ? {} : { index }) }])
}

async function seedGroup(pair: Pair, group: UiStateGroup): Promise<void> {
  add(pair.a, group)
  await pair.a.flush()
  await pair.b.syncFromDisk()
}

describe('UiStateStore cross-host merge', () => {
  let pair: Pair

  beforeEach(async () => {
    pair = await makePair('ui-state-merge')
  })
  afterEach(async () => {
    await rm(pair.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('adopts the other host\'s groups and a later write keeps both', async () => {
    add(pair.a, { id: 'g1', name: 'One', sessionIds: ['s1'] })
    await pair.a.flush()
    expect(await pair.b.syncFromDisk()).toBe(true)
    expect(pair.b.getState().groups.map((group) => group.id)).toEqual(['g1'])

    add(pair.b, { id: 'g2', name: 'Two', sessionIds: ['s2'] })
    await pair.b.flush()
    expect(await pair.a.syncFromDisk()).toBe(true)
    expect(pair.a.getState().groups.map((group) => group.id)).toEqual(['g1', 'g2'])
    expect(await pair.a.syncFromDisk()).toBe(false)
  })

  it('merges a stale member edit with the other host\'s rename', async () => {
    await seedGroup(pair, { id: 'g1', name: 'One', sessionIds: ['s1'] })

    pair.a.applyOps([{ type: 'group.rename', id: 'g1', name: 'Renamed' }])
    await pair.a.flush()

    // B has not polled the rename; its member edit must not roll the name back.
    pair.b.applyOps([{ type: 'member.add', groupId: 'g1', sessionId: 's2' }])
    await pair.b.flush()

    expect(pair.b.getState().groups[0]).toEqual({
      id: 'g1',
      name: 'Renamed',
      sessionIds: ['s1', 's2'],
    })
    await pair.a.syncFromDisk()
    expect(pair.a.getState().groups[0]).toEqual({
      id: 'g1',
      name: 'Renamed',
      sessionIds: ['s1', 's2'],
    })
  })

  it('does not resurrect a deleted group from a stale rename', async () => {
    const onChange = vi.fn()
    const b = new UiStateStore({ stateDir: pair.dir, onChange })
    await b.load()
    add(pair.a, { id: 'g1', name: 'One', sessionIds: ['s1'] })
    await pair.a.flush()
    await b.syncFromDisk()

    pair.a.applyOps([{ type: 'group.delete', id: 'g1' }])
    await pair.a.flush()

    // B's in-memory copy still has g1; renaming it must not resurrect the
    // group once the flush sees the tombstone.
    b.applyOps([{ type: 'group.rename', id: 'g1', name: 'Stale rename' }])
    await b.flush()

    expect(b.getState().groups).toEqual([])
    expect(await pair.a.syncFromDisk()).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('lets an explicit undo restore a deleted group id', async () => {
    await seedGroup(pair, { id: 'g1', name: 'One', sessionIds: ['s1', 's2'] })
    pair.a.applyOps([{ type: 'group.delete', id: 'g1' }])
    await pair.a.flush()
    await pair.b.syncFromDisk()
    expect(pair.b.getState().groups).toEqual([])

    add(pair.b, { id: 'g1', name: 'One', sessionIds: ['s1', 's2'] })
    await pair.b.flush()
    expect(pair.b.getState().groups[0]?.id).toBe('g1')

    await pair.a.syncFromDisk()
    expect(pair.a.getState().groups[0]).toEqual({
      id: 'g1',
      name: 'One',
      sessionIds: ['s1', 's2'],
    })
  })

  it('keeps a removed member removed through a stale reorder, then accepts an explicit re-add', async () => {
    await seedGroup(pair, { id: 'g1', name: 'One', sessionIds: ['s1', 's2'] })
    pair.a.applyOps([{ type: 'member.remove', groupId: 'g1', sessionId: 's1' }])
    await pair.a.flush()

    // B still has [s1, s2] and reorders it; s1 must not come back.
    pair.b.applyOps([{ type: 'member.reorder', groupId: 'g1', sessionIds: ['s2', 's1'] }])
    await pair.b.flush()
    expect(pair.b.getState().groups[0]?.sessionIds).toEqual(['s2'])

    pair.b.applyOps([{ type: 'member.add', groupId: 'g1', sessionId: 's1' }])
    await pair.b.flush()
    expect(pair.b.getState().groups[0]?.sessionIds).toEqual(['s2', 's1'])
    await pair.a.syncFromDisk()
    expect(pair.a.getState().groups[0]?.sessionIds).toEqual(['s2', 's1'])
  })

  it('applies group order last-writer-wins and appends groups the writer has not seen', async () => {
    await seedGroup(pair, { id: 'g1', name: 'One', sessionIds: ['s1'] })
    add(pair.a, { id: 'g2', name: 'Two', sessionIds: ['s2'] })
    add(pair.a, { id: 'g3', name: 'Three', sessionIds: ['s3'] })
    await pair.a.flush()
    await pair.b.syncFromDisk()

    pair.a.applyOps([{ type: 'group.reorder', ids: ['g2', 'g1', 'g3'] }])
    await pair.a.flush()
    pair.b.applyOps([{ type: 'group.reorder', ids: ['g2', 'g3', 'g1'] }])
    await pair.b.flush()
    await pair.a.syncFromDisk()
    expect(pair.a.getState().groups.map((group) => group.id)).toEqual(['g2', 'g3', 'g1'])

    // A adds g4; B has not polled it and reorders only the groups it knows.
    add(pair.a, { id: 'g4', name: 'Four', sessionIds: ['s4'] })
    await pair.a.flush()
    pair.b.applyOps([{ type: 'group.reorder', ids: ['g3', 'g2', 'g1'] }])
    await pair.b.flush()
    expect(pair.b.getState().groups.map((group) => group.id)).toEqual(['g3', 'g2', 'g1', 'g4'])
  })

  it('clearAll wins over a stale peer while a new group after the clear survives', async () => {
    await seedGroup(pair, { id: 'g1', name: 'One', sessionIds: ['s1'] })
    await pair.a.clearAll()

    // B's stale rename of g1 is dropped by the clearedAt horizon.
    pair.b.applyOps([{ type: 'group.rename', id: 'g1', name: 'Stale' }])
    await pair.b.flush()
    expect(pair.b.getState().groups).toEqual([])

    add(pair.b, { id: 'g2', name: 'Two', sessionIds: ['s2'] })
    await pair.b.flush()
    expect(pair.b.getState().groups.map((group) => group.id)).toEqual(['g2'])
    await pair.a.syncFromDisk()
    expect(pair.a.getState().groups.map((group) => group.id)).toEqual(['g2'])
  })
})