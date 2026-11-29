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
// The tail body owns a WS subscription; the panel tests only exercise the
// toggle and what it mounts, so the hook is replaced with a fixed tail.
vi.mock('../hooks/useTaskOutputStore', () => ({
  useTaskOutputStore: () => ({ text: 'hello from the tail', live: true, lossy: false, error: null }),
}))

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

describe('TasksPanel live output', () => {
  it('offers a live tail on a running shell row and mounts it expanded', () => {
    renderTasks([task({ taskId: 't1', description: 'build', status: 'running', taskType: 'shell' })])
    const toggle = screen.getByRole('button', { name: 'Show live output' })
    expect(toggle.textContent).toBe('Watch output')
    fireEvent.click(toggle)
    expect(screen.getByText('hello from the tail')).toBeTruthy()
  })

  it('hides the live tail when the provider has no byte lane', () => {
    tasksRef.current = [task({ taskId: 't1', status: 'running', taskType: 'shell' })]
    countsRef.current = countTaskActivity(tasksRef.current)
    render(<TasksPanel sessionId="s1" liveOutputSupported={false} onClose={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Show live output' })).toBeNull()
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
