import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useStorageStats } from './useStorageStats'
import type { StorageStatsSnapshot } from '../../shared/storage-stats.js'

vi.mock('./useApi', () => ({
  api: { get: vi.fn() },
}))

import { api } from './useApi'
const getMock = api.get as ReturnType<typeof vi.fn>

const snap: StorageStatsSnapshot = {
  scannedAt: 1,
  scanMs: 1,
  totals: { bytes: 0, files: 0, sessions: 0 },
  categories: [],
  sessions: [],
  sessionCount: 0,
  sessionsTruncated: false,
  warnings: [],
}

describe('useStorageStats', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getMock.mockResolvedValue(snap)
  })

  it('starts in the loading state before the first fetch resolves', async () => {
    const { result } = renderHook(() => useStorageStats())
    expect(result.current.loading).toBe(true)
    expect(result.current.data).toBeNull()
    await act(async () => {})
    expect(result.current.loading).toBe(false)
  })

  it('fetches on mount with an extended timeout', async () => {
    const { result } = renderHook(() => useStorageStats())
    await act(async () => {})
    expect(getMock).toHaveBeenCalledWith(
      '/storage-stats',
      expect.objectContaining({ signal: expect.anything(), timeoutMs: 180_000 }),
    )
    expect(result.current.data).toEqual(snap)
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('refresh forces a rescan with refresh=1', async () => {
    const { result } = renderHook(() => useStorageStats())
    await act(async () => {})
    await act(async () => { await result.current.refresh() })
    expect(getMock).toHaveBeenLastCalledWith(
      '/storage-stats?refresh=1',
      expect.objectContaining({ timeoutMs: 180_000 }),
    )
  })

  it('surfaces fetch errors', async () => {
    getMock.mockRejectedValue(new Error('boom'))
    const { result } = renderHook(() => useStorageStats())
    await act(async () => {})
    expect(result.current.error).toBe('boom')
    expect(result.current.data).toBeNull()
  })
})
