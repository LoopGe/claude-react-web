// Opt-in checks against real owned dialogs. Run on an interactive Windows
// desktop with CUA_INTERACTIVE_TESTS=1; normal test runs stay headless.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient, CuaHelperError } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const fixtureScript = fileURLToPath(new URL('./fixtures/fixture-dialog.ps1', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

interface ListedWindow {
  windowId: string
  title: string
  minimized: boolean
  foreground: boolean
  ownerWindowId: string | null
  rootOwnerWindowId: string | null
  modal: boolean
}

interface ObservedElement {
  elementId: string
  role: string
  name?: string
  value?: string
  patterns?: string[]
  bounds?: { x: number; y: number; width: number; height: number }
}

interface ObserveResult {
  snapshotId: string
  nodeCount: number
  truncated: boolean
  elements: ObservedElement[]
}

interface DialogFixtureOptions {
  title: string
  dialogTitle: string
  mode: 'modal' | 'owned'
  startMinimized?: boolean
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function launchDialogFixture(options: DialogFixtureOptions): ChildProcess {
  const args = [
    '-NoProfile',
    '-STA',
    '-WindowStyle',
    'Hidden',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    fixtureScript,
    '-Title',
    options.title,
    '-DialogTitle',
    options.dialogTitle,
    '-Mode',
    options.mode,
  ]
  if (options.startMinimized) args.push('-StartMinimized')
  return spawn('powershell.exe', args, { stdio: 'ignore' })
}

async function listWindows(client: CuaHelperClient): Promise<ListedWindow[]> {
  const listed = await client.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
  return listed.windows
}

async function waitForWindow(
  client: CuaHelperClient,
  predicate: (window: ListedWindow) => boolean,
  what: string,
): Promise<ListedWindow> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const match = (await listWindows(client)).find(predicate)
    if (match) return match
    await sleep(250)
  }
  throw new Error(`fixture window '${what}' did not appear`)
}

async function waitForWindowGone(client: CuaHelperClient, windowId: string, attempts = 40): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const stillListed = (await listWindows(client)).some((window) => window.windowId === windowId)
    if (!stillListed) return
    await sleep(100)
  }
  throw new Error(`fixture window '${windowId}' did not close`)
}

async function observeWindow(client: CuaHelperClient, windowId: string): Promise<ObserveResult> {
  return client.call<ObserveResult>('observe', { windowId, maxNodes: 200 }, { retryOnExit: true })
}

async function observeUntil(
  client: CuaHelperClient,
  windowId: string,
  predicate: (result: ObserveResult) => boolean,
): Promise<ObserveResult> {
  let last = await observeWindow(client, windowId)
  for (let attempt = 0; attempt < 30 && !predicate(last); attempt++) {
    await sleep(100)
    last = await observeWindow(client, windowId)
  }
  return last
}

function hasLabel(result: ObserveResult, text: string): boolean {
  return result.elements.some((element) => element.role === 'Text' && element.name === text)
}

function buttonNamed(result: ObserveResult, name: string): ObservedElement {
  const button = result.elements.find((element) => element.role === 'Button' && element.name === name)
  if (!button) throw new Error(`button '${name}' was not observed`)
  return button
}

async function clickButton(client: CuaHelperClient, windowId: string, buttonName: string): Promise<void> {
  const observed = await observeWindow(client, windowId)
  const button = buttonNamed(observed, buttonName)
  await expect(
    client.call('click', {
      windowId,
      target: { snapshotId: observed.snapshotId, elementId: button.elementId },
    }),
  ).resolves.toMatchObject({ clicked: true })
}

async function expectOwnedModalOpen(
  promise: Promise<unknown>,
  popupWindowId: string,
): Promise<CuaHelperError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(CuaHelperError)
  const helperError = error as CuaHelperError
  expect(helperError.code).toBe('OWNED_MODAL_OPEN')
  expect(helperError.message).toContain(popupWindowId)
  expect(helperError.details).toMatchObject({ popupWindowId })
  return helperError
}

