// Sending from the chat composer must return the transcript to the live tail.
// Chat owns the send paths; the transcript's ScrollNavigator.toBottom is the
// sanctioned "re-arm follow + animate to bottom" entry point (its landing
// behavior is pinned in MessageList.test.tsx). These tests stub the transcript
// list and composer so they observe only Chat's send wiring: every active send
// (ordinary send, !/!! bash command, mid-turn queued send) calls toBottom()
// AFTER the optimistic user bubble is inserted.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'

const nav = vi.hoisted(() => ({ toBottom: vi.fn() }))

// Stub the transcript list: register a fake navigator and render the
// bottomOverlay (which owns the dock slot the Composer portals into) plus the
// in-flow transcriptFooter (which owns the WorkingBubble slot).
vi.mock('./SessionMessageList', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  return {
    SessionMessageList: ({
      onRegisterNavigate,
      bottomOverlay,
      transcriptFooter,
    }: {
      onRegisterNavigate?: (n: unknown) => void
      bottomOverlay?: React.ReactNode
      transcriptFooter?: React.ReactNode
    }) => {
      React.useEffect(() => {
        onRegisterNavigate?.({
          prev: () => {},
          next: () => {},
          prevTurn: () => {},
          nextTurn: () => {},
          to: () => {},
          toBottom: () => nav.toBottom(),
        })
      }, [onRegisterNavigate])
      return (
        <div data-testid="transcript-stub">
          {transcriptFooter}
          {bottomOverlay}
        </div>
      )
    },
  }
})

// Stub the composer so tests can set the draft text and click send directly.
vi.mock('./Composer', () => ({
  Composer: ({ input, setInput, onSend }: {
    input: string
    setInput: (value: string) => void
    onSend?: () => void
  }) => (
    <div>
      <input
        data-testid="stub-composer-input"
        value={input}
        onChange={(e) => setInput(e.target.value)}
      />
      <button data-testid="stub-composer-send" type="button" onClick={() => onSend?.()}>
        send
      </button>
    </div>
  ),
}))

vi.mock('../resources/ResourceModal', () => ({ ResourceModal: () => null }))

type L = (frame: Record<string, unknown>) => void
const sessionListeners = new Map<string, Set<L>>()
const hub = {
  addListener: () => () => {},
  addSessionListener: (id: string, fn: L) => {
    let s = sessionListeners.get(id)
    if (!s) sessionListeners.set(id, (s = new Set()))
    s.add(fn)
    return () => { s!.delete(fn) }
  },
  subscribe: vi.fn(() => () => {}),
  setLastMessageUuid: vi.fn(),
  isReplayBurstOpen: () => false,
  send: vi.fn(),
}
vi.mock('../hooks/useWsHub', () => ({
  useWsHub: () => hub,
  useOptionalWsHub: () => hub,
  useWsHubStatus: () => 'online' as const,
}))

const apiPost = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('../hooks/useApi', () => ({
  api: {
    get: vi.fn(async (path: string) => {
      if (path.includes('/messages')) return { generation: 0, headSeq: 0, totalCount: 0, startIndex: 0, hasMore: false, messages: [], tombstones: [] }
      return { schedules: [], commands: [], agents: [], models: [], anchors: [], tasks: [], items: [], entries: [] }
    }),
    post: apiPost,
    put: vi.fn(async () => ({})),
    patch: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
    delete: vi.fn(async () => ({})),
  },
}))

import { Chat } from './Chat'
import { ToastProvider } from './ToastProvider'
import { getSessionStore } from '../session-store/selectors'
import { sessionStoreRegistry } from '../session-store/registry'
import type { SessionInfo } from '../types'
import { DEFAULT_GLOBAL_PREFS } from '../types/config'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const noop = () => {}
const globalPrefs = { ...DEFAULT_GLOBAL_PREFS, autoRecap: false }
const snippets = { snippets: [], add: noop, update: noop, remove: noop, reorder: noop } as never
const gitStatusStub = { data: null, loading: false, error: null, refresh: noop } as never

function makeSession(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    title: 'send-scroll',
    cwd: '/tmp/send-scroll',
    running: true,
    working: false,
    terminated: false,
    messageCount: 2,
    permissionMode: 'default',
    model: 'test-model',
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    ...overrides,
  } as SessionInfo
}

