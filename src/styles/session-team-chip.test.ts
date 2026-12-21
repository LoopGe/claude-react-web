// @vitest-environment node
// The sidebar live chip shows in-turn teammates with a pulsing dot and a
// small pop when its counts change; reduced motion disables both, and the
// reduced-motion block must come AFTER the base rules so its equal-specificity
// `animation: none` wins the cascade.
import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

describe('session team live chip animation', () => {
  it('pulses the working dot and pops the live chip on mount', () => {
    const blocks = parseBlocks(readCss('session-list.css'))
    const dot = blocks.filter((b) => b.sel === '.team-chip-live.team-chip-working::before').pop()
    expect(dot, 'working dot rule must exist').toBeTruthy()
    expect(dot!.decls['animation']).toContain('session-working-pulse')

    const live = blocks.filter((b) => b.sel === '.team-chip-live').pop()
    expect(live, '.team-chip-live rule must exist').toBeTruthy()
    expect(live!.decls['animation']).toContain('chip-enter')
  })

  it('disables both animations under prefers-reduced-motion, after the base rules', () => {
    const css = readCss('session-list.css')
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.team-chip-live,\s*\.team-chip-live\.team-chip-working::before\s*\{\s*animation:\s*none;\s*\}\s*\}/,
    )
    const base = css.indexOf('.team-chip-live {')
    const dot = css.indexOf('.team-chip-live.team-chip-working::before {')
    const media = css.indexOf('@media (prefers-reduced-motion: reduce) {', dot)
    expect(base, '.team-chip-live base rule').toBeGreaterThan(-1)
    expect(dot, 'working dot rule').toBeGreaterThan(base)
    expect(media, 'reduced-motion block after the dot rule').toBeGreaterThan(dot)
  })
})
