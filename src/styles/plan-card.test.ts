import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

const blocks = () => parseBlocks(readCss('messages.css'))
const block = (selector: string) => blocks().find(item => item.sel === selector)

describe('shared decision card visual contract', () => {
  it('rides the unified tool-card shell with a tone-tinted status pill (no left rail)', () => {
    expect(block('details.decision-card')).toBeUndefined()
    expect(blocks().filter((b) => b.sel.includes('decision-card')).some((b) => 'border-left' in b.decls)).toBe(false)
    expect(block('details.plan-card-collapsible.approved')).toBeUndefined()
    expect(block('details.plan-card-collapsible.rejected')).toBeUndefined()
    // Status words compose the shared .pill base (which owns all geometry)
// with semantic ink + tint only.
    const status = block('.decision-card-status')
    expect(status?.decls['font-family']).toBeUndefined()
    expect(status?.decls['font-size']).toBeUndefined()
    expect(status?.decls['letter-spacing']).toBeUndefined()
    expect(status?.decls.background).toContain('color-mix')
    expect(status?.decls['border-color']).toContain('color-mix')
    expect(block('.card-status-pill')?.decls['font-family']).toBeUndefined()
    expect(block('.card-status-pill')?.decls['font-size']).toBeUndefined()
    expect(block('.plan-card-status')?.decls.color).toBe('var(--warn-text)')
    expect(block('.plan-card-status.approved')?.decls.color).toBe('var(--ok-text)')
    expect(block('.plan-card-status.rejected')?.decls.color).toBe('var(--danger-text)')
    expect(block('.plan-card-status.dismissed')?.decls.color).toBe('var(--fg-muted)')
    expect(block('.question-inline-status')?.decls.color).toBe('var(--accent-text)')
    expect(block('.question-inline-status.answered')?.decls.color).toBe('var(--ok-text)')
  })

  it('keeps status copy in normal type without the legacy uppercase pill box', () => {
    const status = block('.decision-card-status')
    expect(status?.decls['text-transform']).toBeUndefined()
    expect(status?.decls.border).toBeUndefined()
    expect(status?.decls['border-radius']).toBeUndefined()
    expect(status?.decls.padding).toBeUndefined()
  })

  it('uses borderless, non-shrinking plan content in the approval dialog', () => {
    expect(block('.plan-card')).toBeUndefined()
    const content = block('.perm-plan-content')
    expect(content?.decls.flex).toBe('0 0 auto')
    expect(content?.decls.border).toBeUndefined()
    expect(content?.decls.background).toBeUndefined()
  })

  it('defines a disclosure chevron and reduced-motion suppression', () => {
    expect(block('.decision-card-chevron')?.decls.transition).toContain('transform')
    const css = readCss('messages.css')
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.decision-card-chevron\s*\{[^}]*transition:\s*none/)
  })
})