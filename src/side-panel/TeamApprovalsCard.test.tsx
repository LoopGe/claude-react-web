import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { PermissionRequest, SessionInfo } from '../types'
import type { TeamPermissionRequest } from '../../shared/team'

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

function question(
  overrides: Partial<Extract<PermissionRequest, { kind: 'question' }>> = {},
): PermissionRequest {
  return {
    kind: 'question',
    id: 'q1',
    toolName: 'AskUserQuestion',
    questions: [
      {
        question: 'Which branch?',
        header: 'Branch',
        options: [{ label: 'main' }, { label: 'dev' }],
      },
    ],
    toolUseID: 'tu-q1',
    createdAt: 1,
    ...overrides,
  }
}

function planReview(
  overrides: Partial<Extract<PermissionRequest, { kind: 'plan-review' }>> = {},
): PermissionRequest {
  return {
    kind: 'plan-review',
    id: 'pr1',
    toolName: 'SubmitPlan',
    plan: '# Refactor\n- simplify approval',
    toolUseID: 'tu-pr1',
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

function renderWithPending(pending: PermissionRequest[]) {
  mocks.api.get.mockResolvedValue({ pending })
  return render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)
}

function permissionRequest(overrides: Partial<TeamPermissionRequest> = {}): TeamPermissionRequest {
  return {
    id: 'perm-aaaaaaaa',
    kind: 'permission_mode',
    memberId: 'member-1',
    memberName: 'worker',
    permissionMode: 'auto',
    reason: 'Needs to run tests unattended',
    state: 'pending',
    requestedAt: 1,
    ...overrides,
  }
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
    expect(screen.queryByRole('button', { name: 'Allow for session' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/p1/decide',
      { behavior: 'allow' },
    ))
    await waitFor(() => expect(screen.queryByText('Run ls')).toBeNull())
  })

  it('offers Allow for session with suggestions and persists it for the session', async () => {
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(0)]} />)
    act(() => {
      mocks.hub.emit({
        kind: 'global-permission-request',
        sessionId: 'member-1',
        request: permission({ suggestions: [{ type: 'addRules', rules: [] }] }),
      })
    })
    const always = await screen.findByRole('button', { name: 'Allow for session' })
    mocks.api.post.mockResolvedValue({ ok: true })

    fireEvent.click(always)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/p1/decide',
      { behavior: 'allow', persistForSession: true },
    ))
    await waitFor(() => expect(screen.queryByText('Run ls')).toBeNull())
  })

  it('hides Allow for session when the suggestion rule is suppressed', async () => {
    renderWithPending([
      permission({
        suggestions: [{ type: 'addRules', rules: [] }],
        suppressAlwaysAllowRule: true,
      }),
    ])
    expect(await screen.findByText('Run ls')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Allow for session' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy()
  })

  it('sends deny feedback when provided and plain deny when empty', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([permission()])
    expect(await screen.findByText('Run ls')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Add feedback' }))
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Tell the teammate what to do instead (optional)' }),
      { target: { value: '  use the repo script  ' } },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/p1/decide',
      { behavior: 'deny', message: 'use the repo script' },
    ))
    await waitFor(() => expect(screen.queryByText('Run ls')).toBeNull())
  })

  it('upserts live global permission requests and opens questions in the member session', async () => {
    const onSelectSession = vi.fn()
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(0)]} onSelectSession={onSelectSession} />)
    expect(mocks.api.get).not.toHaveBeenCalled()

    const liveQuestion: PermissionRequest = {
      kind: 'question',
      id: 'q1',
      toolName: 'AskUserQuestion',
      questions: [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main' }] }],
      toolUseID: 'tu2',
      createdAt: 1,
    }
    act(() => {
      mocks.hub.emit({ kind: 'global-permission-request', sessionId: 'member-1', request: liveQuestion })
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

  it('answers a single-select question inline and removes the row on success', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([question()])
    expect(await screen.findByText('Branch')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    expect(screen.getByText('Which branch?')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'main' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }))

    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/q1/answer-question',
      { answers: ['main'] },
    ))
    await waitFor(() => expect(screen.queryByText('Which branch?')).toBeNull())
  })

  it('answers a multi-select question with an Other free-text entry', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([
      question({
        questions: [
          {
            question: 'Pick tools',
            header: 'Tools',
            multiSelect: true,
            options: [{ label: 'lint' }, { label: 'test' }],
          },
        ],
      }),
    ])
    expect(await screen.findByText('Tools')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.click(screen.getByRole('button', { name: 'lint' }))
    fireEvent.click(screen.getByRole('button', { name: 'Other' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Other (type your answer)' }), {
      target: { value: 'typecheck' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }))

    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/q1/answer-question',
      { answers: [['lint', 'typecheck']] },
    ))
  })

  it('skips all questions as null answers', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([question()])
    expect(await screen.findByText('Branch')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Skip all' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/q1/answer-question',
      { answers: [null] },
    ))
    await waitFor(() => expect(screen.queryByText('Which branch?')).toBeNull())
  })

  it('sends clarification feedback instead of answers', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([question()])
    expect(await screen.findByText('Branch')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Chat about this' }))
    fireEvent.change(screen.getByLabelText('Ask a follow-up or provide context.'), {
      target: { value: '  explain first  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send clarification' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/q1/clarify-question',
      { feedback: 'explain first' },
    ))
    await waitFor(() => expect(screen.queryByText('Branch')).toBeNull())
  })

  it('shows the error and re-syncs when an inline question answer fails', async () => {
    mocks.api.get.mockResolvedValue({ pending: [question()] })
    mocks.api.post.mockRejectedValue(new Error('nope'))
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)
    expect(await screen.findByText('Branch')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.click(screen.getByRole('radio', { name: 'main' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answers' }))

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approval failed: nope')
    expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/permissions/q1/answer-question',
      { answers: ['main'] },
    )
    await waitFor(() => expect(mocks.api.get.mock.calls.length).toBeGreaterThan(1))
  })

  it('keeps the Open-member fallback for plugin approvals without questions', async () => {
    const onSelectSession = vi.fn()
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(0)]} onSelectSession={onSelectSession} />)
    const approval: PermissionRequest = {
      kind: 'question',
      id: 'a1',
      toolName: 'plugin:dev.example/computer-use',
      questions: [],
      approval: {
        title: { en: 'Allow computer use?' },
        remember: true,
      },
      origin: 'plugin',
      toolUseID: 'call-1',
      createdAt: 1,
    }
    act(() => {
      mocks.hub.emit({ kind: 'global-permission-request', sessionId: 'member-1', request: approval })
    })
    expect(await screen.findByText('Allow computer use?')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Answer' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open worker' }))
    expect(onSelectSession).toHaveBeenCalledWith('member-1')
  })

  it('approves a plan review inline without feedback', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    const { container } = renderWithPending([planReview()])
    const approve = await screen.findByRole('button', { name: 'Approve plan' })
    expect(container.querySelector('.team-approval-plan-body')?.textContent).toContain('simplify approval')

    fireEvent.click(approve)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/plan-reviews/pr1',
      { action: 'approve' },
    ))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve plan' })).toBeNull())
  })

  it('revises a plan review with trimmed feedback and allows empty feedback', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([planReview()])
    const requestChanges = await screen.findByRole('button', { name: 'Request changes' })

    fireEvent.click(requestChanges)
    const feedback = screen.getByRole('textbox', { name: 'Plan feedback' })
    fireEvent.change(feedback, { target: { value: '  add tests  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/plan-reviews/pr1',
      { action: 'revise', feedback: 'add tests' },
    ))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Send feedback' })).toBeNull())
  })

  it('sends an empty feedback draft when revising without instructions and can return to review', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([planReview()])
    const requestChanges = await screen.findByRole('button', { name: 'Request changes' })

    fireEvent.click(requestChanges)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByRole('textbox', { name: 'Plan feedback' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Approve plan' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/plan-reviews/pr1',
      { action: 'revise', feedback: '' },
    ))
  })

  it('dismisses a plan review without feedback', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    renderWithPending([planReview()])
    const dismiss = await screen.findByRole('button', { name: 'Dismiss' })

    fireEvent.click(dismiss)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/plan-reviews/pr1',
      { action: 'dismiss' },
    ))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull())
  })

  it('shows the error and re-syncs when a plan review decision fails', async () => {
    mocks.api.get.mockResolvedValue({ pending: [planReview()] })
    mocks.api.post.mockRejectedValue(new Error('stale'))
    render(<TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} />)
    const approve = await screen.findByRole('button', { name: 'Approve plan' })

    fireEvent.click(approve)
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Approval failed: stale')
    expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/member-1/plan-reviews/pr1',
      { action: 'approve' },
    )
    await waitFor(() => expect(mocks.api.get.mock.calls.length).toBeGreaterThan(1))
  })

  it('renders pending permission requests only and counts them with member approvals', async () => {
    mocks.api.get.mockResolvedValue({ pending: [permission()] })
    const requests = [
      permissionRequest(),
      permissionRequest({
        id: 'perm-bbbbbbbb',
        kind: 'allowed_path',
        allowedPath: '/extra/dir',
        permissionMode: undefined,
        reason: undefined,
      }),
      permissionRequest({ id: 'perm-cccccccc', state: 'approved', permissionMode: 'bypassPermissions' }),
      permissionRequest({ id: 'perm-dddddddd', state: 'rejected', kind: 'allowed_path', allowedPath: '/rejected/path', permissionMode: undefined }),
    ]
    const { container } = render(
      <TeamApprovalsCard rootId="lead-1" sessions={[lead, worker(1)]} permissionRequests={requests} />,
    )

    expect(await screen.findByText('Run ls')).toBeTruthy()
    expect(screen.getByText('Permission requests')).toBeTruthy()
    expect(screen.getByText('Set permission mode to Ask when needed')).toBeTruthy()
    expect(screen.getByText('Needs to run tests unattended')).toBeTruthy()
    expect(screen.getByText('Allow extra path: /extra/dir')).toBeTruthy()
    // Decided (approved / rejected) requests are not listed.
    expect(screen.queryByText('Set permission mode to Allow everything')).toBeNull()
    expect(screen.queryByText('Allow extra path: /rejected/path')).toBeNull()
    expect(container.querySelectorAll('.team-permission-row')).toHaveLength(2)
    // Count covers member approvals + pending permission requests.
    expect(container.querySelector('.side-card-count')?.textContent).toBe('3')
  })

  it('renders the card with only pending permission requests and hides it when none are pending', () => {
    const { unmount } = render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[permissionRequest()]}
      />,
    )
    expect(screen.getByText('Set permission mode to Ask when needed')).toBeTruthy()
    const count = document.querySelector('.side-card-count')?.textContent
    expect(count).toBe('1')
    unmount()

    const hidden = render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[
          permissionRequest({ id: 'perm-cccccccc', state: 'approved' }),
          permissionRequest({ id: 'perm-dddddddd', state: 'rejected' }),
        ]}
      />,
    )
    expect(hidden.container.textContent).toBe('')
  })

  it('approves a permission request, removes it immediately and disables while in flight', async () => {
    let resolvePost!: (value: unknown) => void
    mocks.api.post.mockReturnValue(new Promise((resolve) => { resolvePost = resolve }))
    render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[permissionRequest()]}
      />,
    )

    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement
    fireEvent.click(approve)
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/permission-requests/perm-aaaaaaaa/approve',
      {},
    ))
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {
      resolvePost({ request: permissionRequest({ state: 'approved' }), team: {} })
    })
    // The card hides immediately even though the prop still carries the request.
    await waitFor(() => expect(screen.queryByText('Set permission mode to Ask when needed')).toBeNull())
  })

  it('rejects a permission request without a reason and with a trimmed reason', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    const first = render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[permissionRequest()]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/permission-requests/perm-aaaaaaaa/reject',
      {},
    ))
    await waitFor(() => expect(screen.queryByText('Set permission mode to Ask when needed')).toBeNull())
    first.unmount()

    mocks.api.post.mockReset()
    mocks.api.post.mockResolvedValue({ ok: true })
    render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[permissionRequest({ id: 'perm-bbbbbbbb' })]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add reason' }))
    const reason = screen.getByRole('textbox', { name: 'Reason for rejecting (optional)' })
    fireEvent.change(reason, { target: { value: '  too broad  ' } })
    // Enter must not accidentally reject.
    fireEvent.keyDown(reason, { key: 'Enter' })
    expect(mocks.api.post).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/permission-requests/perm-bbbbbbbb/reject',
      { reason: 'too broad' },
    ))
  })

  it('never sends one row’s reject draft with another row’s Reject and resets the draft on row switch', async () => {
    mocks.api.post.mockResolvedValue({ ok: true })
    render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[
          permissionRequest({ id: 'perm-aaaaaaaa', permissionMode: 'auto' }),
          permissionRequest({ id: 'perm-bbbbbbbb', permissionMode: 'bypassPermissions', reason: undefined }),
        ]}
      />,
    )
    const rowA = screen.getByText('Set permission mode to Ask when needed').closest('li')!
    const rowB = screen.getByText('Set permission mode to Allow everything').closest('li')!

    // Type a reject reason in row A, then reject row B without opening its input.
    fireEvent.click(within(rowA).getByRole('button', { name: 'Add reason' }))
    fireEvent.change(within(rowA).getByRole('textbox', { name: 'Reason for rejecting (optional)' }), {
      target: { value: 'row A draft' },
    })
    fireEvent.click(within(rowB).getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/permission-requests/perm-bbbbbbbb/reject',
      {},
    ))
    // Settling row B cleared the shared reject UI; row A reopens with an empty draft.
    await waitFor(() => expect(screen.queryByText('Set permission mode to Allow everything')).toBeNull())
    expect(within(rowA).queryByRole('textbox')).toBeNull()
    fireEvent.click(within(rowA).getByRole('button', { name: 'Add reason' }))
    expect((within(rowA).getByRole('textbox', { name: 'Reason for rejecting (optional)' }) as HTMLInputElement).value).toBe('')
  })

  it('shows a localized error and keeps the request when a permission decision fails', async () => {
    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error('mid-turn'), {
      code: 'TEAM_PERMISSION_APPLY_FAILED',
      status: 409,
    }))
    render(
      <TeamApprovalsCard
        rootId="lead-1"
        sessions={[lead, worker(0)]}
        permissionRequests={[permissionRequest()]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Could not apply the permission change: mid-turn',
    )
    expect(screen.getByText('Set permission mode to Ask when needed')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false)
  })
})
