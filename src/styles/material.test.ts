import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'
import { MATERIAL_ROLES } from '../utils/material-color'

const css = readCss('material.css')
const blocks = parseBlocks(css)
const dark = blocks.find((b) => b.sel === ':root[data-skin="material"]')
const light = blocks.find((b) => b.sel === ':root[data-skin="material"][data-theme="light"]')

describe('material skin sheet', () => {
  it('loads after glass-v2.css and before the scrollbar sheet', () => {
    const index = readCss('index.css')
    const at = index.indexOf("./material.css")
    expect(at, 'material.css import missing from index.css').toBeGreaterThan(-1)
    expect(at).toBeGreaterThan(index.indexOf("./glass-v2.css"))
    expect(at).toBeLessThan(index.indexOf("./overlay-scrollbar.css"))
  })

  it('defines fallback roles for every M3 role on both scopes', () => {
    expect(dark, 'dark token block missing').toBeDefined()
    expect(light, 'light token block missing').toBeDefined()
    for (const role of MATERIAL_ROLES) {
      const token = `--md-sys-color-${role}`
      expect(dark!.tokens[token], `dark ${token}`).toMatch(/^#[0-9a-f]{6}$/i)
      expect(light!.tokens[token], `light ${token}`).toMatch(/^#[0-9a-f]{6}$/i)
    }
  })

  it('maps the app semantic tokens onto M3 roles', () => {
    const mapped = ['--bg', '--bg-elev', '--fg', '--fg-muted', '--accent', '--on-accent', '--danger', '--msg-user-bg']
    for (const token of mapped) {
      expect(dark!.tokens[token], token).toContain('var(--md-sys-color-')
    }
  })

  it('neutralizes the V2 glass tokens into flat tonal surfaces', () => {
    expect(dark!.tokens['--v2-glass-blur']).toBe('none')
    expect(dark!.tokens['--v2-glass-sheen']).toBe('none')
    expect(dark!.tokens['--v2-glass-grain']).toBe('none')
    expect(dark!.tokens['--v2-glass-rim']).toBe('transparent')
    expect(dark!.tokens['--v2-field-inset']).toBe('none')
  })

  it('defines medium and high contrast refinements', () => {
    const medium = blocks.find((b) => b.sel === ':root[data-skin="material"][data-contrast="medium"]')
    const high = blocks.find((b) => b.sel === ':root[data-skin="material"][data-contrast="high"]')
    expect(medium, 'medium contrast block missing').toBeDefined()
    expect(high, 'high contrast block missing').toBeDefined()
    expect(medium!.tokens['--border']).toBe('var(--md-sys-color-outline)')
    expect(high!.tokens['--v2-selected-ring']).toContain('2px')
  })

  it('keeps every rule scoped to the material skin', () => {
    for (const b of blocks) {
      for (const part of b.sel.split(',')) {
        expect(part.trim(), `unscoped rule: ${b.sel}`).toContain('[data-skin="material"]')
      }
    }
  })
})
