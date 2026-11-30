import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useState } from 'react'
import { render, cleanup, fireEvent, act } from '@testing-library/react'
import { ToolGroupCard } from './ToolGroupCard'
import { ToolStatusProvider, ToolResultProvider } from '../../hooks/usePlanStatus'
import { BackgroundToolProvider } from '../../hooks/useBackgroundTool'
import { clearResizeObserverStub, fireResize, stubResizeObserver } from '../../test/resize-observer-stub'
import type { ActiveSubagent, ToolResultEntry, ToolStatus } from '../../session-store/types'
import type { SdkMessage } from '../../types'

// Stub scrollIntoView — jsdom lacks it, and the failed badge scrolls the
// member it points at (same stub as ModelPicker.test.tsx / MessageList.test.tsx).
Element.prototype.scrollIntoView = vi.fn()

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  stubResizeObserver()
})
afterEach(() => {
  cleanup()
  clearResizeObserverStub()
  vi.useRealTimers()
  // Some tests stub window.getSelection; matchMedia is re-stubbed above.
  vi.unstubAllGlobals()
})

function toolMsg(id: string, name = 'Read', input: Record<string, unknown> = {}): SdkMessage {
  return {
    type: 'assistant',
    uuid: id,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `${id}-tu`, name, input }],
    },
  } as unknown as SdkMessage
}

function monitorEventMsg(id: string, taskId = 'ci-task'): SdkMessage {
  const xml =
    '<task-notification><task-id>' + taskId + '</task-id>' +
    '<summary>Monitor event: "ci watch"</summary><event>jobs: verify=in_progress</event></task-notification>'
  return {
    type: 'user',
    uuid: id,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: xml }] },
  } as unknown as SdkMessage
}

function renderGroup({
  members,
  toolStatus,
  searchQuery,
  activeMemberItemIndex,
  activeMatchInItem,
  working,
  closed,
  subagentStatuses,
  autoExpandRunningGroups,
  toolResults,
}: {
  members: SdkMessage[]
  toolStatus: Map<string, ToolStatus>
  toolResults?: Map<string, ToolResultEntry>
  searchQuery?: string
  activeMemberItemIndex?: number
  activeMatchInItem?: number
  working?: boolean
  closed?: boolean
  subagentStatuses?: ReadonlyMap<string, ActiveSubagent>
  autoExpandRunningGroups?: boolean
}) {
  return render(
    <ToolStatusProvider value={toolStatus}>
      <ToolResultProvider value={toolResults ?? new Map()}>
        <BackgroundToolProvider value={undefined}>
          <ToolGroupCard
            members={members}
            memberItemIndices={members.map((_, i) => i)}
            searchQuery={searchQuery}
            activeMemberItemIndex={activeMemberItemIndex}
            activeMatchInItem={activeMatchInItem}
            working={working}
            closed={closed}
            subagentStatuses={subagentStatuses}
            autoExpandRunningGroups={autoExpandRunningGroups}
          />
        </BackgroundToolProvider>
      </ToolResultProvider>
    </ToolStatusProvider>,
  )
}

function isOpen(container: HTMLElement): boolean {
  return container.querySelector('.tool-group-card')!.getAttribute('data-state') === 'open'
}

