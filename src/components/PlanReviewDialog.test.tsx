import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, fireEvent, within, cleanup, act, waitFor } from '@testing-library/react'
import { PlanReviewDialog } from './PlanReviewDialog'
import type { PlanReviewRequest } from './PlanReviewDialog'

afterEach(() => {
  cleanup()
})

function planReview(): PlanReviewRequest {
  return {
    kind: 'plan-review',
    id: 'p1',
    toolName: 'SubmitPlan',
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
    expect(container.textContent).toContain('with your current permissions')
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

describe('PlanReviewDialog annotations', () => {
  async function selectInPlan(container: HTMLElement, phrase: string): Promise<void> {
    const roots = container.querySelectorAll('.plan-annotatable .md p, .plan-annotatable .md li')
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode())) {
        const text = node as Text
        const start = text.data.indexOf(phrase)
        if (start < 0) continue
        const range = document.createRange()
        range.setStart(text, start)
        range.setEnd(text, start + phrase.length)
        const selection = document.getSelection()!
        selection.removeAllRanges()
        selection.addRange(range)
        await act(async () => {
          document.dispatchEvent(new Event('selectionchange'))
        })
        return
      }
    }
    throw new Error(`phrase not found in plan: ${phrase}`)
  }

  async function openCommentPopover(): Promise<HTMLElement> {
    // The toolbar is lazy-loaded; wait until the selection it reacts to mounts it.
    const button = await waitFor(() => {
      const el = document.querySelector('[aria-label="Comment on selected text"]') as HTMLElement | null
      if (el === null) throw new Error('comment toolbar not mounted')
      return el
    })
    fireEvent.click(button)
    const popover = document.querySelector('.plan-annotation-popover') as HTMLElement | null
    expect(popover).not.toBeNull()
    return popover!
  }

  it('adds a floating comment, saves it as a pin, and deletes it from the pin editor', async () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    await selectInPlan(container, 'simplify approval')
    const popover = await openCommentPopover()
    const textarea = within(popover).getByRole('textbox', { name: 'Comment on simplify approval' })
    const save = within(popover).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(textarea, { target: { value: 'add tests' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    expect(document.querySelector('.plan-annotation-popover')).toBeNull()

    const pin = container.querySelector('.plan-annotation-pin') as HTMLButtonElement
    expect(pin).not.toBeNull()
    expect(pin.textContent).toBe('1')
    expect(pin.getAttribute('aria-label')).toBe('Annotation 1: simplify approval')

    fireEvent.click(pin)
    const editor = document.querySelector('.plan-annotation-popover') as HTMLElement
    // happy-dom reports a 0×0 trigger rect, so AnchoredPopover keeps the
    // popover visibility:hidden here (dropped from the a11y tree) — query the
    // DOM directly for the pin-anchored editor.
    expect((editor.querySelector('textarea') as HTMLTextAreaElement).value).toBe('add tests')
    const deleteButton = [...editor.querySelectorAll('button')].find((b) => b.textContent === 'Delete')
    expect(deleteButton).toBeTruthy()
    fireEvent.click(deleteButton!)
    expect(container.querySelector('.plan-annotation-pin')).toBeNull()
    expect(document.querySelector('.plan-annotation-popover')).toBeNull()
  })

  it('re-selecting an annotated passage reopens its editor instead of duplicating', async () => {
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={vi.fn()} />)
    await selectInPlan(container, 'simplify approval')
    const first = await openCommentPopover()
    fireEvent.change(within(first).getByRole('textbox', { name: 'Comment on simplify approval' }), {
      target: { value: 'add tests' },
    })
    fireEvent.click(within(first).getByRole('button', { name: 'Save' }))

    await selectInPlan(container, 'simplify approval')
    const again = await openCommentPopover()
    expect((again.querySelector('textarea') as HTMLTextAreaElement).value).toBe('add tests')
    expect([...again.querySelectorAll('button')].some((b) => b.textContent === 'Delete')).toBe(true)
    expect(container.querySelectorAll('.plan-annotation-pin').length).toBe(1)
  })

  it('restores annotated drafts and resumes the id sequence past them', async () => {
    const request = { ...planReview(), plan: ['# Refactor', '- simplify approval', '- keep tests'].join('\n') }
    const { container } = render(
      <PlanReviewDialog
        request={request}
        initialDraft={{
          annotations: [{ id: 'plan-annotation-1', blockIndex: 1, quote: 'simplify approval', comment: 'existing' }],
          feedback: 'overall draft',
        }}
        onDecide={vi.fn()}
      />,
    )
    expect([...container.querySelectorAll('.plan-annotation-pin')].map((p) => p.textContent)).toEqual(['1'])
    await selectInPlan(container, 'keep tests')
    const popover = await openCommentPopover()
    fireEvent.change(within(popover).getByRole('textbox', { name: 'Comment on keep tests' }), {
      target: { value: 'second' },
    })
    fireEvent.click(within(popover).getByRole('button', { name: 'Save' }))
    expect([...container.querySelectorAll('.plan-annotation-pin')].map((p) => p.getAttribute('data-annotation-id')))
      .toEqual(['plan-annotation-1', 'plan-annotation-2'])
    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    expect((within(container).getByRole('textbox', { name: 'Plan feedback' }) as HTMLTextAreaElement).value)
      .toBe('overall draft')
  })

  it('Escape closes the comment popover without dismissing the review', async () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    await selectInPlan(container, 'simplify approval')
    const popover = await openCommentPopover()
    const textarea = within(popover).getByRole('textbox', { name: 'Comment on simplify approval' })
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(document.querySelector('.plan-annotation-popover')).toBeNull()
    expect(container.querySelector('.perm-card-plan')).not.toBeNull()
    expect(onDecide).not.toHaveBeenCalled()
  })

  it('composes annotations and overall feedback into the revise message', async () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    await selectInPlan(container, 'simplify approval')
    const popover = await openCommentPopover()
    fireEvent.change(within(popover).getByRole('textbox', { name: 'Comment on simplify approval' }), {
      target: { value: 'add tests' },
    })
    fireEvent.click(within(popover).getByRole('button', { name: 'Save' }))

    fireEvent.click(within(container).getByRole('button', { name: 'Request changes' }))
    fireEvent.change(within(container).getByRole('textbox', { name: 'Plan feedback' }), {
      target: { value: 'also the docs' },
    })
    fireEvent.click(within(container).getByRole('button', { name: 'Send feedback' }))
    expect(onDecide).toHaveBeenCalledWith(
      'revise',
      `Plan annotations:

1. On: "simplify approval"
add tests

Overall feedback:
also the docs`,
      [{ blockIndex: 1, quote: 'simplify approval', comment: 'add tests' }],
    )
  })

  it('approve with annotations forwards them as decision annotations (not feedback)', async () => {
    const onDecide = vi.fn()
    const { container } = render(<PlanReviewDialog request={planReview()} onDecide={onDecide} />)
    await selectInPlan(container, 'simplify approval')
    const popover = await openCommentPopover()
    fireEvent.change(within(popover).getByRole('textbox', { name: 'Comment on simplify approval' }), {
      target: { value: 'add tests' },
    })
    fireEvent.click(within(popover).getByRole('button', { name: 'Save' }))
    fireEvent.click(within(container).getByRole('button', { name: 'Approve plan' }))
    expect(onDecide).toHaveBeenCalledWith(
      'approve',
      undefined,
      [{ blockIndex: 1, quote: 'simplify approval', comment: 'add tests' }],
    )
  })
})
