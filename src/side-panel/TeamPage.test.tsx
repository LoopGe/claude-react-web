import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { TeamSnapshot } from '../../shared/team'
import type { SessionStats } from '../../shared/session-stats'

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
    delete: vi.fn(),
  }
  return { hub, api }
})

const configHooks = vi.hoisted(() => ({
  modelOptions: {
    models: [
      { id: 'm-lead' },
      { id: 'm-strong', displayName: 'Strong' },
      { id: 'm-cheap' },
    ],
    recents: [],
    defaultModel: 'm-lead',
    modelCapabilities: {
      'm-lead': { reasoningEfforts: { low: 'low', high: 'high' } },
      'm-strong': { reasoningEfforts: { high: 'high', max: 'max' } },
      'm-cheap': { reasoningEfforts: { low: 'low', medium: 'medium' } },
    },
  },
  agents: [] as Array<{
    name: string
    enabled: boolean
    description: string
    model?: string
    effort?: string | number
  }>,
}))

vi.mock('../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))
vi.mock('../hooks/useApi', () => ({ api: mocks.api }))
vi.mock('../hooks/useModelOptions', () => ({ useModelOptions: () => configHooks.modelOptions }))
vi.mock('../hooks/useAgentDefinitions', () => ({
  useAgentDefinitions: () => ({
    agents: configHooks.agents,
    error: null,
    refresh: vi.fn(),
    toggleEnabled: vi.fn(),
    remove: vi.fn(),
  }),
}))

import { TeamPage } from './TeamPage'

function renderPage(ui: Parameters<typeof render>[0]) {
  return render(<ToastProvider>{ui}</ToastProvider>)
}
import { ToastProvider } from '../components/ToastProvider'
import { TeamAttentionProvider } from '../team/team-attention'
import { TEAM_LAST_READ_SEQ_KEY } from '../constants/storageKeys'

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

const EMPTY: TeamSnapshot = {
  rootId: 'lead-1', rev: 0, enabled: false, writeScopesMode: 'advisory',
  autoClaim: false, staleReminders: false, tasks: [], messages: [],
}

beforeEach(() => {
  mocks.hub.listeners.clear()
  mocks.hub.addListener.mockClear()
  mocks.hub.subscribeTeam.mockClear()
  mocks.api.get.mockReset()
  mocks.api.post.mockReset()
  mocks.api.patch.mockReset()
  mocks.api.delete.mockReset()
  configHooks.agents = []
  localStorage.clear()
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
        autoClaim: false,
        staleReminders: false,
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

    renderPage(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(mocks.api.get).toHaveBeenCalledWith('/sessions/lead-1/team')
    expect(mocks.hub.subscribeTeam).toHaveBeenCalledWith('lead-1')

    fireEvent.click(screen.getByRole('button', { name: 'Enable Team mode' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/sessions/lead-1/team-mode', { enabled: true }))
    expect(await screen.findByRole('button', { name: 'Disable Team mode' })).toBeTruthy()
    expect(screen.getByText('Audit parser')).toBeTruthy()
    const taskRow = screen.getByText('Audit parser').closest('li')!
    expect(taskRow.textContent).toContain('worker')
    expect(taskRow.textContent).not.toContain('task-1 ·')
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
    mocks.api.get.mockImplementation(async (url: string) => {
      if (url === '/sessions/lead-1/team/worktrees') {
        return {
          target: { sessionId: 'lead-1', cwd: '/repo', branch: 'main', headSha: 'abcdef1234567', dirty: false },
          worktrees: [{
            memberId: 'member-1', name: 'worker', branch: 'crw/abc12345', path: '/wt/worker',
            baseSha: 'deadbeef', headSha: '1234567890abcdef', ahead: 2, behind: 0, merged: false,
            available: true, known: true, worktreeExists: true, dirty: null,
            diff: { files: 2, insertions: 10, deletions: 3 },
            files: [], filesTruncated: false, conflicts: null, busy: true,
          }],
        }
      }
      return { ...EMPTY, enabled: true, rev: 3 }
    })
    const onSelectSession = vi.fn()
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} onSelectSession={onSelectSession} />)

    expect(await screen.findByRole('button', { name: 'Open worker' })).toBeTruthy()
    const workerRow = screen.getByRole('button', { name: 'Open worker' })
    expect(workerRow.textContent).toContain('Working')
    expect(workerRow.querySelector('.session-status-dot')?.className).toContain('status-working')
    expect(workerRow.textContent).toContain('branch crw/abc12345')
    expect(workerRow.querySelector('.session-item-perm-badge')?.textContent).toBe('2')
    expect(workerRow.querySelector('.session-item-perm-badge')?.getAttribute('aria-label')).toBe('2 approvals pending')
    fireEvent.click(workerRow)
    expect(onSelectSession).toHaveBeenCalledWith('member-1')
    // The worktree delivery card mounts between the members and tasks cards.
    expect(await screen.findByRole('heading', { name: 'Worktrees' })).toBeTruthy()
    expect(mocks.api.get).toHaveBeenCalledWith('/sessions/lead-1/team/worktrees')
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
    renderPage(<TeamPage session={worker} sessions={[lead, worker]} onSelectSession={onSelectSession} />)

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
        writeScopesMode: 'advisory',
        autoClaim: false,
        staleReminders: false,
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
    const blockedRow = screen.getByText('Live task').closest('li')!
    expect(blockedRow.textContent).toContain('Unassigned')
    expect(blockedRow.textContent).toContain('waiting task-6')
    expect(screen.getByText('Finished')).toBeTruthy()
    expect(screen.getByText('Delivery failed: sleeping')).toBeTruthy()
  })

  it('surfaces a corrupt store failure and blocks enabling', async () => {
    const lead = session({
      id: 'lead-1',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: false },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, failure: 'team store has an invalid schema' })
    renderPage(<TeamPage session={lead} sessions={[lead]} />)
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
    renderPage(<TeamPage session={lead} sessions={[lead]} />)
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
    renderPage(<TeamPage session={lead} sessions={[lead]} />)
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
    renderPage(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByText('Loading team…')).toBeTruthy()

    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        rootId: 'lead-1',
        rev: 5,
        enabled: true,
        writeScopesMode: 'advisory',
        autoClaim: false,
        staleReminders: false,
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
        autoClaim: false,
        staleReminders: false,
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
        kind: 'team-snapshot', rootId: 'lead-1', rev: 0, enabled: true, writeScopesMode: 'advisory',
        autoClaim: false, staleReminders: false, tasks: [], messages: [],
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
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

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
      id: 'task-1', subject: 'Old', description: '', status: 'in_progress' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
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

    mocks.api.patch.mockResolvedValueOnce({
      task: { ...task, subject: 'New', status: 'completed', revision: 3 },
      team: { ...initial, rev: 3, tasks: [{ ...task, subject: 'New', status: 'completed', revision: 3 }] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Complete' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenLastCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'complete', expectedRevision: 2 },
    ))
    fireEvent.click(await screen.findByRole('button', { name: /Completed 1/ }))
    const completedRow = (await screen.findByText('New')).closest('li')!
    expect(completedRow.className).toContain('done')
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
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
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
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.change(await screen.findByLabelText('Send to'), { target: { value: 'worker' } })
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Please start' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      { to: 'worker', text: 'Please start' },
    ))
    expect(await screen.findByText('Please start')).toBeTruthy()
  })

  it('sends steer:true when the steer toggle is checked and resets it after success', async () => {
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
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    const steerToggle = await screen.findByRole('checkbox', { name: 'Steer into current turn' }) as HTMLInputElement
    expect(steerToggle.checked).toBe(false)
    expect(screen.getByText('Inject into a busy teammate’s current turn; normal send queues until the teammate is idle.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Send to'), { target: { value: 'worker' } })
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Please start' } })
    fireEvent.click(steerToggle)
    expect(steerToggle.checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      { to: 'worker', text: 'Please start', steer: true },
    ))
    await waitFor(() => expect(steerToggle.checked).toBe(false))
    expect(await screen.findByText('Please start')).toBeTruthy()
  })

  it('keeps the steer toggle checked when the send fails so a retry keeps steering', async () => {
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
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockRejectedValue(new Error('network down'))
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    const steerToggle = await screen.findByRole('checkbox', { name: 'Steer into current turn' }) as HTMLInputElement
    fireEvent.change(screen.getByLabelText('Send to'), { target: { value: 'worker' } })
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Please steer' } })
    fireEvent.click(steerToggle)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      { to: 'worker', text: 'Please steer', steer: true },
    ))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(steerToggle.checked).toBe(true)
    expect((screen.getByLabelText('Message') as HTMLInputElement).value).toBe('Please steer')
  })

  it('shows a localized stale-revision error and refreshes the snapshot', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Race', description: '', status: 'in_progress' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    mocks.api.patch.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'TEAM_TASK_STALE_REVISION', status: 409 }))
    fireEvent.click(await screen.findByRole('button', { name: 'Complete' }))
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
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    expect(screen.queryByRole('checkbox', { name: 'Enforce writeScopes for teammates' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Team settings' }))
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
    expect(screen.getByText('writeScopes enforced')).toBeTruthy()
  })

  it('keeps Team page writes read-only when Team mode is off or the store is corrupt', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: false },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: false })
    const { unmount } = renderPage(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New task' })).toBeNull()
    expect(screen.queryByLabelText('Message')).toBeNull()
    expect(screen.getAllByText('Team mode is off or the team store is unreadable — the task board and messages are read-only.').length).toBeGreaterThan(0)
    unmount()

    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, failure: 'team store has an invalid schema' })
    renderPage(<TeamPage session={lead} sessions={[lead]} />)
    expect(await screen.findByText('Team store error: team store has an invalid schema')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New task' })).toBeNull()
  })

  it('shows inline task actions and disables claim while blocked by an incomplete dependency', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const tasks = [
      {
        id: 'task-1', subject: 'Prereq', description: '', status: 'in_progress' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 4,
      },
      {
        id: 'task-2', subject: 'Blocked', description: '', status: 'pending' as const,
        createdBy: 'lead', blockedBy: ['task-1'], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, tasks } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    const claim = await screen.findByRole('button', { name: 'Claim' })
    expect((claim as HTMLButtonElement).disabled).toBe(true)
    expect(claim.getAttribute('title')).toBe('Blocked by incomplete dependencies: task-1')
    expect(screen.getByRole('button', { name: 'Complete' })).toBeTruthy()
    // Release lives in the task's ⋯ menu now (primary action stays visible).
    fireEvent.click(screen.getByRole('button', { name: 'Actions for task-1' }))
    expect(await screen.findByRole('menuitem', { name: 'Release' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Cancel task' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy()
  })

  it('filters tasks by status and owner and collapses completed/cancelled tasks', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const tasks = [
      {
        id: 'task-1', subject: 'Doing', description: '', status: 'in_progress' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      },
      {
        id: 'task-2', subject: 'Done', description: '', status: 'completed' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      },
      {
        id: 'task-3', subject: 'Dropped', description: '', status: 'cancelled' as const, owner: 'lead',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      },
      {
        id: 'task-4', subject: 'Queued', description: '', status: 'pending' as const,
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
      },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, tasks } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    expect(await screen.findByText('Doing')).toBeTruthy()
    expect(screen.getByText('Queued')).toBeTruthy()
    expect(screen.queryByText('Done')).toBeNull()
    expect(screen.getByRole('button', { name: 'cancelled 1' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Completed 1 · Cancelled 1/ }))
    expect(await screen.findByText('Done')).toBeTruthy()
    expect(screen.getByText('Dropped')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'cancelled 1' }))
    expect(await screen.findByText('Dropped')).toBeTruthy()
    expect(screen.queryByText('Doing')).toBeNull()

    fireEvent.change(screen.getByLabelText('Filter by owner'), { target: { value: 'none' } })
    expect(await screen.findByText('Queued')).toBeTruthy()
  })

  it('switches the writeScopes field label by enforcement mode', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, writeScopesMode: 'enforced' } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
    expect(screen.getByText('Write scopes (enforced, one per line)')).toBeTruthy()
    expect(screen.queryByText('Write scopes (advisory, one per line)')).toBeNull()
  })

  it('creates a task with an assignment notice by default', async () => {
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
    const created = {
      id: 'task-1', subject: 'Audit', description: '', status: 'pending' as const, owner: 'worker',
      createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/team/tasks')) return { task: created, team: { ...initial, rev: 2, tasks: [created] } }
      if (url.endsWith('/team/messages')) {
        return {
          message: { seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'x', createdAt: 1, delivered: true },
          team: { ...initial, rev: 3, tasks: [created], messages: [] },
        }
      }
      throw new Error(`unexpected ${url}`)
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Audit' } })
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'worker' } })
    const notify = screen.getByRole('checkbox', { name: /Also notify worker/ }) as HTMLInputElement
    expect(notify.checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Create and notify' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      { to: 'worker', text: 'Task “Audit” (task-1) has been assigned to you. Claim it and start working.' },
    ))
    expect(await screen.findByText('Audit')).toBeTruthy()
  })

  it('keeps the created task and warns when the assignment notice fails', async () => {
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
    const created = {
      id: 'task-1', subject: 'Audit', description: '', status: 'pending' as const, owner: 'worker',
      createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/team/tasks')) return { task: created, team: { ...initial, rev: 2, tasks: [created] } }
      throw Object.assign(new Error('worker is asleep'), { code: 'TEAM_TARGET_UNAVAILABLE', status: 409 })
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Audit' } })
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'worker' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create and notify' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Created task-1, but notifying worker failed')
    expect(screen.getByText('Audit')).toBeTruthy()
  })

  it('saves owner changes on Save and notifies the new assignee', async () => {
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
    const task = {
      id: 'task-1', subject: 'Ship', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValueOnce({
      task: { ...task, owner: 'worker', revision: 2 },
      team: { ...initial, rev: 2, tasks: [{ ...task, owner: 'worker', revision: 2 }] },
    })
    mocks.api.post.mockResolvedValue({
      message: { seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'x', createdAt: 1, delivered: true },
      team: { ...initial, rev: 3, tasks: [{ ...task, owner: 'worker', revision: 2 }], messages: [] },
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'worker' } })
    expect(screen.getByRole('checkbox', { name: /Notify worker after saving/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'edit', owner: 'worker', expectedRevision: 1 },
    ))
    expect(mocks.api.patch).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      { to: 'worker', text: 'Task “Ship” (task-1) has been assigned to you. Claim it and start working.' },
    ))
  })

  it('edits dependencies and owner together in one atomic PATCH', async () => {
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
    const prereq = {
      id: 'task-1', subject: 'Prereq', description: '', status: 'completed' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const task = {
      id: 'task-2', subject: 'Dependent', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const edited = { ...task, blockedBy: ['task-1'], owner: 'worker', revision: 2 }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [prereq, task] }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValueOnce({
      task: edited,
      team: { ...initial, rev: 2, tasks: [prereq, edited] },
    })
    mocks.api.post.mockResolvedValue({
      message: { seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'x', createdAt: 1, delivered: true },
      team: { ...initial, rev: 3, tasks: [prereq, edited], messages: [] },
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-2' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /task-1 · Prereq/ }))
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'worker' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-2',
      { action: 'edit', blockedBy: ['task-1'], owner: 'worker', expectedRevision: 1 },
    ))
    expect(mocks.api.patch).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      expect.objectContaining({ to: 'worker' }),
    ))
  })

  it('omits owner from the edit PATCH and skips the assignment notice when the owner is unchanged', async () => {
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
    const task = {
      id: 'task-1', subject: 'Old', description: '', status: 'in_progress' as const, owner: 'worker', createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const edited = { ...task, subject: 'New', revision: 2 }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValueOnce({ task: edited, team: { ...initial, rev: 2, tasks: [edited] } })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    expect(screen.queryByRole('checkbox', { name: /Notify worker after saving/ })).toBeNull()
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'edit', subject: 'New', description: '', writeScopes: [], expectedRevision: 1 },
    ))
    expect(mocks.api.patch).toHaveBeenCalledTimes(1)
    expect(mocks.api.post).not.toHaveBeenCalled()
  })

  it('keeps the editor open and skips the notice when the edit PATCH fails', async () => {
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
    const task = {
      id: 'task-1', subject: 'Ship', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockRejectedValueOnce(Object.assign(new Error('stale'), {
      code: 'TEAM_TASK_STALE_REVISION',
      status: 409,
    }))
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'worker' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'This task changed elsewhere. Your change was not applied; the board was refreshed.',
    )
    // The editor stays open and no assignment notice is sent.
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('Ship')
    expect(mocks.api.post).not.toHaveBeenCalled()
  })

  it('stops a working teammate and lists the sleep hint through the member menu', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      working: true,
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 } satisfies TeamSnapshot)
    mocks.api.post.mockResolvedValue({ ok: true })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    const sleep = await screen.findByRole('menuitem', { name: /Sleep/ })
    expect((sleep as HTMLButtonElement).disabled).toBe(true)
    expect(sleep.textContent).toContain('Stop the current turn first')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop current turn' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/sessions/member-1/interrupt'))
  })

  it('sleeps an idle teammate and wakes a dormant one', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const idle = session({
      id: 'member-1',
      title: 'worker',
      running: true,
      working: false,
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 } satisfies TeamSnapshot)
    mocks.api.post.mockResolvedValue({})
    const { unmount } = renderPage(<TeamPage session={lead} sessions={[lead, idle]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sleep' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/sessions/member-1/sleep'))
    unmount()

    const dormant = session({
      id: 'member-2',
      title: 'sleeper',
      running: false,
      slept: true,
      team: { rootId: 'lead-1', name: 'sleeper', parentId: 'lead-1', role: 'member', enabled: true },
    })
    renderPage(<TeamPage session={lead} sessions={[lead, dormant]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for sleeper' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Wake/ }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/sessions/member-2/resume', {}))
  })

  it('renames a teammate with inline validation and calls the rename route', async () => {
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
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValue({
      session: { ...worker, title: 'renamed', team: { ...worker.team!, name: 'renamed' } },
      team: { ...initial, rev: 2 },
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const input = await screen.findByLabelText('Teammate name')
    fireEvent.change(input, { target: { value: 'Bad Name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Names must start with a lowercase letter and use only lowercase letters, digits and “-” (max 32; not “lead”).',
    )
    expect(mocks.api.patch).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1',
      { name: 'renamed' },
    ))
  })

  it('removes a teammate after a two-step menu confirmation', async () => {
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
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 } satisfies TeamSnapshot)
    mocks.api.delete.mockResolvedValue({})
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove teammate' }))
    expect(mocks.api.delete).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm remove' }))
    await waitFor(() => expect(mocks.api.delete).toHaveBeenCalledWith('/sessions/member-1'))
  })
  it('marks unread team messages as read from the Team page', async () => {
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
    const message = {
      seq: 3, kind: 'message' as const, from: 'worker', to: 'lead', text: 'Ready', createdAt: 1, delivered: true,
    }
    const snap: TeamSnapshot = { ...EMPTY, enabled: true, rev: 2, messages: [message] }
    mocks.api.get.mockResolvedValue(snap)
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      renderPage(
        <TeamAttentionProvider sessions={[lead, worker]}>
          <TeamPage session={lead} sessions={[lead, worker]} />
        </TeamAttentionProvider>,
      )
      act(() => {
        mocks.hub.emit({ kind: 'team-snapshot', ...snap })
      })
      const markAll = await screen.findByRole('button', { name: 'Mark all read' })
      expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBeNull()
      fireEvent.click(markAll)
      await waitFor(() => expect(localStorage.getItem(TEAM_LAST_READ_SEQ_KEY)).toBe('{"lead-1":3}'))
      expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull()
    } finally {
      focusSpy.mockRestore()
    }
  })

  it('deletes a task through the ⋯ menu with an inline confirmation', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Doomed', description: '', status: 'in_progress' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValue({
      task: { ...task, deletedAt: 2 },
      team: { ...initial, rev: 2, tasks: [] },
    })
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(mocks.api.patch).not.toHaveBeenCalled()
    expect(await screen.findByText('Delete task-1? This cannot be undone.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete task-1? This cannot be undone.')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'delete', expectedRevision: 1 },
    ))
  })

  it('filters messages, folds long bodies and notices, and renders inline code', async () => {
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
    const at = new Date(2026, 0, 1, 9, 5).getTime()
    const messages = [
      { seq: 1, kind: 'message' as const, from: 'worker', to: 'lead', text: 'Ready with `kernel/src` detail', createdAt: at, delivered: true },
      { seq: 2, kind: 'notice' as const, from: 'worker', to: 'lead', text: `Team notice: ${'n'.repeat(180)}`, createdAt: at, delivered: true },
      { seq: 3, kind: 'message' as const, from: 'lead', to: 'worker', text: `Findings:\n${['one', 'two', 'three', 'four'].join('\n')}`, createdAt: at, delivered: true },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 2, messages } satisfies TeamSnapshot)
    const { container } = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    const code = await screen.findByText('kernel/src')
    expect(code.tagName).toBe('CODE')
    expect(screen.getAllByText('09:05')).toHaveLength(3)
    // Lead-addressed messages (seq1, seq2) have no read watermark here.
    expect(container.querySelectorAll('.team-message-row.unread')).toHaveLength(2)
    expect(container.querySelectorAll('.team-message-unread-dot')).toHaveLength(2)

    const rowCount = () => container.querySelectorAll('.team-message-row').length
    const bodyEls = () => [...container.querySelectorAll('.team-message-text')]
    expect(rowCount()).toBe(3)
    // Rendered newest-first: multi-line message (seq3), notice (seq2), short message (seq1).
    expect(bodyEls()[0].classList.contains('is-clamped')).toBe(true)
    expect(bodyEls()[1].classList.contains('notice')).toBe(true)
    expect(bodyEls()[1].classList.contains('is-clamped')).toBe(true)
    expect(screen.getByRole('button', { name: 'Show' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show all' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    expect(bodyEls()[1].classList.contains('is-clamped')).toBe(false)
    expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(bodyEls()[0].classList.contains('is-clamped')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Notices' }))
    expect(rowCount()).toBe(1)
    expect(container.querySelector('.team-message-kind')?.textContent).toBe('notice')
    fireEvent.click(screen.getByRole('button', { name: 'Messages' }))
    expect(rowCount()).toBe(2)
    // No attention provider in this render: watermark is 0, so both
    // lead-addressed messages (seq1, seq2) count as unread.
    fireEvent.click(screen.getByRole('button', { name: 'Unread' }))
    expect(rowCount()).toBe(2)
  })

  function stats(
    overrides: Partial<Omit<SessionStats, 'usage'>> & { usage?: Partial<SessionStats['usage']> } = {},
  ): SessionStats {
    const { usage, ...rest } = overrides
    return {
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      ...rest,
      usage: {
        uncachedInputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        ...usage,
      },
    }
  }

  it('renders per-member usage and team totals from the session stats route', async () => {
    const now = Date.now()
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      lastActivityAt: now - 5 * 60_000,
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      working: true,
      workingSince: now - 125_000,
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const sleeper = session({
      id: 'member-2',
      title: 'sleeper',
      running: false,
      slept: true,
      phase: 'dormant',
      lastActivityAt: now - 2 * 60 * 60_000,
      team: { rootId: 'lead-1', name: 'sleeper', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const ghost = session({
      id: 'member-3',
      title: 'ghost',
      running: false,
      terminated: true,
      phase: 'terminated',
      lastActivityAt: now - 3 * 60 * 60_000,
      team: { rootId: 'lead-1', name: 'ghost', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const snapshot: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    mocks.api.get.mockImplementation(async (url: string) => {
      if (url === '/sessions/lead-1/team') return snapshot
      if (url === '/sessions/lead-1/stats') {
        return {
          stats: stats({
            turns: 2,
            llmMs: 60_000,
            toolMs: 30_000,
            usage: { uncachedInputTokens: 1_000, cacheReadTokens: 2_000, cacheWriteTokens: 500, outputTokens: 500 },
          }),
        }
      }
      if (url === '/sessions/member-1/stats') {
        return {
          stats: stats({
            turns: 3,
            llmMs: 120_000,
            toolMs: 20_000,
            usage: { uncachedInputTokens: 2_000, cacheReadTokens: 3_000, outputTokens: 1_000 },
          }),
        }
      }
      if (url === '/sessions/member-2/stats') return { stats: null }
      if (url === '/sessions/member-3/stats') throw new Error('not found')
      return { pending: [] }
    })
    const { container } = renderPage(<TeamPage session={lead} sessions={[lead, worker, sleeper, ghost]} />)

    // Worker: 3 turns, 6K billed tokens, 2m20s active (2m LLM + 20s tools); its
    // activity line carries the elapsed working time (~2m5s — read from
    // Date.now() at render, so allow the next whole second).
    expect(await screen.findByText('3 turns · 6K tok · active 2m20s')).toBeTruthy()
    expect(screen.getByText(/^working for 2m[56]s$/)).toBeTruthy()
    // Lead: 2 turns, 4K billed tokens, 1m30s active; activity line: last active 5m ago.
    expect(screen.getByText('2 turns · 4K tok · active 1m30s')).toBeTruthy()
    expect(screen.getByText('last active 5m ago')).toBeTruthy()
    // Dormant/terminated members without a readable log fall back to the muted
    // placeholder: a null response and a rejected route both stay quiet.
    expect(screen.getAllByText('No stats')).toHaveLength(2)
    expect(screen.getByText('last active 2h ago')).toBeTruthy()
    expect(screen.getByText('last active 3h ago')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    // Totals include the lead + all members; unavailable stats are skipped.
    const totals = screen.getByText('4 members · 5 turns · 10K tok · active 3m50s')
    expect(totals.closest('.team-totals')?.getAttribute('title')).toBe('Tokens 10,000 · LLM 3m0s + tools 50s')
    expect(container.querySelectorAll('.team-member-stats')).toHaveLength(4)
  })

  it('shows a per-member composition readout only for fields that differ from the lead', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      permissionMode: 'auto',
      agent: 'scribe',
      effortLevel: 'high',
      effortOptions: [{ id: 'high', name: 'High' }],
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const inheritor = session({
      id: 'member-1',
      title: 'inheritor',
      model: 'm-lead',
      permissionMode: 'auto',
      agent: 'scribe',
      effortLevel: 'high',
      team: { rootId: 'lead-1', name: 'inheritor', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const reviewer = session({
      id: 'member-2',
      title: 'auditor',
      model: 'm-strong',
      permissionMode: 'default',
      agent: 'reviewer',
      effortLevel: 'max',
      effortOptions: [{ id: 'max', name: 'Max' }],
      team: { rootId: 'lead-1', name: 'auditor', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const cleared = session({
      id: 'member-3',
      title: 'plain',
      model: 'm-lead',
      permissionMode: 'auto',
      team: { rootId: 'lead-1', name: 'plain', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const snapshot: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    mocks.api.get.mockImplementation(async (url: string) => {
      if (url === '/sessions/lead-1/team') return snapshot
      if (url.includes('/stats')) return { stats: null }
      return { pending: [] }
    })
    const { container } = renderPage(
      <TeamPage session={lead} sessions={[lead, inheritor, reviewer, cleared]} />,
    )
    await waitFor(() => expect(container.querySelectorAll('.team-member-config')).toHaveLength(2))
    const configs = container.querySelectorAll('.team-member-config')
    // Sorted by member name: auditor, then plain (cleared persona + effort).
    expect(configs[0]!.textContent).toBe('reviewer · m-strong · Always ask · Max')
    expect(configs[0]!.getAttribute('title')).toBe('reviewer · m-strong · Always ask · Max')
    expect(configs[1]!.textContent).toBe('no agent · Default')
    expect(configs[1]!.getAttribute('title')).toBe('no agent · Default')
  })

  it('caches stats, coalesces activity refetches, prunes removed members, and refreshes on rev/focus', async () => {
    const base = Date.now()
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      lastActivityAt: base - 10 * 60_000,
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      lastActivityAt: base - 3 * 60_000,
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const snapshot: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    const calls = new Map<string, number>()
    const hits = (url: string) => {
      calls.set(url, (calls.get(url) ?? 0) + 1)
      return calls.get(url) ?? 0
    }
    mocks.api.get.mockImplementation(async (url: string) => {
      if (url === '/sessions/lead-1/team') return snapshot
      if (url === '/sessions/lead-1/stats') {
        hits(url)
        return { stats: stats({ turns: 1, usage: { outputTokens: 100 } }) }
      }
      if (url === '/sessions/member-1/stats') {
        hits(url)
        return { stats: stats({ turns: 2, usage: { outputTokens: 200 } }) }
      }
      return { pending: [] }
    })
    const wrap = (ui: Parameters<typeof renderPage>[0]) => <ToastProvider>{ui}</ToastProvider>
    const { rerender } = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    expect(await screen.findByText('1 turn · 100 tok · active 0s')).toBeTruthy()
    expect(await screen.findByText('2 turns · 200 tok · active 0s')).toBeTruthy()
    expect(screen.getByText('last active 10m ago')).toBeTruthy()
    expect(screen.getByText('last active 3m ago')).toBeTruthy()
    const hitsOf = (url: string) => calls.get(url) ?? 0
    expect(hitsOf('/sessions/lead-1/stats')).toBe(1)
    expect(hitsOf('/sessions/member-1/stats')).toBe(1)

    // Three rapid activity updates collapse into one debounced refetch for the
    // member that moved; the untouched lead is not refetched.
    for (const bump of [base - 2 * 60_000, base - 60_000, base]) {
      const moved = { ...worker, lastActivityAt: bump }
      rerender(wrap(<TeamPage session={lead} sessions={[lead, moved]} />))
    }
    expect(hitsOf('/sessions/member-1/stats')).toBe(1)
    await waitFor(() => expect(hitsOf('/sessions/member-1/stats')).toBe(2), { timeout: 2000 })
    expect(hitsOf('/sessions/lead-1/stats')).toBe(1)
    expect(await screen.findByText('2 turns · 200 tok · active 0s')).toBeTruthy()
    expect(screen.getByText('last active now')).toBeTruthy()

    // A Team snapshot revision change refreshes every roster member (debounced).
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        rootId: 'lead-1',
        rev: 2,
        enabled: true,
        writeScopesMode: 'advisory',
        autoClaim: false,
        staleReminders: false,
        tasks: [],
        messages: [],
      })
    })
    await waitFor(() => {
      expect(hitsOf('/sessions/lead-1/stats')).toBe(2)
      expect(hitsOf('/sessions/member-1/stats')).toBe(3)
    }, { timeout: 2000 })

    // Window focus triggers one debounced refresh of the visible roster.
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => {
      expect(hitsOf('/sessions/lead-1/stats')).toBe(3)
      expect(hitsOf('/sessions/member-1/stats')).toBe(4)
    }, { timeout: 2000 })

    // Removing a member drops its cached stats; re-adding fetches fresh.
    const moved = { ...worker, lastActivityAt: base }
    rerender(wrap(<TeamPage session={lead} sessions={[lead]} />))
    expect(screen.queryByText('2 turns · 200 tok · active 0s')).toBeNull()
    expect(screen.queryByText('last active now')).toBeNull()
    expect(screen.getByText('1 member · 1 turn · 100 tok · active 0s')).toBeTruthy()
    rerender(wrap(<TeamPage session={lead} sessions={[lead, moved]} />))
    await waitFor(() => expect(hitsOf('/sessions/member-1/stats')).toBe(5), { timeout: 2000 })
    expect(await screen.findByText('2 turns · 200 tok · active 0s')).toBeTruthy()
  })

  it('shows pending_review cadence in filters and actions and hides verify controls in the member view', async () => {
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
    const queued = {
      id: 'task-0', subject: 'Queued', description: '', status: 'pending' as const, createdBy: 'lead',
      blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 1,
    }
    const review = {
      id: 'task-1', subject: 'Review me', description: '', status: 'pending_review' as const, owner: 'worker',
      createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 3,
    }
    const snap: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [queued, review] }
    mocks.api.get.mockResolvedValue(snap)
    const { unmount } = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    const reviewRow = (await screen.findByText('Review me')).closest('li')!
    expect(reviewRow.textContent).toContain('worker')
    expect(reviewRow.textContent).toContain('pending review')
    // A task awaiting review opens expanded by default, so its verify actions show.
    expect(reviewRow.className).toContain('expanded')
    expect(screen.getByText('Queued')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'pending review 1' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'pending review 1' }))
    expect(screen.queryByText('Queued')).toBeNull()
    expect(screen.getByText('Review me')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeTruthy()
    // pending_review cannot be claimed or completed; edit/cancel/delete stay.
    expect(screen.queryByRole('button', { name: 'Claim' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Complete' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'All 2' }))
    expect(await screen.findByText('Queued')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for task-1' }))
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Cancel task' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Release' })).toBeNull()
    // Edit stays available, but reassigning a pending-review task is locked.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    const ownerSelect = screen.getByLabelText('Owner') as HTMLSelectElement
    expect(ownerSelect.disabled).toBe(true)
    expect(ownerSelect.getAttribute('title')).toBe('A task waiting for review cannot be reassigned.')
    expect(screen.getByRole('button', { name: 'Cancel task' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy()
    unmount()

    renderPage(<TeamPage session={worker} sessions={[lead, worker]} />)
    expect(await screen.findByText('Viewing as teammate “worker”.')).toBeTruthy()
    const memberReviewRow = screen.getByText('Review me').closest('li')!
    expect(memberReviewRow.textContent).toContain('worker')
    expect(memberReviewRow.textContent).toContain('pending review')
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Request changes' })).toBeNull()
  })

  it('creates and edits acceptance criteria and saves a combined edit atomically', async () => {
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
    const created = {
      id: 'task-1', subject: 'Ship it', description: '', status: 'pending' as const, owner: 'lead',
      createdBy: 'lead', blockedBy: [], writeScopes: [], acceptanceCriteria: ['Tests pass', 'No regressions'],
      createdAt: 1, updatedAt: 1, revision: 1,
    }
    const edited = {
      ...created,
      subject: 'Ship it now',
      acceptanceCriteria: ['Tests pass', 'Docs updated'],
      owner: 'worker',
      revision: 2,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/team/tasks')) return { task: created, team: { ...initial, rev: 2, tasks: [created] } }
      if (url.endsWith('/team/messages')) {
        return {
          message: { seq: 1, kind: 'message', from: 'lead', to: 'worker', text: 'x', createdAt: 1, delivered: true },
          team: { ...initial, rev: 3, tasks: [edited], messages: [] },
        }
      }
      throw new Error(`unexpected ${url}`)
    })
    mocks.api.patch.mockResolvedValueOnce({ task: edited, team: { ...initial, rev: 3, tasks: [edited] } })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'New task' }))
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Ship it' } })
    fireEvent.change(screen.getByLabelText('Acceptance criteria'), { target: { value: 'Tests pass\nNo regressions' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks',
      expect.objectContaining({ subject: 'Ship it', acceptanceCriteria: ['Tests pass', 'No regressions'] }),
    ))
    expect(await screen.findByText('Tests pass')).toBeTruthy()
    expect(screen.getByText('No regressions')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for task-1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    const criteriaInput = screen.getByLabelText('Acceptance criteria') as HTMLTextAreaElement
    expect(criteriaInput.value).toBe('Tests pass\nNo regressions')
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Ship it now' } })
    fireEvent.change(criteriaInput, { target: { value: 'Tests pass\nDocs updated' } })
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: 'worker' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    // Subject + acceptance criteria + owner travel in ONE atomic edit PATCH.
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      {
        action: 'edit',
        subject: 'Ship it now',
        description: '',
        writeScopes: [],
        acceptanceCriteria: ['Tests pass', 'Docs updated'],
        owner: 'worker',
        expectedRevision: 1,
      },
    ))
    expect(mocks.api.patch).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Docs updated')).toBeTruthy()
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/messages',
      expect.objectContaining({ to: 'worker' }),
    ))
  })

  it('renders structured report outcome, summary, evidence, blocker and question', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const at = Date.now() - 5 * 60_000
    const tasks = [
      {
        id: 'task-1', subject: 'Parser fix', description: '', status: 'pending_review' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], acceptanceCriteria: ['Tests pass'],
        createdAt: 1, updatedAt: 1, revision: 2,
        report: {
          outcome: 'done' as const,
          summary: 'Fixed the parser edge case.',
          evidence: {
            files: ['src/parser.ts', 'src/parser.test.ts'],
            tests: [{ command: 'npm test', ok: true }, { command: 'npm run lint', ok: false }],
            commit: 'abc1234',
            branch: 'crw/fix-parser',
          },
          by: 'worker',
          at,
        },
      },
      {
        id: 'task-2', subject: 'Blocked job', description: '', status: 'in_progress' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 2,
        report: { outcome: 'blocked' as const, summary: 'Need a token.', blocker: 'Missing API key', by: 'worker', at },
      },
      {
        id: 'task-3', subject: 'Open question', description: '', status: 'in_progress' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 2,
        report: { outcome: 'question' as const, summary: 'Which endpoint?', question: 'Use v1 or v2?', by: 'worker', at },
      },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, tasks } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    expect(await screen.findByText('Fixed the parser edge case.')).toBeTruthy()
    expect(screen.getAllByText('Report')).toHaveLength(3)
    expect(screen.getByText('done')).toBeTruthy()
    expect(screen.getByText('blocked')).toBeTruthy()
    expect(screen.getByText('question')).toBeTruthy()
    expect(screen.getAllByText('reported by worker · 5m ago')).toHaveLength(3)
    expect(screen.getByText('src/parser.ts')).toBeTruthy()
    expect(screen.getByText('src/parser.test.ts')).toBeTruthy()
    const passed = screen.getByText('npm test')
    expect(passed.tagName).toBe('CODE')
    expect(passed.closest('li')?.getAttribute('title')).toBe('passed')
    const failed = screen.getByText('npm run lint')
    expect(failed.closest('li')?.getAttribute('title')).toBe('failed')
    expect(screen.getByText('✓')).toBeTruthy()
    expect(screen.getByText('✗')).toBeTruthy()
    expect(screen.getByText('abc1234')).toBeTruthy()
    expect(screen.getByText('crw/fix-parser')).toBeTruthy()
    expect(screen.getByText('Blocker')).toBeTruthy()
    expect(screen.getByText('Missing API key')).toBeTruthy()
    expect(screen.getByText('Question')).toBeTruthy()
    expect(screen.getByText('Use v1 or v2?')).toBeTruthy()
    expect(screen.getAllByText('Acceptance criteria')).toHaveLength(1)
  })

  it('renders accepted and changes-requested verification records', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const at = Date.now() - 2 * 60_000
    const tasks = [
      {
        id: 'task-1', subject: 'Accepted work', description: '', status: 'completed' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 3,
        verification: { decision: 'accepted' as const, by: 'lead', at },
      },
      {
        id: 'task-2', subject: 'Rework', description: '', status: 'in_progress' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 4,
        verification: { decision: 'changes_requested' as const, feedback: 'Add edge-case tests', by: 'lead', at },
      },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, tasks } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    expect(await screen.findByText('Rework')).toBeTruthy()
    expect(screen.getByText('Changes requested')).toBeTruthy()
    expect(screen.getByText('Add edge-case tests')).toBeTruthy()
    expect(screen.getByText('verified by lead · 2m ago')).toBeTruthy()
    expect(screen.queryByText('Accepted work')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Completed 1/ }))
    expect(await screen.findByText('Accepted work')).toBeTruthy()
    expect(screen.getByText('Accepted')).toBeTruthy()
    expect(screen.getAllByText('Verification')).toHaveLength(2)
    expect(screen.getAllByText('verified by lead · 2m ago')).toHaveLength(2)
  })

  it('accepts a pending-review task with CAS from the lead view', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Review me', description: '', status: 'pending_review' as const, owner: 'worker',
      createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 3,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    const accepted = {
      ...task, status: 'completed' as const, revision: 4,
      verification: { decision: 'accepted' as const, by: 'lead', at: Date.now() },
    }
    mocks.api.patch.mockResolvedValue({ task: accepted, team: { ...initial, rev: 2, tasks: [accepted] } })
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'accept', expectedRevision: 3 },
    ))
    expect(await screen.findByRole('button', { name: /Completed 1/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    // The accepted task moves to the collapsed completed group with its verdict.
    expect(screen.queryByText('Accepted')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Completed 1/ }))
    expect(await screen.findByText('Accepted')).toBeTruthy()
  })

  it('requires non-empty feedback to request changes and cancels cleanly', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const task = {
      id: 'task-1', subject: 'Review me', description: '', status: 'pending_review' as const, owner: 'worker',
      createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: 1, updatedAt: 1, revision: 3,
    }
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1, tasks: [task] }
    mocks.api.get.mockResolvedValue(initial)
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Request changes' }))
    const feedback = await screen.findByLabelText('Feedback') as HTMLTextAreaElement
    expect(feedback.getAttribute('placeholder')).toBe('Tell the teammate what needs to change (required)')
    const send = screen.getByRole('button', { name: 'Send feedback' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(feedback, { target: { value: '   ' } })
    expect(send.disabled).toBe(true)
    fireEvent.change(feedback, { target: { value: 'Fix the failing test' } })
    expect(send.disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Feedback')).toBeNull()
    expect(mocks.api.patch).not.toHaveBeenCalled()

    const reworked = {
      ...task, status: 'in_progress' as const, revision: 4,
      verification: { decision: 'changes_requested' as const, feedback: 'Fix the failing test', by: 'lead', at: Date.now() },
    }
    mocks.api.patch.mockResolvedValueOnce({ task: reworked, team: { ...initial, rev: 2, tasks: [reworked] } })
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }))
    fireEvent.change(await screen.findByLabelText('Feedback'), { target: { value: 'Fix the failing test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/tasks/task-1',
      { action: 'request_changes', feedback: 'Fix the failing test', expectedRevision: 3 },
    ))
    expect(await screen.findByText('Changes requested')).toBeTruthy()
    expect(screen.getByText('Fix the failing test')).toBeTruthy()
    expect(screen.queryByLabelText('Feedback')).toBeNull()
  })

  it('shows pending and approved shutdown badges from the latest active request and ignores rejected ones', async () => {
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
    const closer = session({
      id: 'member-2',
      title: 'closer',
      team: { rootId: 'lead-1', name: 'closer', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const stayed = session({
      id: 'member-3',
      title: 'stayed',
      team: { rootId: 'lead-1', name: 'stayed', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const snap: TeamSnapshot = {
      ...EMPTY,
      enabled: true,
      rev: 2,
      shutdownRequests: [
        { id: 'shutdown-aaaaaaaa', memberId: 'member-1', memberName: 'worker', state: 'pending', reason: 'Old reason', requestedAt: 1 },
        { id: 'shutdown-bbbbbbbb', memberId: 'member-1', memberName: 'worker', state: 'pending', reason: 'Wrap up docs', requestedAt: 5 },
        { id: 'shutdown-cccccccc', memberId: 'member-2', memberName: 'closer', state: 'approved', reason: 'Done', requestedAt: 2, respondedAt: 3 },
        { id: 'shutdown-dddddddd', memberId: 'member-3', memberName: 'stayed', state: 'rejected', reason: 'x', responseReason: 'Still needed', requestedAt: 4, respondedAt: 6 },
      ],
    }
    mocks.api.get.mockResolvedValue(snap)
    renderPage(<TeamPage session={lead} sessions={[lead, worker, closer, stayed]} />)

    const requested = await screen.findByText('shutdown requested')
    expect(requested.getAttribute('title')).toBe('Wrap up docs')
    expect(requested.closest('li')?.textContent).toContain('worker')
    const approved = screen.getByText('shutdown approved')
    expect(approved.closest('li')?.textContent).toContain('closer')
    const stayedRow = screen.getByRole('button', { name: 'Open stayed' }).closest('li')!
    expect(stayedRow.querySelector('.team-shutdown-badge')).toBeNull()
  })

  it('requests shutdown from the member menu with an optional reason and allows re-requesting', async () => {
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
    const firstRequest = {
      id: 'shutdown-aaaaaaaa', memberId: 'member-1', memberName: 'worker', state: 'pending' as const, requestedAt: 10,
    }
    const secondRequest = { ...firstRequest, id: 'shutdown-bbbbbbbb', reason: 'Wrap up', requestedAt: 20 }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post
      .mockResolvedValueOnce({ request: firstRequest, team: { ...initial, rev: 2, shutdownRequests: [firstRequest] } })
      .mockResolvedValueOnce({ request: secondRequest, team: { ...initial, rev: 3, shutdownRequests: [secondRequest] } })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request shutdown' }))
    const reasonInput = await screen.findByLabelText('Reason (optional)')
    expect(reasonInput.getAttribute('placeholder')).toBe('Tell the teammate why you are wrapping up (optional)')
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenNthCalledWith(
      1,
      '/sessions/lead-1/team/members/member-1/shutdown-request',
      {},
    ))
    expect(await screen.findByText('shutdown requested')).toBeTruthy()
    expect(screen.queryByLabelText('Reason (optional)')).toBeNull()

    // A pending request can be re-requested with a reason; whitespace is trimmed.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request shutdown' }))
    fireEvent.change(await screen.findByLabelText('Reason (optional)'), { target: { value: '  Wrap up  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenNthCalledWith(
      2,
      '/sessions/lead-1/team/members/member-1/shutdown-request',
      { reason: 'Wrap up' },
    ))
    await waitFor(() => expect(screen.queryByLabelText('Reason (optional)')).toBeNull())
  })

  it('shows a localized inline error when the shutdown request fails and keeps the panel open', async () => {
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
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error('nope'), {
      code: 'TEAM_SHUTDOWN_INVALID',
      status: 400,
    }))
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request shutdown' }))
    fireEvent.change(await screen.findByLabelText('Reason (optional)'), { target: { value: 'bye' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'The shutdown request was invalid.')
    expect(screen.getByLabelText('Reason (optional)')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Send request' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disbands the team through an inline two-step confirmation', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 4 }
    const disbanded: TeamSnapshot = { ...EMPTY, enabled: false, rev: 5 }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockResolvedValue({ session: { ...lead, team: undefined }, team: disbanded })
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    expect(await screen.findByRole('button', { name: 'Disband team' })).toBeTruthy()
    // Pausing Team mode is explained in the mode card while the team is live.
    expect(screen.getByText('Turning Team mode off pauses/archives this team: teammates, tasks and messages are kept, and you can re-enable it at any time.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Disband team' }))
    expect(screen.getByText('Disband this team?')).toBeTruthy()
    expect(screen.getByText('Deletes all teammate sessions (worktree directories are removed; git branches are kept), clears the task board, messages and team store. The lead session stays.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Disband this team?')).toBeNull()
    expect(mocks.api.post).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Disband team' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disband' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/disband',
      { confirm: true },
    ))
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Disband team' })).toBeNull()
  })

  it('shows a localized disband error and keeps the confirmation open', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error('boom'), {
      code: 'TEAM_DISBAND_FAILED',
      status: 500,
    }))
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Disband team' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disband' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not disband the team: boom')
    expect(screen.getByText('Disband this team?')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Confirm disband' })).toBeTruthy()
  })

  it('hides disband in the member view and disabled team, disables shutdown requests, and explains pausing', async () => {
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
    // Disabled team: no disband control, no pause hint, shutdown request disabled.
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: false, rev: 1 })
    const disabled = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Disband team' })).toBeNull()
    expect(screen.queryByText(/pauses\/archives/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    const disabledItem = await screen.findByRole('menuitem', { name: 'Request shutdown' }) as HTMLButtonElement
    expect(disabledItem.disabled).toBe(true)
    disabled.unmount()

    // Member view: lead-only controls disappear, shutdown request stays disabled.
    mocks.api.get.mockReset()
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 2 })
    renderPage(<TeamPage session={worker} sessions={[lead, worker]} />)
    expect(await screen.findByText('Viewing as teammate “worker”.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Disband team' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    const memberItem = await screen.findByRole('menuitem', { name: 'Request shutdown' }) as HTMLButtonElement
    expect(memberItem.disabled).toBe(true)
  })

  it('toggles auto-claim and stale reminders through the partial settings patch', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 2 })
    let resolveAuto!: (value: { team: TeamSnapshot }) => void
    mocks.api.patch.mockImplementationOnce(() => new Promise((resolve) => { resolveAuto = resolve }))
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Team settings' }))
    const autoClaim = screen.getByRole('checkbox', { name: 'Auto-claim ready tasks for idle teammates' }) as HTMLInputElement
    const staleReminders = screen.getByRole('checkbox', { name: 'Remind the lead about stale tasks' }) as HTMLInputElement
    expect(autoClaim.checked).toBe(false)
    expect(staleReminders.checked).toBe(false)
    expect(screen.getByText(/Idle teammates automatically claim/)).toBeTruthy()
    expect(screen.getByText(/Sends the lead one deduplicated board notice/)).toBeTruthy()

    fireEvent.click(autoClaim)
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/settings',
      { autoClaim: true },
    ))
    // Busy while the PATCH is in flight: the sibling toggles are disabled.
    expect((screen.getByRole('checkbox', { name: 'Remind the lead about stale tasks' }) as HTMLInputElement).disabled).toBe(true)
    await act(async () => {
      resolveAuto({ team: { ...EMPTY, enabled: true, rev: 3, autoClaim: true } })
    })
    await waitFor(() => expect(
      (screen.getByRole('checkbox', { name: 'Auto-claim ready tasks for idle teammates' }) as HTMLInputElement).checked,
    ).toBe(true))
    expect((screen.getByRole('checkbox', { name: 'Remind the lead about stale tasks' }) as HTMLInputElement).disabled).toBe(false)

    mocks.api.patch.mockResolvedValueOnce({
      team: { ...EMPTY, enabled: true, rev: 4, autoClaim: true, staleReminders: true },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remind the lead about stale tasks' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenLastCalledWith(
      '/sessions/lead-1/team/settings',
      { staleReminders: true },
    ))
    await waitFor(() => expect(
      (screen.getByRole('checkbox', { name: 'Remind the lead about stale tasks' }) as HTMLInputElement).checked,
    ).toBe(true))
  })

  it('disables the auto-claim and stale-reminder toggles when the store is corrupt', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, failure: 'team store has an invalid schema' })
    renderPage(<TeamPage session={lead} sessions={[lead]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Team settings' }))
    expect((screen.getByRole('checkbox', { name: 'Auto-claim ready tasks for idle teammates' }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('checkbox', { name: 'Remind the lead about stale tasks' }) as HTMLInputElement).disabled).toBe(true)
  })

  it('shows stale badges with age and reason tooltips for each stale reason', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    // Dormant/slept owner: inactive, so an old in-progress task is stale.
    const worker = session({
      id: 'member-1',
      title: 'worker',
      running: false,
      slept: true,
      phase: 'dormant',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const now = Date.now()
    const old = now - 20 * 60_000 - 10_000
    const tasks = [
      {
        id: 'task-1', subject: 'Nobody claimed', description: '', status: 'pending' as const, createdBy: 'lead',
        blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
      {
        id: 'task-2', subject: 'Owner sleeping', description: '', status: 'pending' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
      {
        id: 'task-3', subject: 'No progress', description: '', status: 'in_progress' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
      {
        id: 'task-4', subject: 'Waiting review', description: '', status: 'pending_review' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, tasks } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    const unclaimed = await screen.findByText('stale: unclaimed (20 min)')
    expect(unclaimed.getAttribute('title')).toBe('Stale task: unclaimed for 20 min')
    expect(unclaimed.closest('li')?.textContent).toContain('Nobody claimed')
    const notStarted = screen.getByText('stale: not started (20 min)')
    expect(notStarted.getAttribute('title')).toBe('Stale task: not started for 20 min')
    expect(notStarted.closest('li')?.textContent).toContain('Owner sleeping')
    const noProgress = screen.getByText('stale: no progress (20 min)')
    expect(noProgress.getAttribute('title')).toBe('Stale task: no progress for 20 min')
    expect(noProgress.closest('li')?.textContent).toContain('No progress')
    const awaiting = screen.getByText('stale: awaiting review (20 min)')
    expect(awaiting.getAttribute('title')).toBe('Stale task: awaiting review for 20 min')
    expect(awaiting.closest('li')?.textContent).toContain('Waiting review')
  })

  it('shows no stale badge for fresh, active-owned, lead-owned, completed or cancelled tasks', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const idle = session({
      id: 'member-1',
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const active = session({
      id: 'member-2',
      title: 'rusher',
      working: true,
      phase: 'working',
      team: { rootId: 'lead-1', name: 'rusher', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const now = Date.now()
    const old = now - 20 * 60_000 - 10_000
    const fresh = now - 5 * 60_000
    const tasks = [
      {
        id: 'task-1', subject: 'Fresh task', description: '', status: 'pending' as const, createdBy: 'lead',
        blockedBy: [], writeScopes: [], createdAt: fresh, updatedAt: fresh, revision: 1,
      },
      {
        id: 'task-2', subject: 'Active work', description: '', status: 'in_progress' as const, owner: 'rusher',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
      {
        id: 'task-3', subject: 'Lead task', description: '', status: 'pending' as const, owner: 'lead',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
      {
        id: 'task-4', subject: 'Finished task', description: '', status: 'completed' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
      {
        id: 'task-5', subject: 'Dropped task', description: '', status: 'cancelled' as const, owner: 'worker',
        createdBy: 'lead', blockedBy: [], writeScopes: [], createdAt: old, updatedAt: old, revision: 1,
      },
    ]
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1, tasks } satisfies TeamSnapshot)
    renderPage(<TeamPage session={lead} sessions={[lead, idle, active]} />)

    expect(await screen.findByText('Active work')).toBeTruthy()
    expect(screen.getByText('Fresh task')).toBeTruthy()
    expect(screen.getByText('Lead task')).toBeTruthy()
    expect(screen.queryByText(/^stale:/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Completed 1 · Cancelled 1/ }))
    expect(await screen.findByText('Finished task')).toBeTruthy()
    expect(screen.getByText('Dropped task')).toBeTruthy()
    expect(screen.queryByText(/^stale:/)).toBeNull()
  })

  it('opens the change-permission-mode panel from the member menu, maps legacy modes and posts the chosen mode', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      permissionMode: 'acceptEdits',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    const msg = {
      seq: 1, kind: 'message' as const, from: 'worker', to: 'lead', text: 'Mode updated', createdAt: 1, delivered: true,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.post.mockResolvedValue({ session: worker, team: { ...initial, rev: 2, messages: [msg] } })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    const select = await screen.findByLabelText('Permission mode for worker') as HTMLSelectElement
    // Legacy acceptEdits maps to the nearest canonical preset (auto).
    expect(select.value).toBe('auto')
    expect([...select.options].map((option) => option.value)).toEqual(['default', 'auto', 'bypassPermissions'])
    expect(screen.getByText('Current: Ask when needed. The change applies to the teammate immediately.')).toBeTruthy()

    // Cancel closes the panel without a POST.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Permission mode for worker')).toBeNull()
    expect(mocks.api.post).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    fireEvent.change(await screen.findByLabelText('Permission mode for worker'), { target: { value: 'bypassPermissions' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply mode' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/permission-mode',
      { mode: 'bypassPermissions' },
    ))
    // Returned team snapshot is merged and the panel closes.
    expect(await screen.findByText('Mode updated')).toBeTruthy()
    expect(screen.queryByLabelText('Permission mode for worker')).toBeNull()
  })

  it('defaults the permission-mode select to ask and disables the action for terminated members or the member view', async () => {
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
    const gone = session({
      id: 'member-2',
      title: 'gone',
      running: false,
      terminated: true,
      phase: 'terminated',
      team: { rootId: 'lead-1', name: 'gone', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    const leadView = renderPage(<TeamPage session={lead} sessions={[lead, worker, gone]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    expect((await screen.findByLabelText('Permission mode for worker') as HTMLSelectElement).value).toBe('default')
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for gone' }))
    const goneItem = await screen.findByRole('menuitem', { name: 'Change permission mode' }) as HTMLButtonElement
    expect(goneItem.disabled).toBe(true)
    const goneConfig = await screen.findByRole('menuitem', { name: 'Change configuration' }) as HTMLButtonElement
    expect(goneConfig.disabled).toBe(true)
    leadView.unmount()

    mocks.api.get.mockReset()
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 2 })
    renderPage(<TeamPage session={worker} sessions={[lead, worker]} />)
    expect(await screen.findByText('Viewing as teammate “worker”.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    const memberItem = await screen.findByRole('menuitem', { name: 'Change permission mode' }) as HTMLButtonElement
    expect(memberItem.disabled).toBe(true)
    const memberConfigItem = await screen.findByRole('menuitem', { name: 'Change configuration' }) as HTMLButtonElement
    expect(memberConfigItem.disabled).toBe(true)
  })

  it('shows localized errors when changing a member permission mode fails', async () => {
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
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error('pinned'), {
      code: 'TEAM_PERMISSION_PINNED',
      status: 409,
    }))
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply mode' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'This teammate’s permission mode is pinned by its agent preset; change or clear the agent first.',
    )
    expect(screen.getByLabelText('Permission mode for worker')).toBeTruthy()

    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error('bad'), {
      code: 'TEAM_PERMISSION_INVALID',
      status: 400,
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply mode' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The permission request was invalid.'))
    expect(screen.getByLabelText('Permission mode for worker')).toBeTruthy()
  })

  it('keeps the permission-mode panel mutually exclusive with the shutdown and rename panels', async () => {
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
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    expect(await screen.findByLabelText('Permission mode for worker')).toBeTruthy()

    // Opening the member menu closes the inline panel.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    expect(screen.queryByLabelText('Permission mode for worker')).toBeNull()
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request shutdown' }))
    expect(await screen.findByLabelText('Reason (optional)')).toBeTruthy()

    // Switching to the permission panel closes the shutdown panel.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    expect(await screen.findByLabelText('Permission mode for worker')).toBeTruthy()
    expect(screen.queryByLabelText('Reason (optional)')).toBeNull()

    // Switching to rename closes the permission panel too.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    expect(await screen.findByLabelText('Teammate name')).toBeTruthy()
    expect(screen.queryByLabelText('Permission mode for worker')).toBeNull()
  })

  it('passes snapshot permission requests to the approvals card for inline decisions', async () => {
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
    mocks.api.get.mockResolvedValue({
      ...EMPTY,
      enabled: true,
      rev: 1,
      permissionRequests: [{
        id: 'perm-aaaaaaaa',
        kind: 'permission_mode',
        memberId: 'member-1',
        memberName: 'worker',
        permissionMode: 'auto',
        reason: 'Run tests unattended',
        state: 'pending',
        requestedAt: 1,
      }],
    } satisfies TeamSnapshot)
    mocks.api.post.mockResolvedValue({ ok: true })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    expect(await screen.findByText('Set permission mode to Ask when needed')).toBeTruthy()
    expect(screen.getByText('Run tests unattended')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/permission-requests/perm-aaaaaaaa/approve',
      {},
    ))
    await waitFor(() => expect(screen.queryByText('Set permission mode to Ask when needed')).toBeNull())
  })

  function memberRow(name: string): HTMLElement {
    const li = screen.getByRole('button', { name: `Open ${name}` }).closest('li')
    if (!li) throw new Error(`no member row for ${name}`)
    return li as HTMLElement
  }

  it('renders rename as an inline panel and submits on Enter or closes on Escape', async () => {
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
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValue({
      session: { ...worker, title: 'renamed', team: { ...worker.team!, name: 'renamed' } },
      team: { ...initial, rev: 2 },
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const input = await screen.findByLabelText('Teammate name') as HTMLInputElement
    // The member row stays visible alongside the inline panel.
    expect(within(memberRow('worker')).getByRole('button', { name: 'Open worker' })).toBeTruthy()
    expect(input.value).toBe('worker')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByLabelText('Teammate name')).toBeNull()
    expect(mocks.api.patch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const next = await screen.findByLabelText('Teammate name')
    fireEvent.change(next, { target: { value: 'renamed' } })
    fireEvent.keyDown(next, { key: 'Enter' })
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1',
      { name: 'renamed' },
    ))
    await waitFor(() => expect(screen.queryByLabelText('Teammate name')).toBeNull())
  })

  it('keeps exactly one member panel open across kinds and members', async () => {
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
    const closer = session({
      id: 'member-2',
      title: 'closer',
      team: { rootId: 'lead-1', name: 'closer', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    renderPage(<TeamPage session={lead} sessions={[lead, worker, closer]} />)
    await screen.findByRole('button', { name: 'Open worker' })

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    expect(within(memberRow('worker')).getByLabelText('Model')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request shutdown' }))
    expect(within(memberRow('worker')).getByLabelText('Reason (optional)')).toBeTruthy()
    expect(screen.queryByLabelText('Model')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change permission mode' }))
    expect(within(memberRow('worker')).getByLabelText('Permission mode for worker')).toBeTruthy()
    expect(screen.queryByLabelText('Reason (optional)')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove teammate' }))
    expect(within(memberRow('worker')).getByText('Remove worker?')).toBeTruthy()
    expect(screen.queryByLabelText('Permission mode for worker')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    expect(within(memberRow('worker')).getByLabelText('Teammate name')).toBeTruthy()
    expect(screen.queryByText('Remove worker?')).toBeNull()

    // Opening a panel on another member closes the first member's panel.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for closer' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    expect(within(memberRow('closer')).getByLabelText('Model')).toBeTruthy()
    expect(screen.queryByLabelText('Teammate name')).toBeNull()
  })

  it('closes member panels on disband, removal, disabled snapshots and member disappearance', async () => {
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
    const wrap = (ui: Parameters<typeof renderPage>[0]) => <ToastProvider>{ui}</ToastProvider>

    // Disband clears the open panel.
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.post.mockResolvedValue({
      session: { ...lead, team: undefined },
      team: { ...EMPTY, enabled: false, rev: 5 },
    })
    const first = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    expect(await screen.findByLabelText('Teammate name')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Disband team' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm disband' }))
    expect(await screen.findByRole('button', { name: 'Enable Team mode' })).toBeTruthy()
    expect(screen.queryByLabelText('Teammate name')).toBeNull()
    first.unmount()

    // A snapshot flipping disabled/failed clears the open panel.
    mocks.api.get.mockReset()
    mocks.api.post.mockReset()
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    const second = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    expect(await screen.findByLabelText('Model')).toBeTruthy()
    act(() => {
      mocks.hub.emit({
        kind: 'team-snapshot',
        rootId: 'lead-1',
        rev: 2,
        enabled: false,
        writeScopesMode: 'advisory',
        autoClaim: false,
        staleReminders: false,
        tasks: [],
        messages: [],
      })
    })
    await waitFor(() => expect(screen.queryByLabelText('Model')).toBeNull())
    second.unmount()

    // Removing the member closes its panel after success.
    mocks.api.get.mockReset()
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.delete.mockResolvedValue({})
    const third = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove teammate' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm remove' }))
    await waitFor(() => expect(mocks.api.delete).toHaveBeenCalledWith('/sessions/member-1'))
    await waitFor(() => expect(screen.queryByText('Remove worker?')).toBeNull())
    third.unmount()

    // The member disappearing from sessions leaves no panel behind.
    mocks.api.get.mockReset()
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    const fourth = renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    expect(await screen.findByLabelText('Model')).toBeTruthy()
    fourth.rerender(wrap(<TeamPage session={lead} sessions={[lead]} />))
    expect(screen.queryByLabelText('Model')).toBeNull()
    fourth.unmount()
  })

  it('prefills the configuration panel from the member and falls back to inherit/default/none', async () => {
    configHooks.agents = [
      { name: 'reviewer', enabled: true, description: 'Reviews code' },
      { name: 'disabled-agent', enabled: false, description: 'Hidden' },
    ]
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      model: 'm-strong',
      effortLevel: 'high',
      agent: 'reviewer',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const plain = session({
      id: 'member-2',
      title: 'plain',
      team: { rootId: 'lead-1', name: 'plain', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const legacy = session({
      id: 'member-3',
      title: 'legacy',
      model: 'm-legacy',
      team: { rootId: 'lead-1', name: 'legacy', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    renderPage(<TeamPage session={lead} sessions={[lead, worker, plain, legacy]} />)
    await screen.findByRole('button', { name: 'Open worker' })

    fireEvent.click(screen.getByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    const workerRow = memberRow('worker')
    expect(within(workerRow).getByText('Configuration for worker')).toBeTruthy()
    const model = within(workerRow).getByLabelText('Model') as HTMLSelectElement
    expect(model.value).toBe('m-strong')
    expect([...model.options].map((option) => option.value)).toEqual(['', 'm-lead', 'm-strong', 'm-cheap'])
    expect(model.options[0].textContent).toBe('Inherit lead (m-lead)')
    const effort = within(workerRow).getByLabelText('Reasoning effort') as HTMLSelectElement
    expect(effort.value).toBe('high')
    expect([...effort.options].map((option) => option.value)).toEqual(['', 'high', 'max'])
    const agent = within(workerRow).getByLabelText('Agent') as HTMLSelectElement
    expect(agent.value).toBe('reviewer')
    // Disabled agent definitions are not offered.
    expect([...agent.options].map((option) => option.value)).toEqual(['', 'reviewer'])

    // Empty values fall back to inherit / model default / none.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for plain' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    const plainRow = memberRow('plain')
    expect((within(plainRow).getByLabelText('Model') as HTMLSelectElement).value).toBe('')
    expect((within(plainRow).getByLabelText('Reasoning effort') as HTMLSelectElement).value).toBe('')
    expect((within(plainRow).getByLabelText('Agent') as HTMLSelectElement).value).toBe('')

    // An off-list legacy model is preserved as a selected option.
    fireEvent.click(screen.getByRole('button', { name: 'Actions for legacy' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    const legacyModel = within(memberRow('legacy')).getByLabelText('Model') as HTMLSelectElement
    expect(legacyModel.value).toBe('m-legacy')
    expect([...legacyModel.options].map((option) => option.value)).toContain('m-legacy')
  })

  it('patches only changed member configuration fields and merges the returned snapshot', async () => {
    configHooks.agents = [
      { name: 'reviewer', enabled: true, description: 'Reviews code' },
      { name: 'scribe', enabled: true, description: 'Writes notes' },
    ]
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      model: 'm-strong',
      effortLevel: 'high',
      agent: 'reviewer',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    const msg = {
      seq: 1, kind: 'message' as const, from: 'lead', to: 'worker', text: 'Config saved', createdAt: 1, delivered: true,
    }
    mocks.api.get.mockResolvedValue(initial)
    mocks.api.patch.mockResolvedValue({ session: worker, team: { ...initial, rev: 2, messages: [msg] } })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.change(within(memberRow('worker')).getByLabelText('Model'), { target: { value: 'm-cheap' } })
    fireEvent.change(within(memberRow('worker')).getByLabelText('Reasoning effort'), { target: { value: 'medium' } })
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/config',
      { model: 'm-cheap', effort: 'medium' },
    ))
    expect(mocks.api.patch).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('Config saved')).toBeTruthy()
    expect(screen.queryByLabelText('Model')).toBeNull()
  })

  it('sends nulls for cleared fields, supports agent-only changes, and skips no-op saves', async () => {
    configHooks.agents = [
      { name: 'reviewer', enabled: true, description: 'Reviews code' },
      { name: 'scribe', enabled: true, description: 'Writes notes' },
    ]
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const initial: TeamSnapshot = { ...EMPTY, enabled: true, rev: 1 }
    mocks.api.get.mockResolvedValue(initial)

    // Effort clear → null (model unchanged).
    const effortWorker = session({
      id: 'member-1',
      title: 'worker',
      model: 'm-strong',
      effortLevel: 'high',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.patch.mockResolvedValueOnce({ session: effortWorker, team: { ...initial, rev: 2 } })
    const a = renderPage(<TeamPage session={lead} sessions={[lead, effortWorker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.change(within(memberRow('worker')).getByLabelText('Reasoning effort'), { target: { value: '' } })
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/config',
      { effort: null },
    ))
    a.unmount()

    // Model inherit → null; changing the base model also clears the explicit
    // effort draft (server rule), so effort: null rides the same patch.
    mocks.api.patch.mockReset()
    mocks.api.patch.mockResolvedValueOnce({ session: effortWorker, team: { ...initial, rev: 2 } })
    const b = renderPage(<TeamPage session={lead} sessions={[lead, effortWorker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.change(within(memberRow('worker')).getByLabelText('Model'), { target: { value: '' } })
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/config',
      { model: null, effort: null },
    ))
    b.unmount()

    // Agent-only change (reviewer → scribe).
    const agentWorker = session({
      id: 'member-1',
      title: 'worker',
      agent: 'reviewer',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.patch.mockReset()
    mocks.api.patch.mockResolvedValueOnce({ session: agentWorker, team: { ...initial, rev: 2 } })
    const c = renderPage(<TeamPage session={lead} sessions={[lead, agentWorker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.change(within(memberRow('worker')).getByLabelText('Agent'), { target: { value: 'scribe' } })
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/config',
      { agent: 'scribe' },
    ))
    c.unmount()

    // Agent clear → null.
    mocks.api.patch.mockReset()
    mocks.api.patch.mockResolvedValueOnce({ session: agentWorker, team: { ...initial, rev: 2 } })
    const d = renderPage(<TeamPage session={lead} sessions={[lead, agentWorker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.change(within(memberRow('worker')).getByLabelText('Agent'), { target: { value: '' } })
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/config',
      { agent: null },
    ))
    d.unmount()

    // No change → panel closes without a PATCH.
    mocks.api.patch.mockReset()
    const e = renderPage(<TeamPage session={lead} sessions={[lead, agentWorker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    expect(screen.queryByLabelText('Model')).toBeNull()
    expect(mocks.api.patch).not.toHaveBeenCalled()
    e.unmount()
  })

  it('shows localized errors when saving the member configuration fails', async () => {
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.patch.mockRejectedValueOnce(Object.assign(new Error('model "m-x" is not available'), {
      code: 'TEAM_MEMBER_CONFIG_INVALID',
      status: 400,
    }))
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    fireEvent.change(within(memberRow('worker')).getByLabelText('Model'), { target: { value: 'm-cheap' } })
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Invalid member configuration: model "m-x" is not available',
    )
    expect(screen.getByLabelText('Model')).toBeTruthy()

    mocks.api.patch.mockRejectedValueOnce(Object.assign(new Error('rollback failed'), {
      code: 'TEAM_MEMBER_CONFIG_APPLY_FAILED',
      status: 409,
    }))
    fireEvent.click(within(memberRow('worker')).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Could not apply the member configuration: rollback failed'))
  })

  it('disables model and effort while the selected agent pins them', async () => {
    configHooks.agents = [
      { name: 'pinned', enabled: true, description: 'Pinned agent', model: 'm-pin', effort: 'max' },
      { name: 'free', enabled: true, description: 'Free agent' },
    ]
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      agent: 'pinned',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    const row = memberRow('worker')
    expect((within(row).getByLabelText('Model') as HTMLSelectElement).disabled).toBe(true)
    expect((within(row).getByLabelText('Reasoning effort') as HTMLSelectElement).disabled).toBe(true)
    expect(within(row).getAllByText('Pinned by the selected agent preset.')).toHaveLength(2)

    fireEvent.change(within(row).getByLabelText('Agent'), { target: { value: '' } })
    expect((within(row).getByLabelText('Model') as HTMLSelectElement).disabled).toBe(false)
    expect((within(row).getByLabelText('Reasoning effort') as HTMLSelectElement).disabled).toBe(false)
    expect(within(row).queryAllByText('Pinned by the selected agent preset.')).toHaveLength(0)

    fireEvent.change(within(row).getByLabelText('Agent'), { target: { value: 'pinned' } })
    expect((within(row).getByLabelText('Model') as HTMLSelectElement).disabled).toBe(true)
    expect((within(row).getByLabelText('Reasoning effort') as HTMLSelectElement).disabled).toBe(true)
  })

  it('omits effort when changing the model of an agent-pinned-effort member', async () => {
    configHooks.agents = [
      { name: 'effort-pinned', enabled: true, description: 'Effort pin only', effort: 'high' },
    ]
    const lead = session({
      id: 'lead-1',
      title: 'Lead',
      model: 'm-lead',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = session({
      id: 'member-1',
      title: 'worker',
      model: 'm-strong',
      effortLevel: 'high',
      agent: 'effort-pinned',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    mocks.api.get.mockResolvedValue({ ...EMPTY, enabled: true, rev: 1 })
    mocks.api.patch.mockResolvedValueOnce({
      session: { ...worker, model: 'm-cheap' },
      team: { ...EMPTY, enabled: true, rev: 2 },
    })
    renderPage(<TeamPage session={lead} sessions={[lead, worker]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for worker' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change configuration' }))
    const row = memberRow('worker')
    expect((within(row).getByLabelText('Model') as HTMLSelectElement).disabled).toBe(false)
    expect((within(row).getByLabelText('Reasoning effort') as HTMLSelectElement).disabled).toBe(true)
    fireEvent.change(within(row).getByLabelText('Model'), { target: { value: 'm-cheap' } })
    fireEvent.click(within(row).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith(
      '/sessions/lead-1/team/members/member-1/config',
      { model: 'm-cheap' },
    ))
  })
})