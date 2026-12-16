/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

// The fused recap card, in a real browser: boundary + summary render as ONE
// ToolCard (no divider row), stats ride header chips, and the body folds with
// the same tool-result details affordance as every other card.

test('recap boundary + summary fuse into one ToolCard with a tool-result-style fold', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/tests/browser/fixtures/recap-card-anatomy.html', { waitUntil: 'domcontentloaded' })

  // One card, no divider, no legacy shells.
  const card = page.locator('.tool-card-recap')
  await expect(card).toHaveCount(1)
  await expect(page.locator('.msg.recap, .msg.compact-summary')).toHaveCount(0)

  // Header: tile + title + token pair/savings/duration subtitle + copy.
  await expect(card.locator('.tool-card-icon .tool-tile')).toBeVisible()
  await expect(card.locator('.tool-card-title')).toHaveText('Recap (auto)')
  const subtitle = card.locator('.tool-card-subtitle')
  await expect(subtitle).toContainText('150k → 24k')
  await expect(subtitle).toContainText('saved 84%')
  await expect(subtitle).toContainText('3200ms')
  await expect(card.locator('.tool-copy-btn')).toBeVisible()

  // Body: collapsed details with a peek summary; click expands the markdown.
  const details = card.locator('.recap-details')
  await expect(details).toHaveAttribute('data-state', 'closed')
  await expect(details.locator('.tool-result-summary')).toContainText('This session is being continued')
  await details.locator('.tool-result-summary').click()
  await expect(details).toHaveAttribute('data-state', 'open')
  await expect(card.locator('.recap-body')).toContainText('Pending Tasks: recap card polish.')

  expect(errors).toEqual([])
})

test('a search hit force-opens the recap fold and lights the active mark', async ({ page }) => {
  await page.goto('/tests/browser/fixtures/recap-card-anatomy.html?q=polish', { waitUntil: 'domcontentloaded' })
  const details = page.locator('.recap-details')
  await expect(details).toHaveAttribute('data-state', 'open')
  const active = page.locator('.recap-body mark.search-hl-active')
  await expect(active).toHaveCount(1)
  await expect(active).toHaveText('polish')
})