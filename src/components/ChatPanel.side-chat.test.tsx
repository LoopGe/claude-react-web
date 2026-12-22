// ChatPanel Side Chat lifecycle (Task 7) — TDD Step 1: RED.
//
// ChatPanel owns the Side Chat synchronization/permission lifecycle. The
// SideChatDrawer unmounts on collapse and remounts on expand, but the
// ChatPanel-level useSessionSynchronizer must stay alive across that cycle —
// exactly ONE force subscribe and ONE initial tail fetch for the side chat
// session, regardless of collapse/expand.
//
// The fake hub defers the tail fetch so the call count is observable before
// the page resolves (and so the synchronizer's run stays in its "fetching"
// state across the collapse/expand toggle, where a drawer-owned synchronizer
// would have torn down and re-subscribed).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'

// ── Deferred-tail fake hub ──────────────────────────────────────────
type L = (frame: Record<string, unknown>) => void
const sessionListeners = new Map<string, Set<L>>()

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function makeDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Per-session tail fetch deferral. The synchronizer calls
// api.get('/sessions/:id/messages?limit=200') once on start; we capture that
// call and hand back a deferred promise we control.
const tailDeferred = makeDeferred<{ generation: number; headSeq: number; totalCount: number; startIndex: number; hasMore: false; messages: unknown[] }>()

const subscribeSpy = vi.fn((_sessionId: string, _opts?: { force?: boolean }) => () => {})
const apiGetSpy = vi.fn(async (path: string) => {
  if (path.includes('/messages')) return tailDeferred.promise
  if (path.includes('/permissions')) return { pending: [] }
  if (path.includes('/git/')) return { isRepo: false }
  return {}
})

// A single module-level hub object so useSessionSynchronizer's useMemo
// ([sessionId, hub]) does not recreate the synchronizer on every ChatPanel
// render — the factory below returns the SAME reference each call.
const hub = {
  addListener: () => () => {},
  addSessionListener: (id: string, fn: L) => {
    let s = sessionListeners.get(id)
    if (!s) sessionListeners.set(id, (s = new Set()))
    s.add(fn)
    return () => { s!.delete(fn) }
  },
  subscribe: subscribeSpy,
  setLastMessageUuid: vi.fn(),
  isReplayBurstOpen: () => false,
  send: vi.fn(),
}
vi.mock('../hooks/useWsHub', () => ({
  useWsHub: () => hub,
  useOptionalWsHub: () => hub,
  useWsHubStatus: () => 'online' as const,
}))

vi.mock('../hooks/useApi', () => ({
  api: {
    get: (...args: unknown[]) => apiGetSpy(...(args as [string])),
    post: vi.fn(async () => ({})),
    put: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
  },
}))

// Mock the heavy <Chat> to a stub. The main-session synchronizer lives inside
// <Chat>; stubbing it isolates the Side Chat synchronizer ChatPanel owns, so
// the subscribe/tail-fetch counts reflect ONLY the side chat session. The stub
// also captures the props ChatPanel forwards, so the working-dot derivation
// (sideChatWorking from sideChatSession.working) can be pinned without mounting
// the real Chat.
let lastChatProps: Record<string, unknown> = {}
vi.mock('./Chat', () => ({
  Chat: (props: Record<string, unknown>) => {
    lastChatProps = props
    return <div data-testid="chat-stub" />
  },
}))

// The real picker is covered by ModelPicker.test.tsx; here a stub exposes one
// pick so ChatPanel's commit routing (atomic /model vs /effort-level) is
// observable without driving the searchable list.
let pickerPick: { model: string; effort?: string } = { model: 'next-model', effort: 'low' }
vi.mock('./ModelPicker', () => ({
  ModelPicker: ({ onSelect }: { onSelect: (model: string, effort?: string) => void }) => (
    <button
      type="button"
      data-testid="model-picker-stub"
      onClick={() => onSelect(pickerPick.model, pickerPick.effort)}
    />
  ),
}))

