/// <reference lib="dom" />

// HTML file preview E2E against the real App fixture harness
// (playwright.app.config.ts). Session E's cwd is the controlled git repo; the
// fixture tree carries html-preview.html:
//
//   - inline CSS + inline script (script execution)
//   - a data: image (allowed)
//   - an external script + external image (CSP-blocked, no response)
//   - an external link (host guard must keep the frame on the report)
//   - a form (submit blocked)
//
// Flow: open the file via an @mention chip → the sandboxed frame renders and
// runs its inline script → the frame cannot reach the parent → external
// resources make no successful request → the link does not navigate → source
// toggle → full-screen overlay → Escape.

import { expect, test, type Page } from '@playwright/test'

const E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

async function openSession(page: Page, id: string) {
  const panel = page.locator(`[data-panel-id="${id}"]`)
  if (!(await panel.isVisible())) {
    await page.locator(`[data-session-card-id="${id}"] [role="button"]`).dispatchEvent('click')
  }
  await expect(panel).toBeVisible()
  await panel.locator('.chat-panel-header').click()
}

function editor(page: Page, id: string) {
  return page.locator(`[data-panel-id="${id}"] .rich-prompt`)
}

const pickerItem = (page: Page, name: string) =>
  page.locator('.file-picker-item', { hasText: name })

async function openPreview(page: Page, id: string, query: string, file: string) {
  const box = editor(page, id)
  await box.click()
  await page.keyboard.type(`@${query}`)
  await expect(pickerItem(page, file)).toBeVisible({ timeout: 10_000 })
  await page.keyboard.press('Enter')
  await box.locator('.file-mention-chip').click()
  const modal = page.locator('.side-panel')
  await expect(modal).toBeVisible()
  return modal
}

test('html preview: sandbox, inline script, CSP, link guard, source, expand', async ({ page }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const blockedRequests: string[] = []
  const externalResponses: string[] = []
  page.on('pageerror', (err) => pageErrors.push(String(err)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('requestfailed', (request) => {
    if (request.url().includes('example.com')) {
      blockedRequests.push(request.failure()?.errorText ?? '')
    }
  })
  page.on('response', (response) => {
    if (response.url().includes('example.com')) externalResponses.push(response.url())
  })

  await page.goto('/', { waitUntil: 'domcontentloaded' })
  const showSidebar = page.getByRole('button', { name: 'Show sidebar' })
  if (await showSidebar.isVisible()) await showSidebar.click()
  await openSession(page, E)

  const modal = await openPreview(page, E, 'html-preview', 'html-preview.html')
  const iframe = modal.locator('iframe.file-viewer-html-iframe')
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')

  const frame = modal.frameLocator('iframe.file-viewer-html-iframe')
  await expect(frame.locator('#title')).toHaveText('HTML preview')
  await expect(frame.locator('#out')).toHaveText('script-ran')

  // The opaque-origin sandbox must not expose the parent document.
  const parentAccess = await frame.locator('body').evaluate(() => {
    try {
      return window.parent.document ? 'leak' : 'leak'
    } catch {
      return 'blocked'
    }
  })
  expect(parentAccess).toBe('blocked')

  // External script/image are refused by CSP: requests may be reported as
  // failed, but must never get a response.
  await expect.poll(() => blockedRequests.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2)
  expect(externalResponses).toEqual([])
  expect(consoleErrors.some((line) => line.includes('Content Security Policy'))).toBe(true)

  // The injected guard cancels a non-hash link click; the frame stays put.
  await frame.getByRole('link', { name: 'external link' }).click()
  await expect(frame.locator('#title')).toHaveText('HTML preview')
  await expect(frame.locator('#out')).toHaveText('script-ran')

  // Source one click away; back to the sanitized copy.
  await modal.getByRole('button', { name: 'View source' }).click()
  const source = modal.locator('pre.numbered-code')
  await expect(source).toBeVisible()
  await expect(source).toContainText('<h1 id="title">HTML preview</h1>')
  await modal.getByRole('button', { name: 'View preview' }).click()
  await expect(iframe).toBeVisible()

  // Full-screen overlay; Escape closes it and restores the inline preview.
  await modal.getByRole('button', { name: 'Expand preview' }).click()
  const full = page.locator('.html-preview-modal')
  await expect(full).toBeVisible()
  await expect(full.locator('iframe.file-viewer-html-iframe')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(full).toBeHidden()
  await expect(iframe).toBeVisible()

  expect(pageErrors, 'no uncaught page errors across the whole flow').toEqual([])
})