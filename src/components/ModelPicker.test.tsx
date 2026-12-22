import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { ModelPicker, type ModelPickerEffort } from './ModelPicker'
import { expectPortaledToBody } from './portal-test-utils'
import type { ModelOptions } from '../hooks/useModelOptions'

// Stub scrollIntoView — happy-dom lacks it.
Element.prototype.scrollIntoView = vi.fn()

const EFFORT_METADATA: Record<string, { efforts: Array<{ id: string; name: string }>; defaultEffort?: string }> = {
  m1: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
  m2: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] },
}

function makeEffort(overrides: Partial<ModelPickerEffort> = {}): ModelPickerEffort {
  return {
    resolve: (model: string) => EFFORT_METADATA[model] ?? { efforts: [] },
    ...overrides,
  }
}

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

const dialog = () => document.querySelector<HTMLElement>('.model-picker')
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.model-picker-item'))
const flyout = () => document.querySelector<HTMLElement>('.model-picker-flyout')
const flyoutItems = () => Array.from(document.querySelectorAll<HTMLElement>('.model-picker-flyout .ctx-menu-item'))

describe('ModelPicker', () => {
  it('portals to <body> so its viewport anchor is honoured', () => {
    const { container } = render(<ModelPicker {...makeProps()} />)
    expectPortaledToBody(container, '.model-picker')
  })

  it('dismisses on an outside mousedown but not on one inside the portalled list', () => {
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

  it('is inert while disabled but still dismisses via Escape and an outside press', () => {
    const onClose = vi.fn()
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ disabled: true, onClose, onSelect, effort: makeEffort() })} />)

    // No keyboard staging, navigation or activation while disabled.
    fireEvent.keyDown(dialog()!, { key: 'ArrowRight' })
    fireEvent.keyDown(dialog()!, { key: 't', ctrlKey: true })
    fireEvent.keyDown(dialog()!, { key: 'ArrowDown' })
    fireEvent.keyDown(dialog()!, { key: 'Enter' })
    expect(rows()[0]!.textContent).not.toContain('Low')
    expect(onSelect).not.toHaveBeenCalled()

    // A disabled picker must never trap the user.
    fireEvent.keyDown(dialog()!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    fireEvent.mouseDown(document.documentElement)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  // Shared useListSelection wiring: hover only moves the highlight; the arrow
  // keys scroll the row they land on.
  it('hovers without scrolling and scrolls the row arrow navigation lands on', () => {
    render(<ModelPicker {...makeProps()} />)
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView)
    scrollIntoView.mockClear()

    fireEvent.mouseEnter(rows()[0]!)
    expect(rows()[0]!.className).toContain('selected')
    expect(scrollIntoView).not.toHaveBeenCalled()

    fireEvent.keyDown(dialog()!, { key: 'ArrowDown' })
    expect(rows()[1]!.className).toContain('selected')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.instances[0]).toBe(rows()[1])
  })

  it('activates the highlighted row on Enter', () => {
    const props = makeProps()
    render(<ModelPicker {...props} />)

    fireEvent.keyDown(dialog()!, { key: 'Enter' })

    expect(props.onSelect).toHaveBeenCalledWith('m1', undefined)
  })

  it('opens a flat model list (no two-level root) with the lit row effort and a flyout', () => {
    const props = makeProps({ current: 'm1', effort: makeEffort({ current: 'high' }) })
    render(<ModelPicker {...props} />)

    // No root menu: the searchable list is the first thing shown.
    expect(document.querySelector('.model-picker-input')).not.toBeNull()
    expect(rows()).toHaveLength(2)
    // The lit row (m1) shows the level it would run with and opens the flyout.
    expect(rows()[0]!.textContent).toContain('High')
    expect(rows()[1]!.textContent).not.toContain('Low')
    // Default is always listed first, then the model's levels; the explicit
    // selection wins the check.
    expect(flyoutItems().map((el) => el.textContent)).toEqual(['Default', 'Low', 'High'])
    expect(flyoutItems()[2]!.getAttribute('aria-checked')).toBe('true')
  })

  it('commits model + effort together from the flyout', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(<ModelPicker {...makeProps({ current: 'm1', onSelect, onClose, effort: makeEffort() })} />)

    fireEvent.click(flyoutItems()[1]!)
    expect(onSelect).toHaveBeenCalledWith('m1', 'low')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('checks Default when no explicit level is set, even when the model declares a default', () => {
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ current: 'm1', onSelect, effort: makeEffort() })} />)

    expect(flyoutItems()[0]!.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(flyoutItems()[0]!)
    expect(onSelect).toHaveBeenCalledWith('m1', undefined)
  })

  it('steps the lit model effort with ←/→ and commits the staged pick with the model', () => {
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ current: 'm1', onSelect, effort: makeEffort() })} />)

    // m1 starts on its explicit/default selection (Default when no explicit
    // level exists) → → stages Low → → stages High.
    fireEvent.keyDown(dialog()!, { key: 'ArrowRight' })
    expect(rows()[0]!.textContent).toContain('Low')
    fireEvent.keyDown(dialog()!, { key: 'ArrowRight' })
    expect(rows()[0]!.textContent).toContain('High')
    fireEvent.keyDown(dialog()!, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('m1', 'high')
  })

  it('follows the highlight to another model: the flyout and effort readout switch with it', () => {
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ current: 'm1', onSelect, effort: makeEffort() })} />)

    fireEvent.mouseEnter(rows()[1]!)
    expect(flyoutItems().map((el) => el.textContent)).toEqual(['Default', 'Low', 'Medium'])
    // m2 declares no default and no explicit pick → Default is checked.
    expect(flyoutItems()[0]!.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(rows()[1]!)
    expect(onSelect).toHaveBeenCalledWith('m2', undefined)
  })

  it('shows no effort readout or flyout for a model without reasoning levels', () => {
    render(<ModelPicker {...makeProps({ current: 'm3', options: { models: [{ id: 'm3' }], recents: [], defaultModel: 'm3' }, effort: makeEffort() })} />)

    expect(rows()[0]!.querySelector('.model-picker-item-effort')).toBeNull()
    expect(flyout()).toBeNull()
  })

  it('shows the lit model identity and declared context window in the flyout', () => {
    render(<ModelPicker {...makeProps({
      current: 'm1',
      effort: makeEffort(),
      contextWindows: { m1: 128_000 },
    })} />)

    const details = flyout()!.querySelector('.model-picker-flyout-details')!
    expect(details.textContent).toContain('m1')
    expect(details.textContent).toContain('Context window: 128K')
  })

  it('lets ←/→ edit a typed query until ↑/↓ navigates the results', () => {
    render(<ModelPicker {...makeProps({ current: 'm1', effort: makeEffort() })} />)

    fireEvent.change(document.querySelector('.model-picker-input')!, { target: { value: 'm' } })
    fireEvent.keyDown(dialog()!, { key: 'ArrowRight' })
    expect(rows()[0]!.textContent).not.toContain('Low')

    fireEvent.keyDown(dialog()!, { key: 'ArrowDown' })
    fireEvent.keyDown(dialog()!, { key: 'ArrowRight' })
    expect(rows()[1]!.textContent).toContain('Low')
  })

  it('commits the model default (not the explicit level) when clicking the current model row', () => {
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ current: 'm1', onSelect, effort: makeEffort({ current: 'low' }) })} />)

    fireEvent.click(rows()[0]!)
    expect(onSelect).toHaveBeenCalledWith('m1', undefined)
  })

  it('cycles the lit model effort with Ctrl+T, staged until Enter', () => {
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ current: 'm1', onSelect, effort: makeEffort() })} />)

    // No explicit level → Default → Low → High.
    fireEvent.keyDown(dialog()!, { key: 't', ctrlKey: true })
    expect(rows()[0]!.textContent).toContain('Low')
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(dialog()!, { key: 'T', ctrlKey: true })
    expect(rows()[0]!.textContent).toContain('High')
    fireEvent.keyDown(dialog()!, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('m1', 'high')
  })

  it('leaves ←/→ alone on a model without reasoning levels', () => {
    render(<ModelPicker {...makeProps({ current: 'm3', options: { models: [{ id: 'm3' }], recents: [], defaultModel: 'm3' }, effort: makeEffort() })} />)

    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    dialog()!.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })

  it('keeps the custom model row and commits it with no effort', () => {
    const onSelect = vi.fn()
    render(<ModelPicker {...makeProps({ onSelect, effort: makeEffort() })} />)

    fireEvent.change(document.querySelector('.model-picker-input')!, { target: { value: 'gw/custom' } })
    const custom = rows().find((el) => el.textContent?.includes('gw/custom'))
    expect(custom).toBeTruthy()
    fireEvent.click(custom!)
    expect(onSelect).toHaveBeenCalledWith('gw/custom', undefined)
  })
})
