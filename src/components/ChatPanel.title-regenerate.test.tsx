// Hover-only "regenerate title" control in the chat panel header. The button
// re-runs the title call with `force: true` and the recent human turns; it
// exists only on a live session (a dormant handle 404s the manager call).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, waitFor } from '@testing-library/react'

const postSpy = vi.fn(async (..._args: unknown[]) => ({ session: { title: 'Regenerated' } }))

vi.mock('../hooks/useWsHub', () => {
  const hub = {
    addListener: () => () => {},
    addSessionListener: () => () => {},
    subscribe: () => () => {},
    setLastMessageUuid: vi.fn(),
    isReplayBurstOpen: () => false,
    send: vi.fn(),
  }
  return { useWsHub: () => hub, useOptionalWsHub: () => hub, useWsHubStatus: () => 'online' as const }
})

vi.mock('../hooks/useApi', () => ({
  api: {
    get: vi.fn(async () => ({ agents: [], isRepo: false, pending: [], messages: [], hasMore: false })),
    post: (...args: unknown[]) => postSpy(...args),
    put: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
  },
}))

// The heavy <Chat> owns the main-session stream; this test only exercises the
// panel header.
vi.mock('./Chat', () => ({ Chat: () => <div data-testid="chat-stub" /> }))

import { ChatPanel } from './ChatPanel'
import { ToastProvider } from './ToastProvider'
import { sessionStoreRegistry } from '../session-store/registry'
import { DEFAULT_GLOBAL_PREFS } from '../types/config'
import type { SessionInfo, SdkMessage } from '../types'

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

function userMsg(uuid: string, text: string): SdkMessage {
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] },
  } as unknown as SdkMessage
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
  postSpy.mockClear()
  postSpy.mockImplementation(async () => ({ session: { title: 'Regenerated' } }))
})

afterEach(async () => {
  await sessionStoreRegistry.clear()
})

function renderPanel(overrides: Partial<SessionInfo> = {}) {
  const session = makeSession('regen-me', overrides)
  return render(
    <ToastProvider>
      <ChatPanel {...basePanelProps} session={session} />
    </ToastProvider>,
  )
}

describe('ChatPanel regenerate title', () => {
  it('sends the recent human turns and force: true from the hover button', async () => {
    const store = sessionStoreRegistry.getOrCreate('regen-me')
    store.dispatch({
      type: 'WINDOW_PAGE',
      at: 'tail',
      generation: 0,
      headSeq: 1,
      messages: [
        { seq: 1, msg: userMsg('u1', 'refactor the auth flow') },
        { seq: 2, msg: userMsg('u2', 'now add tests') },
      ],
      hasMore: false,
      tombstones: [],
    })
    const { getByRole } = renderPanel()

    fireEvent.click(getByRole('button', { name: 'Regenerate title' }))

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/sessions/regen-me/title',
        { description: 'refactor the auth flow now add tests', force: true },
        { timeoutMs: 60_000 },
      )
    })
  })

  it('omits images when the recent window has none', async () => {
    const { getByRole } = renderPanel()
    fireEvent.click(getByRole('button', { name: 'Regenerate title' }))
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/sessions/regen-me/title',
        { description: '', force: true },
        { timeoutMs: 60_000 },
      )
    })
  })

  it('is absent on a non-live session (the manager requires a live handle)', () => {
    const { queryByRole } = renderPanel({ running: false })
    expect(queryByRole('button', { name: 'Regenerate title' })).toBeNull()
  })

  it('is absent on a terminated session', () => {
    const { queryByRole } = renderPanel({ terminated: true })
    expect(queryByRole('button', { name: 'Regenerate title' })).toBeNull()
  })
})