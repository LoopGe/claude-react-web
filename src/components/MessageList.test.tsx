import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import type { SdkMessage } from '../types'
import type { TranscriptItem } from '../session-store/types'
import { MAIN_LIVE_SCOPE, agentLiveScope } from '../session-store/types'
import { shouldHideByDefault } from '../session-store/normalize'
// Shared controllable ResizeObserver stub (see src/test/resize-observer-stub.ts
// — a behavioral fix to the stub must land in ONE place, which is why this file
// imports it instead of carrying a private copy).
import { clearResizeObserverStub, fireResize, stubResizeObserver } from '../test/resize-observer-stub'

stubResizeObserver()

// Stub scrollIntoView / scrollTo - used by virtualized scrolling paths.
Element.prototype.scrollIntoView = vi.fn()
Element.prototype.scrollTo = vi.fn(function (this: Element, xOrOptions?: ScrollToOptions | number, y?: number) {
  const top = typeof xOrOptions === 'number' ? y : xOrOptions?.top
  if (typeof top === 'number') {
    Object.defineProperty(this, 'scrollTop', {
      configurable: true,
      value: top,
      writable: true,
    })
  }
})

const virtuosoMockState = vi.hoisted(() => ({
  scrollerEpoch: 0,
  listenerAddSpy: null as null | ReturnType<typeof vi.fn>,
  atBottomReport: undefined as boolean | undefined,
  reportBeforeRef: false,
  scrollHeight: 0,
  clientHeight: 0,
  scrollTop: 0,
  streamingSpacerHeight: 0,
  // Captures the last value returned by the `followOutput` prop when the
  // mock detects a data-length increase (mirroring when real Virtuoso calls
  // followOutput). Lets tests assert the follow behavior ('auto' vs 'smooth'
  // vs false) without a real Virtuoso measurement engine.
  lastFollowOutput: undefined as string | false | undefined,
  // Last `increaseViewportBy` prop seen. The mock renders every row, so
  // overscan can't be observed behaviourally here — this is a config lock so
  // the upward pre-render (which is what keeps a scroll-up from painting
  // blank) can't silently regress to 0.
  lastIncreaseViewportBy: undefined as { top: number; bottom: number } | number | undefined,
  // Distinct `data` array identities seen by the mock, in order (see the
  // push in the Virtuoso mock body).
  dataIdentities: [] as unknown[],
  // Captures the `rangeChanged` prop so a test can drive it the way real
  // Virtuoso does when its RENDERED window shifts.
  rangeChanged: undefined as ((range: { startIndex: number; endIndex: number }) => void) | undefined,
  // Wiring locks for the scroll-jitter fix (row-height-cache): the mock can't
  // run Virtuoso's estimate consumption or the custom Item measurement, so it
  // records the props instead and a test asserts they are still passed —
  // dropping either prop would silently undo the fix while tests stay green.
  lastHeightEstimates: undefined as number[] | undefined,
  lastItemComponent: undefined as React.ComponentType | undefined,
  // Last `initialTopMostItemIndex` prop seen. Static previews must start AT
  // their seek target (measured by Virtuoso at mount) instead of 0 + a
  // post-mount estimated seek — this locks that wiring.
  lastInitialTopMostItemIndex: undefined as number | undefined,
  // Last firstItemIndex prop seen — locks the loadOlder prepend anchor.
  lastFirstItemIndex: undefined as number | undefined,
  // When false the mock renders the item-list element WITHOUT any rows — the
  // "mounted but not yet measured" phase real Virtuoso goes through while its
  // listState is still empty (and, before the hide-flip lands, while the list
  // is still visibility-visible). Lets the reveal-release tests reproduce the
  // empty-release race deterministically.
  renderItems: true,
}))

// Mock Virtuoso to render all items directly — Virtuoso needs real
// DOM dimensions to compute which items are visible, which jsdom
// doesn't provide. This mock renders the full list so we can test
// message filtering and rendering logic.
vi.mock('react-virtuoso', async () => {
  const React = await vi.importActual<typeof import('react')>('react')
  return {
    Virtuoso: ({
      data,
      itemContent,
      firstItemIndex = 0,
      components,
      heightEstimates,
      scrollerRef,
      atBottomStateChange,
      followOutput,
      computeItemKey,
      increaseViewportBy,
      rangeChanged,
      initialTopMostItemIndex,
    }: {
      data: unknown[]
      itemContent: (index: number, item: unknown) => React.ReactNode
      firstItemIndex?: number
      initialTopMostItemIndex?: number
      components?: { Footer?: React.ComponentType; Item?: React.ComponentType }
      heightEstimates?: number[]
      scrollerRef?: (ref: HTMLElement | Window | null) => void
      atBottomStateChange?: (atBottom: boolean) => void
      followOutput?: (atBottom: boolean) => 'smooth' | 'auto' | false
      computeItemKey?: (index: number, item: unknown) => React.Key
      increaseViewportBy?: { top: number; bottom: number } | number
      rangeChanged?: (range: { startIndex: number; endIndex: number }) => void
    }) => {
      virtuosoMockState.lastIncreaseViewportBy = increaseViewportBy
      virtuosoMockState.rangeChanged = rangeChanged
      virtuosoMockState.lastHeightEstimates = heightEstimates
      virtuosoMockState.lastItemComponent = components?.Item
      virtuosoMockState.lastInitialTopMostItemIndex = initialTopMostItemIndex
      virtuosoMockState.lastFirstItemIndex = firstItemIndex
      // Track `data` identity transitions so tests can assert the overlay
      // stability / inline rebuild contract: `dataIdentities` grows by one
      // entry per DISTINCT array identity the mock receives.
      if (virtuosoMockState.dataIdentities[virtuosoMockState.dataIdentities.length - 1] !== data) {
        virtuosoMockState.dataIdentities.push(data)
      }
      const mockScrollerRef = React.useRef<HTMLElement | null>(null)
      const attachMockScroller = React.useCallback((element: HTMLElement | null) => {
        mockScrollerRef.current = element
        if (element && virtuosoMockState.listenerAddSpy) element.addEventListener = virtuosoMockState.listenerAddSpy
        scrollerRef?.(element)
      }, [scrollerRef])
      // Mirror real Virtuoso: it calls followOutput when the data array
      // grows at the tail. Capture the return so tests can assert on it.
      const prevDataLen = React.useRef(data.length)
      React.useEffect(() => {
        if (data.length > prevDataLen.current) {
          virtuosoMockState.lastFollowOutput = followOutput?.(true) ?? undefined
        }
        prevDataLen.current = data.length
      }, [data.length, followOutput])

      React.useLayoutEffect(() => {
        const el = mockScrollerRef.current
        if (!el) return
        Object.defineProperties(el, {
          scrollHeight: { configurable: true, get: () => virtuosoMockState.scrollHeight },
          clientHeight: { configurable: true, get: () => virtuosoMockState.clientHeight },
          scrollTop: {
            configurable: true,
            get: () => virtuosoMockState.scrollTop,
            set: (value: number) => { virtuosoMockState.scrollTop = value },
          },
        })
        const spacer = el.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
        if (spacer) {
          Object.defineProperty(spacer, 'getBoundingClientRect', {
            configurable: true,
            value: () => ({ height: virtuosoMockState.streamingSpacerHeight }),
          })
        }
        if (virtuosoMockState.reportBeforeRef && virtuosoMockState.atBottomReport != null) {
          atBottomStateChange?.(virtuosoMockState.atBottomReport)
        }
        scrollerRef?.(el)
        if (!virtuosoMockState.reportBeforeRef && virtuosoMockState.atBottomReport != null) {
          atBottomStateChange?.(virtuosoMockState.atBottomReport)
        }
        return () => scrollerRef?.(null)
      }, [atBottomStateChange, scrollerRef])

      const ScrollerTag = virtuosoMockState.scrollerEpoch % 2 === 0 ? 'div' : 'section'
      return (
        <ScrollerTag ref={attachMockScroller} data-testid="virtuoso-mock">
          <div data-testid="virtuoso-item-list">
            {virtuosoMockState.renderItems && data.map((item, i) => (
              // Honour computeItemKey exactly like real Virtuoso does
              // (`computeItemKey(originalIndex + firstItemIndex, data)`), and
              // fall back to the index when it isn't supplied — which is also
              // Virtuoso's own default. This is what makes the row-identity
              // test below meaningful instead of tautological.
              // `data-item-index` mirrors real Virtuoso: every rendered row
              // carries its OFFSET-space index. useTranscriptScroll resolves
              // the visible-top row through it, so the mock has to stamp it or
              // that path can't be exercised.
              <div
                key={computeItemKey ? computeItemKey(i + firstItemIndex, item) : i}
                data-item-index={i + firstItemIndex}
              >
                {itemContent(i + firstItemIndex, item)}
              </div>
            ))}
          </div>
          {virtuosoMockState.streamingSpacerHeight > 0 && (
            <div
              className="virtuoso-bottom-spacer"
              style={{ height: virtuosoMockState.streamingSpacerHeight }}
              aria-hidden
 />
          )}
          {components?.Footer && <components.Footer />}
        </ScrollerTag>
      )
    },
  }
})
// Import AFTER mock.
import { MessageList, WorkingBubble, type ScrollNavigator } from './MessageList'
import { FOLD_MAX_PX } from './message-list/fold-key'
import { TRAILING_MICRO_PIN_MS } from './message-list/useTranscriptScroll'
import { setCollapseAnimating } from './collapse-animation'
import { TRANSCRIPT_SNAP_BOTTOM_EVENT } from './panel-transition'
import { extractMessagePlainText } from '../search'
import { shouldArmEnterAnimation } from '../utils/enter-animation'
import { SubagentProvider } from '../hooks/useSubagentContext'
import type { ActiveSubagent } from '../session-store/types'
import { getSessionStore } from '../session-store/selectors'
import { sessionStoreRegistry } from '../session-store/registry'

function makeMsg(type: string, overrides: Record<string, unknown> = {}): SdkMessage {
  return { type, message: { content: [] }, ...overrides } as SdkMessage
}

function subagentRecord(
  toolUseId: string,
  over: Partial<ActiveSubagent> = {},
): ActiveSubagent {
  return {
    toolUseId,
    label: `subagent ${toolUseId}`,
    status: 'running',
    toolCount: 0,
    ...over,
  }
}

function toItems(msgs: SdkMessage[]): TranscriptItem[] {
  return msgs
    .filter((msg) => msg.type !== 'stream_event')
    .map((msg, i) => ({
      id: `item-${i}`,
      msg,
      plainText: null,
      isCompactSummary: false,
      hiddenByDefault: shouldHideByDefault(msg),
    }))
}

// Shared fixtures for the pinned-header tests. Rows must be keyed by the
// message UUID (like the real store), NOT by array position: positional ids
// would shift WITH a prepend and the pin's id-based dedup couldn't tell the
// old target from the new one.
function toStableItems(msgs: SdkMessage[]): TranscriptItem[] {
  return msgs.map((msg) => ({
    id: String(msg.uuid),
    msg,
    plainText: null,
    isCompactSummary: false,
    hiddenByDefault: shouldHideByDefault(msg),
  }))
}

// Two questions, two answers, a tail: with the pinned-test geometry (rows
// 0-2 above the viewport, row 3 first visible) the pin is 'q-1' — the second
// question. `older` is the backfill chunk that prepends ahead of them.
const PINNED_MSGS = [
  makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'first question' }] } }),
  makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'first answer' }] } }),
  makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'second question' }] } }),
  makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'second answer' }] } }),
  makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'tail' }] } }),
] as SdkMessage[]
const PINNED_OLDER = [
  makeMsg('user', { uuid: 'old-q', message: { content: [{ type: 'text', text: 'old question' }] } }),
  makeMsg('assistant', { uuid: 'old-a', message: { content: [{ type: 'text', text: 'old answer' }] } }),
] as SdkMessage[]

// Same geometry as the 'reports the GEOMETRIC visible top' test: scroller
// viewport at y=1000, rows 100px tall starting at y=700, so rows 0-2 sit
// entirely above the fold and row 3 is the first visible one.
function stubPinnedGeometry(container: HTMLElement): void {
  const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
  Object.defineProperty(scroller, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
  })
  Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]')).forEach((row, i) => {
    const top = 700 + i * 100
    Object.defineProperty(row, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top, bottom: top + 100, left: 0, right: 800, height: 100, width: 800 }),
    })
  })
}

// Simulate a genuine user scroll-up away from the bottom — the ONLY legitimate
// trigger for a follow drop under the follow-gate (a transient not-at-bottom
// geometry read while following is treated as a pin-lag and corrected). We
// drive the scroll handler's isScrollingUp deterministically: first nudge
// scrollTop to a known-high "down" position (so the listener latches a high
// lastScrollTopRef), then jump it to 0 and fire again — 0 < prev ⇒
// 'disable-now' (user-intent), which drops follow immediately (no debounce).
// Wrapped in act so the state update flushes.
//
// The `wheel` event comes first because a leave now has to be USER-CAUSED: the
// handler only latches AWAY when a real gesture preceded the upward move
// (without one, the same move is read as a displacement and gets re-pinned).
/** The gesture that makes an upward scrollTop move attributable to the user.
 *  A follow-drop now requires one: a bare upward move is a displacement and
 *  gets re-pinned (see the "no user gesture" regression test). `deltaY` is
 *  negative because only an upward wheel can produce a leave — a scroll-down
 *  gesture deliberately does not mark intent. Dispatched as a plain Event (the
 *  handler only reads `deltaY`) because jsdom has no WheelEvent. */
function userWheel(scroller: HTMLElement) {
  const event = new Event('wheel', { bubbles: true }) as Event & { deltaY: number }
  event.deltaY = -120
  scroller.dispatchEvent(event)
}

function userWheelDown(scroller: HTMLElement) {
  const event = new Event('wheel', { bubbles: true }) as Event & { deltaY: number }
  event.deltaY = 120
  scroller.dispatchEvent(event)
}

function scrollUpFromBottom(container: HTMLElement) {
  const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
  act(() => {
    userWheel(scroller)
    virtuosoMockState.scrollTop = 1000
    fireEvent.scroll(scroller)
    virtuosoMockState.scrollTop = 0
    fireEvent.scroll(scroller)
  })
}

/** The follow gate's observable. MessageList stamps the hook's `following`
 *  state onto `.chat-messages-wrap` declaratively — the attribute that
 *  replaced the removed jump-to-bottom button as the FOLLOWING/AWAY assertion
 *  surface. The wrap persists across transcript switches, so assertions need
 *  no element re-query after a session switch. */
function followingOf(container: HTMLElement) {
  return (container.querySelector('.chat-messages-wrap') as HTMLElement | null)
    ?.getAttribute('data-following')
}

function scrollGeometryHarness({ drainBaseline = true }: { drainBaseline?: boolean } = {}) {
  vi.useFakeTimers()
  const msgs = [
    makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } }),
    makeMsg('assistant', { message: { content: [{ type: 'text', text: 'a' }] } }),
  ]
  const state = { contentHeight: 200, stackHeight: 80, itemListH: 200, foldBodyH: 0, clientHeight: 100, rawScrollTop: 180, appWrites: 0 }
  const utils = render(<MessageList items={toItems(msgs as SdkMessage[])} />)
  const { container } = utils
  const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
  const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
  const itemList = scroller.querySelector('[data-testid="virtuoso-item-list"]') as HTMLElement
  const readSpacer = () => {
    const sp = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
    return sp ? (Number.parseFloat(sp.style.height) || 0) : 0
  }
  const maxScrollTop = () => Math.max(0, state.contentHeight + readSpacer() - state.clientHeight)
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => state.contentHeight + readSpacer() })
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => state.clientHeight })
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => Math.min(state.rawScrollTop, maxScrollTop()),
    set: (v: number) => { state.appWrites++; state.rawScrollTop = Math.min(v, maxScrollTop()) },
  })
  Object.defineProperty(stack, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ height: state.stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: state.stackHeight, x: 0, y: 0 }),
  })
  Object.defineProperty(itemList, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ height: state.itemListH, width: 400, top: 0, left: 0, right: 400, bottom: state.itemListH, x: 0, y: 0 }),
  })
  const fold = document.createElement('div')
  fold.className = 'animated-collapse animating'
  Object.defineProperty(fold, 'offsetHeight', { configurable: true, get: () => state.foldBodyH })
  const startFold = () => {
    scroller.appendChild(fold)
    setCollapseAnimating(fold, true)
  }
  act(() => { fireResize(stack) })
  act(() => { fireResize(itemList) })
  if (drainBaseline) act(() => { vi.advanceTimersByTime(2500) })
  let appendSeq = 0
  let currentMsgs = msgs
  const appendMessage = () => {
    appendSeq++
    currentMsgs = [...currentMsgs, makeMsg('assistant', { uuid: `added-${appendSeq}`, message: { content: [{ type: 'text', text: 'new' }] } })]
    act(() => { utils.rerender(<MessageList items={toItems(currentMsgs as SdkMessage[])} />) })
  }
  return { state, scroller, stack, itemList, fold, startFold, appendMessage }
}

describe('WorkingBubble', () => {
  it('no longer renders a tasks entry — the TasksPanel entry moved to the composer bar', () => {
    // The bubble no longer knows about task counts or the overlay at all;
    // the composer bar owns that entry now.
    const { container } = render(<WorkingBubble waiting />)
    expect(container.querySelector('.working-tasks')).toBeNull()
  })

  it('idle bubble with no subagents renders nothing (no empty shell)', () => {
    // The idle collapse used to keep the tasks pill alive as the TasksPanel
    // entry; with that entry in the composer, an idle bubble has nothing to
    // show and must not leave an empty bar behind.
    const { container } = render(<WorkingBubble active={false} waiting={false} />)
    expect(container.querySelector('.working-bar')).toBeNull()
  })

  it('renders the label + dots while a turn is active (default)', () => {
    const { container } = render(<WorkingBubble active />)
    expect(container.querySelector('.working-dots')).not.toBeNull()
    expect(container.querySelector('.working-bar-label')).not.toBeNull()
  })

  it('renders its props directly (the exit freeze is AnimatePresence now)', () => {
    // The bubble no longer snapshots its own last frame: it is wrapped in a
    // motion.div under AnimatePresence, which keeps the LAST element mounted
    // through the exit (props frozen). So a live render just reflects props.
    // The rerender target must stay in a RENDERING state — an idle
    // subagent-less target now hits the null return and would pass even if
    // props froze.
    const { container, rerender } = render(<WorkingBubble active />)
    expect(container.querySelector('.working-bar-label')?.textContent).toBe('Working')

    rerender(<WorkingBubble waiting />)
    expect(container.querySelector('.working-bar-label')?.textContent).toBe('Waiting...')
  })
})

