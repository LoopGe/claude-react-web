import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigResponse } from './types/config'
import type { NewSessionForm, SessionInfo } from './types'

const h = vi.hoisted(() => {
  const listeners = new Set<(frame: unknown) => void>()
  const hub = {
    addListener: (fn: (frame: unknown) => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    addSessionListener: () => () => undefined,
    subscribe: () => () => undefined,
    subscribeSubagentTranscript: () => () => undefined,
  }
  return {
    listeners,
    hub,
    config: null as ConfigResponse | null,
    refreshedConfig: null as ConfigResponse | null,
    refreshError: null as Error | null,
    fetchConfig: vi.fn(),
    isMobile: false,
    get: vi.fn(),
    post: vi.fn(),
    request: vi.fn(),
    create: vi.fn(),
    del: vi.fn(),
  }
})

vi.mock('./hooks/useWsHub', () => ({
  useWsHub: () => h.hub,
  useWsHubStatus: () => 'online',
  // useUpdateInfo reads the optional hub for live update-info frames; these
  // tests exercise REST-only session creation, so no hub is mounted.
  useOptionalWsHub: () => null,
}))

vi.mock('./hooks/useIsMobile', () => ({
  useIsMobile: () => h.isMobile,
}))

vi.mock('./state/modelOptionsStore', () => ({
  fetchConfig: h.fetchConfig,
  peekConfig: () => h.config,
  markConfigStale: vi.fn(),
  patchConfigCache: vi.fn(),
  subscribeModelOptions: () => () => undefined,
}))

vi.mock('./hooks/useApi', () => ({
  apiRequest: h.request,
  api: {
    get: h.get,
    post: h.post,
    put: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    delete: h.del,
  },
}))

vi.mock('./components/SetupPage', () => ({
  SetupPage: ({ onConfigured }: { onConfigured: (value: { openNewSession: boolean }) => Promise<void> }) => (
    <div>
      <button onClick={() => void onConfigured({ openNewSession: true })}>Finish setup</button>
      <button onClick={() => void onConfigured({ openNewSession: false })}>Skip setup</button>
    </div>
  ),
}))

vi.mock('./components/session-list/NewSessionDialog', () => ({
  NewSessionDialog: ({ onSubmit, onCancel, initialGroupId }: {
    onSubmit: (form: NewSessionForm) => void
    onCancel: () => void
    initialGroupId?: string
  }) => (
    <div role="dialog" aria-label="New session dialog" data-initial-group-id={initialGroupId ?? ''}>
      <button onClick={() => onSubmit({
        provider: 'claude',
        cwd: '/explicit/project',
        model: 'explicit-model',
        permissionMode: 'default',
        groupId: 'g1',
      })}>Submit grouped session</button>
      <button onClick={() => onSubmit({
        provider: 'claude',
        cwd: '/explicit/project',
        model: 'explicit-model',
        permissionMode: 'default',
        newGroupName: 'Team',
      })}>Submit new-group session</button>
      <button onClick={onCancel}>Cancel dialog</button>
    </div>
  ),
}))

vi.mock('./components/ChatPanel', () => ({
  ChatPanel: ({ session, focused, terminalOpen }: { session: SessionInfo; focused: boolean; terminalOpen?: boolean }) => (
    <div
      data-testid="chat-panel"
      data-session-id={session.id}
      data-focused={String(focused)}
      data-terminal-open={String(!!terminalOpen)}
    />
  ),
}))

vi.mock('./components/SessionNavStrip', () => ({
  SessionNavStrip: () => null,
  SessionNavTabGhost: () => null,
  SessionNavChipGhost: () => null,
}))

import { App } from './App'
import { PluginRegistryProvider } from './app-plugins/PluginRegistryProvider'
import { ToastProvider } from './components/ToastProvider'
import { ToastHost } from './components/ToastHost'
import { ResourcePaneProvider } from './resources/ResourcePaneProvider'
import { emitProfilesChanged } from './utils/profiles-events'

function config(configured: boolean, cwd = '/fresh/default', model = 'fresh-model'): ConfigResponse {
  return {
    configured,
    defaults: { cwd, model },
    models: [model],
  } as ConfigResponse
}

function session(id: string, form: NewSessionForm): SessionInfo {
  return {
    id,
    provider: form.provider,
    cwd: form.cwd,
    model: form.model,
    permissionMode: form.permissionMode,
    createdAt: 1,
    lastActivityAt: 1,
    subscribers: 0,
    messageCount: 0,
    running: true,
    terminated: false,
    working: false,
    phase: 'idle',
  } as SessionInfo
}

function renderApp() {
  return render(
    <ToastProvider>
      <PluginRegistryProvider>
        <ResourcePaneProvider>
          <App />
          <ToastHost />
        </ResourcePaneProvider>
      </PluginRegistryProvider>
    </ToastProvider>,
  )
}

function emitSnapshot(sessions: SessionInfo[]) {
  act(() => {
    for (const listener of h.listeners) listener({ kind: 'sessions-snapshot', sessions })
  })
}

/** Seed the ui-state GET mocks with a group layout (shared by the sidebar,
 *  group-menu, and any future describe that needs groups). */
function configureGroups(groups: Array<{ id: string; name: string; sessionIds: string[] }>) {
  const uiState = { groups, sidebarOrder: [], collapsedGroups: {} }
  h.get.mockImplementation(async (path: string) => {
    if (path === '/app-plugins') return { plugins: [] }
    if (path === '/ui-state') return { uiState }
    if (path === '/snippets') return { snippets: [] }
    if (path === '/mcp-config') {
      return { servers: [{ name: 'enabled-server', enabled: true }, { name: 'disabled-server', enabled: false }] }
    }
    return {}
  })
  h.request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/ui-state' && (!init?.method || init.method === 'GET')) return { uiState }
    return {}
  })
}

beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.history.replaceState(null, '', '/')
    h.listeners.clear()
    h.config = config(false, '/old/default', 'old-model')
    h.refreshedConfig = config(true)
    h.refreshError = null
    h.isMobile = false
    h.fetchConfig.mockImplementation(async (opts?: { force?: boolean }) => {
      if (opts?.force && h.refreshError) throw h.refreshError
      if (opts?.force && h.refreshedConfig) h.config = h.refreshedConfig
      if (!h.config) throw new Error('no test config')
      return h.config
    })
    h.create.mockImplementation(async (form: NewSessionForm) => session('created-default', form))
    h.post.mockImplementation(async (path: string, body?: unknown) => {
      if (path === '/sessions') return { session: await h.create(body as NewSessionForm) }
      return {}
    })
    h.get.mockImplementation(async (path: string) => {
      if (path === '/app-plugins') return { plugins: [] }
      if (path === '/ui-state') return { uiState: { groups: [], sidebarOrder: [], collapsedGroups: {} } }
      if (path === '/snippets') return { snippets: [] }
      if (path === '/mcp-config') {
        return { servers: [{ name: 'enabled-server', enabled: true }, { name: 'disabled-server', enabled: false }] }
      }
      return {}
    })
    h.request.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/ui-state' && (!init?.method || init.method === 'GET')) {
        return { uiState: { groups: [], sidebarOrder: [], collapsedGroups: {} } }
      }
      return {}
    })
})

describe('default session creation after setup', () => {
  it('creates and focuses a session with the refreshed defaults instead of opening the dialog', async () => {
    window.localStorage.setItem('claude-react-web:recent-cwds', JSON.stringify(['/recent/project']))
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }))

    const panel = await screen.findByTestId('chat-panel')
    expect(panel.dataset.sessionId).toBe('created-default')
    expect(panel.dataset.focused).toBe('true')
    expect(h.create).toHaveBeenCalledOnce()
    expect(h.fetchConfig.mock.calls.filter(([opts]) => (opts as { force?: boolean } | undefined)?.force)).toHaveLength(1)
    expect(h.create).toHaveBeenCalledWith({
      cwd: '/fresh/default',
      model: 'fresh-model',
      permissionMode: 'auto',
      enabledMcpServers: ['enabled-server'],
      groupId: undefined,
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('lets the server apply current defaults when the post-setup refresh fails', async () => {
    h.refreshError = new Error('config offline')
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }))

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({
      cwd: undefined,
      model: undefined,
    }))
  })

  it('does not create a session when setup is skipped', async () => {
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Skip setup' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Skip setup' })).toBeNull())
    expect(h.create).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('leaves setup and shows the existing error toast when default creation fails', async () => {
    h.create.mockRejectedValue(new Error('spawn failed'))
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }))

    await screen.findByText("Couldn't create session: spawn failed")
    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('chat-panel')).toBeNull()
  })
})

