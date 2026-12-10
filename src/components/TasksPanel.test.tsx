import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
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
vi.mock('../hooks/useApi', () => ({ api: { post: vi.fn() } }))
vi.mock('../hooks/useToast', () => ({ useToast: () => ({ error: vi.fn() }) }))
// Record the element each scrollbar ref receives: the DOM shape alone can't
// prove where the ref is attached (see the scroll-region test below).
const scrollbarRefEls = vi.hoisted(() => [] as Array<HTMLElement | null>)
vi.mock('../hooks/useOverlayScrollbar', () => ({
  useOverlayScrollbar: () => (el: HTMLElement | null) => { scrollbarRefEls.push(el) },
}))
vi.mock('./SubagentTranscriptDialog', () => ({ SubagentTranscriptDialog: () => null }))
// The pane body owns a WS subscription and a paged read; the panel tests only
// exercise the toggle and what it mounts, so the hook is swapped for a fixed
// window. `importActual` keeps the REAL `renderTaskOutput` — the pane formats
// chunks through it, and a hand-rolled copy here would drift from the wire.
const outputRef = vi.hoisted(() => ({
  current: { state: {} as Record<string, unknown>, loadEarlier: () => {} },
}))
const loadEarlierMock = vi.fn()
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

describe('TasksPanel task preview entry', () => {
  it('opens the task resource from a row', () => {
    mockOpenResource.mockClear()
    renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    fireEvent.click(screen.getByRole('button', { name: 'Open task preview' }))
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
  // The single row locator for both tests below. Keyed by the rendered
  // description (the row markup carries no data-task-id), and LOUD on both
  // failure modes: a duplicate description would otherwise silently keep only
  // the last row, and a missing one would surface as an opaque
  // "cannot read properties of undefined" rather than naming the row.
  function svgByDesc(container: HTMLElement, desc: string): Element {
    const matches = [...container.querySelectorAll('.tasks-row')]
      .filter((row) => row.querySelector('.tasks-row-desc')?.textContent === desc)
    if (matches.length !== 1) {
      throw new Error(`expected exactly 1 row described "${desc}", found ${matches.length}`)
    }
    const svg = matches[0].querySelector('.tasks-row-icon svg')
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

describe('TasksPanel result block', () => {
  it('renders an expand toggle for a terminal task with a result, and the body only after expanding', () => {
    const tasks = [{
      taskId: 't1', toolUseId: 'tu1', description: 'bg command',
      status: 'completed', result: 'THE-OUTPUT-BODY', updatedAt: 1,
      startedAt: 0, endedAt: 5,
    }] as TaskRecordUi[]
    const { container, getByRole } = renderTasks(tasks)
    // Before expanding: the body must not be in the DOM at all.
    expect(container.textContent).not.toContain('THE-OUTPUT-BODY')
    fireEvent.click(getByRole('button', { name: /show output/i }))
    expect(container.textContent).toContain('THE-OUTPUT-BODY')
    fireEvent.click(getByRole('button', { name: /hide output/i }))
    expect(container.textContent).not.toContain('THE-OUTPUT-BODY')
  })

  it('renders no toggle when result is empty or absent', () => {
    const tasks = [
      { taskId: 't1', description: 'a', status: 'completed', updatedAt: 1 },
      { taskId: 't2', description: 'b', status: 'completed', result: '', updatedAt: 1 },
    ] as TaskRecordUi[]
    const { queryByRole } = renderTasks(tasks)
    expect(queryByRole('button', { name: /show output/i })).toBeNull()
  })

  it('renders no toggle for a still-running task', () => {
    const tasks = [{ taskId: 't1', description: 'a', status: 'running', result: 'X', updatedAt: 1 }] as TaskRecordUi[]
    const { queryByRole } = renderTasks(tasks)
    expect(queryByRole('button', { name: /show output/i })).toBeNull()
  })

  it('shows the red error styling for a failed task whose result is empty', () => {
    // Review focus #2: a failed task with no result must still be visible as a
    // failed row (it is now the ONLY signal — the transcript no longer shows it).
    const tasks = [{ taskId: 't1', description: 'a', status: 'failed', updatedAt: 1 }] as TaskRecordUi[]
    const { container, queryByRole } = renderTasks(tasks)
    expect(container.querySelector('.tasks-icon-err')).toBeTruthy()
    expect(queryByRole('button', { name: /show output/i })).toBeNull()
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

  it('watches a running shell row live and hides it again', () => {
    renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    const toggle = screen.getByRole('button', { name: 'Show output' })
    // Icon-only ghost button: state rides aria-pressed, never button text.
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.classList.contains('icon-btn')).toBe(true)
    fireEvent.click(toggle)
    expect(screen.getByText('hello from the tail')).toBeTruthy()
    expect(screen.getByLabelText('Streaming')).toBeTruthy()
    const hide = screen.getByRole('button', { name: 'Hide output' })
    expect(hide.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(hide)
    expect(screen.queryByText('hello from the tail')).toBeNull()
  })

  it('hides the output lane when the provider has no byte lane', () => {
    tasksRef.current = [task({ taskId: 't1', status: 'running', taskType: 'shell' })]
    countsRef.current = countTaskActivity(tasksRef.current)
    render(<TasksPanel sessionId="s1" liveOutputSupported={false} onClose={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Show output' })).toBeNull()
  })

  it('replaces the capped result toggle with the output pane on a terminal shell row', () => {
    // The spool is the richer surface and the capped model string already rides
    // the transcript's completion injection, so the row offers ONE toggle.
    // The run's final frame already closed the stream, so the window is static.
    outputRef.current = { state: tailState({ live: false }), loadEarlier: loadEarlierMock }
    const { container } = renderTasks([{
      taskId: 't1', description: 'build', status: 'completed', taskType: 'shell',
      exitCode: 2, result: 'THE-CAPPED-RESULT', updatedAt: 1, startedAt: 0, endedAt: 5,
    }] as TaskRecordUi[])
    expect(screen.getAllByRole('button', { name: 'Show output' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Show output' }))
    expect(container.textContent).toContain('hello from the tail')
    expect(container.textContent).toContain('exit 2')
    expect(container.textContent).not.toContain('THE-CAPPED-RESULT')
    // Terminal → no live chip.
    expect(screen.queryByLabelText('Streaming')).toBeNull()
  })

  it('offers Load earlier only when the window starts past byte 0', () => {
    outputRef.current = { state: tailState({ headAt: 100, total: 200 }), loadEarlier: loadEarlierMock }
    renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    fireEvent.click(screen.getByRole('button', { name: 'Show output' }))
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier' }))
    expect(loadEarlierMock).toHaveBeenCalledTimes(1)
  })

  it('drops the Load earlier button at the run start, at the pane cap and once exhausted', () => {
    for (const state of [tailState(), tailState({ headAt: 5, capReached: true, exhausted: true })]) {
      outputRef.current = { state, loadEarlier: loadEarlierMock }
      const { unmount } = renderTasks([task({ taskId: 't1', status: 'running', taskType: 'shell' })])
      fireEvent.click(screen.getByRole('button', { name: 'Show output' }))
      expect(screen.queryByRole('button', { name: 'Load earlier' })).toBeNull()
      unmount()
    }
  })

  it('renders the pane notes: dropped head, pruned start, pane cap and write error', () => {
    outputRef.current = {
      state: tailState({ truncatedHead: true, pruned: true, exhausted: true, capReached: true, error: 'ENOSPC' }),
      loadEarlier: loadEarlierMock,
    }
    const { container } = renderTasks([task({ taskId: 't1', status: 'running', taskType: 'shell' })])
    fireEvent.click(screen.getByRole('button', { name: 'Show output' }))
    expect(container.textContent).toContain('The head of this view was dropped to keep it bounded.')
    expect(container.textContent).toContain('Earlier output was dropped to keep the run bounded.')
    expect(container.textContent).toContain('Older output not loaded — the pane keeps 1 MiB.')
    expect(container.querySelector('.task-output-error')?.textContent).toBe('ENOSPC')
  })

  it('shows the empty state that matches the run lifecycle', () => {
    outputRef.current = { state: tailState({ chunks: [], live: true }), loadEarlier: loadEarlierMock }
    const live = renderTasks([task({ taskId: 't1', status: 'running', taskType: 'shell' })])
    fireEvent.click(live.getByRole('button', { name: 'Show output' }))
    expect(live.getByText('Waiting for output…')).toBeTruthy()
    live.unmount()

    outputRef.current = { state: tailState({ chunks: [], live: false }), loadEarlier: loadEarlierMock }
    const done = renderTasks([task({ taskId: 't2', status: 'completed', taskType: 'monitor' })])
    fireEvent.click(done.getByRole('button', { name: 'Show output' }))
    expect(done.getByText('No output was captured.')).toBeTruthy()
    done.unmount()
  })

  it('explains a refused live channel and shows the fallback body', () => {
    // A run from an earlier server process: the live channel is gone, and the
    // pane says why instead of leaving "live / waiting for output" on screen.
    outputRef.current = {
      state: tailState({ live: false, channelDown: true, channelReason: 'task-not-live', source: 'spool' }),
      loadEarlier: loadEarlierMock,
    }
    const saved = renderTasks([task({ taskId: 't1', status: 'completed', taskType: 'shell' })])
    fireEvent.click(saved.getByRole('button', { name: 'Show output' }))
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
    const capped = renderTasks([task({ taskId: 't2', status: 'completed', taskType: 'shell' })])
    fireEvent.click(capped.getByRole('button', { name: 'Show output' }))
    expect(capped.container.textContent).toContain('command timed out after 120000ms')
    expect(capped.container.textContent).toContain('200')
    expect(capped.getByText('Live output is unavailable; showing the task result (may be truncated).')).toBeTruthy()
    capped.unmount()

    outputRef.current = {
      state: tailState({ chunks: [], live: false, channelDown: true, channelReason: 'session-dormant', source: 'none' }),
      loadEarlier: loadEarlierMock,
    }
    const gone = renderTasks([task({ taskId: 't3', status: 'completed', taskType: 'shell' })])
    fireEvent.click(gone.getByRole('button', { name: 'Show output' }))
    expect(gone.getByText(/The session is asleep — live output is unavailable/)).toBeTruthy()
    gone.unmount()

    // A spool that exists but holds no visible records is "no output", not
    // "nothing was found" — the run itself is saved.
    outputRef.current = {
      state: tailState({ chunks: [], live: false, channelDown: true, channelReason: 'task-not-live', source: 'spool' }),
      loadEarlier: loadEarlierMock,
    }
    const emptyRuns = renderTasks([task({ taskId: 't4', status: 'completed', taskType: 'shell' })])
    fireEvent.click(emptyRuns.getByRole('button', { name: 'Show output' }))
    expect(emptyRuns.getByText('No output was captured.')).toBeTruthy()
    emptyRuns.unmount()
  })

  it('opens a RUNNING subagent transcript when the provider streams live frames', () => {
    renderTasks([task({ taskId: 'a1', status: 'running', taskType: 'subagent', subagentType: 'Explore' })])
    expect(screen.getByRole('button', { name: 'View subagent transcript' })).toBeTruthy()
  })

  it('keeps the subagent transcript closed for a running row without live frames', () => {
    tasksRef.current = [task({ taskId: 'a1', status: 'running', taskType: 'subagent' })]
    countsRef.current = countTaskActivity(tasksRef.current)
    render(<TasksPanel sessionId="s1" liveOutputSupported={false} onClose={() => {}} />)
    expect(screen.queryByRole('button', { name: 'View subagent transcript' })).toBeNull()
  })
})
