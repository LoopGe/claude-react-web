import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, cleanup, waitFor, fireEvent } from '@testing-library/react'
import { AnimatePresence } from 'motion/react'
import { PinnedUserMessage } from './PinnedUserMessage'

// Cleanup is registered globally in src/test-setup.ts; the explicit hook here
// is redundant but harmless.
afterEach(() => {
  cleanup()
})

describe('PinnedUserMessage', () => {
  it('renders a pinned-user-message body button carrying the text and title', () => {
    const { container } = render(<PinnedUserMessage text="What is the plan?" onClick={() => {}} />)
    const root = container.querySelector('.pinned-user-message')
    expect(root).not.toBeNull()
    // The clickable body is a <button> inside the root <div>.
    const body = root?.querySelector('.pinned-user-message-body')
    expect(body?.tagName).toBe('BUTTON')
    expect(body?.getAttribute('title')).toBe('What is the plan?')
    // type="button" so it never submits a form.
    expect(body?.getAttribute('type')).toBe('button')
    expect(root?.querySelector('.pinned-user-message-text')?.textContent).toBe('What is the plan?')
  })

  it('applies the clearing class while a /clear is in flight', () => {
    const { container } = render(<PinnedUserMessage text="x" clearing onClick={() => {}} />)
    expect(container.querySelector('.pinned-user-message')?.className).toContain('pinned-user-message-clearing')
  })

  it('fires onClick when the body is clicked', () => {
    const onClick = vi.fn()
    const { container } = render(<PinnedUserMessage text="x" onClick={onClick} />)
    fireEvent.click(container.querySelector('.pinned-user-message-body')!)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('keeps the button mounted through the exit animation, then unmounts (AnimatePresence)', async () => {
    // Open/close motion is driven by motion.button + AnimatePresence. Smoke
    // test that AnimatePresence retains the node while exiting and removes it
    // after. The retention assertion (not just the eventual unmount) guards
    // against motion short-circuiting the exit in jsdom and unmounting
    // instantly. See the matching RecapWindow test for the same rationale.
    function Harness({ open }: { open: boolean }) {
      return (
        <AnimatePresence>
          {open && <PinnedUserMessage key="pinned" text="x" onClick={() => {}} />}
        </AnimatePresence>
      )
    }
    const { container, rerender } = render(<Harness open={true} />)
    expect(container.querySelector('.pinned-user-message')).not.toBeNull()

    rerender(<Harness open={false} />)
    expect(container.querySelector('.pinned-user-message')).not.toBeNull()

    await waitFor(() => {
      expect(container.querySelector('.pinned-user-message')).toBeNull()
    })
  })
})

describe('PinnedUserMessage question list (session outline rows)', () => {
  const row = (over: Partial<import('../utils/outline-merge').PinnedMessageRow> = {}) => ({
    id: 'r0',
    uuid: 'u0',
    seq: 0,
    text: 'a question',
    response: '',
    index: 0,
    loaded: true,
    ...over,
  })

  const openList = (container: HTMLElement) => {
    fireEvent.click(container.querySelector('.pinned-user-message-dropdown-toggle')!)
  }

  it('lists outline-only rows the transcript never loaded, with the answer preview', () => {
    const rows = [
      row({ id: 'r0', text: 'first', response: 'answer one', index: null, loaded: false }),
      row({ id: 'r1', uuid: 'u1', seq: 4, text: 'second', response: '', index: null, loaded: false }),
    ]
    const { container } = render(<PinnedUserMessage text="first" userMessages={rows} onClick={() => {}} />)
    openList(container)
    const items = container.querySelectorAll('.pinned-user-message-list-item')
    expect(items).toHaveLength(2)
    expect(items[0].querySelector('.pinned-user-message-list-question')?.textContent).toBe('first')
    expect(items[0].querySelector('.pinned-user-message-list-response')?.textContent).toBe('answer one')
    // An empty response renders NO second line.
    expect(items[1].querySelector('.pinned-user-message-list-response')).toBeNull()
    expect(items[0].getAttribute('title')).toBe('first')
  })

  it('routes a loaded row to the navigator and an unloaded one to the preview', () => {
    const onJumpTo = vi.fn()
    const onPreview = vi.fn()
    const rows = [
      row({ id: 'r0', text: 'loaded q', loaded: true }),
      row({ id: 'r1', uuid: 'u1', seq: 7, text: 'unloaded q', loaded: false, index: null }),
      row({ id: 'seq:9', uuid: null, seq: 9, text: 'no uuid', loaded: false, index: null }),
    ]
    const { container } = render(
      <PinnedUserMessage text="loaded q" userMessages={rows} onJumpTo={onJumpTo} onPreview={onPreview} onClick={() => {}} />,
    )
    openList(container)
    const items = container.querySelectorAll<HTMLButtonElement>('.pinned-user-message-list-item')
    fireEvent.click(items[0])
    expect(onJumpTo).toHaveBeenCalledWith('r0')
    expect(onPreview).not.toHaveBeenCalled()

    fireEvent.click(items[0]) // list closed after the first click; re-open
    openList(container)
    const again = container.querySelectorAll<HTMLButtonElement>('.pinned-user-message-list-item')
    fireEvent.click(again[1])
    expect(onPreview).toHaveBeenCalledWith('u1')
    expect(again[2].disabled).toBe(true)
  })

  it('does not render the list when there are no rows', () => {
    const { container } = render(<PinnedUserMessage text="x" userMessages={[]} onClick={() => {}} />)
    expect(container.querySelector('.pinned-user-message-dropdown-toggle')).toBeNull()
  })
})

describe('PinnedUserMessage omitted-count hint', () => {
  it('renders the hidden-count hint only when the outline dropped rows', () => {
    const rows = [
      { id: 'r0', uuid: 'u0', seq: 0, text: 'q', response: '', index: 0, loaded: true },
    ]
    const { container } = render(
      <PinnedUserMessage text="q" userMessages={rows} omittedCount={12} onClick={() => {}} />,
    )
    fireEvent.click(container.querySelector('.pinned-user-message-dropdown-toggle')!)
    expect(container.querySelector('.pinned-user-message-list-omitted')?.textContent).toBe('12 earlier questions hidden')
  })

  it('omits the hint when nothing was dropped', () => {
    const rows = [
      { id: 'r0', uuid: 'u0', seq: 0, text: 'q', response: '', index: 0, loaded: true },
    ]
    const { container } = render(<PinnedUserMessage text="q" userMessages={rows} onClick={() => {}} />)
    fireEvent.click(container.querySelector('.pinned-user-message-dropdown-toggle')!)
    expect(container.querySelector('.pinned-user-message-list-omitted')).toBeNull()
  })
})
