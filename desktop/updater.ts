// Desktop auto-update via electron-updater.
//
// The web build updates itself by re-running `npx <pkg>@latest`; a packaged
// desktop app instead updates its own bundle, so the two hosts have separate
// update channels. This module owns the desktop channel.
//
// It is deliberately conservative and quiet:
//   - No-op in development (`app.isPackaged === false`), where there is no
//     installed feed and autoUpdater would throw on a missing app-update.yml.
//   - No-op when the build carried no publish feed (local `--dir` packages),
//     detected by the absence of app-update.yml inside the resources dir.
//   - Every failure path is caught: an unreachable update server must never
//     take the app down.
//
// Policy: check on launch, then periodically (config.updateCheckIntervalMs,
// default 12 h, completion-based with backoff + jitter — shared semantics
// with the web host's npm scheduler). Discovery is PASSIVE: no dialog ever
// pops on an available update. Instead the state is published to the
// renderer, which shows a resident update button in the brand row; clicking
// it starts a silent download (autoDownload stays off — a transfer only
// ever starts from that click), the button shows progress, and only the
// completed download opens the install-confirmation dialog
// (desktop/update-dialog.ts). Dismissing that dialog is "later":
// autoInstallOnAppQuit still installs on the next quit. A failed download
// is not a dismissal — the button returns to its available state and the
// next click retries. Periodic checks stand down while a transfer runs.

import { app } from 'electron'
import type { BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createLogger } from '../server/log.js'
import { config } from '../server/config.js'
import { UpdateSchedule, resolveUpdateScheduleConfig } from '../server/update-schedule.js'
import { DesktopUpdateDialog, type UpdateDialogContent, type UpdatePrompt } from './update-dialog.js'
import type { DesktopUpdateState } from '../shared/desktop-bridge.js'
import { DICTIONARIES } from '../shared/i18n/dictionaries/index.js'
import { translate } from '../shared/i18n/translate.js'
import type { CommonKey } from '../shared/i18n/dictionaries/en/common.js'

const log = createLogger('desktop')

/** Packaged builds embed app-update.yml; local `--dir` packages have none
 *  and no feed to check. */
function hasUpdateFeed(): boolean {
  if (!app.isPackaged) return false
  return existsSync(join(process.resourcesPath, 'app-update.yml'))
}

type ShellText = (key: CommonKey, params?: Readonly<Record<string, string | number>>) => string

/** English fallback for callers that pass no shell locale (tests, tools). */
const englishShellText: ShellText = (key, params) => translate(DICTIONARIES, 'en', 'common', key, params)

/** What main.ts can drive after setup: the update button was clicked. */
export interface DesktopUpdateController {
  /** available → start the silent download; ready → reopen the install
   *  confirmation; anything else is a no-op. */
  action(): void
}

export interface SetupAutoUpdateOptions {
  /** Runs immediately before electron-updater's quitAndInstall(). The
   *  desktop host arms its quit-confirmation bypass here: an update restart
   *  already has the user's approval and must not stack a task warning. */
  readonly beforeQuitAndInstall?: () => void
  /** Shell-localized strings; main.ts tracks the renderer's locale. */
  readonly shellText?: ShellText
  /** The window the install dialog centers on; null/omitted → screen center. */
  readonly parentWindow?: () => BrowserWindow | null
  /** The install-confirmation surface; tests inject a fake. */
  readonly dialog?: UpdatePrompt
  /** Receives every state change for the renderer update button. */
  readonly publish?: (state: DesktopUpdateState) => void
}

