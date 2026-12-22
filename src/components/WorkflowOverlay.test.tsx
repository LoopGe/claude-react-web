import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { __resetFloatingSurfacesForTests as __resetForTests, getEscapeStackCount } from '../hooks/floating-surface-registry'
import { WorkflowOverlay } from './WorkflowOverlay'
import type { WorkflowRecord } from '../session-store/types'

// MessageList is a heavy virtualized transcript — irrelevant to the Escape
// wiring under test. Stub it so the overlay's own contract is what's exercised.
// The stub still CAPTURES props so a test can pin the emptyStateContent the
// overlay must pass (MessageList's `items.length` empty-state gate never fires
// for this nested view — `items` is the FULL session transcript — so without
// an explicit emptyStateContent the right column would fall through to the
// default "Start a conversation" stack or, with that gate, to blank).
const messageListProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null }))
vi.mock('./MessageList', () => ({
  MessageList: (props: Record<string, unknown>) => {
    messageListProps.last = props
    return <div data-testid="mock-message-list" />
  },
}))

const record = (over: Partial<WorkflowRecord> = {}): WorkflowRecord => ({
  toolUseId: 'wf-1',
  label: 'Test Workflow',
  status: 'running',
  phases: [],
  childAgents: [],
  ...over,
})

afterEach(() => {
  cleanup()
  __resetForTests()
})

describe('WorkflowOverlay phase tree', () => {
  it('uses the project overlay scrollbar, not the native one', () => {
    const { container } = render(<WorkflowOverlay sessionId="s" record={record()} items={[]} onClose={vi.fn()} />)
    const tree = container.querySelector('.workflow-phase-tree') as HTMLElement
    expect(tree.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(tree.parentElement?.querySelector('.os-track-vertical')).not.toBeNull()
  })
})

describe('WorkflowOverlay escape stack', () => {
  it('passes a workflow-specific emptyStateContent, never the new-chat default', () => {
    // MessageList's default empty state ("Start a conversation") is for a
    // transcript with NO DATA. `items` here is the FULL session transcript, so
    // MessageList's `items.length` gate can never fire for this nested view —
    // the overlay has to supply its own empty copy or the right column falls
    // through to the new-chat stack (or, with that gate, to blank).
    render(<WorkflowOverlay sessionId="s" record={record()} items={[]} onClose={vi.fn()} />)
    const el = messageListProps.last?.emptyStateContent as React.ReactElement | undefined
    expect(el).toBeTruthy()
    const { container } = render(el!)
    expect(container.textContent).toContain('No workflow output yet')
    expect(container.textContent).not.toContain('Start a conversation')
  })

  it('registers in the escape stack while mounted and unregisters on unmount', () => {
    const { unmount } = render(<WorkflowOverlay sessionId="s" record={record()} items={[]} onClose={vi.fn()} />)
    expect(getEscapeStackCount()).toBe(1)
    unmount()
    expect(getEscapeStackCount()).toBe(0)
  })

  it('Esc closes the workflow when no child is focused', () => {
    const onClose = vi.fn()
    render(<WorkflowOverlay sessionId="s" record={record()} items={[]} onClose={onClose} />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Esc first unfocuses a drilled-in child, then closes on the next press', () => {
    const onClose = vi.fn()
    const rec = record({
      childAgents: [
        { toolUseId: 'child-1', label: 'Child', toolName: 'agent', phase: null, status: 'running', toolCount: 0 },
      ],
    })
    render(<WorkflowOverlay sessionId="s" record={rec} items={[]} onClose={onClose} />)

    // Drill into the child (the phase-tree row toggles focus).
    fireEvent.click(screen.getByRole('button', { name: /Child/ }))

    // First Esc: unfocus the child, keep the workflow open.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    // Second Esc: now nothing is focused → close.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('swallows Esc during the exit window (isExiting) without acting', () => {
    const onClose = vi.fn()
    render(<WorkflowOverlay sessionId="s" record={record()} items={[]} onClose={onClose} isExiting />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not fall through to bubble-phase listeners (App interrupt chain)', () => {
    const onBubble = vi.fn()
    window.addEventListener('keydown', onBubble)
    render(<WorkflowOverlay sessionId="s" record={record()} items={[]} onClose={vi.fn()} />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onBubble).not.toHaveBeenCalled()
    window.removeEventListener('keydown', onBubble)
  })

  it('forwards transcript detail and a single-turn Work Run state for the focused frame', () => {
    const rec = record({
      status: 'done',
      childAgents: [
        { toolUseId: 'child-1', label: 'Child', toolName: 'agent', phase: null, status: 'interrupted', toolCount: 0 },
      ],
    })
    render(<WorkflowOverlay sessionId="s" record={rec} items={[]} transcriptDetail="standard" onClose={vi.fn()} />)
    expect(messageListProps.last?.transcriptDetail).toBe('standard')
    expect(messageListProps.last?.workRunTurnKey).toBe('wf-1')
    expect(messageListProps.last?.workRunTurnState).toBe('done')

    fireEvent.click(screen.getByRole('button', { name: /Child/ }))
    expect(messageListProps.last?.workRunTurnKey).toBe('child-1')
    expect(messageListProps.last?.workRunTurnState).toBe('failed')
  })

  it('reads the focused frame\'s agent live scope from the owning session store', () => {
    const rec = record({
      childAgents: [
        { toolUseId: 'child-1', label: 'Child', toolName: 'agent', phase: null, status: 'running', toolCount: 0 },
      ],
    })
    render(<WorkflowOverlay sessionId="sess" record={rec} items={[]} onClose={vi.fn()} />)
    expect(messageListProps.last?.liveStoreId).toBe('sess')
    expect(messageListProps.last?.liveScope).toBe('agent:wf-1')

    fireEvent.click(screen.getByRole('button', { name: /Child/ }))
    expect(messageListProps.last?.liveStoreId).toBe('sess')
    expect(messageListProps.last?.liveScope).toBe('agent:child-1')
  })
})