const replayMessages = [
  { type: 'user', uuid: 'u-0', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'question' }] } },
  { type: 'assistant', uuid: 'a-0', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
]

async function renderChat(session: SessionInfo) {
  const { container } = render(
    <ToastProvider>
      <Chat
        session={session}
        gitStatus={gitStatusStub}
        globalPrefs={globalPrefs}
        snippets={snippets}
        onOpenSnippetsManager={noop}
        onSaveCurrentAsSnippet={noop}
        onSessionUpdate={noop}
        onRequestResumeForPanel={noop}
        onOpenSettingsTab={noop}
        onShowHelp={noop}
        onOpenSearch={noop}
        onCloseSearch={noop}
        onClearSession={noop}
        onHandoffSession={noop}
        onCancelHandoff={async () => true}
        focused
      />
    </ToastProvider>,
  )
  for (let i = 0; i < 100 && !sessionListeners.get(session.id)?.size; i++) await act(() => sleep(20))
  await act(async () => {
    for (const fn of sessionListeners.get(session.id) ?? []) {
      fn({ sessionId: session.id, kind: 'replay', messages: replayMessages })
      fn({ sessionId: session.id, kind: 'replay-done' })
    }
    await sleep(100)
  })
  return { container }
}

async function sendText(container: HTMLElement, text: string) {
  const input = container.querySelector('[data-testid="stub-composer-input"]') as HTMLInputElement
  const button = container.querySelector('[data-testid="stub-composer-send"]') as HTMLButtonElement
  expect(input).toBeTruthy()
  expect(button).toBeTruthy()
  fireEvent.change(input, { target: { value: text } })
  fireEvent.click(button)
}

afterEach(async () => {
  vi.clearAllMocks()
  nav.toBottom.mockReset()
  await sessionStoreRegistry.clear()
})

describe('Chat send scrolls the transcript to bottom', () => {
  it('ordinary send inserts the optimistic user message, then calls toBottom', async () => {
    const SID = 'send-scroll-ordinary'
    const session = makeSession(SID)
    const { container } = await renderChat(session)
    let optimisticAtCall = false
    nav.toBottom.mockImplementation(() => {
      const items = getSessionStore(SID).getSnapshot().items
      optimisticAtCall = items.some((it) =>
        it.msg.type === 'user'
        && JSON.stringify(it.msg.message?.content)?.includes('hello from the user'),
      )
    })

    await sendText(container, 'hello from the user')

    await waitFor(() => expect(nav.toBottom).toHaveBeenCalledTimes(1))
    expect(optimisticAtCall).toBe(true)
    expect(apiPost).toHaveBeenCalledWith(
      `/sessions/${SID}/messages`,
      expect.objectContaining({ clientOperationId: expect.any(String) }),
    )
  }, 15_000)

  it('bash command send calls toBottom after inserting its placeholder', async () => {
    const SID = 'send-scroll-bash'
    const session = makeSession(SID)
    const { container } = await renderChat(session)
    let placeholderAtCall = false
    nav.toBottom.mockImplementation(() => {
      const items = getSessionStore(SID).getSnapshot().items
      placeholderAtCall = items.some((it) => JSON.stringify(it.msg.message?.content)?.includes('<bash-input>'))
    })

    await sendText(container, '!!echo hi')

    await waitFor(() => expect(nav.toBottom).toHaveBeenCalledTimes(1))
    expect(placeholderAtCall).toBe(true)
    expect(apiPost).toHaveBeenCalledWith(
      `/sessions/${SID}/exec`,
      expect.objectContaining({ command: 'echo hi', share: true }),
      expect.anything(),
    )
  }, 15_000)

  it('mid-turn queued send calls toBottom too', async () => {
    const SID = 'send-scroll-queued'
    const session = makeSession(SID, { working: true, workingSince: Date.now() })
    const { container } = await renderChat(session)

    await sendText(container, 'queued while working')

    await waitFor(() => expect(nav.toBottom).toHaveBeenCalledTimes(1))
    // The mid-turn placeholder docks in queuedItems rather than the transcript.
    const queued = getSessionStore(SID).getSnapshot().queuedItems
    expect(queued.some((it) => JSON.stringify(it.msg.message?.content)?.includes('queued while working'))).toBe(true)
  }, 15_000)
})
