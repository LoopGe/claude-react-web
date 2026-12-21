// The ChatPanel header renders the team breadcrumb for team sessions and
// forwards member switches through the panel's onSelectSession prop.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

const patchSpy = vi.fn(async (..._args: unknown[]) => ({}))

vi.mock('../hooks/useWsHub', () => {
  const hub = {
    addListener: () => () => {},
    addSessionListener: () => () => {},
    subscribe: () => () => {},
    subscribeTeam: () => () => {},
    setLastMessageUuid: vi.fn(),
    isReplayBurstOpen: () => false,
    send: vi.fn(),
  }
  return { useWsHub: () => hub, useOptionalWsHub: () => hub, useWsHubStatus: () => 'online' as const }
})

vi.mock('../hooks/useApi', () => ({
  api: {
    get: vi.fn(async () => ({ agents: [], isRepo: false, pending: [], messages: [], hasMore: false })),
    post: vi.fn(async () => ({})),
    put: vi.fn(async () => ({})),
    patch: (...args: unknown[]) => patchSpy(...args),
    delete: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
  },
}))

vi.mock('./Chat', () => ({ Chat: () => <div data-testid="chat-stub" /> }))

import { ChatPanel } from './ChatPanel'
import { ToastProvider } from './ToastProvider'
import { TeamAttentionProvider } from '../team/team-attention'
import { sessionStoreRegistry } from '../session-store/registry'
import { DEFAULT_GLOBAL_PREFS } from '../types/config'
import type { SessionInfo } from '../types'

const noop = () => {}

function makeSession(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    title: id,
    cwd: '/tmp/' + id,
    running: true,
    working: false,
    terminated: false,
    messageCount: 0,
    permissionMode: 'default',
    model: 'test-model',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    ...overrides,
  } as unknown as SessionInfo
}

const basePanelProps = {
  focused: true,
  globalPrefs: { ...DEFAULT_GLOBAL_PREFS, autoRecap: false },
  onFocus: noop,
  onClose: noop,
  onSessionUpdate: noop,
  onRequestResumeForPanel: noop,
  onClearSession: noop,
  onHandoffSession: noop,
  onCancelHandoff: async () => true,
  onOpenSettingsTab: noop,
  onShowHelp: noop,
  onOpenSettings: noop,
  onCloseSettings: noop,
  onOpenTasksPanel: noop,
  onCloseTasksPanel: noop,
  onOpenSearch: noop,
  onCloseSearch: noop,
  onOpenTerminal: noop,
  onCloseTerminal: noop,
  onOpenWorktree: noop,
  onCloseWorktree: noop,
  snippets: { snippets: [], add: noop, update: noop, remove: noop, reorder: noop } as never,
  onOpenSnippetsManager: noop,
  onSaveCurrentAsSnippet: noop,
}

beforeEach(() => {
  patchSpy.mockClear()
  void sessionStoreRegistry.clear()
})

afterEach(async () => {
  await sessionStoreRegistry.clear()
})

describe('ChatPanel team breadcrumb wiring', () => {
  function teamSessions() {
    const lead = makeSession('lead-1', {
      title: 'Lead plan',
      team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
    })
    const worker = makeSession('worker-1', {
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    return { lead, worker }
  }

  it('switches to the lead when a member panel picks the lead row in the breadcrumb menu', () => {
    const { lead, worker } = teamSessions()
    const onSelectSession = vi.fn()
    render(
      <ToastProvider>
        <TeamAttentionProvider sessions={[lead, worker]}>
          <ChatPanel
            {...basePanelProps}
            session={worker}
            onSelectSession={onSelectSession}
          />
        </TeamAttentionProvider>
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Switch team member: worker' }))
    const menu = screen.getByRole('menu')
    const leadRow = within(menu)
      .getAllByRole('menuitemradio')
      .find((row) => row.textContent?.includes('lead'))!
    fireEvent.click(leadRow)
    expect(onSelectSession).toHaveBeenCalledWith('lead-1')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps the plain title for a non-team session (no breadcrumb suffix)', () => {
    const plain = makeSession('plain-1', { title: 'Plain session' })
    render(
      <ToastProvider>
        <TeamAttentionProvider sessions={[plain]}>
          <ChatPanel {...basePanelProps} session={plain} />
        </TeamAttentionProvider>
      </ToastProvider>,
    )
    expect(screen.getByText('Plain session')).toBeTruthy()
    expect(document.querySelector('.team-breadcrumb-member')).toBeNull()
    expect(document.querySelector('.team-breadcrumb-sep')).toBeNull()
  })

  it('offers the title regenerate button on the lead view only', () => {
    const { lead, worker } = teamSessions()
    const leadView = render(
      <ToastProvider>
        <TeamAttentionProvider sessions={[lead, worker]}>
          <ChatPanel {...basePanelProps} session={lead} />
        </TeamAttentionProvider>
      </ToastProvider>,
    )
    expect(document.querySelector('.chat-panel-title-regen')).toBeTruthy()
    leadView.unmount()

    render(
      <ToastProvider>
        <TeamAttentionProvider sessions={[lead, worker]}>
          <ChatPanel {...basePanelProps} session={worker} />
        </TeamAttentionProvider>
      </ToastProvider>,
    )
    expect(document.querySelector('.chat-panel-title-regen')).toBeNull()
  })
})
