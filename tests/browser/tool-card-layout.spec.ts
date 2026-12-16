/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

const HEADER_PARTS = [
  '.tool-card-icon',
  '.file-card-text',
  '.tool-card-bg-btn',
  '.tool-status',
  '.tool-copy-btn',
] as const

async function openFixture(page: import('@playwright/test').Page, variant?: 'file' | 'edit' | 'write' | 'notebook' | 'bubble' | 'subagent' | 'subagent-narrow' | 'subagent-background') {
  const query = variant ? `?${variant}=1` : ''
  await page.goto(`/tests/browser/fixtures/tool-card-layout.html${query}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator(variant?.startsWith('subagent') ? '.subagent-card-header' : '.tool-card-header')).toBeVisible()
}

async function centers(page: import('@playwright/test').Page, selectors: readonly string[]) {
  return page.locator('.tool-card-header').evaluate((header, partSelectors) => Object.fromEntries(
    partSelectors.map((selector) => {
      const element = header.querySelector(selector)
      if (!element) throw new Error(`Missing header part: ${selector}`)
      const rect = element.getBoundingClientRect()
      return [selector, rect.top + rect.height / 2]
    }),
  ), selectors)
}

test('tool-use assistant bubbles give contained cards a definite inline size', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  await openFixture(page, 'bubble')

  const geometry = await page.locator('.msg.assistant.subagent').evaluate((message) => {
    const row = message.parentElement!
    const body = message.querySelector('.msg-body')!
    const card = message.querySelector('.tool-card')!
    const rowStyle = getComputedStyle(row)
    return {
      availableWidth: row.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight),
      messageWidth: message.getBoundingClientRect().width,
      bodyWidth: body.getBoundingClientRect().width,
      cardWidth: card.getBoundingClientRect().width,
      cardClientWidth: card.clientWidth,
    }
  })

  expect(geometry.messageWidth).toBeCloseTo(geometry.availableWidth, 0)
  expect(geometry.cardWidth).toBeCloseTo(geometry.bodyWidth, 0)
  expect(geometry.cardClientWidth).toBeGreaterThan(300)
})

test('synchronous subagent keeps background in the header action cluster beside the two-line heading', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  await openFixture(page, 'subagent')

  const header = page.locator('.subagent-card-header')
  await expect(header.locator('.tool-card-bg-btn')).toBeVisible()
  // State word leads the header's right-aligned action cluster; background
// and the ghost open button follow it as one unbroken group.
  await expect(header.locator('.tool-card-actions .subagent-card-status')).toBeVisible()
  await expect(header.locator('.tool-card-actions .tool-card-bg-btn')).toBeVisible()
  await expect(header.locator('.tool-card-actions .subagent-card-open')).toBeVisible()

  const centers = await header.evaluate((element) => {
    const center = (selector: string) => {
      const rect = element.querySelector(selector)!.getBoundingClientRect()
      return rect.top + rect.height / 2
    }
    return { heading: center('.file-card-text'), background: center('.tool-card-bg-btn') }
  })
  expect(Math.abs(centers.heading - centers.background)).toBeLessThanOrEqual(1)

  await page.getByRole('button', { name: 'Background this task' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-background-called', 'true')
})

test('background lifecycle styling does not turn the card root into an action row', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  await openFixture(page, 'subagent-background')

  const root = page.locator('.subagent-card.subagent-card-background')
  await expect(root).toHaveCSS('display', 'flex')
  await expect(root).toHaveCSS('flex-direction', 'column')
})

test('narrow subagent cards keep the background action in the row while the subtitle clips', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  await openFixture(page, 'subagent-narrow')

  await expect(page.locator('.subagent-card-tools')).toBeVisible()
  await expect(page.locator('.subagent-card-elapsed')).toBeVisible()
  await expect(page.locator('.subagent-card-status')).toBeVisible()

  const geometry = await page.locator('.subagent-card-header').evaluate((element) => {
    const header = element.getBoundingClientRect()
    const bg = element.querySelector('.tool-card-bg-btn')!.getBoundingClientRect()
    return { headerRight: header.right, bgRight: bg.right }
  })
  expect(geometry.bgRight).toBeLessThanOrEqual(geometry.headerRight + 1)
})

test('long shell command shrinks instead of wrapping the two-line header into separate rows', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await openFixture(page)

  const partCenters = await centers(page, HEADER_PARTS)
  const values = Object.values(partCenters)
  expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1)
  await expect(page.locator('.tool-card-header .tool-card-title')).toBeVisible()
  await expect(page.locator('.tool-card-header .tool-card-subtitle')).toContainText('timeout')
  const headerHeight = await page.locator('.tool-card-header').evaluate((element) => element.clientHeight)
  expect(headerHeight).toBeLessThanOrEqual(56)

  const command = await page.locator('.bash-tool-command').evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }))
  expect(command.scrollWidth).toBeGreaterThan(command.clientWidth)

  await page.getByRole('button', { name: 'Background this task' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-background-called', 'true')
  await page.getByRole('button', { name: 'Copy command' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('robocopy')
})

test('running actions stay together when a narrow header wraps', async ({ page }) => {
  // The action cluster is permanently icon-only (the background + status
  // labels are gone), so it only outgrows one header line below ~145px of
  // card (line-1 minimum ≈ icon + gaps + actions ≈ 125px inside card − 20px)
  // — the historical 280px viewport lays out on a single line by design, and
  // the wrap this test pins lives narrower. 140px of viewport (≈124px card)
  // sits ~20px under that threshold.
  await page.setViewportSize({ width: 140, height: 400 })
  await openFixture(page)

  const actions = page.locator('.tool-card-actions')
  await expect(actions).toHaveCSS('flex-wrap', 'nowrap')
  const actionCenters = await centers(page, ['.tool-card-bg-btn', '.tool-status', '.tool-copy-btn'])
  const values = Object.values(actionCenters)
  expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1)
  const geometry = await page.locator('.tool-card-header').evaluate((header) => ({
    height: header.clientHeight,
    headerRight: header.getBoundingClientRect().right,
    copyRight: header.querySelector('.tool-copy-btn')!.getBoundingClientRect().right,
  }))
  expect(geometry.height).toBeGreaterThan(40)
  expect(geometry.copyRight).toBeLessThanOrEqual(geometry.headerRight)
})

test('very narrow cards keep the copy button inside the header', async ({ page }) => {
  await page.setViewportSize({ width: 200, height: 400 })
  await openFixture(page)

  // The action chrome is icon-only at every width now (no labels to collapse);
  // what remains to pin is that the fixed cluster never spills past the header.
  const geometry = await page.locator('.tool-card-header').evaluate((header) => ({
    headerRight: header.getBoundingClientRect().right,
    copyRight: header.querySelector('.tool-copy-btn')!.getBoundingClientRect().right,
  }))
  expect(geometry.copyRight).toBeLessThanOrEqual(geometry.headerRight)
})

test('file-path card renders the two-line heading and keeps it inside the header', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  await openFixture(page, 'file')

  const card = page.locator('.tool-card-read')
  await expect(card.locator('.tool-card-icon .file-glyph')).toBeVisible()
  const heading = card.locator('.tool-card-filepath')
  await expect(heading.locator('.file-card-name')).toHaveText('Foo.tsx')
  await expect(heading.locator('.file-card-sub')).toContainText('src')
  const geometry = await heading.evaluate((element) => {
    const header = element.closest('.tool-card-header')!.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    return { width: rect.width, right: rect.right, headerRight: header.right }
  })
  expect(geometry.right).toBeLessThanOrEqual(geometry.headerRight + 1)
  // A short path does not turn the blank heading column into a copy target.
  expect(geometry.width).toBeLessThan(300)
})

// Edit and Write render the compact file card (no tool-card-header, and
// Write shows no diff at all) — the 4px diff-padding contract now belongs
// to NotebookEdit, the last ToolCard-chrome diff view.
for (const variant of ['notebook'] as const) {
  test(`${variant} keeps one 4px padding layer above and below the diff`, async ({ page }) => {
    await page.setViewportSize({ width: 875, height: 400 })
    await openFixture(page, variant)

    const inner = page.locator('.diff-block-inner')
    await expect(inner).toBeVisible()
    await expect.poll(() => inner.evaluate((element) => {
      const rows = element.querySelectorAll('.diff-line')
      if (rows.length === 0) return null
      const outer = element.getBoundingClientRect()
      const first = rows[0]!.getBoundingClientRect()
      const last = rows[rows.length - 1]!.getBoundingClientRect()
      return {
        top: Math.round(first.top - outer.top),
        bottom: Math.round(outer.bottom - last.bottom),
      }
    })).toEqual({ top: 4, bottom: 4 })
  })
}

test('edit renders the compact file card: fold, ±stats subtitle, unified overlay scrollbar', async ({ page }) => {
  await page.setViewportSize({ width: 875, height: 400 })
  const query = '?edit=1'
  await page.goto(`/tests/browser/fixtures/tool-card-layout.html${query}`, { waitUntil: 'domcontentloaded' })

  // Compact card anatomy: tile glyph + basename + ±stat subtitle, no ToolCard header.
  const card = page.locator('.file-card.tool-card')
  await expect(card).toBeVisible()
  await expect(page.locator('.tool-card-header')).toHaveCount(0)
  await expect(card.locator('.file-glyph .file-glyph-svg')).toBeVisible()
  await expect(card.locator('.file-card-name')).toHaveText('Foo.tsx')
  await expect(card.locator('.file-card-sub')).toContainText('view changes')

  // Main row folds the diff open; the copy action must not toggle it.
  const details = card.locator('.edit-diff-details')
  await expect(details).toHaveAttribute('data-state', 'closed')
  await card.locator('.edit-diff-summary').click()
  await expect(details).toHaveAttribute('data-state', 'open')
  await expect(card.locator('.edit-diff-scroll .diff-block-inner')).toBeVisible()
  await card.locator('.tool-copy-btn').click()
  await expect(details).toHaveAttribute('data-state', 'open')

  // The diff scroller rides the app's overlay scrollbar, never the OS bar.
  const scroll = card.locator('.edit-diff-scroll')
  await expect(scroll).toHaveAttribute('data-os-native-hidden', '')
  // The 1px delta is the fold's top border, not a scrollbar gutter.
  const barHeight = await scroll.evaluate((el: HTMLElement) => el.offsetHeight - el.clientHeight)
  expect(barHeight).toBeLessThanOrEqual(1)
})
