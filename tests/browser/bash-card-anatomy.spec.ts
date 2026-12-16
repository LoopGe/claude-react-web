/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

// The `!` bash-mode card unification, in a real browser: settled, failed and
// in-flight commands all wear the unified ToolCard anatomy — tile + two-line
// heading (`$ command` title + exit/running subtitle), shared status badge,
// copy action, and a ghost Stop action while running.

test('bash-mode cards ride ToolCard anatomy across settled/failed/running states', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/tests/browser/fixtures/bash-card-anatomy.html', { waitUntil: 'domcontentloaded' })

  const cards = page.locator('.tool-card-bash-msg')
  await expect(cards).toHaveCount(4)
  // No legacy shell survives.
  await expect(page.locator('.msg.bash-msg')).toHaveCount(0)

  // Settled: exit-0 subtitle + done badge + stdout region.
  await expect(cards.nth(0).locator('.tool-card-subtitle')).toHaveText('exit 0')
  await expect(cards.nth(0).locator('.tool-status-success')).toBeVisible()
  await expect(cards.nth(0).locator('.bash-msg-out--stdout .bash-msg-pre')).toHaveText('all green')

  // Failed: exit-1 subtitle + failed badge + stderr region.
  await expect(cards.nth(1).locator('.tool-card-subtitle')).toHaveText('exit 1')
  await expect(cards.nth(1).locator('.tool-status-error')).toBeVisible()
  await expect(cards.nth(1).locator('.bash-msg-out--stderr .bash-msg-pre')).toHaveText('1 failed')

  // Running: spinner badge, running subtitle, ghost Stop action wired to onAbort.
  await expect(cards.nth(2).locator('.tool-status-running')).toBeVisible()
  await expect(cards.nth(2).locator('.tool-card-subtitle')).toHaveText('Running…')
  const stop = cards.nth(2).locator('.action-btn.bash-msg-abort')
  await expect(stop).toBeVisible()
  await stop.click()
  await expect.poll(() => page.evaluate(() => document.body.dataset.abortCalled)).toBe('true')

  // Long command: preview title + "show full command" fold (BashToolView parity).
  const long = cards.nth(3)
  await expect(long.locator('.bash-tool-fold-hint')).toContainText('show full command')
  await long.locator('.bash-tool-fold-hint').click()
  await expect(long.locator('.bash-tool-full code')).toContainText('echo twenty')

  // Shared header anatomy on every card: icon, `$` prompt title, copy action.
  for (let i = 0; i < 4; i++) {
    await expect(cards.nth(i).locator('.tool-card-header .tool-card-icon')).toBeVisible()
    await expect(cards.nth(i).locator('.bash-tool-prompt')).toHaveText('$')
    await expect(cards.nth(i).locator('.tool-copy-btn')).toBeVisible()
  }

  expect(errors).toEqual([])
})