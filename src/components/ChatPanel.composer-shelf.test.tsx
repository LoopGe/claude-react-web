// Composer shelf branch readout: while the agent is isolated in an
// EnterWorktree worktree the chip follows the worktree's branch (fork glyph)
// and opens the Worktree-changes overlay; otherwise it shows the launch
// checkout's branch and stays a plain readout without a dock.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render } from '@testing-library/react'

const refreshSpy = vi.hoisted(() => vi.fn())
const status = vi.hoisted(() => ({
  value: {
    data: {
      isRepo: true,
      repoRoot: '/repo',
      branch: 'main',
      detached: false,
      ahead: 0,
      behind: 0,
      upstream: null,
      state: 'dirty',
      linkedWorktrees: [
        {
          path: '/repo/.claude/worktrees/phase2-claude-plugins',
          branch: 'worktree-phase2-claude-plugins',
          locked: false,
          lockMessage: null,
        },
      ],
      staged: [],
      unstaged: [],
      untracked: [],
    },
    loading: false,
    error: null,
  },
}))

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
    patch: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
  },
}))

vi.mock('../hooks/useGitStatus', () => ({
  useGitStatus: () => ({ ...status.value, refresh: refreshSpy }),
}))

// The heavy <Chat> owns the transcript; the shelf is the one prop this test
// needs rendered, so the stub forwards it and exposes the docked Git segment.
vi.mock('./Chat', () => ({
  Chat: ({ composerShelf, gitSegment }: { composerShelf?: unknown; gitSegment?: string }) => (
    <div data-testid="chat-stub" data-segment={gitSegment}>
      {composerShelf as never}
    </div>
  ),
}))

vi.mock('./SessionStatsPills', () => ({
  SessionStatsPills: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="session-stats" data-session={sessionId} />
  ),
}))

import { ChatPanel } from './ChatPanel'
import { ToastProvider } from './ToastProvider'
import { SidePanelDockContext } from '../side-panel/dock-context'
import { ResourcePaneContext } from '../resources/context'
import { sessionStoreRegistry } from '../session-store/registry'
import { DEFAULT_GLOBAL_PREFS } from '../types/config'
import type { ActiveWorktreeInfo } from '../../shared/session-info'
import type { SessionInfo } from '../types'

const noop = () => {}

function makeSession(id: string, activeWorktree?: ActiveWorktreeInfo): SessionInfo {
  return {
    id,
    title: id,
    cwd: '/repo',
    running: true,
    working: false,
    terminated: false,
    messageCount: 0,
    permissionMode: 'default',
    model: 'test-model',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    ...(activeWorktree ? { activeWorktree } : {}),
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
  onOpenWorktree: vi.fn(),
  onCloseWorktree: noop,
  snippets: { snippets: [], add: noop, update: noop, remove: noop, reorder: noop } as never,
  onOpenSnippetsManager: noop,
  onSaveCurrentAsSnippet: noop,
}

beforeEach(() => {
  refreshSpy.mockClear()
  ;(basePanelProps.onOpenWorktree as ReturnType<typeof vi.fn>).mockClear()
  void sessionStoreRegistry.clear()
})

afterEach(async () => {
  await sessionStoreRegistry.clear()
})

function renderPanel(activeWorktree?: ActiveWorktreeInfo) {
  return render(
    <ToastProvider>
      <ChatPanel {...basePanelProps} session={makeSession('s1', activeWorktree)} />
    </ToastProvider>,
  )
}

const worktree = (overrides: Partial<ActiveWorktreeInfo> = {}): ActiveWorktreeInfo => ({
  name: 'phase2-claude-plugins',
  path: '/repo/.claude/worktrees/phase2-claude-plugins',
  branch: 'worktree-phase2-claude-plugins',
  ...overrides,
})

function chip(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('.composer-shelf-branch')
  expect(el, 'branch chip rendered').toBeTruthy()
  return el!
}

describe('composer shelf branch readout', () => {
  it('follows the server-reported worktree branch and opens the worktree view', () => {
    const { container } = renderPanel(worktree())
    const el = chip(container)

    expect(el.textContent).toBe('worktree-phase2-claude-plugins')
    expect(el.tagName).toBe('BUTTON')
    expect(el.getAttribute('aria-label')).toContain('worktree-phase2-claude-plugins')
    expect(el.querySelector('svg')?.getAttribute('class')).toContain('git-fork')

    fireEvent.click(el)
    expect(basePanelProps.onOpenWorktree).toHaveBeenCalledWith('s1')
  })

  it('shows the provider-reported branch name verbatim (renamed worktree branch)', () => {
    const { container } = renderPanel(worktree({ name: 'cua-windows-helper', branch: 'm1-app-auth' }))
    expect(chip(container).textContent).toBe('m1-app-auth')
  })

  it('falls back to the EnterWorktree branch convention when the provider has no branch', () => {
    const { container } = renderPanel(worktree({ branch: null }))
    expect(chip(container).textContent).toBe('worktree-phase2-claude-plugins')
  })

  it('refreshes the git snapshot when a worktree becomes active', () => {
    renderPanel(worktree())
    expect(refreshSpy).toHaveBeenCalled()
  })

  it('reveals the docked Git worktree segment when the dock is available', () => {
    const openResource = vi.fn(() => ({ status: 'opened' as const, tabId: 't1' }))
    const { container } = render(
      <ToastProvider>
        <SidePanelDockContext.Provider value={true}>
          <ResourcePaneContext.Provider value={{ store: {} as never, registry: {} as never, openResource }}>
            <ChatPanel {...basePanelProps} session={makeSession('s1', worktree())} />
          </ResourcePaneContext.Provider>
        </SidePanelDockContext.Provider>
      </ToastProvider>,
    )

    fireEvent.click(chip(container))
    expect(openResource).toHaveBeenCalledWith('s1', expect.stringContaining('git'))
    expect(basePanelProps.onOpenWorktree).not.toHaveBeenCalled()
    const stub = container.querySelector('[data-testid="chat-stub"]')
    expect(stub?.getAttribute('data-segment')).toBe('worktree')
  })

  it('shows the launch checkout branch when no worktree is active', () => {
    const { container } = renderPanel()
    const el = chip(container)

    expect(el.textContent).toBe('main')
    expect(el.querySelector('svg')?.getAttribute('class')).toContain('git-branch')
    // No dock and no resource host in this harness: a plain readout.
    expect(el.tagName).toBe('SPAN')
  })

  it('mounts session stats on the same shelf row, immediately left of the model chip', () => {
    const { container } = renderPanel()
    const stats = container.querySelector('[data-testid="session-stats"]')
    const model = container.querySelector('.chat-panel-model-badge')
    expect(stats).not.toBeNull()
    expect(stats?.getAttribute('data-session')).toBe('s1')
    expect(model).not.toBeNull()
    expect(stats?.nextElementSibling).toBe(model)
  })
})