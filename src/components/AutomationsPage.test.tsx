// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AutomationRunRecord, AutomationView } from '../../shared/automation'
import type { SessionInfo } from '../types'

const { mockApi } = vi.hoisted(() => ({
  mockApi: {
    automations: [] as AutomationView[],
    now: 1_000_000,
    loading: false,
    error: null as string | null,
    clearError: vi.fn(),
    refresh: vi.fn(async () => {}),
    create: vi.fn(async (input: unknown) => ({ id: 'aut_new', input })),
    update: vi.fn(async (_id: string, _input: unknown) => ({})),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    run: vi.fn(async () => {}),
    listRuns: vi.fn(async (_id: string, _opts?: unknown) => [] as AutomationRunRecord[]),
    getRun: vi.fn(async (_id: string, _run: number) => ({}) as AutomationRunRecord),
    runUpdate: null as { automationId: string; run: number; now: number } | null,
    remove: vi.fn(async () => {}),
  },
}))

vi.mock('../hooks/useAutomations', () => ({
  useAutomations: () => mockApi,
}))

import { AutomationsPage } from './AutomationsPage'

const sessions = [
  {
    id: 'ses_1',
    title: 'Source session',
    cwd: '/repo',
    model: 'claude-test',
    agent: 'reviewer',
    preset: 'reviewer',
    permissionMode: 'bypassPermissions',
    mcpServerNames: ['github'],
    enabledPlugins: [],
    firstPartyTools: { 'git-tools': true },
  },
] as unknown as SessionInfo[]

function newSessionView(): AutomationView {
  return {
    id: 'aut_1',
    name: 'Nightly',
    createdAt: 1,
    updatedAt: 1,
    cwd: '/repo',
    trigger: { type: 'every', every: '10 minutes' },
    tz: 'UTC',
    action: {
      type: 'prompt',
      prompt: 'Check',
      target: {
        kind: 'new-session',
        title: 'Fresh',
        composition: { cwd: '/repo', model: 'claude-test', permissionMode: 'auto' },
      },
    },
    status: 'active',
    nextDueAt: 2_000_000,
    runCount: 0,
    lastSessionId: 'ses_abcdef123456',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.automations = []
  mockApi.loading = false
  mockApi.error = null
  mockApi.runUpdate = null
  mockApi.listRuns.mockResolvedValue([])
})

