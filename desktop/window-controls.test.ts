import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_OPEN_EXTERNAL_CHANNEL, DESKTOP_TITLEBAR_THEME_CHANNEL } from '../shared/desktop-bridge.js'

const h = vi.hoisted(() => {
  const shell = { openExternal: vi.fn(async (_url: string) => {}) }
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => void>()
  const ipcMain = {
    on: vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      ipcHandlers.set(channel, fn)
    }),
  }
  // The window targetWindow() resolves for IPC tests: one shared instance so
  // static fromWebContents can hand it back for any sender.
  const win = { isDestroyed: () => false, setTitleBarOverlay: vi.fn() }
  return { shell, ipcHandlers, ipcMain, win }
})

vi.mock('electron', () => ({
  BrowserWindow: Object.assign(class {}, {
    fromWebContents: vi.fn(() => h.win),
    getFocusedWindow: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  }),
  ipcMain: h.ipcMain,
  shell: h.shell,
}))

import { attachExternalLinkPolicy, wireWindowControls } from './window-controls.js'

type WindowOpenHandler = (details: { url: string }) => { action: string }

class FakeWebContents extends EventEmitter {
  windowOpenHandler?: WindowOpenHandler
  setWindowOpenHandler(handler: WindowOpenHandler): void {
    this.windowOpenHandler = handler
  }
}

function fakeWindow(): { webContents: FakeWebContents } {
  return { webContents: new FakeWebContents() }
}

beforeEach(() => {
  h.shell.openExternal.mockReset()
  h.win.setTitleBarOverlay.mockReset()
  h.ipcHandlers.clear()
  h.ipcMain.on.mockClear()
})

describe('attachExternalLinkPolicy', () => {
  it('denies native windows and opens http(s) window.open requests in the OS browser', () => {
    const win = fakeWindow()
    attachExternalLinkPolicy(win as never)
    expect(win.webContents.windowOpenHandler).toBeDefined()

    const result = win.webContents.windowOpenHandler!({ url: 'https://gerrit.example/c/1' })
    expect(result).toEqual({ action: 'deny' })
    expect(h.shell.openExternal).toHaveBeenCalledWith('https://gerrit.example/c/1')
  })

  it('denies non-http(s) window.open requests without opening anything', () => {
    const win = fakeWindow()
    attachExternalLinkPolicy(win as never)

    expect(win.webContents.windowOpenHandler!({ url: 'mailto:a@example.com' })).toEqual({ action: 'deny' })
    expect(win.webContents.windowOpenHandler!({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
    expect(h.shell.openExternal).not.toHaveBeenCalled()
  })

  it('keeps crw://app/ navigations in-app and sends external ones to the OS browser', () => {
    const win = fakeWindow()
    attachExternalLinkPolicy(win as never)

    const inApp = { preventDefault: vi.fn() }
    win.webContents.emit('will-navigate', inApp, 'crw://app/index.html')
    expect(inApp.preventDefault).not.toHaveBeenCalled()

    const external = { preventDefault: vi.fn() }
    win.webContents.emit('will-navigate', external, 'https://example.com/page')
    expect(external.preventDefault).toHaveBeenCalled()
    expect(h.shell.openExternal).toHaveBeenCalledWith('https://example.com/page')

    const nonHttp = { preventDefault: vi.fn() }
    win.webContents.emit('will-navigate', nonHttp, 'file:///etc/passwd')
    expect(nonHttp.preventDefault).toHaveBeenCalled()
    expect(h.shell.openExternal).toHaveBeenCalledTimes(1)
  })
})

describe('openExternal IPC', () => {
  it('routes valid http(s) URLs through the same gate', () => {
    wireWindowControls(() => {})
    const handler = h.ipcHandlers.get(DESKTOP_OPEN_EXTERNAL_CHANNEL)
    expect(handler).toBeDefined()

    handler!({}, 'https://example.com/a')
    expect(h.shell.openExternal).toHaveBeenCalledWith('https://example.com/a')

    h.shell.openExternal.mockClear()
    handler!({}, 'javascript:alert(1)')
    handler!({}, 'https://user:pass@example.com/')
    handler!({}, 42)
    expect(h.shell.openExternal).not.toHaveBeenCalled()
  })
})

describe('titlebar theme IPC', () => {
  const originalPlatform = process.platform
  const payload = { color: '#00000000', symbolColor: '#e6e8eb', height: 43 }

  function stubPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }

  afterEach(() => {
    stubPlatform(originalPlatform)
  })

  function fireTitlebarTheme(): void {
    wireWindowControls(() => {})
    const handler = h.ipcHandlers.get(DESKTOP_TITLEBAR_THEME_CHANNEL)
    expect(handler).toBeDefined()
    handler!({ sender: {} }, payload)
  }

  // Regression: buildWindow passes titleBarOverlay on win32 AND linux, and
  // Electron THROWS `Titlebar overlay is not enabled` anywhere else — an
  // exception out of an ipcMain.on listener is an uncaughtException that
  // kills the app, so an unguarded send crashed the Linux build before the
  // window ever showed. darwin keeps traffic lights and no overlay.
  it('never calls setTitleBarOverlay on darwin', () => {
    stubPlatform('darwin')
    expect(fireTitlebarTheme).not.toThrow()
    expect(h.win.setTitleBarOverlay).not.toHaveBeenCalled()
  })

  it('applies the overlay colours on win32, where the window has the overlay', () => {
    stubPlatform('win32')
    fireTitlebarTheme()
    expect(h.win.setTitleBarOverlay).toHaveBeenCalledWith(payload)
  })

  it('applies the overlay colours on linux, which shares the frameless chrome', () => {
    stubPlatform('linux')
    fireTitlebarTheme()
    expect(h.win.setTitleBarOverlay).toHaveBeenCalledWith(payload)
  })

  it('swallows a setTitleBarOverlay failure instead of taking the app down', () => {
    stubPlatform('win32')
    h.win.setTitleBarOverlay.mockImplementation(() => {
      throw new TypeError('Titlebar overlay is not enabled')
    })
    expect(fireTitlebarTheme).not.toThrow()
  })
})
