// comboToEventInit / forwardGuestShortcuts: the renderer half of guest
// shortcut forwarding. The replay path runs against the REAL dispatcher.
import { describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts'
import { DESKTOP_BROWSER_GUEST_SHORTCUTS } from '../../shared/desktop-bridge'
import { REOPEN_TAB_COMBO } from '../side-panel/pages'
import { NEW_BROWSER_TAB_COMBO } from '../side-panel/browser/browser-tab'
import { comboToEventInit, forwardGuestShortcuts } from './guest-shortcut-forwarding'

describe('comboToEventInit', () => {
  it('maps mod to ctrl off macOS and meta on macOS', () => {
    expect(comboToEventInit('mod+alt+n', false)).toMatchObject({
      key: 'n', ctrlKey: true, altKey: true,
    })
    expect(comboToEventInit('mod+alt+n', true)).toMatchObject({
      key: 'n', metaKey: true, altKey: true,
    })
  })

  it('maps the platform-fixed ctrl token literally', () => {
    expect(comboToEventInit('ctrl+`', false)).toMatchObject({ key: '`', ctrlKey: true })
    expect(comboToEventInit('ctrl+`', true)).toMatchObject({ key: '`', ctrlKey: true })
    expect(comboToEventInit('ctrl+`', true)?.metaKey).toBeUndefined()
  })

  it('rejects unknown modifiers and an empty key', () => {
    expect(comboToEventInit('hyper+n', false)).toBeUndefined()
    expect(comboToEventInit('mod+', false)).toBeUndefined()
    expect(comboToEventInit('', false)).toBeUndefined()
  })
})

describe('forwardGuestShortcuts', () => {
  function setup(combo: string, isMac = false) {
    const handler = vi.fn()
    const { unmount } = renderHook(() =>
      useKeyboardShortcuts([{ combo, handler }]),
    )
    let listener: ((value: string) => void) | undefined
    const unsubscribe = vi.fn(() => {
      listener = undefined
    })
    const stop = forwardGuestShortcuts((cb) => {
      listener = cb
      return unsubscribe
    }, isMac)
    return { handler, press: (value: string) => listener?.(value), stop, unsubscribe, unmount }
  }

  it('replays a forwarded combo into the dispatcher', () => {
    const { handler, press, unmount } = setup('mod+alt+n')
    press('mod+alt+n')
    expect(handler).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('replays the ctrl-fixed terminal combo', () => {
    const { handler, press, unmount } = setup('ctrl+`')
    press('ctrl+`')
    expect(handler).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('resolves mod per platform', () => {
    const { handler, press, unmount } = setup('mod+k', true)
    press('mod+k')
    expect(handler).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('stops replaying after unsubscribe and is a no-op without a surface', () => {
    const { handler, press, stop, unsubscribe, unmount } = setup('mod+alt+b')
    stop()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    press('mod+alt+b')
    expect(handler).not.toHaveBeenCalled()
    unmount()
    expect(() => forwardGuestShortcuts(undefined, false)()).not.toThrow()
  })

  it('ignores a malformed forwarded combo', () => {
    const { handler, press, unmount } = setup('mod+alt+n')
    press('hyper+n')
    expect(handler).not.toHaveBeenCalled()
    unmount()
  })
})

describe('guest intercept list sync', () => {
  it('only intercepts combos the app actually registers', () => {
    // The two importable registrations.
    expect(DESKTOP_BROWSER_GUEST_SHORTCUTS).toContain(NEW_BROWSER_TAB_COMBO)
    expect(DESKTOP_BROWSER_GUEST_SHORTCUTS).toContain(REOPEN_TAB_COMBO)
    // The literals: 'mod+alt+b' (toggle side panel) and 'mod+k' (palette)
    // live inline in App.tsx's shortcuts useMemo; 'ctrl+\`' is
    // terminal-shortcut.ts's fixed combo. Renaming any of them must update
    // the intercept list here or a focused guest swallows the key.
    expect(DESKTOP_BROWSER_GUEST_SHORTCUTS).toContain('mod+alt+b')
    expect(DESKTOP_BROWSER_GUEST_SHORTCUTS).toContain('mod+k')
    expect(DESKTOP_BROWSER_GUEST_SHORTCUTS).toContain('ctrl+`')
  })
})