describe('ToolGroupCard', () => {
  it('defaults collapsed when every tool settled successfully', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
      ]),
    })
    expect(isOpen(container)).toBe(false)
    expect(container.textContent).toContain('Read')
  })

  it('force-opens and flashes for a revealed member', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
      ]),
      activeMemberItemIndex: 1,
    })
    expect(isOpen(container)).toBe(true)
    expect(container.querySelector('.tool-group-card')!.getAttribute('data-crw-reveal')).toBe('true')
  })

  it('defaults expanded while any tool is still running', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'running'],
      ]),
    })
    expect(isOpen(container)).toBe(true)
    expect(container.querySelector('.tool-status-running')).not.toBeNull()
  })

  it('keeps a running group open even after a manual close', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'running'],
      ]),
    })
    expect(isOpen(container)).toBe(true)
    fireEvent.click(container.querySelector('.tool-group-toggle')!)
    // forceOpen (running) wins over userOpen=false
    expect(isOpen(container)).toBe(true)
  })

  it('stays open mid-turn when tools settle between calls, then folds after the turn ends', () => {
    vi.useFakeTimers()
    function Harness() {
      const [status, setStatus] = useState<Map<string, ToolStatus>>(
        new Map([
          ['t1-tu', 'success' as const],
          ['t2-tu', 'running' as const],
        ]),
      )
      const [working, setWorking] = useState(true)
      const members = [toolMsg('t1'), toolMsg('t2')]
      return (
        <>
          <button
            type="button"
            data-testid="settle"
            onClick={() =>
              setStatus(
                new Map([
                  ['t1-tu', 'success' as const],
                  ['t2-tu', 'success' as const],
                ]),
              )
            }
          />
          <button type="button" data-testid="turn-end" onClick={() => setWorking(false)} />
          <ToolStatusProvider value={status}>
            <ToolResultProvider value={new Map()}>
                <BackgroundToolProvider value={undefined}>
                  <ToolGroupCard
                    members={members}
                    memberItemIndices={members.map((_, i) => i)}
                    working={working}
                  />
                </BackgroundToolProvider>
            </ToolResultProvider>
          </ToolStatusProvider>
        </>
      )
    }
    const { container, getByTestId } = render(<Harness />)
    expect(isOpen(container)).toBe(true)

    // Tools settle mid-turn (gap before the next tool_use) — must stay open
    fireEvent.click(getByTestId('settle'))
    expect(isOpen(container)).toBe(true)

    // Turn ends → settle hold, then auto-collapse
    fireEvent.click(getByTestId('turn-end'))
    expect(isOpen(container)).toBe(true)
    act(() => {
      vi.advanceTimersByTime(2300)
    })
    expect(isOpen(container)).toBe(false)
  })

  it('folds a group holding a finished subagent instead of spinning forever', () => {
    // Regression: Agent/Task/Explore are absent from toolStatus by design, and
    // the generic "no entry = in flight" default made such a group show a
    // permanent `running` badge AND never fold (live keeps it pinned open).
    const { container } = renderGroup({
      members: [toolMsg('t1', 'Read', { file_path: 'a.ts' }), toolMsg('t2', 'Agent', { description: 'audit' })],
      toolStatus: new Map<string, ToolStatus>([['t1-tu', 'success']]),
      subagentStatuses: new Map([['t2-tu', { status: 'done' } as unknown as ActiveSubagent]]),
    })
    expect(container.querySelector('.tool-status-running')).toBeNull()
    expect(isOpen(container)).toBe(false)
  })

  it('keeps a group open while its subagent is genuinely running', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1', 'Agent', { description: 'audit' })],
      toolStatus: new Map<string, ToolStatus>(),
      subagentStatuses: new Map([['t1-tu', { status: 'running' } as unknown as ActiveSubagent]]),
    })
    expect(container.querySelector('.tool-status-running')).not.toBeNull()
    expect(isOpen(container)).toBe(true)
  })

  it('shows failed badge when collapsed and a tool errored, without alarming the whole card', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'error'],
      ]),
    })
    expect(isOpen(container)).toBe(false)
    expect(container.querySelector('.tool-status-error')).not.toBeNull()
    // One failed call out of several does not make the whole group red — the
    // badge (and the failing card itself) carry that, not a card-wide stripe.
    expect(container.querySelector('.tool-group-has-error')).toBeNull()
  })

  describe('failed badge jumps to the call that failed', () => {
    const twoOfWhichOneFailed = () => ({
      members: [
        toolMsg('t1', 'Read', { file_path: 'a.ts' }),
        toolMsg('t2', 'Bash', { command: 'npm test' }),
      ],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'error'],
      ]),
    })

    it('is a button, so it is reachable without a pointer', () => {
      const { container } = renderGroup(twoOfWhichOneFailed())
      const badge = container.querySelector('.tool-group-failed-jump')!
      expect(badge.tagName).toBe('BUTTON')
      expect(badge.getAttribute('aria-label')).toBeTruthy()
    })

    it('expands the group and tints the failing member', () => {
      vi.useFakeTimers()
      const { container } = renderGroup(twoOfWhichOneFailed())
      expect(isOpen(container)).toBe(false)
      fireEvent.click(container.querySelector('.tool-group-failed-jump')!)
      expect(isOpen(container)).toBe(true)
      const flashed = container.querySelector('.tool-group-member-flash')!
      expect(flashed.getAttribute('data-member-tool-use-id')).toBe('t2-tu')
      // Transient: the card's own error badge is the standing signal.
      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(container.querySelector('.tool-group-member-flash')).toBeNull()
    })

    it('scrolls the failing member into view once the fold has settled', () => {
      vi.useFakeTimers()
      // Override requestAnimationFrame so React's useEffect scheduler fires
      // synchronously — vi.useFakeTimers() replaces it with a no-op which
      // prevents setBodyMounted(true) from ever running.
      const realRaf = globalThis.requestAnimationFrame
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(cb, 0))
      try {
        const { container } = renderGroup(twoOfWhichOneFailed())
        const scrolls: Element[] = []
        // First open mounts members + set up scroll handlers.
        fireEvent.click(container.querySelector('.tool-group-failed-jump')!)
        act(() => { vi.advanceTimersByTime(0) }) // flush requestAnimationFrame → setBodyMounted
        for (const el of container.querySelectorAll('[data-member-tool-use-id]')) {
          ;(el as HTMLElement).scrollIntoView = () => scrolls.push(el)
        }
        // Not while the height is still animating — that lands short.
        expect(scrolls).toHaveLength(0)
        act(() => {
          vi.advanceTimersByTime(300)
        })
        expect(scrolls.map((el) => el.getAttribute('data-member-tool-use-id'))).toEqual(['t2-tu'])
      } finally {
        vi.stubGlobal('requestAnimationFrame', realRaf)
      }
    })

    it('does not turn the badge into a control when no id is resolvable', () => {
      // Status is keyed by tool_use id; without one there is nothing to point
      // at, and the group counts as in-flight anyway (so: no failed badge).
      const { container } = renderGroup({
        members: [{
          type: 'assistant',
          uuid: 'x',
          message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: {} }] },
        } as unknown as SdkMessage],
        toolStatus: new Map<string, ToolStatus>(),
      })
      expect(container.querySelector('.tool-group-failed-jump')).toBeNull()
    })
  })

  it('never reports an ExitPlanMode member as running or waiting', () => {
    // ExitPlanMode is a run boundary (isToolGroupEligible) and renders as its
    // own PlanCard — it can no longer be a group member. If one ever shows up
    // here anyway (defensive path), its absence from the generic status map
    // (TOOL_STATUS_EXCLUDE) must not read as in-flight: no running badge, no
    // forced-open, the group settles like any other.
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('p1', 'ExitPlanMode')],
      toolStatus: new Map<string, ToolStatus>([['t1-tu', 'success']]),
    })
    expect(isOpen(container)).toBe(false)
    expect(container.querySelector('.tool-status-running')).toBeNull()
    expect(container.querySelector('.tool-status-waiting')).toBeNull()
  })

  it('does not mount member BlockViews while folded; mounts them on first open', () => {
    const members = [
      toolMsg('a', 'Read', { file_path: '/a.ts' }),
      toolMsg('b', 'Read', { file_path: '/b.ts' }),
    ]
    const { container, getByRole } = renderGroup({
      members,
      toolStatus: new Map([
        ['a-tu', 'success'],
        ['b-tu', 'success'],
      ]),
    })
    // Folded: header only. No member wrappers in the DOM.
    expect(container.querySelector('.tool-group-member')).toBeNull()

    // First open mounts the body + both members.
    fireEvent.click(getByRole('button', { name: /2 tool calls/i }))
    expect(container.querySelectorAll('.tool-group-member').length).toBe(2)
  })

  it('keeps members mounted after a fold (state survives close)', () => {
    const members = [toolMsg('a', 'Read', { file_path: '/a.ts' })]
    const { container, getByRole } = renderGroup({
      members,
      toolStatus: new Map([['a-tu', 'success']]),
    })
    const toggle = getByRole('button', { name: /1 tool call/i })
    fireEvent.click(toggle) // open
    expect(container.querySelectorAll('.tool-group-member').length).toBe(1)
    fireEvent.click(toggle) // fold
    expect(container.querySelector('.tool-group-body')).not.toBeNull()
    expect(container.querySelectorAll('.tool-group-member').length).toBe(1)
  })

  it('toggles on header click', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
      ]),
    })
    fireEvent.click(container.querySelector('.tool-group-toggle')!)
    expect(isOpen(container)).toBe(true)
    fireEvent.click(container.querySelector('.tool-group-toggle')!)
    expect(isOpen(container)).toBe(false)
  })

  it('force-expands only when the group may match the search query', () => {
    const settled = new Map<string, ToolStatus>([
      ['t1-tu', 'success'],
      ['t2-tu', 'success'],
    ])
    const miss = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2', 'Grep')],
      toolStatus: settled,
      searchQuery: 'needle',
    })
    expect(isOpen(miss.container)).toBe(false)

    const hit = renderGroup({
      members: [toolMsg('t1', 'Read', { file_path: 'needle.ts' }), toolMsg('t2')],
      toolStatus: settled,
      searchQuery: 'needle',
    })
    expect(isOpen(hit.container)).toBe(true)
  })

  it('force-expands a closed group when the query matches only a merged result', () => {
    const members = [toolMsg('t1', 'Grep', { pattern: 'haystack' }), toolMsg('t2')]
    const toolStatus = new Map<string, ToolStatus>([
      ['t1-tu', 'success'],
      ['t2-tu', 'success'],
    ])
    const toolResults = new Map<string, ToolResultEntry>([
      ['t1-tu', { content: 'found needle here', isError: false }],
    ])
    // Name/input probe alone misses → the settled closed group stays folded.
    const miss = renderGroup({ members, toolStatus, toolResults, searchQuery: 'zzzzzz', closed: true })
    expect(isOpen(miss.container)).toBe(false)

    // The needle lives ONLY in the merged result: force-open plus passive
    // marks, with no active navigation target.
    const hit = renderGroup({ members, toolStatus, toolResults, searchQuery: 'needle', closed: true })
    expect(isOpen(hit.container)).toBe(true)
    const marks = hit.container.querySelectorAll('mark.search-hl')
    expect(marks).toHaveLength(1)
    expect(marks[0]!.textContent).toBe('needle')
  })

  it('routes the active ordinal into the active member’s merged result only', () => {
    // Two Grep members, each with a consumed result carrying one needle. The
    // active target is the SECOND member's result (member-local ordinal 0), so
    // only that member's card may show the orange active mark.
    const members = [toolMsg('t1', 'Grep', { pattern: 'haystack' }), toolMsg('t2', 'Grep', { pattern: 'haystack' })]
    const toolStatus = new Map<string, ToolStatus>([
      ['t1-tu', 'success'],
      ['t2-tu', 'success'],
    ])
    const toolResults = new Map<string, ToolResultEntry>([
      ['t1-tu', { content: 'needle first', isError: false }],
      ['t2-tu', { content: 'needle second', isError: false }],
    ])
    const { container } = renderGroup({
      members,
      toolStatus,
      toolResults,
      searchQuery: 'needle',
      activeMemberItemIndex: 1,
      activeMatchInItem: 0,
    })
    expect(isOpen(container)).toBe(true)
    const active = container.querySelectorAll('mark.search-hl-active')
    expect(active).toHaveLength(1)
    // The active mark lives in the second member's card, not the first's.
    const second = container.querySelector('[data-member-tool-use-id="t2-tu"]')!
    const first = container.querySelector('[data-member-tool-use-id="t1-tu"]')!
    expect(second.querySelector('mark.search-hl-active')).toBe(active[0])
    expect(first.querySelector('mark.search-hl-active')).toBeNull()
    // Both members still render their passive result mark.
    expect(first.querySelector('.tool-card-result-inner mark.search-hl')).not.toBeNull()
    expect(second.querySelector('.tool-card-result-inner mark.search-hl')).not.toBeNull()
  })

  it('routes an active ordinal into a member’s Edit diff, not its result', () => {
    // An Edit member whose diff carries the needle: the active ordinal is
    // diff-local, so the diff lights and the merged result stays default.
    const members = [toolMsg('t1', 'Edit', { file_path: 'a.ts', old_string: 'old needle', new_string: 'new needle' })]
    const toolStatus = new Map<string, ToolStatus>([['t1-tu', 'success']])
    const toolResults = new Map<string, ToolResultEntry>([['t1-tu', { content: 'needle result', isError: false }]])
    const { container } = renderGroup({
      members,
      toolStatus,
      toolResults,
      searchQuery: 'needle',
      activeMemberItemIndex: 0,
      activeMatchInItem: 0,
    })
    expect(container.querySelector('.diff-line-text mark.search-hl-active')).not.toBeNull()
    expect(container.querySelector('.tool-card-result-inner mark.search-hl-active')).toBeNull()
  })

  describe('multi-tool_use member — one card lights per ordinal', () => {
    // ONE member carrying TWO tool_use blocks (isToolGroupEligible accepts
    // one-or-more): a Grep (no diff) whose result has one needle, then an Edit
    // whose diff has two and whose result has two. Segments-then-results space:
    //   Edit diff(2) · Grep result(1) · Edit result(2) → ordinals 0..4.
    // A single shared split pair would light BOTH cards; the per-block array
    // must light exactly the owning card.
    const multiMember = {
      type: 'assistant',
      uuid: 'multi',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'haystack' } },
          { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'a.ts', old_string: 'old needle', new_string: 'new needle' } },
        ],
      },
    } as unknown as SdkMessage
    const toolStatus = new Map<string, ToolStatus>([['g1', 'success'], ['e1', 'success']])
    const toolResults = new Map<string, ToolResultEntry>([
      ['g1', { content: 'needle', isError: false }],
      ['e1', { content: 'needle needle', isError: false }],
    ])
    const renderMulti = (activeMatchInItem: number) =>
      renderGroup({
        members: [multiMember],
        toolStatus,
        toolResults,
        searchQuery: 'needle',
        activeMemberItemIndex: 0,
        activeMatchInItem,
      })

    it('lights only the Grep card when the ordinal is in the first result', () => {
      const { container } = renderMulti(2)
      expect(isOpen(container)).toBe(true)
      const active = container.querySelectorAll('mark.search-hl-active')
      expect(active).toHaveLength(1)
      expect(container.querySelector('[data-member-tool-use-id="g1"] mark.search-hl-active')).toBe(active[0])
      expect(container.querySelector('[data-member-tool-use-id="e1"] mark.search-hl-active')).toBeNull()
    })

    it('lights only the Edit card when the ordinal is in the second result', () => {
      const { container } = renderMulti(3)
      const active = container.querySelectorAll('mark.search-hl-active')
      expect(active).toHaveLength(1)
      expect(container.querySelector('[data-member-tool-use-id="e1"] mark.search-hl-active')).toBe(active[0])
      expect(container.querySelector('[data-member-tool-use-id="g1"] mark.search-hl-active')).toBeNull()
    })

    it('lights only the Edit diff (zero result active marks) when the ordinal is in the diff', () => {
      const { container } = renderMulti(0)
      const active = container.querySelectorAll('mark.search-hl-active')
      expect(active).toHaveLength(1)
      expect(container.querySelector('[data-member-tool-use-id="e1"] .diff-line-text mark.search-hl-active')).toBe(active[0])
      expect(container.querySelectorAll('.tool-card-result-inner mark.search-hl-active')).toHaveLength(0)
    })
  })

  it('treats a missing tool id as running so an in-flight card never folds', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([['t2-tu', 'success']]), // t1-tu absent
    })
    expect(isOpen(container)).toBe(true)
  })

  it('exposes count + tool summary to assistive tech (aria-label + aria-controls)', () => {
    const { container, getByRole } = renderGroup({
      members: [toolMsg('t1', 'Read'), toolMsg('t2', 'Read'), toolMsg('t3', 'Grep')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
        ['t3-tu', 'success'],
      ]),
    })
    const header = container.querySelector('.tool-group-toggle')!
    // A real button: Enter/Space, focus and role come from the platform
    // instead of hand-rolled key handling.
    expect(header.tagName).toBe('BUTTON')
    // Count and the deduced name summary must reach the accessible name (the
    // count pill itself is aria-hidden, so the number lives only here).
    const label = header.getAttribute('aria-label')!
    expect(label).toContain('3')
    expect(label).toContain('Read')
    expect(label).toContain('Grep')
    // Folded: body not yet mounted, so aria-controls is absent.
    expect(header.getAttribute('aria-controls')).toBeNull()
    // Open the group — body mounts and aria-controls appears.
    fireEvent.click(getByRole('button', { name: /3 tool calls/i }))
    const controls = header.getAttribute('aria-controls')!
    expect(controls).toBeTruthy()
    const body = container.querySelector('.tool-group-body')!
    expect(body.getAttribute('id')).toBe(controls)
  })

  it('streamlines the collapsed header — no redundant noun label next to the count', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1'), toolMsg('t2')],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
      ]),
    })
    // Design A: the accent count pill is the single count signal; the separate
    // "tool call(s)" noun label was removed (it duplicated the pill).
    expect(container.textContent).not.toContain('tool call')
    // The tool-name summary is still the scannable lead inside the header.
    expect(container.textContent).toContain('Read')
  })

  it('shows what each tool acted on, not just its name', () => {
    const { container } = renderGroup({
      members: [
        toolMsg('t1', 'Read', { file_path: 'src/components/MessageList.tsx' }),
        toolMsg('t2', 'Grep', { pattern: 'useWsHub' }),
      ],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
      ]),
    })
    expect(isOpen(container)).toBe(false)
    expect(container.querySelector('.tool-group-names')?.textContent).toBe(
      'Read MessageList.tsx \u00b7 Grep \u201cuseWsHub\u201d',
    )
    // The identifying half is its own span so it can take the foreground.
    expect(
      Array.from(container.querySelectorAll('.tool-group-entry-target')).map((e) => e.textContent),
    ).toEqual(['MessageList.tsx', '\u201cuseWsHub\u201d'])
    // Hover and AT see the same list as the eye. The full summary moved from the
    // toggle's native `title` to the shared hover card; the accessible name
    // still carries it directly.
    expect(container.querySelector('.tool-group-toggle')?.getAttribute('title')).toBeNull()
    expect(container.querySelector('.tool-group-toggle')?.getAttribute('aria-label'))
      .toContain('\u201cuseWsHub\u201d')
    vi.useFakeTimers()
    try {
      fireEvent.pointerEnter(container.querySelector('.tool-group-toggle')!)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      const pop = document.querySelector('.hover-pop')
      expect(pop?.textContent).toContain('MessageList.tsx')
      expect(pop?.textContent).toContain('useWsHub')
    } finally {
      vi.useRealTimers()
    }
  })

  it('folds repeat calls of one tool behind the first target', () => {
    const { container } = renderGroup({
      members: [
        toolMsg('t1', 'Read', { file_path: 'src/App.tsx' }),
        toolMsg('t2', 'Read', { file_path: 'src/main.tsx' }),
        toolMsg('t3', 'Read', { file_path: 'src/types.ts' }),
      ],
      toolStatus: new Map<string, ToolStatus>([
        ['t1-tu', 'success'],
        ['t2-tu', 'success'],
        ['t3-tu', 'success'],
      ]),
    })
    expect(container.querySelector('.tool-group-names')?.textContent).toBe('Read App.tsx +2')
    expect(container.querySelector('.tool-group-count')?.textContent).toBe('3')
  })

  it('folds a lone settled tool too — vertical space beats the doubled header', () => {
    // A single tool is the most common transcript row, and its payload can be
    // arbitrarily tall (an Edit diff, a Bash result). Keeping the chrome means
    // one 36px line either way, so count===1 gets no special case.
    const { container } = renderGroup({
      members: [toolMsg('t1', 'Read', { file_path: 'src/App.tsx' })],
      toolStatus: new Map<string, ToolStatus>([['t1-tu', 'success']]),
    })
    expect(container.querySelector('.tool-group-toggle')).not.toBeNull()
    expect(isOpen(container)).toBe(false)
    // On a single call the tally would only ever read "1"; the width goes to
    // the target instead.
    expect(container.querySelector('.tool-group-count')).toBeNull()
    expect(container.querySelector('.tool-group-names')?.textContent).toBe('Read App.tsx')
  })

  describe('autoExpandRunningGroups off — running groups stay folded, fold paths unchanged', () => {
    function OffHarness({
      initialRunning = true,
      autoExpandRunningGroups = false,
    }: {
      initialRunning?: boolean
      autoExpandRunningGroups?: boolean
    } = {}) {
      const [status, setStatus] = useState<Map<string, ToolStatus>>(
        new Map([
          ['t1-tu', 'success' as const],
          ['t2-tu', initialRunning ? ('running' as const) : ('success' as const)],
        ]),
      )
      const [working, setWorking] = useState(true)
      const settle = () =>
        setStatus(new Map([['t1-tu', 'success' as const], ['t2-tu', 'success' as const]]))
      const members = [toolMsg('t1'), toolMsg('t2')]
      return (
        <ToolStatusProvider value={status}>
          <ToolResultProvider value={new Map()}>
              <BackgroundToolProvider value={undefined}>
                <ToolGroupCard
                  members={members}
                  memberItemIndices={[0, 1]}
                  working={working}
                  closed
                  autoExpandRunningGroups={autoExpandRunningGroups}
                />
                <button type="button" data-testid="settle" onClick={settle} />
                <button type="button" data-testid="end" onClick={() => setWorking(false)} />
              </BackgroundToolProvider>
          </ToolResultProvider>
        </ToolStatusProvider>
      )
    }

    it('does not auto-expand a running group, but still reports running in the header', () => {
      const { container } = renderGroup({
        members: [toolMsg('t1'), toolMsg('t2')],
        toolStatus: new Map<string, ToolStatus>([
          ['t1-tu', 'success'],
          ['t2-tu', 'running'],
        ]),
        working: true,
        autoExpandRunningGroups: false,
      })
      expect(isOpen(container)).toBe(false)
      // The header badge is the standing signal — a folded running group must
      // not go silent.
      expect(container.querySelector('.tool-status-running')).not.toBeNull()
    })

    it('lets the user open a running group and keeps it open', () => {
      const { container } = renderGroup({
        members: [toolMsg('t1'), toolMsg('t2')],
        toolStatus: new Map<string, ToolStatus>([
          ['t1-tu', 'success'],
          ['t2-tu', 'running'],
        ]),
        working: true,
        autoExpandRunningGroups: false,
      })
      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(true)
    })

    it('still force-opens on a search hit', () => {
      const { container } = renderGroup({
        members: [toolMsg('t1', 'Read', { file_path: 'needle.ts' }), toolMsg('t2')],
        toolStatus: new Map<string, ToolStatus>([
          ['t1-tu', 'success'],
          ['t2-tu', 'running'],
        ]),
        searchQuery: 'needle',
        autoExpandRunningGroups: false,
      })
      expect(isOpen(container)).toBe(true)
    })

    it('folds a settled group mid-turn when a boundary row closes it', () => {
      // The fold paths are NOT gated by the pref: with the pref on, the group
      // is pinned open for the whole turn; with it off, the group was never
      // auto-opened and the boundary closure keeps it folded.
      const { container, getByTestId } = render(<OffHarness />)
      expect(isOpen(container)).toBe(false) // running, but not auto-expanded
      fireEvent.click(getByTestId('settle'))
      expect(isOpen(container)).toBe(false)
    })
  })

  describe('boundary closure (`closed`) — fold mid-turn once a non-foldable row follows', () => {
    // The group must have been LIVE this mount for the `wasLive && turnActive`
    // hold to matter, so drive status + closure through a harness: starts with
    // a running tool (→ live), settles it, then flips `closed` as if a
    // non-foldable row (text/thinking/user) landed after the group.
    function ClosureHarness() {
      const [status, setStatus] = useState<Map<string, ToolStatus>>(
        new Map([
          ['t1-tu', 'success' as const],
          ['t2-tu', 'running' as const],
        ]),
      )
      const [closed, setClosed] = useState(false)
      const settle = () =>
        setStatus(new Map([['t1-tu', 'success' as const], ['t2-tu', 'success' as const]]))
      const members = [toolMsg('t1'), toolMsg('t2')]
      return (
        <ToolStatusProvider value={status}>
          <ToolResultProvider value={new Map()}>
              <BackgroundToolProvider value={undefined}>
                <ToolGroupCard members={members} memberItemIndices={[0, 1]} working closed={closed} />
                <button type="button" data-testid="settle" onClick={settle} />
                <button type="button" data-testid="close" onClick={() => setClosed(true)} />
              </BackgroundToolProvider>
          </ToolResultProvider>
        </ToolStatusProvider>
      )
    }

    it('folds a settled live group mid-turn the moment a boundary row closes it', () => {
      const { container, getByTestId } = render(<ClosureHarness />)
      expect(isOpen(container)).toBe(true) // running → live → open
      fireEvent.click(getByTestId('settle'))
      // settled but not closed yet → still may grow → stays open mid-turn
      expect(isOpen(container)).toBe(true)
      fireEvent.click(getByTestId('close')) // a boundary row lands
      expect(isOpen(container)).toBe(false) // group is final → folds mid-turn
    })

    it('keeps a settled live group open all turn while it can still grow (not closed)', () => {
      const { container, getByTestId } = render(<ClosureHarness />)
      fireEvent.click(getByTestId('settle'))
      expect(isOpen(container)).toBe(true) // not closed = live tail, may grow
    })

    it('lets the user collapse a settled tail group mid-turn', () => {
      const { container, getByTestId } = render(<ClosureHarness />)
      fireEvent.click(getByTestId('settle'))
      expect(isOpen(container)).toBe(true) // held open because it may grow
      // Once every tool has settled the header carries no badge explaining the
      // hold, so an explicit fold MUST win over it — otherwise the click looks
      // broken. (A running member still force-opens: that state does announce
      // itself, and hiding it would bury work the user can't see.)
      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(false)
    })

    it('does not fold a closed group while a member is still running', () => {
      const { container } = renderGroup({
        members: [toolMsg('t1'), toolMsg('t2')],
        toolStatus: new Map<string, ToolStatus>([
          ['t1-tu', 'success'],
          ['t2-tu', 'running'],
        ]),
        working: true,
        closed: true,
      })
      expect(isOpen(container)).toBe(true) // live wins over closed
    })

    it('search force-expands a settled closed group', () => {
      const { container } = renderGroup({
        members: [toolMsg('t1', 'Read', { file_path: 'needle.ts' }), toolMsg('t2', 'Grep')],
        toolStatus: new Map<string, ToolStatus>([
          ['t1-tu', 'success'],
          ['t2-tu', 'success'],
        ]),
        working: true,
        closed: true,
        searchQuery: 'needle',
      })
      expect(isOpen(container)).toBe(true)
    })

    it('respects a manual open of a settled closed group', () => {
      const { container } = renderGroup({
        members: [toolMsg('t1'), toolMsg('t2')],
        toolStatus: new Map<string, ToolStatus>([
          ['t1-tu', 'success'],
          ['t2-tu', 'success'],
        ]),
        working: true,
        closed: true,
      })
      expect(isOpen(container)).toBe(false)
      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(true)
    })

    it('does not reopen a boundary-closed group via the turn-end settle hold', () => {
      vi.useFakeTimers()
      function H() {
        const [status, setStatus] = useState<Map<string, ToolStatus>>(
          new Map([
            ['t1-tu', 'success' as const],
            ['t2-tu', 'running' as const],
          ]),
        )
        const [closed] = useState(true)
        const [working, setWorking] = useState(true)
        const settle = () =>
          setStatus(new Map([['t1-tu', 'success' as const], ['t2-tu', 'success' as const]]))
        return (
          <ToolStatusProvider value={status}>
            <ToolResultProvider value={new Map()}>
                <BackgroundToolProvider value={undefined}>
                  <ToolGroupCard
                    members={[toolMsg('t1'), toolMsg('t2')]}
                    memberItemIndices={[0, 1]}
                    working={working}
                    closed={closed}
                  />
                  <button type="button" data-testid="settle" onClick={settle} />
                  <button type="button" data-testid="end" onClick={() => setWorking(false)} />
                </BackgroundToolProvider>
            </ToolResultProvider>
          </ToolStatusProvider>
        )
      }
      const { container, getByTestId } = render(<H />)
      fireEvent.click(getByTestId('settle'))
      expect(isOpen(container)).toBe(false) // folds mid-turn once settled+closed
      fireEvent.click(getByTestId('end')) // turn ends — settleHold would reopen it
      expect(isOpen(container)).toBe(false) // closed group ignores settleHold
      act(() => {
        vi.advanceTimersByTime(2300)
      })
      expect(isOpen(container)).toBe(false) // stays folded after the hold elapses
    })
  })

  describe('turn boundary & settle-hold edge cases', () => {
    function TurnHarness() {
      const [status, setStatus] = useState<Map<string, ToolStatus>>(
        new Map([
          ['t1-tu', 'success' as const],
          ['t2-tu', 'running' as const],
        ]),
      )
      const [working, setWorking] = useState(true)
      const settle = () =>
        setStatus(new Map([['t1-tu', 'success' as const], ['t2-tu', 'success' as const]]))
      const members = [toolMsg('t1'), toolMsg('t2')]
      return (
        <ToolStatusProvider value={status}>
          <ToolResultProvider value={new Map()}>
              <BackgroundToolProvider value={undefined}>
                <ToolGroupCard members={members} memberItemIndices={[0, 1]} working={working} />
                <button type="button" data-testid="settle" onClick={settle} />
                <button type="button" data-testid="end" onClick={() => setWorking(false)} />
                <button type="button" data-testid="start" onClick={() => setWorking(true)} />
              </BackgroundToolProvider>
          </ToolResultProvider>
        </ToolStatusProvider>
      )
    }

    it('does not reopen the previous turn tail group at the start of a new turn', () => {
      vi.useFakeTimers()
      const { container, getByTestId } = render(<TurnHarness />)
      expect(isOpen(container)).toBe(true) // running → live
      fireEvent.click(getByTestId('settle'))
      expect(isOpen(container)).toBe(true) // settled tail, may still grow
      fireEvent.click(getByTestId('end'))
      act(() => {
        vi.advanceTimersByTime(2300)
      })
      expect(isOpen(container)).toBe(false) // folded after the settle hold
      // A fresh turn starts. `wasLive` must reset so the previous turn's group
      // doesn't flash open again just because the session is working.
      fireEvent.click(getByTestId('start'))
      expect(isOpen(container)).toBe(false)
    })

    it('will not fold out from under the pointer, and folds once it leaves', () => {
      vi.useFakeTimers()
      const { container, getByTestId } = render(<TurnHarness />)
      fireEvent.click(getByTestId('settle'))
      fireEvent.click(getByTestId('end')) // grace window opens
      expect(isOpen(container)).toBe(true)
      const card = container.querySelector('.tool-group-card')! as HTMLElement
      // jsdom has no real hover state, and the component asks the DOM for it
      // (`:hover` also catches a stationary cursor the card grew underneath).
      const hover = vi.spyOn(card, 'matches').mockImplementation((sel) => sel === ':hover')
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(isOpen(container)).toBe(true) // someone is reading it
      hover.mockReturnValue(false)
      act(() => {
        vi.advanceTimersByTime(400) // next re-check after they leave
      })
      expect(isOpen(container)).toBe(false)
    })

    it('will not fold while a text selection runs through the card', () => {
      vi.useFakeTimers()
      const { container, getByTestId } = render(<TurnHarness />)
      fireEvent.click(getByTestId('settle'))
      fireEvent.click(getByTestId('end'))
      const card = container.querySelector('.tool-group-card')!
      vi.stubGlobal('getSelection', () => ({
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => ({ commonAncestorContainer: card }),
      }))
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(isOpen(container)).toBe(true) // copying something out of it

      vi.stubGlobal('getSelection', () => ({ isCollapsed: true, rangeCount: 0 }))
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(isOpen(container)).toBe(false)
    })

    it('lets a user collapse a tail group during the settle hold', () => {
      vi.useFakeTimers()
      const { container, getByTestId } = render(<TurnHarness />)
      fireEvent.click(getByTestId('settle'))
      fireEvent.click(getByTestId('end')) // settle hold opens the tail group
      expect(isOpen(container)).toBe(true)
      // Explicit user fold inside the grace window must win over the hold.
      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(false)
      act(() => {
        vi.advanceTimersByTime(2300)
      })
      expect(isOpen(container)).toBe(false)
    })
  })

  describe('inline-card arrival animations', () => {
    const t1 = toolMsg('t1')
    const bash = toolMsg('t2', 'Bash', { command: 'npm test' })
    const agentDone = toolMsg('t2', 'Agent', { description: 'audit' })

    /** Group with one tool that appends a second member on demand. t1 has no
     *  status entry → reads as running → the group mounts open (and stays
     *  open once t2 arrives, also status-less). Message identities are stable
     *  across the append so propsEqual sees exactly the membership change. */
    function AppendHarness() {
      const [members, setMembers] = useState(() => [t1])
      return (
        <ToolStatusProvider value={new Map()}>
          <ToolResultProvider value={new Map()}>
              <BackgroundToolProvider value={undefined}>
                <ToolGroupCard
                  members={members}
                  memberItemIndices={members.map((_, i) => i)}
                  working
                />
                <button
                  type="button"
                  data-testid="append"
                  onClick={() => setMembers([t1, bash])}
                />
              </BackgroundToolProvider>
          </ToolResultProvider>
        </ToolStatusProvider>
      )
    }

    function memberOf(container: HTMLElement, id: string): HTMLElement {
      return container.querySelector(`[data-member-tool-use-id="${id}"]`) as HTMLElement
    }

    it('tweens the body height when content grows while the group is open', () => {
      // Regression: growth inside an OPEN group (a member appending, a result
      // section landing) used to snap the pinned body height straight to the
      // new value — the AnimatedCollapse ResizeObserver default. The group
      // must opt into the resize tween instead.
      vi.useFakeTimers()
      const { container } = renderGroup({
        members: [t1],
        toolStatus: new Map(), // absent → running → group opens
        working: true,
      })
      expect(isOpen(container)).toBe(true)
      const body = container.querySelector('.tool-group-collapse') as HTMLElement
      const content = container.querySelector('.tool-group-body') as HTMLElement
      // happy-dom has no layout — mock the laid-out height on the metric the
      // collapse reads (same technique as AnimatedCollapse.test.tsx: the pin and
      // its comparisons go through the used height, which an ancestor transform
      // cannot scale). The rect is deliberately left alone: nothing reads it, and
      // faking it to the same number would hide a rect read reintroduced later.
      vi.spyOn(body, 'offsetHeight', 'get').mockReturnValue(60)
      vi.spyOn(content, 'offsetHeight', 'get').mockReturnValue(100)

      act(() => fireResize(content))

      // Tween, not snap: pinned at the current rendered height with the
      // animation machinery engaged…
      expect(body.style.height).toBe('60px')
      expect(body.classList.contains('animating')).toBe(true)

      act(() => {
        vi.advanceTimersByTime(400)
      })
      // …then settled on the content's natural height.
      expect(body.style.height).toBe('100px')
      expect(body.classList.contains('animating')).toBe(false)
    })

    it('plays a one-shot entrance on a member appended into an open group', () => {
      const { container, getByTestId } = render(<AppendHarness />)
      expect(memberOf(container, 't1-tu').className).not.toContain('tool-group-member-enter')

      fireEvent.click(getByTestId('append'))

      // The newcomer fades in; the existing member must not re-animate.
      expect(memberOf(container, 't2-tu').className).toContain('tool-group-member-enter')
      expect(memberOf(container, 't1-tu').className).not.toContain('tool-group-member-enter')
    })

    it('does not replay the entrance when the group mounts with members already present', () => {
      // The Virtuoso scroll-back remount case: the whole card remounts with
      // every member already in the members array — none of them "arrived".
      const { container, getByRole } = renderGroup({
        members: [toolMsg('a', 'Read', { file_path: '/a.ts' }), toolMsg('b', 'Read', { file_path: '/b.ts' })],
        toolStatus: new Map([
          ['a-tu', 'success'],
          ['b-tu', 'success'],
        ]),
      })
      fireEvent.click(getByRole('button', { name: /2 tool calls/i }))
      for (const el of container.querySelectorAll('[data-member-tool-use-id]')) {
        expect(el.className).not.toContain('tool-group-member-enter')
      }
    })

    it('no entrance for a member that arrives while the group is closed — the fold-open covers it', () => {
      // t2 is a finished subagent, so the append does not force the group
      // open; when the user later opens it, the fold animation is the reveal
      // and the member must not double-animate.
      function ClosedAppendHarness() {
        const [members, setMembers] = useState(() => [t1])
        return (
          <ToolStatusProvider value={new Map([['t1-tu', 'success' as const]])}>
            <ToolResultProvider value={new Map()}>
                <BackgroundToolProvider value={undefined}>
                  <ToolGroupCard
                    members={members}
                    memberItemIndices={members.map((_, i) => i)}
                    subagentStatuses={new Map([['t2-tu', { status: 'done' } as unknown as ActiveSubagent]])}
                  />
                  <button
                    type="button"
                    data-testid="append"
                    onClick={() => setMembers([t1, agentDone])}
                  />
                </BackgroundToolProvider>
            </ToolResultProvider>
          </ToolStatusProvider>
        )
      }
      const { container, getByTestId } = render(<ClosedAppendHarness />)
      expect(isOpen(container)).toBe(false)
      fireEvent.click(getByTestId('append'))
      expect(isOpen(container)).toBe(false) // settled arrival keeps it folded

      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(true)
      expect(memberOf(container, 't2-tu').className).not.toContain('tool-group-member-enter')
    })

    it('no entrance for a member appended into a folded group the user opened before', () => {
      // Body-mounted variant of the case above: the group was opened (body
      // latch set) and folded again; the body keeps rendering its members
      // while hidden. An arrival there must not animate invisibly and then
      // double-animate over the fold-open when the user reopens.
      function FoldedAppendHarness() {
        const [members, setMembers] = useState(() => [t1])
        return (
          <ToolStatusProvider value={new Map([['t1-tu', 'success' as const]])}>
            <ToolResultProvider value={new Map()}>
                <BackgroundToolProvider value={undefined}>
                  <ToolGroupCard
                    members={members}
                    memberItemIndices={members.map((_, i) => i)}
                    closed
                    subagentStatuses={new Map([['t2-tu', { status: 'done' } as unknown as ActiveSubagent]])}
                  />
                  <button
                    type="button"
                    data-testid="append"
                    onClick={() => setMembers([t1, agentDone])}
                  />
                </BackgroundToolProvider>
            </ToolResultProvider>
          </ToolStatusProvider>
        )
      }
      const { container, getByTestId } = render(<FoldedAppendHarness />)
      expect(isOpen(container)).toBe(false)

      // Open once (mounts the body), fold again — a settled closed group
      // honors the manual fold.
      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(true)
      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(false)

      fireEvent.click(getByTestId('append'))
      expect(isOpen(container)).toBe(false)

      fireEvent.click(container.querySelector('.tool-group-toggle')!)
      expect(isOpen(container)).toBe(true)
      expect(memberOf(container, 't2-tu').className).not.toContain('tool-group-member-enter')
    })

    it('fallback: clears the entrance class when no animationend ever fires', () => {
      // jsdom never delivers animationend, so only the fallback timer can
      // strip the class — the prefers-reduced-motion safety net (same shape
      // as GridClipEnter's fallback test).
      vi.useFakeTimers()
      const { container, getByTestId } = render(<AppendHarness />)
      fireEvent.click(getByTestId('append'))
      expect(memberOf(container, 't2-tu').className).toContain('tool-group-member-enter')

      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(memberOf(container, 't2-tu').className).not.toContain('tool-group-member-enter')
    })
  })
})

