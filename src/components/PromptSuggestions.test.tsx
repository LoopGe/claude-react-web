import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { PromptSuggestions } from './PromptSuggestions'
import { clearResizeObserverStub, stubResizeObserver } from '../test/resize-observer-stub'

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  stubResizeObserver()
})

afterEach(() => {
  clearResizeObserverStub()
  vi.unstubAllGlobals()
})

describe('PromptSuggestions', () => {
  it('offers one chip per batch entry and fills on click', () => {
    const onPick = vi.fn()
    render(
      <PromptSuggestions
        suggestions={['开始改吧', '先把测试写出来', '调整下计划']}
        visible
        onPick={onPick}
      />,
    )
    const chips = screen.getAllByRole('button')
    expect(chips).toHaveLength(3)
    fireEvent.click(chips[1])
    expect(onPick).toHaveBeenCalledWith('先把测试写出来')
  })

  it('leaves a single candidate to the composer placeholder', () => {
    render(<PromptSuggestions suggestions={['跑测试']} visible onPick={vi.fn()} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('hides the batch while the draft is not empty', () => {
    render(
      <PromptSuggestions
        suggestions={['开始改吧', '先把测试写出来']}
        visible={false}
        onPick={vi.fn()}
      />,
    )
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('marks its body open so the collapsed dock cards can un-dock', () => {
    // State, not layout: messages.css keys the un-dock counter-rule on this
    // class, and the body stays mounted (height 0) while closed.
    const { container, rerender } = render(
      <PromptSuggestions suggestions={['开始改吧', '先把测试写出来']} visible onPick={vi.fn()} />,
    )
    const body = () => container.querySelector('.prompt-suggestions')
    expect(body()?.classList.contains('prompt-suggestions-open')).toBe(true)
    rerender(
      <PromptSuggestions
        suggestions={['开始改吧', '先把测试写出来']}
        visible={false}
        onPick={vi.fn()}
      />,
    )
    expect(body()?.classList.contains('prompt-suggestions-open')).toBe(false)
  })
})
