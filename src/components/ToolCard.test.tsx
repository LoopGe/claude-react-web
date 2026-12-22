// Verifies the per-card "background this task" action on ToolCard: rendered
// only while the card is running, wired to the caller's onBackground, and
// gone once the tool_result settles (backgrounding itself lands a result, so
// the button unmounts without extra state). Runs in jsdom (src/** .tsx).

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup, fireEvent, act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ToolCard, ToolStatusBadge, ToolResultSection } from './ToolCard'
import { ToolUseBlock } from './ToolUseBlock'
import { ToolResultProvider, ToolStatusProvider } from '../hooks/usePlanStatus'
import { BackgroundToolProvider } from '../hooks/useBackgroundTool'
import type { ToolStatus } from '../session-store/types'
import type { Block } from '../types'

// Spy on the status-resolver hooks (delegating to the real implementations)
// so tests can assert the card badge reuses the card's resolved status
// instead of subscribing to ToolStatusContext a second time.
const { useResolvedToolStatusMock, useToolStatusMock } = vi.hoisted(() => ({
  useResolvedToolStatusMock: vi.fn(),
  useToolStatusMock: vi.fn(),
}))

vi.mock('../hooks/usePlanStatus', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../hooks/usePlanStatus')>()
  return {
    ...mod,
    useResolvedToolStatus: useResolvedToolStatusMock.mockImplementation(mod.useResolvedToolStatus),
    useToolStatus: useToolStatusMock.mockImplementation(mod.useToolStatus),
  }
})

beforeEach(() => {
  useResolvedToolStatusMock.mockClear()
  useToolStatusMock.mockClear()
})

afterEach(() => cleanup())

function renderCard({
  status = 'running' as ToolStatus,
  onBackground,
}: {
  status?: ToolStatus
  onBackground?: () => void
} = {}) {
  return render(
    <ToolStatusProvider value={new Map([['tu-1', status]])}>
      <ToolCard
        icon={<span data-testid="icon" />}
        title="bash"
        toolUseId="tu-1"
        onBackground={onBackground}
      >
        <div>body</div>
      </ToolCard>
    </ToolStatusProvider>,
  )
}

describe('ToolCard background action', () => {
  it('shows the background button while the card is running and routes the click', () => {
    const onBackground = vi.fn()
    const { container } = renderCard({ onBackground })

    const btn = container.querySelector<HTMLButtonElement>('[aria-label="Background this task"]')
    expect(btn).not.toBeNull()
    fireEvent.click(btn!)
    expect(onBackground).toHaveBeenCalledOnce()
  })

  it('hides the background button once the card settles (success or error)', () => {
    for (const status of ['success', 'error'] as const) {
      const { container } = renderCard({ status, onBackground: vi.fn() })
      expect(container.querySelector('[aria-label="Background this task"]')).toBeNull()
    }
  })

  it('renders no background button when onBackground is not provided', () => {
    // The default (context-empty) status is 'running', but no action was
    // wired — e.g. Side Chat drawer / transcript exports.
    const { container } = renderCard()
    expect(container.querySelector('[aria-label="Background this task"]')).toBeNull()
  })

  it('BashToolView wires the button to its own tool_use id; run_in_background cards never offer it', () => {
    const backgroundTool = vi.fn()
    // Empty status map → both cards default to 'running'.
    const { container } = render(
      <BackgroundToolProvider value={backgroundTool}>
        <ToolStatusProvider value={new Map()}>
          <ToolUseBlock block={{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'sleep 300' } } as Block} />
          <ToolUseBlock block={{ type: 'tool_use', id: 'bash-2', name: 'Bash', input: { command: 'sleep 300', run_in_background: true } } as Block} />
        </ToolStatusProvider>
      </BackgroundToolProvider>,
    )

    const buttons = container.querySelectorAll('[aria-label="Background this task"]')
    // Only the foreground command's card offers the action — bash-2 already
    // detached at spawn.
    expect(buttons.length).toBe(1)
    fireEvent.click(buttons[0]!)
    expect(backgroundTool).toHaveBeenCalledTimes(1)
    expect(backgroundTool).toHaveBeenCalledWith('bash-1')
  })
})

describe('ToolCard status badge — single subscription', () => {
  it('reuses the card-resolved status instead of subscribing a second time', () => {
    // ToolCard's background-button gate resolves the tool's status once and
    // passes it down; the badge must render that same value rather than call
    // the resolver again (a second ToolStatusContext subscription that
    // re-renders the badge on every unrelated status change in the message).
    renderCard()
    expect(useResolvedToolStatusMock).toHaveBeenCalledTimes(1)
  })

  it('badge reflects the card-resolved status from context', () => {
    const { container } = render(
      <ToolStatusProvider value={new Map([['tu-1', 'success']])}>
        <ToolCard icon={<span data-testid="icon" />} title="bash" toolUseId="tu-1" />
      </ToolStatusProvider>,
    )
    const badge = container.querySelector('.tool-status')
    expect(badge?.classList.contains('tool-status-success')).toBe(true)
    expect(badge?.getAttribute('aria-label')).toBe('Tool status: done')
    expect(container.querySelector('.tool-status-label')).toBeNull()
  })
})

