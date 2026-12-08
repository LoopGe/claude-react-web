// Double-click inline rename on the chat panel header title. The title span
// itself becomes contentEditable (no field chrome); Enter/blur commits via the
// same PATCH as the sidebar card, Escape discards without sending.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, waitFor } from '@testing-library/react'

const patchSpy = vi.fn(async (..._args: unknown[]) => ({}))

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
    post: vi.fn(async () => ({})),
    put: vi.fn(async () => ({})),
    patch: (...args: unknown[]) => patchSpy(...args),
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
  patchSpy.mockImplementation(async () => ({}))
  void sessionStoreRegistry.clear()
})

afterEach(async () => {
  await sessionStoreRegistry.clear()
})

function renderPanel(overrides: Partial<SessionInfo> = {}) {
  const session = makeSession('rename-me', overrides)
  const onSessionUpdate = vi.fn()
  const view = render(
    <ToastProvider>
      <ChatPanel {...basePanelProps} session={session} onSessionUpdate={onSessionUpdate} />
    </ToastProvider>,
  )
  return { ...view, session, onSessionUpdate }
}

function openTitleEditor(container: HTMLElement, title: string): HTMLElement {
  const label = Array.from(container.querySelectorAll('.chat-panel-title'))
    .find((el) => el.textContent === title)
  expect(label, 'title span rendered').toBeTruthy()
  fireEvent.doubleClick(label!)
  const editor = container.querySelector<HTMLElement>('.chat-panel-title-input')
  expect(editor, 'title span became editable').toBeTruthy()
  expect(editor!.getAttribute('contenteditable')).toBe('true')
  return editor!
}

describe('ChatPanel double-click title rename', () => {
  it('opens in place and PATCHes the trimmed title on blur', async () => {
    const { container, onSessionUpdate } = renderPanel()
    const renamed = makeSession('rename-me', { title: 'Renamed' })
    patchSpy.mockImplementation(async () => ({ session: renamed }))

    const editor = openTitleEditor(container, 'rename-me')
    editor.textContent = '  Renamed  '
    fireEvent.blur(editor)

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith('/sessions/rename-me', { title: 'Renamed' })
    })
    await waitFor(() => {
      expect(onSessionUpdate).toHaveBeenCalledWith(renamed)
    })
  })

  it('commits on Enter through the same blur path, exactly once', async () => {
    const { container } = renderPanel()
    const editor = openTitleEditor(container, 'rename-me')
    editor.textContent = 'Enter Title'
    fireEvent.keyDown(editor, { key: 'Enter' })

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledTimes(1)
      expect(patchSpy).toHaveBeenCalledWith('/sessions/rename-me', { title: 'Enter Title' })
    })
  })

  it('Escape discards the edit and never PATCHes', async () => {
    const { container } = renderPanel()
    const editor = openTitleEditor(container, 'rename-me')
    editor.textContent = 'Discarded'
    fireEvent.keyDown(editor, { key: 'Escape' })
    fireEvent.blur(editor)

    expect(patchSpy).not.toHaveBeenCalled()
    expect(container.querySelector('.chat-panel-title-input')).toBeNull()
    expect(
      Array.from(container.querySelectorAll('.chat-panel-title'))
        .some((el) => el.textContent === 'rename-me'),
    ).toBe(true)
  })

  it('does not send when the title is unchanged', async () => {
    const { container } = renderPanel()
    const editor = openTitleEditor(container, 'rename-me')
    fireEvent.blur(editor)
    expect(patchSpy).not.toHaveBeenCalled()
  })
})