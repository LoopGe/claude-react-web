// Windows system tray: the always-present way back to a hidden window and the
// explicit quit entry. Closing the main window hides it (see main.ts), so
// without this icon a hidden app would have no visible affordance.
//
// macOS ships no menu-bar icon (the Dock icon and `activate` are the way
// back); this module is only instantiated on win32.

import { Menu, nativeImage, Tray } from 'electron'

export interface DesktopTrayLabels {
  readonly open: string
  readonly quit: string
}

export interface DesktopTrayOptions {
  /** Multi-size ICO rendered by desktop/icons.mjs; Windows picks the bitmap
   *  for the display scale. */
  readonly iconPath: string
  readonly tooltip: string
  /** Resolved on every relabel so the tray follows the shell locale. */
  readonly labels: () => DesktopTrayLabels
  /** Show and focus the primary window. */
  readonly open: () => void
  /** Request quit through the ordinary `before-quit` flow. */
  readonly quit: () => void
}

/** Tray icon present for the whole run, not only while the window is hidden. */
export class DesktopTray {
  private tray: Tray | undefined

  constructor(private readonly options: DesktopTrayOptions) {
    const image = nativeImage.createFromPath(options.iconPath)
    // An empty image still constructs a Tray with an invisible icon; throwing
    // lets main.ts keep close-to-hide from stranding users without a tray.
    if (image.isEmpty()) throw new Error(`tray icon missing or empty: ${options.iconPath}`)
    const tray = new Tray(image)
    this.tray = tray
    tray.setToolTip(options.tooltip)
    tray.on('click', () => { options.open() })
    this.relabel()
  }

  /** Rebuild the context menu in the current locale. */
  relabel(): void {
    const tray = this.tray
    if (tray === undefined) return
    const { open, quit } = this.options.labels()
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: open, click: () => { this.options.open() } },
      { type: 'separator' },
      { label: quit, click: () => { this.options.quit() } },
    ]))
  }

  /** Remove the icon; called once quit is confirmed so no dead icon outlives
   *  the process. */
  dispose(): void {
    const tray = this.tray
    this.tray = undefined
    tray?.destroy()
  }
}