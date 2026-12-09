import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { WorkRunRow } from './WorkRunRow'
import type { WorkRun } from './work-run'

function run(extra: Partial<WorkRun> = {}): WorkRun {
  return {
    id: 'work:u1:start',
    state: 'done',
    summary: {
      rows: 5,
      toolCalls: 3,
      commands: 1,
      reads: 2,
      edits: 0,
      thoughts: 1,
      subagents: 0,
      monitors: 0,
      replies: 0,
      durationMs: 12_000,
    },
    members: [],
    memberIds: [],
    memberItemIndices: [],
    open: false,
    liveTail: 0,
    hiddenCount: 5,
    ...extra,
  }
}

describe('WorkRunRow', () => {
  it('renders the completed summary and count categories', () => {
    render(<WorkRunRow workRun={run()} onToggle={() => {}} />)

    expect(screen.getByText('Worked through 5 steps')).toBeTruthy()
    expect(screen.getByText(/1 command/)).toBeTruthy()
    expect(screen.getByText(/2 files read/)).toBeTruthy()
    expect(screen.getByText(/1 thought/)).toBeTruthy()
    expect(screen.getByText('12s')).toBeTruthy()
  })

  it('toggles the requested next state', () => {
    const onToggle = vi.fn()
    render(<WorkRunRow workRun={run()} onToggle={onToggle} />)

    fireEvent.click(screen.getByTestId('work-run-toggle'))
    expect(onToggle).toHaveBeenCalledWith(true)
  })

  it('renders a running header and the failed/stopped states', () => {
    const { rerender } = render(
      <WorkRunRow workRun={run({ state: 'running', summary: { ...run().summary, durationMs: undefined } })} onToggle={() => {}} />,
    )
    expect(screen.getByText('Working…')).toBeTruthy()

    rerender(<WorkRunRow workRun={run({ state: 'failed' })} onToggle={() => {}} />)
    expect(screen.getByText('Failed after 5 steps')).toBeTruthy()

    rerender(<WorkRunRow workRun={run({ state: 'stopped' })} onToggle={() => {}} />)
    expect(screen.getByText('Stopped after 5 steps')).toBeTruthy()
  })

  it('exposes aria-expanded and the run identity', () => {
    const { container } = render(<WorkRunRow workRun={run({ open: true })} onToggle={() => {}} />)
    const toggle = screen.getByTestId('work-run-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
  })
})