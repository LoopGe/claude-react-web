import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { parseTaskResource } from '../../shared/resource-address'
import type { TaskRecordUi } from '../types'
import { clearResizeObserverStub, fireResize, stubResizeObserver } from '../test/resize-observer-stub'

const mockOpenResource = vi.hoisted(() => vi.fn())
vi.mock('../resources/context', () => ({ useOptionalOpenResource: () => mockOpenResource }))

// Height-animation wiring: the cap math is unit-tested in capped-height-measure.test.ts;
// here the measure is mocked to controlled heights so the wiring (observer + key
// paths, pin release) is what's under test. Mocked file-wide, but with no
// implementation it returns undefined → the hook treats it as "no measurement"
// and stands down, so the render tests above are unaffected.
const { measureMock } = vi.hoisted(() => ({ measureMock: vi.fn() }))
vi.mock('../utils/capped-height-measure', () => ({ measureCappedContentHeight: measureMock }))

// The panel's data comes from two selectors; drive them directly so the test
// is about the RENDERED counts, not the store plumbing.
const tasksRef: { current: TaskRecordUi[] } = { current: [] }
const countsRef: { current: { all: number; indicator: number } } = { current: { all: 0, indicator: 0 } }

vi.mock('../session-store/selectors', () => ({
  useSessionField: () => tasksRef.current,
  useSessionTaskCounts: () => countsRef.current,
}))
const apiPostMock = vi.hoisted(() => vi.fn())
vi.mock('../hooks/useApi', () => ({ api: { post: apiPostMock } }))
const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('../hooks/useToast', () => ({ useToast: () => toastMock }))
// Record the element each scrollbar ref receives: the DOM shape alone can't
// prove where the ref is attached (see the scroll-region test below).
const scrollbarRefEls = vi.hoisted(() => [] as Array<HTMLElement | null>)
vi.mock('../hooks/useOverlayScrollbar', () => ({
  useOverlayScrollbar: () => (el: HTMLElement | null) => { scrollbarRefEls.push(el) },
}))
vi.mock('./SubagentTranscriptDialog', () => ({ SubagentTranscriptDialog: () => null }))
// The pane body owns a WS subscription and a paged read; the panel tests only
// exercise the detail page and what it mounts, so the hook is swapped for a
// fixed window. `importActual` keeps the REAL `renderTaskOutput` — the pane
// formats chunks through it, and a hand-rolled copy here would drift from the
// wire.
const outputRef = vi.hoisted(() => ({
  current: { state: {} as Record<string, unknown>, loadEarlier: () => {} },
}))
const loadEarlierMock = vi.fn()
// Partial results make TaskResultView call the paging hook. The first page is
// enough here: this suite is about WHERE the body renders, not paging itself.
const resultStateMock = vi.hoisted(() => ({
  page: null,
  loading: false,
  error: null,
  loadPrevious: vi.fn(),
  loadNext: vi.fn(),
  retry: vi.fn(),
}))
vi.mock('../hooks/useTaskResult', () => ({ useTaskResult: () => resultStateMock }))
const tailState = (over: Record<string, unknown> = {}) => ({
  chunks: [{ at: 0, bytes: 19, channel: 'stdout' as const, text: 'hello from the tail' }],
  headAt: 0,
  total: 19,
  live: false,
  pruned: false,
  truncatedHead: false,
  capReached: false,
  loadingEarlier: false,
  exhausted: false,
  error: null,
  channelDown: false,
  channelReason: null,
  source: 'live' as const,
  resultText: null,
  ...over,
})
vi.mock('../hooks/useTaskOutputStore', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useTaskOutputStore')>('../hooks/useTaskOutputStore')
  return { ...actual, useTaskOutputStore: () => outputRef.current }
})

import { TasksPanel } from './TasksPanel'
import { countTaskActivity } from '../session-store/normalize'

function task(over: Partial<TaskRecordUi> & { taskId: string }): TaskRecordUi {
  return { description: 'work', status: 'running', updatedAt: 0, ...over }
}

