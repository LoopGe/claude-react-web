/// <reference lib="dom" />

import { expect, test } from '@playwright/test'

// The compact file card's type glyph in a real browser: common formats
// render the drawn document silhouette tinted by the family class, unknown
// extensions keep the letter tile — in both themes, with zero page errors.
// Cards are located by their rendered file name, never by fixture order.

test('file cards render drawn marks for common formats and letter tiles otherwise', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto('/tests/browser/fixtures/file-glyph.html', { waitUntil: 'domcontentloaded' })

  const cards = page.locator('.file-card')
  await expect(cards).toHaveCount(23)

  // Exact name match — a substring filter would let one name collide with
  // a longer neighbour as the fixture grows.
  const cardNamed = (name: string) => cards.filter({ has: page.getByText(name, { exact: true }) })

  // Every drawn mark carries the sheet + fold plus at least one mark shape,
  // so an empty Mark branch cannot pass.
  const drawn: Array<[string, string]> = [
    ['README.md', 'doc'], ['notes.txt', 'doc'], ['app.tsx', 'code'], ['cli.py', 'code'],
    ['chat.css', 'style'], ['deploy.sh', 'shell'], ['tsconfig.json', 'data'], ['config.yml', 'data'],
    ['data.csv', 'data'], ['.gitignore', 'data'], ['package-lock.json', 'data'], ['.env.local', 'data'],
    ['spec.pdf', 'doc'], ['report.docx', 'doc'], ['sheet.xlsx', 'data'], ['deck.pptx', 'data'],
    ['page.html', 'doc'], ['shot.png', 'media'], ['clip.mp4', 'media'], ['song.mp3', 'media'],
    ['bundle.zip', 'media'],
  ]
  for (const [name, family] of drawn) {
    const glyph = cardNamed(name).locator('.file-glyph')
    await expect(glyph).toHaveClass(new RegExp(`file-glyph-${family}`))
    const svg = glyph.locator('.file-glyph-svg')
    await expect(svg).toBeVisible()
    // sheet + fold + ≥1 mark element
    expect(await svg.locator('path, circle, rect, text').count()).toBeGreaterThanOrEqual(3)
  }

  // Distinctive marks pinned by content.
  await expect(cardNamed('README.md').locator('.file-glyph-svg text')).toHaveText('M↓')
  await expect(cardNamed('package-lock.json').locator('.file-glyph-svg rect')).toHaveCount(1)

  // Unknown extension + extension-less name keep the letter tile.
  const woff = cardNamed('font.woff2').locator('.file-glyph')
  await expect(woff).toHaveClass(/file-glyph-other/)
  await expect(woff).toHaveText('W')
  await expect(woff.locator('.file-glyph-svg')).toHaveCount(0)
  await expect(cardNamed('Makefile').locator('.file-glyph')).toHaveText('M')

  // The silhouette actually paints: non-zero box and a real ink colour.
  const md = cardNamed('README.md').locator('.file-glyph')
  const svgBox = await md.locator('.file-glyph-svg').boundingBox()
  expect(svgBox!.width).toBeGreaterThan(10)
  const ink = await md.evaluate((el) => getComputedStyle(el).color)
  expect(ink).not.toBe('rgba(0, 0, 0, 0)')

  // Light theme: same structure, tokens swap without losing the marks.
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  await expect(cardNamed('README.md').locator('.file-glyph-svg text')).toHaveText('M↓')
  const lightInk = await md.evaluate((el) => getComputedStyle(el).color)
  expect(lightInk).not.toBe(ink)

  expect(errors).toEqual([])
})
