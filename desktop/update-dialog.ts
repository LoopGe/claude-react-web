// The desktop update dialog: a frameless card window owned by the main
// process. It has exactly one job — the download-complete install
// confirmation; discovery and download live on the resident update button
// in the app's brand row (state published through shared/desktop-bridge.ts).
//
// Its own top-level window on purpose: the confirmation must be able to
// appear while the main window sits hidden in the tray (a hidden app stays
// hidden, same rule as the quit confirmation). Content is main-owned and
// localized through the shared dictionaries; the renderer page only paints
// the published view and reports the pressed answer (revision-fenced and
// ownership-checked, see shared/update-dialog-bridge.ts).
//
// The page is served same-origin (crw://app/update-dialog.html), so it shares
// the renderer's localStorage theme/skin and mounts its card as the shared
// `.modal` glass surface — no second design implementation.

import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  UPDATE_DIALOG_CHANGED_CHANNEL,
  UPDATE_DIALOG_RESPOND_CHANNEL,
  UPDATE_DIALOG_STATUS_CHANNEL,
  isUpdateDialogAnswer,
  type UpdateDialogAnswer,
  type UpdateDialogView,
} from '../shared/update-dialog-bridge.js'
import { createLogger } from '../server/log.js'

const log = createLogger('desktop')

const here = fileURLToPath(new URL('.', import.meta.url))

const DIALOG_WIDTH = 480
const DIALOG_HEIGHT = 300
const DIALOG_URL = 'crw://app/update-dialog.html'

/** One view without the revision fence — the dialog stamps it on publish. */
export type UpdateDialogContent = Omit<UpdateDialogView, 'revision'>

/** What the updater needs from a dialog; tests inject a fake. */
export interface UpdatePrompt {
  /** Show the install confirmation; resolves with the pressed answer, or
   *  'close' when the prompt is replaced, the window is dismissed, or the
   *  dialog is disposed. The dialog owns the window: an answer destroys it,
   *  a replaced prompt reuses it. */
  prompt(content: UpdateDialogContent): Promise<UpdateDialogAnswer>
}

export interface DesktopUpdateDialogOptions {
  /** The window to center on and attach to; null → center on screen. */
  readonly parentWindow?: () => BrowserWindow | null
}

export class DesktopUpdateDialog implements UpdatePrompt {
  private win: BrowserWindow | null = null
  private view: UpdateDialogView | null = null
  private revision = 0
  private active: { resolve: (answer: UpdateDialogAnswer) => void } | null = null
  private disposed = false

  constructor(private readonly options: DesktopUpdateDialogOptions = {}) {
    ipcMain.handle(UPDATE_DIALOG_STATUS_CHANNEL, (event) => {
      if (!this.owns(event.sender, event.senderFrame)) return null
      return this.view
    })
    ipcMain.handle(UPDATE_DIALOG_RESPOND_CHANNEL, (event, revision: unknown, answer: unknown) => {
      if (!this.owns(event.sender, event.senderFrame)) return
      // Stale or malformed responses are dropped, never throw at the
      // renderer: a race with a view replacement is expected, not an error.
      if (this.active === null || this.view === null) return
      if (revision !== this.view.revision || !isUpdateDialogAnswer(answer)) return
      this.settle(answer)
      // The answer ends the dialog; only a replaced prompt keeps the window.
      this.destroyWindow()
    })
  }

  prompt(content: UpdateDialogContent): Promise<UpdateDialogAnswer> {
    if (this.disposed) return Promise.resolve('close')
    this.settle('close') // replacing an active prompt dismisses it
    this.publish(content)
    const win = this.ensureWindow()
    if (win === null) return Promise.resolve('close')
    return new Promise((resolve) => {
      this.active = { resolve }
    })
  }

  close(): void {
    this.settle('close')
    this.destroyWindow()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.close()
    ipcMain.removeHandler(UPDATE_DIALOG_STATUS_CHANNEL)
    ipcMain.removeHandler(UPDATE_DIALOG_RESPOND_CHANNEL)
  }

  private settle(answer: UpdateDialogAnswer): void {
    const active = this.active
    if (active === null) return
    this.active = null
    active.resolve(answer)
  }

  private publish(content: UpdateDialogContent): void {
    this.view = { ...content, revision: ++this.revision }
    const win = this.win
    if (win !== null && !win.isDestroyed()) {
      win.webContents.send(UPDATE_DIALOG_CHANGED_CHANNEL, this.view)
    }
  }

  private destroyWindow(): void {
    const win = this.win
    this.win = null
    this.view = null
    if (win !== null && !win.isDestroyed()) win.destroy()
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.win !== null && !this.win.isDestroyed()) {
      this.win.show()
      this.win.focus()
      return this.win
    }
    const parent = this.options.parentWindow?.() ?? null
    const anchor = parent !== null && !parent.isDestroyed() && parent.isVisible() ? parent : null
    const win = new BrowserWindow({
      width: DIALOG_WIDTH,
      height: DIALOG_HEIGHT,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      transparent: true,
      backgroundColor: '#00000000',
      ...(anchor !== null ? { parent: anchor } : {}),
      webPreferences: {
        preload: join(here, 'preload-update-dialog.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })
    win.setMenuBarVisibility(false)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    this.win = win
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.view = null
      }
      // A dismissed window answers the pending prompt; never leave the
      // offer awaiting a dialog that no longer exists.
      this.settle('close')
    })
    let shown = false
    const reveal = (): void => {
      if (shown || win.isDestroyed()) return
      shown = true
      this.position(win, anchor)
      win.show()
      win.focus()
    }
    win.once('ready-to-show', reveal)
    // Transparent windows have a history of not firing ready-to-show on
    // some drivers; the loaded document is an equally honest reveal point.
    win.webContents.once('did-finish-load', reveal)
    void win.loadURL(DIALOG_URL).catch((err) => {
      log.warn('update dialog failed to load:', (err as Error).message)
      if (this.win === win) this.close()
    })
    return win
  }

  /** Center on the parent window when visible, else on the active display. */
  private position(win: BrowserWindow, anchor: BrowserWindow | null): void {
    try {
      if (anchor !== null && !anchor.isDestroyed()) {
        const b = anchor.getBounds()
        const x = Math.round(b.x + (b.width - DIALOG_WIDTH) / 2)
        const y = Math.round(b.y + (b.height - DIALOG_HEIGHT) / 2)
        win.setPosition(x, y)
        return
      }
      const area = screen.getPrimaryDisplay().workArea
      win.setPosition(
        Math.round(area.x + (area.width - DIALOG_WIDTH) / 2),
        Math.round(area.y + (area.height - DIALOG_HEIGHT) / 2),
      )
    } catch (err) {
      // Positioning is cosmetic; a failed probe leaves the OS default.
      log.warn('update dialog positioning failed:', (err as Error).message)
    }
  }

  /** Only the dialog's own main frame may read or answer the view. */
  private owns(sender: unknown, frame: unknown): boolean {
    const win = this.win
    if (win === null || win.isDestroyed()) return false
    return sender === win.webContents && frame === win.webContents.mainFrame
  }
}
