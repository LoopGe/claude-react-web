import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

const mockGet = vi.fn()
const mockPost = vi.fn()
const mockPatch = vi.fn()
const mockDelete = vi.fn()

vi.mock('./useApi', () => ({
  api: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}))
vi.mock('./useWsHub', () => ({ useOptionalWsHub: () => null }))

import { useAutomations } from './useAutomations'
import type { AutomationView } from '../../shared/automation'

const makeView = (id: string, overrides: Partial<AutomationView> = {}): AutomationView => ({
  id,
  name: `Auto ${id}`,
  createdAt: 1,
  updatedAt: 1,
  cwd: '/repo',
  trigger: { type: 'every', every: '10 minutes' },
  tz: 'UTC',
  action: { type: 'prompt', prompt: 'check', target: { kind: 'session', sessionId: 'ses_1' } },
  status: 'active',
  nextDueAt: 1000,
  runCount: 0,
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  mockGet.mockResolvedValue({ automations: [] })
})

describe('useAutomations', () => {
  it('loads the list on mount when enabled and skips when disabled', async () => {
    mockGet.mockResolvedValue({ automations: [makeView('a')] })
    const { result } = renderHook(() => useAutomations(true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(mockGet).toHaveBeenCalledWith('/automations')
    expect(result.current.automations).toHaveLength(1)

    vi.clearAllMocks()
    renderHook(() => useAutomations(false))
    await act(async () => { await Promise.resolve() })
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('create / update / pause / resume / run / remove hit the routes and update local state', async () => {
    const created = makeView('a')
    mockPost.mockResolvedValueOnce({ automation: created })
    const { result } = renderHook(() => useAutomations(true))
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.create({
        name: 'Auto a',
        trigger: { type: 'every', every: '10 minutes' },
        action: { type: 'prompt', prompt: 'check' },
        creatorSessionId: 'ses_1',
      })
    })
    expect(mockPost).toHaveBeenCalledWith('/automations', expect.objectContaining({ creatorSessionId: 'ses_1' }))
    expect(result.current.automations.map((a) => a.id)).toEqual(['a'])

    const updated = makeView('a', { name: 'Renamed' })
    mockPatch.mockResolvedValueOnce({ automation: updated })
    await act(async () => { await result.current.update('a', { name: 'Renamed' }) })
    expect(mockPatch).toHaveBeenCalledWith('/automations/a', { name: 'Renamed' })
    expect(result.current.automations[0].name).toBe('Renamed')

    const paused = makeView('a', { status: 'paused' })
    mockPost.mockResolvedValueOnce({ automation: paused })
    await act(async () => { await result.current.pause('a') })
    expect(mockPost).toHaveBeenCalledWith('/automations/a/pause')
    expect(result.current.automations[0].status).toBe('paused')

    const resumed = makeView('a')
    mockPost.mockResolvedValueOnce({ automation: resumed })
    await act(async () => { await result.current.resume('a') })
    expect(mockPost).toHaveBeenCalledWith('/automations/a/resume')

    mockPost.mockResolvedValueOnce({ automation: makeView('a', { runCount: 1 }) })
    await act(async () => { await result.current.run('a') })
    expect(mockPost).toHaveBeenCalledWith('/automations/a/run')
    expect(result.current.automations[0].runCount).toBe(1)

    mockDelete.mockResolvedValueOnce(undefined)
    await act(async () => { await result.current.remove('a') })
    expect(mockDelete).toHaveBeenCalledWith('/automations/a')
    expect(result.current.automations).toEqual([])
  })

  it('records errors and clears them on the next success', async () => {
    const { result } = renderHook(() => useAutomations(true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    mockPost.mockRejectedValueOnce(new Error('boom'))
    await act(async () => {
      await result.current.create({
        name: 'x',
        trigger: { type: 'at', at: 'in 5 minutes' },
        action: { type: 'prompt', prompt: 'x' },
      }).catch(() => {})
    })
    expect(result.current.error).toBe('boom')
    act(() => result.current.clearError())
    expect(result.current.error).toBeNull()
  })
})
