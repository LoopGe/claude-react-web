/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

// The system-card ToolCard unification, in a real browser: the synthetic-user
// fallback, local_command_output and memory_recall all wear the shared
// ToolCard chrome — no legacy .msg-header shell anywhere.

test('synthetic, command-output and memory-recall cards ride ToolCard anatomy', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/tests/browser/fixtures/system-card-anatomy.html', { waitUntil: 'domcontentloaded' })

  const synthetic = page.locator('.tool-card-synthetic')
  await expect(synthetic).toHaveCount(1)
  await expect(synthetic.locator('.tool-card-title')).toHaveText('peer')
  await expect(synthetic.locator('.synthetic-message-body')).toContainText('handoff from peer')

  const cmd = page.locator('.tool-card-local-command')
  await expect(cmd).toHaveCount(1)
  await expect(cmd.locator('.tool-card-title')).toHaveText('command output')
  await expect(cmd.locator('.tool-copy-btn')).toBeVisible()
  await expect(cmd.locator('.local-command-output-body strong')).toHaveText('$0.02')

  const mem = page.locator('.tool-card-memory-recall')
  await expect(mem).toHaveCount(1)
  await expect(mem.locator('.tool-card-title')).toHaveText('Recalled from memory')
  await expect(mem.locator('.pill.tool-chip')).toHaveText('selected files')
  await expect(mem.locator('.memory-recall-entry')).toHaveCount(2)
  await expect(mem.locator('.pill.memory-recall-scope').first()).toHaveText('personal')

  // No legacy shell survives on any of the three.
  await expect(page.locator('.msg.memory-recall, .msg.local-command-output')).toHaveCount(0)
  for (const card of [synthetic, cmd, mem]) {
    await expect(card.locator('.tool-card-header .tool-card-icon')).toBeVisible()
    await expect(card.locator('.msg-header')).toHaveCount(0)
  }

  expect(errors).toEqual([])
})