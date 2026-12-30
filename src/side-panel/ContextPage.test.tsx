import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { ContextUsage } from '../types/context-usage'
import type { ContextRawInfo } from '../../shared/context-usage'

const mock = vi.hoisted(() => ({
  lite: null as ContextUsage | null,
  detailed: null as ContextUsage | null,
  loading: false,
  error: false,
  retry: vi.fn(),
  raw: null as ContextRawInfo | null,
}))

vi.mock('../session-store/selectors', () => ({
  useSessionField: () => mock.lite,
}))
vi.mock('../hooks/useDetailedContextUsage', () => ({
  useDetailedContextUsage: () => ({
    detailed: mock.detailed,
    loading: mock.loading,
    error: mock.error,
    retry: mock.retry,
  }),
}))
vi.mock('../hooks/useContextRaw', () => ({
  useContextRawIndex: () => ({
    raw: mock.raw,
    loading: false,
    error: false,
    retry: vi.fn(),
  }),
  useContextRawPart: () => ({
    part: { ok: true, meta: 'text', text: 'hello from part', chars: 15 },
    loading: false,
    error: false,
    retry: vi.fn(),
  }),
}))

import { ContextPage } from './ContextPage'

const liveSession = {
  id: 's1',
  title: 'Alpha',
  cwd: '/repo',
  model: 'test-model',
  permissionMode: 'default',
  running: true,
  terminated: false,
} as SessionInfo

const liteUsage: ContextUsage = {
  totalTokens: 40_000,
  maxTokens: 200_000,
  rawMaxTokens: 200_000,
  percentage: 20,
  autoCompactThreshold: 160_000,
  autoCompactEnabled: true,
  model: 'test-model',
}

const detailedUsage: ContextUsage = {
  window: {
    measured: 40_000,
    limit: 200_000,
    compactionTrigger: 160_000,
    reserve: 40_000,
    lastOutput: 200,
    lastReasoning: 100,
    model: 'test-model',
  },
  compacted: false,
  compactionCount: 0,
  estimatedTotal: 40_000,
  reconcile: { kind: 'under', residualPct: 0 },
  unattributedTokens: 0,
  media: { count: 0, bytes: 0, dims: [] },
  cache: {
    last: { input: 6_000, cacheRead: 30_000, cacheWrite: 4_000 },
    session: { input: 12_000, cacheRead: 60_000, cacheWrite: 8_000 },
    misses: 0,
  },
  steps: [
    {
      seq: 2,
      messageId: 'a2',
      model: 'test-model',
      prompt: 40_000,
      input: 6_000,
      output: 200,
      reasoning: 100,
      cacheRead: 30_000,
      cacheWrite: 4_000,
      delta: 40_000,
      primary: 'chat',
      label: 'hello',
    },
  ],
  buckets: [
    {
      id: 'chat',
      tokens: 27_000,
      estimatedTokens: 27_000,
      count: 1,
      items: [
        { id: 'user:1', label: 'Hello', tokens: 27_000, chars: 5, ref: { kind: 'part', messageId: 'u1', blockIndex: 0 } },
      ],
    },
    {
      id: 'baseline',
      tokens: 4_000,
      estimatedTokens: 4_000,
      count: 1,
      items: [
        { id: 'sys:base', label: 'Base harness prompt', labelKey: 'contextItem.basePrompt', tokens: 4_000, chars: 100, ref: { kind: 'system', source: 'core/system', index: 0 } },
      ],
    },
    {
      id: 'tool_catalog',
      tokens: 6_000,
      estimatedTokens: 6_000,
      count: 1,
      items: [
        { id: 'tool:Read', label: 'Read', tokens: 6_000, chars: 300, ref: { kind: 'tools', name: 'Read' } },
      ],
    },
    {
      id: 'skills',
      tokens: 2_400,
      estimatedTokens: 2_400,
      count: 1,
      items: [
        { id: 'skill:1', label: 'demo', hint: 'catalog', tokens: 2_400, chars: 100, ref: { kind: 'part', messageId: 's1', blockIndex: 0 } },
      ],
    },
    {
      id: 'files',
      tokens: 600,
      estimatedTokens: 600,
      count: 2,
      inTok: 200,
      outTok: 400,
      items: [
        { id: 'tool:c1', label: 'src/a.ts', hint: 'Read', tokens: 600, chars: 20, inTok: 200, outTok: 400, ref: { kind: 'tool', messageId: 'a3', blockIndex: 0, toolCallId: 'c1', toolName: 'Read' } },
      ],
    },
  ],
}

const rawInfo: ContextRawInfo = {
  sessionId: 's1',
  throughSeq: 3,
  source: 'live',
  model: 'test-model',
  measuredPrompt: 40_000,
  parts: [
    {
      index: 0,
      slot: 'system',
      wire: 'system[0]',
      role: 'system',
      category: 'baseline',
      title: 'Base harness prompt',
      chars: 100,
      tokens: 4_000,
      offsetTokens: 0,
      text: 'BASE PROMPT',
      ref: { kind: 'system', source: 'core/system', index: 0 },
    },
    {
      index: 1,
      slot: 'messages',
      wire: 'messages[0]',
      role: 'user',
      category: 'chat',
      title: 'Hello',
      chars: 5,
      tokens: 27_000,
      offsetTokens: 4_000,
      ref: { kind: 'part', messageId: 'u1', blockIndex: 0 },
    },
    {
      index: 2,
      slot: 'messages',
      wire: 'messages[2]',
      role: 'assistant',
      category: 'files',
      title: 'src/a.ts',
      chars: 20,
      tokens: 600,
      offsetTokens: 31_000,
      meta: 'Read',
      ref: { kind: 'tool', messageId: 'a3', blockIndex: 0, toolCallId: 'c1', toolName: 'Read' },
    },
  ],
}