describe('MessageList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    virtuosoMockState.scrollerEpoch = 0
    virtuosoMockState.listenerAddSpy = null
    virtuosoMockState.atBottomReport = undefined
    virtuosoMockState.reportBeforeRef = false
    virtuosoMockState.scrollHeight = 0
    virtuosoMockState.clientHeight = 0
    virtuosoMockState.scrollTop = 0
    virtuosoMockState.streamingSpacerHeight = 0
    virtuosoMockState.lastFollowOutput = undefined
    virtuosoMockState.renderItems = true
    clearResizeObserverStub()
  })
  // The fake-timer tests below restore inline on the happy path; this closes
  // the failure path — a mid-body expect must not leak fake timers into the
  // describes that follow (several have no timer reset of their own), where
  // rAF-driven verify passes and debounces would silently stop advancing.
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows the default empty state when messages are empty', () => {
    const { container } = render(
      <MessageList items={[]} />,
    )
    // Default empty state renders a titled stack (not the old bare string).
    expect(container.textContent).toContain('Start a conversation')
    expect(container.querySelector('.chat-empty')).toBeTruthy()
  })

  it('suppresses the empty state when expectHistory is set and replay is not ready', () => {
    // A discard-fork / resumed session carries history; between the panel
    // swap and the WS replay landing, items is still empty. The empty-state
    // must NOT flash — expectHistory gates it until replayReady.
    const { container } = render(
      <MessageList items={[]} expectHistory replayReady={false} />,
    )
    expect(container.querySelector('.chat-messages-empty')).toBeNull()
    expect(container.textContent).not.toContain('Start a conversation')
  })

  it('shows the empty state once replay lands even with expectHistory (history was empty)', () => {
    // expectHistory only suppresses DURING the replay window. Once replay
    // completes (replayReady) with no messages, the empty-state shows —
    // e.g. a discard whose anchor was the very first turn.
    const { container } = render(
      <MessageList items={[]} expectHistory replayReady />,
    )
    expect(container.querySelector('.chat-messages-empty')).toBeTruthy()
  })

  it('does NOT show the new-chat empty state while a queued prompt is docked', () => {
    // A queued-not-published prompt IS data: between the REST ack and the
    // consumed/materialization frames the render pair is empty, but the dock
    // card holds the user's send. Painting "Start a conversation" over it
    // would tell the user their message vanished.
    const sid = 'empty-queued-dock'
    getSessionStore(sid).dispatch({
      type: 'MESSAGE_QUEUED',
      uuid: 'q-empty',
      message: {
        type: 'user', uuid: 'q-empty', parent_tool_use_id: null, receivedAt: 100,
        message: { role: 'user', content: 'waiting' },
      } as unknown as SdkMessage,
    })
    const { container } = render(<MessageList items={[]} sessionId={sid} dockQueued />)
    expect(container.querySelector('.chat-messages-empty')).toBeNull()
    expect(container.textContent).not.toContain('Start a conversation')
    void sessionStoreRegistry.clear()
  })

  it('does NOT show the new-chat empty state when items exist but every row is filtered out', () => {
    // "Start a conversation" is for a transcript with NO data. A session whose
    // only frame is a dropped orphan result (e.g. a spawn-failure footer) HAS
    // data — it just renders no rows after the orphan-`result` guard. Showing
    // the new-chat empty state there would tell the user this is a fresh chat,
    // and the easter-egg prefetch would arm on a failed session.
    const msgs = [makeMsg('result', { is_error: true, startup_failure_reason: 'proxy_invalid' })]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} expectHistory replayReady />,
    )
    expect(container.querySelector('.chat-empty')).toBeNull()
    expect(container.textContent).not.toContain('Start a conversation')
  })

  // Keep this the FIRST test that opens the game: the lazy component's payload
  // is module-level, so after any earlier open it would be resolved already
  // and this would pass without exercising the prefetched path.
  it('opens the easter-egg game in the same commit once the empty state has prefetched its chunk', async () => {
    const { container } = render(<MessageList items={[]} />)
    // The empty state's prefetch effect started the import; wait for the same
    // module, then one more macrotask so MessageList's own handler has run.
    await import('./EasterEggGame')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const icon = container.querySelector('.chat-empty-icon') as HTMLElement
    fireEvent.click(icon); fireEvent.click(icon); fireEvent.click(icon)
    // No waitFor: a prefetched lazy game must not suspend (React would hold
    // the empty fallback for its reveal throttle).
    expect(container.querySelector('.easter-egg-game')).toBeTruthy()
  })

  it('swaps the empty state for the easter-egg game after triple-clicking the icon', async () => {
    const { container } = render(<MessageList items={[]} />)
    // game not present initially
    expect(container.querySelector('.easter-egg-game')).toBeNull()
    // triple-click the sparkle icon to unlock
    const icon = container.querySelector('.chat-empty-icon') as HTMLElement
    fireEvent.click(icon)
    fireEvent.click(icon)
    fireEvent.click(icon)
    // React.lazy: the game mounts once its chunk has resolved.
    await waitFor(() => expect(container.querySelector('.easter-egg-game')).toBeTruthy())
    // exit returns to the empty state
    fireEvent.click(container.querySelector('[aria-label="Exit game"]') as HTMLElement)
    expect(container.querySelector('.easter-egg-game')).toBeNull()
    expect(container.querySelector('.chat-empty')).toBeTruthy()
  })

  it('closes the easter-egg game when messages arrive', async () => {
    const { container, rerender } = render(<MessageList items={[]} />)
    const icon = container.querySelector('.chat-empty-icon') as HTMLElement
    fireEvent.click(icon); fireEvent.click(icon); fireEvent.click(icon)
    await waitFor(() => expect(container.querySelector('.easter-egg-game')).toBeTruthy())
    // messages arrive (non-empty items) → game closes
    rerender(<MessageList items={toItems([
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'hi' }] } }),
    ])} />)
    expect(container.querySelector('.easter-egg-game')).toBeNull()
  })

  it('applies clearing class while clearing', () => {
    const items = toItems([
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'hi' }] } }),
    ])
    const { container } = render(<MessageList items={items}  clearing />)
    expect(
      container.querySelector('.chat-messages')?.classList.contains('chat-messages-clearing'),
    ).toBe(true)
  })

  it('removes the clearing class and reveals the empty state when clearing completes', () => {
    const items = toItems([
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'hi' }] } }),
    ])
    const { container, rerender } = render(<MessageList items={items}  clearing />)
    // clearing flips false + store wiped (items empty) in the same transition
    rerender(<MessageList items={[]}  clearing={false} />)

    expect(
      container.querySelector('.chat-messages')?.classList.contains('chat-messages-clearing'),
    ).toBe(false)
    expect(container.querySelector('.chat-messages-empty')).toBeTruthy()
  })

  it('renders a custom emptyStateContent when provided', () => {
    const { container } = render(
      <MessageList items={[]}  emptyStateContent={<div data-testid="custom-empty">custom hint</div>} />,
    )
    expect(container.querySelector('[data-testid="custom-empty"]')).toBeTruthy()
    // Default empty state must NOT also render.
    expect(container.querySelector('.chat-empty')).toBeNull()
  })

  it('injects emptyStateExtra into the default empty state', () => {
    const { container } = render(
      <MessageList items={[]} emptyStateExtra={<div data-testid="env-extra">mcp chips</div>} />,
    )
    const extra = container.querySelector('[data-testid="env-extra"]')
    expect(extra).toBeTruthy()
    // Inside the default ChatEmptyState stack — an addition, not a replacement
    expect(extra!.closest('.chat-empty')).toBeTruthy()
  })

  it('ignores emptyStateExtra when emptyStateContent overrides the default', () => {
    const { container } = render(
      <MessageList
        items={[]}
        emptyStateContent={<div data-testid="custom-empty">custom hint</div>}
        emptyStateExtra={<div data-testid="env-extra">mcp chips</div>}
      />,
    )
    expect(container.querySelector('[data-testid="env-extra"]')).toBeNull()
    expect(container.querySelector('[data-testid="custom-empty"]')).toBeTruthy()
  })

  it('adds transcript reveal only after keyed messages are ready', async () => {
    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Ready now' }] },
      }),
    ]
    const items = toItems(msgs as SdkMessage[])

    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(false)

    rerender(<MessageList items={items}  transcriptRevealKey="session-a" />)
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(true)
      // Row stagger is declarative now: the container class + a per-row
      // `--reveal-stagger` custom property (inert until the class lands).
      expect(container.querySelector<HTMLElement>('.virtuoso-item-wrapper')?.style.getPropertyValue('--reveal-stagger')).toBeTruthy()
    })

    rerender(<MessageList items={[]}  transcriptRevealKey="session-b" />)
    rerender(<MessageList items={items}  transcriptRevealKey="session-b" />)
    // New key: the one-shot is consumed by the empty render, so the reveal
    // class must NOT come back — the transcript renders plain.
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(false)
  })

  it('does not release the reveal while Virtuoso has rendered zero rows', async () => {
    // The production race: react-virtuoso's item-list mounts VISIBLE (its
    // "hidden until the initial scroll completes" flip is applied
    // asynchronously), so a release poll that only checks visibility can fire
    // while the list still has ZERO rendered rows — consuming the one-shot
    // reveal into an empty container, after which every row mounts with no
    // entrance animation at all. The release must wait for actual rows.
    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Ready now' }] },
      }),
    ]
    const items = toItems(msgs as SdkMessage[])

    // List mounted, still empty (Virtuoso hasn't rendered its window yet).
    virtuosoMockState.renderItems = false
    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )

    // Several frames pass — the poll must keep waiting, not release into the
    // empty container.
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))) })
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))) })
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(false)
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(true)

    // Rows render — only NOW may the reveal apply. (New array instance: the
    // identical-props rerender above would be swallowed by memo(MessageList)
    // and the mock would never re-render its rows.)
    virtuosoMockState.renderItems = true
    rerender(<MessageList items={[...items]} transcriptRevealKey="session-a" />)
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(true)
    })
  })

  it('scopes the reveal animation to rows present at the flip — late arrivals stay plain', async () => {
    // A row that mounts AFTER the reveal flip is a live arrival, not part of
    // the one-shot transcript transition: it must not inherit the staggered
    // reveal (whose time-boxed window can't cover it — it would pop from
    // backwards-fill invisibility mid-rise), and the snapshot rows keep
    // playing theirs.
    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'First' }] },
      }),
    ]
    const items = toItems(msgs as SdkMessage[])

    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(true)
    })
    const before = container.querySelector('.virtuoso-item-wrapper')
    expect(before?.classList.contains('transcript-reveal-row')).toBe(true)

    // A live arrival lands during the reveal window.
    const later = toItems([
      ...msgs,
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Second — arrived after the flip' }] },
      }),
    ] as SdkMessage[])
    rerender(<MessageList items={later} transcriptRevealKey="session-a" />)

    const wrappers = container.querySelectorAll('.virtuoso-item-wrapper')
    expect(wrappers.length).toBe(2)
    expect(wrappers[0].classList.contains('transcript-reveal-row')).toBe(true)
    expect(wrappers[1].classList.contains('transcript-reveal-row')).toBe(false)
    expect(wrappers[1].classList.contains('msg-enter')).toBe(false)
  })

  it('excludes optimistic placeholders from the reveal snapshot', async () => {
    // An optimistic send that lands during the initial replay window must not
    // fade in with the whole-transcript reveal: its echo re-key remounts the
    // row at full opacity tens of ms later, which would cut the reveal fade
    // short — the same "sending → acked" flash the row.sending guard prevents
    // for msg-enter. The user's own send renders settled; only history rows
    // play the reveal.
    const history = toItems([
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'History' }] } }),
    ] as SdkMessage[])
    const optimistic: TranscriptItem = {
      id: 'optimistic:abc',
      msg: makeMsg('user', {
        uuid: 'optimistic:abc',
        message: { content: [{ type: 'text', text: 'hello' }] },
      }),
      plainText: 'hello',
      isCompactSummary: false,
      hiddenByDefault: false,
      sending: true,
      receivedAt: Date.now(),
    }

    const { container } = render(
      <MessageList items={[...history, optimistic]} transcriptRevealKey="session-a" />,
    )
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(true)
    })

    const wrappers = container.querySelectorAll('.virtuoso-item-wrapper')
    expect(wrappers.length).toBe(2)
    // History row plays the reveal; the optimistic placeholder does not.
    expect(wrappers[0].classList.contains('transcript-reveal-row')).toBe(true)
    expect(wrappers[1].classList.contains('transcript-reveal-row')).toBe(false)
    expect(wrappers[1].classList.contains('msg-enter')).toBe(false)
  })

  it('drops a reveal row at its animationend and closes the reveal at the last one', async () => {
    // The snapshot row class must not outlive the animation (a scroll-driven
    // remount inside the window would replay it): each row's animationend
    // shrinks the snapshot, and the last one clears the container class too.
    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'One' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Two' }] } }),
    ]
    const items = toItems(msgs as SdkMessage[])

    const { container } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    await waitFor(() => {
      expect(container.querySelectorAll('.transcript-reveal-row').length).toBe(2)
    })

    const fireRevealEnd = (row: Element) => {
      const ev = new Event('animationend', { bubbles: true }) as Event & { animationName: string }
      ev.animationName = 'transcript-item-reveal'
      act(() => { row.dispatchEvent(ev) })
    }
    const rows = () => container.querySelectorAll('.transcript-reveal-row')

    fireRevealEnd(container.querySelectorAll('.virtuoso-item-wrapper')[0])
    await waitFor(() => {
      expect(rows().length).toBe(1)
    })
    // Container still revealing — one row is still animating.
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(true)

    fireRevealEnd(container.querySelectorAll('.virtuoso-item-wrapper')[1])
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(false)
    })
    expect(rows().length).toBe(0)
  })

  it('drops the reveal hold when the transcript empties before release', async () => {
    // Armed (rows ready) but the transcript emptied before the release poll
    // ran (EVICT_MESSAGES / mid-replay /clear): the pending hold must drop,
    // or the empty state sticks at opacity 0 forever.
    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Doomed' }] } }),
    ]
    const items = toItems(msgs as SdkMessage[])

    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(true)

    rerender(<MessageList items={[]} transcriptRevealKey="session-a" />)
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(false)
    })
    // The empty state must actually be visible (not held at opacity 0).
    expect(container.querySelector('.chat-messages-empty')).toBeTruthy()
  })

  it('does not hide keyless filtered subagent transcripts behind reveal pending state', () => {
    const msgs = [
      makeMsg('assistant', {
        parent_tool_use_id: 'agent-1',
        message: { content: [{ type: 'text', text: 'Subagent detail' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} parentToolUseIdFilter="agent-1" />,
    )

    const messages = container.querySelector('.chat-messages')
    expect(container.textContent).toContain('Subagent detail')
    expect(messages?.classList.contains('chat-messages-reveal-pending')).toBe(false)
  })

  it('injects the subagent prompt above the filtered children (bypasses parent filter)', () => {
    // The SDK doesn't echo an ASYNC subagent's input prompt as a child frame,
    // so the parent_tool_use_id filter would leave the reply with no question.
    // The row model synthesises it from the `subagent` record.
    const msgs = [
      makeMsg('assistant', {
        parent_tool_use_id: 'agent-1',
        message: { content: [{ type: 'text', text: 'Subagent reply' }] },
      }),
    ]

    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        parentToolUseIdFilter="agent-1"
        subagent={subagentRecord('agent-1', { prompt: 'Investigate the scroll structure' })}
      />,
    )

    expect(container.textContent).toContain('Investigate the scroll structure')
    expect(container.textContent).toContain('Subagent reply')
  })

  it('suppresses the synthetic prompt when the SDK already echoed it as a child frame', () => {
    // Synchronous subagents DO get a child user echo. Injecting anyway would
    // show the prompt twice.
    const msgs = [
      makeMsg('user', {
        parent_tool_use_id: 'agent-1',
        message: { content: [{ type: 'text', text: 'Investigate the scroll structure' }] },
      }),
    ]
    const items = toItems(msgs as SdkMessage[]).map((it) => ({
      ...it,
      plainText: 'Investigate the scroll structure',
    }))

    const { container } = render(
      <MessageList
        items={items}
        parentToolUseIdFilter="agent-1"
        subagent={subagentRecord('agent-1', { prompt: 'Investigate the scroll structure' })}
      />,
    )

    const occurrences = container.querySelectorAll('[data-message-id]')
    expect(occurrences.length).toBe(1)
  })

  it('appends a synchronous subagent result below the filtered children', () => {
    // A sync subagent's reply lands as the Agent tool_result on the MAIN
    // thread (parent_tool_use_id = null), so the parent filter hides it.
    const msgs = [
      makeMsg('user', {
        parent_tool_use_id: 'agent-1',
        message: { content: [{ type: 'text', text: 'Prompt echo' }] },
      }),
    ]

    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        parentToolUseIdFilter="agent-1"
        subagent={subagentRecord('agent-1', {
          status: 'done',
          isAsync: false,
          result: { content: 'Subagent final output', isError: false },
        })}
      />,
    )

    expect(container.textContent).toContain('Prompt echo')
    expect(container.textContent).toContain('Subagent final output')
  })

  it('does NOT append the result row for an async subagent (already streamed as a child)', () => {
    const { container } = render(
      <MessageList
        items={toStableItems([
          makeMsg('assistant', {
            uuid: 'child-1',
            parent_tool_use_id: 'agent-1',
            message: { content: [{ type: 'text', text: 'Streamed child reply' }] },
          }),
        ] as SdkMessage[])}
        parentToolUseIdFilter="agent-1"
        subagent={subagentRecord('agent-1', {
          status: 'done',
          isAsync: true,
          resultOrigin: 'streamed',
          result: { content: 'Streamed child reply', isError: false },
        })}
      />,
    )

    expect(container.textContent).toContain('Streamed child reply')
    expect(container.querySelectorAll('[data-message-id]')).toHaveLength(1)
  })

  it('appends a terminal async notification result that has no streamed source row', () => {
    const { container } = render(
      <MessageList
        items={[]}
        parentToolUseIdFilter="agent-1"
        subagent={subagentRecord('agent-1', {
          status: 'done',
          isAsync: true,
          resultOrigin: 'notification',
          result: { content: 'Notification-only result', isError: false },
        })}
      />,
    )

    expect(container.textContent).toContain('Notification-only result')
  })

  it('keeps each row on its own DOM node when a row is removed from the MIDDLE of the list', () => {
    // Regression guard for the "scrolling shows a blank screen" class of bug.
    //
    // `renderableItems` is not append-only: `willRenderEmpty(…,
    // isResultConsumed)` drops rows whose tool_result has since been merged
    // into the owning tool card, so a row that already rendered can vanish
    // from the middle. With Virtuoso's default index keys, React then re-maps
    // every following row one slot up — row N's DOM node (and its measured
    // height / mounted subtree state) is handed to row N+1, and Virtuoso's
    // index-keyed size cache is wrong for everything past the removal point.
    //
    // `computeItemKey` by message id is what prevents that. Assert it
    // structurally: the surviving rows must keep their own element instances.
    const msgs = [0, 1, 2, 3, 4].map((i) =>
      makeMsg('assistant', {
        uuid: `m-${i}`,
        message: { content: [{ type: 'text', text: `message ${i}` }] },
      }),
    )
    const items = toItems(msgs as SdkMessage[])

    const nodeFor = (container: HTMLElement, id: string) =>
      container.querySelector(`[data-message-id="${id}"]`)

    const { container, rerender } = render(<MessageList items={items} />)
    const before = new Map(
      items.map((it) => [it.id, nodeFor(container, it.id)] as const),
    )
    // Every row got its own node to begin with.
    for (const [id, node] of before) expect(node, `initial node for ${id}`).not.toBeNull()

    // Drop the middle row, exactly as an isResultConsumed flip would.
    const withoutMiddle = items.filter((it) => it.id !== items[2].id)
    rerender(<MessageList items={withoutMiddle} />)

    expect(nodeFor(container, items[2].id)).toBeNull()
    for (const it of withoutMiddle) {
      expect(nodeFor(container, it.id), `row ${it.id} kept its node`).toBe(before.get(it.id))
    }
  })

  it('reports the GEOMETRIC visible top, not the rendered range start', () => {
    // Regression guard for a bug the upward-overscan fix introduced:
    // `increaseViewportBy.top` makes Virtuoso render ~600px ABOVE the fold, so
    // `rangeChanged.startIndex` is no longer the row the user is looking at.
    // Three consumers read it as if it were — the pinned "current question"
    // header, search's nearest-match, and prev/next user-message navigation —
    // so the header would stay stuck on an older question.
    const msgs = [
      makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'first question' }] } }),
      makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'first answer' }] } }),
      makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'second question' }] } }),
      makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'second answer' }] } }),
      makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'tail' }] } }),
    ]
    const onPinned = vi.fn()
    const onVisibleRange = vi.fn()
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        onPinnedUserMessageChange={onPinned}
        onVisibleRangeChange={onVisibleRange}
      />,
    )

    // Lay the rows out: the scroller viewport starts at y=1000, and rows 0-2
    // sit entirely above it (they're only rendered because of the overscan).
    // Row 3 is the first one actually visible.
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
    })
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]'))
    expect(rows).toHaveLength(5)
    rows.forEach((row, i) => {
      const top = 700 + i * 100
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top, bottom: top + 100, left: 0, right: 800, height: 100, width: 800 }),
      })
    })

    onPinned.mockClear()
    onVisibleRange.mockClear()
    // Real Virtuoso would report startIndex = 0 here (row 0 IS rendered).
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 4 })
    })

    // Data-space index 3, resolved from geometry — not 0 from the range.
    expect(onVisibleRange).toHaveBeenCalledWith(3)
    // …so the pinned question is the SECOND one (index 2 < 3), not the first.
    expect(onPinned).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'second question' }),
    )
  })

  it('keeps the pinned question stable across a front prepend (index rebase)', () => {
    // Regression guard for the session-switch flicker: a tail-first backfill
    // PREPENDS older history in several chunks. The `items-changed re-emit`
    // effect recomputes the pin from `topVisibleIdxRef` — a DATA-space index
    // that the prepend shifts — so without a rebase it pinned an OLDER
    // question on every chunk until the next rangeChanged corrected it. The
    // anchor's frontShift must shift the stored index in the same render.
    const onPinned = vi.fn()
    const { container, rerender } = render(
      <MessageList
        items={toStableItems(PINNED_MSGS)}
        onPinnedUserMessageChange={onPinned}
      />,
    )

    stubPinnedGeometry(container)

    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 4 })
    })
    expect(onPinned).toHaveBeenCalledTimes(1)
    expect(onPinned).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q-1', text: 'second question' }),
    )

    // Two older rows land at the front (a backfill chunk) with NO new
    // rangeChanged. The rebase must shift the stored visible-top by +2 so the
    // re-emit resolves to the SAME question — no emission at all.
    rerender(
      <MessageList
        items={toStableItems([...PINNED_OLDER, ...PINNED_MSGS])}
        onPinnedUserMessageChange={onPinned}
      />,
    )
    // Without the rebase this fires with the stale index and pins 'first
    // question' (the prepended rows push everything down).
    expect(onPinned).toHaveBeenCalledTimes(1)

    // A genuine rangeChanged after the prepend measures the same visual row
    // (its offset stamp moved with firstItemIndex) → same data-space top →
    // still no duplicate emission.
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 6 })
    })
    expect(onPinned).toHaveBeenCalledTimes(1)
    expect(onPinned).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q-1', text: 'second question' }),
    )
  })

  it('freezes pinned notifications while transcriptSettling and emits once on settle', () => {
    // Second half of the session-switch flicker: while a tail-first burst is
    // draining, the MEASURED visible top itself oscillates (Virtuoso scroll
    // anchoring + height re-measurement on every prepended chunk), so even a
    // correctly-rebased pin flips with each chunk. While the transcript is
    // settling, the parent notification must be frozen — internal tracking
    // keeps running — and exactly one notification fires when the gate lifts.
    const onPinned = vi.fn()
    const { container, rerender } = render(
      <MessageList
        items={toStableItems(PINNED_MSGS)}
        transcriptSettling
        onPinnedUserMessageChange={onPinned}
      />,
    )

    stubPinnedGeometry(container)

    // Viewport moves across user-message boundaries while settling — frozen.
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 4 })
    })
    expect(onPinned).not.toHaveBeenCalled()

    // A backfill chunk prepends mid-burst; the measured top churns — frozen.
    // (No re-stub: the existing rows keep their rects, the prepended rows
    // have none and measure at 0, so the geometric top stays on the same
    // visual row — matching what real Virtuoso's scroll anchoring does.)
    rerender(
      <MessageList
        items={toStableItems([...PINNED_OLDER, ...PINNED_MSGS])}
        transcriptSettling
        onPinnedUserMessageChange={onPinned}
      />,
    )
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 6 })
    })
    expect(onPinned).not.toHaveBeenCalled()

    // The burst closes (settling lifts): exactly ONE notification with the
    // settled pin — the second question above the current viewport top.
    rerender(
      <MessageList
        items={toStableItems([...PINNED_OLDER, ...PINNED_MSGS])}
        transcriptSettling={false}
        onPinnedUserMessageChange={onPinned}
      />,
    )
    expect(onPinned).toHaveBeenCalledTimes(1)
    expect(onPinned).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q-1', text: 'second question' }),
    )
  })

  it('retains the pinned question at a paging boundary while hasOlder, clears at the true top', () => {
    // The pin only nulls when the visible top reaches the loaded window's
    // leading edge. While older history remains (hasOlder) that null is a
    // paging-boundary artifact — an older page is about to prepend above —
    // not "the question is on screen", so the header must not flicker off.
    // It clears only once hasOlder flips false at the true transcript top.
    const onPinned = vi.fn()
    const { container, rerender } = render(
      <MessageList
        items={toStableItems(PINNED_MSGS)}
        hasOlder
        onPinnedUserMessageChange={onPinned}
      />,
    )

    // Viewport top at y=1000 → data-space top 3 → pin 'q-1' (index 2 < 3).
    stubPinnedGeometry(container)
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 4 })
    })
    expect(onPinned).toHaveBeenCalledTimes(1)
    expect(onPinned).toHaveBeenCalledWith(expect.objectContaining({ id: 'q-1' }))

    // Climb to the window's leading edge: viewport top y=700 → row 0 (q-0)
    // is the visible top → data-space top 0 → no user message strictly above
    // → the pin computes null. hasOlder is still true, so RETAIN 'q-1'.
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 700, bottom: 1300, left: 0, right: 800, height: 600, width: 800 }),
    })
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: 0, endIndex: 4 })
    })
    expect(onPinned).toHaveBeenCalledTimes(1) // no null emission — retained

    // The last older page lands and reports nothing older: hasOlder flips
    // false at the true top. The recompute re-runs and the null pin is now
    // real → the header clears.
    rerender(
      <MessageList
        items={toStableItems(PINNED_MSGS)}
        hasOlder={false}
        onPinnedUserMessageChange={onPinned}
      />,
    )
    expect(onPinned).toHaveBeenCalledTimes(2)
    expect(onPinned).toHaveBeenLastCalledWith(null)
  })

  it('pre-renders rows above the fold (upward overscan is non-zero)', () => {
    // Config lock: the mock renders every row, so this can't be asserted
    // behaviourally. Upward overscan is what gives an expensive transcript
    // row (Markdown / tool output / DiffView) time to mount and measure
    // before it enters the viewport; at 0 a scroll-up paints an empty band.
    render(
      <MessageList
        items={toItems([
          makeMsg('assistant', { uuid: 'm-0', message: { content: [{ type: 'text', text: 'hi' }] } }),
        ] as SdkMessage[])}
      />,
    )
    const overscan = virtuosoMockState.lastIncreaseViewportBy
    expect(typeof overscan).toBe('object')
    expect((overscan as { top: number }).top).toBeGreaterThan(0)
  })

  it('wires the height-estimate cache into Virtuoso (Item + heightEstimates)', () => {
    // Wiring lock for the scroll-jitter fix (row-height-cache.ts): the mock
    // can't exercise Virtuoso's estimate consumption or the custom Item's
    // measurement, so assert the props are still passed. Dropping either one
    // (a refactor of virtuosoComponents, say) would silently restore the
    // probe-default jitter while every behavioural test stays green.
    render(
      <MessageList
        items={toItems([
          makeMsg('assistant', { uuid: 'm-0', message: { content: [{ type: 'text', text: 'hi' }] } }),
        ] as SdkMessage[])}
      />,
    )
    // memo() returns an object ExoticComponent, not a function.
    expect(virtuosoMockState.lastItemComponent).toBeDefined()
    const estimates = virtuosoMockState.lastHeightEstimates
    expect(Array.isArray(estimates)).toBe(true)
    // One entry per data item — DATA-space (Virtuoso applies the
    // firstItemIndex offset itself).
    expect(estimates!.length).toBeGreaterThan(0)
    estimates!.forEach((h) => expect(h).toBeGreaterThan(0))
  })

  it('reveals filtered subagent transcripts when keyed', async () => {
    const msgs = [
      makeMsg('assistant', {
        parent_tool_use_id: 'agent-1',
        message: { content: [{ type: 'text', text: 'Subagent detail' }] },
      }),
    ]

    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        parentToolUseIdFilter="agent-1"
        transcriptRevealKey="subagent:agent-1"
 />,
    )

    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal')).toBe(true)
      expect(container.querySelector<HTMLElement>('.virtuoso-item-wrapper')?.style.getPropertyValue('--reveal-stagger')).toBeTruthy()
    })
  })

  it('filters out stream_event messages', () => {
    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'hi' }] } }),
      makeMsg('stream_event'),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'hello' }] } }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    // stream_event should not be rendered
    expect(container.textContent).not.toContain('stream_event')
  })

  it('renders assistant messages', () => {
    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Hello world' }] },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    expect(container.textContent).toContain('Hello world')
  })

  it('renders system/permission_denied with tool + reason (not the raw-type fallback)', () => {
    const msgs = [
      makeMsg('system', {
        subtype: 'permission_denied',
        tool_name: 'Bash',
        tool_use_id: 'tu1',
        decision_reason_type: 'rule',
        decision_reason: 'denied by settings',
        message: 'Bash is not allowed',
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('Bash')
    expect(text).toContain('rule: denied by settings')
    // Not the bare "system · permission_denied" fallback header.
    expect(text).not.toContain('permission_denied\n')
    expect(container.querySelector('.turn-tail-danger')).not.toBeNull()
  })

  it('renders system/informational at the given level', () => {
    const msgs = [
      makeMsg('system', { subtype: 'informational', content: 'hook blocked the prompt', level: 'warning' }),
      makeMsg('system', { subtype: 'informational', content: 'try this instead', level: 'suggestion' }),
      makeMsg('system', { subtype: 'informational', content: 'just an FYI', level: 'info' }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    expect(container.textContent).toContain('hook blocked the prompt')
    // warning / suggestion render as cards with an uppercase header label.
    const warning = container.querySelector('.informational--warning')
    expect(warning).not.toBeNull()
    expect(warning?.querySelector('.msg-header')?.textContent).toContain('warning')
    const suggestion = container.querySelector('.informational--suggestion')
    expect(suggestion).not.toBeNull()
    expect(suggestion?.querySelector('.msg-header')?.textContent).toContain('suggestion')
    // info / notice stay headerless muted lines (no card modifier, no header).
    const info = container.querySelector(
      '.msg.informational:not(.informational--warning):not(.informational--suggestion)',
    )
    expect(info).not.toBeNull()
    expect(info?.querySelector('.msg-header')).toBeNull()
  })

  it('renders system/model_refusal_fallback as the fallback notice', () => {
    const msgs = [
      makeMsg('system', {
        subtype: 'model_refusal_fallback',
        original_model: 'claude-opus-5',
        fallback_model: 'claude-sonnet-5',
        retracted_message_uuids: ['a1'],
        content: 'refused; retrying',
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('refused by claude-opus-5')
    expect(text).toContain('retrying on claude-sonnet-5')
    expect(container.querySelector('.refusal-fallback')).not.toBeNull()
  })

  it('renders tool_use_summary as a compact summary line', () => {
    const msgs = [
      makeMsg('tool_use_summary', { summary: 'ran 3 searches', preceding_tool_use_ids: ['a', 'b'] }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    expect(container.textContent).toContain('ran 3 searches')
    expect(container.querySelector('.tool-use-summary')).not.toBeNull()
  })

  it('marks renderable first and last rows for symmetric outer spacing', () => {
    const msgs = [
      makeMsg('system', { subtype: 'status' }),
      makeMsg('user', { message: { content: [{ type: 'text', text: 'first' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'middle' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'last' }] } }),
      makeMsg('system', { subtype: 'status' }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    const rows = Array.from(container.querySelectorAll('.virtuoso-item-wrapper'))
    expect(rows).toHaveLength(3)
    expect(rows[0].classList.contains('transcript-first-item')).toBe(true)
    expect(rows[0].classList.contains('transcript-last-item')).toBe(false)
    expect(rows[1].classList.contains('transcript-first-item')).toBe(false)
    expect(rows[1].classList.contains('transcript-last-item')).toBe(false)
    expect(rows[2].classList.contains('transcript-first-item')).toBe(false)
    expect(rows[2].classList.contains('transcript-last-item')).toBe(true)
  })

  it('static marks the snapshot wrap', () => {
    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Settled message' }] },
      }),
    ]

    const { container } = render(
      <MessageList static items={toItems(msgs as SdkMessage[])} />,
    )

    expect(container.querySelector('.chat-messages-wrap')?.getAttribute('data-static-transcript')).toBe('true')
    expect(container.querySelector('.chat-messages-wrap')?.getAttribute('data-following')).toBe('false')
  })

  it('static preview starts Virtuoso at the seek target, not at 0', () => {
    // Regression guard for "preview can't jump to the result": a static
    // preview must hand Virtuoso the target row as initialTopMostItemIndex
    // (measured at mount) instead of starting at 0 and relying on a
    // post-mount seek that estimates off-screen row heights.
    const msgs = [0, 1, 2, 3, 4].map((i) =>
      makeMsg(i % 2 === 0 ? 'user' : 'assistant', {
        message: { content: [{ type: 'text', text: `m${i}` }] },
      }),
    )
    const items = toItems(msgs as SdkMessage[])

    const { rerender } = render(
      <MessageList static items={items} searchActiveMsgIdx={2} searchActiveMatchInItem={0} />,
    )
    expect(virtuosoMockState.lastInitialTopMostItemIndex).toBe(2)

    // No target → start at the top (0), unchanged.
    rerender(<MessageList static items={items} />)
    expect(virtuosoMockState.lastInitialTopMostItemIndex).toBe(0)
  })

  it('re-pins to the bottom when the bottom stack height changes (spacer grows)', () => {
    // Regression guard for "the scrollbar sits one line short of the bottom
    // while the bottom stack's height is changing". The bottom-stack
    // ResizeObserver calls setBottomStackHeight — an async state update;
    // the Virtuoso Footer spacer that reserves room for the overlay only
    // commits its new height AFTER that update. Re-pinning synchronously
    // inside the observer callback (the old code) read a STALE scrollHeight
    // (pre-commit spacer) and left the viewport short every time the stack
    // grew, and the content-growth backstop doesn't cover it (the spacer lives
    // in the Footer slot, a SIBLING of the item-list the backstop observes, so
    // an item-list ResizeObserver never fires on spacer growth). The fix
    // re-pins in a layout effect keyed on the COMMITTED spacer height, so
    // scrollHeight is fresh when the pin runs.
    //
    // This test models the spacer's contribution to scrollHeight (real Virtuoso
    // includes the Footer spacer in scrollHeight) and asserts the scroller is
    // pinned to the FRESH bottom after the region grows — a value the
    // stale-read path cannot reach.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // at bottom (200 - 100)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Settled message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(scroller).not.toBeNull()
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    expect(stack).not.toBeNull()

    // Model real Virtuoso: scrollHeight includes the Footer spacer's height.
    // The spacer is re-rendered with `height: bottomStackHeight`, so
    // reading it from the DOM tracks the COMMITTED spacer — the value a
    // post-commit layout effect sees, but a synchronous observer callback
    // (which runs before the state update flushes) does NOT.
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => {
        const spacer = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
        const spacerH = spacer ? (Number.parseFloat(spacer.style.height) || 0) : 0
        return 200 + spacerH
      },
    })

    let stackHeight = 0
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })

    // Grow the bottom stack 0 -> 40 -> 80 (a bottom card growing inside it;
    // the observer watches the whole stack, so this drives the same path).
    // Each growth commits a taller spacer, so the real bottom moves
    // 200 -> 240 -> 280.
    stackHeight = 40
    act(() => { fireResize(stack) })
    stackHeight = 80
    act(() => { fireResize(stack) })

    // Fresh bottom after the 80px spacer commits = 200 + 80 = 280. A
    // stale-read re-pin latches onto 240 (the bottom BEFORE the 80px spacer
    // committed) and, with no working backstop, never corrects — leaving
    // scrollTop at 240. Asserting 280 proves the pin reads the committed
    // (fresh) scrollHeight.
    expect(scroller.scrollTop).toBe(280)
  })

  it('re-pins while following when the content bottom moves down with no scrollTop change and no observer firing', () => {
    // Regression guard for "关掉动画效果后 Session 有时候滚动不到最底部".
    //
    // Every other backstop in this module re-pins from an ELEMENT-shaped
    // signal: the item-list ResizeObserver (border-box growth), the spacer
    // layout effect (committed spacer height) or the scroller ResizeObserver
    // (viewport shrink). A displacement that resizes none of them slips past
    // all three. That is what a Virtuoso size correction produces: the content
    // bottom moves DOWN under a viewport that is still following, scrollTop
    // does not change, and the only thing that ever sees it is a scroll event
    // whose geometry read says dist-from-true-bottom > 0. The handler treated
    // that as pin-lag
    // ('preserve') and did nothing — so the transcript stayed short with
    // follow still on.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // pinned at the true bottom (200 - 100)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Settled message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(scroller).not.toBeNull()

    // The content bottom drops 120px further down with scrollTop untouched and
    // nothing resized. The scroll event is the only signal — the shape Chromium
    // anchoring produces, and the shape a growth landing after the backstops'
    // last fire produces.
    act(() => {
      virtuosoMockState.scrollHeight = 320
      fireEvent.scroll(scroller)
    })

    // Snap to the new true bottom. The mock's scrollTop setter stores the value
    // the pin wrote (scrollHeight) rather than clamping the way a real browser
    // does, which is the same convention the other pin tests use.
    expect(scroller.scrollTop).toBe(320)
    // Still following: following MEANS "at the bottom" — a displacement is
    // corrected, not converted into a leave.
    expect(followingOf(container)).toBe('true')
  })

  it('lets a user gesture in mid-flight leave while the follow animation is running', () => {
    // Regression guard: an explicit user leave must survive the ANIMATING
    // guard. `syncBottomGeometry` short-circuits while `scrollAnimatingRef` is
    // set (the viewport is intentionally mid-flight), which silently swallowed
    // the leave latched by BOTH the gesture handlers and the scroll handler's
    // user-driven exception — and because nothing recorded it, the follow
    // invariant and the backstops then snapped the viewport back: the gesture
    // was erased, follow never dropped.
    vi.useFakeTimers()
    try {
      virtuosoMockState.atBottomReport = true
      virtuosoMockState.reportBeforeRef = true
      virtuosoMockState.scrollHeight = 300
      virtuosoMockState.clientHeight = 100
      virtuosoMockState.scrollTop = 200 // parked at the true bottom

      const msgs = [
        makeMsg('assistant', { message: { content: [{ type: 'text', text: 'settled' }] } }),
      ]
      const { container, rerender } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
      expect(scroller).not.toBeNull()

      // An appended message makes the mock call followOutput → the rAF follow
      // animation starts and holds `scrollAnimatingRef` for its duration (fake
      // timers keep it in flight until advanced).
      rerender(
        <MessageList
          items={toItems([...msgs, makeMsg('assistant', { message: { content: [{ type: 'text', text: 'new' }] } })] as SdkMessage[])}
        />,
      )

      // The user wheels up inside that window.
      act(() => { userWheel(scroller) })

      // The leave latched: follow is off despite the in-flight animation.
      expect(followingOf(container)).toBe('false')
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-pins an upward displacement no user gesture caused instead of dropping follow', () => {
    // Regression guard for the live-turn "有时候会滚动不到最底部" report. Mid-turn
    // the content grows under the viewport continuously, so dist-from-bottom is
    // large at almost every instant; the transcript's scrollTop is also moved by
    // our own pins, by Virtuoso's size corrections and by the browser's clamps.
    // Together those made any transient upward blip satisfy
    // `isScrollingUp && distTrue > 0`, latch 'disable-now' and drop follow for
    // the rest of the session — the viewport then never reaches the bottom
    // again. A leave now requires a real gesture (wheel / touch / overlay-thumb
    // drag); the same move without one is a displacement, and the follow
    // invariant snaps it back.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 300
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 200 // at the true bottom (300 - 100)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Live message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(scroller).not.toBeNull()

    // A 100px lift with nothing user-driven about it — the shape a clamp, a pin
    // correction or a Virtuoso scroll correction produces mid-turn.
    act(() => {
      virtuosoMockState.scrollTop = 100
      fireEvent.scroll(scroller)
    })

    // Still following ⇒ back at the bottom: the leave is for a user who
    // actually LEFT, not for a displacement.
    expect(scroller.scrollTop).toBe(300)
    expect(followingOf(container)).toBe('true')
  })

  it('attributes a wheel-up chained out of a nested stdout scroller at its top edge', () => {
    // Regression guard for the "stdout 滚到顶部滚不动" report. A `!`-command
    // card's stdout <pre> is a scroll container nested in the transcript.
    // Wheels over it belong to the pre (the nested-scroller gate skips them so
    // pre-scrolling never drops follow) — but when the pre is parked at its
    // TOP edge, the browser chains the wheel to the transcript, and that
    // chained scroll arrives with NO gesture evidence (the gate is exactly
    // what skipped the intent stamp). Unattributed, the follow invariant
    // re-pins it: the user wheeling up out of a long stdout could never scroll
    // the transcript past the bottom. A chained wheel at the top edge must be
    // attributed — it IS a transcript leave.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 300
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 200 // at the true bottom

    const bash = makeMsg('user', {
      message: {
        content:
          '<bash-input>seq 500</bash-input>\n<bash-exit code="0" />\n<bash-stdout>line\nline\nline</bash-stdout>',
      },
    })
    const { container } = render(<MessageList items={toItems([bash] as SdkMessage[])} />)

    const pre = container.querySelector('.bash-msg-pre') as HTMLElement
    expect(pre).not.toBeNull()
    // jsdom has no layout: give the pre the scrollable geometry the
    // nested-scroller gate reads, and the overflow-y the stylesheet applies.
    Object.defineProperty(pre, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(pre, 'clientHeight', { value: 320, configurable: true })
    pre.style.overflowY = 'auto'
    pre.scrollTop = 0 // parked at its top edge — the chain-to-transcript case

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(scroller).not.toBeNull()

    act(() => {
      // The wheel itself (over the nested scroller, parked at its top edge)...
      const event = new Event('wheel', { bubbles: true }) as Event & { deltaY: number }
      event.deltaY = -120
      pre.dispatchEvent(event)
      // ...followed by the chained upward scroll it produces on the transcript.
      virtuosoMockState.scrollTop = 100
      fireEvent.scroll(scroller)
    })

    // The chained scroll is the user's: follow drops and the viewport keeps
    // the position the chain took (no snap-back to the bottom).
    expect(scroller.scrollTop).toBe(100)
    expect(followingOf(container)).toBe('false')
  })

  it('still ignores a wheel-up over a nested stdout scroller that can consume it', () => {
    // The other half of the chained-wheel gate: a wheel the nested container
    // CAN consume (it is mid-scroll, not parked at its top edge) belongs to
    // that container — its scroll events don't bubble, so latching a leave
    // for it would drop follow while the transcript is still parked at the
    // bottom with nothing to re-arm it.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 300
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 200 // at the true bottom

    const bash = makeMsg('user', {
      message: {
        content:
          '<bash-input>seq 500</bash-input>\n<bash-exit code="0" />\n<bash-stdout>line\nline\nline</bash-stdout>',
      },
    })
    const { container } = render(<MessageList items={toItems([bash] as SdkMessage[])} />)

    const pre = container.querySelector('.bash-msg-pre') as HTMLElement
    expect(pre).not.toBeNull()
    Object.defineProperty(pre, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(pre, 'clientHeight', { value: 320, configurable: true })
    pre.style.overflowY = 'auto'
    pre.scrollTop = 1000 // mid-scroll — the pre consumes this wheel itself

    act(() => {
      const event = new Event('wheel', { bubbles: true }) as Event & { deltaY: number }
      event.deltaY = -120
      pre.dispatchEvent(event)
    })

    // Still following: the gesture scrolled the stdout, not the transcript.
    expect(followingOf(container)).toBe('true')
  })

  it('re-pins to the bottom when settled content grows AFTER the bottom overlay exits', () => {
    // Regression guard for the "bottom stack collapses, view bounces up a
    // bit" bug.
    //
    // The Virtuoso Footer spacer reserves the bottom stack's height so
    // settled messages scroll under the overlay cards. When a card exits and
    // the stack collapses, the spacer is removed.
    //
    // The settled-content-growth backstop (item-list ResizeObserver) tracks
    // `lastScrollHeight` MONOTONICALLY: it only updates on growth
    // (`sh > lastScrollHeight`) and skips on shrink. So while a card is
    // mounted, the spacer inflates `lastScrollHeight` to (content + spacer);
    // when the spacer then shrinks to 0 at card exit, `lastScrollHeight` is
    // NOT decremented — it stays inflated by ~the former spacer height.
    //
    // The final assistant message lands only ~15ms before the `result` frame
    // (server logs show assistant→result ≈ 10–16ms), so Virtuoso's async
    // re-measurement of that message at its real Markdown height frequently
    // lands AFTER the spacer is gone. That post-exit growth is compared
    // against the stale inflated `lastScrollHeight` and — being smaller than
    // the spacer inflation — is skipped, so the backstop never re-pins. The
    // viewport is left at the old scrollTop, short of the new bottom: the
    // visible "bounces up a bit" jolt.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.clientHeight = 100

    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'a' }] } }),
    ]

    let contentHeight = 200 // settled items (user + assistant)
    let stackHeight = 80    // a bottom card sitting in the stack

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement

    // Model a real browser scroller: scrollHeight = settled content + the
    // COMMITTED Footer spacer; scrollTop is clamped to [0, maxScrollTop] and
    // the clamp writes back (browsers physically reduce scrollTop when
    // content shrinks below it — the behaviour the bug hides behind).
    const readSpacer = () => {
      const sp = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
      return sp ? (Number.parseFloat(sp.style.height) || 0) : 0
    }
    let rawScrollTop = 0
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => contentHeight + readSpacer(),
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => {
        const max = Math.max(0, contentHeight + readSpacer() - 100)
        if (rawScrollTop > max) rawScrollTop = max // browser clamp-on-shrink
        return rawScrollTop
      },
      set: (v: number) => { rawScrollTop = v },
    })
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })

    // Commit the overlay -> spacer = 80 -> pin to bottom (200 + 80 - 100 = 180).
    stackHeight = 80
    act(() => { fireResize(stack) })
    expect(scroller.scrollTop).toBe(180)

    // Inflate the backstop's lastScrollHeight to the peak (content + spacer =
    // 280) by firing the item-list observer while the spacer is present.
    const itemList = scroller.querySelector('[data-testid="virtuoso-item-list"]') as HTMLElement
    act(() => { fireResize(itemList) })

    // The card exits and the stack collapses -> bottomStackHeight -> 0 ->
    // spacer removed. The stub ResizeObserver never fires on its own, so
    // drive the stack shrink explicitly — a real browser fires it here.
    // scrollHeight drops to 200 and the browser clamps scrollTop 180 -> 100
    // (bottom of the settled content).
    stackHeight = 0
    act(() => { fireResize(stack) })
    expect(scroller.scrollTop).toBe(100) // clamped to the post-exit bottom

    // Virtuoso now re-measures the final assistant message at its real
    // (taller) Markdown height — a post-exit content growth of 50px.
    contentHeight = 250
    act(() => { fireResize(itemList) })

    // The viewport MUST follow to the new bottom (250 - 100 = 150). With the
    // stale monotonic lastScrollHeight, the growth (250) is <= the inflated
    // peak (280), so the backstop skips the re-pin and scrollTop stays at
    // 100 — 50px short of the bottom (the "bounces up" jolt).
    expect(scroller.scrollTop).toBe(150)
  })

  it('bottom-stack wobble within the hysteresis band does not re-pin per frame', () => {
    // The 吸附感 root cause, locked: the bottom stack's height wobbles
    // 1–3px per frame, and every COMMITTED height re-fires the spacer layout
    // effect's instant scrollTop write — a per-frame hard write that glued
    // the viewport to the bottom. Sub-band wobble must not commit; a real
    // stack change (≥4px) must.
    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'a' }] } }),
    ]
    const contentHeight = 200
    let stackHeight = 80

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement

    const readSpacer = () => {
      const sp = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
      return sp ? (Number.parseFloat(sp.style.height) || 0) : 0
    }
    let rawScrollTop = 200 + 80 - 100
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => contentHeight + readSpacer(),
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => {
        const max = Math.max(0, contentHeight + readSpacer() - 100)
        return Math.min(rawScrollTop, max)
      },
      set: (v: number) => { rawScrollTop = v },
    })
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })

    // Commit the initial spacer (80) and pin to its bottom.
    act(() => { fireResize(stack) })
    expect(readSpacer()).toBe(80)
    expect(scroller.scrollTop).toBe(180)

    // 1–2px wobble — a card's sub-pixel flutter shape. No commit, no
    // spacer change, no pin.
    stackHeight = 82
    act(() => { fireResize(stack) })
    expect(readSpacer()).toBe(80)
    expect(scroller.scrollTop).toBe(180)

    stackHeight = 81
    act(() => { fireResize(stack) })
    expect(readSpacer()).toBe(80)
    expect(scroller.scrollTop).toBe(180)

    // A real 4px+ change crosses the band and commits (and re-pins).
    stackHeight = 84
    act(() => { fireResize(stack) })
    expect(readSpacer()).toBe(84)
    expect(scroller.scrollTop).toBe(184)

    // Shrink side: 84 → 83 stays (the band is absolute, not growth-only —
    // a 1px collapse of the reservation must not write either).
    stackHeight = 83
    act(() => { fireResize(stack) })
    expect(readSpacer()).toBe(84)
    expect(scroller.scrollTop).toBe(184)
  })

  it('item-list micro-deltas (≤3px) do not hard-write scrollTop', () => {
    // Sub-band row re-measures leave browser clamping alone but perform no
    // app-level write; a genuine delta still pins.
    const { state, scroller, itemList, fold } = scrollGeometryHarness({ drainBaseline: false })
    try {
      // This scenario starts while the baseline verification is still active;
      // the genuine delta must supersede that pass.
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      expect(scroller.scrollTop).toBe(180)
      const writesAtBaseline = state.appWrites
      state.contentHeight = 197
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline)
      state.contentHeight = 195
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline)

      state.contentHeight = 235
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline + 1)
      expect(scroller.scrollTop).toBe(215)
    } finally {
      setCollapseAnimating(fold, false)
      fold.remove()
      vi.useRealTimers()
    }
  })

  it('a fold animation in flight pins on EVERY item-list observation (bypasses the micro band)', () => {
    // Fractional fold frames pin immediately instead of entering the micro
    // band. Once the fold clears, the ordinary band and trailing pin resume.
    const { state, scroller, itemList, fold, startFold } = scrollGeometryHarness()
    try {
      expect(vi.getTimerCount()).toBe(0)
      expect(scroller.scrollTop).toBe(180)
      const writesAtBaseline = state.appWrites
      startFold()

      state.foldBodyH = 2
      state.contentHeight = 202
      state.itemListH = 202
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline + 1)
      expect(scroller.scrollTop).toBe(182)
      state.foldBodyH = 3
      state.contentHeight = 203
      state.itemListH = 203
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline + 2)
      expect(scroller.scrollTop).toBe(183)

      // A shrink keeps the ledger authoritative even where the browser's own
      // clamp already exposes the same visible position.
      state.foldBodyH = 1
      state.contentHeight = 201
      state.itemListH = 201
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline + 3)
      expect(scroller.scrollTop).toBe(181)

      state.foldBodyH = 3
      state.contentHeight = 203
      state.itemListH = 203
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline + 4)
      expect(scroller.scrollTop).toBe(183)

      act(() => { vi.advanceTimersByTime(TRAILING_MICRO_PIN_MS + 100) })
      expect(state.appWrites).toBe(writesAtBaseline + 4)

      fold.remove()
      setCollapseAnimating(fold, false)
      state.rawScrollTop = 183
      state.contentHeight = 206
      state.itemListH = 206
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline + 4)
      act(() => { vi.advanceTimersByTime(TRAILING_MICRO_PIN_MS + 100) })
      expect(state.appWrites).toBe(writesAtBaseline + 5)
      expect(scroller.scrollTop).toBe(186)
      act(() => { vi.advanceTimersByTime(2500) })
      expect(state.appWrites).toBe(writesAtBaseline + 5)
    } finally {
      setCollapseAnimating(fold, false)
      fold.remove()
      vi.useRealTimers()
    }
  })

  describe('central fold scroll arbitration', () => {
    const harness = scrollGeometryHarness

    it('defers follow and verify pins during a fold, then applies one at settle', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        // A non-fold pin arms the verify loop. It must stop writing as soon as
        // the fold owns the viewport instead of rebasing the fold ledger.
        state.contentHeight = 214
        state.itemListH = 214
        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(194)
        startFold()
        state.foldBodyH = 14
        state.contentHeight = 228
        state.itemListH = 228
        const writes = state.appWrites
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { fireEvent.scroll(scroller) })
        expect(state.appWrites).toBe(writes)

        // Lockstep performs the next alignment itself.
        act(() => { fireResize(itemList) })
        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(208)

        // A follow-invariant request during the next growth is also deferred.
        state.foldBodyH = 28
        state.contentHeight = 242
        state.itemListH = 242
        act(() => { fireEvent.scroll(scroller) })
        expect(state.appWrites).toBe(writes + 1)
        act(() => { fireResize(itemList) })
        expect(state.appWrites).toBe(writes + 2)
        expect(scroller.scrollTop).toBe(222)

        // One final request is applied once the fold releases ownership.
        state.foldBodyH = 42
        state.contentHeight = 256
        state.itemListH = 256
        act(() => { fireEvent.scroll(scroller) })
        expect(state.appWrites).toBe(writes + 2)
        act(() => { setCollapseAnimating(fold, false) })
        // The settle owns one rendering step of stand-down (the pacing probe
        // latch); the deferred write lands on the next frame.
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { vi.advanceTimersByTime(20) })
        expect(state.appWrites).toBe(writes + 3)
        expect(scroller.scrollTop).toBe(236)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('routes a spacer pin through the next fold observation', () => {
      const { state, scroller, stack, itemList, fold, startFold } = harness()
      try {
        startFold()
        state.foldBodyH = 14
        state.contentHeight = 214
        state.itemListH = 214
        state.stackHeight = 94
        const writes = state.appWrites

        act(() => { fireResize(stack) })
        expect(state.appWrites).toBe(writes)

        act(() => { fireResize(itemList) })
        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(208)

        // Deliver the previous write's scroll event before the margin-only
        // change, so the assertion isolates verification rather than follow.
        act(() => { fireEvent.scroll(scroller) })
        // The deferred pin must retain append-style verification: a later
        // margin-only bottom change (no RO / scroll event) is corrected too.
        state.contentHeight = 228
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { setCollapseAnimating(fold, false) })
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { vi.advanceTimersByTime(20) })
        expect(state.appWrites).toBe(writes + 2)
        expect(scroller.scrollTop).toBe(222)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('defers viewport-shrink writes until the fold settles', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        const scrollTo = vi.fn()
        scroller.scrollTo = scrollTo
        startFold()
        state.foldBodyH = 14
        state.contentHeight = 214
        state.itemListH = 214
        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(194)
        const writes = state.appWrites

        state.clientHeight = 50
        act(() => { fireResize(scroller) })
        expect(scrollTo).not.toHaveBeenCalled()
        act(() => { setCollapseAnimating(fold, false) })
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { vi.advanceTimersByTime(20) })
        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(244)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('does not start the follow rAF while a fold owns scrolling', () => {
      const { state, scroller, itemList, fold, startFold, appendMessage } = harness()
      try {
        const scrollTo = vi.fn()
        scroller.scrollTo = scrollTo
        startFold()
        state.foldBodyH = 14
        state.contentHeight = 214
        state.itemListH = 214
        const writes = state.appWrites

        appendMessage()
        act(() => { vi.advanceTimersByTime(20) })
        expect(scrollTo).not.toHaveBeenCalled()

        act(() => { fireResize(itemList) })
        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(194)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('aligns non-fold row growth through the next observation instead of dropping it', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        startFold()
        state.foldBodyH = 10
        state.contentHeight = 210
        state.itemListH = 210
        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(190)
        const writes = state.appWrites

        // The fold grows 10px while another row grows 100px in the same frame.
        state.foldBodyH = 20
        state.contentHeight = 320
        state.itemListH = 320
        act(() => { fireResize(itemList) })

        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(300)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('releases the previous follow animation when a fold takes ownership', () => {
      const { state, scroller, itemList, fold, startFold, appendMessage } = harness()
      try {
        appendMessage() // starts an animated follow before the fold
        startFold()
        appendMessage() // cancels it and defers to the fold
        state.foldBodyH = 14
        state.contentHeight = 214
        state.itemListH = 214
        const writes = state.appWrites
        act(() => { vi.advanceTimersByTime(20) })

        act(() => { fireResize(itemList) })
        state.foldBodyH = 28
        state.contentHeight = 228
        state.itemListH = 228
        act(() => { fireResize(itemList) })

        expect(state.appWrites).toBe(writes + 2)
        expect(scroller.scrollTop).toBe(208)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('uses absolute alignment when padding changes with a first-body fallback', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        startFold()
        itemList.style.paddingTop = '20px'
        state.foldBodyH = 10
        state.contentHeight = 230
        state.itemListH = 230

        act(() => { fireResize(itemList) })

        expect(scroller.scrollTop).toBe(210)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('accumulates sub-pixel non-fold growth instead of discarding it', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        startFold()
        state.foldBodyH = 10
        state.contentHeight = 210
        state.itemListH = 210
        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(190)

        for (let i = 0; i < 10; i++) {
          state.contentHeight += 0.8
          state.itemListH += 0.8
          act(() => { fireResize(itemList) })
        }

        expect(scroller.scrollTop).toBeCloseTo(198, 8)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('keeps verification when an absolute first observation consumes a settle pin', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        startFold()
        state.foldBodyH = 14
        state.contentHeight = 214
        state.itemListH = 214
        state.clientHeight = 0
        act(() => { fireResize(itemList) }) // reset the item-list baseline
        state.clientHeight = 100
        act(() => { fireEvent.scroll(scroller) }) // deferred settle correction
        const writes = state.appWrites

        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(194)
        act(() => { fireEvent.scroll(scroller) })
        state.contentHeight = 228
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { setCollapseAnimating(fold, false) })
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { vi.advanceTimersByTime(20) })

        expect(state.appWrites).toBe(writes + 2)
        expect(scroller.scrollTop).toBe(208)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('settles a deferred pin even when no fold-owned observation arrives', () => {
      const { state, scroller, stack, fold, startFold } = harness()
      try {
        startFold()
        state.contentHeight = 214
        state.stackHeight = 94
        const writes = state.appWrites
        act(() => { fireResize(stack) })
        expect(state.appWrites).toBe(writes)

        // No item-list RO occurs before the fold is cancelled.
        act(() => { setCollapseAnimating(fold, false) })
        act(() => { vi.advanceTimersByTime(20) })
        act(() => { vi.advanceTimersByTime(20) })

        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(208)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('cancels an existing follow animation on the first fold observation', () => {
      const { state, scroller, itemList, fold, startFold, appendMessage } = harness()
      try {
        appendMessage()
        startFold()
        state.foldBodyH = 14
        state.contentHeight = 214
        state.itemListH = 214
        const writes = state.appWrites

        act(() => { fireResize(itemList) })

        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(194)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('absolutely aligns margin-only bottom growth that the item-list does not report', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        startFold()
        state.foldBodyH = 10
        state.contentHeight = 210
        state.itemListH = 210
        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(190)
        const writes = state.appWrites

        state.contentHeight = 230
        act(() => { fireResize(itemList) })

        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(210)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })

    it('absolutely aligns a padding-only bottom change on a zero-height fold frame', () => {
      const { state, scroller, itemList, fold, startFold } = harness()
      try {
        startFold()
        state.foldBodyH = 10
        state.contentHeight = 210
        state.itemListH = 210
        act(() => { fireResize(itemList) })
        expect(scroller.scrollTop).toBe(190)
        const writes = state.appWrites

        itemList.style.paddingTop = '20px'
        state.contentHeight = 230
        state.itemListH = 230
        act(() => { fireResize(itemList) })

        expect(state.appWrites).toBe(writes + 1)
        expect(scroller.scrollTop).toBe(210)
      } finally {
        setCollapseAnimating(fold, false)
        fold.remove()
        vi.useRealTimers()
      }
    })
  })

  it('item-list micro-deltas schedule ONE trailing exact pin once the chain quiets', () => {
    // Positive sub-band growth has no browser clamp or scroll event. Its
    // debounce collapses the chain into one correction after verification ends.
    const { state, scroller, itemList, fold } = scrollGeometryHarness()
    try {
      expect(vi.getTimerCount()).toBe(0)
      expect(scroller.scrollTop).toBe(180)
      const writesAtBaseline = state.appWrites
      state.contentHeight = 202
      act(() => { fireResize(itemList) })
      state.contentHeight = 203
      act(() => { fireResize(itemList) })
      state.contentHeight = 206
      act(() => { fireResize(itemList) })
      expect(state.appWrites).toBe(writesAtBaseline)

      act(() => { vi.advanceTimersByTime(TRAILING_MICRO_PIN_MS + 100) })
      expect(state.appWrites).toBe(writesAtBaseline + 1)
      expect(scroller.scrollTop).toBe(186)

      act(() => { vi.advanceTimersByTime(2000) })
      expect(state.appWrites).toBe(writesAtBaseline + 1)
    } finally {
      setCollapseAnimating(fold, false)
      fold.remove()
      vi.useRealTimers()
    }
  })

  it('a pending trailing micro-pin does not survive a transcript switch', () => {
    // The timer is hook-instance state; the RO effect's cleanup tears down
    // the observer on a transcriptRevealKey switch and must tear the armed
    // correction down with it — a wobble armed on transcript A must not fire
    // against transcript B's freshly-reset scroller 250ms later.
    vi.useFakeTimers()
    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'a' }] } }),
    ]
    let contentHeight = 200
    const stackHeight = 80
    const readSpacerOf = (scroller: HTMLElement) => {
      const sp = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
      return sp ? (Number.parseFloat(sp.style.height) || 0) : 0
    }
    let rawScrollTop = 200 + 80 - 100
    let appWrites = 0
    // The transcript switch REMOUNTS the scroller (the messages div is keyed
    // on the reveal key), so the stub must be reapplied to the new element —
    // a stale fire against an unstubbed element reads clientHeight 0 and is
    // silently stood down, hiding the regression this test locks.
    const stubScroller = (scroller: HTMLElement) => {
      Object.defineProperty(scroller, 'scrollHeight', {
        configurable: true,
        get: () => contentHeight + readSpacerOf(scroller),
      })
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 100 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => {
          const max = Math.max(0, contentHeight + readSpacerOf(scroller) - 100)
          return Math.min(rawScrollTop, max)
        },
        set: (v: number) => {
          appWrites++
          rawScrollTop = Math.min(v, Math.max(0, contentHeight + readSpacerOf(scroller) - 100))
        },
      })
    }

    const { container, rerender } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        transcriptRevealKey="A"
      />,
    )
    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    stubScroller(scroller)
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })
    const itemList = scroller.querySelector('[data-testid="virtuoso-item-list"]') as HTMLElement

    act(() => { fireResize(stack) })
    act(() => { fireResize(itemList) })
    act(() => { vi.advanceTimersByTime(2500) })
    const writesAtBaseline = appWrites

    // Arm the trailing correction on transcript A… (two sub-band growths —
    // the residue must clear BOTTOM_EPSILON_PX (2px) for the stale fire to
    // be observable at all; a 2px residue reads as "at bottom" to the guard.)
    contentHeight = 203
    act(() => { fireResize(itemList) })
    contentHeight = 206
    act(() => { fireResize(itemList) })
    expect(appWrites).toBe(writesAtBaseline)

    // …then switch transcripts inside the window. The RO effect re-runs and
    // must disarm the correction along with the observer. The remounted
    // scroller gets the same stub so a stale fire is observable as a write.
    rerender(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        transcriptRevealKey="B"
      />,
    )
    const newScroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    if (newScroller !== scroller) stubScroller(newScroller)
    act(() => { vi.advanceTimersByTime(TRAILING_MICRO_PIN_MS + 100) })
    expect(appWrites).toBe(writesAtBaseline)
    vi.useRealTimers()
  })

  it('stays following when the scroller cannot scroll down', async () => {
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 100
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 0

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Short message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })
  })

  it('ignores an initial not-at-bottom report when DOM geometry is already at bottom', async () => {
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = false
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Bottom-aligned subagent detail' }] },
        parent_tool_use_id: 'agent-1',
      }),
    ]

    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        parentToolUseIdFilter="agent-1"
        transcriptRevealKey="subagent:agent-1"
 />,
    )

    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })
  })

  it('ignores the transparent streaming spacer when deciding whether the viewport is at bottom', async () => {
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 180
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 0
    virtuosoMockState.streamingSpacerHeight = 80

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Short settled message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })
  })

  it('drops follow after the user scrolls up from the bottom when there is content below', async () => {
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // start at the bottom (following)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Scrollable message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    // At the bottom → following.
    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })

    // Genuine user scroll-up → disable-now → follow drops.
    scrollUpFromBottom(container)
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })
  })

  it('treats an up-scroll inside the task-list dead zone as a leave (follow drops, no re-pin yank)', async () => {
    // Regression guard for the "TASKLIST present → wheel-up snaps back to the
    // bottom" bug. `getDistanceFromBottom` subtracts the bottom spacer (the
    // task list + live bubble reserve) and clamps to 0, so an up-scroll that
    // stays inside the spacer reads as "at bottom" and the follow gate never
    // turns off — and the re-pin backstops (append pin, content-growth
    // ResizeObserver) keep snapping the viewport back down mid-scroll. The fix
    // measures the user leave against the TRUE bottom (scrollHeight, ignoring
    // the spacer) so the first up-scroll disables follow.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.streamingSpacerHeight = 254 // tall task list reserves 254px

    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'a' }] } }),
    ]

    // 200px of settled content + 254px footer spacer. True bottom (max
    // scrollTop) = 454 - 100 = 354. Model real Virtuoso: scrollHeight includes
    // the committed Footer spacer.
    const contentHeight = 200
    virtuosoMockState.scrollHeight = contentHeight + virtuosoMockState.streamingSpacerHeight // 454
    virtuosoMockState.scrollTop = contentHeight + virtuosoMockState.streamingSpacerHeight - virtuosoMockState.clientHeight // 354

    const { container, rerender } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement

    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => {
        const sp = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
        return contentHeight + (sp ? (Number.parseFloat(sp.style.height) || 0) : 0)
      },
    })

    // Start at the true bottom, following.
    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })

    // User wheels up 50px — still inside the 254px dead zone the task list
    // reserves. With the bug this reads as "at bottom" (follow stays on) and
    // the re-pins keep yanking; with the fix the leave is detected immediately.
    virtuosoMockState.scrollTop = contentHeight + virtuosoMockState.streamingSpacerHeight - virtuosoMockState.clientHeight - 50 // 304
    act(() => { userWheel(scroller); fireEvent.scroll(scroller) })
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })

    // A new message appends → the append re-pin fires. With the bug follow is
    // still on, so pinToBottom yanks scrollTop back to the very bottom; with
    // the fix follow is off and the pin is a no-op, so the viewport stays 50px
    // up.
    rerender(
      <MessageList
        items={toItems([...msgs, makeMsg('assistant', { message: { content: [{ type: 'text', text: 'new reply' }] } })] as SdkMessage[])}
 />,
    )
    expect(scroller.scrollTop).toBe(contentHeight + virtuosoMockState.streamingSpacerHeight - virtuosoMockState.clientHeight - 50)
  })

  it('does not re-latch follow when the bottom spacer collapses under an away user', async () => {
    // Regression guard for the flip side of the dead-zone fix: while the user
    // is AWAY (follow off), the task list completing/collapsing shrinks the
    // bottom spacer, scrollHeight shrinks and the browser clamps scrollTop down
    // to the new max. That scroll event reads `isScrollingUp=true` but
    // `distTrue≈0`, and must NOT re-arm follow — the content moved, not the
    // user. Re-latching there would resurrect the re-pin yank on the next
    // appended message.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.streamingSpacerHeight = 254

    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'a' }] } }),
    ]

    const contentHeight = 200
    virtuosoMockState.scrollHeight = contentHeight + virtuosoMockState.streamingSpacerHeight
    virtuosoMockState.scrollTop = contentHeight + virtuosoMockState.streamingSpacerHeight - virtuosoMockState.clientHeight

    const { container, rerender } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => {
        const sp = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
        return contentHeight + (sp ? (Number.parseFloat(sp.style.height) || 0) : 0)
      },
    })

    // Start at the true bottom, following.
    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })

    // User wheels up 50px into the dead zone → leave (follow off).
    virtuosoMockState.scrollTop = contentHeight + virtuosoMockState.streamingSpacerHeight - virtuosoMockState.clientHeight - 50
    act(() => { userWheel(scroller); fireEvent.scroll(scroller) })
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })

    // The task list collapses: spacer 254 → 0, re-render drops the spacer, and
    // the browser clamps scrollTop from 304 down to the new max (200 - 100 =
    // 100), firing a scroll event with isScrollingUp=true + distTrue≈0.
    virtuosoMockState.streamingSpacerHeight = 0
    rerender(<MessageList items={toItems(msgs as SdkMessage[])} />)
    virtuosoMockState.scrollTop = contentHeight - virtuosoMockState.clientHeight // 100 = new true max
    act(() => { fireEvent.scroll(scroller) })

    // Still away — follow stays off, so an appended message must NOT yank the
    // viewport back to the bottom.
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })
    rerender(
      <MessageList
        items={toItems([...msgs, makeMsg('assistant', { message: { content: [{ type: 'text', text: 'after collapse' }] } })] as SdkMessage[])}
 />,
    )
    expect(scroller.scrollTop).toBe(contentHeight - virtuosoMockState.clientHeight)
  })

  it('stays following across the follow-disable window (session-switch flicker guard)', async () => {
    // Regression guard for the switch flicker. During a session's bulk replay
    // the scroller is still following (`shouldFollowRef` true) but content
    // growth makes geometry transiently read "not at bottom" (scrollTop lags
    // the grown scrollHeight until the pin catches up). The 150ms follow-disable
    // debounce must NOT treat that as a user scroll-away and drop follow —
    // only `disable-now` (a genuine upward scroll) does. Geometry here reports
    // not-at-bottom for longer than FOLLOW_DEBOUNCE_MS; before the fix the
    // debounce fired and flipped shouldFollowRef false mid-replay.
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 400
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 200 // lagging the grown bottom, so not at bottom while following

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Bulk-loaded message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    // Wait well past FOLLOW_DEBOUNCE_MS (a real bulk load would fire it several
    // times). The gate must stay ON the whole window.
    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })
  })

  it('honors a user leave during the transcript reveal (replay) window', async () => {
    // The follow gate has no special-casing for the reveal window (the old
    // jump-button suppression keyed on `isTranscriptRevealPending` is gone
    // with the button): a genuine user scroll-up during replay drops follow,
    // and the gate must be live again once the reveal completes.
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // start at the bottom (following)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Scrollable message' }] },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} transcriptRevealKey="session-a" />,
    )

    // Synchronously (before the reveal rAFs complete) the transcript is in the
    // reveal-pending window.
    expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(true)

    // A genuine user scroll-up during the window drops follow — the gate
    // itself is not suppressed while the reveal is pending.
    scrollUpFromBottom(container)
    expect(followingOf(container)).toBe('false')

    // Reveal completes; pending clears.
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(false)
    })

    // The leave survives the reveal's geometry churn (no re-latch from the
    // replay batches): follow stays off.
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })
  })

  it('resets follow state on a session switch (no stale gate)', async () => {
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // start at the bottom (following)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Scrollable message' }] },
      }),
    ]
    const items = toItems(msgs as SdkMessage[])

    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    // Wait for the transcript reveal to finish.
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(false)
    })
    // User scrolls up → follow drops.
    scrollUpFromBottom(container)
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })

    // Switch to a new session (new key). The component instance persists, and
    // the inner scroller REMOUNTS — so without the reset effect the new
    // session would inherit following=false and never pin to its bottom. The
    // reset must re-arm follow (the wrap's data-following follows the state).
    rerender(<MessageList items={items} transcriptRevealKey="session-b" />)

    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })
  })

  it('keeps the away gate across a same-key effect re-fire (group-switch keep-alive)', async () => {
    // Regression guard for the group-switch scroll-loss bug: the follow-gate
    // reset effect (deps [transcriptRevealKey]) was observed to re-fire for a
    // panel whose transcript did NOT change (dev StrictMode/HMR re-fire, same
    // key value, same instance) — the unconditional setFollowing(true) wiped
    // the user's away state, and the follow-invariant snapped the viewport
    // back to the bottom when the panel was re-shown. The last-reset-key guard
    // must suppress the reset when the key did not actually change.
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // start at the bottom (following)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Scrollable message' }] },
      }),
    ]
    const items = toItems(msgs as SdkMessage[])

    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    await waitFor(() => {
      expect(container.querySelector('.chat-messages')?.classList.contains('chat-messages-reveal-pending')).toBe(false)
    })
    // User scrolls up → follow drops.
    scrollUpFromBottom(container)
    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })

    // Simulate the observed re-fire: re-renders + effect re-runs with the
    // SAME key (what a group switch does to a hidden cached panel). The away
    // gate must survive — the reset runs only when the key truly changes.
    rerender(<MessageList items={items} transcriptRevealKey="session-a" />)
    rerender(<MessageList items={items} transcriptRevealKey="session-a" />)

    await waitFor(() => {
      expect(followingOf(container)).toBe('false')
    })

    // And the reset still works when the key genuinely changes afterwards.
    rerender(<MessageList items={items} transcriptRevealKey="session-b" />)
    await waitFor(() => {
      expect(followingOf(container)).toBe('true')
    })
  })

  it('reattaches the show-to-bottom listener when the scroller element is replaced under the same transcript key', async () => {
    const items = toItems([makeMsg('user', { message: { content: [{ type: 'text', text: 'q' }] } })])
    const { container, rerender } = render(<MessageList items={items} transcriptRevealKey="same" working />)
    const first = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const firstRemove = vi.fn()
    first.removeEventListener = firstRemove
    try {
      const secondAdd = vi.fn()
      virtuosoMockState.listenerAddSpy = secondAdd
      virtuosoMockState.scrollerEpoch += 1
      rerender(<MessageList items={items} transcriptRevealKey="same" working={false} />)
      const second = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
      expect(second).not.toBe(first)
      await waitFor(() => {
        expect(secondAdd).toHaveBeenCalledWith(TRANSCRIPT_SNAP_BOTTOM_EVENT, expect.any(Function))
        expect(firstRemove).toHaveBeenCalledWith(TRANSCRIPT_SNAP_BOTTOM_EVENT, expect.any(Function))
      })
    } finally {
      virtuosoMockState.listenerAddSpy = null
      firstRemove.mockRestore()
    }
  })


  it('attributes an off-center thumb drag by actual scroll direction', async () => {
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100
    const items = toItems([
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Scrollable message' }] } }),
    ] as SdkMessage[])
    const { container } = render(<MessageList items={items} />)
    await waitFor(() => expect(followingOf(container)).toBe('true'))
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    const track = document.createElement('div')
    track.className = 'os-track'
    scroller.parentElement?.appendChild(track)
    act(() => {
      fireEvent.pointerDown(track, { buttons: 1, clientY: 100 })
      fireEvent.pointerMove(track, { buttons: 1, clientY: 200 })
      // Recentering an off-center grab can move scrollTop UP despite the
      // pointer moving down. The real geometry, not clientY, owns attribution.
      virtuosoMockState.scrollTop = 50
      fireEvent.scroll(scroller)
    })
    expect(followingOf(container)).toBe('false')
  })

  it('prev-nav from a parked-at-bottom viewport finds a target and eases to it', () => {
    // Regression guard for the right-click menu's "Scroll to previous user
    // message" appearing to do nothing when the transcript was parked at the
    // bottom. The seek must (a) resolve the last user message strictly above
    // the viewport top, (b) drop follow, and (c) actually move the viewport to
    // that row — here the rAF ease lands on the target row's content offset
    // (800px) instead of bouncing off the native smooth scroll.
    vi.useFakeTimers()
    const msgs = [
      makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'q0' }] } }),
      makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'a0' }] } }),
      makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'q1' }] } }),
      makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'a1' }] } }),
      makeMsg('user', { uuid: 'q-2', message: { content: [{ type: 'text', text: 'q2' }] } }),
      makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'a2' }] } }),
    ]
    const nav: { current: ScrollNavigator | null } = { current: null }
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        onRegisterNavigate={(n) => { nav.current = n }}
      />,
    )
    if (!nav.current) throw new Error('navigator not registered')
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    // Rows 200px tall: q-2 (row 4) spans y 800..1000 — just above the fold of
    // a viewport at [1000, 1600]. Parked at the bottom (scrollTop = max 1000).
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
    })
    // Rows scroll WITH the viewport (a static rect would let the seek's hold
    // loop chase a phantom offset forever, since `scrollTo` writes scrollTop).
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]'))
    rows.forEach((row, i) => {
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => {
          const top = i * 200 - scroller.scrollTop + 1000
          return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
        },
      })
    })
    virtuosoMockState.scrollHeight = 1600
    virtuosoMockState.clientHeight = 600
    virtuosoMockState.scrollTop = 1000
    act(() => { fireEvent.scroll(scroller) })
    expect(followingOf(container)).toBe('true')

    vi.mocked(Element.prototype.scrollTo).mockClear()
    act(() => { nav.current!.prev() })
    // Follow dropped immediately (seekToIndex's first act).
    expect(followingOf(container)).toBe('false')

    // Run the rAF ease to completion: it must LAND on row 4's content offset.
    act(() => { vi.runAllTimers() })
    expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ top: 800, behavior: 'auto' }),
    )
  })

  it('lets a downward wheel cancel an in-flight seek', () => {
    vi.useFakeTimers()
    try {
      const msgs = [
        makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'q0' }] } }),
        makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'a0' }] } }),
        makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'q1' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'a1' }] } }),
        makeMsg('user', { uuid: 'q-2', message: { content: [{ type: 'text', text: 'q2' }] } }),
        makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'a2' }] } }),
      ]
      const nav: { current: ScrollNavigator | null } = { current: null }
      const { container } = render(
        <MessageList
          items={toItems(msgs as SdkMessage[])}
          onRegisterNavigate={(n) => { nav.current = n }}
        />,
      )
      if (!nav.current) throw new Error('navigator not registered')
      const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
      Object.defineProperty(scroller, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
      })
      const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]'))
      rows.forEach((row, i) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const top = i * 200 - scroller.scrollTop + 1000
            return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
          },
        })
      })
      virtuosoMockState.scrollHeight = 1600
      virtuosoMockState.clientHeight = 600
      virtuosoMockState.scrollTop = 1000
      act(() => { fireEvent.scroll(scroller) })
      act(() => { nav.current!.prev() })
      vi.mocked(Element.prototype.scrollTo).mockClear()

      act(() => {
        userWheelDown(scroller)
        vi.runAllTimers()
      })

      expect(Element.prototype.scrollTo).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the navigation cursor on a downward overlay-thumb drag', () => {
    vi.useFakeTimers()
    try {
      const msgs = [
        makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'q0' }] } }),
        makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'a0' }] } }),
        makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'q1' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'a1' }] } }),
        makeMsg('user', { uuid: 'q-2', message: { content: [{ type: 'text', text: 'q2' }] } }),
        makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'a2' }] } }),
      ]
      const nav: { current: ScrollNavigator | null } = { current: null }
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} onRegisterNavigate={(n) => { nav.current = n }} />,
      )
      if (!nav.current) throw new Error('navigator not registered')
      const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
      Object.defineProperty(scroller, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
      })
      const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]'))
      rows.forEach((row, i) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const top = i * 200 - scroller.scrollTop + 1000
            return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
          },
        })
      })
      virtuosoMockState.scrollHeight = 1600
      virtuosoMockState.clientHeight = 600
      virtuosoMockState.scrollTop = 1000
      act(() => { nav.current!.to(0) })
      // The user takes over and drags down to row 4. The next PREV navigation
      // must re-anchor on that viewport (target q1/row 2), not the stale q0 cursor.
      virtuosoMockState.scrollTop = 800
      const track = document.createElement('div')
      track.className = 'os-track'
      scroller.parentElement?.appendChild(track)
      act(() => {
        fireEvent.pointerDown(track, { buttons: 1, clientY: 100 })
        fireEvent.pointerMove(track, { buttons: 1, clientY: 200 })
        fireEvent.scroll(scroller)
        virtuosoMockState.rangeChanged?.({ startIndex: 4, endIndex: 5 })
      })
      vi.mocked(Element.prototype.scrollTo).mockClear()
      act(() => {
        nav.current!.prev()
        vi.runAllTimers()
      })
      expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 400, behavior: 'auto' }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets a genuine gesture in the show millisecond end suppression', () => {
    vi.useFakeTimers()
    try {
      virtuosoMockState.scrollHeight = 3000
      virtuosoMockState.clientHeight = 600
      virtuosoMockState.scrollTop = 2400
      const testItems = toItems([
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'answer' }] } }),
      ])
      const { container, rerender } = render(<MessageList items={testItems} panelVisible />)
      scrollUpFromBottom(container)
      expect(followingOf(container)).toBe('false')
      rerender(<MessageList items={testItems} panelVisible={false} />)
      rerender(<MessageList items={testItems} panelVisible />)
      const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement

      act(() => {
        userWheelDown(scroller)
        virtuosoMockState.scrollTop = 2400
        fireEvent.scroll(scroller)
      })

      expect(followingOf(container)).toBe('true')
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels an in-flight seek when the panel hides', () => {
    vi.useFakeTimers()
    try {
      const msgs = [
        makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'q0' }] } }),
        makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'a0' }] } }),
        makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'q1' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'a1' }] } }),
        makeMsg('user', { uuid: 'q-2', message: { content: [{ type: 'text', text: 'q2' }] } }),
        makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'a2' }] } }),
      ]
      const items = toItems(msgs as SdkMessage[])
      const nav: { current: ScrollNavigator | null } = { current: null }
      const { container, rerender } = render(
        <MessageList
          items={items}
          onRegisterNavigate={(n) => { nav.current = n }}
          panelVisible
        />,
      )
      if (!nav.current) throw new Error('navigator not registered')
      const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
      Object.defineProperty(scroller, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
      })
      const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]'))
      rows.forEach((row, i) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const top = i * 200 - scroller.scrollTop + 1000
            return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
          },
        })
      })
      virtuosoMockState.scrollHeight = 1600
      virtuosoMockState.clientHeight = 600
      virtuosoMockState.scrollTop = 1000
      act(() => { fireEvent.scroll(scroller) })
      act(() => { nav.current!.to(0) })
      expect(scroller.dataset.crwSeekActive).toBe('true')
      vi.mocked(Element.prototype.scrollTo).mockClear()

      rerender(
        <MessageList
          items={items}
          onRegisterNavigate={(n) => { nav.current = n }}
          panelVisible={false}
        />,
      )
      act(() => { vi.runAllTimers() })

      expect(Element.prototype.scrollTo).not.toHaveBeenCalled()
      expect(scroller.dataset.crwSeekActive).toBeUndefined()

      // The aborted target must not survive as the navigation cursor. After
      // re-show at row 4, PREV targets q1/row 2 rather than anchoring on q0.
      rerender(
        <MessageList
          items={items}
          onRegisterNavigate={(n) => { nav.current = n }}
          panelVisible
        />,
      )
      virtuosoMockState.scrollTop = 800
      act(() => { virtuosoMockState.rangeChanged?.({ startIndex: 4, endIndex: 5 }) })
      vi.mocked(Element.prototype.scrollTo).mockClear()
      act(() => {
        nav.current!.prev()
        vi.runAllTimers()
      })
      expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 400, behavior: 'auto' }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-anchors user-message navigation after jump-to-bottom', () => {
    vi.useFakeTimers()
    try {
      const msgs = [
        makeMsg('user', { uuid: 'q-0', message: { content: [{ type: 'text', text: 'q0' }] } }),
        makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'a0' }] } }),
        makeMsg('user', { uuid: 'q-1', message: { content: [{ type: 'text', text: 'q1' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'a1' }] } }),
        makeMsg('user', { uuid: 'q-2', message: { content: [{ type: 'text', text: 'q2' }] } }),
        makeMsg('assistant', { uuid: 'a-2', message: { content: [{ type: 'text', text: 'a2' }] } }),
      ]
      const items = toItems(msgs as SdkMessage[])
      const nav: { current: ScrollNavigator | null } = { current: null }
      const { container } = render(<MessageList items={items} onRegisterNavigate={(n) => { nav.current = n }} />)
      if (!nav.current) throw new Error('navigator not registered')
      const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
      Object.defineProperty(scroller, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: 1000, bottom: 1600, left: 0, right: 800, height: 600, width: 800 }),
      })
      Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]')).forEach((row, i) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const top = i * 200 - scroller.scrollTop + 1000
            return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
          },
        })
      })
      virtuosoMockState.scrollHeight = 1600
      virtuosoMockState.clientHeight = 600
      virtuosoMockState.scrollTop = 800
      act(() => {
        fireEvent.scroll(scroller)
        virtuosoMockState.rangeChanged?.({ startIndex: 4, endIndex: 5 })
      })
      act(() => { nav.current!.to(0) })
      act(() => { nav.current!.toBottom() })
      vi.mocked(Element.prototype.scrollTo).mockClear()
      act(() => {
        nav.current!.prev()
        vi.runAllTimers()
      })
      expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ top: 400, behavior: 'auto' }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('advances one user message per press when same-direction presses overlap an in-flight seek', () => {
    // Regression guard: prev/next used to recompute the target from the LIVE
    // visible top. The seek is animated, so a second same-direction press while
    // the first was still in flight read a lagging top, re-selected the SAME
    // message and was swallowed (measured: nine rapid "next" presses all
    // targeted one message and the viewport barely moved). Navigation now
    // advances from the last target instead.
    vi.useFakeTimers()
    const msgs: SdkMessage[] = []
    for (let i = 0; i < 6; i++) {
      msgs.push(makeMsg('user', { uuid: `q-${i}`, message: { content: [{ type: 'text', text: `q${i}` }] } }))
      msgs.push(makeMsg('assistant', { uuid: `a-${i}`, message: { content: [{ type: 'text', text: `a${i}` }] } }))
    }
    const nav: { current: ScrollNavigator | null } = { current: null }
    const { container } = render(
      <MessageList items={toItems(msgs)} onRegisterNavigate={(n) => { nav.current = n }} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: 600, left: 0, right: 800, height: 600, width: 800 }),
    })
    // Rows measure from the live scroll position (so the seek's own scrollTo
    // moves them, like a real DOM), and scrollTo clamps + fires the scroll
    // event the way the browser does.
    const stubRows = () => {
      Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]')).forEach((row, i) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const top = i * 200 - virtuosoMockState.scrollTop
            return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
          },
        })
      })
    }
    ;(scroller as unknown as { scrollTo: (o: { top: number }) => void }).scrollTo = (o) => {
      const max = virtuosoMockState.scrollHeight - virtuosoMockState.clientHeight
      virtuosoMockState.scrollTop = Math.max(0, Math.min(o.top, max))
      fireEvent.scroll(scroller)
    }
    virtuosoMockState.scrollHeight = 12 * 200
    virtuosoMockState.clientHeight = 600
    // Mount pins to the bottom (following); drop follow and park at the top.
    act(() => { stubRows(); fireEvent.scroll(scroller) })
    act(() => {
      userWheel(scroller)
      virtuosoMockState.scrollTop = 0
      fireEvent.scroll(scroller)
    })
    act(() => { vi.advanceTimersByTime(32) })
    expect(followingOf(container)).toBe('false')

    // Two presses 2 frames apart — the second lands mid-flight of the first.
    act(() => { nav.current!.next() })
    act(() => { vi.advanceTimersByTime(32) })
    act(() => { nav.current!.next() })
    for (let f = 0; f < 200; f++) act(() => { vi.advanceTimersByTime(16) })

    // Advanced to the SECOND user message (index 4 → 800px). Without the fix
    // the second press re-targeted the first (index 2 → 400px).
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(800)
  })

  // Shared harness for the Alt+↑/↓ shortcut-vs-scroller tests below: 16
  // rows — 6 user/assistant pairs (user rows at even indices 0..10) plus a
  // 4-assistant tail (rows 12..15) so the bottom-parked viewport top sits
  // well below the last user message and prev() makes a LONG seek. A
  // clamping scrollTo wired to the mock's scrollTop, rows that measure from
  // the live scroll position, viewport parked at the bottom (following).
  function renderParkedAtBottom() {
    const msgs: SdkMessage[] = []
    for (let i = 0; i < 6; i++) {
      msgs.push(makeMsg('user', { uuid: `q-${i}`, message: { content: [{ type: 'text', text: `q${i}` }] } }))
      msgs.push(makeMsg('assistant', { uuid: `a-${i}`, message: { content: [{ type: 'text', text: `a${i}` }] } }))
    }
    for (let i = 0; i < 4; i++) {
      msgs.push(makeMsg('assistant', { uuid: `tail-${i}`, message: { content: [{ type: 'text', text: `tail${i}` }] } }))
    }
    return renderTranscriptAtBottom(msgs)
  }

  // Parameterised core of renderParkedAtBottom: mounts `msgs` (200px rows)
  // and parks the viewport at the bottom, following.
  function renderTranscriptAtBottom(msgs: SdkMessage[]) {
    const nav: { current: ScrollNavigator | null } = { current: null }
    const { container } = render(
      <MessageList items={toItems(msgs)} onRegisterNavigate={(n) => { nav.current = n }} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    Object.defineProperty(scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: 600, left: 0, right: 800, height: 600, width: 800 }),
    })
    const stubRows = () => {
      Array.from(container.querySelectorAll<HTMLElement>('[data-item-index]')).forEach((row, i) => {
        Object.defineProperty(row, 'getBoundingClientRect', {
          configurable: true,
          value: () => {
            const top = i * 200 - virtuosoMockState.scrollTop
            return { top, bottom: top + 200, left: 0, right: 800, height: 200, width: 800 }
          },
        })
      })
    }
    ;(scroller as unknown as { scrollTo: (o: { top: number }) => void }).scrollTo = (o) => {
      const max = virtuosoMockState.scrollHeight - virtuosoMockState.clientHeight
      virtuosoMockState.scrollTop = Math.max(0, Math.min(o.top, max))
      fireEvent.scroll(scroller)
    }
    // Derive the geometry from the ROWS the mock actually rendered, not from
    // msgs.length: buildTranscriptRows drops frames MessageView would render
    // as null (tool_results merged into their owning tool card), so e.g. a
    // 13-message fixture with two tool hops renders 11 rows.
    const rowCount = container.querySelectorAll('[data-item-index]').length
    virtuosoMockState.scrollHeight = rowCount * 200
    virtuosoMockState.clientHeight = 600
    act(() => { stubRows(); virtuosoMockState.scrollTop = rowCount * 200 - 600; fireEvent.scroll(scroller) })
    return { container, scroller, nav }
  }

  // Fixture builders for the turn-final navigation tests: a human user
  // message, a top-level assistant message, a tool_result user frame
  // (parent_tool_use_id set — NOT a human turn boundary), and an SDK
  // auto-continuation user frame (origin.kind ≠ 'human' — not a boundary
  // either, so an auto-continued chain counts as one round).
  const turnMsg = {
    user: (uuid: string) => makeMsg('user', { uuid, message: { content: [{ type: 'text', text: uuid }] } }),
    assistant: (uuid: string) => makeMsg('assistant', { uuid, message: { content: [{ type: 'text', text: uuid }] } }),
    toolUse: (uuid: string, toolUseId: string) => makeMsg('assistant', {
      uuid,
      message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'ls' } }] },
    }),
    toolResult: (uuid: string, toolUseId: string) => makeMsg('user', {
      uuid,
      parent_tool_use_id: toolUseId,
      message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
    }),
    autoContinuation: (uuid: string) => makeMsg('user', {
      uuid,
      origin: { kind: 'auto-continuation' },
      message: { content: [{ type: 'text', text: uuid }] },
    }),
  }

  it('modifier-held ArrowUp on the focused scroller is not a user scroll-away (Alt+↑ / Ctrl+↑ are app-level shortcuts)', () => {
    // The Virtuoso scroller is tabIndex 0, so clicking a message focuses it —
    // and a keydown bubbles element-first: the scroller's own scroll-key
    // handler runs BEFORE the window-level shortcut dispatcher. Alt+↑
    // (prev user message) and Ctrl/⌘+↑ (prev turn reply) must therefore not
    // be classified as plain scroll keys there, or each shortcut's seek is
    // preceded by a follow-drop and a navigation-cursor reset.
    vi.useFakeTimers()
    const { container, scroller } = renderParkedAtBottom()
    expect(followingOf(container)).toBe('true')

    for (const mods of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      act(() => { fireEvent.keyDown(scroller, { key: 'ArrowUp', ...mods }) })
      expect(followingOf(container), JSON.stringify(mods)).toBe('true')
    }
  })

  it('Alt+↑ presses with the focused scroller advance one user message per press', () => {
    // Same root cause, cursor symptom: without the modifier guard the
    // scroller's key handler resets the navigation cursor (user-scroll
    // intent) before each dispatcher-driven jump, so a second press
    // mid-seek re-anchors on the lagging live top and re-targets the SAME
    // message the first press already aimed at.
    vi.useFakeTimers()
    const { scroller, nav } = renderParkedAtBottom()
    if (!nav.current) throw new Error('navigator not registered')

    act(() => { fireEvent.keyDown(scroller, { key: 'ArrowUp', altKey: true }) })
    act(() => { nav.current!.prev() })
    act(() => { vi.advanceTimersByTime(32) })
    act(() => { fireEvent.keyDown(scroller, { key: 'ArrowUp', altKey: true }) })
    act(() => { nav.current!.prev() })
    for (let f = 0; f < 200; f++) act(() => { vi.advanceTimersByTime(16) })

    // Parked at the bottom (top visible = row 13): press 1 makes the LONG
    // seek to the last user message (row 10 → 2000px). Press 2, issued
    // mid-seek with the cursor held, must advance to the second-to-last
    // user message (row 8 → 1600px). With the cursor reset by the keydown
    // it re-anchors on the lagging live top (still ~row 11) and re-targets
    // row 10 — the walk stalls at 2000px.
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(1600)
  })

  it('prevTurn/nextTurn target each turn’s LAST assistant message; tool hops don’t split turns', () => {
    vi.useFakeTimers()
    // 13 messages / 11 rendered rows (each tool_result merges into its
    // owning tool card) / 4 turns. Turn finals — the LAST assistant before
    // the next human message: a0b (row 2), a1b (row 5, after a
    // tool_use→tool_result hop), a2b (row 8, same), a3 (row 10). The
    // non-final assistant frames (a0a and the tool cards) must never be
    // targets.
    const msgs = [
      turnMsg.user('q0'), turnMsg.assistant('a0a'), turnMsg.assistant('a0b'),
      turnMsg.user('q1'), turnMsg.toolUse('a1a', 't1'), turnMsg.toolResult('tr1', 't1'), turnMsg.assistant('a1b'),
      turnMsg.user('q2'), turnMsg.toolUse('a2a', 't2'), turnMsg.toolResult('tr2', 't2'), turnMsg.assistant('a2b'),
      turnMsg.user('q3'), turnMsg.assistant('a3'),
    ]
    const { nav } = renderTranscriptAtBottom(msgs)
    if (!nav.current) throw new Error('navigator not registered')
    const runSeek = () => { for (let f = 0; f < 200; f++) act(() => { vi.advanceTimersByTime(16) }) }

    // Parked at the bottom (top visible = row 8): prevTurn seeks the last
    // final above it — turn 1's a1b (row 5 → 1000px).
    act(() => { nav.current!.prevTurn() })
    runSeek()
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(1000)

    // Second prevTurn advances to turn 0's final a0b (row 2 → 400px) —
    // skipping a0a (row 1), which is not a turn final.
    act(() => { nav.current!.prevTurn() })
    runSeek()
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(400)

    // nextTurn walks back down to turn 1's final.
    act(() => { nav.current!.nextTurn() })
    runSeek()
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(1000)
  })

  it('auto-continuation frames don’t split a turn — the chain’s true last assistant is the target', () => {
    vi.useFakeTimers()
    // 8 rows: turn 0 runs q0 → a0a → (auto-continuation) → a0b, so its
    // final is a0b (row 3 → 600px), NOT a0a (row 1). Turn 1 final a1
    // (row 5), turn 2 final a2 (row 7).
    const msgs = [
      turnMsg.user('q0'), turnMsg.assistant('a0a'), turnMsg.autoContinuation('ac0'), turnMsg.assistant('a0b'),
      turnMsg.user('q1'), turnMsg.assistant('a1'),
      turnMsg.user('q2'), turnMsg.assistant('a2'),
    ]
    const { nav } = renderTranscriptAtBottom(msgs)
    if (!nav.current) throw new Error('navigator not registered')

    // Parked at the bottom (top visible = row 5): prevTurn → a0b (600px).
    act(() => { nav.current!.prevTurn() })
    for (let f = 0; f < 200; f++) act(() => { vi.advanceTimersByTime(16) })
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(600)

    // No turn final exists above a0b (a0a is not one) → second prevTurn is a
    // no-op and the viewport stays put.
    act(() => { nav.current!.prevTurn() })
    for (let f = 0; f < 200; f++) act(() => { vi.advanceTimersByTime(16) })
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(600)
  })

  it('a turn with no assistant reply yields no navigation target', () => {
    vi.useFakeTimers()
    // 5 rows: q0→a0 (final row 1), then q1 gets no reply before q2 arrives
    // (queued send), q2→a2 (final row 4). The q1 segment must not produce a
    // phantom target.
    const msgs = [
      turnMsg.user('q0'), turnMsg.assistant('a0'),
      turnMsg.user('q1'),
      turnMsg.user('q2'), turnMsg.assistant('a2'),
    ]
    const { nav } = renderTranscriptAtBottom(msgs)
    if (!nav.current) throw new Error('navigator not registered')

    // Parked at the bottom (top visible = row 2): prevTurn → a0 (200px).
    act(() => { nav.current!.prevTurn() })
    for (let f = 0; f < 200; f++) act(() => { vi.advanceTimersByTime(16) })
    expect(Math.round(virtuosoMockState.scrollTop)).toBe(200)
  })

  it('pins to the live bottom on the show event and re-arms follow', () => {
    vi.useFakeTimers()
    try {
      virtuosoMockState.atBottomReport = true
      virtuosoMockState.reportBeforeRef = true
      virtuosoMockState.scrollHeight = 1200
      virtuosoMockState.clientHeight = 200
      virtuosoMockState.scrollTop = 1000
      const items = toItems([
        makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'answer' }] } }),
      ])
      const { container } = render(<MessageList items={items} />)
      const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
      scrollUpFromBottom(container)
      expect(followingOf(container)).toBe('false')

      act(() => {
        scroller.dispatchEvent(new CustomEvent('crw:transcript-snap-bottom'))
        vi.advanceTimersByTime(16)
      })

      expect(scroller.scrollTop).toBe(1200)
      expect(followingOf(container)).toBe('true')
    } finally {
      vi.useRealTimers()
    }
  })

  it('emits the programmatic seek event for jump-to-bottom', () => {
    const nav: { current: ScrollNavigator | null } = { current: null }
    const items = toItems([
      makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'answer' }] } }),
    ])
    const { container } = render(<MessageList items={items} onRegisterNavigate={(n) => { nav.current = n }} />)
    if (!nav.current) throw new Error('navigator not registered')
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    const listener = vi.fn()
    scroller.addEventListener('crw:transcript-seek', listener)
    act(() => { nav.current!.toBottom() })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('animates jump-to-bottom and lands at the real bottom when content grows mid-flight', () => {
    // Regression guard for the "click scroll-to-bottom sometimes lands short"
    // bug. Native `behavior: 'smooth'` captured scrollHeight once at click
    // time and animated toward that stale pixel; content growth during the
    // ~300ms window moved the real bottom past it, so the viewport landed
    // short. The fix is a rAF easing loop that re-reads scrollHeight EVERY
    // frame, so the target can never go stale. This test grows scrollHeight
    // after the click and asserts the animation follows the growth to the
    // real bottom instead of locking to the click-time target.
    vi.useFakeTimers()
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // start at the bottom (following)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Scrollable message' }] },
      }),
    ]

    const nav: { current: ScrollNavigator | null } = { current: null }
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        onRegisterNavigate={(n) => { nav.current = n }}
      />,
    )
    if (!nav.current) throw new Error('navigator not registered')
    const navApi = nav.current

    // Isolate scrollTo calls issued by the animation itself.
    vi.mocked(Element.prototype.scrollTo).mockClear()

    // The right-click menu's "Scroll to bottom" (nav.toBottom → jumpToBottom)
    // starts the rAF animation. At call time scrollHeight is 200 (a
    // stale-target scroll would lock onto bottom=100). The first rAF frame is
    // queued, not yet run.
    act(() => { navApi.toBottom() })

    // Content grows mid-flight: real bottom moves from 100 to 300.
    virtuosoMockState.scrollHeight = 400

    // Run the animation to completion. Each frame re-reads scrollHeight,
    // so the loop eases toward 300 (not the stale 100) and lands there.
    act(() => { vi.runAllTimers() })

    // The animation's final scrollTo snaps to the FRESH real bottom (300),
    // not the call-time target (100) — proving the target can't go stale.
    expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ top: 300, behavior: 'auto' }),
    )
    // Follow is armed again on landing (the optimistic re-arm holds).
    expect(followingOf(container)).toBe('true')
  })

  it('stays following while the animated scroll is in flight', () => {
    // Regression guard for the follow-disable race that the original
    // instant-scroll fix addressed. During the ~300ms rAF animation the
    // viewport is intentionally not yet at the bottom; without the
    // `scrollAnimatingRef` duration guard, scroll events / geometry syncs
    // fired mid-animation would see dist>0, arm the 150ms follow-disable
    // debounce, and drop follow — disarming the re-pin path the animation
    // depends on. The guard short-circuits syncBottomGeometry and the scroll
    // handler for the whole animation, so follow stays armed until the loop
    // lands.
    vi.useFakeTimers()
    virtuosoMockState.atBottomReport = false
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // start at the bottom (following)

    const msgs = [
      makeMsg('assistant', {
        message: { content: [{ type: 'text', text: 'Scrollable message' }] },
      }),
    ]

    const nav: { current: ScrollNavigator | null } = { current: null }
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        onRegisterNavigate={(n) => { nav.current = n }}
      />,
    )
    if (!nav.current) throw new Error('navigator not registered')
    const navApi = nav.current
    // Leave via a genuine user scroll-up (disable-now), then jump back via the
    // right-click menu's "Scroll to bottom". The rest of this test asserts the
    // `scrollAnimatingRef` guard keeps follow armed while the animation plays.
    act(() => {
      const sc = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
      userWheel(sc)
      virtuosoMockState.scrollTop = 0
      fireEvent.scroll(sc)
    })
    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(followingOf(container)).toBe('false')

    act(() => { navApi.toBottom() })
    // Optimistic re-arm: follow is ON before the animation even lands.
    expect(followingOf(container)).toBe('true')

    // Step one animation frame, then fire a native 'scroll' event mid-flight
    // (mirroring the async scroll events our scrollTo triggers) while content
    // has grown. Without the duration guard the handler's 'preserve' sync
    // would downgrade atBottomRef and drop follow here.
    act(() => { vi.advanceTimersByTime(20) })
    virtuosoMockState.scrollHeight = 400
    fireEvent.scroll(scroller)

    expect(followingOf(container)).toBe('true')

    // Let the animation finish; follow stays armed, lands at real bottom.
    act(() => { vi.runAllTimers() })
    expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ top: 300, behavior: 'auto' }),
    )
    expect(followingOf(container)).toBe('true')
  })

  it('follows a new tail message with an animated scroll that lands at the real bottom', () => {
    // Regression guard for the "new message doesn't scroll to bottom" bug.
    //
    // Root cause (old code): followOutput returned 'smooth', so a new settled
    // message triggered a ~300ms native smooth animation. During that window
    // the viewport was momentarily not at bottom, the scroll handler's
    // confirm-away sync armed the 150ms follow-disable debounce, and it fired
    // mid-follow — flipping shouldFollow=false + atBottomRef=false, so the
    // NEXT append wasn't followed and the streaming re-pin disarmed.
    //
    // Fix: followOutput drives the scroll itself via the same rAF easing loop
    // as the jump (returns false so Virtuoso doesn't double-scroll), and the
    // `scrollAnimatingRef` duration guard keeps the follow-disable machinery
    // from arming mid-animation. This test pins both halves: a tail append
    // while at the bottom (1) triggers our animated scroll and (2) lands at
    // the real bottom even when content keeps growing, with follow still
    // armed (button never re-shows).
    vi.useFakeTimers()
    virtuosoMockState.scrollHeight = 100
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 0

    const first = makeMsg('assistant', {
      message: { content: [{ type: 'text', text: 'first' }] },
    })
    const { container, rerender } = render(
      <MessageList items={toItems([first] as SdkMessage[])} />,
    )

    // Following while parked at the bottom.
    expect(followingOf(container)).toBe('true')

    // Append a new settled message at the tail; the new content grows the
    // real bottom from 0 to 100. followOutput fires and kicks off the rAF
    // animation; it returns false (we drive the scroll, not Virtuoso).
    const second = makeMsg('assistant', {
      message: { content: [{ type: 'text', text: 'second' }] },
    })
    virtuosoMockState.lastFollowOutput = undefined
    virtuosoMockState.scrollHeight = 200
    vi.mocked(Element.prototype.scrollTo).mockClear()
    rerender(
      <MessageList items={toItems([first, second] as SdkMessage[])} />,
    )
    expect(virtuosoMockState.lastFollowOutput).toBe(false)

    // Content keeps growing mid-flight (streaming tail / measurement
    // settling): real bottom moves from 100 to 200.
    virtuosoMockState.scrollHeight = 300

    act(() => { vi.runAllTimers() })

    // The animation landed at the FRESH real bottom (200 = 300-100), not
    // the append-time target (100), so the new message is fully in view.
    expect(Element.prototype.scrollTo).toHaveBeenCalledWith(
      expect.objectContaining({ top: 200, behavior: 'auto' }),
    )
    // Follow stayed armed for the whole animation (no debounce downgrade
    // mid-flight).
    expect(followingOf(container)).toBe('true')
  })

  it('re-pins to the bottom when settled content grows after the follow animation finalized', () => {
    // Regression guard for the "a tall (or rapid-burst) message lands partway
    // down instead of at the bottom" bug.
    //
    // Root cause: when a tail message's real height is much larger than
    // Virtuoso's initial estimate, the useLayoutEffect pin AND the rAF follow
    // animation both read `scrollHeight` while the new row is still counted at
    // its ESTIMATED height. The rAF loop sees `remaining ≈ 0` at that estimated
    // bottom and finalizes (clearing `scrollAnimatingRef`); a frame later
    // Virtuoso measures the real height, `scrollHeight` grows downward, but
    // `scrollTop` stays at the stale estimated bottom — so the viewport sits
    // mid-way through the new content. No `scroll` event fires (scrollTop
    // didn't move), so the scroll handler can't correct it. A burst of
    // messages stacks the same race: each append's animation finalizes at a
    // stale height and the next measurement lands after the loop exits.
    //
    // Fix: a ResizeObserver on Virtuoso's content element re-pins scrollTop to
    // the fresh scrollHeight while still following. This test fires that
    // observer after scrollHeight grows and asserts the viewport was pulled to
    // the real bottom instead of being stranded at the stale estimate.
    vi.useFakeTimers()

    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // pinned at the estimated bottom

    const first = makeMsg('assistant', {
      message: { content: [{ type: 'text', text: 'first' }] },
    })
    const { container } = render(
      <MessageList items={toItems([first] as SdkMessage[])} />,
    )
    // Flush the rAF-retry attach of the content-growth observer (and any
    // post-mount timers).
    act(() => { vi.runAllTimers() })

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(scroller).not.toBeNull()
    // Virtuoso's content viewport is the scroller's first child.
    const content = scroller.firstElementChild as HTMLElement
    expect(content).not.toBeNull()

    // Sanity: following at the bottom.
    expect(followingOf(container)).toBe('true')

    // Virtuoso measures the just-mounted row's REAL height — scrollHeight
    // grows far past the estimate the follow animation locked onto.
    virtuosoMockState.scrollHeight = 1000
    // Pre-fix state: scrollTop is stranded at the stale estimate (100), well
    // above the real bottom (900).
    expect(virtuosoMockState.scrollTop).toBeLessThan(
      virtuosoMockState.scrollHeight - virtuosoMockState.clientHeight,
    )

    // Fire the content-growth observer (real Virtuoso fires it after
    // measuring). Without the fix no observer is registered for `content`, so
    // the stub registry has no entry for it and `fireResize` is a no-op —
    // leaving scrollTop stranded and failing the assertion below.
    fireResize(content)

    // scrollTop was re-pinned to the fresh bottom (>= 900 = 1000-100): the
    // tall message is fully in view instead of stranded halfway.
    expect(virtuosoMockState.scrollTop).toBeGreaterThanOrEqual(
      virtuosoMockState.scrollHeight - virtuosoMockState.clientHeight,
    )
  })

  it('plays the msg-enter entrance animation on a live tail arrival', () => {
    // Reproduction for the "new-message pop-in animation is gone" regression.
    // The gate arms only for a small batch of previously-unseen ids appended
    // at the tail of a non-empty list, each stamped with a recent receivedAt.
    const first = makeMsg('assistant', {
      uuid: 'u-1',
      message: { content: [{ type: 'text', text: 'first' }] },
      receivedAt: Date.now(),
    })
    const items = (msgs: SdkMessage[]): TranscriptItem[] =>
      msgs.map((msg, i) => ({
        id: typeof msg.uuid === 'string' ? msg.uuid : `item-${i}`,
        msg,
        plainText: null,
        isCompactSummary: false,
        hiddenByDefault: false,
        receivedAt: typeof msg.receivedAt === 'number' ? msg.receivedAt : undefined,
      }))

    const { container, rerender } = render(
      <MessageList items={items([first] as SdkMessage[])} />,
    )
    // Sanity: the initial single-message render has no entrance class on the
    // first item (it was armed+consumed on the very first render, then the
    // class stays until animationend; we only care about the tail-append).
    const second = makeMsg('assistant', {
      uuid: 'u-2',
      message: { content: [{ type: 'text', text: 'second' }] },
      receivedAt: Date.now(),
    })
    rerender(
      <MessageList items={items([first, second] as SdkMessage[])} />,
    )

    // The newly-appended tail row must carry the entrance-animation class.
    let wrappers = container.querySelectorAll('.virtuoso-item-wrapper')
    const tail = wrappers[wrappers.length - 1]
    expect(tail?.classList.contains('msg-enter')).toBe(true)

    // Regression guard: a live turn re-renders the row within milliseconds of
    // arrival (streaming state, `working` flip, sibling appends). The entrance
    // class must SURVIVE that re-render so the 240ms CSS animation can play —
    // the previous "delete the armed flag on first render" logic stripped the
    // class on the very next render, cancelling the animation before it was
    // ever visible. Re-render with an unchanged item list (mirroring a
    // streaming-token re-render that doesn't grow the data array) and assert
    // the class is still present.
    rerender(
      <MessageList items={items([first, second] as SdkMessage[])} />,
    )
    wrappers = container.querySelectorAll('.virtuoso-item-wrapper')
    expect(wrappers[wrappers.length - 1]?.classList.contains('msg-enter')).toBe(true)
  })

  it('a bystander split arrival (no draft) animates BOTH runs', () => {
    // Without a draft alias the heir is a genuine new arrival — the heir skip
    // is gated on actually adopting a draft alias, not on the flag alone.
    const items = (msgs: SdkMessage[]): TranscriptItem[] =>
      msgs.map((msg, i) => ({
        id: typeof msg.uuid === 'string' ? msg.uuid : `item-${i}`,
        msg,
        plainText: null,
        isCompactSummary: false,
        hiddenByDefault: false,
        receivedAt: typeof msg.receivedAt === 'number' ? msg.receivedAt : undefined,
      }))
    const user = makeMsg('user', {
      uuid: 'u-1',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'q' }] },
      receivedAt: Date.now(),
    })
    const toolBlock = { type: 'tool_use', id: 'e1', name: 'Read', input: {} }
    const textBlock = { type: 'text', text: 'after' }

    for (const content of [[toolBlock, textBlock], [textBlock, toolBlock]]) {
      const mixed = makeMsg('assistant', {
        uuid: 'mx',
        message: { content },
        receivedAt: Date.now(),
      })
      const { container, rerender } = render(<MessageList items={items([user])} />)
      rerender(<MessageList items={items([user, mixed])} />)
      const r0 = container.querySelector('[data-message-id="mx:r0"]')
      const r1 = container.querySelector('[data-message-id="mx:r1"]')
      expect(r0).toBeTruthy()
      expect(r1).toBeTruthy()
      expect(r0!.classList.contains('msg-enter')).toBe(true)
      expect(r1!.classList.contains('msg-enter')).toBe(true)
    }
  })

  it('animates every message in a live tail burst, not just the first MAX_ENTER_BATCH', () => {
    // The old gate capped at `delta <= MAX_ENTER_BATCH`, so a fast live burst of
    // 6+ arrivals animated only the first 4. With prevLen > 0 (incremental tail
    // growth), every recent new arrival must animate.
    const items = (msgs: SdkMessage[]): TranscriptItem[] =>
      msgs.map((msg, i) => ({
        id: typeof msg.uuid === 'string' ? msg.uuid : `item-${i}`,
        msg,
        plainText: null,
        isCompactSummary: false,
        hiddenByDefault: false,
        receivedAt: typeof msg.receivedAt === 'number' ? msg.receivedAt : undefined,
      }))
    const burst = Array.from({ length: 7 }, (_, i) =>
      makeMsg('assistant', {
        uuid: `u-${i + 1}`,
        message: { content: [{ type: 'text', text: `msg ${i + 1}` }] },
        receivedAt: Date.now(),
      }),
    )
    const { container, rerender } = render(
      <MessageList items={items([burst[0]] as SdkMessage[])} />,
    )
    // Grow the list by 6 in one commit (mirrors a fast live burst landing
    // between renders). prevLen is now 1 (> 0), so all six new rows animate.
    rerender(<MessageList items={items(burst as SdkMessage[])} />)
    const wrappers = container.querySelectorAll('.virtuoso-item-wrapper')
    expect(wrappers.length).toBe(7)
    for (let i = 1; i < 7; i++) {
      expect(wrappers[i]?.classList.contains('msg-enter')).toBe(true)
    }
  })

  it('renders the optimistic placeholder settled and keeps the echo swap settled (no entrance pop)', () => {
    // The send flow: an optimistic placeholder (key `optimistic:…`) mounts and
    // MUST render settled — NO entrance pop. The pop is a 240ms fade from
    // opacity 0, but the server echo / POST ack re-keys the row to the server
    // uuid within tens of ms, which REMOUNTS the Virtuoso row. A pop started
    // here would be cut short mid-flight and the bubble would snap from
    // near-transparent to full opacity — the reported "sending → acked" flash.
    // The user's own send renders settled immediately; the swapped-in server
    // row must also stay settled (no replay of the pop it never started).
    const text = 'hello there'
    const optimistic: TranscriptItem = {
      id: 'optimistic:abc',
      msg: makeMsg('user', {
        uuid: 'optimistic:abc',
        message: { content: [{ type: 'text', text }] },
      }),
      plainText: text,
      isCompactSummary: false,
      hiddenByDefault: false,
      sending: true,
      receivedAt: Date.now(),
    }
    const server: TranscriptItem = {
      id: 'server-uuid-1',
      msg: makeMsg('user', {
        uuid: 'server-uuid-1',
        message: { content: [{ type: 'text', text }] },
      }),
      plainText: text,
      isCompactSummary: false,
      hiddenByDefault: false,
      receivedAt: Date.now(),
    }

    const { container, rerender } = render(<MessageList items={[optimistic]} />)
    const before = container.querySelector('[data-message-id="optimistic:abc"]') as HTMLElement
    expect(before).toBeTruthy()
    // The optimistic placeholder renders settled — no entrance pop to cut short.
    expect(before.classList.contains('msg-enter')).toBe(false)

    // The echo swap: same list length, tail id changes (optimistic → server).
    rerender(<MessageList items={[server]} />)
    const after = container.querySelector('[data-message-id="server-uuid-1"]') as HTMLElement
    expect(after).toBeTruthy()
    // The re-key remounts the row (by-design uuid identity) — document it so
    // the assertion below can't pass vacuously via an in-place update.
    expect(after).not.toBe(before)
    // The swapped-in row stays settled — no entrance pop on the swap.
    expect(after.classList.contains('msg-enter')).toBe(false)
  })

  it('keeps the previous tail animation running when a new message appends', () => {
    // The consumption block is scoped to delta === 0 (the length-preserving
    // echo swap). A genuine tail append also changes the tail id, but the
    // previous tail row is still mounted and possibly mid-pop — its entering
    // flag must survive, or the class is stripped mid-animation and the
    // running entrance snaps to its final state (a truncated pop). This is
    // exactly the shape of "user sends message 2 while message 1's pop is
    // still playing".
    const mkUser = (id: string): TranscriptItem => ({
      id,
      msg: makeMsg('user', { uuid: id, message: { content: [{ type: 'text', text: `msg ${id}` }] } }),
      plainText: `msg ${id}`,
      isCompactSummary: false,
      hiddenByDefault: false,
      receivedAt: Date.now(),
    })

    const { container, rerender } = render(<MessageList items={[mkUser('u-1')]} />)
    expect(container.querySelector('[data-message-id="u-1"]')!.classList.contains('msg-enter')).toBe(true)

    // Append u-2 at the tail (delta > 0): u-1 keeps its running animation,
    // u-2 is armed by the normal gate.
    rerender(<MessageList items={[mkUser('u-1'), mkUser('u-2')]} />)
    expect(container.querySelector('[data-message-id="u-1"]')!.classList.contains('msg-enter')).toBe(true)
    expect(container.querySelector('[data-message-id="u-2"]')!.classList.contains('msg-enter')).toBe(true)
  })

  it('keeps send order when an earlier send is acked first', () => {
    // Two rapid sends with the echoes still in flight: placeholders queue as
    // [optimistic:1, optimistic:2]. The POST for message 1 resolves before
    // its WS echo is processed, so ackUserMessage re-keys optimistic:1 →
    // server-1. That re-key must preserve the placeholder Map's order (the
    // store renders placeholders after mirror.items in Map order) — otherwise
    // the acked bubble transiently jumps BELOW the newer un-acked one, and
    // applyMessage's FIFO echo-merge would later eat the WRONG placeholder,
    // leaving the acked message rendered twice. The tail swap shape here is
    // "mid-list swap": both optimistic rows render settled (optimistic sends
    // never pop), and the acked row stays settled.
    const mkPending = (id: string): TranscriptItem => ({
      id,
      msg: makeMsg('user', { uuid: id, message: { content: [{ type: 'text', text: `msg ${id}` }] } }),
      plainText: `msg ${id}`,
      isCompactSummary: false,
      hiddenByDefault: false,
      sending: true,
      receivedAt: Date.now(),
    })
    const server1: TranscriptItem = {
      id: 'server-1',
      msg: makeMsg('user', { uuid: 'server-1', message: { content: [{ type: 'text', text: 'msg optimistic:1' }] } }),
      plainText: 'msg optimistic:1',
      isCompactSummary: false,
      hiddenByDefault: false,
      receivedAt: Date.now(),
    }

    const { container, rerender } = render(<MessageList items={[mkPending('optimistic:1'), mkPending('optimistic:2')]} />)
    expect(container.querySelector('[data-message-id="optimistic:1"]')!.classList.contains('msg-enter')).toBe(false)
    expect(container.querySelector('[data-message-id="optimistic:2"]')!.classList.contains('msg-enter')).toBe(false)

    // ACK 1: the acked placeholder re-keys to server-1 at its ORIGINAL slot.
    // The rerender feeds the row shape the order-preserving re-key produces
    // ([server-1, optimistic:2]) — the Map-order guarantee itself is pinned
    // in reducer.test.ts ('acks preserve placeholder Map order…'); what THIS
    // test pins is the render-layer consequences of that shape: the acked
    // row mounts settled, the un-acked tail stays settled.
    rerender(<MessageList items={[server1, mkPending('optimistic:2')]} />)
    const ids = Array.from(container.querySelectorAll('.virtuoso-item-wrapper'))
      .map((w) => w.getAttribute('data-message-id'))
    expect(ids).toEqual(['server-1', 'optimistic:2'])
    // Both the un-acked tail and the acked row render settled (no entrance pop).
    expect(container.querySelector('[data-message-id="optimistic:2"]')!.classList.contains('msg-enter')).toBe(false)
    expect(container.querySelector('[data-message-id="server-1"]')!.classList.contains('msg-enter')).toBe(false)
  })

  it('keeps the previous pop running on a net-zero remove+append batch (delta 0, not a swap)', () => {
    // A delta===0 render is not always an echo swap: an eviction and an
    // optimistic send coalesced into one commit (two WS frames in the same
    // batch) also keeps the list length. The previous tail row is still
    // mounted at an earlier index with its pop mid-flight — the consumption
    // block must recognize it via the presence scan and leave its flag alone.
    // The replacement arrival gets no pop (its batch contained an eviction,
    // so it isn't a clean live trickle) — accepted.
    const mk = (id: string): TranscriptItem => ({
      id,
      msg: makeMsg('user', { uuid: id, message: { content: [{ type: 'text', text: `msg ${id}` }] } }),
      plainText: `msg ${id}`,
      isCompactSummary: false,
      hiddenByDefault: false,
      receivedAt: Date.now(),
    })

    const { container, rerender } = render(<MessageList items={[mk('a'), mk('b')]} />)
    expect(container.querySelector('[data-message-id="b"]')!.classList.contains('msg-enter')).toBe(true)

    // "a" evicted + "c" appended in one commit: [a, b] → [b, c], delta 0,
    // tail id changed, but "b" is still in the list → its pop keeps running.
    rerender(<MessageList items={[mk('b'), mk('c')]} />)
    expect(container.querySelector('[data-message-id="b"]')!.classList.contains('msg-enter')).toBe(true)
    expect(container.querySelector('[data-message-id="c"]')!.classList.contains('msg-enter')).toBe(false)
  })

  it('does not re-arm a message when its uuid re-appends after an eviction', () => {
    // After a tail echo swap the server uuid is recorded as seen immediately
    // (the delta!==0 recording loop skips the swap render). Without that, an
    // evict → re-append of the same uuid inside the recency window (e.g. a
    // retraction followed by a narrow reconnect replay) would see an "unseen"
    // id at the tail and replay the entrance pop on a message the user
    // already saw.
    const mk = (id: string, sending = false): TranscriptItem => ({
      id,
      msg: makeMsg('user', { uuid: id, message: { content: [{ type: 'text', text: `msg ${id}` }] } }),
      plainText: `msg ${id}`,
      isCompactSummary: false,
      hiddenByDefault: false,
      sending,
      receivedAt: Date.now(),
    })

    const { container, rerender } = render(<MessageList items={[mk('optimistic:x', true)]} />)
    // Optimistic placeholders render settled (no pop) — see the dedicated
    // optimistic test above.
    expect(container.querySelector('[data-message-id="optimistic:x"]')!.classList.contains('msg-enter')).toBe(false)

    // Echo swap at the tail.
    rerender(<MessageList items={[mk('server-1')]} />)
    // Evicted (retraction) …
    rerender(<MessageList items={[]} />)
    // … and the same uuid re-appends within the recency window.
    rerender(<MessageList items={[mk('server-1')]} />)
    expect(container.querySelector('[data-message-id="server-1"]')!.classList.contains('msg-enter')).toBe(false)
  })

  it('renders the turn-tail row: usage icon, no cost/turns/divider', () => {
    // Turn content first \u2014 a lone result is an orphan footer and is
    // suppressed (see the `orphan result rows` block below).
    const msgs = [
      makeMsg('user', { message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'done' }] } }),
      makeMsg('result', {
        num_turns: 3,
        duration_ms: 129100,
        total_cost_usd: 18.891,
        usage: {
          input_tokens: 337000,
          output_tokens: 3100,
        },
      }),
    ]

    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    expect(container.querySelector('.turn-tail')).toBeTruthy()
    expect(container.querySelector('.msg.result')).toBeNull()
    // The usage indicator is an icon with the exact accounting in its hover
    // card (12164062) — the resting row carries no token text at all.
    expect(container.querySelector('.turn-tail-usage')).toBeTruthy()
    expect(container.textContent).not.toContain('$')
    expect(container.textContent).not.toContain('3 turns')
  })

  it('turn-tail action clicks fire the callbacks with the turn anchors', async () => {
    const written: string[] = []
    navigator.clipboard.writeText = async (t: string) => { written.push(t) }
    const copyTextForTurn = vi.fn(() => 'the reply text')
    const onForkTurn = vi.fn()
    const onRewindTurn = vi.fn()
    const onDiscardTurn = vi.fn()
    const msgs = [
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', { uuid: 'a1', message: { content: [{ type: 'text', text: 'done' }] } }),
      makeMsg('result', { uuid: 'r1', num_turns: 1, usage: { input_tokens: 100, output_tokens: 10 } }),
    ]
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        copyTextForTurn={copyTextForTurn}
        onForkTurn={onForkTurn}
        onRewindTurn={onRewindTurn}
        isRewindable={() => true}
        onDiscardTurn={onDiscardTurn}
        isDiscardable={() => true}
        resolveForkAnchor={() => ({ anchorUuid: 'a1', isTurnEnd: true })}
      />,
    )
    await act(async () => { fireEvent.click(container.querySelector('[title="Copy reply"]')!) })
    expect(copyTextForTurn).toHaveBeenCalledWith('a1')
    expect(written).toEqual(['the reply text'])
    fireEvent.click(container.querySelector('[title="Fork from here"]')!)
    expect(onForkTurn).toHaveBeenCalledWith('a1')
    fireEvent.click(container.querySelector('[title="Rewind files to this turn"]')!)
    expect(onRewindTurn).toHaveBeenCalledWith('u1')
    fireEvent.click(container.querySelector('[title="Discard this message and after"]')!)
    expect(onDiscardTurn).toHaveBeenCalledWith('a1')
  })

  describe('orphan result rows', () => {
    it('does not render a lone result footer', () => {
      const msgs = [makeMsg('result', { num_turns: 3, duration_ms: 1200 })]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      expect(container.querySelector('.turn-tail')).toBeNull()
    })

    it('renders the result footer when turn content precedes it', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'text', text: 'go' }] } }),
        makeMsg('assistant', { message: { content: [{ type: 'text', text: 'done' }] } }),
        makeMsg('result', { num_turns: 1, duration_ms: 1200 }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      expect(container.querySelector('.turn-tail')).not.toBeNull()
    })

    it('drops only the leading orphan, keeping the turn-end footer', () => {
      const msgs = [
        makeMsg('result', { num_turns: 1, duration_ms: 900 }),
        makeMsg('user', { message: { content: [{ type: 'text', text: 'go' }] } }),
        makeMsg('assistant', { message: { content: [{ type: 'text', text: 'done' }] } }),
        makeMsg('result', { num_turns: 1, duration_ms: 1200, usage: { input_tokens: 5000, output_tokens: 100 } }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      // Assert WHICH footer survived, not just how many — a count of 1 would
      // also pass if the keep/drop decision were inverted. The turn-end result
      // carries usage, so its usage indicator discriminates it from the bare
      // orphan (whose usage is missing, hence no indicator at all).
      const footers = container.querySelectorAll('.turn-tail')
      expect(footers.length).toBe(1)
      expect(footers[0]?.querySelector('.turn-tail-usage')).toBeTruthy()
    })
  })

  describe('empty-message filtering (willRenderEmpty)', () => {
    it('drops a tool_result frame whose result was merged into its tool card', () => {
      // The assistant emits a tool_use; the user frame carrying its
      // tool_result is fully merged (toolResults has the id), so it should
      // produce NO Virtuoso item — no empty wrapper, no doubled gap.
      const msgs = [
        makeMsg('assistant', {
          message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }] },
        }),
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'done' }] },
        }),
      ]
      const { container } = render(
        <MessageList
          items={toItems(msgs as SdkMessage[])}
          toolStatus={new Map([['tu-1', 'success' as const]])}
          toolResults={new Map([['tu-1', { content: 'done', isError: false }]])}
 />,
      )
      // Exactly one rendered item (the assistant tool card).
      const wrapper = container.querySelector('[data-testid="virtuoso-mock"]')
      const rows = wrapper ? Array.from(wrapper.children).filter((c) => c.querySelector('.virtuoso-item-wrapper')) : []
      expect(rows.length).toBe(1)
    })

    it('keeps an orphan tool_result frame (id not in toolResults)', () => {
      // tool_use_id never matched a seeded card → standalone bubble must stay.
      const msgs = [
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'orphan', content: 'orphan out' }] },
        }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      expect(container.textContent).toContain('tool result')
    })

    it('drops an ExitPlanMode tool_result frame (consumed by PlanCard via planStatus)', () => {
      // ExitPlanMode never seeds toolResults (excluded from the merge map),
      // but its result is rendered by PlanCard. Membership in planStatus must
      // suppress the duplicate standalone bubble.
      const msgs = [
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'plan-1', content: 'the plan body' }] },
        }),
      ]
      const { container } = render(
        <MessageList
          items={toItems(msgs as SdkMessage[])}
          planStatus={new Map([['plan-1', 'approved' as const]])}
 />,
      )
      // No orphan "tool result" bubble, and the raw plan body is not duplicated.
      expect(container.textContent).not.toContain('tool result')
      expect(container.textContent).not.toContain('the plan body')
    })

    it('drops an AskUserQuestion tool_result frame (consumed by QuestionCard via questionAnswers)', () => {
      // AskUserQuestion is excluded from toolResults too; its answers are
      // rendered by QuestionCard. Membership in questionAnswers suppresses
      // the duplicate answers-JSON bubble.
      const msgs = [
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'q-1', content: 'answers json' }] },
        }),
      ]
      const { container } = render(
        <MessageList
          items={toItems(msgs as SdkMessage[])}
          questionAnswers={new Map([['q-1', [{ question: 'Q', answer: 'A' }]]])}
 />,
      )
      expect(container.textContent).not.toContain('tool result')
      expect(container.textContent).not.toContain('answers json')
    })

    it('drops an EnterPlanMode tool_result frame (stateless marker, no lifecycle map)', () => {
      // EnterPlanMode renders as a marker and nothing consumes its result, so
      // its id is in NONE of the lifecycle maps. The predicate must still
      // suppress the stray result by scanning items for the marker's id.
      const msgs = [
        makeMsg('assistant', {
          message: { content: [{ type: 'tool_use', id: 'enter-1', name: 'EnterPlanMode', input: {} }] },
        }),
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'enter-1', content: 'entered' }] },
        }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      // The marker renders, but no standalone "tool result" orphan bubble.
      expect(container.textContent).not.toContain('tool result')
    })

    it('keeps a subagent tool_result bubble when there is no SubagentProvider (fallback)', () => {
      // Without a SubagentProvider the predicate has no subagent index to
      // consult, so it cannot know the result was merged into a card — the
      // safe fallback is to keep surfacing the standalone bubble rather than
      // silently drop the worker's only output.
      const msgs = [
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'subagent out' }] },
        }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      expect(container.textContent).toContain('tool result')
    })

    it('drops a subagent tool_result bubble once its result is merged into SubagentCard', () => {
      // The subagent's result is captured on the ActiveSubagent record
      // (record.result set), so the SubagentCard renders it inline and the
      // standalone orphan bubble must be suppressed — same merge treatment as
      // a generic tool card.
      const msgs = [
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'subagent out' }] },
        }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', {
          toolUseId: 'sub-1',
          label: 'scout',
          status: 'done',
          toolCount: 0,
          result: { content: 'subagent out', isError: false },
        }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} />
        </SubagentProvider>,
      )
      expect(container.textContent).not.toContain('tool result')
    })

    it('keeps a running subagent tool_result visible as a search target', () => {
      // A running record has no captured result, so the root bubble remains
      // available for search navigation before the detail view owns it.
      const msgs = [
        makeMsg('user', {
          message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'subagent out' }] },
        }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', { toolUseId: 'sub-1', label: 'scout', status: 'running', toolCount: 0 }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} />
        </SubagentProvider>,
      )
      expect(container.textContent).toContain('tool result')
    })

    it('exposes a terminal search target while hiding background launch metadata', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'subagent out' }] } }),
        makeMsg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub-2', content: 'Async agent launched successfully' }] } }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', { toolUseId: 'sub-1', label: 'done agent', status: 'done', toolCount: 0 }],
        ['sub-2', { toolUseId: 'sub-2', label: 'background agent', status: 'background', toolCount: 0 }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} searchQuery="subagent" />
        </SubagentProvider>,
      )
      expect(container.textContent).toContain('subagent out')
      expect(container.textContent).not.toContain('Async agent launched successfully')
    })

    it('keeps a resultless synchronous terminal result visible', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'recovered output' }] } }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', { toolUseId: 'sub-1', label: 'done agent', status: 'done', isAsync: false, toolCount: 0 }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} />
        </SubagentProvider>,
      )
      expect(container.textContent).toContain('recovered output')
    })

    it('hides resultless async launch metadata during search', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'Async agent launched successfully' }] } }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', {
          toolUseId: 'sub-1', label: 'async agent', status: 'done', isAsync: true,
          resultOrigin: 'async_metadata', toolCount: 0,
        }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} searchQuery="Async" />
        </SubagentProvider>,
      )
      expect(container.textContent).not.toContain('Async agent launched successfully')
    })

    it('hides launch metadata for a dismissed async subagent', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'Async agent launched successfully' }] } }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', { toolUseId: 'sub-1', label: 'async agent', status: 'dismissed', isAsync: true, resultOrigin: 'async_metadata', toolCount: 0 }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} />
        </SubagentProvider>,
      )
      expect(container.textContent).not.toContain('Async agent launched successfully')
    })

    it('keeps a genuine result visible for a dismissed async subagent', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub-1', content: 'late real output' }] } }),
      ]
      const index = new Map<string, ActiveSubagent>([
        ['sub-1', { toolUseId: 'sub-1', label: 'async agent', status: 'dismissed', isAsync: true, toolCount: 0 }],
      ])
      const { container } = render(
        <SubagentProvider value={{ index, messages: [], open: () => {} }}>
          <MessageList items={toItems(msgs as SdkMessage[])} />
        </SubagentProvider>,
      )
      expect(container.textContent).toContain('late real output')
    })

    it('drops an assistant frame with only an empty (signature-only) thinking block', () => {
      const msgs = [
        makeMsg('assistant', {
          message: { content: [{ type: 'thinking', thinking: '' }] },
        }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      const wrapper = container.querySelector('[data-testid="virtuoso-mock"]')
      const rows = wrapper ? Array.from(wrapper.children).filter((c) => c.querySelector('.virtuoso-item-wrapper')) : []
      expect(rows.length).toBe(0)
    })

    it('keeps an assistant frame that carries an error even with no visible blocks', () => {
      const msgs = [
        makeMsg('assistant', { message: { content: [] }, error: 'boom' }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      const wrapper = container.querySelector('[data-testid="virtuoso-mock"]')
      const rows = wrapper ? Array.from(wrapper.children).filter((c) => c.querySelector('.virtuoso-item-wrapper')) : []
      expect(rows.length).toBe(1)
    })

    it('keeps a real user message', () => {
      const msgs = [
        makeMsg('user', { message: { content: [{ type: 'text', text: 'hi there' }] } }),
      ]
      const { container } = render(
        <MessageList items={toItems(msgs as SdkMessage[])} />,
      )
      expect(container.textContent).toContain('hi there')
    })
  })

  describe('synthetic user-message rendering (task notifications)', () => {
    it('renders a genuine human user message as a user bubble', () => {
      const { container } = render(
        <MessageList items={toItems([
          makeMsg('user', { message: { content: [{ type: 'text', text: 'hello world' }] } }),
        ])} />,
      )
      const youBubble = container.querySelector('.msg.user')
      expect(youBubble).toBeTruthy()
      expect(container.textContent).toContain('hello world')
    })

    it('renders a monitor event batch as the compact card, not raw XML', () => {
      const notification = [
        '<task-notification>',
        '<task-id>b69rtzfqh</task-id>',
        '<summary>Monitor event: "push retry outcome"</summary>',
        '<event>[Monitor expired after 15m with no events delivered.]</event>',
        '</task-notification>',
      ].join('\n')
      const { container } = render(
        <MessageList items={toItems([
          makeMsg('user', { message: { content: [{ type: 'text', text: notification }] } }),
        ])} />,
      )
      expect(container.textContent).toContain('Monitor expired after 15m with no events delivered')
      // ToolCard anatomy now, folded into its own length-1 group when no
      // launching Monitor call is in the window.
      expect(container.querySelector('.tool-card-monitor-event')).toBeTruthy()
      expect(container.querySelector('.monitor-event-title')?.textContent).toBe('push retry outcome')
      expect(container.textContent).not.toContain('<task-notification>')
    })

    it('renders an isSynthetic user message as a neutral card, NOT a "you" bubble', () => {
      const { container } = render(
        <MessageList items={toItems([
          makeMsg('user', {
            isSynthetic: true,
            message: { content: [{ type: 'text', text: 'auto-continuing turn…' }] },
          }),
        ])} />,
      )
      expect(container.querySelector('.msg.user')).toBeNull()
      expect(container.textContent).toContain('auto-continuing turn')
    })

    it('renders an origin.kind="peer" user message as a neutral card, NOT a "you" bubble', () => {
      const { container } = render(
        <MessageList items={toItems([
          makeMsg('user', {
            origin: { kind: 'peer', from: 'agent-2' },
            message: { content: [{ type: 'text', text: 'handoff from peer' }] },
          }),
        ])} />,
      )
      expect(container.querySelector('.msg.user')).toBeNull()
      expect(container.textContent).toContain('peer')
      expect(container.textContent).toContain('handoff from peer')
    })
  })

  it('renders a bottom stack containing the bottomOverlay', () => {
    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled' }] } }),
    ]
    const { container, rerender } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        bottomOverlay={<div className="probe-card">card</div>}
      />,
    )

    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    expect(stack).not.toBeNull()
    // The cards sit in their own wrapper, measured separately from the stack
    // so the reserve tracks the cards' box.
    const kids = Array.from(stack.children)
    expect(kids[0].className).toContain('chat-bottom-overlay')
    expect(kids[0].querySelector('.probe-card')).not.toBeNull()

    // The stack is always mounted, even with no cards.
    rerender(<MessageList items={toItems(msgs as SdkMessage[])} />)
    const stack2 = container.querySelector('.chat-bottom-stack') as HTMLElement
    expect(stack2).not.toBeNull()
    expect(stack2.querySelector('.probe-card')).toBeNull()
  })

  it('drives the bottom spacer from the STACK height', () => {
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100

    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled' }] } }),
    ]
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        bottomOverlay={<div className="probe-card">card</div>}
      />,
    )

    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    expect(stack).not.toBeNull()

    // The stack's height is the cards' height.
    let stackHeight = 0
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    stackHeight = 64
    act(() => { fireResize(stack) })

    const spacer = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
    expect(spacer).not.toBeNull()
    expect(Number.parseFloat(spacer!.style.height)).toBe(64)
  })

  it('re-reads the stack height when only the overlay resizes (the clamped-stack trigger)', () => {
    // Under the 45% height clamp a dock/overlay-only grow changes the stack's
    // scrollHeight but NOT its border box, so a stack-only ResizeObserver
    // stays silent and the Footer spacer goes stale (cards covering the last
    // message). The overlay/dock are therefore observed as TRIGGERS for the
    // stack re-read. (This used to be covered via the jump button's offset
    // assertion; the trigger behavior itself still needs a guard now that the
    // button is gone.)
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100

    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled' }] } }),
    ]
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        bottomOverlay={<div className="probe-card">card</div>}
      />,
    )

    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    const overlay = container.querySelector('.chat-bottom-overlay') as HTMLElement
    expect(stack).not.toBeNull()
    expect(overlay).not.toBeNull()

    // Clamp shape: the stack's border box is stuck at 100px while its content
    // paints 164px — a border-box observer cannot see the growth.
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: 100, width: 400, top: 0, left: 0, right: 400, bottom: 100, x: 0, y: 0 }),
    })
    Object.defineProperty(stack, 'scrollHeight', {
      configurable: true,
      get: () => 164,
    })

    // Only the OVERLAY fires (the stack's border box did not change) — the
    // stack re-read must still run and commit the full 164px to the spacer.
    act(() => { fireResize(overlay) })

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const spacer = scroller.querySelector<HTMLElement>('.virtuoso-bottom-spacer')
    expect(spacer).not.toBeNull()
    expect(Number.parseFloat(spacer!.style.height)).toBe(164)
  })

  it('does not re-register the transcript listeners as the bottom stack tweens', () => {
    // Regression: `bottomStackHeight` used to be a dependency of the listener
    // effect, so every frame of a fold (the spacer resizes continuously) tore
    // down and re-bound all seven scroll/touch/pointer listeners. The spacer
    // re-sync now runs in its own effect; the listener lifetime must not key on
    // the height, or a 240ms fold re-registers them ~14 times.
    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled' }] } }),
    ]
    const { container } = render(<MessageList items={toItems(msgs as SdkMessage[])} />)
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    expect(scroller).not.toBeNull()

    let stackHeight = 0
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })

    // Spy AFTER mount: the initial registration has already happened, so any
    // call here is a re-registration caused by the fold.
    const spy = vi.spyOn(scroller, 'addEventListener')
    for (let i = 1; i <= 14; i++) {
      stackHeight = i * 3
      act(() => { fireResize(stack) })
    }
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('renders transcriptFooter inside the in-flow footer row, before the overlay spacer', () => {
    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled' }] } }),
    ]
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        transcriptFooter={<div className="probe-tail">tail</div>}
      />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const row = scroller.querySelector('.virtuoso-footer-row') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.querySelector('.probe-tail')).not.toBeNull()
    // The tail is scroll content, NOT a member of the bottom overlay stack.
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    expect(stack.contains(row)).toBe(false)

    // The overlay spacer (driven by the stack height) follows the row.
    const stackHeight = 64
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })
    act(() => { fireResize(stack) })
    const spacer = scroller.querySelector('.virtuoso-bottom-spacer') as HTMLElement
    expect(spacer).not.toBeNull()
    expect(Number.parseFloat(spacer.style.height)).toBe(64)
    expect(
      row.compareDocumentPosition(spacer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('re-pins to the bottom when the in-flow footer row grows (the status line mounts)', () => {
    // The WorkingBubble slot is normal footer content now: when the bubble
    // mounts, scrollHeight grows but no scroll event fires and the item-list
    // observer (a SIBLING of the Footer slot) stays silent. The measured footer
    // row height feeds the same committed-height re-pin the overlay spacer uses.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100 // at bottom (200 - 100)

    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled message' }] } }),
    ]
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        transcriptFooter={<div className="probe-tail">tail</div>}
      />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const row = scroller.querySelector('.virtuoso-footer-row') as HTMLElement
    expect(row).not.toBeNull()

    // Model real layout: the in-flow footer row is part of scrollHeight.
    let rowHeight = 0
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => 200 + rowHeight,
    })
    Object.defineProperty(row, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: rowHeight, width: 400, top: 0, left: 0, right: 400, bottom: rowHeight, x: 0, y: 0 }),
    })

    // The bubble mounts: the footer row grows 0 -> 33. The pin writes
    // scrollTop = the fresh scrollHeight (the mock stores the written value).
    rowHeight = 33
    act(() => { fireResize(row) })
    expect(scroller.scrollTop).toBe(233)
    expect(followingOf(container)).toBe('true')
  })

  it('keeps the footer row (portal slot) mounted across bottom stack height changes', () => {
    // The footer hosts the WorkingBubble portal target. If the Footer component
    // identity changed with the stack height, Virtuoso would remount the footer
    // subtree, churning the slot ref and replaying the bubble's entrance.
    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled' }] } }),
    ]
    const { container } = render(
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        transcriptFooter={<div className="probe-tail">tail</div>}
      />,
    )

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const stack = container.querySelector('.chat-bottom-stack') as HTMLElement
    const row = scroller.querySelector('.virtuoso-footer-row') as HTMLElement
    const tail = scroller.querySelector('.probe-tail') as HTMLElement
    expect(row).not.toBeNull()
    expect(tail).not.toBeNull()

    let stackHeight = 0
    Object.defineProperty(stack, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: stackHeight, width: 400, top: 0, left: 0, right: 400, bottom: stackHeight, x: 0, y: 0 }),
    })
    for (const next of [40, 80, 120]) {
      stackHeight = next
      act(() => { fireResize(stack) })
    }

    expect(scroller.querySelector('.virtuoso-footer-row')).toBe(row)
    expect(scroller.querySelector('.probe-tail')).toBe(tail)
  })

  it('re-attaches the footer-row observer after a transcriptRevealKey switch', () => {
    // The footer row sits inside the keyed `.chat-messages` subtree, so a
    // session switch remounts it. The measurement effect must re-observe the
    // NEW row, or a bubble mounting after the switch would never re-pin.
    virtuosoMockState.atBottomReport = true
    virtuosoMockState.reportBeforeRef = true
    virtuosoMockState.scrollHeight = 200
    virtuosoMockState.clientHeight = 100
    virtuosoMockState.scrollTop = 100

    const msgs = [
      makeMsg('assistant', { message: { content: [{ type: 'text', text: 'Settled message' }] } }),
    ]
    const renderFor = (key: string) => (
      <MessageList
        items={toItems(msgs as SdkMessage[])}
        transcriptRevealKey={key}
        transcriptFooter={<div className="probe-tail">tail</div>}
      />
    )
    const { container, rerender } = render(renderFor('session-a'))
    rerender(renderFor('session-b'))

    const scroller = container.querySelector('.chat-virtuoso-scroller') as HTMLElement
    const row = scroller.querySelector('.virtuoso-footer-row') as HTMLElement
    expect(row).not.toBeNull()

    let rowHeight = 0
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => 200 + rowHeight,
    })
    Object.defineProperty(row, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: rowHeight, width: 400, top: 0, left: 0, right: 400, bottom: rowHeight, x: 0, y: 0 }),
    })

    rowHeight = 30
    act(() => { fireResize(row) })
    expect(scroller.scrollTop).toBe(230)
  })
})

