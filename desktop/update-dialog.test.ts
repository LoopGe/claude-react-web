import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateDialogContent } from './update-dialog.js'
import {
  UPDATE_DIALOG_CHANGED_CHANNEL,
  UPDATE_DIALOG_RESPOND_CHANNEL,
  UPDATE_DIALOG_STATUS_CHANNEL,
  type UpdateDialogView,
} from '../shared/update-dialog-bridge.js'

const h = vi.hoisted(() => {
  // Minimal emitter hand-rolled inside the hoisted factory: vi.hoisted runs
  // before module evaluation, so neither an import nor require is available.
  class TinyEmitter {
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    on(ev: string, fn: (...args: unknown[]) => void) {
      const set = this.listeners.get(ev) ?? new Set()
      set.add(fn)
      this.listeners.set(ev, set)
      return this
    }
    once(ev: string, fn: (...args: unknown[]) => void) {
      const wrap = (...args: unknown[]) => {
        this.off(ev, wrap)
        fn(...args)
      }
      return this.on(ev, wrap)
    }
    off(ev: string, fn: (...args: unknown[]) => void) {
      this.listeners.get(ev)?.delete(fn)
      return this
    }
    removeAllListeners(ev?: string) {
      if (ev === undefined) this.listeners.clear()
      else this.listeners.delete(ev)
      return this
    }
    emit(ev: string, ...args: unknown[]) {
      for (const fn of [...(this.listeners.get(ev) ?? [])]) fn(...args)
    }
  }

  class FakeWebContents extends TinyEmitter {
    mainFrame = { url: 'crw://app/update-dialog.html' }
    send = vi.fn()
    setWindowOpenHandler = vi.fn()
  }
  class FakeBrowserWindow extends TinyEmitter {
    static created: FakeBrowserWindow[] = []
    webContents = new FakeWebContents()
    destroyed = false
    loadURL = vi.fn(async () => {})
    show = vi.fn()
    focus = vi.fn()
    setPosition = vi.fn()
    setMenuBarVisibility = vi.fn()
    isDestroyed() {
      return this.destroyed
    }
    getBounds() {
      return { x: 100, y: 50, width: 1280, height: 860 }
    }
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('closed')
    }
    constructor(_options: unknown) {
      super()
      FakeBrowserWindow.created.push(this)
    }
  }
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel)
    }),
  }
  const screen = {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  }
  return { FakeBrowserWindow, handlers, ipcMain, screen }
})

vi.mock('electron', () => ({
  BrowserWindow: h.FakeBrowserWindow,
  ipcMain: h.ipcMain,
  screen: h.screen,
}))

import { DesktopUpdateDialog } from './update-dialog.js'

const content: UpdateDialogContent = {
  title: 'Version 9.9.9 is ready',
  detail: 'Install now.',
  buttons: [{ answer: 'restart', label: 'Install and restart', primary: true }],
  closeLabel: 'Close',
}

function statusHandler(): (event: unknown) => UpdateDialogView | null {
  const fn = h.handlers.get(UPDATE_DIALOG_STATUS_CHANNEL)
  expect(fn).toBeDefined()
  return fn as (event: unknown) => UpdateDialogView | null
}
function respondHandler(): (event: unknown, revision: unknown, answer: unknown) => unknown {
  const fn = h.handlers.get(UPDATE_DIALOG_RESPOND_CHANNEL)
  expect(fn).toBeDefined()
  return fn as (event: unknown, revision: unknown, answer: unknown) => unknown
}

function ownedEvent(win: InstanceType<typeof h.FakeBrowserWindow>) {
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

let dialog: DesktopUpdateDialog

beforeEach(() => {
  h.FakeBrowserWindow.created.length = 0
  h.handlers.clear()
  dialog = new DesktopUpdateDialog({ parentWindow: () => null })
})

describe('DesktopUpdateDialog', () => {
  it('prompt() opens a window and serves the revision-fenced view', () => {
    void dialog.prompt(content)
    const win = h.FakeBrowserWindow.created[0]
    expect(win).toBeDefined()
    expect(win.loadURL).toHaveBeenCalledWith('crw://app/update-dialog.html')
    // The document pulls its view through status() on load; pushes only
    // reach an already-open window.
    const view = statusHandler()(ownedEvent(win))
    expect(view).toMatchObject({ revision: 1, title: content.title })
  })

  it('an owned response with the current revision settles the prompt and closes the window', async () => {
    const pending = dialog.prompt(content)
    const win = h.FakeBrowserWindow.created[0]
    respondHandler()(ownedEvent(win), 1, 'restart')
    await expect(pending).resolves.toBe('restart')
    expect(win.isDestroyed()).toBe(true)
  })

  it('a stale revision is dropped; the prompt stays pending', async () => {
    const settled = vi.fn()
    const pending = dialog.prompt(content).then(settled)
    const win = h.FakeBrowserWindow.created[0]
    respondHandler()(ownedEvent(win), 0, 'restart') // stale
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    respondHandler()(ownedEvent(win), 1, 'close')
    await pending
    expect(settled).toHaveBeenCalledWith('close')
  })

  it('a foreign sender is ignored', async () => {
    const settled = vi.fn()
    void dialog.prompt(content).then(settled)
    respondHandler()({ sender: {}, senderFrame: {} }, 1, 'restart')
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
  })

  it('destroying the window settles the prompt with close', async () => {
    const pending = dialog.prompt(content)
    const win = h.FakeBrowserWindow.created[0]
    win.destroy()
    await expect(pending).resolves.toBe('close')
  })

  it('replacing an active prompt dismisses the first with close and keeps the window', async () => {
    const first = dialog.prompt(content)
    void dialog.prompt({ ...content, title: 'replaced' })
    await expect(first).resolves.toBe('close')
    // Same window is reused, not duplicated or destroyed, and receives the new view.
    expect(h.FakeBrowserWindow.created).toHaveLength(1)
    const win = h.FakeBrowserWindow.created[0]
    expect(win.isDestroyed()).toBe(false)
    expect(win.webContents.send).toHaveBeenCalledWith(
      UPDATE_DIALOG_CHANGED_CHANNEL,
      expect.objectContaining({ revision: 2, title: 'replaced' }),
    )
  })

  it('close() destroys the window and settles a pending prompt with close', async () => {
    const pending = dialog.prompt(content)
    const win = h.FakeBrowserWindow.created[0]
    dialog.close()
    await expect(pending).resolves.toBe('close')
    expect(win.isDestroyed()).toBe(true)
  })

  it('dispose() cancels the prompt and detaches the IPC handlers', async () => {
    const pending = dialog.prompt(content)
    dialog.dispose()
    await expect(pending).resolves.toBe('close')
    expect(h.handlers.has(UPDATE_DIALOG_STATUS_CHANNEL)).toBe(false)
    expect(h.handlers.has(UPDATE_DIALOG_RESPOND_CHANNEL)).toBe(false)
  })
})
