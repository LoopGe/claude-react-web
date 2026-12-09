import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PinnedMessageRow } from '../../utils/outline-merge'
import { TurnMinimap, type TurnMinimapProps } from './TurnMinimap'
import { TurnNavProvider, type TurnNavValue } from './turn-nav-context'

function makeRect(top: number, bottom: number, left = 0, width = 1200): DOMRect {
  return {
    top,
    bottom,
    left,
    right: left + width,
    width,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

function row(
  id: string,
  overrides: Partial<PinnedMessageRow> = {},
): PinnedMessageRow {
  const seq = Number(id.replace(/\D/g, '')) || 0
  return {
    id,
    uuid: id,
    seq,
    text: `${id} prompt`,
    response: `${id} response`,
    index: null,
    loaded: false,
    ...overrides,
  }
}

function setWindowValue(key: 'innerWidth' | 'innerHeight', value: number) {
  Object.defineProperty(window, key, { configurable: true, value })
}

const appendedScrollers: HTMLElement[] = []

function buildScroller(rows: readonly PinnedMessageRow[], visible: ReadonlySet<number>): HTMLElement {
  const scroller = document.createElement('div')
  Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1200 })
  scroller.getBoundingClientRect = () => makeRect(0, 900)
  // Rows are mounted for every data index so a turn's long reply can keep it
  // in view; only the `visible` indexes paint inside the viewport.
  const maxIndex = Math.max(...rows.map((r) => r.index ?? 0), 0)
  for (let index = 0; index <= maxIndex; index++) {
    const wrapper = document.createElement('div')
    wrapper.dataset.itemIndex = String(index)
    const top = visible.has(index) ? 100 : 2000
    wrapper.getBoundingClientRect = () => makeRect(top, top + 80)
    const inner = document.createElement('div')
    inner.dataset.messageId = `msg-${index}`
    inner.style.paddingLeft = '80px'
    inner.getBoundingClientRect = () => makeRect(top, top + 80, 80, 1040)
    wrapper.append(inner)
    scroller.append(wrapper)
  }
  document.body.append(scroller)
  appendedScrollers.push(scroller)
  return scroller
}

const ROWS: PinnedMessageRow[] = [
  row('u0', { index: 0, loaded: true, text: 'first prompt', response: 'first answer', ts: Date.now() - 30 * 60_000 }),
  row('u1', { index: 2, loaded: true, text: 'second prompt', response: 'second answer' }),
  row('u2', { index: null, loaded: false, text: 'third prompt', response: 'third answer' }),
]

function navValue(overrides: Partial<TurnNavValue> = {}): TurnNavValue {
  return {
    rows: ROWS,
    windowed: false,
    onJumpToUnloaded: vi.fn(),
    jumpingUuid: null,
    jumpLoaded: null,
    jumpError: null,
    ...overrides,
  }
}

function setup(opts: { props?: Partial<TurnMinimapProps>; value?: Partial<TurnNavValue>; scroller?: HTMLElement } = {}) {
  const scroller = opts.scroller ?? buildScroller(ROWS, new Set([0, 1, 2]))
  const onNavigate = vi.fn()
  const utils = render(
    <TurnNavProvider value={navValue(opts.value)}>
      <TurnMinimap
        scroller={scroller}
        firstItemIndex={0}
        bottomInset={0}
        onNavigate={onNavigate}
        {...opts.props}
      />
    </TurnNavProvider>,
  )
  return { scroller, onNavigate, ...utils }
}

function railButton(): HTMLElement {
  return screen.getByRole('button')
}

beforeEach(() => {
  setWindowValue('innerWidth', 1600)
  setWindowValue('innerHeight', 900)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    media: '',
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
})

afterEach(() => {
  for (const node of appendedScrollers.splice(0)) node.remove()
  vi.unstubAllGlobals()
})

