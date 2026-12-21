import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { ModelPicker } from './ModelPicker'
import { expectPortaledToBody } from './portal-test-utils'
import type { ModelOptions } from '../hooks/useModelOptions'

// Stub scrollIntoView — jsdom lacks it.
Element.prototype.scrollIntoView = vi.fn()

afterEach(() => cleanup())

function makeProps(overrides: Partial<Parameters<typeof ModelPicker>[0]> = {}) {
  const options: ModelOptions = {
    models: [{ id: 'm1' }, { id: 'm2' }],
    recents: [],
    defaultModel: 'm1',
  }
  return {
    // `source: null` = no anchor element, i.e. nothing to carry an accent from.
    anchor: { x: 0, y: 0, source: null },
    current: undefined,
    options,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  }
}

describe('ModelPicker', () => {
  it('portals to <body> so its viewport anchor is honoured', () => {
    const { container } = render(<ModelPicker {...makeProps()} />)
    expectPortaledToBody(container, '.model-picker')
  })

  it('dismisses on an outside mousedown but not on one inside the portalled list', () => {
    // Same seam the portal moved: the dismissal listener is on `window`, and
    // staying open depends on the root's onMouseDown stopPropagation — now
    // delegated at <body> rather than inside the panel.
    const props = makeProps()
    render(<ModelPicker {...props} />)

    fireEvent.mouseDown(document.querySelector('.model-picker-input')!)
    fireEvent.mouseDown(document.querySelector('.model-picker-item')!)
    expect(props.onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(document.documentElement)
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it('records the owning panel id on the portalled root', () => {
    // Portalling takes the picker out of the panel's subtree, so DOM ancestry
    // can no longer answer "whose surface is this". The marker's VALUE is the
    // owning panel id, which is what lets a per-panel consumer (EasterEggGame)
    // tell this panel's popover from a sibling's.
    const panel = document.createElement('div')
    panel.className = 'chat-panel'
    panel.setAttribute('data-panel-id', 'sess-1')
    const chip = document.createElement('button')
    panel.appendChild(chip)
    document.body.appendChild(panel)
    try {
      render(<ModelPicker {...makeProps({ anchor: { x: 0, y: 0, source: chip } })} />)
      const picker = document.querySelector('.model-picker') as HTMLElement
      expect(picker.getAttribute('data-portaled')).toBe('sess-1')
    } finally {
      panel.remove()
    }
  })

  it('stamps the marker empty for a surface opened outside any panel', () => {
    const chip = document.createElement('button')
    document.body.appendChild(chip)
    try {
      render(<ModelPicker {...makeProps({ anchor: { x: 0, y: 0, source: chip } })} />)
      const picker = document.querySelector('.model-picker') as HTMLElement
      // Marked (so the fill remap applies), with no owning panel id to record.
      expect(picker.getAttribute('data-portaled')).toBe('')
    } finally {
      chip.remove()
    }
  })

  // Shared useListSelection wiring: hover only moves the highlight; the arrow
  // keys scroll the row they land on.
  it('hovers without scrolling and scrolls the row arrow navigation lands on', () => {
    render(<ModelPicker {...makeProps()} />)
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView)
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.model-picker-item'))
    scrollIntoView.mockClear()

    fireEvent.mouseEnter(rows()[0])
    expect(rows()[0].className).toContain('selected')
    expect(scrollIntoView).not.toHaveBeenCalled()

    fireEvent.keyDown(document.querySelector('.model-picker')!, { key: 'ArrowDown' })
    expect(rows()[1].className).toContain('selected')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.instances[0]).toBe(rows()[1])
  })

  it('activates the highlighted row on Enter', () => {
    const props = makeProps()
    render(<ModelPicker {...props} />)

    fireEvent.keyDown(document.querySelector('.model-picker')!, { key: 'Enter' })

    expect(props.onSelect).toHaveBeenCalledWith('m1')
  })

  it('opens a two-level model seat with Model and Effort panes when effort metadata is present', () => {
    const onSelectEffort = vi.fn()
    const onClose = vi.fn()
    const props = makeProps({
      current: 'm1',
      onClose,
      effort: {
        options: [{ id: 'low', name: 'Low' }, { id: 'light', name: 'Light' }, { id: 'max', name: 'Max' }],
        defaultEffort: 'light',
        current: 'light',
        onSelect: onSelectEffort,
      },
    })
    const { unmount } = render(<ModelPicker {...props} />)
    const rootItems = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.model-picker-item'))
    expect(rootItems()).toHaveLength(2)
    expect(rootItems()[0]!.textContent).toContain('Model')
    expect(rootItems()[1]!.textContent).toContain('Effort')

    // Effort pane: offered choices use display names, no Default row because
    // the model declares a default, and the current choice is checked.
    fireEvent.click(rootItems()[1]!)
    const effortOptions = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(effortOptions.map(el => el.textContent)).toEqual(['Low', 'Light', 'Max'])
    expect(effortOptions[1]!.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(effortOptions[2]!)
    expect(onSelectEffort).toHaveBeenCalledWith('max')
    expect(onClose).toHaveBeenCalledOnce()
    unmount()

    // The Model row drills into the existing searchable model list.
    render(<ModelPicker {...props} />)
    fireEvent.click(rootItems()[0]!)
    expect(document.querySelector('.model-picker-input')).not.toBeNull()
    const modelRow = Array.from(document.querySelectorAll<HTMLButtonElement>('.model-picker-item'))
      .find(el => el.textContent?.includes('m2'))
    fireEvent.click(modelRow!)
    expect(props.onSelect).toHaveBeenCalledWith('m2')
  })

  it('shows a Default row only when the model has no default effort', () => {
    const onSelectEffort = vi.fn()
    const onClose = vi.fn()
    render(
      <ModelPicker
        {...makeProps({
          current: 'm1',
          onClose,
          effort: {
            options: [{ id: 'off', name: 'Off' }, { id: 'minimal', name: 'Minimal' }],
            current: undefined,
            onSelect: onSelectEffort,
          },
        })}
      />,
    )
    const rootItems = Array.from(document.querySelectorAll<HTMLButtonElement>('.model-picker-item'))
    fireEvent.click(rootItems[1]!)
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(options.map(el => el.textContent)).toEqual(['Default', 'Off', 'Minimal'])
    expect(options[0]!.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(options[0]!)
    expect(onSelectEffort).toHaveBeenCalledWith(undefined)
    expect(onClose).toHaveBeenCalledOnce()
  })
})
