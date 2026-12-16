import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UpdatePrompt } from './update-dialog.js'
import type { UpdateDialogAnswer } from '../shared/update-dialog-bridge.js'
import type { DesktopUpdateState } from '../shared/desktop-bridge.js'

const h = vi.hoisted(() => {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const autoUpdater = {
    logger: null as unknown,
    autoDownload: true,
    autoInstallOnAppQuit: false,
    on(ev: string, fn: (...args: unknown[]) => void) {
      const l = listeners.get(ev) ?? []
      l.push(fn)
      listeners.set(ev, l)
      return autoUpdater
    },
    off(ev: string, fn: (...args: unknown[]) => void) {
      listeners.set(ev, (listeners.get(ev) ?? []).filter((f) => f !== fn))
      return autoUpdater
    },
    emit(ev: string, ...args: unknown[]) {
      for (const fn of listeners.get(ev) ?? []) fn(...args)
    },
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => {}),
    quitAndInstall: vi.fn(),
  }
  return {
    listeners,
    autoUpdater,
    fakeApp: { isPackaged: true, userDataDir: '', getPath: (_: string) => h.fakeApp.userDataDir },
    fakeConfig: { updateCheckIntervalMs: 60_000 },
  }
})

vi.mock('electron-updater', () => ({ autoUpdater: h.autoUpdater }))
vi.mock('electron', () => ({ app: h.fakeApp }))
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => true),
}))
vi.mock('../server/config.js', () => ({ config: h.fakeConfig }))

import { setupAutoUpdate, type DesktopUpdateController } from './updater.js'

/** Answer surface stub: records prompts, resolves with the queued answer. */
function fakePrompt(answer: UpdateDialogAnswer = 'close') {
  const prompts: unknown[] = []
  const prompt: UpdatePrompt & { prompts: unknown[] } = {
    prompts,
    prompt: vi.fn(async (content: unknown) => {
      prompts.push(content)
      return answer
    }),
  }
  return prompt
}