describe('SendMessage tool card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('renders a structured card with recipient, summary chip, and collapsed preview', () => {
    // SendMessage is inter-agent messaging — the card must surface the
    // recipient + summary at a glance and stash the (potentially long)
    // message body in a collapsed <details>. This replaces the previous
    // raw-JSON fallback that dumped the whole input as a <pre>.
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'sm-1',
              name: 'SendMessage',
              input: {
                to: 'researcher',
                summary: 'assign task 1',
                message: 'start on task #1\n\nmore detail here',
              },
            },
          ],
        },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    // Structured chrome — not the generic unknown-tool card.
    expect(container.querySelector('.tool-card-sendmessage')).toBeTruthy()
    expect(container.querySelector('.tool-card-unknown')).toBeNull()

    // Recipient pill shows the teammate name.
    expect(container.querySelector('.sendmessage-tool-to code')?.textContent).toBe('researcher')

    // Summary echoes in the card's muted second line.
    expect(container.querySelector('.tool-card-sendmessage .tool-card-subtitle')?.textContent).toContain('assign task 1')

    // Collapsed preview is the first line of the message.
    expect(container.querySelector('.sendmessage-tool-summary')?.textContent).toContain('start on task #1')

    // The full message body lives in the AnimatedDetails body (mounted but
    // visually collapsed by default), so the second line is reachable in the DOM.
    expect(container.querySelector('.sendmessage-tool-content')?.textContent).toContain('more detail here')
  })

  it('truncates a long recipient id in the title but keeps the full value on hover', () => {
    const longId = 'a9c1a4af43f7f8c1a000000000000000000000000000000'
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'sm-2',
              name: 'SendMessage',
              input: { to: longId, message: 'hi' },
            },
          ],
        },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const to = container.querySelector('.sendmessage-tool-to') as HTMLElement
    // Truncated label is shorter than the full id…
    expect(to.querySelector('code')?.textContent!.length).toBeLessThan(longId.length)
    // …but the full id is preserved on the wrapper's title for hover/tooltip.
    expect(to.getAttribute('title')).toBe(longId)
  })

  it('falls back to raw JSON when input lacks both recipient and message', () => {
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [{ type: 'tool_use', id: 'sm-3', name: 'SendMessage', input: { bogus: 1 } }],
        },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    // Defensive branch: no structured card, raw JSON rendered instead.
    expect(container.querySelector('.tool-card-sendmessage')).toBeNull()
    expect(container.textContent).toContain('bogus')
  })
})

