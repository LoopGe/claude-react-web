import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { useRef } from 'react'
import { useSlidingLens } from './useSlidingLens'
import { clearResizeObserverStub, fireResize, stubResizeObserver } from '../test/resize-observer-stub'

// Happy-dom has no layout engine: stamp the offset metrics the hook reads
// onto each item, and let tests change the active item's width without a
// re-render (the badge-clearing case).
function setBox(el: HTMLElement, left: number, width: number) {
  Object.defineProperty(el, 'offsetLeft', { value: left, configurable: true })
  Object.defineProperty(el, 'offsetWidth', { value: width, configurable: true })
  Object.defineProperty(el, 'offsetTop', { value: 0, configurable: true })
  Object.defineProperty(el, 'offsetHeight', { value: 30, configurable: true })
}

function Harness({ active, onReady }: { active: string; onReady: (items: Record<string, HTMLElement>) => void }) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const { lensRef } = useSlidingLens(containerRef, '.item.active', 2, 2)
  const items: Record<string, HTMLElement> = {}
  return (
    <div ref={containerRef}>
      <span ref={lensRef} data-testid="lens" />
      {['a', 'b'].map((id, index) => (
        <button
          key={id}
          className={id === active ? 'item active' : 'item'}
          ref={(el) => {
            if (!el) return
            setBox(el, index * 120, 100)
            items[id] = el
          }}
        />
      ))}
      <span data-testid="ready" ref={() => onReady(items)} />
    </div>
  )
}

describe('useSlidingLens', () => {
  beforeEach(() => {
    stubResizeObserver()
  })
  afterEach(() => {
    clearResizeObserverStub()
  })

  it('re-measures when the active item resizes without an owner re-render', () => {
    let items: Record<string, HTMLElement> = {}
    const { getByTestId } = render(<Harness active="a" onReady={(next) => (items = next)} />)
    const lens = getByTestId('lens')
    expect(lens.style.width).toBe('96px')

    // Simulate a child inside the active tab disappearing (e.g. the team
    // attention badge clearing) — the tab shrinks, the hook's owner does not
    // re-render, and only the active-item ResizeObserver can catch it.
    setBox(items.a, 0, 60)
    fireResize(items.a)

    expect(lens.style.width).toBe('56px')
  })

  it('tracks the active item across a tab switch', () => {
    let items: Record<string, HTMLElement> = {}
    const { getByTestId, rerender } = render(<Harness active="a" onReady={(next) => (items = next)} />)
    const lens = getByTestId('lens')
    expect(lens.style.left).toBe('2px')

    rerender(<Harness active="b" onReady={(next) => (items = next)} />)
    expect(lens.style.left).toBe('122px')

    setBox(items.b, 120, 60)
    fireResize(items.b)
    expect(lens.style.width).toBe('56px')
  })
})