describe.skipIf(!enabled)('interactive owned dialogs', () => {
  it('lists modal metadata, blocks the owner while modal, and closes back to the owner', async () => {
    const title = `CRW CUA Modal Fixture ${process.pid}-${Date.now()}`
    const dialogTitle = `${title} Dialog`
    const fixture = launchDialogFixture({ title, dialogTitle, mode: 'modal' })
    const client = new CuaHelperClient({
      executablePath: helperPath,
      cancelGraceMs: 500,
      shutdownGraceMs: 2_000,
    })
    try {
      await client.start()
      const owner = await waitForWindow(client, (window) => window.title === title, title)
      const dialog = await waitForWindow(client, (window) => window.title === dialogTitle, dialogTitle)

      expect(owner.ownerWindowId).toBeNull()
      expect(owner.rootOwnerWindowId).toBeNull()
      expect(owner.modal).toBe(false)
      expect(dialog.ownerWindowId).toBe(owner.windowId)
      expect(dialog.rootOwnerWindowId).toBe(owner.windowId)
      expect(dialog.modal).toBe(true)

      // The modal dialog itself can be observed and clicked.
      await clickButton(client, dialog.windowId, 'Dialog OK')
      const afterClick = await observeUntil(client, dialog.windowId, (result) =>
        hasLabel(result, 'dialog clicks: 1'),
      )
      expect(hasLabel(afterClick, 'dialog clicks: 1')).toBe(true)

      // Activating or clicking the disabled owner reports the popup id.
      await expectOwnedModalOpen(client.call('activateWindow', { windowId: owner.windowId }), dialog.windowId)
      const ownerObserved = await observeWindow(client, owner.windowId)
      const ownerButton = buttonNamed(ownerObserved, 'Owner Action')
      await expectOwnedModalOpen(
        client.call('click', {
          windowId: owner.windowId,
          target: { snapshotId: ownerObserved.snapshotId, elementId: ownerButton.elementId },
        }),
        dialog.windowId,
      )
      await expectOwnedModalOpen(
        client.call('typeText', { windowId: owner.windowId, text: 'blocked' }),
        dialog.windowId,
      )

      // The popup window id from the error details resolves through the helper.
      const resolved = await observeWindow(client, dialog.windowId)
      expect(resolved.snapshotId.length).toBeGreaterThan(0)

      // Closing the dialog re-enables the owner for activation and input.
      await clickButton(client, dialog.windowId, 'Close Dialog')
      await waitForWindowGone(client, dialog.windowId)
      await expect(client.call('activateWindow', { windowId: owner.windowId })).resolves.toMatchObject({
        activated: true,
      })
      await clickButton(client, owner.windowId, 'Owner Action')
      const ownerAfterClick = await observeUntil(client, owner.windowId, (result) =>
        hasLabel(result, 'owner clicks: 1'),
      )
      expect(hasLabel(ownerAfterClick, 'owner clicks: 1')).toBe(true)
    } finally {
      await client.dispose().catch(() => undefined)
      try {
        fixture.kill()
      } catch {
        /* ignore */
      }
    }
  }, 30_000)

  it('restores a minimized owner when activating its modal dialog', async () => {
    const title = `CRW CUA Modal Minimized Owner ${process.pid}-${Date.now()}`
    const dialogTitle = `${title} Dialog`
    const fixture = launchDialogFixture({ title, dialogTitle, mode: 'modal', startMinimized: true })
    const client = new CuaHelperClient({
      executablePath: helperPath,
      cancelGraceMs: 500,
      shutdownGraceMs: 2_000,
    })
    try {
      await client.start()
      const dialog = await waitForWindow(client, (window) => window.title === dialogTitle, dialogTitle)
      expect(dialog.modal).toBe(true)

      // The dialog's status label reports the owner's live window state, so
      // the test can confirm the owner is minimized before activation without
      // depending on minimized windows being listed.
      const minimized = await observeUntil(client, dialog.windowId, (result) =>
        hasLabel(result, 'owner state: Minimized'),
      )
      expect(hasLabel(minimized, 'owner state: Minimized')).toBe(true)

      await expect(client.call('activateWindow', { windowId: dialog.windowId })).resolves.toMatchObject({
        activated: true,
      })

      const restoredObserved = await observeUntil(client, dialog.windowId, (result) =>
        hasLabel(result, 'owner state: Normal'),
      )
      expect(hasLabel(restoredObserved, 'owner state: Normal')).toBe(true)
      const owner = await waitForWindow(
        client,
        (window) => window.title === title && !window.minimized,
        title,
      )
      expect(owner.minimized).toBe(false)

      const listed = await listWindows(client)
      const listedOwner = listed.find((window) => window.windowId === owner.windowId)
      const listedDialog = listed.find((window) => window.windowId === dialog.windowId)
      expect(listedOwner?.minimized).toBe(false)
      expect(listedDialog?.ownerWindowId).toBe(owner.windowId)
      expect(listedDialog?.rootOwnerWindowId).toBe(owner.windowId)
      expect(listedDialog?.modal).toBe(true)

      // The restored dialog stays operable.
      await clickButton(client, dialog.windowId, 'Dialog OK')
      const afterClick = await observeUntil(client, dialog.windowId, (result) =>
        hasLabel(result, 'dialog clicks: 1'),
      )
      expect(hasLabel(afterClick, 'dialog clicks: 1')).toBe(true)
    } finally {
      await client.dispose().catch(() => undefined)
      try {
        fixture.kill()
      } catch {
        /* ignore */
      }
    }
  }, 30_000)

  it('reports a non-modal owned dialog without blocking its owner', async () => {
    const title = `CRW CUA Owned Fixture ${process.pid}-${Date.now()}`
    const dialogTitle = `${title} Dialog`
    const fixture = launchDialogFixture({ title, dialogTitle, mode: 'owned' })
    const client = new CuaHelperClient({
      executablePath: helperPath,
      cancelGraceMs: 500,
      shutdownGraceMs: 2_000,
    })
    try {
      await client.start()
      const owner = await waitForWindow(client, (window) => window.title === title, title)
      const dialog = await waitForWindow(client, (window) => window.title === dialogTitle, dialogTitle)

      expect(owner.modal).toBe(false)
      expect(dialog.modal).toBe(false)
      expect(dialog.ownerWindowId).toBe(owner.windowId)
      expect(dialog.rootOwnerWindowId).toBe(owner.windowId)

      await expect(client.call('activateWindow', { windowId: owner.windowId })).resolves.toMatchObject({
        activated: true,
      })
      await clickButton(client, owner.windowId, 'Owner Action')
      const ownerAfterClick = await observeUntil(client, owner.windowId, (result) =>
        hasLabel(result, 'owner clicks: 1'),
      )
      expect(hasLabel(ownerAfterClick, 'owner clicks: 1')).toBe(true)

      await clickButton(client, dialog.windowId, 'Dialog OK')
      const dialogAfterClick = await observeUntil(client, dialog.windowId, (result) =>
        hasLabel(result, 'dialog clicks: 1'),
      )
      expect(hasLabel(dialogAfterClick, 'dialog clicks: 1')).toBe(true)
    } finally {
      await client.dispose().catch(() => undefined)
      try {
        fixture.kill()
      } catch {
        /* ignore */
      }
    }
  }, 30_000)
})