describe('TurnMinimap', () => {
  it('renders a marker for every outline turn once the gutter is available', async () => {
    setup()
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    const markers = screen.getAllByTestId('turn-minimap-marker')
    expect(markers).toHaveLength(3)
    expect(markers.map((m) => m.dataset.loaded)).toEqual(['true', 'true', 'false'])
    expect(markers.map((m) => m.dataset.targetOrdinal)).toEqual(['1', '2', '3'])
  })

  it('renders nothing without a provider', () => {
    const scroller = buildScroller(ROWS, new Set([0, 1, 2]))
    render(<TurnMinimap scroller={scroller} firstItemIndex={0} bottomInset={0} onNavigate={vi.fn()} />)
    expect(screen.queryByTestId('turn-minimap')).toBeNull()
  })

  it('opens the preview card after the hover intent and shows the neighbourhood', async () => {
    setup()
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    const button = railButton()
    button.getBoundingClientRect = () => makeRect(100, 300, 20, 40)

    fireEvent.mouseMove(button, { clientY: 200 })
    const card = await screen.findByTestId('turn-minimap-preview')
    const text = card.textContent ?? ''
    expect(text).toContain('#1')
    expect(text).toContain('first prompt')
    expect(text).toContain('#2')
    expect(text).toContain('second prompt')
    expect(text).toContain('#3')
    expect(text).toContain('third prompt')
    expect(text).toContain('second answer')
    expect(screen.getByTestId('turn-minimap-preview-meta').textContent).toContain('Turn 2 of 3')
  })

  it('marks loaded turns in view and leaves unloaded ones alone', async () => {
    setup()
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    await waitFor(() => {
      expect(screen.getAllByTestId('turn-minimap-marker').map((m) => m.dataset.inView)).toEqual([
        'true',
        'true',
        'false',
      ])
    })
  })

  it('navigates to a loaded marker’s row', async () => {
    const { onNavigate } = setup()
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    const button = railButton()
    button.getBoundingClientRect = () => makeRect(100, 300, 20, 40)
    fireEvent.click(button, { clientY: 100, detail: 1 })
    expect(onNavigate).toHaveBeenCalledWith(ROWS[0])
  })

  it('asks to page an unloaded marker in and says so in the card', async () => {
    const onJumpToUnloaded = vi.fn()
    setup({ value: { windowed: true, onJumpToUnloaded } })
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    const button = railButton()
    button.getBoundingClientRect = () => makeRect(100, 300, 20, 40)

    fireEvent.mouseMove(button, { clientY: 300 })
    const card = await screen.findByTestId('turn-minimap-preview')
    expect(card.textContent).toContain('Click to load this turn')
    expect(screen.getByTestId('turn-minimap-preview-meta').textContent).toContain('2 loaded')

    fireEvent.click(button, { clientY: 300, detail: 1 })
    expect(onJumpToUnloaded).toHaveBeenCalledWith(ROWS[2])
  })

  it('opens and closes from the keyboard', async () => {
    setup()
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    const button = railButton()
    fireEvent.focus(button)
    fireEvent.keyDown(button, { key: 'ArrowDown' })
    expect(screen.queryByTestId('turn-minimap-preview')).not.toBeNull()
    fireEvent.keyDown(button, { key: 'Escape' })
    expect(screen.queryByTestId('turn-minimap-preview')).toBeNull()
  })

  it('shows the loading state for the row being paged in', async () => {
    setup({ value: { windowed: true, jumpingUuid: 'u2', jumpLoaded: 12 } })
    await waitFor(() => expect(screen.queryByTestId('turn-minimap')).not.toBeNull())
    const button = railButton()
    button.getBoundingClientRect = () => makeRect(100, 300, 20, 40)
    fireEvent.mouseMove(button, { clientY: 300 })
    const card = await screen.findByTestId('turn-minimap-preview')
    expect(card.textContent).toContain('Loading earlier messages… (12 loaded)')
  })
})