beforeEach(() => {
  mock.lite = liteUsage
  mock.detailed = detailedUsage
  mock.loading = false
  mock.error = false
  mock.raw = rawInfo
  mock.retry.mockClear()
  sessionStorage.clear()
})

describe('ContextPage', () => {
  it('renders the window header, rail, map, temporal strip and grouped ledger', () => {
    const { container } = render(<ContextPage session={liveSession} />)

    expect(screen.getByText('Context window')).toBeTruthy()
    expect(screen.getByText('20%')).toBeTruthy()
    expect(screen.getByText('40k / 200k')).toBeTruthy()
    expect(screen.getByText('Auto-compacts at 160k')).toBeTruthy()
    expect(screen.getByText('Free 120k')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cache hit 75%' })).toBeTruthy()
    expect(screen.getByText('test-model')).toBeTruthy()

    // Rail has one segment per non-zero bucket plus free; the compaction
    // reserve stays bare track (the threshold tick marks it) — no buffer
    // segment / tone.
    expect(container.querySelector('.ctx-rail [data-ctx-tone="buffer"]')).toBeNull()
    expect(container.querySelectorAll('.ctx-rail .ctx-page-seg').length).toBeGreaterThanOrEqual(4)

    // Proportional map tiles carry their bucket labels.
    expect(screen.getByRole('button', { name: /Messages · 27k/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /System prompt · 4\.0k/ })).toBeTruthy()

    // Temporal card starts in Added mode.
    expect(screen.getByText('Added over time')).toBeTruthy()

    // Ledger groups + rows.
    expect(screen.getByText('Session')).toBeTruthy()
    expect(screen.getByText('Config & rules')).toBeTruthy()
    expect(screen.getAllByText('Files').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Tool catalog').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Skills').length).toBeGreaterThan(0)
    expect(screen.getAllByText('System prompt').length).toBeGreaterThan(0)
  })

  it('keeps Added-chart bars inside the plot when the first prompt dwarfs the deltas', () => {
    const baseStep = detailedUsage.steps![0]!
    mock.detailed = {
      ...detailedUsage,
      steps: [
        { ...baseStep, seq: 1, prompt: 88_000, delta: 88_000 },
        { ...baseStep, seq: 2, prompt: 99_000, delta: 11_000 },
        { ...baseStep, seq: 3, prompt: 100_000, delta: 1_000 },
        { ...baseStep, seq: 4, prompt: 100_500, delta: 500 },
      ],
    }
    const { container } = render(<ContextPage session={liveSession} />)
    const bars = [...container.querySelectorAll<HTMLElement>('.ctx-temporal-bar:not(.empty)')]
    expect(bars.length).toBe(4)
    for (const bar of bars) {
      expect(parseInt(bar.style.height, 10)).toBeLessThanOrEqual(40)
    }
  })

  it('expands ledger items and opens the raw inspector on an item', async () => {
    render(<ContextPage session={liveSession} />)
    const filesRow = screen.getByText('Files').closest('button')!
    fireEvent.click(filesRow)
    expect(screen.getByText('src/a.ts')).toBeTruthy()
    expect(screen.getByText('33% in')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Inspect src/a.ts' }))
    // ContextRawModal is lazy (on-demand chunk): wait for it to land.
    expect(await screen.findByText('Raw context', undefined, { timeout: 5000 })).toBeTruthy()
    expect(screen.getByText(/messages\[2\]/)).toBeTruthy()
    expect(screen.getByText('hello from part')).toBeTruthy()
  })

  it('toggles the cache time mode from the header cache button', () => {
    render(<ContextPage session={liveSession} />)
    const cacheBtn = screen.getByRole('button', { name: 'Cache hit 75%' })
    fireEvent.click(cacheBtn)
    expect(screen.getByText('Cache hit rate')).toBeTruthy()
    fireEvent.click(cacheBtn)
    expect(screen.getByText('Added over time')).toBeTruthy()
  })

  it('suppresses the map and shows a warning on estimate mismatch', () => {
    mock.detailed = { ...detailedUsage, reconcile: { kind: 'mismatch', overPct: 30 } }
    render(<ContextPage session={liveSession} />)
    expect(screen.getByText(/Estimates exceed the model total by 30%/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Messages · 27k/ })).toBeNull()
    expect(screen.getByText('Added over time')).toBeTruthy()
  })

  it('refreshes the detailed breakdown through the retry hook', () => {
    render(<ContextPage session={liveSession} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh context breakdown' }))
    expect(mock.retry).toHaveBeenCalledTimes(1)
  })

  it('shows refresh/load failure hints with retry links', () => {
    mock.error = true
    const { rerender } = render(<ContextPage session={liveSession} />)
    expect(screen.getByText(/Couldn't refresh the breakdown/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mock.retry).toHaveBeenCalledTimes(1)

    mock.detailed = null
    rerender(<ContextPage session={liveSession} />)
    expect(screen.getByText(/Couldn't load the breakdown/)).toBeTruthy()
  })

  it('lets a dormant session render the lite summary with disabled actions and a resume hint', () => {
    const dormant = { ...liveSession, running: false, phase: 'dormant' } as SessionInfo
    mock.detailed = null
    render(<ContextPage session={dormant} />)
    expect(screen.getByText('20%')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Refresh context breakdown' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Raw' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getAllByText('Resume the session to load the context breakdown.').length).toBeGreaterThan(0)
  })

  it('shows the empty state when no usage snapshot exists', () => {
    mock.lite = null
    mock.detailed = null
    render(<ContextPage session={liveSession} />)
    expect(screen.getByText('No context usage yet.')).toBeTruthy()
  })
})