function renderTasks(tasks: TaskRecordUi[]) {
  tasksRef.current = tasks
  // Derive the mocked counts with the REAL rule (countTaskActivity — what
  // useSessionTaskCounts wraps) rather than a local literal: a hand-rolled copy
  // here is the same drift this work removed from the panel itself, and it
  // would keep passing after a status is added to the canonical list.
  countsRef.current = countTaskActivity(tasks)
  return render(<TasksPanel sessionId="s1" onClose={() => {}} />)
}

// One row locator that is LOUD on both failure modes: a duplicate description
// would otherwise silently keep only the last row, and a missing one would
// surface as an opaque "cannot read properties of undefined".
function rowByDesc(container: HTMLElement, desc: string): HTMLElement {
  const matches = [...container.querySelectorAll<HTMLElement>('.tasks-row')]
    .filter((row) => row.querySelector('.tasks-row-desc')?.textContent === desc)
  if (matches.length !== 1) {
    throw new Error(`expected exactly 1 row described "${desc}", found ${matches.length}`)
  }
  return matches[0]!
}

function openDetail(container: HTMLElement, desc: string): void {
  const row = rowByDesc(container, desc)
  const view = row.querySelector<HTMLButtonElement>('.tasks-row-view-link')
  if (!view) throw new Error(`row "${desc}" has no View control`)
  fireEvent.click(view)
}

beforeEach(() => {
  apiPostMock.mockReset()
  toastMock.error.mockReset()
  toastMock.success.mockReset()
  // Terminal shell detail pages mount the output pane. Give every test a
  // settled default window; the output-lane suite overrides it page by page.
  outputRef.current = { state: tailState(), loadEarlier: loadEarlierMock }
})

describe('TasksPanel task preview entry', () => {
  it('opens the task resource from the detail page', () => {
    mockOpenResource.mockClear()
    const { container } = renderTasks([task({ taskId: 't1', description: 'build', status: 'completed', taskType: 'shell' })])
    openDetail(container, 'build')
    fireEvent.click(screen.getByRole('button', { name: 'Open in preview' }))
    expect(mockOpenResource).toHaveBeenCalledTimes(1)
    const [sessionId, address] = mockOpenResource.mock.calls[0]
    expect(sessionId).toBe('s1')
    expect(parseTaskResource(address)).toEqual({ sessionId: 's1', taskId: 't1' })
  })
})

describe('TasksPanel scroll region', () => {
  it('attaches the overlay scrollbar to the nested scroller, not the card', () => {
    // attachOverlayScrollbar appends its track to the scroller's PARENT. If the
    // card itself is the scroller, that parent is the full-bleed backdrop and
    // the `right: 0` track lands at the backdrop edge — hundreds of px from a
    // centered card on a wide panel. Pin the ref target directly.
    scrollbarRefEls.length = 0
    const { container } = renderTasks([task({ taskId: 't1' })])
    const el = scrollbarRefEls.filter((n): n is HTMLElement => n != null).at(-1)
    expect(el, 'scrollbar ref received an element').toBeTruthy()
    expect(el!.classList.contains('tasks-panel-scroll')).toBe(true)
    expect(el!.parentElement).toBe(container.querySelector('.tasks-panel'))
    expect(el!.querySelector('.tasks-panel-body')).not.toBeNull()
  })
})

