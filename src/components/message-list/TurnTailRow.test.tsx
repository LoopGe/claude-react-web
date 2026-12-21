import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SdkMessage } from '../../types'
import { formatCompactTimestamp, formatFullTimestamp } from '../../utils/format'
import { TurnTailRow } from './TurnTailRow'
import { StatusRow } from './StatusRow'

// HoverPopover reads matchMedia + ResizeObserver at mount (same stubs as its
// own suite).
vi.stubGlobal('matchMedia', () => ({
  matches: false, media: '', onchange: null,
  addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
}))
class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock)

const FULL_USAGE = {
  input_tokens: 12431,
  output_tokens: 717,
  cache_read_input_tokens: 254000,
  cache_creation_input_tokens: 8214,
}

function resultMsg(extra: Record<string, unknown> = {}): SdkMessage {
  return {
    type: 'result', subtype: 'success', uuid: 'r1', session_id: 's1',
    is_error: false, num_turns: 10, duration_ms: 87700, result: 'done',
    usage: FULL_USAGE,
    context_usage_lite: { percentage: 45, totalTokens: 450000, maxTokens: 1000000 },
    ...extra,
  } as unknown as SdkMessage
}

const ANCHORS = { userUuid: 'u1', assistantUuid: 'a1' }
const noop = () => {}

function renderTail(msg: SdkMessage, over: Partial<Parameters<typeof TurnTailRow>[0]> = {}) {
  return render(
    <TurnTailRow
      sessionId="s1" msg={msg} anchors={ANCHORS}
      forkAnchorUuid="a1" forkIsTurnEnd={true}
      copyTextForTurn={() => 'the reply text'} onForkTurn={noop} onRewindTurn={noop}
      isRewindable={() => true}
      {...over}
    />,
  )
}