describe('setup gate when switching to a tokenless profile', () => {
  it('keeps the app shell and applies the tokenless profile defaults', async () => {
    h.config = config(true)
    h.refreshedConfig = h.config
    renderApp()
    emitSnapshot([])
    await waitFor(() => expect(document.querySelector('.brand-search')).not.toBeNull())

    h.refreshedConfig = {
      ...config(false, '/tokenless/cwd', 'tokenless-model'),
      hasAnyConfiguredProfile: true,
    }
    await act(async () => {
      emitProfilesChanged()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'New' }))
    fireEvent.click(await screen.findByText('New Session (Default)'))
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/tokenless/cwd',
      model: 'tokenless-model',
    }))
  })

  it('still gates on setup when no profile has a credential', async () => {
    h.config = { ...config(false), hasAnyConfiguredProfile: false }
    h.refreshedConfig = h.config
    renderApp()
    expect(await screen.findByRole('button', { name: 'Finish setup' })).toBeTruthy()
  })
})

describe('effective default provider on non-dialog create paths', () => {
  it('post-setup auto-create omits provider so the server default governs', async () => {
    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }))

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    expect(h.create.mock.calls[0][0]).not.toHaveProperty('provider')
  })

  it('quick-create omits provider so the server default governs', async () => {
    h.config = config(true)
    h.refreshedConfig = h.config
    renderApp()
    emitSnapshot([])

    fireEvent.click(await screen.findByRole('button', { name: 'New' }))
    fireEvent.click(await screen.findByText('New Session (Default)'))

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    expect(h.create.mock.calls[0][0]).not.toHaveProperty('provider')
  })
})

