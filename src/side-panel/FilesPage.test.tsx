import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FilesPage } from './FilesPage'
import type { SessionInfo } from '../types'
import type { WorkspaceListResult } from '../../shared/workspace-list'

const h = vi.hoisted(() => ({
  get: vi.fn(),
  open: vi.fn(),
}))

vi.mock('../hooks/useApi', () => ({ api: { get: h.get } }))
vi.mock('../hooks/useWsHub', () => ({ useOptionalWsHub: () => null }))
vi.mock('../hooks/useFileSearch', () => ({ useFileSearch: () => ({ results: [], loading: false, settledQuery: null }) }))
vi.mock('../resources/context', () => ({ useOptionalOpenResource: () => h.open }))

const session = { id: 's1', cwd: '/repo' } as SessionInfo

const listing = (path: string, entries: WorkspaceListResult['entries']): WorkspaceListResult => ({
  path,
  root: '/repo',
  entries,
  truncated: false,
})

beforeEach(() => {
  h.get.mockReset()
  h.open.mockReset()
  h.get.mockImplementation(async (url: string) => {
    if (url.endsWith('path=')) {
      return listing('', [
        { name: 'src', type: 'dir' },
        { name: 'dist', type: 'dir', ignored: true },
        { name: 'README.md', type: 'file', size: 5 },
      ])
    }
    if (url.endsWith('path=src')) return listing('src', [{ name: 'a.ts', type: 'file', size: 1 }])
    throw new Error(`unexpected ${url}`)
  })
})

describe('FilesPage', () => {
  it('lists the root, expands a folder lazily and opens a file preview', async () => {
    render(<FilesPage session={session} />)
    const src = await screen.findByRole('treeitem', { name: 'src' })
    expect(src.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('treeitem', { name: 'dist' }).className).toContain('ignored')

    fireEvent.click(src)
    const file = await screen.findByRole('treeitem', { name: 'a.ts' })
    expect(h.get).toHaveBeenCalledWith('/sessions/s1/fs/list?path=src')

    fireEvent.click(file)
    expect(h.open).toHaveBeenCalledWith('s1', expect.stringContaining('/repo/src/a.ts'))
  })

  it('shows the listing error in place of the folder', async () => {
    h.get.mockRejectedValue(new Error('session working directory is missing'))
    render(<FilesPage session={session} />)
    await waitFor(() => expect(screen.getByText(/working directory is missing/)).toBeTruthy())
  })
})
