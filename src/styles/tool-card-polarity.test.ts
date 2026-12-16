// @vitest-environment node
// Pins the tool-card ground polarity (decision lives in utilities.css next to
// the rules). A card inset is --bg and its body is --bg, so a card can only
// read as a surface when WHAT HOLDS IT is lifted:
//   * bare .tool-card (tool-grouping pref off) -> holder is the .msg.assistant
//     bubble (--bg-elev), so the flat --bg body is a correct hole.
//   * grouped .tool-card -> holder is .tool-group-body, which IS --bg, so the
//     card face + body must be lifted to the shell ground or the card has no
//     surface at all.
// These assertions are what stop a future "just unify the card grounds"
// change from silently re-flattening grouped cards.
import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

const blocks = parseBlocks(readCss('utilities.css'))
const decl = (sel: string) => blocks.find((b) => b.sel === sel)?.decls

describe('tool-card ground polarity', () => {
  it('keeps the base card body on the page ground (a hole in a lifted bubble)', () => {
    expect(decl('.tool-card-body')?.background).toBe('var(--bg)')
  })

  it('keeps the unified card face on --bg, the flat hole the Edit / Write cards established', () => {
    expect(decl('.tool-card')?.background).toBe('var(--bg)')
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

  it('keeps the compact file card ground polarity order-proof', () => {
    // The Write card joins the .tool-card family in the DOM but paints the
    // flat --bg hole (chat.css). Its grouped lift must OUT-SPECIFY the hole
    // override structurally (three classes), not win by source order in
    // chat.css — a re-sort of that file would otherwise silently
    // re-flatten the card into the group well (the same failure this whole
    // file exists to stop, one file over).
    const chat = parseBlocks(readCss('chat.css'))
    const hole = chat.find((b) => b.sel === '.file-card.tool-card')
    expect(hole, '.file-card.tool-card hole rule missing').toBeTruthy()
    expect(hole!.decls.background).toBe('var(--bg)')
    const lift = chat.find((b) => b.sel === '.tool-group-body .file-card.tool-card')
    expect(lift, '.tool-group-body .file-card.tool-card lift rule missing').toBeTruthy()
    expect(lift!.decls.background).toBe('var(--bg-elev)')
  })

  it('lifts standalone transcript-row ToolCards (system frames without a bubble) onto the page-hosted face', () => {
    // Recap / local command / memory recall / monitor event / bash `!` /
    // synthetic-user cards ARE the row — they live in .virtuoso-item-wrapper,
    // not inside a --bg-elev assistant bubble, so they need the page face.
    const chat = parseBlocks(readCss('chat.css'))
    const lift = chat.find((b) =>
      b.sel.split(',').map((s) => s.trim()).includes('.virtuoso-item-wrapper > .file-card.tool-card'),
    )
    expect(lift, 'page-hosted ToolCard lift rule missing').toBeTruthy()
    expect(lift!.decls.background).toBe('var(--bg-elev)')
  })
})