describe('TasksPanel header count', () => {
  it('counts only indicator tasks — the same number the WorkingBubble pill shows', () => {
    // The invariant this whole selector exists for: the panel lists ambient
    // housekeeping (the SDK says it may appear in a tasks panel) but must not
    // count it, because the pill reads the same `indicator` value. Counting
    // `active.length` here is what made "panel says 3, bubble says 1".
    const { container } = renderTasks([
      task({ taskId: 'a' }),
      task({ taskId: 'b', ambient: true }),
      task({ taskId: 'c', skipTranscript: true }),
      task({ taskId: 'd', status: 'completed' }),
    ])
    const header = container.querySelector('.tasks-panel-count')!
    expect(header.textContent).toContain('1 running')
    expect(header.textContent).toContain('1 finished')
    // All three non-terminal tasks are still LISTED.
    expect(container.querySelectorAll('.tasks-row').length).toBe(4)
  })

  it('surfaces the ambient remainder separately instead of folding it in', () => {
    const { container } = renderTasks([
      task({ taskId: 'a' }),
      task({ taskId: 'b', ambient: true }),
      task({ taskId: 'c', ambient: true }),
    ])
    const header = container.querySelector('.tasks-panel-count')!
    expect(header.textContent).toContain('1 running')
    expect(container.querySelector('.tasks-panel-count-ambient')!.textContent).toContain('+2 ambient')
  })

  it('reads idle with no ambient hint when only ambient work is live', () => {
    // Matches the pill's digit-less ambient state: no user work to report.
    const { container } = renderTasks([task({ taskId: 'b', ambient: true })])
    const header = container.querySelector('.tasks-panel-count')!
    expect(header.textContent).toContain('idle')
    expect(header.textContent).toContain('+1 ambient')
  })

  it('shows no ambient hint when every live task is user work', () => {
    const { container } = renderTasks([task({ taskId: 'a' }), task({ taskId: 'b' })])
    expect(container.querySelector('.tasks-panel-count')!.textContent).toContain('2 running')
    expect(container.querySelector('.tasks-panel-count-ambient')).toBeNull()
  })
})

describe('TasksPanel status icons', () => {
  const svgByDesc = (container: HTMLElement, desc: string): Element => {
    const svg = rowByDesc(container, desc).querySelector('.tasks-row-icon svg')
    if (!svg) throw new Error(`row "${desc}" has no status icon`)
    return svg
  }
  const classByDesc = (container: HTMLElement, desc: string): string =>
    svgByDesc(container, desc).getAttribute('class') ?? ''

  it('gives only failed/killed the error styling — stopped renders neutral', () => {
    // The contract stated in server/session-pump.ts (reconcileTasksFromStopHook):
    // a swept record lands on `stopped` because leaving the in-flight set is not
    // proof of failure, so it must NOT look like one. This used to be expressed
    // by a `tasks-row-error` class that could never take effect (the svg carries
    // its own colour), so `stopped` fell through to the error icon along with
    // failed/killed. Locked here so the distinction can't be lost again.
    const { container } = renderTasks([
      task({ taskId: 'a', description: 'failed one', status: 'failed' }),
      task({ taskId: 'b', description: 'killed one', status: 'killed' }),
      task({ taskId: 'c', description: 'stopped one', status: 'stopped' }),
      task({ taskId: 'd', description: 'done one', status: 'completed' }),
      task({ taskId: 'e', description: 'paused one', status: 'paused' }),
      task({ taskId: 'f', description: 'live one', status: 'running' }),
    ])
    expect(classByDesc(container, 'failed one')).toContain('tasks-icon-err')
    expect(classByDesc(container, 'killed one')).toContain('tasks-icon-err')
    expect(classByDesc(container, 'stopped one')).toContain('tasks-icon-muted')
    expect(classByDesc(container, 'stopped one')).not.toContain('tasks-icon-err')
    expect(classByDesc(container, 'done one')).toContain('tasks-icon-ok')
    expect(classByDesc(container, 'paused one')).toContain('tasks-icon-muted')
    expect(classByDesc(container, 'live one')).toContain('tasks-row-spin')
  })

  it('keeps the two muted states on distinct glyphs', () => {
    const { container } = renderTasks([
      task({ taskId: 'e', description: 'paused one', status: 'paused' }),
      task({ taskId: 'c', description: 'stopped one', status: 'stopped' }),
    ])
    // Same colour class, different shapes — otherwise the two states read
    // identically and the distinction this change restored is cosmetic only.
    expect(svgByDesc(container, 'paused one').innerHTML).not.toBe(svgByDesc(container, 'stopped one').innerHTML)
  })
})

