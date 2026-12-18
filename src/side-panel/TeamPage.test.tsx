import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { TeamSnapshot } from '../../shared/team'

const mocks = vi.hoisted(() => {
  type Listener = (frame: unknown) => void
  const listeners = new Set<Listener>()
  const hub = {
    addListener: vi.fn((fn: Listener) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    }),
    subscribeTeam: vi.fn(() => vi.fn()),
    emit(frame: unknown) {
      for (const fn of [...listeners]) fn(frame)
    },
    listeners,
  }
  const api = {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
  }
  return { hub, api }
})

vi.mock('../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))
vi.mock('../hooks/useApi', () => ({ api: mocks.api }))

import { TeamPage } from './TeamPage'

function session(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    createdAt: 1,
    lastActivityAt: 1,
    subscribers: 0,
    messageCount: 0,
    running: true,
    terminated: false,
    working: false,
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

const EMPTY: TeamSnapshot = { rootId: 'lead-1', rev: 0, enabled: false, writeScopesMode: 'advisory', tasks: [], messages: [] }

beforeEach(() => {
  mocks.hub.listeners.clear()
  mocks.hub.addListener.mockClear()
  mocks.hub.subscribeTeam.mockClear()
  mocks.api.get.mockReset()
  mocks.api.post.mockReset()
  mocks.api.patch.mockReset()
})

describe('TeamPage', () => {
  it('loads the snapshot, toggles Team mode, and renders tasks/messages from the response', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: false },
    })
    mocks.api.get.mockResolvedValue(EMPTY)
    mocks.api.post.mockResolvedValue({
      session: { ...lead, team: { ...lead.team!, enabled: true } },
      team: {
        rootId: 'lead-1',
        rev: 1,
        enabled: true,
        writeScopesMode: 'advisory',
        tasks: [{
          id: 'task-1', subject: 'Audit parser', description: '', status: 'in_progress',
          owner: 'worker', createdBy: 'lead', blockedBy: [], writeScopes: [],
          createdAt: 1, updatedAt: 1, revision: 2,
        }],
        messages: [{
          seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'Please audit',
          createdAt: 1, delivered: true,
        }],
      } satisfies TeamSnapshot,
    })

    render(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(mocks.api.get).toHaveBeenCalledWith('/sessions/lead-1/team')
    expect(mocks.hub.subscribeTeam).toHaveBeenCalledWith('lead-1')

    fireEvent.click(screen.getByRole('button', { name: 'Enable Team mode' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/sessions/lead-1/team-mode', { enabled: true }))
    expect(await screen.findByRole('button', { name: 'Disable Team mode' })).toBeTruthy()
    expect(screen.getByText('Audit parser')).toBeTruthy()
    expect(screen.getByText('task-1 · in progress · owner worker')).toBeTruthy()
    expect(screen.getByText('Please audit')).toBeTruthy()
    expect(screen.getByText('lead → worker')).toBeTruthy()
  })

  it('joins the member roster from sessions, shows live status, and opens a member', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      working: true,
      pendingPermissionCount: 2,
      worktree: { mainRepoPath: '/repo', branch: 'crw/abc12345', baseSha: 'deadbeef', path: '/wt/worker' },
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 3 })
    const onSelectSession = vi.fn()
    render(<TeamPage session={lead} sessions={[lead, worker]} onSelectSession={onSelectSession} />)

    expect(await screen.findByRole('button', { name: 'Open worker' })).toBeTruthy()
    const workerRow = screen.getByRole('button', { name: 'Open worker' })
    expect(workerRow.textContent).toContain('member · Working on a turn')
    expect(workerRow.textContent).toContain('branch crw/abc12345')
    expect(workerRow.querySelector('.session-item-perm-badge')?.textContent).toBe('2')
    expect(workerRow.querySelector('.session-item-perm-badge')?.getAttribute('aria-label')).toBe('2 approvals pending')
    fireEvent.click(workerRow)
    expect(onSelectSession).toHaveBeenCalledWith('member-1')
  })

  it('shows Back to lead for a member session, hides the toggle, and applies live team-snapshot frames', async () => {
    const lead = session({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    const onSelectSession = vi.fn()
    render(<TeamPage session={worker} sessions={[lead, worker]} onSelectSession={onSelectSession} />)

    expect(await screen.findByText('Viewing as teammate “worker”.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Disable Team mode' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to lead' }))
    expect(onSelectSession).toHaveBeenCalledWith('lead-1')
    expect(mocks.hub.subscribeTeam).toHaveBeenCalledWith('lead-1')
    expect(mocks.api.get).toHaveBeenCalledWith('/sessions/member-1/team')

    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        rootId: 'lead-1',
        rev: 2,
        enabled: true,
        tasks: [{
          id: 'task-7', subject: 'Live task', description: '', status: 'pending', createdBy: 'lead',
          blockedBy: ['task-6'], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        }],
        messages: [{
          seq: 2, kind: 'notice', from: 'worker', to: 'lead', text: 'Finished', createdAt: 2, delivered: false, error: 'sleeping',
        }],
      })
    })
    expect(await screen.findByText('Live task')).toBeTruthy()
    expect(screen.getByText('task-7 · pending · 1 dependency')).toBeTruthy()
    expect(screen.getByText('Finished')).toBeTruthy()
    expect(screen.getByText('Delivery failed: sleeping')).toBeTruthy()
  })

  it('surfaces a corrupt store failure and blocks enabling', async () => {
    const lead = session({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: false },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, failure: 'team store has an invalid schema' })
    render(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByText('Team store error: team store has an invalid schema')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Enable Team mode' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('still allows disabling Team mode when the store is corrupt', async () => {
    const lead = session({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const failure = 'team store has an invalid schema'
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, failure })
    mocks.api.post.mockResolvedValue({
      session: { ...lead, team: { ...lead.team!, enabled: false } },
      team: { ...EMPTY, enabled: false, failure },
    })
    render(<TeamPage session={lead} sessions={[lead]} />)
    const disable = await screen.findByRole('button', { name: 'Disable Team mode' }) as HTMLButtonElement
    expect(disable.disabled).toBe(false)
    fireEvent.click(disable)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/sessions/lead-1/team-mode', { enabled: false }))
    const enable = await screen.findByRole('button', { name: 'Enable Team mode' }) as HTMLButtonElement
    expect(enable.disabled).toBe(true)
  })

  it('shows toggle failure text when the POST rejects', async () => {
    const lead = session({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: false },
    })
    mocks.api.get.mockResolvedValue(EMPTY)
    mocks.api.post.mockRejectedValue(new Error('nope'))
    render(<TeamPage session={lead} sessions={[lead]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Enable Team mode' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Failed to update Team mode: nope')
  })

  it('keeps a newer live snapshot over a slower REST seed and lets failure snapshots win', async () => {
    const lead = session({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    let resolveGet!: (value: TeamSnapshot) => void
    mocks.api.get.mockReturnValue(new Promise<TeamSnapshot>((resolve) => { resolveGet = resolve }))
    render(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByText('Loading team…')).toBeTruthy()

    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        rootId: 'lead-1',
        rev: 5,
        enabled: true,
        writeScopesMode: 'advisory',
        tasks: [{
          id: 'task-5', subject: 'Live task', description: '', status: 'pending', createdBy: 'lead',
          blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        }],
        messages: [],
      })
    })
    expect(await screen.findByText('Live task')).toBeTruthy()

    await act(async () => {
      resolveGet({
        rootId: 'lead-1',
        rev: 2,
        enabled: true,
        writeScopesMode: 'advisory',
        tasks: [{
          id: 'task-2', subject: 'Stale task', description: '', status: 'pending', createdBy: 'lead',
          blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
        }],
        messages: [],
      })
    })
    expect(screen.queryByText('Stale task')).toBeNull()
    expect(screen.getByText('Live task')).toBeTruthy()

    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot', rootId: 'lead-1', rev: 0, enabled: true, writeScopesMode: 'advisory', tasks: [], messages: [],
        failure: 'team store has an invalid schema',
      })
    })
    expect(await screen.findByText('Team store error: team store has an invalid schema')).toBeTruthy()
  })

  it('creates a task from the Team page as the lead', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    const createdTask = {
      id: 'task-1', subject: 'Audit parser', description: '', status: 'pending' as const, owner: 'lead',
      createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockResolvedValue({ task: createdTask, team: { ...initial, rev: 2, tasks: [createdTask] } })
    render(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Audit parser' } })
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'lead' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks',
      expect.objectContaining({ subject: 'Audit parser', owner: 'lead' }),
    ))
    expect(await screen.findByText('Audit parser')).toBeTruthy()
  })

  it('edits a task and completes it with CAS revisions', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Old', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    render(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'New' } })
    mocks.api.patch.mockResolvedValueOnce({
      task: { ...task, subject: 'New', revision: 2 },
      team: { ...initial, rev: 2, tasks: [{ ...task, subject: 'New', revision: 2 }] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      expect.objectContaining({ action: 'edit', subject: 'New', description: '', writeScopes: [], expectedRevision: 1 }),
    ))
    expect(await screen.findByText('New')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    mocks.api.patch.mockResolvedValueOnce({
      task: { ...task, subject: 'New', status: 'completed', revision: 3 },
      team: { ...initial, rev: 3, tasks: [{ ...task, subject: 'New', status: 'completed', revision: 3 }] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Complete' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenLastCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'complete', expectedRevision: 2 },
    ))
    expect(await screen.findByText('task-1 · completed')).toBeTruthy()
  })

  it('requires a second click before deleting a task', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Doomed', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValue({
      task: { ...task, deletedAt: 2 },
      team: { ...initial, rev: 2, tasks: [] },
    })
    render(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(mocks.api.patch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'delete', expectedRevision: 1 },
    ))
  })

  it('sends a message to a chosen target from the Team page', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    const msg = {
      seq: 1, kind: 'message' as const, from: 'lead', to: 'worker', text: 'Please start', createdAt: 1, delivered: true,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockResolvedValue({ message: msg, team: { ...initial, rev: 2, messages: [msg] } })
    render(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.change(await screen.findByLabelText('Send to'), { target: { value: 'worker' } })
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Please start' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      { to: 'worker', text: 'Please start' },
    ))
    expect(await screen.findByText('Please start')).toBeTruthy()
  })

  it('shows a localized stale-revision error and refreshes the snapshot', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Race', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    render(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    mocks.api.patch.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'TEAM_TASK_STALE_REVISION', status: 409 }))
    fireEvent.click(screen.getByRole('button', { name: 'Complete' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'This task changed elsewhere. Your change was not applied; the board was refreshed.',
    )
    expect(mocks.api.get.mock.calls.length).toBeGreaterThan(1)
  })

  it('toggles writeScopes enforcement through the team settings route', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 2 })
    mocks.api.patch.mockResolvedValue({
      team: { ...EMPTY, enabled: true, rev: 3, writeScopesMode: 'enforced' },
    })
    render(<TeamPage session={lead} sessions={[lead]} />)

    const checkbox = await screen.findByRole('checkbox', { name: 'Enforce writeScopes for teammates' })
    expect((checkbox as HTMLInputElement).checked).toBe(false)
    fireEvent.click(checkbox)
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/settings',
      { writeScopesMode: 'enforced' },
    ))
    await waitFor(() => expect(
      (screen.getByRole('checkbox', { name: 'Enforce writeScopes for teammates' }) as HTMLInputElement).checked,
    ).toBe(true))
  })

  it('keeps Team page writes read-only when Team mode is off or the store is corrupt', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: false },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: false })
    const { unmount } = render(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New task' })).toBeNull()
    expect(screen.queryByLabelText('Message')).toBeNull()
    unmount()

    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, failure: 'team store has an invalid schema' })
    render(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByText('Team store error: team store has an invalid schema')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New task' })).toBeNull()
  })
})