describe('TaskOutput tool card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('renders a body-less header card with task_id and block/timeout subtitle', () => {
    // TaskOutput polls a background task. The input is just an id + wait
    // options; the retrieved output arrives as the tool_result, which
    // ToolCard renders on its own. So the card is a header-only row that
    // surfaces the task_id (so you can see WHICH task is being polled) plus
    // block/timeout copy in the muted subtitle — replacing the raw JSON dump
    // that buried the id.
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'to-1',
              name: 'TaskOutput',
              input: { task_id: 'bash-7', block: true, timeout: 180000 },
            },
          ],
        },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )

    expect(container.querySelector('.tool-card-taskoutput')).toBeTruthy()
    expect(container.querySelector('.tool-card-unknown')).toBeNull()

    // task_id pill.
    expect(container.querySelector('.taskoutput-tool-to code')?.textContent).toBe('bash-7')
    // Full id preserved on hover.
    expect(container.querySelector('.taskoutput-tool-to')?.getAttribute('title')).toBe('bash-7')
    // blocking + timeout rendered as seconds in the muted subtitle.
    const sub = container.querySelector('.tool-card-taskoutput .tool-card-subtitle')?.textContent ?? ''
    expect(sub).toContain('blocking')
    expect(sub).toContain('180s')
    // No body of its own — the result section is rendered separately by ToolCard.
    expect(container.querySelector('.tool-card-body')).toBeNull()
  })

  it('renders ms timeout below the 1s threshold and omits the block label when block is unset', () => {
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'to-2',
              name: 'TaskOutput',
              input: { task_id: 'agent-3', timeout: 500 },
            },
          ],
        },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    const sub = container.querySelector('.tool-card-taskoutput .tool-card-subtitle')?.textContent ?? ''
    // No block field → neither "blocking" nor "non-blocking" in the subtitle.
    expect(sub).not.toContain('blocking')
    expect(sub).not.toContain('non-blocking')
    // Sub-second timeout stays in ms.
    expect(sub).toContain('500ms')
  })

  it('falls back to raw JSON when input lacks a task_id', () => {
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [{ type: 'tool_use', id: 'to-3', name: 'TaskOutput', input: { bogus: 1 } }],
        },
      }),
    ]
    const { container } = render(
      <MessageList items={toItems(msgs as SdkMessage[])} />,
    )
    expect(container.querySelector('.tool-card-taskoutput')).toBeNull()
    expect(container.textContent).toContain('bogus')
  })
})