let dir: string
let savedResourcesPath: string | undefined
let published: DesktopUpdateState[]

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'crw-updater-'))
  h.fakeApp.userDataDir = dir
  h.fakeApp.isPackaged = true
  h.fakeConfig.updateCheckIntervalMs = 60_000
  h.listeners.clear()
  h.autoUpdater.checkForUpdates.mockReset()
  h.autoUpdater.checkForUpdates.mockResolvedValue(null)
  h.autoUpdater.downloadUpdate.mockReset()
  h.autoUpdater.downloadUpdate.mockResolvedValue(undefined)
  h.autoUpdater.quitAndInstall.mockReset()
  published = []
  savedResourcesPath = process.resourcesPath
  process.resourcesPath = '/fake/resources'
})
afterEach(() => {
  vi.useRealTimers()
  process.resourcesPath = savedResourcesPath
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

async function setup(answer: UpdateDialogAnswer = 'close'): Promise<{
  controller: DesktopUpdateController
  dialog: ReturnType<typeof fakePrompt>
  beforeQuitAndInstall: ReturnType<typeof vi.fn>
}> {
  const dialog = fakePrompt(answer)
  const beforeQuitAndInstall = vi.fn()
  const controller = await setupAutoUpdate({
    dialog,
    beforeQuitAndInstall,
    publish: (s) => published.push(s),
  })
  expect(controller).not.toBeNull()
  return { controller: controller!, dialog, beforeQuitAndInstall }
}

// The factory uses real Math.random: a 60_000 interval fires in [48k, 72k].
// Advance the upper bound; two ticks can't share one 72k window (min 96k).
const TICK = 72_000

describe('setupAutoUpdate — periodic feed checks', () => {
  it('checks once at launch, then once per interval', async () => {
    await setup()
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(TICK)
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2)
  })

  it('interval 0 disables periodic checking (launch check still runs)', async () => {
    h.fakeConfig.updateCheckIntervalMs = 0
    await setup()
    await vi.advanceTimersByTimeAsync(200_000)
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('unpackaged builds are a no-op (null controller)', async () => {
    h.fakeApp.isPackaged = false
    const controller = await setupAutoUpdate({ dialog: fakePrompt() })
    expect(controller).toBeNull()
    expect(h.autoUpdater.checkForUpdates).not.toHaveBeenCalled()
  })

  it('keeps autoDownload off and autoInstallOnAppQuit on', async () => {
    await setup()
    expect(h.autoUpdater.autoDownload).toBe(false)
    expect(h.autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('a failed periodic check doubles the next delay', async () => {
    await setup() // launch check resolves
    h.autoUpdater.checkForUpdates.mockRejectedValue(new Error('offline'))
    await vi.advanceTimersByTimeAsync(TICK)
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2) // failed tick
    await vi.advanceTimersByTimeAsync(TICK)
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2) // backoff [96k,144k]
    await vi.advanceTimersByTimeAsync(TICK)
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3)
  })
})

describe('setupAutoUpdate — passive discovery and the update button', () => {
  it('update-available publishes the available state and opens NO dialog', async () => {
    const { dialog } = await setup()
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    expect(published.at(-1)).toEqual({ kind: 'available', version: '9.9.9' })
    expect(dialog.prompt).not.toHaveBeenCalled()
  })

  it('a newer release replaces a not-yet-downloaded offer', async () => {
    await setup()
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    h.autoUpdater.emit('update-available', { version: '10.0.0' })
    expect(published.at(-1)).toEqual({ kind: 'available', version: '10.0.0' })
  })

  it('the click starts the download; progress publishes percent', async () => {
    const { controller, dialog } = await setup()
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    controller.action()
    expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(published.at(-1)).toEqual({ kind: 'downloading', version: '9.9.9', percent: 0 })
    h.autoUpdater.emit('download-progress', { percent: 41.6 })
    expect(published.at(-1)).toEqual({ kind: 'downloading', version: '9.9.9', percent: 42 })
    expect(dialog.prompt).not.toHaveBeenCalled()
  })

  it('periodic checks stand down while a transfer runs', async () => {
    const { controller } = await setup()
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    controller.action() // → downloading
    await vi.advanceTimersByTimeAsync(TICK)
    expect(h.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1) // launch only
  })

  it('a failed download returns the button to available; a retry works', async () => {
    const { controller } = await setup()
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    h.autoUpdater.downloadUpdate.mockRejectedValueOnce(new Error('offline'))
    controller.action()
    await vi.waitFor(() =>
      expect(published.at(-1)).toEqual({ kind: 'available', version: '9.9.9' }),
    )
    controller.action()
    expect(h.autoUpdater.downloadUpdate).toHaveBeenCalledTimes(2)
    expect(published.at(-1)).toEqual({ kind: 'downloading', version: '9.9.9', percent: 0 })
  })

  it('update-downloaded publishes ready and opens the install dialog', async () => {
    const { dialog } = await setup('close')
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    h.autoUpdater.emit('update-downloaded', { version: '9.9.9' })
    expect(published.at(-1)).toEqual({ kind: 'ready', version: '9.9.9' })
    await vi.waitFor(() => expect(dialog.prompt).toHaveBeenCalledTimes(1))
    // Dismissed = later: no install, install-on-quit still applies.
    expect(h.autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(published.at(-1)).toEqual({ kind: 'ready', version: '9.9.9' })
  })

  it('restart installs silently with relaunch, after arming the bypass', async () => {
    const { beforeQuitAndInstall } = await setup('restart')
    h.autoUpdater.emit('update-downloaded', { version: '9.9.9' })
    await vi.waitFor(() => expect(h.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1))
    expect(h.autoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(beforeQuitAndInstall).toHaveBeenCalledTimes(1)
    expect(beforeQuitAndInstall.mock.invocationCallOrder[0])
      .toBeLessThan(h.autoUpdater.quitAndInstall.mock.invocationCallOrder[0])
  })

  it('clicking the ready button reopens the install dialog', async () => {
    const { controller, dialog } = await setup('close')
    h.autoUpdater.emit('update-downloaded', { version: '9.9.9' })
    await vi.waitFor(() => expect(dialog.prompt).toHaveBeenCalledTimes(1))
    controller.action()
    await vi.waitFor(() => expect(dialog.prompt).toHaveBeenCalledTimes(2))
    expect(h.autoUpdater.downloadUpdate).not.toHaveBeenCalled()
  })

  it('a check that lands mid-transfer never supersedes the download', async () => {
    const { controller } = await setup()
    h.autoUpdater.emit('update-available', { version: '9.9.9' })
    controller.action() // → downloading 9.9.9
    h.autoUpdater.emit('update-available', { version: '10.0.0' })
    expect(published.at(-1)).toEqual({ kind: 'downloading', version: '9.9.9', percent: 0 })
  })
})
