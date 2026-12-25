import { describe, expect, it } from 'vitest'
import {
  resolveTerminalClipboardIntent,
  type TerminalClipboardKeyEvent,
} from './terminal-clipboard'

function key(over: Partial<TerminalClipboardKeyEvent> & { key: string }): TerminalClipboardKeyEvent {
  return {
    type: 'keydown',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...over,
  }
}

describe('resolveTerminalClipboardIntent', () => {
  describe('Windows/Linux', () => {
    it('Ctrl+C copies only when a selection exists; otherwise it stays SIGINT', () => {
      expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true }), true, false)).toBe('copy')
      expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true }), false, false)).toBeNull()
    })

    it('Ctrl+Shift+C is copy even with no selection (copies-or-noops, never SIGINT)', () => {
      expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true, shiftKey: true }), false, false)).toBe('copy')
      expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true, shiftKey: true }), true, false)).toBe('copy')
    })

    it('Ctrl+V and Ctrl+Shift+V paste', () => {
      expect(resolveTerminalClipboardIntent(key({ key: 'v', ctrlKey: true }), false, false)).toBe('paste')
      expect(resolveTerminalClipboardIntent(key({ key: 'v', ctrlKey: true, shiftKey: true }), false, false)).toBe('paste')
    })

    it('AltGr (ctrl+alt) and Meta combos stay PTY keys', () => {
      expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true, altKey: true }), true, false)).toBeNull()
      expect(resolveTerminalClipboardIntent(key({ key: 'v', ctrlKey: true, altKey: true }), false, false)).toBeNull()
      expect(resolveTerminalClipboardIntent(key({ key: 'c', metaKey: true }), true, false)).toBeNull()
    })
  })

  describe('macOS', () => {
    it('Cmd+C copies; Ctrl+C stays SIGINT even with a selection', () => {
      expect(resolveTerminalClipboardIntent(key({ key: 'c', metaKey: true }), true, true)).toBe('copy')
      expect(resolveTerminalClipboardIntent(key({ key: 'c', metaKey: true }), false, true)).toBe('copy')
      expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true }), true, true)).toBeNull()
    })

    it('Cmd+V pastes; Ctrl+V stays ^V', () => {
      expect(resolveTerminalClipboardIntent(key({ key: 'v', metaKey: true }), false, true)).toBe('paste')
      expect(resolveTerminalClipboardIntent(key({ key: 'v', ctrlKey: true }), false, true)).toBeNull()
      expect(resolveTerminalClipboardIntent(key({ key: 'v', metaKey: true, shiftKey: true }), false, true)).toBeNull()
    })
  })

  it('ignores keyup/keypress and unrelated keys', () => {
    expect(resolveTerminalClipboardIntent(key({ key: 'c', ctrlKey: true, type: 'keyup' }), true, false)).toBeNull()
    expect(resolveTerminalClipboardIntent(key({ key: 'x', ctrlKey: true }), true, false)).toBeNull()
    expect(resolveTerminalClipboardIntent(key({ key: 'c' }), true, false)).toBeNull()
  })
})
