import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, cleanup } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  subscribe: vi.fn((_store: string, _listener: () => void) => () => {}),
}))

vi.mock('./useApi', () => ({
  api: {
    get: mocks.get,
    post: mocks.post,
    patch: mocks.patch,
    delete: mocks.delete,
    put: vi.fn(),
  },
}))

vi.mock('../utils/settings-sync', () => ({
  subscribeSettingsChanged: mocks.subscribe,
}))

import { usePresets } from './usePresets'
import type { PresetSummary } from '../../shared/agent-preset'

afterEach(() => cleanup())

function makePreset(over: Partial<PresetSummary> = {}): PresetSummary {
  return {
    name: 'reviewer',
    description: 'Reviews code',
    enabled: true,
    source: 'custom',
    diagnostics: [],
    ...over,
  }
}

describe('usePresets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.subscribe.mockReturnValue(() => {})
    mocks.get.mockResolvedValue({ presets: [], diagnostics: [] })
  })

  it('fetches /presets on mount and subscribes to the agents store', async () => {
    const preset = makePreset()
    mocks.get.mockResolvedValue({ presets: [preset], diagnostics: [] })
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    expect(mocks.get).toHaveBeenCalledWith('/presets')
    expect(result.current.presets).toEqual([preset])
    expect(mocks.subscribe).toHaveBeenCalledWith('agents', expect.any(Function))
  })

  it('refetches when the agents settings store changes', async () => {
    const first = makePreset()
    mocks.get.mockResolvedValue({ presets: [first], diagnostics: [] })
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    const listener = mocks.subscribe.mock.calls[0][1] as () => void
    const second = makePreset({ name: 'writer' })
    mocks.get.mockResolvedValue({ presets: [first, second], diagnostics: [] })
    await act(async () => {
      listener()
    })
    expect(result.current.presets).toHaveLength(2)
  })

  it('formats fetch errors', async () => {
    mocks.get.mockRejectedValue(new Error('boom'))
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    expect(result.current.error).toBe('boom')
  })

  it('createMinimal POSTs the minimal shape, refreshes, and returns the created preset', async () => {
    const created = makePreset({ name: 'writer', description: 'Writes prose' })
    mocks.post.mockResolvedValue({ preset: created })
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    let returned: PresetSummary | undefined
    await act(async () => {
      returned = await result.current.createMinimal({
        name: 'writer',
        description: 'Writes prose',
        prompt: 'You write.',
      })
    })
    expect(mocks.post).toHaveBeenCalledWith('/presets', {
      name: 'writer',
      description: 'Writes prose',
      prompt: 'You write.',
    })
    expect(returned).toEqual(created)
    expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('toggle PATCHes enabled and refreshes', async () => {
    mocks.get.mockResolvedValue({ presets: [makePreset()], diagnostics: [] })
    mocks.patch.mockResolvedValue({ preset: makePreset({ enabled: false }) })
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    await act(async () => {
      await result.current.toggle('reviewer', false)
    })
    expect(mocks.patch).toHaveBeenCalledWith('/presets/reviewer', { enabled: false })
    expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('remove DELETEs the preset and refreshes', async () => {
    mocks.get.mockResolvedValue({ presets: [makePreset()], diagnostics: [] })
    mocks.delete.mockResolvedValue(undefined)
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    await act(async () => {
      await result.current.remove('reviewer')
    })
    expect(mocks.delete).toHaveBeenCalledWith('/presets/reviewer')
    expect(mocks.get.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('encodes preset names in toggle and remove paths', async () => {
    mocks.get.mockResolvedValue({ presets: [makePreset({ name: 'my agent' })], diagnostics: [] })
    mocks.patch.mockResolvedValue({ preset: makePreset({ name: 'my agent' }) })
    mocks.delete.mockResolvedValue(undefined)
    const { result } = renderHook(() => usePresets())
    await act(async () => {})
    await act(async () => {
      await result.current.toggle('my agent', false)
      await result.current.remove('my agent')
    })
    expect(mocks.patch).toHaveBeenCalledWith('/presets/my%20agent', { enabled: false })
    expect(mocks.delete).toHaveBeenCalledWith('/presets/my%20agent')
  })
})