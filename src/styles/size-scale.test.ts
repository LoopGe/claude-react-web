// @vitest-environment node
// Two size scales the UI must stay on:
// - type: every `font-size` in the app sheets is a `--fs-*` token (or a
//   relative em / % / inherit), so the user's font-scale setting reaches it;
// - icons: a literal icon `size` / `iconSize` prop is one of ICON_SCALE.

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ICON_SCALE = new Set([12, 14, 16, 20])
const STYLES = join(process.cwd(), 'src', 'styles')
const SRC = join(process.cwd(), 'src')

function files(dir: string, test: (name: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files(path, test, out)
    else if (test(entry.name)) out.push(path)
  }
  return out
}

const rel = (path: string) => relative(process.cwd(), path).replace(/\\/g, '/')

function lineHits(path: string, re: RegExp, bad: (m: RegExpMatchArray) => boolean): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .flatMap((line, i) => [...line.matchAll(re)].filter(bad).map((m) => `${rel(path)}:${i + 1}: ${m[0]}`))
}

describe('size scales', () => {
  it('font-size goes through --fs-* tokens', () => {
    // tokens.css defines the scale itself.
    const sheets = files(STYLES, (n) => n.endsWith('.css') && n !== 'tokens.css')
    const hits = sheets.flatMap((path) =>
      lineHits(path, /font-size:\s*([^;}]+)/g, (m) => {
        const value = m[1]!.trim()
        // pdf.js text layer: glyph boxes must match the page geometry, not the UI scale.
        if (value === 'calc(var(--text-scale-factor) * var(--font-height))') return false
        return !/^(var\(--fs-[\w-]+\)|[\d.]+em|[\d.]+%|inherit)$/.test(value)
      }),
    )
    expect(hits, `Use a --fs-* token:\n${hits.join('\n')}`).toEqual([])
  })

  it('font-weight goes through --fw-* tokens', () => {
    // brand-fonts.css holds @font-face descriptors, where var() is not allowed.
    const sheets = files(STYLES, (n) => n.endsWith('.css') && n !== 'tokens.css' && n !== 'brand-fonts.css')
    const hits = sheets.flatMap((path) =>
      lineHits(path, /font-weight:\s*([^;}]+)/g, (m) => !/^(var\(--fw-[\w-]+\)|inherit)$/.test(m[1]!.trim())),
    )
    expect(hits, `Use a --fw-* token:\n${hits.join('\n')}`).toEqual([])
  })

  it('every ring spinner shares one loop length', () => {
    const sheets = files(STYLES, (n) => n.endsWith('.css'))
    const hits = sheets.flatMap((path) =>
      lineHits(path, /animation:\s*spin\s+([^\s;]+)/g, (m) => m[1] !== 'var(--motion-duration-spin)'),
    )
    expect(hits, `Use var(--motion-duration-spin):\n${hits.join('\n')}`).toEqual([])
  })

  it('icon sizes sit on the 12 / 14 / 16 / 20 scale', () => {
    const sources = files(SRC, (n) => n.endsWith('.tsx') && !n.includes('.test.'))
    const hits = sources.flatMap((path) =>
      lineHits(path, /\b(?:size|iconSize)=\{(\d+)\}/g, (m) => !ICON_SCALE.has(Number(m[1]))),
    )
    expect(hits, `Snap the icon to ${[...ICON_SCALE].join('/')}:\n${hits.join('\n')}`).toEqual([])
  })
})
