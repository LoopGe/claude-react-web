// SideChatDrawer (Task 7) — TDD Step 1: RED.
//
// The drawer no longer takes a `stream: ChatStream` prop. It receives only
// `paging: TranscriptPaging` (for OlderHistoryFloat) and `permissions:
// UsePermissionChannel` (ChatPanel owns the permission lifecycle), and reads
// every transcript field itself via narrow selectors / the session-bound
// wrappers:
//   · SessionMessageList  — items / replayReady / plan / tool maps / seq window
//   · SessionWorkingBubble — activeSubagents / apiRetry
//   · useSessionCommands  — insertUserMessage / ackUserMessage / rollbackUserMessage
//   · useSessionStreamError — the projected error banner string
//   · useSessionField('activeSubagents') — the waiting/mountBubble computation
//
// These tests mount the REAL drawer against a REAL SessionStore / reducer,
// mocked only at the Virtuoso + api.post + useWsHubStatus seams, and exercise:
//   · sending through insert/ack/rollback commands
//   · older-history paging (loadingOlder / olderError via the paging prop)
//   · waiting rendering (a background subagent seeds the WorkingBubble)
//   · error rendering (store error → useSessionStreamError → error bar)
//   · SideChatAutoScroll reading items length + streamingContent from the store

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, render, fireEvent, createEvent, within } from '@testing-library/react'
import { getEscapeStackCount } from '../hooks/floating-surface-registry'
import type { Key, ReactNode } from 'react'

// Virtuoso needs layout; render every row directly (same shape as
// SessionMessageList.test.tsx / streaming-render-isolation.test.tsx).
vi.mock('react-virtuoso', async () => {
  return {
    Virtuoso: ({ data, itemContent, firstItemIndex = 0, computeItemKey }: {
      data: unknown[]
      itemContent: (i: number, item: unknown) => ReactNode
      firstItemIndex?: number
      computeItemKey?: (i: number, item: unknown) => Key
    }) => (
      <div data-testid="virtuoso">
        {data.map((item, j) => {
          const i = j + firstItemIndex
          return (
            <div key={computeItemKey ? computeItemKey(i, item) : i} data-item-index={i}>
              {itemContent(i, item)}
            </div>
          )
        })}
      </div>
    ),
  }
})

// useSessionStreamError calls useWsHubStatus — keep the channel "online" so a
// real store error passes through unchanged.
vi.mock('../hooks/useWsHub', () => {
  // One shape, both accessors — MessageList's mention-stat hook reads the
  // optional one; useWsHub keeps its original call-time-identity behavior.
  const shape = () => ({
    addListener: () => () => {},
    addSessionListener: () => () => {},
    subscribe: () => () => {},
    setLastMessageUuid: vi.fn(),
    isReplayBurstOpen: () => false,
    send: vi.fn(),
  })
  return {
    useWsHub: shape,
    useOptionalWsHub: shape,
    useWsHubStatus: () => 'online' as const,
  }
})

// api.post is the send endpoint. api.get is unused by the drawer itself but
// imported transitively; keep it a no-op stub.
const postMock = vi.fn()
vi.mock('../hooks/useApi', () => ({
  api: {
    get: vi.fn(async () => ({})),
    post: (...args: unknown[]) => postMock(...(args as [])),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    del: vi.fn(),
  },
}))

// The drawer notifies "images are still processing" through the app toast hub;
// these tests mount it without a ToastProvider.
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    show: vi.fn(),
    dismiss: vi.fn(),
  }),
}))

import { SideChatDrawer } from './SideChatDrawer'
import { getSessionStore } from '../session-store/selectors'
import { sessionStoreRegistry } from '../session-store/registry'
import type { SessionInfo, SdkMessage } from '../types'
import type { TranscriptPaging } from '../session-sync/useSessionSynchronizer'
import type { UsePermissionChannel } from '../hooks/usePermissionChannel'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'side-1',
    title: 'Side Chat',
    cwd: '/tmp/side',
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

