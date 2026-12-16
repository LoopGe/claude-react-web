/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

// The Monitor-event fold, in a real browser: a settled Monitor launch + two
// event batches render as ONE collapsed ToolGroupCard; the batches inside
// are ToolCard-anatomy members, not the old bespoke .msg.monitor-event shell.

test('monitor batches fold into the launching Monitor group with ToolCard anatomy', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/tests/browser/fixtures/monitor-event-fold.html', { waitUntil: 'domcontentloaded' })

  const groups = page.locator('.tool-group-card')
  await expect(groups).toHaveCount(1)
  await expect(groups.first()).toHaveAttribute('data-state', 'closed')
  // Header: one merged entry — launch + 2 batches, count title + names subtitle.
  await expect(page.locator('.tool-group-title')).toHaveText('3 tool calls')
  await expect(page.locator('.tool-group-names')).toContainText('Monitor gh run watch 745 +2')
  // No standalone legacy card anywhere.
  await expect(page.locator('.msg.monitor-event')).toHaveCount(0)

  // Expand: the launch card plus two ToolCard-anatomy event members.
  await page.locator('.tool-group-toggle').click()
  await expect(groups.first()).toHaveAttribute('data-state', 'open')
  const cards = page.locator('.tool-card-monitor-event')
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0).locator('.monitor-event-pre')).toHaveText('jobs: verify=in_progress/pending')
  await expect(cards.nth(1).locator('.monitor-event-pre')).toHaveText('jobs: verify=completed/success')
  // ToolCard header anatomy: icon + title + copy action.
  await expect(cards.nth(0).locator('.tool-card-header .tool-card-icon')).toBeVisible()
  await expect(cards.nth(0).locator('.tool-card-header .tool-copy-btn')).toBeVisible()
  await expect(cards.nth(0).locator('.monitor-event-title')).toContainText('CI run #745 状态跟踪')

  expect(errors).toEqual([])
})