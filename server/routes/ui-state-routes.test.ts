import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { rm } from 'node:fs/promises'
import { buildUiStateRouter } from './ui-state-routes.js'
import { UiStateStore } from '../ui-state-store.js'
import { tempDir } from '../__test-utils__/index.js'

const json = (body: unknown, method = 'PUT'): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

describe('ui-state routes', () => {
  let dir: string
  let store: UiStateStore
  let app: ReturnType<typeof buildUiStateRouter>

  beforeEach(async () => {
    dir = tempDir('ui-state-routes')
    store = new UiStateStore({ stateDir: dir })
    await store.load()
    app = buildUiStateRouter(store)
  })
  afterEach(async () => {
    await store.flush().catch(() => undefined)
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('returns the snapshot and applies an op batch', async () => {
    const initial = await app.request('/')
    expect(initial.status).toBe(200)
    expect(await initial.json()).toEqual({
      uiState: { groups: [], sidebarOrder: [], collapsedGroups: {} },
    })

    const put = await app.request('/', json({
      ops: [
        { type: 'group.add', group: { id: 'g1', name: 'One', sessionIds: ['s1'] } },
        { type: 'sidebar.order', ids: ['s1'] },
        { type: 'collapsed.set', groupId: 'g1', collapsed: true },
      ],
    }))
    expect(put.status).toBe(200)
    expect(await put.json()).toEqual({
      uiState: {
        groups: [{ id: 'g1', name: 'One', sessionIds: ['s1'] }],
        sidebarOrder: ['s1'],
        collapsedGroups: { g1: true },
      },
    })

    const after = await app.request('/')
    expect(await after.json()).toMatchObject({
      uiState: { groups: [{ id: 'g1', name: 'One', sessionIds: ['s1'] }] },
    })
  })

  it('rejects a missing or malformed ops array', async () => {
    const missing = await app.request('/', json({}))
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ error: 'invalid ui-state ops' })

    const malformed = await app.request('/', json({ ops: [{ type: 'group.delete' }] }))
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({ error: 'invalid ui-state op' })

    // A full-document write is no longer accepted.
    const snapshot = await app.request('/', json({
      groups: [],
      sidebarOrder: [],
      collapsedGroups: {},
    }))
    expect(snapshot.status).toBe(400)
  })

  it('imports legacy state once and stays idempotent', async () => {
    const legacy = {
      groups: [{ id: 'g1', name: 'One', sessionIds: ['s1'] }],
      sidebarOrder: ['s1'],
      collapsedGroups: { g1: true },
    }
    const first = await app.request('/import', json(legacy, 'POST'))
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ applied: true })

    const second = await app.request('/import', json(legacy, 'POST'))
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({ applied: false })

    const after = await app.request('/')
    expect(await after.json()).toEqual({
      uiState: {
        groups: [{ id: 'g1', name: 'One', sessionIds: ['s1'] }],
        sidebarOrder: ['s1'],
        collapsedGroups: { g1: true },
      },
    })
  })
})