import { ChatPanel } from './ChatPanel'
import { api } from '../hooks/useApi'
import { ToastProvider } from './ToastProvider'
import { sessionStoreRegistry } from '../session-store/registry'
import type { ConfirmRequest } from '../hooks/useDialogHosts'
import { DEFAULT_GLOBAL_PREFS } from '../types/config'
import type { SessionInfo } from '../types'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
    effortOptions: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    effortDefault: 'high',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    ...overrides,
  } as unknown as SessionInfo
}

const basePanelProps = {
  focused: true,
  globalPrefs: {
    ...DEFAULT_GLOBAL_PREFS,
    autoRecap: false,
  },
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
  sessionListeners.clear()
  subscribeSpy.mockClear()
  apiGetSpy.mockClear()
  void sessionStoreRegistry.clear()
})

afterEach(async () => {
  await sessionStoreRegistry.clear()
})

describe('ChatPanel Side Chat lifecycle (session-synchronizer)', () => {
  it('owns exactly one force subscribe and one initial tail fetch for the side chat across collapse/expand', async () => {
    const SIDE_ID = 'side-lifecycle'
    const mainSession = makeSession('main-lifecycle')
    const sideSession = makeSession(SIDE_ID, { working: false })

    const sideChatProps = {
      sideChatSession: sideSession,
      sideChatCollapsed: false,
      onCloseSideChat: noop,
      onToggleCollapseSideChat: noop,
    }

    const { rerender } = render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
          {...sideChatProps}
        />
      </ToastProvider>,
    )

    // Wait for the ChatPanel-level synchronizer to start (force subscribe +
    // tail fetch for the side chat id).
    await act(() => sleep(200))

    // One force subscribe for the side chat session.
    const sideSubs = subscribeSpy.mock.calls.filter((c) => c[0] === SIDE_ID)
    expect(sideSubs.length).toBe(1)
    expect(sideSubs[0][1]).toEqual({ force: true })

    // One initial tail fetch for the side chat session.
    const sideTails = apiGetSpy.mock.calls.filter(
      (c) => typeof c[0] === 'string' && c[0].includes(`/sessions/${SIDE_ID}/messages`),
    )
    expect(sideTails.length).toBe(1)

    // ── Collapse: SideChatDrawer unmounts ──────────────────────────────
    rerender(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
          {...sideChatProps}
          sideChatCollapsed
        />
      </ToastProvider>,
    )
    await act(() => sleep(100))

    // No new subscribe or tail fetch — the synchronizer lives at ChatPanel.
    expect(subscribeSpy.mock.calls.filter((c) => c[0] === SIDE_ID).length).toBe(1)
    expect(
      apiGetSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes(`/sessions/${SIDE_ID}/messages`),
      ).length,
    ).toBe(1)

    // ── Expand: SideChatDrawer remounts ────────────────────────────────
    rerender(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
          {...sideChatProps}
        />
      </ToastProvider>,
    )
    await act(() => sleep(100))

    // STILL only one subscribe and one tail fetch — the collapse/expand never
    // tore the ChatPanel-owned synchronizer down.
    expect(subscribeSpy.mock.calls.filter((c) => c[0] === SIDE_ID).length).toBe(1)
    expect(
      apiGetSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes(`/sessions/${SIDE_ID}/messages`),
      ).length,
    ).toBe(1)

    // Resolve the deferred tail page (clean shutdown, no pending promises).
    await act(async () => {
      tailDeferred.resolve({ generation: 0, headSeq: 0, totalCount: 0, startIndex: 0, hasMore: false, messages: [] })
      await sleep(50)
    })
  }, 20_000)

  it('does not subscribe or fetch when no Side Chat session is present', async () => {
    const mainSession = makeSession('main-noside')
    render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
        />
      </ToastProvider>,
    )
    await act(() => sleep(150))

    // No side chat id → no synchronizer force-subscribe and no tail fetch.
    // (useGitStatus still subscribes for the main session's git-snapshot
    // channel — that call carries no { force: true } opts, so it is excluded.)
    expect(
      subscribeSpy.mock.calls.filter(
        (c) => c[1] && (c[1] as { force?: boolean }).force === true,
      ).length,
    ).toBe(0)
    expect(
      apiGetSpy.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('/messages'),
      ).length,
    ).toBe(0)
  }, 15_000)
})