describe('TasksPanel compact roster', () => {
  it('shows the first result line as the finished-row preview', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'done one', status: 'completed', result: 'All green\nmore detail' }),
    ])
    expect(rowByDesc(container, 'done one').querySelector('.tasks-row-summary')?.textContent).toBe('All green')
  })

  it('keeps the live progress as the running-row preview', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'live one', status: 'running', progressSummary: 'Checking the anchor wiring' }),
    ])
    expect(rowByDesc(container, 'live one').querySelector('.tasks-row-summary')?.textContent).toBe('Checking the anchor wiring')
  })

  it('offers one View target and a ⋯ menu instead of four row icons', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' }),
    ])
    const row = rowByDesc(container, 'build')
    expect(row.querySelectorAll('.tasks-row-view-link')).toHaveLength(1)
    expect(row.querySelector('[aria-label="Task actions"]')).not.toBeNull()
    expect(row.querySelector('[aria-label="Show output"]')).toBeNull()
    expect(row.querySelector('[aria-label="View subagent transcript"]')).toBeNull()
  })

  it('moves the row context actions into the ⋯ menu', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'build', status: 'completed', taskType: 'shell', result: 'done' }),
    ])
    fireEvent.click(rowByDesc(container, 'build').querySelector('[aria-label="Task actions"]')!)
    expect(screen.getByRole('menuitem', { name: /Copy result/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Open in preview/ })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /Stop task/ })).toBeNull()
  })
})

describe('TasksPanel master-detail', () => {
  it('opens a task detail page and returns to an untouched roster', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'build', status: 'completed', result: 'RESULT-BODY' }),
    ])
    expect(container.querySelector('.tasks-detail')).toBeNull()
    openDetail(container, 'build')
    expect(container.querySelector('.tasks-detail')).not.toBeNull()
    expect(screen.getByRole('region', { name: 'Task details: build' })).toBeTruthy()
    expect(container.querySelectorAll('.tasks-row')).toHaveLength(0)
    expect(container.textContent).toContain('RESULT-BODY')
    fireEvent.click(screen.getByRole('button', { name: 'Back to the task list' }))
    expect(container.querySelector('.tasks-detail')).toBeNull()
    expect(rowByDesc(container, 'build')).toBeTruthy()
  })

  it('opens the page from the whole row head, not just the View button', () => {
    const { container } = renderTasks([task({ taskId: 't1', description: 'build' })])
    fireEvent.click(rowByDesc(container, 'build').querySelector('.tasks-row-head')!)
    expect(container.querySelector('.tasks-detail')).not.toBeNull()
  })

  it('shows a running note with live progress and a stop control', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'build', status: 'running', progressSummary: 'Running 51 test files…' }),
    ])
    openDetail(container, 'build')
    expect(container.querySelector('.tasks-detail-running')?.textContent).toContain('Running 51 test files…')
    fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
    expect(apiPostMock).toHaveBeenCalledWith('/sessions/s1/tasks/t1/stop', {})
  })

  it('renders a full subagent report as markdown', () => {
    const { container } = renderTasks([
      task({
        taskId: 't1',
        description: 'review',
        status: 'completed',
        subagentType: 'general-purpose',
        result: '## Verdict\n\nNo hard violations.',
      }),
    ])
    openDetail(container, 'review')
    expect(screen.getByRole('heading', { name: 'Verdict' })).toBeTruthy()
    expect(container.querySelector('.tasks-detail-card')).not.toBeNull()
  })

  it('keeps paged results on the pre-based viewer', () => {
    const { container } = renderTasks([
      task({
        taskId: 't1',
        description: 'review',
        status: 'completed',
        subagentType: 'general-purpose',
        result: undefined,
        resultRef: { totalChars: 1000, hasResult: true, isError: false, projection: 'partial', resultVersion: 1 },
      }),
    ])
    openDetail(container, 'review')
    expect(container.querySelector('.tasks-detail-md')).toBeNull()
    expect(container.querySelector('.tasks-detail-card-body .tasks-row-result')).not.toBeNull()
  })

  it('short-circuits the empty state for a terminal task with no result', () => {
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'empty', status: 'stopped' }),
    ])
    openDetail(container, 'empty')
    expect(container.querySelector('.tasks-detail-empty')?.textContent).toContain('No result was recorded.')
  })

  it('copies the full result from the detail footer', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const { container } = renderTasks([
      task({ taskId: 't1', description: 'build', status: 'completed', result: 'RESULT-BODY' }),
    ])
    openDetail(container, 'build')
    fireEvent.click(screen.getByRole('button', { name: 'Copy result' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('RESULT-BODY'))
    expect(toastMock.success).toHaveBeenCalled()
  })
})