const noopPaging: TranscriptPaging = {
  loadingOlder: false,
  olderError: null,
  recovery: null,
  jump: null,
  loadOlder: vi.fn(async () => 0),
  retryReconcile: vi.fn(async () => {}),
  loadThroughSeq: vi.fn(async () => 'loaded' as const),
}

const noopPermissions: UsePermissionChannel = {
  pending: [],
  error: null,
  decide: vi.fn(async () => {}),
  reviewPlan: vi.fn(async () => {}),
  answerQuestion: vi.fn(async () => {}),
  clarifyQuestion: vi.fn(async () => {}),
  onRequest: vi.fn(),
  onResolved: vi.fn(),
  reset: vi.fn(),
  clearError: vi.fn(),
}

function makeProps(opts: {
  session?: SessionInfo
  paging?: TranscriptPaging
  permissions?: UsePermissionChannel
} = {}) {
  const session = opts.session ?? makeSession()
  return {
    session,
    parentSession: makeSession({ id: 'main-1', title: 'Main' }),
    paging: opts.paging ?? noopPaging,
    permissions: opts.permissions ?? noopPermissions,
    onClose: vi.fn(),
    onCollapse: vi.fn(),
  }
}

/** Seed the store's seq window directly (same shape as the synchronizer's
 *  tail-page dispatch). */
function seedPage(
  sid: string,
  messages: Array<{ seq: number; msg: unknown }>,
  opts?: { hasMore?: boolean; generation?: number; headSeq?: number },
) {
  const headSeq = opts?.headSeq ?? (messages.length > 0 ? messages[messages.length - 1].seq + 1 : 0)
  getSessionStore(sid).dispatch({
    type: 'WINDOW_PAGE',
    at: 'tail',
    generation: opts?.generation ?? 0,
    headSeq,
    messages,
    hasMore: opts?.hasMore ?? false,
    tombstones: [],
  })
}

function userMsg(uuid: string, text: string) {
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] },
  }
}

function assistantText(uuid: string, text: string) {
  return {
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }
}

beforeEach(() => {
  postMock.mockReset()
  vi.clearAllMocks()
})

afterEach(async () => {
  await sessionStoreRegistry.clear()
})