/** Wire auto-update. Returns null when there is nothing to do. */
export async function setupAutoUpdate(
  options: SetupAutoUpdateOptions = {},
): Promise<DesktopUpdateController | null> {
  if (!hasUpdateFeed()) {
    log.info('auto-update disabled (unpackaged build or no update feed)')
    return null
  }

  // Imported lazily so a checkout without the dependency (or a build that
  // strips it) never fails at module load.
  const { autoUpdater } = await import('electron-updater')

  autoUpdater.logger = null
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true

  const shellText = options.shellText ?? englishShellText
  const dialog: UpdatePrompt =
    options.dialog ?? new DesktopUpdateDialog({ parentWindow: options.parentWindow })
  const publish = options.publish ?? (() => {})

  let state: DesktopUpdateState = { kind: 'idle' }
  const setState = (next: DesktopUpdateState): void => {
    state = next
    publish(next)
  }

  const installContent = (version: string): UpdateDialogContent => ({
    title: shellText('desktop.update.downloadedTitle', { version }),
    detail: shellText('desktop.update.downloadedDetail'),
    buttons: [{ answer: 'restart', label: shellText('desktop.update.restart'), primary: true }],
    closeLabel: shellText('action.close'),
  })

  /** Open the install confirmation for a downloaded version; `restart`
   *  installs, any dismissal is "later" (install-on-quit still applies).
   *  The dialog owns its window: an answer destroys it. */
  const promptInstall = async (version: string): Promise<void> => {
    const answer = await dialog.prompt(installContent(version))
    if (answer !== 'restart') return
    try {
      options.beforeQuitAndInstall?.()
      // Silent install + relaunch: the dialog's copy promises the app
      // reopens when the update finishes.
      autoUpdater.quitAndInstall(true, true)
    } catch (err) {
      log.warn('quitAndInstall failed:', (err as Error).message)
    }
  }

  autoUpdater.on('error', (err) => {
    // Never surface a transport error as a crash; log and move on.
    log.warn('auto-update error:', err?.message ?? err)
  })

  autoUpdater.on('update-available', (info) => {
    log.info(`update available: ${info.version}`)
    // Passive: the renderer button appears; nothing pops. A newer release
    // replaces a not-yet-downloaded offer, but never supersedes a transfer
    // or a finished download (that one is already installing on quit).
    if (state.kind === 'downloading' || state.kind === 'ready') return
    setState({ kind: 'available', version: info.version })
  })

  autoUpdater.on('download-progress', (progress) => {
    if (state.kind !== 'downloading') return
    const percent = Math.min(100, Math.max(0, Math.round(progress.percent)))
    setState({ kind: 'downloading', version: state.version, percent })
  })

  autoUpdater.on('update-downloaded', (info) => {
    log.info(`update downloaded: ${info.version}`)
    setState({ kind: 'ready', version: info.version })
    void promptInstall(info.version).catch((err) => {
      log.warn('update install dialog failed:', (err as Error).message)
    })
  })

  autoUpdater.on('update-not-available', () => {
    log.info('update check: already up to date')
  })

  const controller: DesktopUpdateController = {
    action() {
      if (state.kind === 'available') {
        const version = state.version
        setState({ kind: 'downloading', version, percent: 0 })
        autoUpdater.downloadUpdate().catch((err) => {
          // The user asked for this transfer — a failure is not a
          // dismissal. Back to available; the next click retries.
          log.warn('update download failed:', (err as Error).message)
          setState({ kind: 'available', version })
        })
        return
      }
      if (state.kind === 'ready') {
        void promptInstall(state.version).catch((err) => {
          log.warn('update install dialog failed:', (err as Error).message)
        })
      }
    },
  }

  try {
    await autoUpdater.checkForUpdates()
  } catch (err) {
    log.warn('update check failed:', (err as Error).message)
  }

  // Periodic feed checks take over from the launch check's completion
  // (completion-based). A transfer in flight makes the tick a no-op so a
  // check never supersedes it. Interval 0 → no schedule at all.
  const scheduleConfig = resolveUpdateScheduleConfig(config.updateCheckIntervalMs)
  if (scheduleConfig) {
    const schedule = new UpdateSchedule(
      {
        check: async () => {
          if (state.kind === 'downloading') return { ok: true }
          try {
            await autoUpdater.checkForUpdates()
            return { ok: true }
          } catch {
            return { ok: false }
          }
        },
        failed: (r) => !r.ok,
        current: () => ({ ok: true }),
      },
      scheduleConfig,
    )
    schedule.arm()
  }

  return controller
}
