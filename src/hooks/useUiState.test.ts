import { describe, expect, it, beforeEach, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { applyUiStateOps, type UiStateOp, type UiStateSnapshot } from '../../shared/ui-state'

const mockApi = vi.fn()
vi.mock('./useApi', () => ({
  apiRequest: (...args: unknown[]) => mockApi(...args),
}))

import { useUiState } from './useUiState'
import { notifySettingsChanged } from '../utils/settings-sync'

const empty = (): UiStateSnapshot => ({ groups: [], sidebarOrder: [], collapsedGroups: {} })

interface RequestInitLike {
  method?: string
  body?: string
}

function isPut(url: unknown, init: unknown): boolean {
  return url === '/ui-state' && (init as RequestInitLike | undefined)?.method === 'PUT'
}

function sentOps(): UiStateOp[][] {
  return mockApi.mock.calls
    .filter(([url, init]) => isPut(url, init))
    .map(([, init]) => (JSON.parse((init as RequestInitLike).body ?? '{}') as { ops: UiStateOp[] }).ops)
}

async function mountSettled() {
  const hook = renderHook(() => useUiState())
  await waitFor(() => expect(hook.result.current.loading).toBe(false))
  return hook
}

let serverState: UiStateSnapshot

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  serverState = empty()
  mockApi.mockImplementation(async (url: unknown, init: unknown) => {
    if (url === '/ui-state' && !(init as RequestInitLike | undefined)?.method) {
      return { uiState: serverState }
    }
    if (isPut(url, init)) {
      const { ops } = JSON.parse((init as RequestInitLike).body ?? '{}') as { ops: UiStateOp[] }
      serverState = applyUiStateOps(serverState, ops)
      return { uiState: serverState }
    }
    if (url === '/ui-state/import') {
      const legacy = JSON.parse((init as RequestInitLike).body ?? '{}') as UiStateSnapshot
      serverState = applyUiStateOps(empty(), [
        ...legacy.groups.map((group) => ({ type: 'group.add' as const, group })),
        { type: 'sidebar.order' as const, ids: legacy.sidebarOrder },
        ...Object.entries(legacy.collapsedGroups).map(([groupId, collapsed]) => (
          { type: 'collapsed.set' as const, groupId, collapsed }
        )),
      ])
      return { applied: true }
    }
    throw new Error(`unexpected request: ${String(url)}`)
  })
})

describe('useUiState', () => {
  it('loads the snapshot and sends an add as explicit ops after the debounce', async () => {
    serverState = {
      groups: [{ id: 'g0', name: 'Existing', sessionIds: [] }],
      sidebarOrder: [],
      collapsedGroups: {},
    }
    const { result } = await mountSettled()
    expect(result.current.groups.map((group) => group.id)).toEqual(['g0'])

    act(() => {
      result.current.setGroups((prev) => [...prev, { id: 'g1', name: 'One', sessionIds: ['s1'] }])
    })
    // Optimistic immediately.
    expect(result.current.groups.map((group) => group.id)).toEqual(['g0', 'g1'])

    await waitFor(() => expect(sentOps()).toHaveLength(1))
    expect(sentOps()[0]).toEqual([
      { type: 'group.add', group: { id: 'g1', name: 'One', sessionIds: ['s1'] }, index: 1 },
      { type: 'group.reorder', ids: ['g0', 'g1'] },
    ])
    await waitFor(() => expect(serverState.groups.map((group) => group.id)).toEqual(['g0', 'g1']))
  })

  it('sends sidebar and collapsed changes as ops', async () => {
    const { result } = await mountSettled()
    act(() => {
      result.current.setGroups(() => [{ id: 'g1', name: 'One', sessionIds: [] }])
      result.current.setSidebarOrder(() => ['s1'])
      result.current.setCollapsedGroups(() => ({ g1: true }))
    })
    await waitFor(() => expect(sentOps().length).toBeGreaterThan(0))
    const ops = sentOps().flat()
    expect(ops).toContainEqual({ type: 'sidebar.order', ids: ['s1'] })
    expect(ops).toContainEqual({ type: 'collapsed.set', groupId: 'g1', collapsed: true })
  })

  it('replays an op queued while the PUT is in flight on the canonical response', async () => {
    const { result } = await mountSettled()
    let releaseFirst!: (value: unknown) => void
    const firstGate = new Promise((resolve) => { releaseFirst = resolve })
    let putCount = 0
    const fallback = mockApi.getMockImplementation()
    mockApi.mockImplementation(async (url: unknown, init: unknown) => {
      if (isPut(url, init)) {
        putCount += 1
        if (putCount === 1) return firstGate
      }
      return fallback?.(url, init)
    })

    act(() => {
      result.current.setGroups(() => [{ id: 'g1', name: 'One', sessionIds: ['s1'] }])
    })
    await waitFor(() => expect(putCount).toBe(1))

    // Queued while the first request is open.
    act(() => {
      result.current.setGroups((prev) => prev.map((group) => (
        group.id === 'g1' ? { ...group, name: 'Renamed' } : group
      )))
    })

    const firstOps = sentOps()[0] ?? []
    serverState = applyUiStateOps(serverState, firstOps)
    await act(async () => {
      releaseFirst({ uiState: serverState })
      await Promise.resolve()
    })

    // The response only had the old name; the queued rename is replayed.
    await waitFor(() => expect(result.current.groups[0]?.name).toBe('Renamed'))
    await waitFor(() => expect(sentOps()).toHaveLength(2))
    expect(sentOps()[1]).toContainEqual({ type: 'group.rename', id: 'g1', name: 'Renamed' })
    await waitFor(() => expect(serverState.groups[0]?.name).toBe('Renamed'))
  })

  it('refetches on a ui-state settings change and replays pending ops', async () => {
    const { result } = await mountSettled()
    serverState = {
      groups: [{ id: 'remote', name: 'Remote', sessionIds: [] }],
      sidebarOrder: [],
      collapsedGroups: {},
    }

    act(() => {
      result.current.setGroups((prev) => [...prev, { id: 'local', name: 'Local', sessionIds: [] }])
    })
    act(() => { notifySettingsChanged('ui-state') })

    await waitFor(() => {
      // The local add was queued when this tab's list was empty, so its
      // index-0 insert is replayed on top of the remote list.
      expect(result.current.groups.map((group) => group.id)).toEqual(['local', 'remote'])
    })
    await waitFor(() => expect(sentOps().some((ops) => ops.some((op) => op.type === 'group.add'))).toBe(true))
  })

  it('imports legacy localStorage state once and clears it', async () => {
    localStorage.setItem('claude-react-web:session-groups', JSON.stringify([
      { id: 'old', name: 'Old', sessionIds: ['s1'] },
    ]))
    localStorage.setItem('claude-react-web:session-order', JSON.stringify(['s1']))

    const { result } = await mountSettled()
    await waitFor(() => expect(result.current.groups.map((group) => group.id)).toEqual(['old']))
    expect(result.current.sidebarOrder).toEqual(['s1'])
    expect(localStorage.getItem('claude-react-web:session-groups')).toBeNull()
    expect(localStorage.getItem('claude-react-web:session-order')).toBeNull()
  })
})