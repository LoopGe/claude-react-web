import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { WorkRunRow } from './WorkRunRow'
import type { WorkRun } from './work-run'
import type { TranscriptRow } from './transcript-rows'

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
    memberRows: [],
    open: false,
    hiddenCount: 5,
    ...extra,
  }
}

describe('WorkRunRow', () => {
  it('renders the completed summary and count categories', () => {
    render(<WorkRunRow workRun={run()} onToggle={() => {}} renderBody={() => null} />)

    expect(screen.getByText('1 command · 2 files read · 1 thought')).toBeTruthy()
    expect(screen.getByText('12s')).toBeTruthy()
  })

  it('falls back to the worked title when the run has no categorized counts', () => {
    const empty = {
      rows: 5,
      toolCalls: 0,
      commands: 0,
      reads: 0,
      edits: 0,
      thoughts: 0,
      subagents: 0,
      monitors: 0,
      replies: 0,
    }
    render(<WorkRunRow workRun={run({ summary: empty })} onToggle={() => {}} renderBody={() => null} />)
    expect(screen.getByText('Worked through 5 steps')).toBeTruthy()
  })

  it('toggles the requested next state', () => {
    const onToggle = vi.fn()
    render(<WorkRunRow workRun={run()} onToggle={onToggle} renderBody={() => null} />)

    fireEvent.click(screen.getByTestId('work-run-toggle'))
    expect(onToggle).toHaveBeenCalledWith(true)
  })

  it('renders a running header and the failed/stopped states', () => {
    const noCounts = {
      rows: 0,
      toolCalls: 0,
      commands: 0,
      reads: 0,
      edits: 0,
      thoughts: 0,
      subagents: 0,
      monitors: 0,
      replies: 0,
    }
    const { rerender } = render(
      <WorkRunRow workRun={run({ state: 'running', summary: { ...noCounts, durationMs: undefined } })} onToggle={() => {}} renderBody={() => null} />,
    )
    expect(screen.getByText('Working…')).toBeTruthy()

    rerender(<WorkRunRow workRun={run({ state: 'failed' })} onToggle={() => {}} renderBody={() => null} />)
    expect(screen.getByText('Failed after 5 steps')).toBeTruthy()

    rerender(<WorkRunRow workRun={run({ state: 'stopped' })} onToggle={() => {}} renderBody={() => null} />)
    expect(screen.getByText('Stopped after 5 steps')).toBeTruthy()
  })

  it('keeps a running collapsed run closed until toggled', () => {
    const onToggle = vi.fn()
    const { container } = render(<WorkRunRow workRun={run({ state: 'running', open: false })} onToggle={onToggle} renderBody={() => null} />)
    const card = container.querySelector('[data-work-run-id="work:u1:start"]')
    expect(card?.getAttribute('data-work-run-body-open')).toBe('false')
    const toggle = screen.getByTestId('work-run-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledWith(true)
  })

  it('keeps member rows mounted through the close tween after first open', () => {
    const memberRows = ['a', 'b', 'c'].map((id) => ({ id } as TranscriptRow))
    const renderBody = vi.fn<(rows: readonly TranscriptRow[]) => null>(() => null)
    const { rerender } = render(
      <WorkRunRow workRun={run({ state: 'running', open: true, memberRows })} onToggle={() => {}} renderBody={renderBody} />,
    )
    expect(renderBody.mock.calls.at(-1)?.[0].map((row) => row.id)).toEqual(['a', 'b', 'c'])

    rerender(
      <WorkRunRow workRun={run({ state: 'done', open: false, memberRows })} onToggle={() => {}} renderBody={renderBody} />,
    )
    expect(renderBody.mock.calls.at(-1)?.[0].map((row) => row.id)).toEqual(['a', 'b', 'c'])
  })

  it('exposes aria-expanded and the run identity', () => {
    const { container } = render(<WorkRunRow workRun={run({ open: true })} onToggle={() => {}} renderBody={() => null} />)
    const toggle = screen.getByTestId('work-run-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-work-run-id="work:u1:start"]')).toBeTruthy()
  })
})