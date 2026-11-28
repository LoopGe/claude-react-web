// @vitest-environment node
// Pins the tool-card ground polarity (decision lives in utilities.css next to
// the rules). A card inset is --bg and its body is --bg, so a card can only
// read as a surface when WHAT HOLDS IT is lifted:
//   * bare .tool-card (tool-grouping pref off) -> holder is the .msg.assistant
//     bubble (--bg-elev), so the flat --bg body is a correct hole.
//   * grouped .tool-card -> holder is .tool-group-body, which IS --bg, so the
//     body must be lifted to the shell ground or the card has no surface at all.
// These four assertions are what stop a future "just unify the card grounds"
// change from silently re-flattening grouped cards.
import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

const blocks = parseBlocks(readCss('utilities.css'))
const decl = (sel: string) => blocks.find((b) => b.sel === sel)?.decls

describe('tool-card ground polarity', () => {
  it('keeps the base card body on the page ground (a hole in a lifted bubble)', () => {
    expect(decl('.tool-card-body')?.background).toBe('var(--bg)')
  })

  it('keeps the card shell on --bg-elev, the ground the grouped body lifts to', () => {
    expect(decl('.tool-card')?.background).toBe('var(--bg-elev)')
  })

  it('lifts the grouped card body + result to the shell ground', () => {
    const rule = blocks.find((b) => b.sel.includes('.tool-group-body .tool-card > .tool-card-body'))
    expect(rule, 'grouped lift rule missing').toBeTruthy()
    expect(rule!.decls.background).toBe('var(--bg-elev)')
    // The lift must skip failed results: .tool-card-result-error paints a
    // translucent danger tint that composites over the shell.
    expect(rule!.sel).toContain(':not(.tool-card-result-error)')
  })

  it('moves the collapsed-summary hover up a step with that lifted surface', () => {
    const rule = blocks.find((b) => b.sel.includes('.tool-result-summary:hover'))
    expect(rule, 'grouped hover rule missing').toBeTruthy()
    expect(rule!.decls.background).toBe('var(--bg-elev-2)')
  })
})
