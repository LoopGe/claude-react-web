// One-time Windows confirmation before hiding the application in the tray.
//
// Closing the window hides it and keeps tasks running, which surprises users
// whose mental model is "close = quit". The first close therefore explains the
// behavior; acknowledgement is persisted under Electron userData so later
// closes are silent. A cancelled dialog keeps the window visible.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { createLogger } from '../server/log.js'

const log = createLogger('desktop')

export interface DesktopBackgroundNoticeOptions {
  /** Acknowledgement under Electron userData; survives app updates. */
  readonly markerPath: string
  readonly title: () => string
  readonly message: () => string
  readonly confirmLabel: () => string
  readonly show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
  /** Bring the open dialog forward on a repeated close request. */
  readonly focus: () => void
}

/** Only an explicit acknowledgement permits the first hide. */
export class DesktopBackgroundNotice {
  private acknowledged = false
  private pending = false
  private disposed = false

  constructor(private readonly options: DesktopBackgroundNoticeOptions) {}

  /**
   * Request a window hide, prompting until acknowledged and coalescing
   * repeated requests.
   * @param hide Hide the still-owned window after acknowledgement, or
   *   immediately when the acknowledgement is already recorded.
   */
  close(hide: () => void): void {
    if (this.disposed) return
    if (this.pending) {
      this.options.focus()
      return
    }
    if (this.acknowledged || existsSync(this.options.markerPath)) {
      hide()
      return
    }
    this.pending = true
    void this.confirm(hide)
  }

  /** Ignore late dialog responses after application shutdown begins. */
  dispose(): void {
    this.disposed = true
  }

  private async confirm(hide: () => void): Promise<void> {
    try {
      const result = await this.options.show({
        type: 'info',
        title: this.options.title(),
        message: this.options.message(),
        buttons: [this.options.confirmLabel()],
        defaultId: 0,
        // No cancel button: Esc / dismissal returns a non-zero response and
        // leaves the window visible, matching the documented contract.
        cancelId: -1,
      })
      if (this.disposed || result.response !== 0) return
      this.acknowledged = true
      try {
        mkdirSync(dirname(this.options.markerPath), { recursive: true })
        writeFileSync(this.options.markerPath, '')
      } catch (err) {
        // The acknowledgement is still valid for this run; the only cost of a
        // failed write is one more explanation after the next launch.
        log.warn('could not record background confirmation:', (err as Error).message)
      }
      hide()
    } catch (err) {
      // Fail closed: an unavailable dialog must not hide the window silently.
      log.warn('background confirmation unavailable:', (err as Error).message)
    } finally {
      this.pending = false
    }
  }
}