describe('default session creation from the sidebar', () => {
  async function clickDefaultCreate() {
    fireEvent.click(await screen.findByRole('button', { name: 'New' }))
    fireEvent.click(await screen.findByText('New Session (Default)'))
  }

  async function clickSessionCard(id: string) {
    await waitFor(() => {
      expect(document.querySelector(`[data-session-card-id="${id}"] .session-item`)).not.toBeNull()
    })
    fireEvent.click(document.querySelector(`[data-session-card-id="${id}"] .session-item`)!)
  }

  beforeEach(() => {
    h.config = config(true)
    h.refreshedConfig = h.config
  })

  it('uses defaults rather than recents and opens the created session without a dialog', async () => {
    window.localStorage.setItem('claude-react-web:recent-cwds', JSON.stringify(['/recent/project']))
    renderApp()
    emitSnapshot([])

    await clickDefaultCreate()

    const panel = await screen.findByTestId('chat-panel')
    expect(panel.dataset.sessionId).toBe('created-default')
    expect(h.create).toHaveBeenCalledWith({
      cwd: '/fresh/default',
      model: 'fresh-model',
      permissionMode: 'auto',
      enabledMcpServers: ['enabled-server'],
      groupId: undefined,
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('waits for the in-flight config refresh before using sidebar defaults', async () => {
    renderApp()
    emitSnapshot([])
    await screen.findByRole('button', { name: 'New' })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.fetchConfig.mockImplementation(async () => {
      await gate
      h.config = config(true, '/latest/default', 'latest-model')
      return h.config
    })

    await clickDefaultCreate()
    expect(h.create).not.toHaveBeenCalled()
    release()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/latest/default',
      model: 'latest-model',
    }))
    expect(h.fetchConfig).toHaveBeenCalledWith({ force: true })
  })

  it('does not silently disable MCP when its config cannot be read', async () => {
    h.get.mockImplementation(async (path: string) => {
      if (path === '/mcp-config') throw new Error('mcp offline')
      if (path === '/app-plugins') return { plugins: [] }
      if (path === '/ui-state') return { uiState: { groups: [], sidebarOrder: [], collapsedGroups: {} } }
      if (path === '/snippets') return { snippets: [] }
      return {}
    })
    renderApp()
    emitSnapshot([])

    await clickDefaultCreate()
    expect(h.create).not.toHaveBeenCalled()
    await screen.findByText("Couldn't load MCP servers: mcp offline")
  })

  it('creates without a global MCP selection when the optional router is absent', async () => {
    h.get.mockImplementation(async (path: string) => {
      if (path === '/mcp-config') throw Object.assign(new Error('not found'), { status: 404 })
      if (path === '/app-plugins') return { plugins: [] }
      if (path === '/ui-state') return { uiState: { groups: [], sidebarOrder: [], collapsedGroups: {} } }
      if (path === '/snippets') return { snippets: [] }
      return {}
    })
    renderApp()
    emitSnapshot([])

    await clickDefaultCreate()

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ enabledMcpServers: [] }))
  })

  it('closes the mobile drawer after starting default creation', async () => {
    h.isMobile = true
    renderApp()
    emitSnapshot([])
    fireEvent.click(await screen.findByRole('button', { name: 'Open sessions' }))
    expect(document.querySelector('.app')?.classList.contains('drawer-open')).toBe(true)

    await clickDefaultCreate()

    await screen.findByTestId('chat-panel')
    expect(document.querySelector('.app')?.classList.contains('drawer-open')).toBe(false)
  })

  it('keeps the mobile drawer open when default creation cannot start', async () => {
    h.isMobile = true
    h.get.mockImplementation(async (path: string) => {
      if (path === '/mcp-config') throw new Error('mcp offline')
      if (path === '/app-plugins') return { plugins: [] }
      if (path === '/ui-state') return { uiState: { groups: [], sidebarOrder: [], collapsedGroups: {} } }
      if (path === '/snippets') return { snippets: [] }
      return {}
    })
    renderApp()
    emitSnapshot([])
    fireEvent.click(await screen.findByRole('button', { name: 'Open sessions' }))

    await clickDefaultCreate()

    await screen.findByText("Couldn't load MCP servers: mcp offline")
    expect(h.create).not.toHaveBeenCalled()
    expect(document.querySelector('.app')?.classList.contains('drawer-open')).toBe(true)
  })

  it('closes the drawer when the viewport becomes mobile during creation', async () => {
    let finishCreate!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => new Promise<SessionInfo>((resolve) => {
      finishCreate = () => resolve(session('created-default', form))
    }))
    renderApp()
    emitSnapshot([])
    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    h.isMobile = true
    emitSnapshot([])
    fireEvent.click(await screen.findByRole('button', { name: 'Open sessions' }))
    expect(document.querySelector('.app')?.classList.contains('drawer-open')).toBe(true)

    await act(async () => {
      finishCreate(session('created-default', { provider: 'claude' }))
      await Promise.resolve()
    })

    expect(document.querySelector('.app')?.classList.contains('drawer-open')).toBe(false)
  })

  it('suppresses duplicate creates while the first request is in flight', async () => {
    const forms: NewSessionForm[] = []
    let finishFirst!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => {
      forms.push(form)
      if (forms.length > 1) return Promise.resolve(session('created-second', form))
      return new Promise<SessionInfo>((resolve) => {
        finishFirst = resolve
      })
    })
    renderApp()
    emitSnapshot([])

    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    await clickDefaultCreate()
    expect(h.create).toHaveBeenCalledOnce()

    finishFirst(session('created-default', forms[0]))
    await screen.findByTestId('chat-panel')
    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2))
  })

  it('opens an ordinary group-targeted create when the ungrouped view has not changed', async () => {
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ['g-existing'] }])
    renderApp()
    emitSnapshot([
      session('ungrouped-existing', { provider: 'claude' }),
      session('g-existing', { provider: 'claude' }),
    ])
    await clickSessionCard('ungrouped-existing')
    await screen.findByTestId('chat-panel')
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    fireEvent.click(screen.getByText('New session…', { exact: true }))

    fireEvent.click(await screen.findByRole('button', { name: 'Submit grouped session' }))

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
    expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['created-default'])
  })

  it('opens a session that creates a new group when the ungrouped view has not changed', async () => {
    renderApp()
    emitSnapshot([session('ungrouped-existing', { provider: 'claude' })])
    await clickSessionCard('ungrouped-existing')
    await screen.findByTestId('chat-panel')
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    fireEvent.click(screen.getByText('New session…', { exact: true }))

    fireEvent.click(await screen.findByRole('button', { name: 'Submit new-group session' }))

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
    expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['created-default'])
    expect(screen.getByRole('button', { name: 'Open group Team' })).toBeTruthy()
  })

  it('adds the default session to the active group when it has capacity', async () => {
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ['existing'] }])
    renderApp()
    emitSnapshot([session('existing', { provider: 'claude' })])
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Team' }))
    await screen.findByTestId('chat-panel')

    await clickDefaultCreate()

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    const panels = await screen.findAllByTestId('chat-panel')
    expect(panels.map((panel) => panel.dataset.sessionId)).toContain('created-default')
    await waitFor(() => expect(document.querySelector('.group-header-count')?.textContent).toBe('2'))
  })

  it('preserves invocation-time membership when the user switches groups during creation', async () => {
    configureGroups([
      { id: 'a', name: 'Alpha', sessionIds: ['a-existing'] },
      { id: 'b', name: 'Beta', sessionIds: ['b-existing'] },
    ])
    let finishCreate!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => new Promise<SessionInfo>((resolve) => {
      finishCreate = () => resolve(session('created-default', form))
    }))
    renderApp()
    emitSnapshot([
      session('a-existing', { provider: 'claude' }),
      session('b-existing', { provider: 'claude' }),
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Alpha' }))
    await screen.findByTestId('chat-panel')

    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'Open group Beta' }))
    await waitFor(() => {
      const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
      expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['b-existing'])
    })
    await act(async () => {
      finishCreate(session('created-default', { provider: 'claude' }))
      await Promise.resolve()
    })

    await waitFor(() => {
      const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
      expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['b-existing'])
    })
    const counts = Array.from(document.querySelectorAll('.group-header-count')).map((el) => el.textContent)
    expect(counts).toEqual(['2', '1'])
  })

  it('keeps the invocation-time group target while config is loading', async () => {
    configureGroups([
      { id: 'a', name: 'Alpha', sessionIds: ['a-existing'] },
      { id: 'b', name: 'Beta', sessionIds: ['b-existing'] },
    ])
    renderApp()
    emitSnapshot([
      session('a-existing', { provider: 'claude' }),
      session('b-existing', { provider: 'claude' }),
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Alpha' }))
    await screen.findByTestId('chat-panel')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    h.fetchConfig.mockImplementation(async () => {
      await gate
      return h.config
    })

    await clickDefaultCreate()
    fireEvent.click(screen.getByRole('button', { name: 'Open group Beta' }))
    release()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())

    const counts = Array.from(document.querySelectorAll('.group-header-count')).map((el) => el.textContent)
    expect(counts).toEqual(['2', '1'])
    await waitFor(() => {
      const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
      expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['b-existing'])
    })
  })

  it('does not replace an ungrouped view with a group-targeted create that was started elsewhere', async () => {
    configureGroups([{ id: 'a', name: 'Alpha', sessionIds: ['a-existing'] }])
    let finishCreate!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => new Promise<SessionInfo>((resolve) => {
      finishCreate = () => resolve(session('created-default', form))
    }))
    renderApp()
    emitSnapshot([
      session('a-existing', { provider: 'claude' }),
      session('ungrouped-existing', { provider: 'claude' }),
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Alpha' }))
    await screen.findByTestId('chat-panel')

    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    await clickSessionCard('ungrouped-existing')
    await waitFor(() => {
      const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
      expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['ungrouped-existing'])
    })
    await act(async () => {
      finishCreate(session('created-default', { provider: 'claude' }))
      await Promise.resolve()
    })

    const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
    expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['ungrouped-existing'])
  })

  it('opens the created session when the origin session was removed during creation', async () => {
    let finishCreate!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => new Promise<SessionInfo>((resolve) => {
      finishCreate = () => resolve(session('created-default', form))
    }))
    renderApp()
    emitSnapshot([session('origin-removed', { provider: 'claude' })])
    await clickSessionCard('origin-removed')
    await screen.findByTestId('chat-panel')

    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    emitSnapshot([])
    await act(async () => {
      finishCreate(session('created-default', { provider: 'claude' }))
      await Promise.resolve()
    })

    const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
    expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['created-default'])
  })

  it('preserves a replacement selection made after the origin session was removed', async () => {
    let finishCreate!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => new Promise<SessionInfo>((resolve) => {
      finishCreate = () => resolve(session('created-default', form))
    }))
    renderApp()
    emitSnapshot([
      session('origin-removed', { provider: 'claude' }),
      session('replacement', { provider: 'claude' }),
    ])
    await clickSessionCard('origin-removed')
    await screen.findByTestId('chat-panel')

    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    emitSnapshot([session('replacement', { provider: 'claude' })])
    await clickSessionCard('replacement')
    await act(async () => {
      finishCreate(session('created-default', { provider: 'claude' }))
      await Promise.resolve()
    })

    const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
    expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['replacement'])
  })

  it('preserves a newly selected ungrouped session when default creation completes', async () => {
    let finishCreate!: (value: SessionInfo) => void
    h.create.mockImplementation((form: NewSessionForm) => new Promise<SessionInfo>((resolve) => {
      finishCreate = () => resolve(session('created-default', form))
    }))
    renderApp()
    emitSnapshot([
      session('ungrouped-a', { provider: 'claude' }),
      session('ungrouped-b', { provider: 'claude' }),
    ])
    await clickSessionCard('ungrouped-a')
    await screen.findByTestId('chat-panel')

    await clickDefaultCreate()
    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    await clickSessionCard('ungrouped-b')
    await act(async () => {
      finishCreate(session('created-default', { provider: 'claude' }))
      await Promise.resolve()
    })

    const visible = Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
    expect(visible.map((panel) => (panel as HTMLElement).dataset.sessionId)).toEqual(['ungrouped-b'])
  })

  const visibleIds = () =>
    Array.from(document.querySelectorAll('.panel-slot:not(.panel-slot-cached) [data-testid="chat-panel"]'))
      .map((panel) => (panel as HTMLElement).dataset.sessionId)

  it('a group of any size joins the default-created session and shows it alone', async () => {
    const ids = ['existing-1', 'existing-2', 'existing-3', 'existing-4']
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ids }])
    renderApp()
    emitSnapshot(ids.map((id) => session(id, { provider: 'claude' })))
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Team' }))
    await waitFor(() => expect(visibleIds()).toEqual(['existing-1']))

    await clickDefaultCreate()

    await waitFor(() => expect(h.create).toHaveBeenCalledOnce())
    // handleCreate opens a create made from a group view only when the new
    // session joined that group, so showing it proves the join.
    await waitFor(() => expect(visibleIds()).toEqual(['created-default']))
  })

  it('shows one group member at a time and returns to the last one viewed', async () => {
    configureGroups([
      { id: 'g1', name: 'Team', sessionIds: ['a1', 'a2', 'a3'] },
      { id: 'g2', name: 'Other', sessionIds: ['b1'] },
    ])
    renderApp()
    emitSnapshot(['a1', 'a2', 'a3', 'b1'].map((id) => session(id, { provider: 'claude' })))

    fireEvent.click(await screen.findByRole('button', { name: 'Open group Team' }))
    await waitFor(() => expect(visibleIds()).toEqual(['a1']))
    await clickSessionCard('a2')
    await waitFor(() => expect(visibleIds()).toEqual(['a2']))

    fireEvent.click(screen.getByRole('button', { name: 'Open group Other' }))
    await waitFor(() => expect(visibleIds()).toEqual(['b1']))
    fireEvent.click(screen.getByRole('button', { name: 'Open group Team' }))
    await waitFor(() => expect(visibleIds()).toEqual(['a2']))
  })
})