describe('ChatPanel Side Chat collapsed working indication', () => {
  // Pins that the collapsed working dot/label derives SOLELY from
  // sideChatSession.working (forwarded as sideChatWorking to <Chat>), with no
  // dependency on the removed sideChatUnread / initialMessageCount plumbing.
  // The <Chat> stub captures the props ChatPanel forwards so the derivation
  // can be asserted without mounting the real Chat's collapsed-tab markup.

  beforeEach(() => {
    lastChatProps = {}
  })

  it('forwards sideChatWorking=true when the side chat session is working', () => {
    const mainSession = makeSession('main-working')
    const sideSession = makeSession('side-working', { working: true })
    render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
          sideChatSession={sideSession}
          sideChatCollapsed
          onToggleCollapseSideChat={noop}
          onCloseSideChat={noop}
        />
      </ToastProvider>,
    )
    expect(lastChatProps.sideChatWorking).toBe(true)
    // sideChatUnread was removed from ChatPanelProps — it must never be
    // forwarded to Chat.
    expect('sideChatUnread' in lastChatProps).toBe(false)
  })

  it('forwards sideChatWorking=false when the side chat session is idle', () => {
    const mainSession = makeSession('main-idle')
    const sideSession = makeSession('side-idle', { working: false })
    render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
          sideChatSession={sideSession}
          sideChatCollapsed
          onToggleCollapseSideChat={noop}
          onCloseSideChat={noop}
        />
      </ToastProvider>,
    )
    expect(lastChatProps.sideChatWorking).toBe(false)
    expect('sideChatUnread' in lastChatProps).toBe(false)
  })

  it('no longer accepts sideChatUnread as a prop (removed from ChatPanelProps)', () => {
    // Type-level assertion: after removing the unread plumbing, passing
    // sideChatUnread is a type error. @ts-expect-error suppresses it so the
    // file compiles post-deletion; on the pre-deletion code the directive is
    // unused (the prop still exists) and tsc flags it — the RED signal.
    const mainSession = makeSession('main-typecheck')
    const { container } = render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={mainSession}
          // @ts-expect-error sideChatUnread was removed from ChatPanelProps
          sideChatUnread={5}
        />
      </ToastProvider>,
    )
    // Runtime: the unknown prop is ignored — ChatPanel renders fine.
    expect(container.querySelector('[data-testid="chat-stub"]')).not.toBeNull()
  })
})

