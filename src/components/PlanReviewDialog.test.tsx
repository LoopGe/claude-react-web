import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, fireEvent, within, cleanup } from '@testing-library/react'
import { PlanReviewDialog } from './PlanReviewDialog'
import type { PlanReviewRequest } from './PlanReviewDialog'

afterEach(() => {
  cleanup()
})

function planReview(): PlanReviewRequest {
  return {
    kind: 'plan-review',
    id: 'p1',
    toolName: 'ExitPlanMode',
    plan: '# Refactor\n- simplify approval',
    toolUseID: 'tu1',
    createdAt: 0,
  }
}

describe('PlanReviewDialog', () => {
  it('approves with no feedback and never mentions a permission mode change', () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Approve plan' }))
    expect(onDecide).toHaveBeenCalledWith('approve', undefined)
    expect(container.textContent).toContain('plan mode never changes them')
  })

  it('keeps feedback hidden until Request changes is selected', () => {
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={vi.fn()} />)
    expect(within(container).queryByRole('textbox', { name: 'Plan feedback' })).toBeNull()
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    expect(within(container).getByRole('textbox', { name: 'Plan feedback' })).toBeTruthy()
  })

  it('allows sending empty feedback (revise with no instructions)', () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    fireEvent.click(within(container).getByRole('button', { name: 'Send feedback' }))
    expect(onDecide).toHaveBeenCalledWith('revise', '')
  })

  it('trims feedback before sending', () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    fireEvent.change(within(container).getByRole('textbox', { name: 'Plan feedback' }), {
      target: { value: '  add tests  ' },
    })
    fireEvent.click(within(container).getByRole('button', { name: 'Send feedback' }))
    expect(onDecide).toHaveBeenCalledWith('revise', 'add tests')
  })

  it('Back returns to review without deciding and keeps the draft', () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    fireEvent.change(within(container).getByRole('textbox', { name: 'Plan feedback' }), {
      target: { value: 'more detail' },
    })
    fireEvent.click(within(container).getByRole('button', { name: 'Back' }))
    expect(onDecide).not.toHaveBeenCalled()
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    expect((within(container).getByRole('textbox', { name: 'Plan feedback' }) as HTMLTextAreaElement).value).toBe('more detail')
  })

  it('Dismiss ends the review without feedback', () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    fireEvent.click(within(container).getByRole('button', { name: 'Dismiss' }))
    expect(onDecide).toHaveBeenCalledWith('dismiss', undefined)
  })

  it('Esc dismisses rather than denying the plan', () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    const card = container.querySelector('.perm-card') as HTMLElement
    fireEvent.keyDown(card, { key: 'Escape' })
    expect(onDecide).toHaveBeenCalledWith('dismiss', undefined)
  })

  it('renders a Minimize button when onMinimize is provided', () => {
    const onMinimize = vi.fn()
    const { container } = render(
      <PlanReviewDialog request={planReview()} onDecide={vi.fn()} onMinimize={onMinimize} />,
    )
    fireEvent.click(within(container).getByRole('button', { name: 'Minimize' }))
    expect(onMinimize).toHaveBeenCalledTimes(1)
  })
})
