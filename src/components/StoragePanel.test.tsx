import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { StoragePanel } from './StoragePanel'
import type { StorageStatsSnapshot } from '../../shared/storage-stats'

const mockRefresh = vi.fn()

let hookData: StorageStatsSnapshot | null = null
let hookLoading = true
let hookError: string | null = null

vi.mock('../hooks/useStorageStats', () => ({
  useStorageStats: () => ({
    data: hookData,
    loading: hookLoading,
    error: hookError,
    refresh: mockRefresh,
  }),
}))

const sample: StorageStatsSnapshot = {
  scannedAt: Date.now(),
  scanMs: 10,
  totals: { bytes: 1536, files: 4, sessions: 2 },
  categories: [
    { key: 'sessionLog', bytes: 1024, files: 2 },
    { key: 'hookTranscript', bytes: 0, files: 0 },
    { key: 'transcriptSidecar', bytes: 512, files: 1 },
    { key: 'snapshots', bytes: 0, files: 0 },
    { key: 'taskResults', bytes: 0, files: 0 },
    { key: 'taskOutputs', bytes: 0, files: 0 },
    { key: 'sessionSidecars', bytes: 0, files: 0 },
    { key: 'attachments', bytes: 0, files: 0 },
  ],
  sessions: [
    { id: 's1', title: 'First chat', cwd: 'D:\\work', bytes: 1200, breakdown: { sessionLog: 1024 } },
    { id: 's2', bytes: 336, breakdown: { transcriptSidecar: 512 } },
  ],
  sessionCount: 5,
  sessionsTruncated: true,
  warnings: [],
}

describe('StoragePanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hookData = sample
    hookLoading = false
    hookError = null
  })

  it('shows a loading skeleton when loading and no data', () => {
    hookLoading = true
    hookData = null
    const { container } = render(<StoragePanel />)
    expect(container.querySelector('.skeleton-group')).toBeTruthy()
    expect(container.textContent).toContain('Scanning conversation storage')
  })

  it('shows the error card and retries via refresh', () => {
    hookError = 'boom'
    hookData = null
    const { container, getByRole } = render(<StoragePanel />)
    expect(container.textContent).toContain('boom')
    fireEvent.click(getByRole('button', { name: 'Retry' }))
    expect(mockRefresh).toHaveBeenCalledOnce()
  })

  it('renders totals, category rows and top sessions', () => {
    const { container } = render(<StoragePanel />)
    expect(container.textContent).toContain('1.5 KB')
    expect(container.textContent).toContain('Session logs')
    expect(container.textContent).toContain('1.0 KB')
    expect(container.textContent).toContain('Transcript sidecars')
    expect(container.textContent).toContain('First chat')
    expect(container.textContent).toContain('D:\\work')
    expect(container.textContent).toContain('s2') // title falls back to the id
    expect(container.textContent).toContain('Showing 2 of 5 sessions.')
    expect(container.textContent).toContain('Read-only statistics')
  })

  it('refresh button triggers a rescan', () => {
    const { getByRole } = render(<StoragePanel />)
    fireEvent.click(getByRole('button', { name: 'Rescan' }))
    expect(mockRefresh).toHaveBeenCalledOnce()
  })

  it('shows the empty state when there is no conversation storage at all', () => {
    hookData = {
      ...sample,
      totals: { bytes: 0, files: 0, sessions: 0 },
      categories: sample.categories.map((c) => ({ ...c, bytes: 0, files: 0 })),
      sessions: [],
      sessionCount: 0,
      sessionsTruncated: false,
      warnings: ['native-sessions (EACCES)'],
    }
    const { container } = render(<StoragePanel />)
    expect(container.textContent).toContain('No conversation storage found')
    expect(container.textContent).not.toContain('By category')
    expect(container.textContent).toContain('1 path(s) could not be read')
    expect(container.textContent).toContain('Read-only statistics')
  })

  it('keeps the category table when only shared attachments exist', () => {
    hookData = {
      ...sample,
      categories: sample.categories.map((c) => c.key === 'attachments'
        ? { ...c, bytes: 1536, files: 1 }
        : { ...c, bytes: 0, files: 0 }),
      sessions: [],
      sessionCount: 0,
      sessionsTruncated: false,
    }
    const { container } = render(<StoragePanel />)
    expect(container.textContent).toContain('By category')
    expect(container.textContent).toContain('Attachments & uploads')
    expect(container.textContent).toContain('No session-level data to attribute.')
  })

  it('shows a refresh error while keeping the last snapshot visible', () => {
    hookError = 'refresh failed'
    const { container, getByRole } = render(<StoragePanel />)
    expect(container.textContent).toContain('refresh failed')
    expect(container.textContent).toContain('First chat')
    fireEvent.click(getByRole('button', { name: 'Rescan' }))
    expect(mockRefresh).toHaveBeenCalledOnce()
  })

  it('shows the warnings note when paths could not be read', () => {
    hookData = { ...sample, warnings: ['native-sessions/x (EACCES)'] }
    const { container } = render(<StoragePanel />)
    expect(container.textContent).toContain('1 path(s) could not be read')
  })
})