/** happy-dom has no layout: the pin and every comparison read the USED height
 *  (`offsetHeight`), so a test models a box by faking that metric — the same
 *  approach (and the same reason) as AnimatedCollapse.test.tsx. */
function mockLayoutHeight(el: HTMLElement, height: number) {
  vi.spyOn(el, 'offsetHeight', 'get').mockReturnValue(height)
}

describe('ToolGroupCard — a member fold inside the group body', () => {
  const membersWithResult = (): { members: SdkMessage[]; toolStatus: Map<string, ToolStatus>; toolResults: Map<string, ToolResultEntry> } => ({
    members: [toolMsg('t1', 'Bash', { command: 'find . -maxdepth 1 -type f' })],
    toolStatus: new Map<string, ToolStatus>([['t1-tu', 'success']]),
    toolResults: new Map<string, ToolResultEntry>([['t1-tu', { content: 'x\ny\nz', isError: false }]]),
  })

  it('releases the group body pin when a member result row expands', () => {
    // The reported bug: the group body's pin relays the member fold's growth to
    // the transcript one ResizeObserver broadcast late, which paints the cards
    // below the group one growth-step low, every frame.
    vi.useFakeTimers()
    const { container } = renderGroup(membersWithResult())
    // Both boxes exist before the first open (unmountOnExit=false renders the
    // body and its content even while folded), and the heights must be faked
    // BEFORE the click: the open fold reads the content's used height in the
    // same commit, and happy-dom reports 0 for every box.
    const groupBody = container.querySelector('.tool-group-collapse') as HTMLElement
    const groupContent = container.querySelector('.tool-group-body') as HTMLElement
    mockLayoutHeight(groupBody, 300)
    mockLayoutHeight(groupContent, 300)
    fireEvent.click(container.querySelector('.tool-group-toggle')!) // members mount on first open
    act(() => { vi.advanceTimersByTime(400) })
    expect(groupBody.style.height).toBe('300px') // settled open, pinned

    const summary = container.querySelector('.tool-result-summary') as HTMLElement
    const nestedBody = summary.parentElement!.querySelector('.animated-collapse') as HTMLElement
    const nestedContent = summary.parentElement!.querySelector('.animated-collapse-content') as HTMLElement
    mockLayoutHeight(nestedBody, 0)
    mockLayoutHeight(nestedContent, 400)
    fireEvent.click(summary)

    // The member fold owns the height now: the group must not clip it.
    expect(nestedBody.classList.contains('animating')).toBe(true)
    expect(groupBody.style.height).toBe('')

    act(() => { vi.advanceTimersByTime(400) })
    // Settled: the member content is still rendered inside the group.
    expect(container.querySelector('.tool-result-details')).not.toBeNull()
  })

  it("keeps a folded group's 0px pin (a search-forced result row inside it)", () => {
    // ToolResultDetails force-expands itself on a search hit, which can open a
    // member's result inside a group that is itself folded. Releasing the folded
    // body's 0px pin there would spill the whole group open.
    vi.useFakeTimers()
    const { container } = renderGroup(membersWithResult())
    const groupBody = container.querySelector('.tool-group-collapse') as HTMLElement
    const groupContent = container.querySelector('.tool-group-body') as HTMLElement
    mockLayoutHeight(groupBody, 300)
    mockLayoutHeight(groupContent, 300)
    const toggle = container.querySelector('.tool-group-toggle') as HTMLElement
    fireEvent.click(toggle) // open once: members mount and the body pins to a real height
    act(() => { vi.advanceTimersByTime(400) })
    expect(groupBody.style.height).toBe('300px')

    fireEvent.click(toggle) // fold it back
    act(() => { vi.advanceTimersByTime(400) })
    expect(groupBody.style.height).toBe('0px')

    fireEvent.click(container.querySelector('.tool-result-summary')!)

    expect(groupBody.style.height).toBe('0px')
  })
})

