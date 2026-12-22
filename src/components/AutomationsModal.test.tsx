// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AutomationView } from '../../shared/automation'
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
    remove: vi.fn(async () => {}),
  },
}))

vi.mock('../hooks/useAutomations', () => ({
  useAutomations: () => mockApi,
}))

import { AutomationsModal } from './AutomationsModal'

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
})

describe('AutomationsModal new-session target', () => {
  it('creates a new-session automation from the selected session setup', async () => {
    render(<AutomationsModal open onClose={() => {}} sessions={sessions} />)

    fireEvent.click(screen.getByRole('button', { name: /New automation/i }))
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
    render(<AutomationsModal open onClose={() => {}} sessions={sessions} />)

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
