import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UiStateStore } from './ui-state-store.js'
import type { UiState } from './ui-state-store.js'
import { tempDir } from './__test-utils__/index.js'

const addGroup = (
  store: UiStateStore,
  group: { id: string; name: string; sessionIds: string[]; activeSessionId?: string },
  index?: number,
): void => {
  store.applyOps([{ type: 'group.add', group, ...(index === undefined ? {} : { index }) }])
}

describe('UiStateStore.clearAll', () => {
  let dir: string
  let store: UiStateStore

  beforeEach(() => {
    dir = tempDir('ui-state-clearall')
    store = new UiStateStore({ stateDir: dir })
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('resets to empty state and flushes to disk', async () => {
    await store.load()
    addGroup(store, { id: 'g1', name: 'Group 1', sessionIds: ['s1', 's2'] })
    store.applyOps([
      { type: 'sidebar.order', ids: ['s1', 's2', 's3'] },
      { type: 'collapsed.set', groupId: 'g1', collapsed: true },
    ])
    await store.flush()
    expect(store.getState().groups).toHaveLength(1)

    await store.clearAll()
    const state = store.getState()
    expect(state.groups).toEqual([])
    expect(state.sidebarOrder).toEqual([])
    expect(state.collapsedGroups).toEqual({})

    // Re-read from disk to confirm flush
    const store2 = new UiStateStore({ stateDir: dir })
    const loaded = await store2.load()
    expect(loaded.groups).toEqual([])
    expect(loaded.sidebarOrder).toEqual([])
    expect(loaded.collapsedGroups).toEqual({})
  })

  it('is a no-op when state is already empty', async () => {
    await store.load()
    await store.clearAll()
    const state = store.getState()
    expect(state.groups).toEqual([])
    expect(state.sidebarOrder).toEqual([])
    expect(state.collapsedGroups).toEqual({})
  })
})

describe('UiStateStore group activeSessionId', () => {
  let dir: string
  let store: UiStateStore

  beforeEach(() => {
    dir = tempDir('ui-state-active')
    store = new UiStateStore({ stateDir: dir })
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('round-trips a member activeSessionId through disk', async () => {
    await store.load()
    addGroup(store, { id: 'g1', name: 'Group 1', sessionIds: ['s1', 's2'], activeSessionId: 's2' })
    await store.flush()
    const loaded = await new UiStateStore({ stateDir: dir }).load()
    expect(loaded.groups[0]?.activeSessionId).toBe('s2')
  })

  it('drops an activeSessionId that is not a member', async () => {
    await store.load()
    addGroup(store, { id: 'g1', name: 'Group 1', sessionIds: ['s1'], activeSessionId: 'gone' })
    expect(store.getState().groups[0]).toEqual({ id: 'g1', name: 'Group 1', sessionIds: ['s1'] })
  })

  it('discards the legacy panelRatios field', async () => {
    await store.load()
    const legacy = {
      id: 'g1',
      name: 'Group 1',
      sessionIds: ['s1'],
      panelRatios: { s1: 1 },
    } as unknown as { id: string; name: string; sessionIds: string[] }
    addGroup(store, legacy)
    expect(store.getState().groups[0]).not.toHaveProperty('panelRatios')
  })
})

describe('UiStateStore op application', () => {
  let dir: string
  let store: UiStateStore

  beforeEach(async () => {
    dir = tempDir('ui-state-ops')
    store = new UiStateStore({ stateDir: dir })
    await store.load()
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('applies group, member, order and collapsed ops then round-trips them', async () => {
    addGroup(store, { id: 'g1', name: 'One', sessionIds: ['s1', 's2'] }, 0)
    addGroup(store, { id: 'g2', name: 'Two', sessionIds: ['s3'] }, 1)
    store.applyOps([
      { type: 'group.rename', id: 'g1', name: 'Renamed' },
      { type: 'group.active', id: 'g1', sessionId: 's2' },
      { type: 'member.remove', groupId: 'g1', sessionId: 's1' },
      { type: 'member.add', groupId: 'g1', sessionId: 's4', index: 0 },
      { type: 'member.reorder', groupId: 'g1', sessionIds: ['s2', 's4'] },
      { type: 'group.reorder', ids: ['g2', 'g1'] },
      { type: 'sidebar.order', ids: ['s3', 's2', 's4'] },
      { type: 'collapsed.set', groupId: 'g2', collapsed: true },
    ])

    const state = store.getState()
    expect(state.groups.map((group) => group.id)).toEqual(['g2', 'g1'])
    expect(state.groups.find((group) => group.id === 'g1')).toEqual({
      id: 'g1',
      name: 'Renamed',
      sessionIds: ['s2', 's4'],
      activeSessionId: 's2',
    })
    expect(state.sidebarOrder).toEqual(['s3', 's2', 's4'])
    expect(state.collapsedGroups).toEqual({ g2: true })

    await store.flush()
    const loaded = await new UiStateStore({ stateDir: dir }).load()
    expect(loaded).toEqual(state)
  })

  it('keeps membership exclusive when a session moves groups', async () => {
    addGroup(store, { id: 'g1', name: 'One', sessionIds: ['s1', 's2'] })
    addGroup(store, { id: 'g2', name: 'Two', sessionIds: ['s3'] })
    store.applyOps([{ type: 'member.add', groupId: 'g2', sessionId: 's1' }])
    const state = store.getState()
    expect(state.groups.find((group) => group.id === 'g1')?.sessionIds).toEqual(['s2'])
    expect(state.groups.find((group) => group.id === 'g2')?.sessionIds).toEqual(['s3', 's1'])
  })

  it('clears activeSessionId when its member is removed', async () => {
    addGroup(store, { id: 'g1', name: 'One', sessionIds: ['s1', 's2'], activeSessionId: 's2' })
    store.applyOps([{ type: 'member.remove', groupId: 'g1', sessionId: 's2' }])
    expect(store.getState().groups[0]?.activeSessionId).toBeUndefined()
  })
})

describe('UiStateStore v1 migration', () => {
  let dir: string
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('loads a v1 document and writes v2 without reordering groups', async () => {
    dir = tempDir('ui-state-v1')
    await mkdir(dir, { recursive: true })
    const v1: UiState = {
      groups: [
        { id: 'z', name: 'Z', sessionIds: ['s1'] },
        { id: 'a', name: 'A', sessionIds: ['s2'] },
      ],
      sidebarOrder: ['s2', 's1'],
      collapsedGroups: { z: true },
    }
    await writeFile(join(dir, 'ui-state.json'), JSON.stringify(v1), 'utf8')

    const store = new UiStateStore({ stateDir: dir })
    const loaded = await store.load()
    expect(loaded.groups.map((group) => group.id)).toEqual(['z', 'a'])
    expect(loaded.collapsedGroups).toEqual({ z: true })

    // A rename-only flush has no remote v2 order to fall back to; it must
    // keep the v1 array order.
    store.applyOps([{ type: 'group.rename', id: 'a', name: 'A renamed' }])
    await store.flush()

    const raw = JSON.parse(await readFile(join(dir, 'ui-state.json'), 'utf8')) as {
      version: number
      groups: Array<{ id: string; name: string }>
    }
    expect(raw.version).toBe(2)
    expect(raw.groups.map((group) => group.id)).toEqual(['z', 'a'])
    expect(raw.groups.find((group) => group.id === 'a')?.name).toBe('A renamed')
  })
})