describe('system error divider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  /** Hover a divider long enough for HoverHint's dwell and return the card text. */
  function hoverText(el: Element): string {
    vi.useFakeTimers()
    try {
      fireEvent.pointerEnter(el)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      return document.querySelector('.hover-pop')?.textContent ?? ''
    } finally {
      vi.useRealTimers()
    }
  }

  it('renders a 429 system error as a red error divider with canned rate-limit copy', () => {
    const items = toItems([
      makeMsg('system', {
        subtype: 'error',
        error: '429 rate_limit_error: too many requests',
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const mark = container.querySelector('.turn-tail-danger')
    expect(mark).toBeTruthy()
    expect(mark?.textContent).toContain('✕')
    expect(mark?.textContent).toContain('rate limited')

    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('send again')

    // Full message preserved in the hover card.
    expect(mark?.getAttribute('title')).toBeNull()
    expect(hoverText(meta!)).toContain('send again')
  })

  it('renders a synthetic isApiErrorMessage assistant message as an interrupted-style divider', () => {
    // The CLI emits this shape when an upstream API error breaks the turn
    // mid-response (e.g. "API Error: Connection closed mid-response").
    const raw = 'API Error: Connection closed mid-response. The response above may be incomplete.'
    const items = toItems([
      makeMsg('assistant', {
        isApiErrorMessage: true,
        message: { content: [{ type: 'text', text: raw }] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    // Uses the interrupted (amber `!`) vocabulary, NOT a normal assistant bubble.
    const mark = container.querySelector('.turn-tail-warn')
    expect(mark).toBeTruthy()
    expect(container.querySelector('.msg.assistant')).toBeNull()
    expect(mark?.textContent).toBe('!')

    // Friendly resend hint, not the raw SDK English.
    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('resend')
    expect(meta?.textContent).not.toContain('mid-response')

    // Raw SDK text preserved in the hover card for debugging.
    expect(mark?.getAttribute('title')).toBeNull()
    expect(hoverText(meta!)).toContain('Connection closed mid-response')
  })

  it('renders a live-stream API error (no isApiErrorMessage flag, error=server_error) as an interrupted divider', () => {
    // Live stream shape: the SDK omits the isApiErrorMessage flag (it's only
    // in the CLI's on-disk transcript), so the message arrives as a plain
    // assistant message with error='server_error' and the CLI's error text
    // in the body. Detection must fall back to matching the body text.
    const raw = 'API Error: Connection closed mid-response. The response above may be incomplete.'
    const items = toItems([
      makeMsg('assistant', {
        error: 'server_error',
        message: { content: [{ type: 'text', text: raw }] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const mark = container.querySelector('.turn-tail-warn')
    expect(mark).toBeTruthy()
    expect(container.querySelector('.msg.assistant')).toBeNull()
    // The raw server_error code must NOT leak into the row text.
    expect(container.textContent).not.toContain('server_error')
    expect(mark?.getAttribute('title')).toBeNull()
    expect(hoverText(container.querySelector('.turn-tail-text')!)).toContain('Connection closed mid-response')
  })

  it('does NOT mis-render a normal assistant reply that merely quotes "connection closed mid-response"', () => {
    // Regression guard: the content-match fallback must be gated on msg.error
    // so a normal reply discussing the error (no msg.error set) renders as a
    // regular assistant bubble, not a disconnect divider.
    const items = toItems([
      makeMsg('assistant', {
        message: {
          content: [
            { type: 'text', text: 'The CLI emits "API Error: Connection closed mid-response" when the stream breaks.' },
            { type: 'text', text: 'Here is the rest of my normal explanation.' },
          ],
        },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    expect(container.querySelector('.turn-tail')).toBeNull()
    const bubble = container.querySelector('.msg.assistant')
    expect(bubble).toBeTruthy()
    expect(bubble?.textContent).toContain('rest of my normal explanation')
  })

  it('renders a generic system error with the raw error text in the meta + title', () => {
    const raw = 'API error 500: internal server error — request failed, please retry'
    const items = toItems([
      makeMsg('system', {
        subtype: 'error',
        error: raw,
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const mark = container.querySelector('.turn-tail-danger')
    expect(mark).toBeTruthy()
    expect(mark?.textContent).toContain('✕')
    expect(mark?.textContent).toContain('error')

    // Meta carries the raw text (may be ellipsis-truncated in the DOM, but
    // textContent holds the full string); the hover card holds it verbatim too.
    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('API error 500')
    expect(mark?.getAttribute('title')).toBeNull()
    expect(hoverText(meta!)).toContain('API error 500')
  })

  it('reduces an Anthropic API envelope in a system/error row to its status, raw body on hover', () => {
    const raw = 'Anthropic API 400: {"error":{"type":"upstream_error","message":"upstream rejected the request"}}'
    const items = toItems([
      makeMsg('system', { subtype: 'error', error: raw }),
    ])
    const { container } = render(<MessageList items={items} />)

    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toBe('Anthropic API 400')
    expect(hoverText(meta!)).toContain('"type":"upstream_error"')
  })

  it('falls back to "unknown error" when msg.error is missing', () => {
    const items = toItems([
      makeMsg('system', { subtype: 'error' }),
    ])
    const { container } = render(<MessageList items={items} />)

    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('unknown error')
  })

  it('renders an assistant error=rate_limit message as a red rate-limit divider', () => {
    // The SDK emits an assistant message with error='rate_limit' when a hard
    // account-level 429 rejects the turn (not auto-retried — that path is the
    // transient `api_retry` system frame). It should render as the same fatal
    // red `.msg.result.error` divider as the `system/error` 429 case, not a
    // normal assistant bubble parroting the raw error text.
    const raw = 'API Error: Request rejected (429) · [1302][您的账户已达到速率限制…]'
    const items = toItems([
      makeMsg('assistant', {
        error: 'rate_limit',
        message: { content: [{ type: 'text', text: raw }] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const mark = container.querySelector('.turn-tail-danger')
    expect(mark).toBeTruthy()
    // NOT a normal assistant bubble, and the bare `rate_limit` code must not
    // leak into the rendered text.
    expect(container.querySelector('.msg.assistant')).toBeNull()
    expect(container.textContent).not.toContain('rate_limit')
    expect(mark?.textContent).toContain('✕')
    expect(mark?.textContent).toContain('rate limited')

    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('send again')

    // Raw SDK text preserved in the hover card; the raw 429 body must NOT
    // leak into the visible meta.
    expect(mark?.getAttribute('title')).toBeNull()
    expect(hoverText(meta!)).toContain('Request rejected')
    expect(meta?.textContent).not.toContain('Request rejected')
  })

  it('falls back to the error enum in the title when a rate_limit message has no body text', () => {
    // extractMessagePlainText only falls back to msg.error for `system` frames,
    // so an assistant rate_limit message with no text blocks yields an empty
    // body. The divider must still surface a non-empty title (the `error` enum
    // value) rather than dropping the only debugging clue.
    const items = toItems([
      makeMsg('assistant', {
        error: 'rate_limit',
        message: { content: [] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const mark = container.querySelector('.turn-tail-danger')
    expect(mark).toBeTruthy()
    expect(mark?.getAttribute('title')).toBeNull()
    expect(hoverText(container.querySelector('.turn-tail-text')!)).toContain('rate_limit')
    // Still the canned resend guidance, not an empty meta.
    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('send again')
  })

  it('does NOT mis-render a normal assistant reply that merely quotes "rate limit"', () => {
    // Regression guard: the rate-limit divider must be gated on
    // msg.error === 'rate_limit' so a normal reply discussing rate limits
    // (no msg.error set) renders as a regular assistant bubble.
    const items = toItems([
      makeMsg('assistant', {
        message: {
          content: [
            { type: 'text', text: 'You may hit a rate limit (429) if you send too many requests.' },
            { type: 'text', text: 'Here is the rest of my normal explanation.' },
          ],
        },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    expect(container.querySelector('.turn-tail')).toBeNull()
    const bubble = container.querySelector('.msg.assistant')
    expect(bubble).toBeTruthy()
    expect(bubble?.textContent).toContain('rest of my normal explanation')
  })
})

describe('rate_limit_event inline card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it.each([
    ['allowed', 'ok', 'within limit'],
    ['allowed_warning', 'warn', 'near limit'],
    ['rejected', 'danger', 'rate limited'],
  ] as const)('renders status %s with the %s tone', (status, tone, markText) => {
    const items = toItems([
      makeMsg('rate_limit_event', {
        rate_limit_info: {
          status,
          rateLimitType: 'five_hour',
          utilization: 84,
        },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const mark = container.querySelector(`.turn-tail-${tone}`)
    expect(mark).toBeTruthy()
    expect(mark?.textContent).toContain(markText)
    // Meta carries the mapped window label + utilization.
    const meta = container.querySelector('.turn-tail-text')
    expect(meta?.textContent).toContain('5-hour window')
    expect(meta?.textContent).toContain('84% used')
  })

  it('shows "blocked until" copy for rejected with resetsAt, "resets" otherwise', () => {
    const rejected = toItems([
      makeMsg('rate_limit_event', {
        rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1755900000 },
      }),
    ])
    const { container, rerender } = render(<MessageList items={rejected} />)
    expect(container.querySelector('.turn-tail-danger')).toBeTruthy()
    expect(container.querySelector('.turn-tail-text')?.textContent).toContain('blocked until')

    const warning = toItems([
      makeMsg('rate_limit_event', {
        rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day_opus', resetsAt: 1755900000 },
      }),
    ])
    rerender(<MessageList items={warning} />)
    expect(container.querySelector('.turn-tail-warn')).toBeTruthy()
    expect(container.querySelector('.turn-tail-text')?.textContent).toContain('resets')
  })

  it('surfaces unknown rateLimitType values via the raw string', () => {
    const items = toItems([
      makeMsg('rate_limit_event', {
        rate_limit_info: { status: 'allowed', rateLimitType: 'some_new_window' },
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    expect(container.querySelector('.turn-tail-ok')).toBeTruthy()
    expect(container.querySelector('.turn-tail-text')?.textContent).toContain('some_new_window')
  })

  it('no longer falls into the bare-type fallback branch', () => {
    const items = toItems([
      makeMsg('rate_limit_event', { rate_limit_info: { status: 'allowed' } }),
    ])
    const { container } = render(<MessageList items={items} />)
    // The fallback renders `.msg.system` with the raw type string as header.
    expect(container.querySelector('.msg.system')).toBeNull()
    expect(container.querySelector('.turn-tail-ok')).toBeTruthy()
  })
})

describe('local_command_output rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('renders the command output body as a markdown card', () => {
    const items = toItems([
      makeMsg('system', { subtype: 'local_command_output', content: 'Total cost: **$0.02**' }),
    ])
    const { container } = render(<MessageList items={items} />)

    const card = container.querySelector('.tool-card-local-command')
    expect(card).toBeTruthy()
    expect(card?.textContent).toContain('Total cost')
    // Markdown rendered (bold survives as an element, not raw asterisks).
    expect(card?.querySelector('.local-command-output-body strong')).toBeTruthy()
  })

  it('renders nothing when the body is missing or not a string', () => {
    // Defensive branch: a future SDK shape change must not crash or render
    // an empty card shell.
    const noBody = toItems([makeMsg('system', { subtype: 'local_command_output' })])
    const { container, rerender } = render(<MessageList items={noBody} />)
    expect(container.querySelector('.tool-card-local-command')).toBeNull()

    const weirdBody = toItems([makeMsg('system', { subtype: 'local_command_output', content: { odd: true } })])
    rerender(<MessageList items={weirdBody} />)
    expect(container.querySelector('.tool-card-local-command')).toBeNull()
  })
})

describe('memory_recall rendering', () => {
  function memoryHoverText(el: Element): string {
    vi.useFakeTimers()
    try {
      fireEvent.pointerEnter(el)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      return document.querySelector('.hover-pop')?.textContent ?? ''
    } finally {
      vi.useRealTimers()
    }
  }
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('renders select-mode entries with content as basename + scope badge + markdown body', () => {
    const items = toItems([
      makeMsg('system', {
        subtype: 'memory_recall',
        mode: 'select',
        memories: [
          { path: '/home/u/.claude/projects/x/memory/prefs.md', scope: 'personal', content: 'Likes **dark** mode' },
        ],
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    const card = container.querySelector('.tool-card-memory-recall')
    expect(card).toBeTruthy()
    expect(card?.querySelector('.tool-card-title')?.textContent).toContain('Recalled from memory')
    expect(card?.textContent).toContain('selected files')
    const name = card?.querySelector('.memory-recall-name')
    expect(name?.textContent).toBe('prefs.md')
    // Full path available on hover.
    const entry = card?.querySelector<HTMLElement>('.memory-recall-entry')
    expect(entry).toBeTruthy()
    expect(entry!.getAttribute('title')).toBeNull()
    expect(memoryHoverText(entry!)).toBe('/home/u/.claude/projects/x/memory/prefs.md')
    expect(card?.querySelector('.memory-recall-scope')?.textContent).toBe('personal')
    expect(card?.querySelector('.memory-recall-body strong')).toBeTruthy()
  })

  it('renders select-mode path-only entries as basename-only (no fetch, no body)', () => {
    const items = toItems([
      makeMsg('system', {
        subtype: 'memory_recall',
        mode: 'select',
        memories: [{ path: 'C:\\mem\\coding-style.md', scope: 'personal' }],
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    const card = container.querySelector('.tool-card-memory-recall')
    expect(card).toBeTruthy()
    expect(card?.querySelectorAll('.memory-recall-entry')).toHaveLength(1)
    expect(card?.querySelector('.memory-recall-name')?.textContent).toBe('coding-style.md')
    // Path-only entries have no body element.
    expect(card?.querySelector('.memory-recall-body')).toBeNull()
    // Windows backslash path kept whole in the hover card.
    expect(card?.querySelector('.memory-recall-entry')?.getAttribute('title')).toBeNull()
    expect(memoryHoverText(card!.querySelector('.memory-recall-entry')!)).toBe('C:\\mem\\coding-style.md')
  })

  it('renders the synthesize-mode sentinel as a synthesized card, never as a path', () => {
    const items = toItems([
      makeMsg('system', {
        subtype: 'memory_recall',
        mode: 'synthesize',
        memories: [
          { path: '<synthesis:/home/u/.claude/projects/x/memory>', scope: 'personal', content: 'Distilled memory paragraph.' },
        ],
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    const card = container.querySelector('.tool-card-memory-recall')
    expect(card).toBeTruthy()
    expect(card?.textContent).toContain('synthesized')
    const entry = card?.querySelector('.memory-recall-entry--synthesis')
    expect(entry).toBeTruthy()
    expect(entry?.querySelector('.memory-recall-name')?.textContent).toBe('Synthesized summary')
    // The sentinel path itself must never be shown as a name/title.
    expect(entry?.getAttribute('title')).toBeNull()
    // Source dir shown as muted line; body markdown rendered.
    expect(entry?.querySelector('.memory-recall-source')?.textContent).toContain(
      '/home/u/.claude/projects/x/memory',
    )
    expect(entry?.querySelector('.memory-recall-body')?.textContent).toContain('Distilled memory paragraph.')
  })

  it('renders organization-scope https URLs as the hostname', () => {
    const items = toItems([
      makeMsg('system', {
        subtype: 'memory_recall',
        mode: 'select',
        memories: [
          { path: 'https://mem.example.com/org/notes.md', scope: 'organization', content: 'Org memory body' },
        ],
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    const card = container.querySelector('.tool-card-memory-recall')
    expect(card?.querySelector('.memory-recall-name')?.textContent).toBe('mem.example.com')
    expect(card?.querySelector('.memory-recall-scope--organization')?.textContent).toBe('organization')
    expect(card?.querySelector('.memory-recall-body')?.textContent).toContain('Org memory body')
  })

  it('folds entries beyond 4 rows behind a footer toggle and expands on click', async () => {
    const memories = Array.from({ length: 7 }, (_, i) => ({ path: `/mem/file-${i}.md`, scope: 'personal' as const }))
    const items = toItems([makeMsg('system', { subtype: 'memory_recall', mode: 'select', memories })])
    const { container } = render(<MessageList items={items} />)
    const card = container.querySelector('.tool-card-memory-recall')
    // A folded recall mounts only the four visible rows, never the hidden tail.
    expect(card?.querySelectorAll('.memory-recall-entry')).toHaveLength(4)
    const toggle = card?.querySelector('.memory-recall-more')
    expect(toggle?.textContent).toBe('Show all 7')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    // The disclosure control points at the fold's content box.
    const controls = toggle?.getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    expect(container.querySelector(`[id="${controls}"]`)).not.toBeNull()
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(card?.querySelectorAll('.memory-recall-entry')).toHaveLength(7)
    expect(toggle?.textContent).toBe('Show fewer')
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(toggle?.textContent).toBe('Show all 7')
    // The settled close drops the tail again (TurnChangesCard's contract).
    expect(card?.querySelectorAll('.memory-recall-entry')).toHaveLength(4)
  })

  it('renders a header-only card for missing/empty memories (defensive)', () => {
    const noMemories = toItems([makeMsg('system', { subtype: 'memory_recall', mode: 'select' })])
    const { container, rerender } = render(<MessageList items={noMemories} />)
    expect(container.querySelector('.tool-card-memory-recall')).toBeTruthy()
    expect(container.querySelector('.memory-recall-list')).toBeNull()

    const emptyMemories = toItems([
      makeMsg('system', { subtype: 'memory_recall', mode: 'select', memories: [] }),
    ])
    rerender(<MessageList items={emptyMemories} />)
    expect(container.querySelector('.memory-recall-list')).toBeNull()
  })

  it('does not fall into the generic system fallback branch', () => {
    const items = toItems([
      makeMsg('system', { subtype: 'memory_recall', mode: 'select', memories: [{ path: '/m/a.md', scope: 'personal' }] }),
    ])
    const { container } = render(<MessageList items={items} />)
    expect(container.querySelector('.msg.system')).toBeNull()
    expect(container.querySelector('.tool-card-memory-recall')).toBeTruthy()
  })
})

describe('file-path click-to-copy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Stub writeText so useCopy's success path fires — without a clipboard the
    // copy silently no-ops (neither navigator.clipboard nor execCommand exists
    // in a bare test DOM).
    //
    // defineProperty, not Object.assign: happy-dom exposes
    // `navigator.clipboard` as a getter-only accessor on Navigator.prototype,
    // so assigning through it throws ("has only a getter"). defineProperty
    // installs an own property that shadows the accessor and works in both
    // happy-dom and jsdom.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
      writable: true,
    })
  })

  it('clicking a Read tool filepath title copies the cwd-resolved absolute path', () => {
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [{ type: 'tool_use', id: 'rd-1', name: 'Read', input: { file_path: 'src/components/Foo.tsx' } }] },
      }),
    ])
    const { container } = render(<MessageList items={items} cwd="/home/me/proj" />)

    const filepathBtn = container.querySelector('.tool-card-filepath') as HTMLButtonElement
    expect(filepathBtn).toBeTruthy()
    // Hover title previews the absolute path that will be copied.
    expect(filepathBtn.getAttribute('title')).toContain('/home/me/proj/src/components/Foo.tsx')

    fireEvent.click(filepathBtn)

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/home/me/proj/src/components/Foo.tsx')
  })

  it('folds the Grep scope path into the card subtitle', () => {
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [{ type: 'tool_use', id: 'gp-1', name: 'Grep', input: { pattern: 'foo', path: 'src/utils' } }] },
      }),
    ])
    const { container } = render(<MessageList items={items} cwd="/home/me/proj" />)

    const sub = container.querySelector('.tool-card-grep .tool-card-subtitle')
    expect(sub?.textContent).toContain('src/utils')
  })

  it('returns the raw path when no cwd is in scope', () => {
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [{ type: 'tool_use', id: 'rd-2', name: 'Read', input: { file_path: 'src/Foo.tsx' } }] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)

    const filepathBtn = container.querySelector('.tool-card-filepath') as HTMLButtonElement
    fireEvent.click(filepathBtn)

    // No cwd → can't fabricate a parent, copy the raw path as-is.
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('src/Foo.tsx')
  })
})

describe('diff search highlighting', () => {
  it('counts + highlights the active search match inside an Edit diff body', () => {
    // Assistant message: text (no "foo") + an Edit whose del/add lines contain
    // "foo". The active match (index 0) is the del line "foo"; the add line
    // "foobar" is a non-active yellow match.
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [
          { type: 'text', text: 'hello world' },
          { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: 'a.ts', old_string: 'foo', new_string: 'foobar' } },
        ] },
      }),
    ])
    const { container } = render(
      <MessageList
        items={items}
        searchQuery="foo"
        searchActiveMsgIdx={0}
        searchActiveMatchInItem={0}
      />,
    )

    // The del line "foo" holds the active (0th) match.
    const activeMark = container.querySelector('mark.search-hl-active')
    expect(activeMark).toBeTruthy()
    expect(activeMark?.textContent).toContain('foo')

    // Both del ("foo") and add ("foobar") carry a yellow mark.
    const allMarks = container.querySelectorAll('mark.search-hl')
    expect(allMarks.length).toBeGreaterThanOrEqual(2)
  })

  it('highlights matches even for files with an unregistered language', () => {
    // .txt has no registered lowlight language → detectLangSafe returns null.
    // DiffLine must still reach highlightLineHast's plain-text mark path.
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [
          { type: 'tool_use', id: 'tu-2', name: 'Edit', input: { file_path: 'notes.txt', old_string: 'foo', new_string: 'foobar' } },
        ] },
      }),
    ])
    const { container } = render(
      <MessageList items={items} searchQuery="foo" searchActiveMsgIdx={0} searchActiveMatchInItem={0} />,
    )
    expect(container.querySelectorAll('mark.search-hl').length).toBeGreaterThanOrEqual(1)
    expect(container.querySelector('mark.search-hl-active')).toBeTruthy()
  })
})

describe('split-item search routing', () => {
  // A mixed assistant message renders as run rows sharing one itemIndex; the
  // active ordinal must light exactly ONE run (routeSplitItemOrdinal rebases
  // the whole-message ordinal into the run's local space).
  const mixed = (content: unknown[]) => toItems([
    makeMsg('assistant', { uuid: 'mx', message: { content } }),
  ])
  const edit = (id: string, old: string, nu: string) => ({
    type: 'tool_use', id, name: 'Edit', input: { file_path: 'a.ts', old_string: old, new_string: nu },
  })

  it('a text-run hit activates the text row, not the tool group', () => {
    const items = mixed([
      { type: 'text', text: 'foo intro' },
      edit('e1', 'bar', 'baz'),
    ])
    const { container } = render(
      <MessageList
        items={items}
        toolStatus={new Map([['e1', 'success']])}
        searchQuery="foo"
        searchActiveMsgIdx={0}
        searchActiveMatchInItem={0}
      />,
    )
    const active = container.querySelector('mark.search-hl-active')
    expect(active).toBeTruthy()
    expect(active?.closest('.tool-group-card')).toBeNull()
    // The group carries no foo match — it stays folded.
    expect(container.querySelector('.tool-group-card')?.getAttribute('data-state')).toBe('closed')
  })

  it('a diff hit activates the tool group with the run-local ordinal', () => {
    const items = mixed([
      { type: 'text', text: 'foo intro' },
      edit('e1', 'foo', 'foobar'),
    ])
    // Whole space: text 1 + diff 2. Ordinal 1 = the del line, run-local 0.
    const { container } = render(
      <MessageList items={items} searchQuery="foo" searchActiveMsgIdx={0} searchActiveMatchInItem={1} />,
    )
    const active = container.querySelector('mark.search-hl-active')
    expect(active).toBeTruthy()
    expect(active?.closest('.tool-group-card')).toBeTruthy()
    expect(active?.textContent).toContain('foo')
    // Exactly one active mark — the text run's passive foo is NOT active.
    expect(container.querySelectorAll('mark.search-hl-active').length).toBe(1)
  })

  it('a consumed-result hit routes into the tool run result body', () => {
    const items = mixed([
      { type: 'text', text: 'intro' },
      edit('e1', 'bar', 'baz'),
    ])
    const toolResults = new Map([['e1', { content: 'foo result', isError: false }]])
    // Own segments carry no foo; ordinal 0 is the result's first match.
    const { container } = render(
      <MessageList
        items={items}
        toolResults={toolResults}
        searchQuery="foo"
        searchActiveMsgIdx={0}
        searchActiveMatchInItem={0}
      />,
    )
    const active = container.querySelector('mark.search-hl-active')
    expect(active).toBeTruthy()
    expect(active?.closest('.tool-group-card')).toBeTruthy()
    expect(active?.textContent).toContain('foo')
  })

  it('two groups sharing the split itemIndex: only the owning group activates', () => {
    const items = mixed([
      edit('e1', 'foo', 'x'),
      { type: 'text', text: 'mid' },
      edit('e2', 'foo', 'y'),
    ])
    const { container } = render(
      <MessageList items={items} searchQuery="foo" searchActiveMsgIdx={0} searchActiveMatchInItem={0} />,
    )
    const groups = container.querySelectorAll('.tool-group-card')
    expect(groups.length).toBe(2)
    const active = container.querySelector('mark.search-hl-active')
    expect(active).toBeTruthy()
    expect(active?.closest('.tool-group-card')).toBe(groups[0])
    expect(container.querySelectorAll('mark.search-hl-active').length).toBe(1)
  })

  it('stamps the shared message uuid on every split run (discard/rewind anchors)', () => {
    const items = mixed([
      { type: 'text', text: 'intro' },
      edit('e1', 'bar', 'baz'),
    ])
    const { container } = render(<MessageList items={items} />)
    const r0 = container.querySelector('[data-message-id="item-0:r0"]')
    const r1 = container.querySelector('[data-message-id="item-0:r1"]')
    expect(r0).toBeTruthy()
    expect(r1).toBeTruthy()
    // Row ids differ; the uuid attribute is the shared anchor key.
    expect(r0!.getAttribute('data-message-uuid')).toBe('mx')
    expect(r1!.getAttribute('data-message-uuid')).toBe('mx')
  })
})

describe('attachment search highlighting', () => {
  it('renders an attachment-only hit and activates its chip', () => {
    const msg = makeMsg('user', {
      parent_tool_use_id: null,
      message: { content: [{ type: 'file', attachment: { id: 'upload-1', name: 'report.pdf', size: 42 } }] },
    })
    const items = [{ id: 'file-1', msg, plainText: null, isCompactSummary: false, hiddenByDefault: false }] as TranscriptItem[]
    const { container } = render(
      <MessageList items={items} searchQuery="report" searchActiveMsgIdx={0} searchActiveMatchInItem={0} />,
    )
    expect(container.querySelector('.msg-file-chip mark.search-hl-active')?.textContent).toBe('report')
  })
})

describe('worktree markers', () => {
  it('renders EnterWorktree as a lightweight marker with the worktree name', () => {
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [
          { type: 'tool_use', id: 'wt-1', name: 'EnterWorktree', input: { name: 'feature-auth' } },
        ] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    const marker = container.querySelector('.worktree-marker')
    expect(marker).toBeTruthy()
    expect(marker?.textContent).toContain('Entered worktree')
    expect(marker?.textContent).toContain('feature-auth')
    // NOT a generic tool card.
    expect(container.querySelector('.tool-card-unknown')).toBeNull()
  })

  it('renders ExitWorktree with the action', () => {
    const items = toItems([
      makeMsg('assistant', {
        message: { content: [
          { type: 'tool_use', id: 'wt-2', name: 'ExitWorktree', input: { action: 'keep' } },
        ] },
      }),
    ])
    const { container } = render(<MessageList items={items} />)
    const marker = container.querySelector('.worktree-marker')
    expect(marker).toBeTruthy()
    expect(marker?.textContent).toContain('Exited worktree')
    expect(marker?.textContent).toContain('kept on disk')
  })
})

describe('long user-message body fold', () => {
  // happy-dom has no layout: script scrollHeight for everything via a
  // prototype getter, SCOPED to this describe (installed/removed per test)
  // so the rest of the file keeps native zero-height semantics. The Virtuoso
  // scroller defines an instance-level scrollHeight that wins over the
  // prototype, so follow/pin logic below is unaffected while a fold test
  // runs. Set above/below FOLD_MAX_PX to script "tall" vs "fits".
  let mockScrollHeight = 0
  const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
  beforeEach(() => {
    mockScrollHeight = 0
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    })
  })
  afterEach(() => {
    if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
    else delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight
  })

  function userItems(text: string) {
    return toItems([makeMsg('user', { message: { content: [{ type: 'text', text }] } })])
  }

  // toItems() leaves plainText null, but the real store's toTranscriptItem
  // fills it via extractMessagePlainText — the documented search SSOT
  // (session-store/types.ts). Search-dependent fold tests need the real
  // pipeline or they'd assert against a field the product never has null
  // for a text-bearing user message.
  function userItemsWithText(text: string) {
    const msg = makeMsg('user', { message: { content: [{ type: 'text', text }] } })
    return [{ id: 'item-0', msg, plainText: extractMessagePlainText(msg), isCompactSummary: false, hiddenByDefault: false }] as TranscriptItem[]
  }

  it('force-opens when the query matches only the markdown-stripped view', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    // Raw source has "**" between "npm install" and "and", so a substring
    // probe over msg content misses; plainText strips the emphasis so the
    // counter AND the <mark>s both see the hit. The body must pin open or
    // the navigated-to mark stays clipped under the fold.
    const { container } = render(
      <MessageList items={userItemsWithText('run **npm install** and build')} searchQuery="npm install and" />,
    )
    expect(container.querySelector('.fold-clamped')).toBeNull()
    expect(container.querySelector('.fold-toggle')).toBeNull()
  })

  it('carries expansion across the optimistic→ack row re-key', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    const text = 'a very long message pasted while still sending'
    const before = [{
      id: 'pending-1',
      msg: makeMsg('user', { uuid: 'pending-1', message: { content: [{ type: 'text', text }] } }),
      plainText: text,
      isCompactSummary: false,
      hiddenByDefault: false,
      sending: true,
    }] as TranscriptItem[]
    // ackUserMessage re-keys placeholder → server uuid (reducer.ts), so the
    // row id — and the React/Virtuoso key — changes under the user.
    const after = [{
      id: 'server-uuid',
      msg: makeMsg('user', { uuid: 'server-uuid', message: { content: [{ type: 'text', text }] } }),
      plainText: text,
      isCompactSummary: false,
      hiddenByDefault: false,
    }] as TranscriptItem[]

    const { container, rerender } = render(<MessageList items={before} />)
    fireEvent.click(container.querySelector('.fold-toggle')!)
    expect(container.querySelector('.fold-toggle')!.textContent).toContain('Show less')

    rerender(<MessageList items={after} />)
    expect(container.querySelector('.fold-toggle')!.textContent).toContain('Show less')
    expect(container.querySelector('.fold-clamped')).toBeNull()
  })

  it('offers Show more on a real user message over the threshold and expands on click', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    const { container } = render(<MessageList items={userItems('a very long message')} />)
    const btn = container.querySelector('.fold-toggle') as HTMLElement
    expect(btn).toBeTruthy()
    expect(btn.textContent).toContain('Show more')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    // Clamp applied: the body content carries the clamped class.
    expect(container.querySelector('.fold-clamped')).toBeTruthy()

    fireEvent.click(btn)
    const open = container.querySelector('.fold-toggle') as HTMLElement
    expect(open.textContent).toContain('Show less')
    expect(open.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('.fold-clamped')).toBeNull()
  })

  it('keeps expansion after the row unmounts and remounts (state lifted to MessageList)', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    const items = userItems('a very long message')
    const { container, rerender } = render(<MessageList items={items} />)
    fireEvent.click(container.querySelector('.fold-toggle')!)

    // Row leaves the rendered set (Virtuoso window shift / filter) and comes
    // back — the per-row component is a fresh instance; only MessageList's
    // lifted Set can remember the expansion.
    rerender(<MessageList items={[]} />)
    rerender(<MessageList items={items} />)
    const btn = container.querySelector('.fold-toggle') as HTMLElement
    expect(btn.textContent).toContain('Show less')
    expect(container.querySelector('.fold-clamped')).toBeNull()
  })

  it('shows no toggle when the message fits under the threshold', () => {
    mockScrollHeight = FOLD_MAX_PX - 40
    const { container } = render(<MessageList items={userItems('short')} />)
    expect(container.querySelector('.fold-toggle')).toBeNull()
    expect(container.querySelector('.fold-clamped')).toBeNull()
    expect(container.querySelector('.msg.user')).toBeTruthy()
  })

  it('force-opens without a toggle when searchQuery matches this message', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    const { container } = render(
      <MessageList items={userItemsWithText('hello zebra world')} searchQuery="zebra" />,
    )
    // Search-hit override: never hide the <mark> the user navigated to.
    expect(container.querySelector('.fold-clamped')).toBeNull()
    expect(container.querySelector('.fold-toggle')).toBeNull()
  })

  it('force-opens when only an attachment name matches', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    const msg = makeMsg('user', {
      parent_tool_use_id: null,
      message: { content: [{ type: 'file', attachment: { id: 'upload-1', name: 'report.pdf', size: 42 } }] },
    })
    const items = [{ id: 'file-fold', msg, plainText: null, isCompactSummary: false, hiddenByDefault: false }] as TranscriptItem[]
    const { container } = render(<MessageList items={items} searchQuery="report" />)
    expect(container.querySelector('.fold-clamped')).toBeNull()
    expect(container.querySelector('.fold-toggle')).toBeNull()
    expect(container.querySelector('.msg-file-chip mark.search-hl')).toBeTruthy()
  })

  it('keeps folding when searchQuery does not match this message', () => {
    mockScrollHeight = FOLD_MAX_PX + 160
    const { container } = render(
      <MessageList items={userItemsWithText('hello world')} searchQuery="zebra" />,
    )
    expect(container.querySelector('.fold-toggle')).toBeTruthy()
    expect(container.querySelector('.fold-clamped')).toBeTruthy()
  })
})

describe('team delivery card fold', () => {
  // Scripted scrollHeight (same pattern as the user-body fold describe): tall
  // bodies overflow the line clamps, so FoldableBody applies its clamp and
  // offers the toggle. Installed per test; the Virtuoso scroller's own
  // instance scrollHeight still wins for follow/pin.
  let mockScrollHeight = 0
  const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
  beforeEach(() => {
    mockScrollHeight = 0
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    })
  })
  afterEach(() => {
    if (origScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight)
    else delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight
  })

  const batchRaw = [
    'Team batch (2 queued messages) [id:ab12cd34]:',
    '--- [1/2] ab12cd34 ---',
    'Team message from lead:\nAlpha keyword',
    '',
    '--- [2/2] ab12cd34 ---',
    'Team notice: teammate "worker" finished a turn.\nDone keyword',
  ].join('\n')

  function teamItems(content: string, kind: 'team-message' | 'team-notice' = 'team-message', from = 'lead') {
    return toItems([
      makeMsg('user', {
        uuid: 'team-1',
        origin: { kind, from },
        message: { content },
      }) as SdkMessage,
    ])
  }

  it('renders a coalesced batch collapsed and expands it from the header', () => {
    mockScrollHeight = 400
    const items = teamItems(batchRaw)
    const { container } = render(<MessageList items={items} />)
    const header = container.querySelector('.tool-card-header-toggle') as HTMLElement
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.team-batch-body')).toBeNull()
    expect(container.textContent).toContain('Team messages · 2')
    expect(container.textContent).toContain('lead, worker')

    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    const blocks = container.querySelectorAll('.team-batch-block')
    expect(blocks).toHaveLength(2)
    // Both bodies overflow the clamp under the scripted scrollHeight: each
    // block gets the compact FoldableBody clamp + its own toggle.
    expect(container.querySelectorAll('.fold-clamped')).toHaveLength(2)
    expect(container.querySelectorAll('.fold-toggle')).toHaveLength(2)
    expect(container.querySelectorAll('.fold-toggle-row-compact')).toHaveLength(2)
    // The notice boilerplate is not rendered (label names sender + kind).
    expect(container.textContent).not.toContain('finished a turn')
    // Notice cap (2 lines) is tighter than the message cap (4 lines).
    const [messageClamp, noticeClamp] = Array.from(
      container.querySelectorAll('.fold-content.fold-clamped'),
    ).map((el) => parseInt((el as HTMLElement).style.maxHeight, 10))
    expect(noticeClamp).toBeGreaterThan(0)
    expect(messageClamp).toBeGreaterThan(noticeClamp)

    // Per-block toggle expands only that block.
    fireEvent.click(container.querySelector('.fold-toggle')!)
    expect(container.querySelector('.fold-toggle')?.textContent).toContain('Show less')
    expect(container.querySelectorAll('.fold-clamped')).toHaveLength(1)

    // The header collapses the whole batch again.
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.team-batch-body')).toBeNull()
  })

  it('keeps the batch open across a row unmount/remount (state lifted to MessageList)', () => {
    mockScrollHeight = 400
    const items = teamItems(batchRaw)
    const { container, rerender } = render(<MessageList items={items} />)
    fireEvent.click(container.querySelector('.tool-card-header-toggle')!)
    expect(container.querySelector('.team-batch-body')).toBeTruthy()

    rerender(<MessageList items={[]} />)
    rerender(<MessageList items={items} />)
    const header = container.querySelector('.tool-card-header-toggle') as HTMLElement
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('.team-batch-body')).toBeTruthy()
  })

  it('clears team folds when the transcript identity changes', () => {
    mockScrollHeight = 400
    const items = teamItems(batchRaw)
    const { container, rerender } = render(
      <MessageList items={items} transcriptRevealKey="session-a" />,
    )
    fireEvent.click(container.querySelector('.tool-card-header-toggle')!)
    expect(container.querySelector('.team-batch-body')).toBeTruthy()

    rerender(<MessageList items={items} transcriptRevealKey="session-b" />)
    const header = container.querySelector('.tool-card-header-toggle') as HTMLElement
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.team-batch-body')).toBeNull()
  })

  it('opens a matching batch from search and force-opens the matched blocks', () => {
    mockScrollHeight = 400
    const items = teamItems(batchRaw)
    const { container } = render(<MessageList items={items} searchQuery="keyword" />)
    // No header click: the matching query opens the collapsed batch itself.
    expect(container.querySelector('.team-batch-body')).toBeTruthy()
    const blocks = Array.from(container.querySelectorAll('.team-batch-block'))
    expect(blocks).toHaveLength(2)
    for (const block of blocks) {
      expect(block.querySelector('.fold-clamped')).toBeNull()
      expect(block.querySelector('.fold-toggle')).toBeNull()
      expect(block.querySelectorAll('mark')).toHaveLength(1)
    }
  })

  it('opens a batch on a prefix-only hit but keeps the block clamps (no hidden marks)', () => {
    mockScrollHeight = 400
    const items = teamItems(batchRaw)
    // "lead" matches block 1's sender prefix only (the label is not markdown),
    // so the batch opens to show the label but neither body paints a mark —
    // both keep their clamps and toggles.
    const { container } = render(<MessageList items={items} searchQuery="lead" />)
    expect(container.querySelector('.team-batch-body')).toBeTruthy()
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(2)
    expect(container.querySelectorAll('mark')).toHaveLength(0)
    expect(container.querySelectorAll('.fold-clamped')).toHaveLength(2)
    expect(container.querySelectorAll('.fold-toggle')).toHaveLength(2)
  })

  it('lets the user collapse a search-opened batch from its header', () => {
    mockScrollHeight = 400
    const items = teamItems(batchRaw)
    const { container } = render(<MessageList items={items} searchQuery="keyword" />)
    const header = container.querySelector('.tool-card-header-toggle') as HTMLElement
    expect(header.getAttribute('aria-expanded')).toBe('true')
    // Explicit user choice overrides the search force-open (tri-state Map).
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.team-batch-body')).toBeNull()
    // Clicking again re-opens it; force-open returns when the choice is gone.
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('.team-batch-body')).toBeTruthy()
  })

  it('clamps a single team message card and keeps its expansion across remounts', () => {
    mockScrollHeight = 400
    const items = teamItems('Team message from worker:\nA long teammate report', 'team-message', 'worker')
    const { container, rerender } = render(<MessageList items={items} />)
    expect(container.querySelector('.tool-card-title')?.textContent).toBe('Team message from worker')
    expect(container.querySelector('.fold-clamped')).toBeTruthy()
    const toggle = container.querySelector('.fold-toggle') as HTMLElement
    expect(toggle.textContent).toContain('Show more')
    fireEvent.click(toggle)
    expect(container.querySelector('.fold-toggle')?.textContent).toContain('Show less')
    expect(container.querySelector('.fold-clamped')).toBeNull()

    rerender(<MessageList items={[]} />)
    rerender(<MessageList items={items} />)
    expect(container.querySelector('.fold-toggle')?.textContent).toContain('Show less')
    expect(container.querySelector('.fold-clamped')).toBeNull()
  })
})

describe('shouldArmEnterAnimation', () => {
  it('requires replayReady and a positive delta', () => {
    expect(shouldArmEnterAnimation(false, 1, 1, 4)).toBe(false)
    expect(shouldArmEnterAnimation(true, 0, 1, 4)).toBe(false)
    expect(shouldArmEnterAnimation(true, -3, 1, 4)).toBe(false)
  })

  it('arms every incremental tail arrival regardless of batch size', () => {
    expect(shouldArmEnterAnimation(true, 1, 1, 4)).toBe(true)
    expect(shouldArmEnterAnimation(true, 6, 1, 4)).toBe(true)
    expect(shouldArmEnterAnimation(true, 50, 1, 4)).toBe(true)
  })

  it('caps fresh-mount bulk loads at maxBatch', () => {
    expect(shouldArmEnterAnimation(true, 4, 0, 4)).toBe(true)
    expect(shouldArmEnterAnimation(true, 5, 0, 4)).toBe(false)
    expect(shouldArmEnterAnimation(true, 50, 0, 4)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// tasklist snapshot integration (TaskInfoProvider merge)
// ---------------------------------------------------------------------------

describe('MessageList — tasklist snapshot integration', () => {
  it('TaskMutationView resolves the subject from the server snapshot while the create is out of window', () => {
    // Items contain only a TaskUpdate tool_use — the matching TaskCreate is
    // outside the retained window. Without the snapshot the heading would fall
    // back to `Task #9`; with the snapshot the heading shows the real subject.
    const msgs = [
      makeMsg('assistant', {
        message: {
          content: [
            { type: 'tool_use', id: 'tu-1', name: 'TaskUpdate', input: { taskId: '9', status: 'in_progress' } },
          ],
        },
      }),
      makeMsg('user', {
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'Updated task #9 status' },
          ],
        },
      }),
    ] as SdkMessage[]
    const items = toItems(msgs)
    const tasklist = {
      rev: 2,
      tasks: [{ id: '9', subject: 'Snapshot subject', status: 'in_progress' as const, stale: false }],
    }
    const { container } = render(<MessageList items={items} tasklist={tasklist} />)
    const title = container.querySelector('.tool-card-title')
    expect(title?.textContent).toBe('Snapshot subject')
  })
})

describe('MessageList — rangeChanged → loadOlder trigger', () => {
  // The P0 defect this locks: the trigger was guarded on `sessionId == null`,
  // but the MAIN transcript passes a sessionId (and a working loadOlder), so
  // scroll-up history loading was dead end-to-end. The guard must key on the
  // subview discriminators (`parentToolUseIdFilter` / `subagent`) instead.
  const OLDEST_SEQ = 100

  function renderList(props: Partial<Parameters<typeof MessageList>[0]> = {}) {
    const loadOlder = vi.fn(async () => 2)
    const items = toItems([
      makeMsg('user', { uuid: 'm-0', message: { content: [{ type: 'text', text: 'hello' }] } }),
      makeMsg('assistant', { uuid: 'a-0', message: { content: [{ type: 'text', text: 'hi' }] } }),
    ] as SdkMessage[])
    render(
      <MessageList
        items={items}
        loadOlder={loadOlder}
        hasOlder
        oldestSeq={OLDEST_SEQ}
        {...props}
      />,
    )
    return { loadOlder }
  }

  /** rangeChanged reports OFFSET space; on the first build the anchor seeds
   *  from oldestSeq, so startIndex === OLDEST_SEQ means "window top reached". */
  function fireRangeAtWindowTop() {
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: OLDEST_SEQ, endIndex: OLDEST_SEQ + 1 })
    })
  }

  it('main transcript (no subview discriminators): fires loadOlder at the window top', () => {
    const { loadOlder } = renderList()
    fireRangeAtWindowTop()
    expect(loadOlder).toHaveBeenCalledTimes(1)
  })

  it('subagent drill-in (parentToolUseIdFilter set): never fires loadOlder', () => {
    const { loadOlder } = renderList({ parentToolUseIdFilter: 'tool-1' })
    fireRangeAtWindowTop()
    expect(loadOlder).not.toHaveBeenCalled()
  })

  it('subagent view (subagent set, no filter): never fires loadOlder', () => {
    const { loadOlder } = renderList({ subagent: subagentRecord('tool-1') })
    fireRangeAtWindowTop()
    expect(loadOlder).not.toHaveBeenCalled()
  })

  it('main transcript far from the window top: does not fire (threshold guard)', () => {
    const { loadOlder } = renderList()
    act(() => {
      virtuosoMockState.rangeChanged?.({ startIndex: OLDEST_SEQ + 50, endIndex: OLDEST_SEQ + 51 })
    })
    expect(loadOlder).not.toHaveBeenCalled()
  })
})

describe('re-show ownership lifecycle', () => {
  const items = () => toItems([
    makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'answer' }] } }),
  ])

  function mockVisibleRows(container: HTMLElement) {
    const messages = container.querySelector('.chat-messages') as HTMLElement
    Object.defineProperty(messages, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: 600, left: 0, right: 600, height: 600, width: 600 }),
    })
    container.querySelectorAll<HTMLElement>('.virtuoso-item-wrapper').forEach((row, index) => {
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ top: index * 100, bottom: index * 100 + 80, left: 0, right: 600, height: 80, width: 600 }),
      })
    })
  }

  it('defers re-show WAAPI until the initial reveal has closed', () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(
        <MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible />,
      )
      act(() => { vi.advanceTimersByTime(100) })
      expect(container.querySelector('.chat-messages-reveal')).not.toBeNull()
      mockVisibleRows(container)
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')
      rerender(<MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible={false} />)
      rerender(<MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible />)
      act(() => { vi.advanceTimersByTime(100) })
      expect(animate).not.toHaveBeenCalled()

      act(() => { vi.advanceTimersByTime(1500) })
      expect(container.querySelector('.chat-messages-reveal')).toBeNull()
      act(() => { vi.advanceTimersByTime(100) })
      expect(animate).toHaveBeenCalled()
      animate.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('defers re-show WAAPI while the initial reveal is still pending', () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(
        <MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible />,
      )
      rerender(<MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible={false} />)
      rerender(<MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible />)
      mockVisibleRows(container)
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')
      act(() => { vi.advanceTimersByTime(100) })
      expect(animate).not.toHaveBeenCalled()

      act(() => { vi.advanceTimersByTime(1500) })
      act(() => { vi.advanceTimersByTime(100) })
      expect(animate).toHaveBeenCalled()
      animate.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('records a hidden transcript-key change for the eventual show', () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(
        <MessageList items={items()} transcriptRevealKey="s1" replayReady panelVisible={false} />,
      )
      rerender(<MessageList items={items()} transcriptRevealKey="s2" replayReady panelVisible={false} />)
      act(() => { vi.advanceTimersByTime(1500) })
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')
      rerender(<MessageList items={items()} transcriptRevealKey="s2" replayReady panelVisible />)
      act(() => { vi.advanceTimersByTime(1500) })
      mockVisibleRows(container)
      act(() => { vi.advanceTimersByTime(100) })
      expect(animate).toHaveBeenCalled()
      animate.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels already-created re-show animations on re-hide', () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(<MessageList items={items()} panelVisible />)
      rerender(<MessageList items={items()} panelVisible={false} />)
      rerender(<MessageList items={items()} panelVisible />)
      mockVisibleRows(container)
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')
      act(() => { vi.advanceTimersByTime(50) })
      expect(animate).toHaveBeenCalled()
      const cancel = vi.spyOn(Animation.prototype, 'cancel')
      rerender(<MessageList items={items()} panelVisible={false} />)
      expect(cancel).toHaveBeenCalled()
      animate.mockRestore()
      cancel.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps an optimistic tail and its ack settled during the re-show sweep', () => {
    vi.useFakeTimers()
    try {
      const optimistic: TranscriptItem = {
        id: 'optimistic:abc',
        msg: makeMsg('user', { uuid: 'optimistic:abc', message: { content: [{ type: 'text', text: 'hello' }] } }),
        plainText: 'hello', isCompactSummary: false, hiddenByDefault: false, sending: true, receivedAt: Date.now(),
      }
      const server: TranscriptItem = {
        ...optimistic,
        id: 'server-uuid-1',
        msg: makeMsg('user', { uuid: 'server-uuid-1', message: { content: [{ type: 'text', text: 'hello' }] } }),
        sending: false,
        optimisticSourceId: 'optimistic:abc',
      }
      const second: TranscriptItem = {
        ...optimistic,
        id: 'optimistic:def',
        msg: makeMsg('user', { uuid: 'optimistic:def', message: { content: [{ type: 'text', text: 'second' }] } }),
      }
      const secondServer: TranscriptItem = { ...second, id: 'server-uuid-2', sending: false, optimisticSourceId: 'optimistic:def' }
      const history = items()[0]
      const { container, rerender } = render(<MessageList items={[history, optimistic, second]} panelVisible />)
      rerender(<MessageList items={[history, optimistic, second]} panelVisible={false} />)
      rerender(<MessageList items={[history, optimistic, second]} panelVisible />)
      mockVisibleRows(container)
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')

      rerender(<MessageList items={[history, server, second]} panelVisible />)
      mockVisibleRows(container)
      act(() => { vi.advanceTimersByTime(50) })
      expect(animate).toHaveBeenCalledTimes(1)
      expect((animate.mock.instances[0] as unknown as HTMLElement).getAttribute('data-message-id')).toBe(history.id)

      rerender(<MessageList items={[history, server, secondServer]} panelVisible />)
      mockVisibleRows(container)
      act(() => { vi.advanceTimersByTime(50) })
      expect(animate).toHaveBeenCalledTimes(1)
      animate.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears previous epoch dedup markers even without a hidden commit', () => {
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(<MessageList items={items()} showEpoch={1} panelVisible />)
      rerender(<MessageList items={items()} showEpoch={1} panelVisible={false} />)
      rerender(<MessageList items={items()} showEpoch={2} panelVisible />)
      mockVisibleRows(container)
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')
      act(() => { vi.advanceTimersByTime(50) })
      expect(animate).toHaveBeenCalledTimes(1)

      rerender(<MessageList items={items()} showEpoch={3} panelVisible />)
      mockVisibleRows(container)
      act(() => { vi.advanceTimersByTime(50) })
      expect(animate).toHaveBeenCalledTimes(2)
      animate.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks an old epoch rAF from animating new epoch DOM', () => {
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    const callbacks = new Map<number, FrameRequestCallback>()
    let nextId = 1
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextId++
      callbacks.set(id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { callbacks.delete(id) })
    try {
      const { container, rerender } = render(<MessageList items={items()} showEpoch={1} panelVisible />)
      rerender(<MessageList items={items()} showEpoch={1} panelVisible={false} />)
      rerender(<MessageList items={items()} showEpoch={2} panelVisible />)
      mockVisibleRows(container)
      const oldTick = [...callbacks.values()].find((callback) => callback.toString().includes('state.animatedIds'))
      if (!oldTick) throw new Error('Re-show tick was not scheduled')
      rerender(<MessageList items={items()} showEpoch={3} panelVisible />)
      mockVisibleRows(container)
      const animate = vi.spyOn(HTMLElement.prototype, 'animate')

      oldTick(performance.now())

      expect(animate).not.toHaveBeenCalled()
      animate.mockRestore()
    } finally {
      globalThis.requestAnimationFrame = originalRaf
      globalThis.cancelAnimationFrame = originalCancelRaf
    }
  })

  it('drains ready and finished before cancelling re-show animations', () => {
    vi.useFakeTimers()
    let animate: { mockRestore: () => void } | undefined
    try {
      const { container, rerender } = render(<MessageList items={items()} panelVisible />)
      rerender(<MessageList items={items()} panelVisible={false} />)
      rerender(<MessageList items={items()} panelVisible />)
      mockVisibleRows(container)
      const animation = {
        ready: { catch: vi.fn() },
        finished: { catch: vi.fn() },
        cancel: vi.fn(),
        addEventListener: vi.fn(),
      }
      animate = vi.spyOn(HTMLElement.prototype, 'animate').mockReturnValue(animation as unknown as Animation)
      act(() => { vi.advanceTimersByTime(50) })
      rerender(<MessageList items={items()} panelVisible={false} />)

      expect(animation.ready.catch).toHaveBeenCalled()
      expect(animation.finished.catch).toHaveBeenCalled()
      expect(animation.cancel).toHaveBeenCalled()
    } finally {
      animate?.mockRestore()
      vi.useRealTimers()
    }
  })
})

// ── Keep-alive: collapsed (display:none) scroller contract ──────────────
// A panel hidden in the keep-alive cache presents clientHeight 0 (layout
// collapsed; the browser preserves scrollTop across the hide and restores
// it on show — verified in-app). While collapsed, the scroll machinery
// must make NO writes and flip NO state: every distance reads 0 ("at the
// bottom"), which the follow-mode calculus would misread.
describe('collapsed scroller (keep-alive hidden panel)', () => {
  it('hide-flip of an AWAY panel writes no scrollTop and keeps follow off', () => {
    const { container } = render(
      <MessageList items={toItems([
        makeMsg('user', { uuid: 'u-1', message: { content: [{ type: 'text', text: 'q' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'long answer' }] } }),
      ])} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    virtuosoMockState.scrollHeight = 2000
    virtuosoMockState.clientHeight = 600
    scrollUpFromBottom(container)
    expect(followingOf(container)).toBe('false')

    vi.mocked(Element.prototype.scrollTo).mockClear()
    // Visible-state RO pass first: arms the viewport observer's lastHeight
    // baseline (the mock attaches the observer while the state is still
    // 0×0, so a hide-flip without this pass reads as "no change" and never
    // reaches the shrink-backstop). This mirrors the real browser, where
    // the observer attached while the panel was visible at full height.
    act(() => { fireResize(scroller) })
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled()

    // Hide: geometry collapses (display:none). Post-guard, this passes
    // because syncBottomGeometry returns early on clientHeight === 0
    // before any state flip. Pre-guard (the regression this pins), it
    // passed only incidentally — the disable-now branch's second
    // setBottomState(false) override — so a future edit to that branch
    // must not silently reintroduce writes-while-collapsed.
    virtuosoMockState.scrollHeight = 0
    virtuosoMockState.clientHeight = 0
    act(() => { fireResize(scroller) })
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled()
    expect(virtuosoMockState.scrollTop).toBe(0) // untouched by the hide-flip
    expect(followingOf(container)).toBe('false')

    // Show: geometry returns (browser restored scrollTop in the real app;
    // the mock keeps its value).
    virtuosoMockState.scrollHeight = 2000
    virtuosoMockState.clientHeight = 600
    act(() => { fireResize(scroller) })
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled()
    expect(followingOf(container)).toBe('false')
  })

  it('a FOLLOWING panel hidden mid-stream makes no scroll write and re-pins to the grown bottom on show', () => {
    const { container } = render(
      <MessageList items={toItems([
        makeMsg('user', { uuid: 'u-1', message: { content: [{ type: 'text', text: 'q' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'answer' }] } }),
      ])} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    // Parked at the bottom, following.
    virtuosoMockState.scrollHeight = 2000
    virtuosoMockState.clientHeight = 600
    virtuosoMockState.scrollTop = 1400
    expect(followingOf(container)).toBe('true')

    // Visible-state RO pass (arms lastHeight, mirrors the real browser).
    act(() => { fireResize(scroller) })
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled()

    // Hidden while content streams in below. Pre-guard, the hide-flip's
    // shrink-backstop fires scrollTo(top: 0) on the collapsed scroller —
    // a write while collapsed, which this mock surfaces as a permanent
    // scrollTop property hijack (the follow-invariant pin on show then
    // can't land). Post-guard, no write happens while hidden.
    virtuosoMockState.scrollHeight = 0
    virtuosoMockState.clientHeight = 0
    act(() => { fireResize(scroller) })
    expect(Element.prototype.scrollTo).not.toHaveBeenCalled()

    // Show with the content that grew while hidden.
    virtuosoMockState.scrollHeight = 3000
    virtuosoMockState.clientHeight = 600
    act(() => { fireResize(scroller) })

    // Follow invariant re-pins to the REAL bottom on show (pinToBottom
    // writes scrollTop directly, not via scrollTo).
    expect(virtuosoMockState.scrollTop).toBe(3000)
    expect(followingOf(container)).toBe('true')
  })

  it('hide-flip of a FOLLOWING panel: the item-list RO makes no write on the collapsed box', () => {
    // The item-list observer reads contentHeightOf = scrollHeight − spacer.
    // On the hide-flip scrollHeight reads 0, so the delta reads as a huge
    // "shrink" (2000 → 0 here, with no spacer rendered — a spacer's surviving
    // style height would only amplify it) that used to fire the instant
    // re-pin with scrollTop = scrollHeight = 0 on the hidden element —
    // violating the collapsed-scroller stand-down the scroller-RO guard two
    // tests up already follows.
    const { container } = render(
      <MessageList items={toItems([
        makeMsg('user', { uuid: 'u-1', message: { content: [{ type: 'text', text: 'q' }] } }),
        makeMsg('assistant', { uuid: 'a-1', message: { content: [{ type: 'text', text: 'answer' }] } }),
      ])} />,
    )
    const scroller = container.querySelector('[data-testid="virtuoso-mock"]') as HTMLElement
    const itemList = scroller.querySelector('[data-testid="virtuoso-item-list"]') as HTMLElement
    // Parked at the bottom, following.
    virtuosoMockState.scrollHeight = 2000
    virtuosoMockState.clientHeight = 600
    virtuosoMockState.scrollTop = 1400
    expect(followingOf(container)).toBe('true')

    // Visible-state pass: baseline the item-list observer at the parked
    // bottom (fires its growth pin — 2000 content, baseline was the
    // mount-time collapsed box).
    act(() => { fireResize(itemList) })
    expect(virtuosoMockState.scrollTop).toBe(2000)

    // Hide: the box collapses and the RO fires on the flip. Pre-guard this
    // re-pins scrollTop to the collapsed scrollHeight (0) on the hidden
    // scroller; post-guard nothing is written while collapsed.
    virtuosoMockState.scrollHeight = 0
    virtuosoMockState.clientHeight = 0
    act(() => { fireResize(itemList) })
    expect(virtuosoMockState.scrollTop).toBe(2000)

    // Show with content that grew while hidden: the RO fires with the real
    // box again and re-pins to the grown bottom.
    virtuosoMockState.scrollHeight = 3000
    virtuosoMockState.clientHeight = 600
    act(() => { fireResize(itemList) })
    expect(virtuosoMockState.scrollTop).toBe(3000)
    expect(followingOf(container)).toBe('true')
  })
})

describe('in-place draft rows (store-backed)', () => {
  // The draft rows are built from the session store (draft / frozenDrafts /
  // draftRowKeys), not from the `items` prop — these tests drive the store.
  const SID = 'draft-rows'

  afterEach(async () => {
    await sessionStoreRegistry.clear()
  })

  const dispatch = (action: Parameters<ReturnType<typeof getSessionStore>['dispatch']>[0]) =>
    getSessionStore(SID).dispatch(action)
  const streamDelta = (text: string, uuid = `se-${Math.random()}`) =>
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid,
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      } as unknown as SdkMessage,
    })
  const flush = () => dispatch({ type: 'LIVE_TURN_FLUSH' })
  const arriveAssistant = (uuid: string, text = 'settled text') =>
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'assistant',
        uuid,
        parent_tool_use_id: null,
        // The entrance gate distinguishes live arrivals (receivedAt recent)
        // from disk-restored history (receivedAt undefined) by this stamp.
        receivedAt: Date.now(),
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      } as unknown as SdkMessage,
    })
  const mainScope = (snap = getSessionStore(SID).getSnapshot()) => snap.liveScopes.get(MAIN_LIVE_SCOPE)
  const list = (replayReady?: boolean) => (
    <MessageList
      items={getSessionStore(SID).getSnapshot().items}
      sessionId={SID}
      liveStoreId={SID}
      liveScope={MAIN_LIVE_SCOPE}
      dockQueued
      replayReady={replayReady}
    />
  )
  const renderList = () => render(list())

  it('renders the draft row as an assistant card shell', () => {
    streamDelta('hello ')
    flush()
    const { container } = renderList()
    expect(container.querySelector('[data-message-id="draft:1"]')).toBeTruthy()
  })

  const thinkingDelta = (thinking: string, uuid = `se-t-${Math.random()}`) =>
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid,
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } },
      } as unknown as SdkMessage,
    })
  const thinkingStart = () =>
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid: `se-ts-${Math.random()}`,
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
      } as unknown as SdkMessage,
    })
  const thinkingStop = () => {
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid: `se-te-${Math.random()}`,
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      } as unknown as SdkMessage,
    })
    flush()
  }

  it('keeps streaming thinking out of the transcript and appends the thought row once it stops', () => {
    thinkingStart()
    thinkingDelta('ponder')
    streamDelta('hello')
    flush()
    const { container, rerender } = renderList()
    expect(container.querySelector('[data-message-id="thinking:1"]')).toBeNull()
    expect(container.querySelector('[data-message-id="draft:1"]')).toBeTruthy()
    act(() => {
      thinkingStop()
      rerender(list())
    })
    const thinkRow = container.querySelector('[data-message-id="thinking:1"]')
    const draftRow = container.querySelector('[data-message-id="draft:1"]')
    expect(thinkRow).toBeTruthy()
    expect(draftRow).toBeTruthy()
    expect(thinkRow!.compareDocumentPosition(draftRow!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('thinking-only turn renders the thought row without a draft row after it stops', () => {
    thinkingStart()
    thinkingDelta('ponder')
    thinkingStop()
    const { container } = renderList()
    expect(container.querySelector('[data-message-id="thinking:1"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id^="draft:"]')).toBeNull()
  })

  it('settled thinking frame keeps the thinking row DOM node AND details instance via the alias table (computeItemKey zero-change pin)', () => {
    thinkingStart()
    thinkingDelta('ponder')
    thinkingStop()
    const { container, rerender } = renderList()
    const before = container.querySelector('[data-message-id="thinking:1"]') as HTMLElement
    expect(before).toBeTruthy()
    const detailsBefore = before.querySelector('details')
    expect(detailsBefore).toBeTruthy()
    // Same batch discipline as the text-draft hand-off test: dispatch + prop
    // refresh in ONE act so no intermediate stale-items render unmounts the row.
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'assistant',
          uuid: 'a-think',
          parent_tool_use_id: null,
          receivedAt: Date.now(),
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'ponder', signature: 's' }] },
        } as unknown as SdkMessage,
      })
      rerender(list())
    })
    const after = container.querySelector('[data-message-id="a-think"]') as HTMLElement
    expect(after).toBeTruthy()
    expect(after).toBe(before)
    // The DETAILS node is the one that carries the fold animation: it must be
    // the SAME instance across the hand-off. A Fragment (or any different
    // element type) at the .msg-body slot remounts it and pins height 0,
    // silently turning the fold into an instant snap.
    expect(after.querySelector('details')).toBe(detailsBefore)
    expect(after.querySelector('details')?.getAttribute('data-state')).toBe('closed')
  })

  it('interrupt after a finished thinking block drops the thought row (thinking is never frozen)', () => {
    thinkingStart()
    thinkingDelta('partial thought')
    thinkingStop()
    const { container, rerender } = renderList()
    expect(container.querySelector('[data-message-id="thinking:1"]')).toBeTruthy()
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: { type: 'result', uuid: 'r-int', subtype: 'aborted_streaming', is_error: true } as unknown as SdkMessage,
      })
      rerender(list())
    })
    // The live thinking row is the only copy: it is dropped at turn end, not
    // frozen into a client-side half-card (model/backend never see that text).
    expect(container.querySelector('[data-message-id="thinking:1"]')).toBeNull()
    expect(mainScope()?.frozenDrafts).toEqual([])
  })

  it('anchors a frozen text half-card before the result footer, not at the transcript tail', () => {
    // A prior settled turn gives the transcript real rows.
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'user', uuid: 'u1', parent_tool_use_id: null,
          receivedAt: Date.now(), message: { role: 'user', content: 'first' },
        } as unknown as SdkMessage,
      })
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'assistant', uuid: 'a1', parent_tool_use_id: null,
          receivedAt: Date.now(), message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        } as unknown as SdkMessage,
      })
    })
    streamDelta('half text')
    flush()
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: { type: 'result', uuid: 'r-int', subtype: 'aborted_streaming', is_error: true } as unknown as SdkMessage,
      })
      // The next turn lands after the interruption.
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'user', uuid: 'u2', parent_tool_use_id: null,
          receivedAt: Date.now(), message: { role: 'user', content: 'next' },
        } as unknown as SdkMessage,
      })
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'assistant', uuid: 'a2', parent_tool_use_id: null,
          receivedAt: Date.now(), message: { role: 'assistant', content: [{ type: 'text', text: 'next answer' }] },
        } as unknown as SdkMessage,
      })
    })
    const { container } = renderList()
    const frozen = container.querySelector('[data-message-id="draft:1"]') as HTMLElement
    const resultRow = container.querySelector('[data-message-id="r-int"]') as HTMLElement
    const nextUser = container.querySelector('[data-message-id="u2"]') as HTMLElement
    expect(frozen).toBeTruthy()
    expect(resultRow).toBeTruthy()
    expect(nextUser).toBeTruthy()
    // Half-card belongs to the interrupted turn: before its result footer...
    expect(frozen.compareDocumentPosition(resultRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // ...and never after the next turn's rows.
    expect(resultRow.compareDocumentPosition(nextUser) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('static does not append root draft rows', () => {
    streamDelta('preview only')
    flush()
    const { container } = render(
      <MessageList
        static
        items={getSessionStore(SID).getSnapshot().items}
        sessionId={SID}
      />,
    )

    expect(container.querySelector('[data-message-id^="draft:"]')).toBeNull()
  })

  it('does not append the root draft row to a drill-in transcript', () => {
    streamDelta('main-thread only')
    flush()
    const { container } = render(
      <MessageList
        items={getSessionStore(SID).getSnapshot().items}
        sessionId={SID}
        parentToolUseIdFilter="agent-1"
      />,
    )
    // The session's draft belongs to the root transcript; a subagent/workflow
    // drill-in must not inherit it.
    expect(container.querySelector('[data-message-id^="draft:"]')).toBeNull()
  })

  it('keeps the draft row identity across supersede (settled row adopts the draft key)', () => {
    streamDelta('partial')
    flush()
    const { container, rerender } = renderList()
    const before = container.querySelector('[data-message-id="draft:1"]') as HTMLElement
    expect(before).toBeTruthy()
    // The finalized message takes over the row. With the key alias
    // (draftRowKeys), React updates the SAME DOM node; without it the key
    // changes to the uuid and the node is replaced — the swap this whole
    // feature exists to remove. (items is a prop: re-render with the fresh
    // snapshot like Chat's stream subscription does.)
    // Dispatch + prop refresh in ONE batch: an intermediate render with the
    // stale items prop would see zero rows and unmount the row first, which
    // is a remount by the harness's own doing, not the alias's.
    act(() => {
      arriveAssistant('a-final', 'partial')
      rerender(list())
    })
    const after = container.querySelector('[data-message-id="a-final"]') as HTMLElement
    expect(after).toBeTruthy()
    expect(after).toBe(before)
  })

  it('a tool-only response produces no draft row', () => {
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid: 'se-tool',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu1', name: 'Bash', input: {} },
        },
      } as unknown as SdkMessage,
    })
    dispatch({
      type: 'MESSAGE',
      message: {
        type: 'stream_event',
        uuid: 'se-tool-2',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } },
      } as unknown as SdkMessage,
    })
    flush()
    expect(mainScope()?.draft ?? null).toBeNull()
    const { container } = renderList()
    expect(container.querySelector('[data-message-id^="draft:"]')).toBeNull()
  })

  it('draft rows never play the entrance pop, while live settled arrivals do', () => {
    // Contrast: a genuinely-new settled row (receivedAt-recent) arms the
    // entrance; the draft row (no receivedAt — it is not an "arrival") must
    // not, or the growing card would fade in and out of existence.
    // Seed one settled row first: the gate only arms small tail appends onto
    // a NON-EMPTY list (growth from empty is the bulk-load case and rides
    // the reveal cascade instead).
    arriveAssistant('a-seed', 'seed')
    const { container, rerender } = render(list(true))
    act(() => {
      arriveAssistant('a-live', 'fresh')
      rerender(list(true))
    })
    expect(container.querySelector('.msg-enter[data-message-id="a-live"]')).toBeTruthy()
    act(() => {
      streamDelta('growing')
      flush()
      rerender(list(true))
    })
    expect(container.querySelector('[data-message-id="draft:1"]')).toBeTruthy()
    expect(container.querySelector('.msg-enter[data-message-id="draft:1"]')).toBeNull()
  })

  it('the growing text renders inside the draft card', () => {
    streamDelta('hello **world**')
    flush()
    const { container } = renderList()
    expect(container.querySelector('.draft-body .md strong')?.textContent).toBe('world')
  })

  it('interrupt without a salvaged message freezes the half-card in place (stays after result)', () => {
    streamDelta('half of a thought')
    flush()
    const { container, rerender } = renderList()
    const draftNode = container.querySelector('[data-message-id="draft:1"]') as HTMLElement
    expect(draftNode?.textContent).toContain('half of a thought')
    // Interrupt: the turn ends with no finalized message salvaging the draft.
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'result',
          subtype: 'error_during_execution',
          uuid: 'r-abort',
          terminal_reason: 'aborted_streaming',
        } as unknown as SdkMessage,
      })
      rerender(list())
    })
    // The frozen card keeps the text and its node (no remount, no rollback).
    const frozen = container.querySelector('[data-message-id="draft:1"]') as HTMLElement
    expect(frozen).toBe(draftNode)
    expect(frozen?.textContent).toContain('half of a thought')
    // A new response's draft grows BELOW the frozen card.
    act(() => {
      streamDelta('next response')
      flush()
      rerender(list())
    })
    expect(container.querySelector('[data-message-id="draft:2"]')?.textContent).toContain('next response')
    expect(container.querySelector('[data-message-id="draft:1"]')?.textContent).toContain('half of a thought')
  })

  it('interrupt with a salvaged message settles normally (no frozen card, same node)', () => {
    streamDelta('partial answer')
    flush()
    const { container, rerender } = renderList()
    const before = container.querySelector('[data-message-id="draft:1"]') as HTMLElement
    expect(before).toBeTruthy()
    // The CLI salvages the partial as a real message, then the turn ends.
    act(() => {
      arriveAssistant('a-salvaged', 'partial answer')
      dispatch({
        type: 'MESSAGE',
        message: { type: 'result', subtype: 'error_during_execution', uuid: 'r-abort-2', terminal_reason: 'aborted_streaming' } as unknown as SdkMessage,
      })
      rerender(list())
    })
    // Exactly one card — the settled one, on the draft's node; no frozen copy.
    const settled = container.querySelector('[data-message-id="a-salvaged"]') as HTMLElement
    expect(settled).toBe(before)
    expect(container.querySelectorAll('[data-message-id^="draft:"]')).toHaveLength(0)
    expect(container.textContent?.split('partial answer').length - 1).toBe(1)
  })

  it('tool-first split settle: heir continues the draft (no pop), tool run pops', () => {
    streamDelta('settled ')
    flush()
    const { container, rerender } = renderList()
    expect(container.querySelector('[data-message-id="draft:1"]')).toBeTruthy()
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'assistant',
          uuid: 'mx-tf',
          parent_tool_use_id: null,
          receivedAt: Date.now(),
          message: { role: 'assistant', content: [
            { type: 'tool_use', id: 'e1', name: 'Read', input: {} },
            { type: 'text', text: 'settled text' },
          ] },
        } as unknown as SdkMessage,
      })
      rerender(list())
    })
    const heir = container.querySelector('[data-message-id="mx-tf:r1"]')
    const tool = container.querySelector('[data-message-id="mx-tf:r0"]')
    expect(heir).toBeTruthy()
    expect(tool).toBeTruthy()
    // The heir adopts the draft alias (continuing DOM) — never an entrance pop.
    expect(heir!.classList.contains('msg-enter')).toBe(false)
    // The tool run sits below the delta-scan window; the explicit arm pops it.
    expect(tool!.classList.contains('msg-enter')).toBe(true)
  })

  it('text-first split settle: heir continues the draft (no pop), tool run pops', () => {
    streamDelta('settled ')
    flush()
    const { container, rerender } = renderList()
    act(() => {
      dispatch({
        type: 'MESSAGE',
        message: {
          type: 'assistant',
          uuid: 'mx-tx',
          parent_tool_use_id: null,
          receivedAt: Date.now(),
          message: { role: 'assistant', content: [
            { type: 'text', text: 'settled text' },
            { type: 'tool_use', id: 'e1', name: 'Read', input: {} },
          ] },
        } as unknown as SdkMessage,
      })
      rerender(list())
    })
    const heir = container.querySelector('[data-message-id="mx-tx:r0"]')
    const tool = container.querySelector('[data-message-id="mx-tx:r1"]')
    expect(heir).toBeTruthy()
    expect(tool).toBeTruthy()
    expect(heir!.classList.contains('msg-enter')).toBe(false)
    expect(tool!.classList.contains('msg-enter')).toBe(true)
  })
})