describe('TurnTailRow', () => {
  it('renders the action row: copy/fork/rewind + usage icon + ctx ring, no divider/status/cost', () => {
    const { container } = renderTail(resultMsg({ total_cost_usd: 0.0123 }))
    expect(screen.getByTitle('Copy reply')).toBeTruthy()
    expect(screen.getByTitle('Fork from here')).toBeTruthy()
    expect(screen.getByTitle('Rewind files to this turn')).toBeTruthy()
    // Usage is an informational icon (no capsule, no resting total text, not a
    // click action); the exact accounting lives in its hover/focus card.
    expect(screen.getByLabelText('Turn usage details').querySelector('svg')).toBeTruthy()
    // ctx is a bare usage ring (no capsule); its detail is mounted but collapsed
    // at rest, expanding rightward on hover. The percentage + exact counts live
    // in the detail; the container aria-label carries the meaning for AT.
    const ctxDetail = container.querySelector('.turn-tail-ctx-detail')
    expect(ctxDetail?.textContent).toContain('45%')
    expect(ctxDetail?.textContent).toContain('450,000 / 1,000,000')
    expect(ctxDetail?.getAttribute('aria-hidden')).toBe('true')
    expect(container.querySelector('.turn-tail-ctx')?.getAttribute('aria-label')).toContain('Context usage 45 percent')
    // Both data indicators carry a leading glyph (one visual family).
    expect(container.querySelector('.turn-tail-usage svg')).toBeTruthy()
    expect(container.querySelector('.turn-tail-ctx svg')).toBeTruthy()
    // The ctx glyph's fill arc encodes the usage: pathLength-100 dash, offset
    // = 100 - percentage (45% fixture → 55), same technique as the ContextOrb.
    const ctxFill = container.querySelector('.turn-tail-ctx svg circle[stroke-dashoffset]')
    expect(ctxFill?.getAttribute('stroke-dashoffset')).toBe('55')
    expect(container.querySelector('.msg.result')).toBeNull()
    expect(screen.queryByText('ok')).toBeNull()
    expect(container.textContent).not.toContain('$')
    expect(container.textContent).not.toContain('turns')
  })

  it('hover on the usage icon opens the exact-value detail card', () => {
    vi.useFakeTimers()
    try {
      renderTail(resultMsg())
      fireEvent.pointerEnter(screen.getByLabelText('Turn usage details'))
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByText('Turn usage')).toBeTruthy()
      expect(screen.getByText('275,362')).toBeTruthy()
      expect(screen.getByText('12,431')).toBeTruthy()
      expect(screen.getByText('254,000')).toBeTruthy()
      expect(screen.getByText('8,214')).toBeTruthy()
      expect(screen.getByText('87.7s')).toBeTruthy()
      expect(screen.getByText('92%')).toBeTruthy()
      // API round-trips row: the num_turns value under its label.
      expect(screen.getByText('API round-trips').nextElementSibling?.textContent).toBe('10')
    } finally {
      vi.useRealTimers()
    }
  })

  it('non-caching transport: detail shows input+output total, omits cache rows and hit rate', () => {
    vi.useFakeTimers()
    try {
      renderTail(resultMsg({ usage: { input_tokens: 1000, output_tokens: 50 } }))
      fireEvent.pointerEnter(screen.getByLabelText('Turn usage details'))
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByText('1,050')).toBeTruthy()
      expect(screen.queryByText('Cache read')).toBeNull()
      expect(screen.queryByText('Cache write')).toBeNull()
      expect(screen.queryByText('Cache hit')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fail-closed: no usage → no usage pill; no stamp → no ctx pill; buttons stay', () => {
    const { container } = renderTail(resultMsg({ usage: undefined, context_usage_lite: undefined }))
    expect(container.textContent).not.toContain('tok')
    expect(container.querySelector('.turn-tail-ctx')).toBeNull()
    expect(screen.getByTitle('Copy reply')).toBeTruthy()
  })

  it('interrupted turn: warn status pill, buttons retained', () => {
    renderTail(resultMsg({ terminal_reason: 'aborted_streaming', subtype: 'error_during_execution', is_error: true }))
    expect(screen.getByText('! interrupted')).toBeTruthy()
    expect(screen.getByTitle('Copy reply')).toBeTruthy()
    expect(screen.getByTitle('Fork from here')).toBeTruthy()
  })

  it('session-ended turn: warn status pill, no error pill or raw text', () => {
    const { container } = renderTail(resultMsg({
      terminal_reason: 'session_ended',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'Session ended before this turn completed.',
    }))
    expect(screen.getByText('! interrupted')).toBeTruthy()
    expect(screen.queryByText('✕ error')).toBeNull()
    expect(container.textContent).not.toContain('Session ended before this turn completed.')
  })

  it('anchor gating: missing anchors / unavailable rewind hide the dependent buttons', () => {
    const { unmount } = renderTail(resultMsg(), { anchors: { userUuid: null, assistantUuid: null }, forkAnchorUuid: null })
    expect(screen.queryByTitle('Copy reply')).toBeNull()
    expect(screen.queryByTitle('Fork from here')).toBeNull()
    expect(screen.queryByTitle('Rewind files to this turn')).toBeNull()
    unmount()
    renderTail(resultMsg(), { isRewindable: () => false })
    expect(screen.queryByTitle('Rewind files to this turn')).toBeNull()
    expect(screen.getByTitle('Copy reply')).toBeTruthy()
  })

  it('discard action: shown only for a recorded discard anchor and fires with the assistant uuid', () => {
    const onDiscardTurn = vi.fn()
    const first = renderTail(resultMsg(), {
      onDiscardTurn,
      isDiscardable: (uuid) => uuid === 'a1',
    })
    fireEvent.click(screen.getByTitle('Discard this message and after'))
    expect(onDiscardTurn).toHaveBeenCalledWith('a1')
    first.unmount()
    // Not a legal cut point (e.g. an interrupted turn) → no discard button.
    const second = renderTail(resultMsg(), { onDiscardTurn, isDiscardable: () => false })
    expect(screen.queryByTitle('Discard this message and after')).toBeNull()
    second.unmount()
    // No callback wired → no discard button even on a legal anchor.
    renderTail(resultMsg(), { isDiscardable: () => true })
    expect(screen.queryByTitle('Discard this message and after')).toBeNull()
  })

  it('provenance pills: local command and resume reason', () => {
    renderTail(resultMsg({ local_command: 'compact', resume_reason: 'restart' }))
    expect(screen.getByText('/compact')).toBeTruthy()
    expect(screen.getByText('resumed')).toBeTruthy()
  })

  it('empty bookend result renders nothing', () => {
    const { container } = renderTail(resultMsg({ num_turns: 0, result: '', usage: { input_tokens: 0, output_tokens: 0 } }))
    expect(container.innerHTML).toBe('')
  })

  it('error result: danger status pill + truncated error text, buttons retained', () => {
    renderTail(resultMsg({
      subtype: 'error_during_execution', is_error: true,
      result: 'API Error: 529 Overloaded — the model is currently overloaded',
    }))
    expect(screen.getByText('✕ error')).toBeTruthy()
    expect(screen.getByText(/529 Overloaded/)).toBeTruthy()
    expect(screen.getByTitle('Copy reply')).toBeTruthy()
    expect(screen.getByTitle('Fork from here')).toBeTruthy()
  })

  it('error result: the row shows the API-error summary, the raw envelope stays on hover', () => {
    // The provider body nests the real error inside escaped SSE JSON. The
    // one-line row must not show that wall; the hover card keeps it verbatim.
    const raw = 'Anthropic API 400: {"error":{"type":"upstream_error","message":"event:error\\ndata:{\\"request_id\\":\\"d32f92d3-ac9c-94da-92ca-9e391f220d92\\",\\"code\\":\\"InvalidParameter\\",\\"message\\":\\"Range of input length should be [1, 1048576]\\"}"},"request_id":"ff1148ac75692626b9822809ed087061"}'
    vi.useFakeTimers()
    try {
      const { container } = renderTail(resultMsg({ subtype: 'error_during_execution', is_error: true, result: raw }))
      const text = container.querySelector('.turn-tail-text')!
      expect(text.textContent).toBe('Anthropic API 400 · InvalidParameter: Range of input length should be [1, 1048576]')
      expect(container.textContent).not.toContain('request_id')
      fireEvent.pointerEnter(text)
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.querySelector('.hover-pop')?.textContent).toContain('d32f92d3-ac9c-94da-92ca-9e391f220d92')
    } finally {
      vi.useRealTimers()
    }
  })

  it('copy click writes the resolved text and flips the copied ink', async () => {
    const written: string[] = []
    navigator.clipboard.writeText = async (t: string) => { written.push(t) }
    renderTail(resultMsg())
    const btn = screen.getByTitle('Copy reply')
    await act(async () => { fireEvent.click(btn) })
    expect(written).toEqual(['the reply text'])
    expect(btn.classList.contains('copied')).toBe(true)
  })

  it('fork tooltip degrades when the anchor is a previous safe turn', () => {
    renderTail(resultMsg({ terminal_reason: 'aborted_tools', is_error: true }), { forkIsTurnEnd: false })
    expect(screen.getByTitle('Fork from last completed turn')).toBeTruthy()
  })

  it('renders the compact clock at the END of the row and reveals the full time on hover', () => {
    vi.useFakeTimers()
    try {
      const ms = Date.UTC(2026, 5, 1, 14, 23, 5)
      const { container } = renderTail(resultMsg({ receivedAt: ms }))
      const clock = container.querySelector('.turn-tail-clock') as HTMLElement
      expect(clock.textContent).toBe(formatCompactTimestamp(ms))
      // The clock closes the action row (DSH clock:'end' placement).
      expect(clock.parentElement?.lastElementChild).toBe(clock)
      fireEvent.pointerEnter(clock)
      act(() => { vi.advanceTimersByTime(300) })
      expect(document.querySelector('.hover-pop')?.textContent).toContain(formatFullTimestamp(ms))
    } finally {
      vi.useRealTimers()
    }
  })

  it('fail-closed: no receivedAt → no clock', () => {
    const { container } = renderTail(resultMsg())
    expect(container.querySelector('.turn-tail-clock')).toBeNull()
  })
})

describe('StatusRow', () => {
  it('renders a tone pill + truncated text with the full text on hover', () => {
    const { container } = render(
      <StatusRow tone="danger" mark="✕ error" text="API Error: 529 Overloaded" ariaLabel="system error" />,
    )
    expect(screen.getByText('✕ error')).toBeTruthy()
    expect(screen.getByText('API Error: 529 Overloaded')).toBeTruthy()
    expect(container.querySelector('.msg.result')).toBeNull()
    expect(container.querySelector('.turn-tail-danger')).toBeTruthy()
  })
  it('ok and warn tones map to their semantic classes', () => {
    const { container: ok } = render(<StatusRow tone="ok" mark="✓" ariaLabel="ok" />)
    expect(ok.querySelector('.turn-tail-ok')).toBeTruthy()
    cleanup()
    const { container: warn } = render(<StatusRow tone="warn" mark="!" ariaLabel="warn" />)
    expect(warn.querySelector('.turn-tail-warn')).toBeTruthy()
  })
})