describe('ChatPanel Delete confirmation', () => {
  beforeEach(() => {
    lastChatProps = {}
  })

  it('renders the requested confirmation inside the panel and wires its busy lifecycle', async () => {
    const pending = makeDeferred<void>()
    const onDelete = vi.fn()
    const mainSession = makeSession('main-delete')
    const { container } = render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={mainSession} onDelete={onDelete} />
      </ToastProvider>,
    )
    const askConfirm = lastChatProps.onAskConfirm as ((config: ConfirmRequest) => void) | undefined
    expect(askConfirm).toBeTypeOf('function')

    act(() =>
      askConfirm!({
        title: 'Delete session?',
        message: 'Delete this session?',
        confirmLabel: 'Delete',
        destructive: true,
        onConfirm: () => {
          onDelete(mainSession.id)
          return pending.promise
        },
      }),
    )

    const dialog = screen.getByRole('dialog', { name: 'Delete session?' })
    expect(screen.getByText('Delete this session?')).toBeTruthy()
    expect(container.querySelector('.chat-panel .perm-overlay')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onDelete).toHaveBeenCalledWith(mainSession.id)
    expect((screen.getByRole('button', { name: 'Working…' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(dialog.isConnected).toBe(true)

    await act(async () => {
      pending.resolve()
      await pending.promise
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('does not expose a confirmation opener without a Delete action', () => {
    render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={makeSession('main-no-delete')} />
      </ToastProvider>,
    )

    expect(lastChatProps.onAskConfirm).toBeUndefined()
  })
})

describe('ChatPanel composer session controls', () => {
  beforeEach(() => {
    lastChatProps = {}
  })

  it('moves session controls out of the header, with agent + directory on the composer shelf', () => {
    const { container } = render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={makeSession('main-controls', { agent: 'helper', fastModeState: 'off' })}
        />
      </ToastProvider>,
    )
    const header = container.querySelector('.chat-panel-header')!
    for (const label of ['Permission mode:', 'Fast mode:', 'Effort:', 'Persona:', 'Thinking:', 'Model:']) {
      expect(header.querySelector(`[aria-label^="${label}"]`)).toBeNull()
    }

    const controls = lastChatProps.composerControls as ReactElement | undefined
    expect(controls).toBeDefined()
    const rendered = render(<ToastProvider>{controls}</ToastProvider>)
    for (const label of ['Permission mode:', 'Fast mode:', 'Thinking:']) {
      expect(rendered.container.querySelector(`[aria-label^="${label}"]`)).not.toBeNull()
    }
    // The standalone effort chip is gone: reasoning levels are picked in the
    // model seat only, with the model badge carrying the effort readout.
    expect(rendered.container.querySelector('[aria-label^="Effort:"]')).toBeNull()
    expect(rendered.container.querySelector('[aria-label^="Persona:"]')).toBeNull()
    expect(rendered.container.querySelector('[aria-label^="Model:"]')).toBeNull()

    const shelf = lastChatProps.composerShelf as ReactElement | undefined
    expect(shelf).toBeDefined()
    const renderedShelf = render(<ToastProvider>{shelf}</ToastProvider>)
    const persona = renderedShelf.container.querySelector('[aria-label^="Persona:"]')
    expect(persona).not.toBeNull()
    const model = renderedShelf.container.querySelector('[aria-label^="Model:"]')
    expect(model).not.toBeNull()
    // The model badge appends the effective reasoning level (effortDefault).
    expect(model!.textContent).toContain('· High')
    expect(renderedShelf.container.querySelector('.chat-panel-project')).not.toBeNull()
    // The agent switch leads the shelf; the project chip follows it.
    expect(renderedShelf.container.firstElementChild).toBe(persona)
  })

  it('keeps the agent switch reachable with no custom agents and offers the Default row', () => {
    lastChatProps = {}
    render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={makeSession('no-agent')} />
      </ToastProvider>,
    )

    const shelf = lastChatProps.composerShelf as ReactElement | undefined
    expect(shelf).toBeDefined()
    const renderedShelf = render(<ToastProvider>{shelf}</ToastProvider>)
    const persona = renderedShelf.container.querySelector('.chat-panel-persona-badge') as HTMLButtonElement | null
    expect(persona).not.toBeNull()
    expect(persona!.textContent).toContain('Default')

    fireEvent.click(persona!)
    expect(screen.getByRole('textbox', { name: 'Search agents' })).toBeTruthy()
    expect(screen.getAllByText('Default').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('No custom agents yet')).toBeTruthy()
    expect(screen.getByText('Create one in Global Settings → Agents')).toBeTruthy()
  })

  it('shows the preset as provenance without replacing the live persona', () => {
    lastChatProps = {}
    render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={makeSession('preset-eq', { agent: 'reviewer', preset: 'reviewer' })}
        />
      </ToastProvider>,
    )

    const shelf = lastChatProps.composerShelf as ReactElement | undefined
    expect(shelf).toBeDefined()
    const renderedShelf = render(<ToastProvider>{shelf}</ToastProvider>)
    const persona = renderedShelf.container.querySelector('.chat-panel-persona-badge') as HTMLButtonElement | null
    expect(persona).not.toBeNull()
    // The chip still names the persona; the preset rides the title.
    expect(persona!.textContent).toContain('reviewer')
    expect(persona!.getAttribute('title')).toContain('Preset: reviewer')
  })

  it('marks a mid-session persona switch as differing from the preset', () => {
    lastChatProps = {}
    render(
      <ToastProvider>
        <ChatPanel
          {...basePanelProps}
          session={makeSession('preset-switched', { agent: 'helper', preset: 'reviewer' })}
        />
      </ToastProvider>,
    )

    const shelf = lastChatProps.composerShelf as ReactElement | undefined
    expect(shelf).toBeDefined()
    const renderedShelf = render(<ToastProvider>{shelf}</ToastProvider>)
    const persona = renderedShelf.container.querySelector('.chat-panel-persona-badge') as HTMLButtonElement | null
    expect(persona).not.toBeNull()
    // The live persona stays the visible label — the preset is provenance.
    expect(persona!.textContent).toContain('helper')
    expect(persona!.textContent).not.toContain('reviewer')
    expect(persona!.getAttribute('title')).toContain('the current persona differs')
  })

  it('keeps the composer slot stable across unrelated panel updates', () => {
    const session = makeSession('main-controls-stable')
    const { rerender } = render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={session} />
      </ToastProvider>,
    )
    const controls = lastChatProps.composerControls

    rerender(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={session} hasUnread />
      </ToastProvider>,
    )
    expect(lastChatProps.composerControls).toBe(controls)
  })

  it('cycles the session effort level with Ctrl+T from the focused panel', () => {
    const post = vi.mocked(api.post)
    post.mockClear()
    const session = makeSession('main-effort-cycle')
    render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={session} />
      </ToastProvider>,
    )

    fireEvent.keyDown(window, { key: 't', ctrlKey: true })
    expect(post).toHaveBeenCalledWith('/sessions/main-effort-cycle/effort-level', { level: 'low' })
  })

  it('ignores Ctrl+T on an unfocused panel', () => {
    const post = vi.mocked(api.post)
    post.mockClear()
    const session = makeSession('main-effort-unfocused')
    render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} focused={false} session={session} />
      </ToastProvider>,
    )

    fireEvent.keyDown(window, { key: 't', ctrlKey: true })
    expect(post).not.toHaveBeenCalled()
  })

  it('commits model + effort in one POST through the model dialog', () => {
    const post = vi.mocked(api.post)
    post.mockClear()
    pickerPick = { model: 'next-model', effort: 'low' }
    const session = makeSession('main-model-atomic')
    render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={session} />
      </ToastProvider>,
    )

    fireEvent.click(renderedComposerShelf().querySelector('.chat-panel-model-badge')!)
    fireEvent.click(document.querySelector('[data-testid="model-picker-stub"]')!)
    expect(post).toHaveBeenCalledWith('/sessions/main-model-atomic/model', {
      model: 'next-model',
      effort: 'low',
    })
  })

  it('routes a same-model pick through the effort endpoint', () => {
    const post = vi.mocked(api.post)
    post.mockClear()
    pickerPick = { model: 'test-model', effort: 'low' }
    const session = makeSession('main-model-same')
    render(
      <ToastProvider>
        <ChatPanel {...basePanelProps} session={session} />
      </ToastProvider>,
    )

    fireEvent.click(renderedComposerShelf().querySelector('.chat-panel-model-badge')!)
    fireEvent.click(document.querySelector('[data-testid="model-picker-stub"]')!)
    expect(post).toHaveBeenCalledWith('/sessions/main-model-same/effort-level', { level: 'low' })
  })
})

/** Render the captured composer shelf (the stubbed <Chat> never mounts it
 *  itself) so the model chip is clickable in the DOM. */
function renderedComposerShelf(): HTMLElement {
  const shelf = lastChatProps.composerShelf as ReactElement
  return render(<ToastProvider>{shelf}</ToastProvider>).container
}