describe('unroutable completion rows (store-backed)', () => {
  // A <task-notification> with a <result> but no <tool-use-id> keeps its
  // neutral card until a task record keyed by its <task-id> holds a result
  // (the server folded it); then the TasksPanel is its home and the row goes.
  const SID = 'unroutable-completion'

  afterEach(async () => {
    await sessionStoreRegistry.clear()
  })

  const injection = (taskId: string) =>
    ({
      type: 'user',
      uuid: 'n1',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: `<task-notification><task-id>${taskId}</task-id><status>completed</status><summary>Agent "x" finished</summary><result>the report</result></task-notification>`,
      },
    }) as unknown as SdkMessage

  const list = () => (
    <MessageList items={getSessionStore(SID).getSnapshot().items} sessionId={SID} />
  )

  it('keeps the raw-XML card until a task record holds its result, then drops it', () => {
    getSessionStore(SID).dispatch({ type: 'MESSAGE', message: injection('a1') })
    const { container, rerender } = render(list())
    expect(container.querySelector('[data-message-id="n1"]')).toBeTruthy()

    act(() => {
      getSessionStore(SID).dispatch({
        type: 'TASKS_SNAPSHOT',
        tasks: [{ taskId: 'a1', description: 'bg agent', status: 'completed', result: 'the report', updatedAt: 1 }],
      })
      rerender(list())
    })
    expect(container.querySelector('[data-message-id="n1"]')).toBeNull()
  })

  it('keeps the card when the record holds no result', () => {
    getSessionStore(SID).dispatch({ type: 'MESSAGE', message: injection('a1') })
    const { container, rerender } = render(list())
    act(() => {
      getSessionStore(SID).dispatch({
        type: 'TASKS_SNAPSHOT',
        tasks: [{ taskId: 'a1', description: 'bg agent', status: 'completed', updatedAt: 1 }],
      })
      rerender(list())
    })
    expect(container.querySelector('[data-message-id="n1"]')).toBeTruthy()
  })

  it('drops the card for a backfilled record (subagent, backgrounded, no toolUseId)', () => {
    // The server creates this shape when the original record was evicted by
    // the terminal cap: keyed by taskId (agentId), no launch tool_use. The
    // client hides the row purely on the content match — no toolUseId needed.
    getSessionStore(SID).dispatch({ type: 'MESSAGE', message: injection('a1') })
    const { container, rerender } = render(list())
    act(() => {
      getSessionStore(SID).dispatch({
        type: 'TASKS_SNAPSHOT',
        tasks: [{
          taskId: 'a1', description: 'Agent "x" finished', taskType: 'subagent',
          status: 'completed', isBackgrounded: true, result: 'the report', updatedAt: 1,
        }],
      })
      rerender(list())
    })
    expect(container.querySelector('[data-message-id="n1"]')).toBeNull()
  })
})