describe('new session in group from the group context menu', () => {
  async function openGroupMenu(groupName: string) {
    fireEvent.contextMenu(await screen.findByRole('button', { name: `Open group ${groupName}` }))
  }

  beforeEach(() => {
    h.config = config(true)
    h.refreshedConfig = h.config
  })

  it('opens the dialog pre-targeted at the right-clicked group, not the active one', async () => {
    configureGroups([
      { id: 'a', name: 'Alpha', sessionIds: ['a-existing'] },
      { id: 'b', name: 'Beta', sessionIds: ['b-existing'] },
    ])
    renderApp()
    emitSnapshot([
      session('a-existing', { provider: 'claude' }),
      session('b-existing', { provider: 'claude' }),
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Alpha' }))
    await screen.findByTestId('chat-panel')

    await openGroupMenu('Beta')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New session in this group…' }))

    const dialog = await screen.findByRole('dialog', { name: 'New session dialog' })
    expect(dialog.getAttribute('data-initial-group-id')).toBe('b')
  })

  it('clears the menu prefill when the dialog is cancelled', async () => {
    configureGroups([
      { id: 'a', name: 'Alpha', sessionIds: ['a-existing'] },
      { id: 'b', name: 'Beta', sessionIds: ['b-existing'] },
    ])
    renderApp()
    emitSnapshot([
      session('a-existing', { provider: 'claude' }),
      session('b-existing', { provider: 'claude' }),
    ])
    fireEvent.click(await screen.findByRole('button', { name: 'Open group Alpha' }))
    await screen.findByTestId('chat-panel')

    await openGroupMenu('Beta')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New session in this group…' }))
    await screen.findByRole('dialog', { name: 'New session dialog' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // A plain open falls back to the ACTIVE group (Alpha) — the cancelled
    // menu pick must not leak into the next dialog.
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    fireEvent.click(screen.getByText('New session…', { exact: true }))
    const dialog = await screen.findByRole('dialog', { name: 'New session dialog' })
    expect(dialog.getAttribute('data-initial-group-id')).toBe('a')
  })

  it('keeps the create row enabled however many sessions a group holds', async () => {
    const ids = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ids }])
    renderApp()
    emitSnapshot(ids.map((id) => session(id, { provider: 'claude' })))

    await openGroupMenu('Team')
    const row = await screen.findByRole('menuitem', { name: 'New session in this group…' })
    expect((row as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('empty group header opens the new-session dialog', () => {
  beforeEach(() => {
    h.config = config(true)
    h.refreshedConfig = h.config
  })

  it('opens the dialog pre-targeted at the empty group on click', async () => {
    configureGroups([{ id: 'e', name: 'Empty', sessionIds: [] }])
    renderApp()
    // The sidebar shows group sections only when at least one session exists.
    emitSnapshot([session('u1', { provider: 'claude' })])

    fireEvent.click(await screen.findByRole('button', { name: 'New session in group Empty' }))
    const dialog = await screen.findByRole('dialog', { name: 'New session dialog' })
    expect(dialog.getAttribute('data-initial-group-id')).toBe('e')
  })

  it('opens the pre-targeted dialog for an empty group on mobile too', async () => {
    h.isMobile = true
    configureGroups([{ id: 'e', name: 'Empty', sessionIds: [] }])
    renderApp()
    emitSnapshot([session('u1', { provider: 'claude' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Open sessions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'New session in group Empty' }))
    const dialog = await screen.findByRole('dialog', { name: 'New session dialog' })
    expect(dialog.getAttribute('data-initial-group-id')).toBe('e')
  })

  it('opens the dialog from Enter and keeps non-empty groups activating', async () => {
    configureGroups([
      { id: 'e', name: 'Empty', sessionIds: [] },
      { id: 'g1', name: 'Team', sessionIds: ['a1'] },
    ])
    renderApp()
    emitSnapshot([session('a1', { provider: 'claude' })])

    const emptyHeader = await screen.findByRole('button', { name: 'New session in group Empty' })
    fireEvent.keyDown(emptyHeader, { key: 'Enter' })
    const dialog = await screen.findByRole('dialog', { name: 'New session dialog' })
    expect(dialog.getAttribute('data-initial-group-id')).toBe('e')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Open group Team' }))
    await waitFor(() => expect(screen.getByTestId('chat-panel').dataset.sessionId).toBe('a1'))
  })
})

describe('delete group from the group context menu', () => {
  async function openDeleteConfirm(groupName: string) {
    fireEvent.contextMenu(await screen.findByRole('button', { name: `Open group ${groupName}` }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete group' }))
    return screen.findByRole('dialog', { name: 'Delete group?' })
  }

  beforeEach(() => {
    h.config = config(true)
    h.refreshedConfig = h.config
    h.del.mockImplementation(async () => ({}))
  })

  it('keeps the sessions alive by default — they fall back to Ungrouped', async () => {
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ['e1', 'e2'] }])
    renderApp()
    emitSnapshot([session('e1', { provider: 'claude' }), session('e2', { provider: 'claude' })])

    await openDeleteConfirm('Team')
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Open group Team' })).toBeNull()
    })
    // No server DELETE: the sessions become ungrouped, not deleted.
    expect(h.del).not.toHaveBeenCalled()
    expect(document.querySelector('[data-session-card-id="e1"]')).not.toBeNull()
    expect(document.querySelector('[data-session-card-id="e2"]')).not.toBeNull()
  })

  it('deletes every member when "Also delete…" is ticked', async () => {
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ['e1', 'e2'] }])
    renderApp()
    emitSnapshot([session('e1', { provider: 'claude' }), session('e2', { provider: 'claude' })])

    await openDeleteConfirm('Team')
    const box = screen.getByRole('checkbox') as HTMLInputElement
    fireEvent.click(box)
    expect(box.checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(h.del).toHaveBeenCalledTimes(2)
    })
    expect(h.del.mock.calls.map((c) => c[0]).sort()).toEqual(['/sessions/e1', '/sessions/e2'])
    expect(screen.queryByRole('button', { name: 'Open group Team' })).toBeNull()
  })

  it('skips member ids another tab already deleted instead of 404ing', async () => {
    configureGroups([{ id: 'g1', name: 'Team', sessionIds: ['e1', 'gone'] }])
    renderApp()
    emitSnapshot([session('e1', { provider: 'claude' })])

    await openDeleteConfirm('Team')
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(h.del).toHaveBeenCalledTimes(1))
    expect(h.del.mock.calls[0][0]).toBe('/sessions/e1')
  })
})