describe('ToolStatusBadge (standalone)', () => {
  it('renders an explicit status without touching the context', () => {
    render(
      <ToolStatusProvider value={new Map([['tu-1', 'error']])}>
        <ToolStatusBadge toolUseId="tu-1" status="success" />
      </ToolStatusProvider>,
    )
    expect(useResolvedToolStatusMock).not.toHaveBeenCalled()
    expect(useToolStatusMock).not.toHaveBeenCalled()
  })

  it('reads from context when no explicit status is given', () => {
    const { container } = render(
      <ToolStatusProvider value={new Map([['tu-1', 'error']])}>
        <ToolStatusBadge toolUseId="tu-1" />
      </ToolStatusProvider>,
    )
    expect(useToolStatusMock).toHaveBeenCalledWith('tu-1')
    const badge = container.querySelector('.tool-status')
    expect(badge?.classList.contains('tool-status-error')).toBe(true)
    expect(badge?.getAttribute('aria-label')).toBe('Tool status: failed')
    expect(container.querySelector('.tool-status-label')).toBeNull()
  })
})

describe('ToolCard result toggle', () => {
  function renderWithResult({
    searchQuery,
    children,
  }: {
    searchQuery?: string
    children?: ReactNode
  } = {}) {
    return render(
      <ToolStatusProvider value={new Map([['tu-1', 'success']])}>
        <ToolResultProvider value={new Map([['tu-1', { content: 'result line', isError: false }]])}>
          <ToolCard
            icon={<span />}
            title="bash"
            toolUseId="tu-1"
            searchQuery={searchQuery}
          >
            {children}
          </ToolCard>
        </ToolResultProvider>
      </ToolStatusProvider>,
    )
  }

  it('drops the summary row and toggles the result by clicking the whole card', () => {
    const { container } = renderWithResult()
    const card = container.querySelector('.tool-card') as HTMLElement
    const collapse = container.querySelector('.tool-card-result .animated-collapse') as HTMLElement

    expect(container.querySelector('.tool-result-summary')).toBeNull()
    expect(container.querySelector('.tool-result-details')).toBeNull()
    expect(card.getAttribute('aria-expanded')).toBe('false')
    expect(collapse.getAttribute('aria-hidden')).toBe('true')

    fireEvent.click(card)
    expect(card.getAttribute('aria-expanded')).toBe('true')
    expect(collapse.getAttribute('aria-hidden')).toBeNull()

    fireEvent.click(card)
    expect(card.getAttribute('aria-expanded')).toBe('false')
    expect(collapse.getAttribute('aria-hidden')).toBe('true')
  })

  it('toggles the result with Enter and Space on the focused card', () => {
    const { container } = renderWithResult()
    const card = container.querySelector('.tool-card') as HTMLElement

    fireEvent.keyDown(card, { key: 'Enter' })
    expect(card.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(card, { key: ' ' })
    expect(card.getAttribute('aria-expanded')).toBe('false')
  })

  it('leaves interactive controls and the actions cluster to their own click handling', () => {
    const childClick = vi.fn()
    const { container } = renderWithResult({
      children: <button type="button" onClick={childClick}>inner action</button>,
    })
    const card = container.querySelector('.tool-card') as HTMLElement

    fireEvent.click(container.querySelector('.tool-status-slot')!)
    expect(card.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(container.querySelector('.tool-card-body button')!)
    expect(childClick).toHaveBeenCalledOnce()
    expect(card.getAttribute('aria-expanded')).toBe('false')
  })

  it('force-opens the result while a search query is active', () => {
    const { container } = renderWithResult({ searchQuery: 'result' })
    const card = container.querySelector('.tool-card') as HTMLElement
    const collapse = container.querySelector('.tool-card-result .animated-collapse') as HTMLElement

    expect(card.getAttribute('aria-expanded')).toBe('true')
    expect(collapse.getAttribute('aria-hidden')).toBeNull()
  })
})

describe('ToolResultSection — result reveal', () => {
  // Scoped to THIS describe on purpose. A file-wide `vi.restoreAllMocks()`
  // resets the hoisted context mocks the file's other tests drive (measured:
  // three of them went red). But an inline restore at the end of the test body
  // is skipped whenever an assertion throws, leaking fake timers and a
  // prototype-wide scrollHeight mock into every later test in the file — which
  // is the cascade this hook avoids.
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('drives the grid track in whole pixels, then clears it', () => {
    vi.useFakeTimers()
    // The tween reads its target in a LAYOUT EFFECT at mount, so the height has
    // to be mocked on the prototype BEFORE the render (a per-element mock
    // installed afterwards is too late — the tween would see 0 and no-op).
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(260)
    const { container } = render(
      <ToolResultSection result={{ content: 'line', isError: false }} entering />,
    )
    const el = container.querySelector('.tool-card-result') as HTMLElement

    act(() => { vi.advanceTimersByTime(16) })
    act(() => { vi.advanceTimersByTime(16) })
    expect(el.style.gridTemplateRows).toMatch(/^\d+px$/)

    act(() => { vi.advanceTimersByTime(400) })
    expect(el.style.gridTemplateRows).toBe('')
  })
})
