// @vitest-environment node
// Pins the bubble-owned card spacing: the bubble's padding is symmetric
// (--msg-pad-*), so a direct child of .msg-body must never add a margin at the
// bubble edge. Without the first-child reset, .tool-card's margin-top stacked
// on the padding and a sole/first card sat 15px under the bubble top against
// 9px above the bottom (comfortable preset: 9px pad + 6px margin-top).
import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

const block = (css: string, selector: string) =>
  parseBlocks(css).find((item) => item.sel === selector)

describe('transcript bubble card spacing', () => {
  it('zeroes the first child top margin so the bubble padding owns the top gap', () => {
    expect(block(readCss('messages.css'), '.msg-body > :first-child')?.decls['margin-top']).toBe('0')
  })

  it('zeroes the last child bottom margin so the bubble padding owns the bottom gap', () => {
    expect(block(readCss('messages.css'), '.msg-body > :last-child')?.decls['margin-bottom']).toBe('0')
  })

  it('keeps the card margin-top that separates a card from preceding prose inside a bubble', () => {
    expect(block(readCss('utilities.css'), '.tool-card')?.decls['margin-top']).toBe('var(--space-1-5)')
  })
})