describe('terminal shortcut capability gating', () => {
  async function focusSession(id: string) {
    await waitFor(() => {
      expect(document.querySelector(`[data-session-card-id="${id}"] .session-item`)).not.toBeNull()
    })
    fireEvent.click(document.querySelector(`[data-session-card-id="${id}"] .session-item`)!)
    await screen.findByTestId('chat-panel')
    await waitFor(() => {
      const focused = document.querySelector('[data-testid="chat-panel"][data-focused="true"]')
      expect(focused?.getAttribute('data-session-id')).toBe(id)
    })
  }

  const paletteRows = () => Array.from(document.querySelectorAll('[data-palette-option]'))
  const terminalRow = () => paletteRows().find((row) => row.textContent?.includes('Toggle terminal'))
  const panelTerminalOpen = (id: string) =>
    document.querySelector(`[data-testid="chat-panel"][data-session-id="${id}"]`)?.getAttribute('data-terminal-open')

  async function openPalette() {
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    await waitFor(() => expect(document.querySelector('.palette-input')).not.toBeNull())
    // The idle palette lists only curated quick actions; capability-gated
    // commands surface through search.
    fireEvent.change(document.querySelector('.palette-input')!, { target: { value: 'terminal' } })
  }

  async function findTerminalRow() {
    return waitFor(() => {
      const row = terminalRow()
      expect(row).toBeTruthy()
      return row!
    })
  }

  beforeEach(() => {
    h.config = config(true)
    h.refreshedConfig = h.config
  })

  it('toasts on an unsupported host and hides the palette action', async () => {
    renderApp()
    emitSnapshot([{ ...session('s-nopty', { provider: 'claude' }), terminalSupported: false }])
    await focusSession('s-nopty')

    fireEvent.keyDown(window, { key: '`', ctrlKey: true })
    expect(await screen.findByText('Terminal is unavailable on this host')).toBeTruthy()

    await openPalette()
    expect(paletteRows().some((row) => row.textContent?.includes('Toggle terminal'))).toBe(false)
  })

  it('shows the palette action on a supported host', async () => {
    renderApp()
    emitSnapshot([{ ...session('s-pty', { provider: 'claude' }), terminalSupported: true }])
    await focusSession('s-pty')

    await openPalette()
    await findTerminalRow()
  })

  // Regression for the Critical: the palette row must ACTUALLY open the
  // terminal on a supported host. The palette being open flips terminalModalOpen
  // true, so the row must use the unguarded paletteAction — not the modal-gated
  // keydown handler (which would no-op). Asserted via the union's terminalOpen
  // prop reaching the focused panel.
  it('opens the terminal overlay when the palette row is clicked (supported host)', async () => {
    renderApp()
    emitSnapshot([{ ...session('s-pty', { provider: 'claude' }), terminalSupported: true }])
    await focusSession('s-pty')
    await openPalette()

    fireEvent.click(await findTerminalRow())

    await waitFor(() => expect(panelTerminalOpen('s-pty')).toBe('true'))
  })

  it('opens the terminal overlay when the palette row is activated with Enter (supported host)', async () => {
    renderApp()
    emitSnapshot([{ ...session('s-pty', { provider: 'claude' }), terminalSupported: true }])
    await focusSession('s-pty')
    await openPalette()

    const row = await findTerminalRow()
    fireEvent.mouseEnter(row) // move the palette selection onto the terminal row
    fireEvent.keyDown(document.querySelector('.palette-input')!, { key: 'Enter' })

    await waitFor(() => expect(panelTerminalOpen('s-pty')).toBe('true'))
  })

  it('still suppresses Ctrl+` keydown while the palette is open (supported host)', async () => {
    renderApp()
    emitSnapshot([{ ...session('s-pty', { provider: 'claude' }), terminalSupported: true }])
    await focusSession('s-pty')
    await openPalette()

    fireEvent.keyDown(window, { key: '`', ctrlKey: true })

    // Spec-required: the keydown context stays modal-gated even though the
    // palette action override is unguarded.
    expect(panelTerminalOpen('s-pty')).toBe('false')
  })
})

describe('command palette entry points', () => {
  // Setup must be complete, or App renders the setup page and the sidebar
  // (with the brand row) never mounts.
  beforeEach(() => {
    h.config = config(true)
    h.refreshedConfig = h.config
  })

  it('opens the palette from the brand-row search button', async () => {
    // The mouse entry point for the Ctrl+K surface.
    renderApp()
    await waitFor(() => expect(document.querySelector('.brand-search')).not.toBeNull())
    fireEvent.click(document.querySelector('.brand-search')!)
    await waitFor(() => expect(document.querySelector('.palette-input')).not.toBeNull())
  })
})