describe('ToolGroupCard: monitor event members', () => {
  const settled = new Map<string, ToolStatus>([['t1-tu', 'success']])

  it('renders a monitor member as its ToolCard-anatomy card inside the group body', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1', 'Monitor'), monitorEventMsg('e1')],
      toolStatus: settled,
      closed: true,
      working: false,
    })
    // Settled group folds; the header still reports the monitor entry.
    expect(container.textContent).toContain('Monitor')
    fireEvent.click(container.querySelector('.tool-group-toggle')!)
    expect(container.querySelector('.tool-card-monitor-event')).toBeTruthy()
    expect(container.querySelector('.monitor-event-pre')?.textContent).toBe('jobs: verify=in_progress')
  })

  it('counts monitor batches in the header tally and folds repeats by title', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1', 'Monitor'), monitorEventMsg('e1'), monitorEventMsg('e2')],
      toolStatus: settled,
      closed: true,
      working: false,
    })
    // 1 tool + 2 batches = 3; the two same-title batches fold into one entry.
    expect(container.querySelector('.tool-group-count')?.textContent).toBe('3')
    const names = container.querySelector('.tool-group-names')?.textContent ?? ''
    expect(names).toContain('Monitor ci watch +2')
  })

  it('force-opens on a search hit inside an event body and lights the active ordinal', () => {
    const { container } = renderGroup({
      members: [toolMsg('t1', 'Monitor'), monitorEventMsg('e1')],
      toolStatus: settled,
      closed: true,
      working: false,
      searchQuery: 'verify',
      activeMemberItemIndex: 1,
      activeMatchInItem: 0,
    })
    expect(isOpen(container)).toBe(true)
    const active = container.querySelectorAll('.monitor-event-pre mark.search-hl-active')
    expect(active).toHaveLength(1)
    expect(active[0]!.textContent).toBe('verify')
  })
})
