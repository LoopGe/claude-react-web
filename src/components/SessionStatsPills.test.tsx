import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import type { SessionStats } from '../../shared/session-stats'

vi.mock('../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

import { api } from '../hooks/useApi'
import { SessionStatsPills } from './SessionStatsPills'
import { getSessionStore } from '../session-store/selectors'
import { sessionStoreRegistry } from '../session-store/registry'

const apiGet = api.get as ReturnType<typeof vi.fn>

class ResizeObserverMock {
  observe() {}
  disconnect() {}
}

function stats(overrides: Partial<SessionStats> = {}): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...overrides,
  }
}

const SID = 'stats-session'

/** happy-dom returns a 0×0 rect; useAnchorPosition hides the popover for a
 *  zero-sized trigger, so give the pill a real rect before opening. */
function stubTriggerRect(el: HTMLElement) {
  el.getBoundingClientRect = () => ({
    left: 20,
    top: 200,
    right: 220,
    bottom: 220,
    width: 200,
    height: 20,
    x: 20,
    y: 200,
    toJSON: () => ({}),
  }) as DOMRect
}

function push(raw: SessionStats) {
  act(() => { getSessionStore(SID).dispatch({ type: 'SESSION_STATS', stats: raw }) })
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverMock)
  apiGet.mockReset()
  apiGet.mockResolvedValue({ stats: null })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await sessionStoreRegistry.clear()
})

describe('SessionStatsPills', () => {
  it('renders nothing until a snapshot arrives and hydrates once from REST', async () => {
    const hydrated = stats({
      turns: 1,
      steps: 1,
      decodeMs: 3_000,
      decodeTokens: 570,
      usage: { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 19, cacheWriteTokens: 0 },
    })
    apiGet.mockResolvedValue({ stats: hydrated })
    const { container } = render(<SessionStatsPills sessionId={SID} />)
    // Nothing pushed yet: the strip stays unmounted while the REST read runs.
    expect(container.querySelector('.composer-stats')).toBeNull()
    await waitFor(() => expect(container.querySelector('.composer-stats')).not.toBeNull())
    expect(apiGet).toHaveBeenCalledWith(`/sessions/${SID}/stats`)
    expect(container.textContent).toContain('1 turns 1 steps')
    expect(container.textContent).toContain('190 tok/s')
    expect(container.textContent).toContain('139 tok')
    expect(getSessionStore(SID).getSnapshot().sessionStats).toEqual(hydrated)
  })

  it('renders both readings and opens the two detail dialogs on click', () => {
    const { container, getByRole, queryByRole } = render(<SessionStatsPills sessionId={SID} />)
    push(stats({
      turns: 1,
      steps: 2,
      llmMs: 3_800,
      toolMs: 1_500,
      ttftMs: 1_600,
      ttftSteps: 2,
      decodeMs: 3_000,
      decodeTokens: 60,
      usage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 3 },
    }))
    const row = container.querySelector('.composer-stats') as HTMLElement
    expect(row.textContent).toContain('1 turns 2 steps')
    expect(row.textContent).toContain('20 tok/s')
    expect(row.textContent).toContain('108 tok')
    expect(row.textContent).toContain('Cache hit 87%')

    // Activity dialog: LLM time / tool time / avg TTFT / TPS rows.
    const activityButton = getByRole('button', { name: '1 turns 2 steps · 20 tok/s' })
    stubTriggerRect(activityButton)
    fireEvent.click(activityButton)
    const activityDialog = getByRole('dialog', { name: 'Session statistics' })
    expect(activityDialog.textContent).toContain('1 turns 2 steps')
    expect(activityDialog.textContent).toContain('LLM time')
    expect(activityDialog.textContent).toContain('3.8s')
    expect(activityDialog.textContent).toContain('Tool time')
    expect(activityDialog.textContent).toContain('1.5s')
    expect(activityDialog.textContent).toContain('Avg time to first token (TTFT)')
    expect(activityDialog.textContent).toContain('0.8s')
    expect(activityDialog.textContent).toContain('Tokens per second (TPS)')
    expect(activityDialog.textContent).toContain('20 tok/s')

    // Clicking a sibling pill closes the first dialog before opening its own.
    const usageButton = getByRole('button', { name: '108 tok · Cache hit 87%' })
    stubTriggerRect(usageButton)
    fireEvent.mouseDown(usageButton)
    fireEvent.click(usageButton)
    const usageDialog = getByRole('dialog', { name: 'Token usage' })
    expect(queryByRole('dialog', { name: 'Session statistics' })).toBeNull()
    expect(usageDialog.textContent).toContain('108 tok')
    expect(usageDialog.textContent).toContain('Cache hit')
    expect(usageDialog.textContent).toContain('87%')
    expect(usageDialog.textContent).toContain('Uncached input')
    expect(usageDialog.textContent).toContain('Cached input')
    expect(usageDialog.textContent).toContain('Cache write')
    expect(usageDialog.textContent).toContain('Output')
  })

  it('keeps the activity pill clickable with a note when the log carries no timing', () => {
    const { container, getByRole } = render(<SessionStatsPills sessionId={SID} />)
    push(stats({
      turns: 1,
      steps: 1,
      usage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }))
    const row = container.querySelector('.composer-stats') as HTMLElement
    expect(row.textContent).toContain('1 turns 1 steps')
    expect(row.textContent).not.toContain('tok/s')
    expect(row.querySelectorAll('button')).toHaveLength(2)
    // Cache hit over 15 prompt input tokens = 0%, still rendered in the reading.
    expect(row.textContent).toContain('Cache hit 0%')

    const activityButton = getByRole('button', { name: '1 turns 1 steps' })
    stubTriggerRect(activityButton)
    fireEvent.click(activityButton)
    const activityDialog = getByRole('dialog', { name: 'Session statistics' })
    expect(activityDialog.textContent).toContain('1 turns 1 steps')
    expect(activityDialog.textContent).toContain('No timing data recorded for this session')
  })

  it('renders nothing for a session without activity', () => {
    const { container } = render(<SessionStatsPills sessionId={SID} />)
    push(stats())
    expect(container.querySelector('.composer-stats')).toBeNull()
  })

  it('a late REST hydrate does not overwrite a newer live push', async () => {
    let resolve!: (value: unknown) => void
    apiGet.mockReturnValue(new Promise((r) => { resolve = r }))
    const usage = { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const live = stats({ turns: 1, steps: 1, usage })
    const stale = stats({ turns: 9, steps: 9, usage })
    const { container } = render(<SessionStatsPills sessionId={SID} />)
    await waitFor(() => expect(apiGet).toHaveBeenCalled())
    await act(async () => {
      // The WS push lands first; the REST snapshot resolving after it is older.
      push(live)
      resolve({ stats: stale })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(getSessionStore(SID).getSnapshot().sessionStats).toEqual(live)
    expect(container.textContent).toContain('1 turns 1 steps')
  })
})