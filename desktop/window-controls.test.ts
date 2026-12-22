import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_OPEN_EXTERNAL_CHANNEL } from '../shared/desktop-bridge.js'

const h = vi.hoisted(() => {
  const shell = { openExternal: vi.fn(async (_url: string) => {}) }
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => void>()
  const ipcMain = {
    on: vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      ipcHandlers.set(channel, fn)
    }),
  }
  return { shell, ipcHandlers, ipcMain }
})

vi.mock('electron', () => ({
  BrowserWindow: class {},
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
