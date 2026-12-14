import { describe, expect, it } from 'vitest'
import { DESKTOP_MENU, desktopMenuVisible, type DesktopMenuItem } from './desktop-menu.js'

function item(id: string): DesktopMenuItem {
  for (const group of DESKTOP_MENU) {
    for (const entry of group.entries) {
      if (entry.type !== 'separator' && entry.id === id) return entry
    }
  }
  throw new Error(`menu item not found: ${id}`)
}

describe('desktop menu quit entries', () => {
  it('exposes a Windows-only File → Quit that runs the app quit flow', () => {
    const quit = item('quit-win')
    expect(quit.labelKey).toBe('menu.item.quit')
    expect(quit.action).toEqual({ kind: 'window', action: 'quit' })
    expect(desktopMenuVisible(quit, 'windows')).toBe(true)
    expect(desktopMenuVisible(quit, 'macos')).toBe(false)
    expect(desktopMenuVisible(quit, 'linux')).toBe(false)
  })

  it('keeps the macOS Close and Linux Quit entries platform-scoped', () => {
    const close = item('close')
    expect(desktopMenuVisible(close, 'macos')).toBe(true)
    expect(desktopMenuVisible(close, 'windows')).toBe(false)

    const linuxQuit = item('quit-linux')
    expect(desktopMenuVisible(linuxQuit, 'linux')).toBe(true)
    expect(desktopMenuVisible(linuxQuit, 'windows')).toBe(false)
  })
})