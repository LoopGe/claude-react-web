import { describe, expect, it } from 'vitest'
import { readCss, standaloneRuleBodies } from './contrast-test-utils'

// Pins the CSS side of the Team page row layout. `.side-list-row` (declared
// later in the same sheet) sets `align-items: center`; the team rows that
// stack children vertically must out-specify it (`.side-list-row.team-*`) or
// the children shrink to max-content and overflow the card on both sides when
// a subject + meta exceed the row width.

describe('team page row overflow guard', () => {
  const css = readCss('side-panel.css')

  for (const [selector, label] of [
    ['.side-list-row.team-task-item', 'task'],
    ['.side-list-row.team-message-row', 'message'],
    ['.side-list-row.team-approval-row', 'approval'],
  ] as const) {
    it(`${label} row keeps align-items: stretch with row-level specificity`, () => {
      const bodies = standaloneRuleBodies(css, selector)
      expect(bodies.length, `${selector} rule missing from side-panel.css`).toBeGreaterThan(0)
      expect(bodies.some((body) => /align-items\s*:\s*stretch/.test(body))).toBe(true)
    })
  }

  it('task top row stretches to the row width and its text column can shrink', () => {
    const top = standaloneRuleBodies(css, '.team-task-top')
    expect(top.length, '.team-task-top rule missing').toBeGreaterThan(0)
    expect(top.some((body) => /width\s*:\s*100%/.test(body) && /min-width\s*:\s*0/.test(body))).toBe(true)
    const text = standaloneRuleBodies(css, '.team-task-text')
    expect(text.length, '.team-task-text rule missing').toBeGreaterThan(0)
    expect(text.some((body) => /min-width\s*:\s*0/.test(body))).toBe(true)
  })

  it('message peers can shrink and wrap-safe bodies clamp', () => {
    const peers = standaloneRuleBodies(css, '.team-message-peers')
    expect(peers.length, '.team-message-peers rule missing').toBeGreaterThan(0)
    expect(peers.some((body) => /min-width\s*:\s*0/.test(body) && /text-overflow\s*:\s*ellipsis/.test(body))).toBe(true)
    const clamped = standaloneRuleBodies(css, '.team-message-text.is-clamped')
    expect(clamped.length, '.team-message-text.is-clamped rule missing').toBeGreaterThan(0)
    expect(clamped.some((body) => /-webkit-line-clamp\s*:\s*4/.test(body))).toBe(true)
  })

  it('team row overrides out-specify the shared .side-list-row rule', () => {
    // The shared row rule later in the sheet owns cursor/padding/gap; a bare
    // `.team-*` selector loses to it.
    expect(standaloneRuleBodies(css, '.side-list-row.team-member-row').length, 'member row rule missing').toBeGreaterThan(0)
    const cursorRule = css.match(/\.side-list-row\.team-task-row,[\s\S]*?\{([^}]*)\}/)
    expect(cursorRule?.[1], 'team rows keep the default cursor').toMatch(/cursor\s*:\s*default/)
  })

  it('team usage readouts wrap safely inside the narrow panel', () => {
    const totals = standaloneRuleBodies(css, '.team-totals')
    expect(totals.length, '.team-totals rule missing').toBeGreaterThan(0)
    expect(totals.some((body) => /flex-wrap\s*:\s*wrap/.test(body))).toBe(true)
    for (const selector of ['.team-totals-values', '.team-member-stats']) {
      const bodies = standaloneRuleBodies(css, selector)
      expect(bodies.length, `${selector} rule missing`).toBeGreaterThan(0)
      expect(
        bodies.some((body) => /min-width\s*:\s*0/.test(body) && /overflow-wrap\s*:\s*anywhere/.test(body)),
        `${selector} must shrink and wrap`,
      ).toBe(true)
    }
  })
})