describe('MessageList — Work Run reveal (step 3)', () => {
  function workRunItems(): TranscriptItem[] {
    return toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 't1',
        message: { content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] },
      }),
      makeMsg('assistant', {
        uuid: 'r1',
        message: { content: [{ type: 'tool_use', id: 'r1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'r2',
        message: { content: [{ type: 'tool_use', id: 'r2-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'f1',
        message: { content: [{ type: 'text', text: 'final answer' }] },
      }),
      makeMsg('result', {
        uuid: 'res1',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: 'done',
        duration_ms: 1000,
      }),
    ] as SdkMessage[])
  }

  const collapsed = { workRun: 'collapsed' as const, intermediateReplies: 'visible' as const }

  it('renders one collapsed header and hides its member rows', () => {
    const { container } = render(
      <MessageList items={workRunItems()} workRunPresentation={collapsed} />,
    )

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-1"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-2"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-4"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-5"]')).toBeTruthy()
  })

  it('opens the header and reveals members on toggle', () => {
    const { container } = render(
      <MessageList items={workRunItems()} workRunPresentation={collapsed} />,
    )

    const toggle = container.querySelector('[data-testid="work-run-toggle"]') as HTMLElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')?.getAttribute('data-work-run-open')).toBe('true')
    expect(container.querySelector('[data-message-id="item-1"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-2"]')).toBeTruthy()
  })

  it('force-opens the active search target inside a collapsed run', () => {
    const { container } = render(
      <MessageList
        items={workRunItems()}
        searchQuery="hmm"
        searchActiveMsgIdx={1}
        workRunPresentation={collapsed}
      />,
    )

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')?.getAttribute('data-work-run-open')).toBe('true')
    expect(container.querySelector('[data-message-id="item-1"]')).toBeTruthy()
  })

  it('closes a policy-open run and keeps it closed', async () => {
    const open = { workRun: 'open' as const, intermediateReplies: 'visible' as const }
    const { container } = render(
      <MessageList items={workRunItems()} workRunPresentation={open} />,
    )
    const run = () => container.querySelector('[data-work-run-id="work:u1:start"]')
    expect(run()?.getAttribute('data-work-run-open')).toBe('true')

    fireEvent.click(container.querySelector('[data-testid="work-run-toggle"]') as HTMLElement)

    // The body collapses via AnimatedCollapse; the member stays mounted in
    // the closed body (unmountOnExit=false, like ToolGroupCard).
    await waitFor(() => {
      expect(run()?.getAttribute('data-work-run-open')).toBe('false')
    })
  })

  it('collapses a completed auto run immediately', () => {
    const auto = {
      workRun: 'auto' as const,
      intermediateReplies: 'visible' as const,
    }
    const runningItems = toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 't1',
        message: { content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] },
      }),
      makeMsg('assistant', {
        uuid: 'r1',
        message: { content: [{ type: 'tool_use', id: 'r1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'r2',
        message: { content: [{ type: 'tool_use', id: 'r2-tu', name: 'Read', input: {} }] },
      }),
    ] as SdkMessage[])

    const { container, rerender } = render(
      <MessageList
        items={runningItems}
        working
        workRunPresentation={auto}
      />,
    )
    const run = () => container.querySelector('[data-work-run-id="work:u1:start"]')
    expect(run()?.getAttribute('data-work-run-open')).toBe('false')
    // A running run stays closed until the user expands it; no live-tail preview.
    expect(run()?.getAttribute('data-work-run-body-open')).toBe('false')
    expect(container.querySelector('[data-testid="work-run-toggle"]')?.getAttribute('aria-expanded')).toBe('false')

    rerender(
      <MessageList
        items={workRunItems()}
        working={false}
        workRunPresentation={auto}
      />,
    )
    expect(run()?.getAttribute('data-work-run-open')).toBe('false')
    expect(container.querySelector('[data-testid="work-run-toggle"]')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('collapses an interrupted auto run immediately', () => {
    const auto = {
      workRun: 'auto' as const,
      intermediateReplies: 'visible' as const,
    }
    const items = toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 't1',
        message: { content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] },
      }),
      makeMsg('assistant', {
        uuid: 'r1',
        message: { content: [{ type: 'tool_use', id: 'r1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('result', {
        uuid: 'res1',
        subtype: 'error_during_execution',
        is_error: true,
        terminal_reason: 'aborted_streaming',
        num_turns: 1,
        result: 'interrupted by user',
        duration_ms: 1000,
      }),
    ] as SdkMessage[])

    const { container } = render(
      <MessageList items={items} workRunPresentation={auto} />,
    )
    const run = () => container.querySelector('[data-work-run-id="work:u1:start"]')
    expect(run()?.getAttribute('data-work-run-state')).toBe('stopped')
    expect(run()?.getAttribute('data-work-run-open')).toBe('false')
    expect(run()?.getAttribute('data-work-run-body-open')).toBe('false')
    expect(container.querySelector('[data-testid="work-run-toggle"]')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps a running run closed after expand then collapse', () => {
    const items = toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 't1',
        message: { content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] },
      }),
      makeMsg('assistant', {
        uuid: 'r1',
        message: { content: [{ type: 'tool_use', id: 'r1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'r2',
        message: { content: [{ type: 'tool_use', id: 'r2-tu', name: 'Read', input: {} }] },
      }),
    ] as SdkMessage[])

    const { container } = render(
      <MessageList items={items} working transcriptDetail="standard" />,
    )
    const run = () => container.querySelector('[data-work-run-id="work:u1:start"]')
    const toggle = () => container.querySelector('[data-testid="work-run-toggle"]') as HTMLElement
    // Collapsed running state: header only, no live-tail preview.
    expect(run()?.getAttribute('data-work-run-open')).toBe('false')
    expect(run()?.getAttribute('data-work-run-body-open')).toBe('false')
    expect(container.querySelector('[data-message-id="item-1"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-3"]')).toBeNull()

    fireEvent.click(toggle())
    expect(run()?.getAttribute('data-work-run-open')).toBe('true')
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-message-id="item-1"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-3"]')).toBeTruthy()

    fireEvent.click(toggle())
    expect(run()?.getAttribute('data-work-run-open')).toBe('false')
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(run()?.getAttribute('data-work-run-body-open')).toBe('false')
  })

  it('keeps a completed run live while a background tool is still running', () => {
    const presentation = {
      workRun: 'collapsed' as const,
      intermediateReplies: 'visible' as const,
    }
    const { container, rerender } = render(
      <MessageList
        items={workRunItems()}
        toolStatus={new Map([['r1-tu', 'running' as const]])}
        workRunPresentation={presentation}
      />,
    )
    const state = () => container.querySelector('[data-work-run-id="work:u1:start"]')?.getAttribute('data-work-run-state')
    expect(state()).toBe('running')

    rerender(
      <MessageList
        items={workRunItems()}
        toolStatus={new Map([['r1-tu', 'success' as const]])}
        workRunPresentation={presentation}
      />,
    )
    expect(state()).toBe('done')
  })

  it('shows Work Run when transcriptDetail is passed', () => {
    const { container } = render(
      <MessageList items={workRunItems()} transcriptDetail="standard" />,
    )
    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-1"]')).toBeNull()
  })

  it('renders flat tool rows under standard (no ToolGroupCard inside Work Run)', () => {
    const { container } = render(
      <MessageList items={workRunItems()} transcriptDetail="standard" />,
    )
    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
    expect(container.querySelector('.tool-group-card')).toBeNull()
    fireEvent.click(container.querySelector('[data-testid="work-run-toggle"]') as HTMLElement)
    expect(container.querySelector('[data-message-id="item-2"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-3"]')).toBeTruthy()
    expect(container.querySelector('.tool-group-card')).toBeNull()
  })

  it('folds a drill-in single turn from workRunTurnKey/State under standard', () => {
    const drillIn = toItems([
      makeMsg('user', { uuid: 'p1', parent_tool_use_id: 'sub', message: { content: [{ type: 'text', text: 'do the task' }] } }),
      makeMsg('assistant', {
        uuid: 'd1',
        parent_tool_use_id: 'sub',
        message: { content: [{ type: 'tool_use', id: 'd1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'd2',
        parent_tool_use_id: 'sub',
        message: { content: [{ type: 'tool_use', id: 'd2-tu', name: 'Bash', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'd3',
        parent_tool_use_id: 'sub',
        message: { content: [{ type: 'text', text: 'final answer' }] },
      }),
    ] as SdkMessage[])
    const { container, rerender } = render(
      <MessageList
        items={drillIn}
        parentToolUseIdFilter="sub"
        transcriptDetail="standard"
        workRunTurnKey="sub"
        workRunTurnState="done"
      />,
    )
    expect(container.querySelector('[data-work-run-id="work:sub:item-0"]')).toBeTruthy()
    expect(container.querySelector('.tool-group-card')).toBeNull()
    expect(container.querySelector('[data-message-id="item-1"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-3"]')).toBeTruthy()

    rerender(
      <MessageList
        items={drillIn}
        parentToolUseIdFilter="sub"
        transcriptDetail="classic"
        workRunTurnKey="sub"
        workRunTurnState="done"
      />,
    )
    expect(container.querySelector('[data-work-run-id]')).toBeNull()
    // Sidechain tool rows never enter ToolGroupCard (parent gate); classic
    // leaves them as plain rows.
    expect(container.querySelector('[data-message-id="item-1"]')).toBeTruthy()
  })

  it('folds a mixed message reasoning while keeping its reply under standard', () => {
    const items = toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 't1',
        message: { content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] },
      }),
      makeMsg('assistant', {
        uuid: 'r1',
        message: { content: [{ type: 'tool_use', id: 'r1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'r2',
        message: { content: [{ type: 'tool_use', id: 'r2-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'm1',
        message: {
          content: [
            { type: 'thinking', thinking: 'reasoning about the reply', signature: 's' },
            { type: 'text', text: 'intermediate reply' },
            { type: 'tool_use', id: 'm1-tu', name: 'Bash', input: {} },
          ],
        },
      }),
      makeMsg('assistant', {
        uuid: 'f1',
        message: { content: [{ type: 'text', text: 'final answer' }] },
      }),
      makeMsg('result', {
        uuid: 'res1',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: 'done',
        duration_ms: 1000,
      }),
    ] as SdkMessage[])
    const { container } = render(
      <MessageList items={items} transcriptDetail="standard" />,
    )

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
    // m1's reasoning run is folded into the Work Run; its reply run stays visible.
    expect(container.querySelector('[data-message-id="item-4:r0"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-4:r1"]')).toBeTruthy()
  })

  it('folds a lone reasoning row before the final answer', () => {
    const items = toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 'm1',
        message: {
          content: [
            { type: 'thinking', thinking: 'final reasoning', signature: 's' },
            { type: 'text', text: 'final answer' },
          ],
        },
      }),
      makeMsg('result', {
        uuid: 'res1',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: 'done',
        duration_ms: 1000,
      }),
    ] as SdkMessage[])
    const { container } = render(
      <MessageList items={items} transcriptDetail="standard" />,
    )

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
    expect(container.querySelector('[data-message-id="item-1:r0"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-1:r1"]')).toBeTruthy()
  })

  it('folds intermediate assistant replies when the presentation asks for it', () => {
    const foldReplies = {
      workRun: 'collapsed' as const,
      intermediateReplies: 'fold' as const,
    }
    const items = toItems([
      makeMsg('user', { uuid: 'u1', message: { content: [{ type: 'text', text: 'go' }] } }),
      makeMsg('assistant', {
        uuid: 'm1',
        message: { content: [{ type: 'text', text: 'intermediate narration' }] },
      }),
      makeMsg('assistant', {
        uuid: 'r1',
        message: { content: [{ type: 'tool_use', id: 'r1-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'r2',
        message: { content: [{ type: 'tool_use', id: 'r2-tu', name: 'Read', input: {} }] },
      }),
      makeMsg('assistant', {
        uuid: 'f1',
        message: { content: [{ type: 'text', text: 'final answer' }] },
      }),
      makeMsg('result', {
        uuid: 'res1',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        result: 'done',
        duration_ms: 1000,
      }),
    ] as SdkMessage[])
    const { container } = render(
      <MessageList items={items} workRunPresentation={foldReplies} />,
    )

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
    // item-1 is the intermediate narration; the final answer stays visible.
    expect(container.querySelector('[data-message-id="item-1"]')).toBeNull()
    expect(container.querySelector('[data-message-id="item-4"]')).toBeTruthy()
  })

  it('keeps the pre-Work-Run layout under classic', () => {
    const { container } = render(
      <MessageList items={workRunItems()} transcriptDetail="classic" />,
    )
    expect(container.querySelector('[data-work-run-id]')).toBeNull()
    // L1 tool groups still fold; only L2 Work Run is off.
    expect(container.querySelector('.tool-group-card')).toBeTruthy()
  })

  it('keeps a completed run live while a background subagent is pending', () => {
    const presentation = {
      workRun: 'collapsed' as const,
      intermediateReplies: 'visible' as const,
    }
    const index = new Map<string, ActiveSubagent>([
      ['r1-tu', subagentRecord('r1-tu', { status: 'background' })],
    ])

    const { container } = render(
      <SubagentProvider value={{ index, messages: [], open: () => {} }}>
        <MessageList items={workRunItems()} workRunPresentation={presentation} />
      </SubagentProvider>,
    )

    expect(container.querySelector('[data-work-run-id="work:u1:start"]')?.getAttribute('data-work-run-state')).toBe('running')
  })
})

describe('MessageList — folded Work Run + loadOlder anchor', () => {
  const completedTurn = (prefix: string): SdkMessage[] => [
    makeMsg('user', { uuid: `${prefix}-u`, message: { content: [{ type: 'text', text: 'go' }] } }),
    makeMsg('assistant', {
      uuid: `${prefix}-t`,
      message: { content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] },
    }),
    makeMsg('assistant', {
      uuid: `${prefix}-r1`,
      message: { content: [{ type: 'tool_use', id: `${prefix}-tu1`, name: 'Read', input: {} }] },
    }),
    makeMsg('assistant', {
      uuid: `${prefix}-r2`,
      message: { content: [{ type: 'tool_use', id: `${prefix}-tu2`, name: 'Read', input: {} }] },
    }),
    makeMsg('assistant', {
      uuid: `${prefix}-f`,
      message: { content: [{ type: 'text', text: 'final answer' }] },
    }),
    makeMsg('result', {
      uuid: `${prefix}-res`,
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      result: 'done',
      duration_ms: 1000,
    }),
  ] as SdkMessage[]

  it('moves firstItemIndex by rendered rows, not by the seq delta, when Work Runs fold', () => {
    const loadOlder = async () => 6
    const olderMsgs = completedTurn('o')
    const tailMsgs = completedTurn('t')
    // One items build for the merged history, then slice the tail page, so the
    // surviving rows keep their ids across the prepend (as the store does).
    const after = toItems([...olderMsgs, ...tailMsgs])
    const before = after.slice(olderMsgs.length)

    const { rerender } = render(
      <MessageList
        items={before}
        transcriptDetail="standard"
        hasOlder
        loadOlder={loadOlder}
        oldestSeq={100}
      />,
    )
    // Four folded rows: head user, Work Run header, final answer, result.
    expect(virtuosoMockState.lastFirstItemIndex).toBe(100)

    rerender(
      <MessageList
        items={after}
        transcriptDetail="standard"
        hasOlder
        loadOlder={loadOlder}
        oldestSeq={50}
      />,
    )
    expect(virtuosoMockState.lastFirstItemIndex).toBe(96)
  })
})

describe('scoped live transcript rendering', () => {
  const PARENT = 'scoped-parent'
  const AGENT = 'tu-agent'

  afterEach(async () => {
    await sessionStoreRegistry.clear()
  })

  const stream = (uuid: string, parent: string | null, event: Record<string, unknown>) => {
    getSessionStore(PARENT).dispatch({
      type: 'MESSAGE',
      message: { type: 'stream_event', uuid, parent_tool_use_id: parent, event } as unknown as SdkMessage,
    })
  }
  const flush = () => getSessionStore(PARENT).dispatch({ type: 'LIVE_TURN_FLUSH' })

  it('keeps the main scope draft out of an agent-scoped view and renders the agent scope draft', () => {
    // Main scope is mid-thinking + mid-text.
    stream('m-start', null, { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })
    stream('m-think', null, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'main thought' } })
    stream('m-text', null, { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'main live' } })
    flush()

    const agentView = () => (
      <MessageList
        items={[]}
        sessionId={PARENT}
        liveStoreId={PARENT}
        liveScope={agentLiveScope(AGENT)}
        emptyStateContent={<div className="scope-empty">no agent output</div>}
      />
    )
    const view = render(agentView())
    expect(view.container.querySelector('[data-message-id="draft:1"]')).toBeNull()
    expect(view.container.querySelector('[data-message-id="thinking:1"]')).toBeNull()
    expect(view.container.querySelector('.scope-empty')).toBeTruthy()

    // The agent's own scope streams: only its draft appears in this view.
    stream('a-text', AGENT, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'agent live' } })
    flush()
    view.rerender(agentView())
    const agentRow = view.container.querySelector(`[data-message-id="${agentLiveScope(AGENT)}:draft:1"]`)
    expect(agentRow).toBeTruthy()
    expect(view.container.textContent).toContain('agent live')
    expect(view.container.textContent).not.toContain('main live')
    expect(view.container.textContent).not.toContain('main thought')
  })

  it('does not inherit the parent session queue to suppress an agent view empty state', () => {
    getSessionStore(PARENT).dispatch({
      type: 'MESSAGE_QUEUED',
      uuid: 'q-agent',
      message: {
        type: 'user', uuid: 'q-agent', parent_tool_use_id: null, receivedAt: 100,
        message: { role: 'user', content: 'waiting' },
      } as unknown as SdkMessage,
    })
    const agentView = render(
      <MessageList
        items={[]}
        sessionId={PARENT}
        liveStoreId={PARENT}
        liveScope={agentLiveScope(AGENT)}
        emptyStateContent={<div className="scope-empty">no agent output</div>}
      />,
    )
    expect(agentView.container.querySelector('.scope-empty')).toBeTruthy()

    const mainView = render(
      <MessageList
        items={[]}
        sessionId={PARENT}
        liveStoreId={PARENT}
        liveScope={MAIN_LIVE_SCOPE}
        dockQueued
      />,
    )
    expect(mainView.container.querySelector('.chat-messages-empty')).toBeNull()
  })
})