describe('AutomationsPage new-session target', () => {
  it('starts the /automation chat draft from the New automation button', () => {
    const onNewAutomation = vi.fn()
    render(<AutomationsPage sessions={sessions} onNewAutomation={onNewAutomation} />)
    fireEvent.click(screen.getAllByRole('button', { name: /New automation/i })[0])
    expect(onNewAutomation).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull()
  })

  it('creates a new-session automation from the selected session setup (session context-menu entry)', async () => {
    render(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} initialSessionId="ses_1" />)

    fireEvent.click(screen.getByRole('tab', { name: 'New session each run' }))

    const workspace = screen.getByLabelText('Workspace directory') as HTMLInputElement
    expect(workspace.value).toBe('/repo')
    expect(screen.getByText(/Model: claude-test/)).toBeTruthy()

    const name = screen.getByLabelText('Name') as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Nightly fresh' } })
    const title = screen.getByLabelText('New session title (optional)') as HTMLInputElement
    fireEvent.change(title, { target: { value: 'Fresh check' } })
    const prompt = screen.getByLabelText('Prompt') as HTMLTextAreaElement
    fireEvent.change(prompt, { target: { value: 'Run a check' } })

    fireEvent.click(screen.getByRole('button', { name: 'Create' }))

    await waitFor(() => expect(mockApi.create).toHaveBeenCalledTimes(1))
    expect(mockApi.create.mock.calls[0][0]).toMatchObject({
      name: 'Nightly fresh',
      cwd: '/repo',
      trigger: { type: 'every', every: '10 minutes' },
      action: {
        type: 'prompt',
        prompt: 'Run a check',
        target: {
          kind: 'new-session',
          title: 'Fresh check',
          composition: {
            cwd: '/repo',
            model: 'claude-test',
            agent: 'reviewer',
            preset: 'reviewer',
            permissionMode: 'bypassPermissions',
            mcpServerNames: ['github'],
            enabledPlugins: [],
            firstPartyTools: { 'git-tools': true },
          },
        },
      },
    })
  })

  it('edits a new-session automation without resending the unchanged target', async () => {
    mockApi.automations = [newSessionView()]
    render(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} />)

    expect(screen.getByText(/New session each run/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const workspace = screen.getByLabelText('Workspace directory') as HTMLInputElement
    expect(workspace.value).toBe('/repo')
    const title = screen.getByLabelText('New session title (optional)') as HTMLInputElement
    expect(title.value).toBe('Fresh')

    const prompt = screen.getByLabelText('Prompt') as HTMLTextAreaElement
    fireEvent.change(prompt, { target: { value: 'Updated prompt' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mockApi.update).toHaveBeenCalledTimes(1))
    expect(mockApi.update.mock.calls[0][0]).toBe('aut_1')
    const update = mockApi.update.mock.calls[0][1] as { action: Record<string, unknown> }
    expect(update.action).toEqual({ type: 'prompt', prompt: 'Updated prompt' })
  })
})

describe('AutomationsPage run history drawer', () => {
  const baseView = (): AutomationView => ({
    id: 'aut_1',
    name: 'Nightly',
    createdAt: 1,
    updatedAt: 1,
    cwd: '/repo',
    trigger: { type: 'every', every: '10 minutes' },
    tz: 'UTC',
    action: { type: 'prompt', prompt: 'Check', target: { kind: 'session', sessionId: 'ses_1' } },
    status: 'active',
    nextDueAt: 2_000_000,
    runCount: 2,
    lastExecutionStatus: 'failed',
    lastDenialCount: 2,
  })

  const historyRuns = (): AutomationRunRecord[] => [
    {
      run: 2,
      trigger: 'manual',
      startedAt: 900,
      finishedAt: 1000,
      attemptCount: 2,
      outcome: 'failed',
      execution: 'failed',
      reasonCode: 'transient-error',
      reason: 'turn reported an error',
      sessionId: 'ses_1',
      messageUuid: 'msg_1',
      messagePreview: 'Run the checks',
      errorCode: 'turn-failed',
      errorMessage: 'model exploded',
      turnSummary: 'partial answer',
      output: 'raw output',
      denials: [
        { kind: 'permission', toolName: 'Bash', detail: 'needs approval', at: 950 },
      ],
      denialCount: 2,
    },
    {
      run: 1,
      trigger: 'scheduled',
      startedAt: 500,
      finishedAt: 600,
      attemptCount: 1,
      outcome: 'fired',
      execution: 'completed',
      sessionId: 'ses_1',
      denials: [],
      denialCount: 0,
    },
  ]

  it('expands history with execution/denial badges, structured errors, denials and links', async () => {
    mockApi.automations = [baseView()]
    mockApi.listRuns.mockResolvedValueOnce(historyRuns())
    const onOpenSession = vi.fn()
    render(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} onOpenSession={onOpenSession} />)

    fireEvent.click(screen.getByRole('button', { name: /History — Nightly/ }))
    await waitFor(() => expect(screen.getByText('Run 2')).toBeTruthy())
    expect(mockApi.listRuns).toHaveBeenCalledWith('aut_1', { limit: 20 })
    expect(screen.getByText('Run history')).toBeTruthy()
    expect(screen.getByText('attempt 2')).toBeTruthy()
    expect(screen.getByText('Delivery: Failed')).toBeTruthy()
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0)
    expect(screen.getByText('2 denied')).toBeTruthy()
    expect(screen.getByText('Error code: turn-failed')).toBeTruthy()
    expect(screen.getByText('Error: model exploded')).toBeTruthy()
    expect(screen.getByText('Summary: partial answer')).toBeTruthy()
    expect(screen.getByText('Output: raw output')).toBeTruthy()
    expect(screen.getByText('Auto-denied requests')).toBeTruthy()
    expect(screen.getByText('Permission')).toBeTruthy()
    expect(screen.getByText('Bash')).toBeTruthy()
    expect(screen.getByText('needs approval')).toBeTruthy()
    expect(screen.getByText('Showing 1 of 2 denials')).toBeTruthy()
    expect(screen.getByText('Run 1')).toBeTruthy()
    expect(screen.getByText('Completed')).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: 'Open session' })[0])
    expect(onOpenSession).toHaveBeenCalledWith('ses_1')
    fireEvent.click(screen.getByRole('button', { name: 'Open message' }))
    expect(onOpenSession).toHaveBeenCalledWith('ses_1', 'msg_1')
  })

  it('filters runs and retries a failed run', async () => {
    mockApi.automations = [baseView()]
    mockApi.listRuns.mockResolvedValueOnce(historyRuns())
    render(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: /History — Nightly/ }))
    await waitFor(() => expect(screen.getByText('Run 2')).toBeTruthy())
    expect(screen.getByText('Run 1')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Problems' }))
    expect(screen.getByText('Run 2')).toBeTruthy()
    expect(screen.queryByText('Run 1')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Denied' }))
    expect(screen.getByText('Run 2')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Problems' }))
    expect(screen.queryByText('Run 1')).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry run' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(screen.getByText('Run 1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry run' }))
    expect(mockApi.run).toHaveBeenCalledWith('aut_1')
  })

  it('reloads history when a matching automation-run-updated signal arrives', async () => {
    mockApi.automations = [baseView()]
    mockApi.listRuns.mockResolvedValue(historyRuns())
    const { rerender } = render(
      <AutomationsPage sessions={sessions} onNewAutomation={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /History — Nightly/ }))
    await waitFor(() => expect(mockApi.listRuns).toHaveBeenCalledTimes(1))

    mockApi.runUpdate = { automationId: 'other', run: 9, now: 1100 }
    rerender(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} />)
    expect(mockApi.listRuns).toHaveBeenCalledTimes(1)

    mockApi.runUpdate = { automationId: 'aut_1', run: 3, now: 1200 }
    rerender(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} />)
    await waitFor(() => expect(mockApi.listRuns).toHaveBeenCalledTimes(2))
  })

  it('keeps loaded history visible when a background refresh fails', async () => {
    mockApi.automations = [baseView()]
    mockApi.listRuns.mockResolvedValueOnce(historyRuns())
    const { rerender } = render(
      <AutomationsPage sessions={sessions} onNewAutomation={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /History — Nightly/ }))
    await waitFor(() => expect(screen.getByText('Run 2')).toBeTruthy())

    mockApi.listRuns.mockRejectedValueOnce(new Error('offline'))
    mockApi.runUpdate = { automationId: 'aut_1', run: 3, now: 1300 }
    rerender(<AutomationsPage sessions={sessions} onNewAutomation={() => {}} />)
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Could not load run history: offline'),
    )
    expect(screen.getByText('Run 2')).toBeTruthy()
  })
})
