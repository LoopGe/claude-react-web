// newBrowserTabShortcut: the Mod+Alt+N entry that opens a browser tab in the
// focused panel's side panel. Runs against the REAL useKeyboardShortcuts
// dispatcher — only onOpen is a test double, because the real one lives in App.
import { describe, it, expect, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts'
import { newBrowserTabShortcut, type NewBrowserTabInput } from './browser-shortcut'

function press(key: string, opts: Partial<KeyboardEventInit> = {}) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, ...opts }))
}

function setup(overrides: Partial<NewBrowserTabInput> = {}) {
  const onOpen = vi.fn()
  const input: NewBrowserTabInput = {
    description: 'New browser tab',
    focusedId: 's1',
    onOpen,
    ...overrides,
  }
  const { rerender } = renderHook(
    (props: NewBrowserTabInput) => useKeyboardShortcuts([newBrowserTabShortcut(props)]),
    { initialProps: input },
  )
  return {
    onOpen,
    shortcut: newBrowserTabShortcut(input),
    rerender: (next: Partial<NewBrowserTabInput>) => rerender({ ...input, ...next }),
  }
}

describe('newBrowserTabShortcut', () => {
  it('mod+alt+n opens a browser tab for the focused session (ctrl variant)', () => {
    const { onOpen } = setup()
    press('n', { ctrlKey: true, altKey: true })
    expect(onOpen).toHaveBeenCalledWith('s1')
  })

  it('accepts the meta (Cmd) variant of mod', () => {
    const { onOpen } = setup()
    press('n', { metaKey: true, altKey: true })
    expect(onOpen).toHaveBeenCalledWith('s1')
  })

  it('bare n and plain mod+n do not fire', () => {
    const { onOpen } = setup()
    press('n')
    press('n', { ctrlKey: true })
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('does nothing when no panel is focused', () => {
    const { onOpen } = setup({ focusedId: null })
    press('n', { ctrlKey: true, altKey: true })
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('fires while a textarea holds focus (allowInInput — the composer case)', () => {
    const { onOpen } = setup()
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()
    const event = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, altKey: true })
    Object.defineProperty(event, 'target', { value: textarea })
    window.dispatchEvent(event)
    expect(onOpen).toHaveBeenCalledWith('s1')
    document.body.removeChild(textarea)
  })

  it('does not fire during IME composition', () => {
    const { onOpen } = setup()
    const event = new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, altKey: true })
    Object.defineProperty(event, 'isComposing', { value: true })
    window.dispatchEvent(event)
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('routes to the newly focused session after an App-style rebuild', () => {
    const { onOpen, rerender } = setup()
    rerender({ focusedId: 's2' })
    press('n', { ctrlKey: true, altKey: true })
    expect(onOpen).toHaveBeenCalledWith('s2')
  })

  it('carries an unguarded paletteAction equal to the handler routing', () => {
    const { shortcut, onOpen } = setup()
    expect(shortcut.combo).toBe('mod+alt+n')
    expect(shortcut.allowInInput).toBe(true)
    expect(shortcut.description).toBe('New browser tab')
    shortcut.paletteAction!()
    expect(onOpen).toHaveBeenCalledWith('s1')
  })

  it('paletteAction no-ops with no focused panel', () => {
    const { shortcut, onOpen } = setup({ focusedId: null })
    shortcut.paletteAction!()
    expect(onOpen).not.toHaveBeenCalled()
  })
})
