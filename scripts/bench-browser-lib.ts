// Shared Playwright + esbuild helper for browser-only benchmarks.
// Bundles a small entry with esbuild, loads it into a headless Chromium page,
// runs the exported benchmark function, and tears the browser down.

import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright'

function walkForChromium(dir: string, depth = 0): string | undefined {
  if (depth > 4) return undefined
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && (entry.name === 'chrome.exe' || entry.name === 'chrome' || entry.name === 'chrome-headless-shell' || entry.name === 'chrome-headless-shell.exe')) {
      return full
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const hit = walkForChromium(join(dir, entry.name), depth + 1)
    if (hit) return hit
  }
  return undefined
}

export function findChromium(): string | undefined {
  if (process.env.BENCH_CHROMIUM) return existsSync(process.env.BENCH_CHROMIUM) ? process.env.BENCH_CHROMIUM : undefined
  try {
    const p = chromium.executablePath()
    if (existsSync(p)) return p
  } catch {
    // fall through
  }
  const cache = process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
      : join(homedir(), '.cache', 'ms-playwright')
  return walkForChromium(cache)
}

export async function bundleBrowserEntry(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
      'import.meta.env.MODE': '"production"',
    },
    jsx: 'automatic',
  })
  const out = result.outputFiles[0]
  if (!out) throw new Error(`esbuild produced no output for ${entry}`)
  return out.text
}

export async function openBenchPage(html: string, script: string): Promise<{ browser: Browser; page: Page } | null> {
  const executablePath = findChromium()
  let browser: Browser
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--disable-dev-shm-usage'],
    })
  } catch (err) {
    console.log(`browser benchmark skipped (no usable Chromium: ${(err as Error).message.split('\n')[0]})`)
    return null
  }
  const page = await browser.newPage()
  page.on('pageerror', (err) => console.error('[pageerror]', err.message))
  await page.setContent(html, { waitUntil: 'load' })
  await page.addScriptTag({ content: script })
  return { browser, page }
}

export function benchHtml(body = '<div id="root"></div>'): string {
  return `<!doctype html><html><body>${body}</body></html>`
}
