import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PermissionRequest, SessionInfo } from '../types'

const mocks = vi.hoisted(() => {
  type Listener = (frame: unknown) => void
  const listeners = new Set<Listener>()
  const hub = {
    addListener: vi.fn((fn: Listener) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    }),
    emit(frame: unknown) {
      for (const fn of [...listeners]) fn(frame)
    },
    listeners,
  }
  const api = { get: vi.fn(), post: vi.fn() }
  return { hub, api }
})

vi.mock('../hooks/useWsHub', () => ({ useWsHub: () => mocks.hub }))
vi.mock('../hooks/useApi', () => ({ api: mocks.api }))

import { TeamApprovalsCard } from './TeamApprovalsCard'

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

function permission(
  overrides: Partial<Extract<PermissionRequest, { kind: 'permission' }>> = {},
): PermissionRequest {
  return {
    kind: 'permission',
    id: 'p1',
    toolName: 'Bash',
    input: { command: 'ls' },
    title: 'Run ls',
    toolUseID: 'tu1',
    createdAt: 1,
    ...overrides,
  }
}

const lead = session({
  id: 'lead-1',
  title: 'Lead',
  team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
})

function worker(pendingPermissionCount = 0): SessionInfo {
  return session({
    id: 'member-1',
    title: 'worker',
    pendingPermissionCount,
    team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
  })
}

beforeEach(() => {
  mocks.hub.listeners.clear()
  mocks.hub.addListener.mockClear()
  mocks.api.get.mockReset()
  mocks.api.post.mockReset()
})

describe('TeamApprovalsCard', () => {
  it('seeds pending requests for members with a pending count and decides them', async () => {
    mocks.api.get.mockResolvedValue({ pending: [permission()] })
    mocks.api.post.mockResolvedValue({ ok: true })
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)

    expect(await screen.findByText('Run ls')).toBeTruthy()
    expect(mocks.api.get).toHaveBeenCalledWith('/sessions/member-1/permissions')
    expect(screen.getByText('worker')).toBeTruthy()
    expect(screen.getByText('permission')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/p1/decide',
      { behavior: 'allow' },
    ))
    await waitFor(() => expect(screen.queryByText('Run ls')).toBeNull())
  })

  it('upserts live global permission requests and opens questions in the member session', async () => {
    const onSelectSession = vi.fn()
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(0)]} onSelectSession={onSelectSession} />)
    expect(mocks.api.get).not.toHaveBeenCalled()

    const question: PermissionRequest = {
      kind: 'question',
      id: 'q1',
      toolName: 'AskUserQuestion',
      questions: [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main' }] }],
      toolUseID: 'tu2',
      createdAt: 1,
    }
    act(() => {
      mocks.hub.emit({ kind: 'global-permission-request', sessionId: 'member-1', request: question })
    })
    expect(await screen.findByText('Branch')).toBeTruthy()
    expect(screen.getByText('question')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open worker' }))
    expect(onSelectSession).toHaveBeenCalledWith('member-1')
  })

  it('clears approvals when the member pending count drops to zero', async () => {
    mocks.api.get.mockResolvedValue({ pending: [permission()] })
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)
    expect(await screen.findByText('Run ls')).toBeTruthy()

    act(() => {
      mocks.hub.emit({ kind: 'session-update', session: { ...worker(0) } })
    })
    await waitFor(() => expect(screen.queryByText('Run ls')).toBeNull())
  })

  it('shows the error and re-syncs when a decision fails', async () => {
    mocks.api.get.mockResolvedValue({ pending: [permission()] })
    mocks.api.post.mockRejectedValue(new Error('gone'))
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)
    expect(await screen.findByText('Run ls')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approval failed: gone')
    expect(mocks.api.post).toHaveBeenCalledWith('/sessions/member-1/permissions/p1/decide', { behavior: 'deny' })
    await waitFor(() => expect(mocks.api.get.mock.calls.length).toBeGreaterThan(1))
  })

  it('surfaces a load failure even when no rows were loaded yet', async () => {
    mocks.api.get.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }))
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approval failed: boom')
  })
})