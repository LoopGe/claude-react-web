import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import type { SessionInfo } from '../types'
import type { ContextUsage } from '../types/context-usage'

const mock = vi.hoisted(() => ({
  lite: null as ContextUsage | null,
  detailed: null as ContextUsage | null,
  loading: false,
  error: false,
  retry: vi.fn(),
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
  categories: [
    { name: 'System prompt', tokens: 4_000, kind: 'used' },
    { name: 'System tools', tokens: 6_000, kind: 'used' },
    { name: 'MCP tools', tokens: 1_000, kind: 'used' },
    { name: 'MCP server instructions', tokens: 200, kind: 'used' },
    { name: 'Skills', tokens: 400, kind: 'used' },
    { name: 'Memory Files', tokens: 1_200, kind: 'used' },
    { name: 'Memory', tokens: 200, kind: 'used' },
    { name: 'Messages', tokens: 27_000, kind: 'used' },
    { name: 'Zero row', tokens: 0, kind: 'used' },
    { name: 'Autocompact buffer', tokens: 40_000, kind: 'buffer' },
    { name: 'Free space', tokens: 120_000, kind: 'free' },
  ],
  skills: {
    includedSkills: 2,
    totalSkills: 2,
    tokenCount: 400,
    skillFrontmatter: [
      { name: 'small', source: 'userSettings', tokens: 120 },
      { name: 'big', source: 'plugin', pluginName: 'demo', tokens: 280 },
    ],
  },
  mcpTools: [
    { name: 'search', serverName: 'Exa', tokens: 700, isLoaded: true },
    { name: 'fetch', serverName: 'exa', tokens: 300, isLoaded: true },
  ],
  memoryFiles: [
    { path: '/repo/AGENTS.md', type: 'Project', tokens: 900 },
    { path: '/home/me/.claude/CLAUDE.md', type: 'User', tokens: 300 },
  ],
}

beforeEach(() => {
  mock.lite = liteUsage
  mock.detailed = detailedUsage
  mock.loading = false
  mock.error = false
  mock.retry.mockClear()
})

describe('ContextPage', () => {
  it('renders the window summary, grouped breakdown and share-of-used percentages', () => {
    const { container } = render(<ContextPage session={liveSession} />)

    expect(screen.getByText('Context window')).toBeTruthy()
    expect(screen.getByText('20%')).toBeTruthy()
    expect(screen.getByText('40k / 200k')).toBeTruthy()
    expect(screen.getByText('Auto-compacts at 160k')).toBeTruthy()
    expect(screen.getByText('Reserve 40k · Free 120k')).toBeTruthy()
    expect(screen.getByText('Session')).toBeTruthy()
    expect(screen.getByText('Config & rules')).toBeTruthy()
    expect(screen.getByText('Messages')).toBeTruthy()
    expect(screen.getByText('Tool catalog')).toBeTruthy()
    expect(screen.getByText('68%')).toBeTruthy()
    expect(screen.getByText('15%')).toBeTruthy()
    expect(screen.queryByText('Zero row')).toBeNull()
    expect(screen.getByText('test-model')).toBeTruthy()

    // One segment per non-zero used row plus buffer and free.
    expect(container.querySelectorAll('.ctx-page-seg')).toHaveLength(10)
  })

  it('renders the compaction checkpoint row under Session', () => {
    mock.lite = {
      totalTokens: 10_000,
      maxTokens: 100_000,
      rawMaxTokens: 100_000,
      percentage: 10,
      model: 'test-model',
    }
    mock.detailed = {
      categories: [
        { name: 'System prompt', tokens: 1_000, kind: 'used' },
        { name: 'Compaction checkpoint', tokens: 5_000, kind: 'used' },
        { name: 'Messages', tokens: 4_000, kind: 'used' },
      ],
    }
    render(<ContextPage session={liveSession} />)

    const sessionGroup = screen.getByText('Session').closest('.ctx-page-group') as HTMLElement
    const configGroup = screen.getByText('Config & rules').closest('.ctx-page-group') as HTMLElement
    expect(sessionGroup.textContent).toContain('Compaction checkpoint')
    expect(sessionGroup.textContent).toContain('Messages')
    expect(sessionGroup.textContent).toContain('50%')
    expect(configGroup.textContent).toContain('System prompt')
    expect(configGroup.textContent).not.toContain('Compaction checkpoint')
  })

  it('expands drill-down rows for skills, MCP servers and memory files', () => {
    render(<ContextPage session={liveSession} />)

    fireEvent.click(screen.getByRole('button', { name: 'Show details for Skills' }))
    expect(screen.getByText('big')).toBeTruthy()
    expect(screen.getByText('small')).toBeTruthy()
    expect(screen.getByText('demo')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Hide details for Skills' }).getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Show details for MCP tools' }))
    expect(screen.getByText('Exa')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show details for Memory files' }))
    expect(screen.getByText('AGENTS.md')).toBeTruthy()
    expect(screen.getByText('CLAUDE.md')).toBeTruthy()
    expect(screen.getByText('Project')).toBeTruthy()

    // Collapsing hides the children again.
    fireEvent.click(screen.getByRole('button', { name: 'Hide details for Skills' }))
    expect(screen.queryByText('big')).toBeNull()
  })

  it('toggles the raw JSON view', () => {
    const { container } = render(<ContextPage session={liveSession} />)
    const toggle = screen.getByRole('button', { name: 'Raw' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.ctx-page-raw')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('Raw context usage')).toBeTruthy()
    expect(container.querySelector('.ctx-page-raw')?.textContent).toContain('"totalTokens": 40000')
  })

  it('refreshes the detailed breakdown through the retry hook', () => {
    render(<ContextPage session={liveSession} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh context breakdown' }))
    expect(mock.retry).toHaveBeenCalledTimes(1)
  })

  it('shows the refresh-failed hint with a retry link when detailed rows are already present', () => {
    mock.error = true
    render(<ContextPage session={liveSession} />)
    expect(screen.getByText(/Couldn't refresh the breakdown/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mock.retry).toHaveBeenCalledTimes(1)
  })

  it('shows the load-failed hint when no detailed rows exist', () => {
    mock.detailed = null
    mock.error = true
    render(<ContextPage session={liveSession} />)
    expect(screen.getByText(/Couldn't load the breakdown/)).toBeTruthy()
  })

  it('lets a dormant session render the lite summary with the resume hint', () => {
    const dormant = { ...liveSession, running: false, phase: 'dormant' } as SessionInfo
    mock.detailed = null
    render(<ContextPage session={dormant} />)
    expect(screen.getByText('20%')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: 'Refresh context breakdown' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(screen.getAllByText('Resume the session to load the context breakdown.').length).toBeGreaterThan(0)
  })

  it('shows the empty state when no usage snapshot exists', () => {
    mock.lite = null
    mock.detailed = null
    render(<ContextPage session={liveSession} />)
    expect(screen.getByText('No context usage yet.')).toBeTruthy()
  })
})