describe('Present tool card is hidden from the transcript', () => {
  const presentMsgs = (isError: boolean) => [
    makeMsg('user', { uuid: 'u-1', message: { role: 'user', content: [{ type: 'text', text: 'deliver it' }] } }),
    makeMsg('assistant', {
      uuid: 'a-1',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'p-1', name: 'Present', input: { files: [{ path: 'dist/report.pdf', description: 'final report' }] } }],
      },
    }),
    makeMsg('user', {
      uuid: 'u-2',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'p-1', content: 'Presented /repo/dist/report.pdf', ...(isError ? { is_error: true } : {}) }],
      },
    }),
    makeMsg('result', { uuid: 'r-1', subtype: 'success', is_error: false, result: 'done' }),
  ] as SdkMessage[]

  it('renders no Present card for a successful call — the delivery card carries it', () => {
    const toolResults = new Map([['p-1', { content: 'Presented /repo/dist/report.pdf', isError: false }]])
    const { container } = render(
      <MessageList items={toItems(presentMsgs(false))} toolResults={toolResults} />,
    )
    expect(container.querySelector('.tool-card-unknown')).toBeNull()
    expect(container.textContent).not.toContain('Raw input')
    expect(container.querySelector('.delivery-card')).toBeTruthy()
    expect(container.textContent).toContain('report.pdf')
    expect(container.textContent).toContain('final report')
  })

  it('keeps a failed Present visible as an ordinary error row', () => {
    const toolResults = new Map([['p-1', { content: 'ENOENT', isError: true }]])
    const { container } = render(
      <MessageList items={toItems(presentMsgs(true))} toolResults={toolResults} />,
    )
    expect(container.querySelector('.tool-card-unknown')).toBeTruthy()
    expect(container.querySelector('.delivery-card')).toBeNull()
  })
})
