// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('../../hooks/useApi', () => ({ api: { get: vi.fn(), post: vi.fn() } }))

import { api } from '../../hooks/useApi'
import { MemoryStoreList } from './MemoryStoreList'

const STORE = {
  available: true,
  ownDir: '/state/native-memory/proj',
  externalStores: [
    { id: 'test.claude', title: 'Claude Code', dir: '/home/.claude/projects/proj/memory' },
  ],
  index: { path: '/state/native-memory/proj/MEMORY.md', bytes: 42, lines: 3, truncated: false, mtimeMs: Date.now() },
  files: [
    {
      filename: 'alpha.md',
      path: '/state/native-memory/proj/alpha.md',
      source: 'own',
      bytes: 120,
      mtimeMs: Date.now(),
      description: 'Alpha fact',
      memoryType: 'user',
    },
    {
      filename: 'beta.md',
      path: '/home/.claude/projects/proj/memory/beta.md',
      source: 'test.claude',
      bytes: 80,
      mtimeMs: Date.now(),
      description: 'Beta fact',
      memoryType: null,
    },
  ],
}

beforeEach(() => {
  vi.mocked(api.get).mockResolvedValue(STORE)
})
afterEach(() => {
  vi.clearAllMocks()
  cleanup()
})

describe('MemoryStoreList', () => {
  it('renders the index summary and both source groups', async () => {
    render(<MemoryStoreList sessionId="s1" enabled refreshToken={0} locked={false} />)
    expect(await screen.findByText(/3 lines/)).toBeTruthy()
    expect(screen.getByText('alpha.md')).toBeTruthy()
    expect(screen.getByText('beta.md')).toBeTruthy()
    expect(screen.getAllByText('This app').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('Claude Code').length).toBeGreaterThanOrEqual(2)
    expect(api.get).toHaveBeenCalledWith('/sessions/s1/memory')
  })

  it('opens a file and shows its bounded content', async () => {
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url.includes('/memory/file')) {
        return { source: 'own', name: 'alpha.md', content: '## Alpha\nbody', truncated: true, bytes: 4096 }
      }
      return STORE
    })
    render(<MemoryStoreList sessionId="s1" enabled refreshToken={0} locked={false} />)
    fireEvent.click(await screen.findByText('alpha.md'))
    await waitFor(() => expect(screen.getByText(/## Alpha/)).toBeTruthy())
    expect(screen.getByText(/Preview truncated at 64 KB/)).toBeTruthy()
    expect(api.get).toHaveBeenCalledWith('/sessions/s1/memory/file?source=own&name=alpha.md')
  })

  it('shows the dormant reason instead of a list', async () => {
    vi.mocked(api.get).mockResolvedValue({ available: false, reason: 'dormant' })
    render(<MemoryStoreList sessionId="s1" enabled refreshToken={0} locked={false} />)
    expect(await screen.findByText(/resume this session to inspect/i)).toBeTruthy()
  })

  it('notes that memory is off while still listing existing files', async () => {
    render(<MemoryStoreList sessionId="s1" enabled={false} refreshToken={0} locked={false} />)
    expect(await screen.findByText(/Memory is off — existing files are still listed/)).toBeTruthy()
    expect(screen.getByText('alpha.md')).toBeTruthy()
  })

  it('does not fetch when the provider has no store', () => {
    render(<MemoryStoreList sessionId="s1" enabled refreshToken={0} locked />)
    expect(api.get).not.toHaveBeenCalled()
  })
})
