import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ResumeSessionDialog } from './ResumeSessionDialog'
import { api } from '../../hooks/useApi'
import type { ImportableTranscript } from '../../../shared/transcript-importers'

vi.mock('../../hooks/useApi', () => ({ api: { get: vi.fn(), post: vi.fn() } }))
vi.mock('../../utils/capped-height-measure', () => ({ measureCappedContentHeight: vi.fn(() => null) }))

const IMPORTABLE: ImportableTranscript[] = [
  {
    importerId: 'claude-adoption.claude-react-web.claude-cli',
    importerTitle: 'Claude Code',
    format: 'claude-cli',
    ref: 'ref-1',
    sourceId: 'external-session-1',
    title: 'External session',
    cwd: 'D:\\codes\\external',
    updatedAt: 1_700_000_000_000,
    preview: 'A transcript from Claude Code',
    bytes: 12_600,
    mtimeMs: 1_700_000_000_000,
  },
]

function setup(onResume = vi.fn()) {
  render(<ResumeSessionDialog onResume={onResume} onCancel={vi.fn()} />)
  return onResume
}

describe('ResumeSessionDialog — importable plugin rows', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.startsWith('/sessions/importable')) {
        return { sessions: IMPORTABLE, diagnostics: [] } as never
      }
      return { sessions: [] } as never
    })
  })

  it('lists plugin rows and confirms before importing', async () => {
    const onResume = setup()
    expect(await screen.findByText('External session')).toBeTruthy()
    expect(screen.getByText('Claude Code')).toBeTruthy()

    fireEvent.click(screen.getByText('External session').closest('button')!)

    const confirm = screen.getByRole('alertdialog', { name: 'Confirm transcript import' })
    expect(confirm.textContent).toContain('external-session-1')
    expect(confirm.textContent).toContain('12.3 KB')

    vi.mocked(api.post).mockResolvedValue({
      ok: true,
      status: 'imported',
      sessionId: 'external-session-1',
      events: 3,
    } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Import & resume' }))

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/sessions/import', {
        importerId: IMPORTABLE[0].importerId,
        ref: 'ref-1',
      }),
    )
    await waitFor(() => expect(onResume).toHaveBeenCalledWith('external-session-1'))
  })

  it('interleaves native sessions and plugin imports by activity time', async () => {
    const importTime = IMPORTABLE[0].updatedAt
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.startsWith('/sessions/importable')) {
        return { sessions: IMPORTABLE, diagnostics: [] } as never
      }
      return {
        sessions: [
          {
            sessionId: 'native-old',
            title: 'Older native session',
            lastModified: importTime - 1_000,
            known: true,
            running: false,
            terminated: false,
            provider: 'native',
          },
          {
            sessionId: 'native-new',
            title: 'Newer native session',
            lastModified: importTime + 1_000,
            known: true,
            running: false,
            terminated: false,
            provider: 'native',
          },
        ],
      } as never
    })
    setup()

    await screen.findByText('Older native session')
    await screen.findByText('External session')
    const order = Array.from(document.querySelectorAll<HTMLElement>('.palette-item')).map(
      (row) => row.textContent ?? '',
    )
    expect(order[0]).toContain('Newer native session')
    expect(order[1]).toContain('External session')
    expect(order[2]).toContain('Older native session')

    const importTrack = screen.getByText('External session').closest<HTMLElement>('.palette-item-label')!
    const nativeTrack = screen
      .getByText('Newer native session')
      .closest<HTMLElement>('.palette-item-label')!
    // Both rows ride the same full-width label track (.resume-row-label).
    expect(importTrack.classList.contains('resume-row-label')).toBe(true)
    expect(nativeTrack.classList.contains('resume-row-label')).toBe(true)
  })

  it('navigates from a native row into a plugin import with the keyboard', async () => {
    const importTime = IMPORTABLE[0].updatedAt
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.startsWith('/sessions/importable')) {
        return { sessions: IMPORTABLE, diagnostics: [] } as never
      }
      return {
        sessions: [
          {
            sessionId: 'native-new',
            title: 'Newer native session',
            lastModified: importTime + 1_000,
            known: true,
            running: false,
            terminated: false,
            provider: 'native',
          },
        ],
      } as never
    })
    setup()

    await screen.findByText('External session')
    const input = screen.getByLabelText('Search resumable sessions')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByRole('alertdialog', { name: 'Confirm transcript import' })).toBeTruthy()
  })

  it('keeps the confirmation open and shows a typed refusal', async () => {
    const onResume = setup()
    await screen.findByText('External session')
    fireEvent.click(screen.getByText('External session').closest('button')!)

    vi.mocked(api.post).mockRejectedValue(
      Object.assign(new Error('HTTP 409'), {
        status: 409,
        body: { ok: false, reason: 'stale import ref' },
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Import & resume' }))

    await waitFor(() => expect(screen.getByText('Import failed: stale import ref')).toBeTruthy())
    expect(onResume).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: 'Confirm transcript import' })).toBeTruthy()
  })

  it('lets Esc dismiss the confirmation without closing the picker', async () => {
    setup()
    await screen.findByText('External session')
    fireEvent.click(screen.getByText('External session').closest('button')!)
    expect(screen.getByRole('alertdialog', { name: 'Confirm transcript import' })).toBeTruthy()

    // The dialog-level handler owns Esc while the confirmation is open.
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })

    await waitFor(() =>
      expect(screen.queryByRole('alertdialog', { name: 'Confirm transcript import' })).toBeNull(),
    )
    expect(screen.getByText('Resume session')).toBeTruthy()
  })

  it('does not resume a native row on Enter while the confirmation is open', async () => {
    const onResume = setup()
    await screen.findByText('External session')
    fireEvent.click(screen.getByText('External session').closest('button')!)

    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Enter' })

    expect(screen.getByRole('alertdialog', { name: 'Confirm transcript import' })).toBeTruthy()
    expect(onResume).not.toHaveBeenCalled()
  })

  it('shows importer diagnostics without hiding native rows', async () => {
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.startsWith('/sessions/importable')) {
        return {
          sessions: IMPORTABLE,
          diagnostics: [
            { importerId: 'claude-adoption.claude-react-web.claude-cli', message: 'root unavailable' },
          ],
        } as never
      }
      return { sessions: [] } as never
    })
    setup()

    expect(await screen.findByText('root unavailable', { exact: false })).toBeTruthy()
  })
})