describe('SideChatDrawer (session-synchronizer migration)', () => {
  it('renders the empty state when the store has no items', async () => {
    const props = makeProps()
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    // The Side-Chat-specific empty state copy.
    expect(container.querySelector('.chat-messages-empty-side')).toBeTruthy()
  })

  it('releases Escape ownership while the collapse animation runs', async () => {
    const props = makeProps()
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    expect(getEscapeStackCount()).toBe(1)
    act(() => {
      container.querySelector('.side-chat-drawer-back')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container.querySelector('.side-chat-drawer')!.getAttribute('data-state')).toBe('collapsing')
    expect(getEscapeStackCount()).toBe(0)
  })

  it('renders items the SessionStore owns (no items prop wired by the caller)', async () => {
    const props = makeProps()
    seedPage(props.session.id, [
      { seq: 0, msg: userMsg('u-0', 'hello side') },
      { seq: 1, msg: assistantText('a-0', 'hi back') },
    ])
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    // The Virtuoso mock renders every row; the user message text is present.
    expect(container.textContent).toContain('hello side')
    expect(container.textContent).toContain('hi back')
  })

  // ── Sending through insert/ack/rollback commands ───────────────────

  it('optimistically inserts a user message, POSTs, and acks on success', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))

    // Type into the rich editor. RichPromptInput serializes contentEditable
    // text through onInput → onChange; setting the value prop directly is the
    // controlled path the Composer's draft restore uses.
    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement
    expect(editor).toBeTruthy()
    await act(() => {
      editor.textContent = 'send me'
      // Fire input so RichPromptInput's onInput handler reports the text.
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Stub the POST to succeed with a server uuid.
    postMock.mockResolvedValueOnce({ ok: true, message: { uuid: 'server-uuid-1', receivedAt: 12345 } })

    // Click the send button (the btn-primary action button).
    const sendBtn = container.querySelector('.side-chat-drawer-actions .btn-primary') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
      await sleep(50)
    })

    // The POST hit /sessions/:id/messages.
    expect(postMock).toHaveBeenCalledWith(
      `/sessions/${props.session.id}/messages`,
      expect.anything(),
    )
    // After the await, ack fired: the placeholder is re-keyed pendingId →
    // serverUuid in intent. Acked-queued (receivedAt, no consumedAt) is docked
    // above the editor (queuedItems + a .queued-msg card), NOT in the
    // transcript render pair.
    expect(store.getSnapshot().items.some((it) => it.id === 'server-uuid-1')).toBe(true)
    expect(store.getSnapshot().queuedItems).toEqual([])
  })

  it('docks a mid-turn send before the ack (no transcript flash)', async () => {
    const session = makeSession({ working: true, workingSince: Date.now() })
    const props = makeProps({ session })
    seedPage(session.id, [])
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement
    await act(() => {
      editor.textContent = 'mid turn send'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    let resolvePost!: (v: unknown) => void
    postMock.mockImplementationOnce(() => new Promise((r) => { resolvePost = r }))
    await act(async () => {
      fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', bubbles: true })
      await sleep(30)
    })
    // Pre-ack: the sending placeholder waits in the dock, not in the list.
    expect(container.querySelector('.side-chat-drawer-footer .queued-msg')!.textContent).toContain('mid turn send')
    expect(getSessionStore(session.id).getSnapshot().items.length).toBe(0)
    await act(async () => {
      resolvePost({ ok: true, message: { uuid: 'srv-mid', receivedAt: 1 } })
      await sleep(30)
    })
  })

  it('stamps midTurn from the CURRENT working state, not a stale closure', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const { container, rerender } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement
    await act(() => {
      editor.textContent = 'stale closure probe'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    // The turn starts while the draft sits typed (another tab / schedule):
    // the send callback must see working=true even though input never changed.
    rerender(<SideChatDrawer {...makeProps({ session: makeSession({ working: true, workingSince: Date.now() }) })} />)
    await act(() => sleep(20))
    let resolvePost!: (v: unknown) => void
    postMock.mockImplementationOnce(() => new Promise((r) => { resolvePost = r }))
    await act(async () => {
      fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', bubbles: true })
      await sleep(30)
    })
    expect(container.querySelector('.side-chat-drawer-footer .queued-msg')!.textContent).toContain('stale closure probe')
    expect(getSessionStore(props.session.id).getSnapshot().items.length).toBe(0)
    await act(async () => {
      resolvePost({ ok: true, message: { uuid: 'srv-stale', receivedAt: 1 } })
      await sleep(30)
    })
  })

  it('suppresses the side empty state while a queued prompt is docked', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    expect(container.querySelector('.chat-messages-empty-side')).toBeTruthy()
    act(() => {
      store.dispatch({
        type: 'MESSAGE_QUEUED',
        uuid: 'q-side-empty',
        message: { ...userMsg('q-side-empty', 'waiting'), receivedAt: 100 } as SdkMessage,
      })
    })
    await act(() => sleep(20))
    expect(container.querySelector('.chat-messages-empty-side')).toBeNull()
  })

  it('renders queued dock cards from MESSAGE_QUEUED and none when nothing is queued', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    expect(container.querySelector('.queued-messages')).toBeNull()
    act(() => {
      store.dispatch({
        type: 'MESSAGE_QUEUED',
        uuid: 'q-side',
        message: { ...userMsg('q-side', 'queued side'), receivedAt: 100 } as SdkMessage,
      })
    })
    await act(() => sleep(20))
    const card = container.querySelector('.side-chat-drawer-footer .queued-msg')
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('queued side')
  })

  it('the dock card × posts the single-message withdraw route for its server uuid', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    act(() => {
      store.dispatch({
        type: 'MESSAGE_QUEUED',
        uuid: 'q-side',
        message: { ...userMsg('q-side', 'queued side'), receivedAt: 100 } as SdkMessage,
      })
    })
    await act(() => sleep(20))
    fireEvent.click(container.querySelector('.queued-msg-cancel')!)
    expect(postMock).toHaveBeenCalledWith('/sessions/side-1/messages/q-side/withdraw')
  })

  it('the dock card zap posts the single-message steer route for its server uuid', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    postMock.mockResolvedValueOnce({ steered: true })
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    act(() => {
      store.dispatch({
        type: 'MESSAGE_QUEUED',
        uuid: 'q-side',
        message: { ...userMsg('q-side', 'queued side'), receivedAt: 100 } as SdkMessage,
      })
    })
    await act(() => sleep(20))
    fireEvent.click(container.querySelector('.queued-msg-steer')!)
    expect(postMock).toHaveBeenCalledWith('/sessions/side-1/messages/q-side/steer')
  })

  it('sends clientOperationId matching the optimistic placeholder (queued-bubble dedup)', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement
    await act(() => {
      editor.textContent = 'hello'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    let capturedKey: string | undefined
    postMock.mockImplementationOnce(async (_url: string, body: { clientOperationId?: string }) => {
      // At POST time the placeholder is still keyed by its optimistic id; the
      // body's clientOperationId must equal it so applyQueuedMessage recognizes
      // this tab's own queued placeholder (no duplicate bubble).
      capturedKey = [...store.getState().intent.pendingPlaceholders.keys()][0]
      expect(body.clientOperationId).toBe(capturedKey)
      return { ok: true, message: { uuid: 'srv-dedup', receivedAt: 1 } }
    })
    const sendBtn = container.querySelector('.side-chat-drawer-actions .btn-primary') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
      await sleep(50)
    })
    expect(capturedKey).toBeDefined()
    expect(capturedKey!.startsWith('optimistic:')).toBe(true)
  })

  it('rolls back the optimistic message when the POST fails', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))

    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement
    await act(() => {
      editor.textContent = 'doomed'
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const beforeCount = store.getSnapshot().items.length
    postMock.mockRejectedValueOnce(new Error('network down'))

    const sendBtn = container.querySelector('.side-chat-drawer-actions .btn-primary') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
      await sleep(50)
    })

    // The rollback removed the optimistic placeholder → items count is back.
    expect(store.getSnapshot().items.length).toBe(beforeCount)
  })

  it('expands a collapsed paste on send (same composeOutgoing chokepoint as the main composer)', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    const editor = container.querySelector('[contenteditable="true"]') as HTMLElement

    // Register a LIVE paste body: a long paste into the empty editor collapses to
    // ref #1 whose body lives in the drawer's side map.
    const body = Array.from({ length: 16 }, (_, i) => `side line ${i + 1}`).join('\n')
    await act(() => {
      fireEvent(
        editor,
        createEvent.paste(editor, {
          clipboardData: { getData: (t: string) => (t === 'text/plain' ? body : '') },
        }),
      )
    })

    postMock.mockResolvedValueOnce({ ok: true, message: { uuid: 'side-uuid', receivedAt: 1 } })
    const sendBtn = container.querySelector('.side-chat-drawer-actions .btn-primary') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
      await sleep(50)
    })

    // The drawer ships the EXPANDED body, not the placeholder — proving it runs
    // the same composeOutgoing chokepoint as the main composer. (Quote-content
    // opacity is a side-map property now, pinned in the quote tests / E2E.)
    // objectContaining: the body also carries clientOperationId (queued-bubble
    // dedup); the assertion here is about the expansion.
    expect(postMock).toHaveBeenCalledWith(
      `/sessions/${props.session.id}/messages`,
      expect.objectContaining({ text: body }),
    )
  })

  // ── Older-history paging (paging prop → OlderHistoryFloat) ─────────

  it('shows the loading float when paging.loadingOlder is true', async () => {
    const props = makeProps({
      paging: { loadingOlder: true, olderError: null, recovery: null, jump: null, loadOlder: vi.fn(async () => 0), retryReconcile: vi.fn(async () => {}), loadThroughSeq: vi.fn(async () => 'loaded' as const) },
    })
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    const pill = container.querySelector('.chat-older-float-pill')
    expect(pill).toBeTruthy()
    // Loading pill text (matches transcript-chrome's "Loading…"-ish copy).
    expect(pill?.textContent).toBeTruthy()
  })

  it('shows the error float with a retry button when paging.olderError is set', async () => {
    const retry = vi.fn(async () => 0)
    const props = makeProps({
      paging: { loadingOlder: false, olderError: 'Could not load', recovery: null, jump: null, loadOlder: retry, retryReconcile: vi.fn(async () => {}), loadThroughSeq: vi.fn(async () => 'loaded' as const) },
    })
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))
    const pill = container.querySelector('.chat-older-float-pill--error')
    expect(pill).toBeTruthy()
    expect(pill?.textContent).toContain('Could not load')
    // Clicking the retry button calls loadOlder.
    const retryBtn = pill?.querySelector('button')
    expect(retryBtn).toBeTruthy()
    await act(async () => {
      retryBtn!.click()
      await sleep(20)
    })
    expect(retry).toHaveBeenCalled()
  })

  // ── Waiting rendering (background subagent → WorkingBubble) ────────

  it('mounts the WorkingBubble when a turn is active (waiting/working render)', async () => {
    const session = makeSession({ working: true, workingSince: Date.now() })
    const props = makeProps({ session })
    seedPage(session.id, [
      { seq: 0, msg: userMsg('u-0', 'question') },
      { seq: 1, msg: assistantText('a-0', 'answering…') },
    ])
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(80))
    // shouldMountWorkingBubble is true while the turn is active; the
    // SessionWorkingBubble wrapper renders LiveWorkingBubble, which carries
    // the .working-bar element.
    expect(container.querySelector('.working-bar')).toBeTruthy()
  })

  it('mounts the WorkingBubble in Recap state while an idle compaction runs', async () => {
    const session = makeSession({ working: false, compacting: true })
    const props = makeProps({ session })
    seedPage(session.id, [{ seq: 0, msg: userMsg('u-0', 'question') }])
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(80))
    expect(container.querySelector('.working-bar')).toBeTruthy()
    expect(container.querySelector('.working-bar-label')?.textContent).toContain('Recap')
  })

  // ── Error rendering (store error → useSessionStreamError → error bar) ─

  it('renders the error bar from useSessionStreamError when the store has an error', async () => {
    const props = makeProps()
    seedPage(props.session.id, [])
    const store = getSessionStore(props.session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))

    act(() => {
      store.dispatch({ type: 'ERROR', message: 'side chat broke' })
    })
    await act(() => sleep(20))

    const bar = container.querySelector('.error-bar')
    expect(bar).toBeTruthy()
    expect(bar?.textContent).toContain('side chat broke')
  })

  // ── SideChatAutoScroll reads items length + streamingContent from the store ─

  it('SideChatAutoScroll subscribes to items length from the store (scroll follows items growth)', async () => {
    const session = makeSession({ working: false })
    const props = makeProps({ session })
    seedPage(session.id, [
      { seq: 0, msg: userMsg('u-0', 'first') },
    ])
    const store = getSessionStore(session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))

    const body = container.querySelector('.side-chat-drawer-body') as HTMLElement
    expect(body).toBeTruthy()

    // Mock scrollHeight to track items length so a scroll effect is
    // observable (jsdom defaults both scrollTop and scrollHeight to 0). Set
    // the spies up BEFORE triggering the items change so the effect's write
    // is captured.
    const scrollHeightSpy = vi.spyOn(body, 'scrollHeight', 'get')
    scrollHeightSpy.mockImplementation(() => store.getSnapshot().items.length * 100)
    const scrollTopSetter = vi.fn()
    Object.defineProperty(body, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set: scrollTopSetter,
    })
    // Re-trigger the effect by flushing the current items (the spy is now in
    // place): a re-dispatch of the same WINDOW_PAGE creates a fresh items
    // reference so the SideChatAutoScroll subscription fires.
    scrollTopSetter.mockClear()

    // Grow the store's items — SideChatAutoScroll subscribes to items, so the
    // effect must re-fire and set scrollTop to the new (taller) scrollHeight.
    await act(() => {
      store.dispatch({
        type: 'WINDOW_PAGE',
        at: 'tail',
        generation: 0,
        headSeq: 3,
        messages: [
          { seq: 0, msg: userMsg('u-0', 'first') },
          { seq: 1, msg: assistantText('a-0', 'second') },
          { seq: 2, msg: userMsg('u-1', 'third') },
        ],
        hasMore: false,
        tombstones: [],
      })
      return sleep(30)
    })
    // 3 items → scrollHeight 300 → scrollTop set to 300.
    expect(scrollTopSetter).toHaveBeenCalledWith(300)

    scrollHeightSpy.mockRestore()
  }, 15_000)

  it('SideChatAutoScroll subscribes to streamingContent from the store', async () => {
    const session = makeSession({ working: true, workingSince: Date.now() })
    const props = makeProps({ session })
    seedPage(session.id, [
      { seq: 0, msg: userMsg('u-0', 'question') },
      { seq: 1, msg: assistantText('a-0', '') },
    ])
    const store = getSessionStore(session.id)
    const { container } = render(<SideChatDrawer {...props} />)
    await act(() => sleep(50))

    const body = container.querySelector('.side-chat-drawer-body') as HTMLElement
    const scrollTopSetter = vi.fn()
    Object.defineProperty(body, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set: scrollTopSetter,
    })

    // Reset after the initial items-driven effect.
    scrollTopSetter.mockClear()

    // Drive a streaming delta into the store — SideChatAutoScroll subscribes
    // to streamingContent, so the effect must re-fire even though items
    // didn't change.
    await act(() => {
      store.dispatch({
        type: 'MESSAGE',
        message: {
          type: 'stream_event',
          uuid: 's-delta',
          parent_tool_use_id: null,
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'streaming word ' } },
        },
      } as never)
      return sleep(120) // LIVE_TURN_FLUSH is 80ms
    })

    // The streamingContent slot is now populated.
    expect(store.getSnapshot().streamingContent).toBeTruthy()
    // The scroll effect re-fired for the streaming-content change.
    expect(scrollTopSetter).toHaveBeenCalled()
  }, 15_000)

  it('resets plan review feedback when the pending plan changes', () => {
    const request = (id: string, toolUseID: string): UsePermissionChannel['pending'][number] => ({
      kind: 'plan-review',
      id,
      toolName: 'SubmitPlan',
      plan: `# Plan for ${id}`,
      toolUseID,
      createdAt: 0,
    })
    const props = makeProps({
      permissions: { ...noopPermissions, pending: [request('p1', 'tu1')] },
    })
    const { container, rerender } = render(<SideChatDrawer {...props} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    fireEvent.change(within(container).getByRole('textbox', { name: 'Plan feedback' }), {
      target: { value: 'draft for p1' },
    })

    rerender(<SideChatDrawer {...makeProps({
      permissions: { ...noopPermissions, pending: [request('p2', 'tu2')] },
    })} />)

    expect(within(container).queryByRole('textbox', { name: 'Plan feedback' })).toBeNull()
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    expect((within(container).getByRole('textbox', { name: 'Plan feedback' }) as HTMLTextAreaElement).value).toBe('')
  })
})
