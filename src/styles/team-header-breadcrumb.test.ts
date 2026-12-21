// @vitest-environment node
// Overflow guard for the team title breadcrumb in the chat panel header:
// a long lead title must shrink (ellipsis) while the member suffix stays
// clickable (never shrinks, capped width), and the slash never wraps.
import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

describe('team header breadcrumb overflow guard', () => {
  it('shrinks/ellipsizes the lead title root', () => {
    const rule = parseBlocks(readCss('layout.css'))
      .filter((b) => b.sel === '.team-breadcrumb-root')
      .pop()
    expect(rule, '.team-breadcrumb-root rule must exist').toBeTruthy()
    expect(rule!.decls['min-width']).toBe('0')
    expect(rule!.decls['overflow']).toBe('hidden')
    expect(rule!.decls['text-overflow']).toBe('ellipsis')
    expect(rule!.decls['white-space']).toBe('nowrap')
  })

  it('keeps the member suffix unshrinkable and clickable, and the separator unwrapping', () => {
    const blocks = parseBlocks(readCss('layout.css'))
    const member = blocks.filter((b) => b.sel === '.team-breadcrumb-member').pop()
    expect(member, '.team-breadcrumb-member rule must exist').toBeTruthy()
    expect(member!.decls['flex']).toBe('none')
    expect(member!.decls['max-width']).toBeTruthy()
    expect(member!.decls['cursor']).toBe('pointer')

    const sep = blocks.filter((b) => b.sel === '.team-breadcrumb-sep').pop()
    expect(sep, '.team-breadcrumb-sep rule must exist').toBeTruthy()
    expect(sep!.decls['flex']).toBe('none')
  })
})
