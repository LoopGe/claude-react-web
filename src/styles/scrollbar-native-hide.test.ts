// @vitest-environment node
// The native scrollbar has to be hidden in TWO engines, and one is not the
// other: `scrollbar-width: none` is Firefox, `::-webkit-scrollbar { display:
// none }` is Chromium/WebKit/Safari. The app draws its own overlay thumb
// (src/utils/overlay-scrollbar.ts + `.os-thumb`), so a scroller hidden in only
// one engine ships BOTH bars in the other browser — the same failure family as
// a `<button>` pill left to paint the UA ButtonFace ground (pill-anatomy.test.ts):
// a control the UA owns keeps its own paint unless the CSS neutralizes it
// explicitly, per engine.
//
// Pure file reading, same pattern as overlay-scrollbar-thumb.test.ts.

import { describe, expect, it } from 'vitest'
import { leafRules, readCss, standaloneRuleBodies, stylesheets } from './contrast-test-utils'

const WEBKIT_SUFFIX = '::-webkit-scrollbar'

/** The two hide spells a stylesheet declares, keyed by BASE selector (the
 *  WebKit key loses its `::-webkit-scrollbar` suffix), value = the rule head.
 *  `::-webkit-scrollbar` rules that do not hide (they style the native bar —
 *  the global theming block in tokens.css) are skipped, and so is the
 *  document-level empty base. Media-query nesting is visible here because
 *  leafRules reads nested heads, which parseBlocks hides in the at-rule opener. */
function hideRules(css: string) {
  const firefox = new Map<string, string>()
  const webkit = new Map<string, string>()
  for (const rule of leafRules(css)) {
    if (rule.decls['scrollbar-width'] === 'none') {
      for (const p of rule.parts) if (!p.includes('::')) firefox.set(p, rule.sel)
    }
    for (const p of rule.parts) {
      if (!p.endsWith(WEBKIT_SUFFIX)) continue
      const base = p.slice(0, -WEBKIT_SUFFIX.length).trim()
      if (base && rule.decls['display'] === 'none') webkit.set(base, rule.sel)
    }
  }
  return { firefox, webkit }
}

describe('native scrollbar hide — both engines, per selector', () => {
  it('every hide in one engine has its twin in the other', () => {
    const violations: string[] = []
    let firefoxCount = 0
    let webkitCount = 0
    for (const sheet of stylesheets().filter((f) => f !== 'index.css')) {
      const { firefox, webkit } = hideRules(readCss(sheet))
      firefoxCount += firefox.size
      webkitCount += webkit.size
      // Pairing is checked WITHIN a sheet: a hide split across two files would
      // cascade by import order and read as an accident waiting to move.
      for (const sel of [...firefox.keys()].filter((k) => !webkit.has(k))) {
        violations.push(`${sheet}: \`${sel}\` sets scrollbar-width: none with no ::-webkit-scrollbar twin`)
      }
      for (const sel of [...webkit.keys()].filter((k) => !firefox.has(k))) {
        violations.push(`${sheet}: \`${sel}::-webkit-scrollbar\` hides WebKit with no scrollbar-width: none twin`)
      }
    }
    // The scan must actually be seeing rules, or a parser slip reads as green.
    expect(firefoxCount, 'scrollbar-width: none rules found').toBeGreaterThan(5)
    expect(webkitCount, '::-webkit-scrollbar hide rules found').toBeGreaterThan(5)
    expect(violations, `single-engine scrollbar hides:\n${violations.join('\n')}`).toEqual([])
  })

  it('the overlay-instrumented scrollers hide natively in both engines', () => {
    // attachOverlayScrollbar marks the scroller with data-os-native-hidden (an
    // attribute, not a class, so a className rewrite cannot drop the hide).
    // Dozens of call sites lean on this one pair for the no-double-bar
    // contract, so it is named rather than left to the parity scan alone.
    const css = readCss('overlay-scrollbar.css')
    const ff = standaloneRuleBodies(css, '[data-os-native-hidden]')
    const wk = standaloneRuleBodies(css, `[data-os-native-hidden]${WEBKIT_SUFFIX}`)
    expect(ff.length, 'Firefox hide rule').toBe(1)
    expect(ff[0]).toMatch(/scrollbar-width:\s*none/)
    expect(wk.length, 'WebKit hide rule').toBe(1)
    expect(wk[0]).toMatch(/display:\s*none/)
  })
})