describe('TasksPanel filters and finished fold', () => {
  it('filters the roster to running or finished without losing the sections', () => {
    renderTasks([
      task({ taskId: 'live', description: 'live one', status: 'running' }),
      task({ taskId: 'done', description: 'done one', status: 'completed' }),
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Finished' }))
    expect(screen.queryByText('live one')).toBeNull()
    expect(screen.getByText('done one')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Running' }))
    expect(screen.getByText('live one')).toBeTruthy()
    expect(screen.queryByText('done one')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    expect(screen.getByText('live one')).toBeTruthy()
    expect(screen.getByText('done one')).toBeTruthy()
  })

  it('folds the finished section without touching the live section', () => {
    renderTasks([
      task({ taskId: 'live', description: 'live one', status: 'running' }),
      task({ taskId: 'done', description: 'done one', status: 'completed' }),
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Toggle finished tasks' }))
    expect(screen.queryByText('done one')).toBeNull()
    expect(screen.getByText('live one')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Toggle finished tasks' }))
    expect(screen.getByText('done one')).toBeTruthy()
  })

  it('explains an empty filter instead of showing a blank pane', () => {
    renderTasks([task({ taskId: 'live', description: 'live one', status: 'running' })])
    fireEvent.click(screen.getByRole('button', { name: 'Finished' }))
    expect(screen.getByText('No finished tasks.')).toBeTruthy()
  })
})

describe('TasksPanel height animation', () => {
  beforeEach(() => {
    measureMock.mockReset()
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    stubResizeObserver()
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  })

  afterEach(() => {
    clearResizeObserverStub()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('tweens the scroll region height on a content-driven resize', () => {
    let height = 100
    measureMock.mockImplementation(() => height)
    const { container } = renderTasks([task({ taskId: 't1' })])
    const box = container.querySelector<HTMLElement>('.tasks-panel-scroll')!
    const content = container.querySelector<HTMLElement>('.tasks-panel-body')!
    height = 300
    fireResize(content)
    expect(box.classList.contains('auto-height-animating')).toBe(true)
    expect(box.style.height).toBe('100px')
  })

  it('releases the pin when the tween finishes', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { cb(0); return 0 })
    let height = 100
    measureMock.mockImplementation(() => height)
    const { container } = renderTasks([task({ taskId: 't1' })])
    const box = container.querySelector<HTMLElement>('.tasks-panel-scroll')!
    const content = container.querySelector<HTMLElement>('.tasks-panel-body')!
    height = 300
    fireResize(content)
    expect(box.style.height).toBe('300px')
    act(() => {
      const evt = new Event('transitionend', { bubbles: true })
      Object.defineProperty(evt, 'propertyName', { value: 'height' })
      box.dispatchEvent(evt)
    })
    expect(box.classList.contains('auto-height-animating')).toBe(false)
    expect(box.style.height).toBe('')
  })
})

describe('TasksPanel output lane', () => {
  beforeEach(() => {
    loadEarlierMock.mockReset()
    outputRef.current = { state: tailState({ live: true }), loadEarlier: loadEarlierMock }
  })

  it('watches a running shell row live on its detail page', () => {
    const { container } = renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    expect(screen.queryByText('hello from the tail')).toBeNull()
    openDetail(container, 'build')
    expect(screen.getByText('hello from the tail')).toBeTruthy()
    expect(screen.getByLabelText('Streaming')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy output' })).toBeTruthy()
  })

  it('hides the output lane when the provider has no byte lane', () => {
    tasksRef.current = [task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })]
    countsRef.current = countTaskActivity(tasksRef.current)
    const { container } = render(<TasksPanel sessionId="s1" liveOutputSupported={false} onClose={() => {}} />)
    openDetail(container, 'build')
    expect(screen.queryByText('hello from the tail')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy output' })).toBeNull()
  })

  it('replaces the capped result with the output pane on a terminal shell row', () => {
    // The spool is the richer surface and the capped model string already rides
    // the transcript's completion injection, so the detail offers ONE body.
    // The run's final frame already closed the stream, so the window is static.
    outputRef.current = { state: tailState({ live: false }), loadEarlier: loadEarlierMock }
    const { container } = renderTasks([{
      taskId: 't1', description: 'build', status: 'completed', taskType: 'shell',
      exitCode: 2, result: 'THE-CAPPED-RESULT', updatedAt: 1, startedAt: 0, endedAt: 5,
    }] as TaskRecordUi[])
    openDetail(container, 'build')
    expect(container.textContent).toContain('hello from the tail')
    expect(container.textContent).toContain('exit 2')
    expect(container.textContent).not.toContain('THE-CAPPED-RESULT')
    // Terminal → no live chip.
    expect(screen.queryByLabelText('Streaming')).toBeNull()
  })

  it('offers Load earlier only when the window starts past byte 0', () => {
    outputRef.current = { state: tailState({ headAt: 100, total: 200 }), loadEarlier: loadEarlierMock }
    const { container } = renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    openDetail(container, 'build')
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }))
    expect(loadEarlierMock).toHaveBeenCalledTimes(1)
  })

  it('drops the Load earlier button at the run start, at the pane cap and once exhausted', () => {
    for (const state of [tailState(), tailState({ headAt: 5, capReached: true, exhausted: true })]) {
      outputRef.current = { state, loadEarlier: loadEarlierMock }
      const { container, unmount } = renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
      openDetail(container, 'build')
      expect(screen.queryByRole('button', { name: 'Load earlier' })).toBeNull()
      unmount()
    }
  })

  it('renders the pane notes: dropped head, pruned start, pane cap and write error', () => {
    outputRef.current = {
      state: tailState({ truncatedHead: true, pruned: true, exhausted: true, capReached: true, error: 'ENOSPC' }),
      loadEarlier: loadEarlierMock,
    }
    const { container } = renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    openDetail(container, 'build')
    expect(container.textContent).toContain('The head of this view was dropped to keep it bounded.')
    expect(container.textContent).toContain('Earlier output was dropped to keep the run bounded.')
    expect(container.textContent).toContain('Older output not loaded — the pane keeps 1 MiB.')
    expect(container.querySelector('.task-output-error')?.textContent).toBe('ENOSPC')
  })

  it('shows the empty state that matches the run lifecycle', () => {
    outputRef.current = { state: tailState({ chunks: [], live: true }), loadEarlier: loadEarlierMock }
    const live = renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    openDetail(live.container, 'build')
    expect(live.getByText('Waiting for output…')).toBeTruthy()
    live.unmount()

    outputRef.current = { state: tailState({ chunks: [], live: false }), loadEarlier: loadEarlierMock }
    const done = renderTasks([task({ taskId: 't2', description: 'watch', status: 'completed', taskType: 'monitor' })])
    openDetail(done.container, 'watch')
    expect(done.getByText('No output was captured.')).toBeTruthy()
    done.unmount()
  })

  it('renders ANSI output through AnsiText instead of leaking escape codes', () => {
    outputRef.current = {
      state: tailState({ chunks: [{ at: 0, bytes: 18, channel: 'stdout', text: '\u001b[31mred\u001b[0m' }] }),
      loadEarlier: loadEarlierMock,
    }
    const { container } = renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    openDetail(container, 'build')
    expect(container.textContent).toContain('red')
    expect(container.textContent).not.toContain('\u001b')
    expect(container.querySelector('.task-output-text span')).not.toBeNull()
  })

  it('shows the saved result when a settled run never delivers a live window', () => {
    // A saved run from an earlier process can leave the channel open with no
    // reset frame. A terminal record must not sit on "live / waiting" forever.
    outputRef.current = { state: tailState({ chunks: [], live: true }), loadEarlier: loadEarlierMock }
    const { container } = renderTasks([task({
      taskId: 't1', description: 'build', status: 'completed', taskType: 'shell', result: 'SAVED-RESULT',
    })])
    openDetail(container, 'build')
    expect(container.textContent).toContain('SAVED-RESULT')
    expect(container.textContent).toContain('Showing the saved result')
    expect(screen.queryByLabelText('Streaming')).toBeNull()
    expect(screen.queryByText('Waiting for output…')).toBeNull()
  })

  it('explains a refused live channel and shows the fallback body', () => {
    // A run from an earlier server process: the live channel is gone, and the
    // pane says why instead of leaving "live / waiting for output" on screen.
    outputRef.current = {
      state: tailState({ live: false, channelDown: true, channelReason: 'task-not-live', source: 'spool' }),
      loadEarlier: loadEarlierMock,
    }
    const saved = renderTasks([task({ taskId: 't1', description: 'build', status: 'completed', taskType: 'shell' })])
    openDetail(saved.container, 'build')
    expect(saved.getByText('hello from the tail')).toBeTruthy()
    expect(saved.getByText('Live output is unavailable; showing the saved run output.')).toBeTruthy()
    expect(saved.queryByLabelText('Streaming')).toBeNull()
    saved.unmount()

    outputRef.current = {
      state: tailState({
        chunks: [], live: false, channelDown: true, channelReason: 'task-not-live',
        source: 'result', resultText: 'command timed out after 120000ms\n200',
      }),
      loadEarlier: loadEarlierMock,
    }
    const capped = renderTasks([task({ taskId: 't2', description: 'timeout', status: 'completed', taskType: 'shell' })])
    openDetail(capped.container, 'timeout')
    expect(capped.container.textContent).toContain('command timed out after 120000ms')
    expect(capped.container.textContent).toContain('200')
    expect(capped.getByText('Live output is unavailable; showing the task result (may be truncated).')).toBeTruthy()
    capped.unmount()

    outputRef.current = {
      state: tailState({ chunks: [], live: false, channelDown: true, channelReason: 'session-dormant', source: 'none' }),
      loadEarlier: loadEarlierMock,
    }
    const gone = renderTasks([task({ taskId: 't3', description: 'asleep', status: 'completed', taskType: 'shell' })])
    openDetail(gone.container, 'asleep')
    expect(gone.getByText(/The session is asleep — live output is unavailable/)).toBeTruthy()
    gone.unmount()

    // A spool that exists but holds no visible records is "no output", not
    // "nothing was found" — the run itself is saved.
    outputRef.current = {
      state: tailState({ chunks: [], live: false, channelDown: true, channelReason: 'task-not-live', source: 'spool' }),
      loadEarlier: loadEarlierMock,
    }
    const emptyRuns = renderTasks([task({ taskId: 't4', description: 'empty shell', status: 'completed', taskType: 'shell' })])
    openDetail(emptyRuns.container, 'empty shell')
    expect(emptyRuns.getByText('No output was captured.')).toBeTruthy()
    emptyRuns.unmount()
  })

  it('opens a RUNNING subagent transcript from the detail footer when live frames exist', () => {
    const { container } = renderTasks([task({ taskId: 'a1', description: 'explore', status: 'running', taskType: 'subagent', subagentType: 'Explore' })])
    openDetail(container, 'explore')
    expect(screen.getByRole('button', { name: 'View transcript' })).toBeTruthy()
  })

  it('keeps the subagent transcript closed for a running row without live frames', () => {
    tasksRef.current = [task({ taskId: 'a1', description: 'explore', status: 'running', taskType: 'subagent' })]
    countsRef.current = countTaskActivity(tasksRef.current)
    const { container } = render(<TasksPanel sessionId="s1" liveOutputSupported={false} onClose={() => {}} />)
    openDetail(container, 'explore')
    expect(screen.queryByRole('button', { name: 'View transcript' })).toBeNull()
  })
})