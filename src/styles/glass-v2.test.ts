// Structural contract for the LiquidGlass V2 material layer.
//
// These guards are about the SHEET's shape, not pixels: every V2 rule must
// stay inside the glass-capable skin scope, the three transparency modes must
// keep their material semantics, and every floating surface that adopted the
// material must keep a V2 body + the no-backdrop-filter fallback.

import { describe, expect, it } from 'vitest'
import { leafRules, parseBlocks, readCss } from './contrast-test-utils'

const css = readCss('glass-v2.css')
const leaves = leafRules(css)
const blocks = parseBlocks(css)

const EXCLUDED_SKINS = ['[data-skin="hc"]', '[data-skin="soft-hc"]', '[data-skin="brutalist"]']

function inV2Scope(selector: string): boolean {
  return EXCLUDED_SKINS.every((attr) => selector.includes(`:not(${attr})`))
}

/** Floating surfaces as of the V2 adoption. Adding a new floating surface in
 *  the app means adding it here (and to the sheet); removing this roster
 *  entry is a deliberate material decision, not a silent regression. */
const FLOATING_SURFACES = [
  // glass.css-era roster
  'modal',
  'palette',
  'settings-panel',
  'git-panel',
  'panel-overlay-card',
  'perm-card',
  'ctx-menu',
  'model-picker',
  'cmd-picker',
  'file-picker',
  'profile-switcher__menu',
  'appearance-panel',
  'hover-pop',
  'toast',
  'recap-window',
  'todo-panel',
  'monitor-bar',
  // popovers adopted with V2
  'schedule-picker',
  'project-pop',
  'effort-slider',
  'subagent-swarm-pop',
  'ctx-orb-pop',
  'monitor-detail-pop',
  'todo-detail-pop',
  'quote-selection-toolbar',
  'lightbox-toolbar',
]

function classesIn(selector: string): string[] {
  return [...selector.matchAll(/\.([a-z][a-z0-9_-]*)/g)].map((m) => m[1]!)
}

describe('liquid glass v2 material', () => {
  it('keeps every V2 rule out of the a11y / brutalist skins', () => {
    const offenders: string[] = []
    for (const rule of leaves) {
      const usesV2 = Object.values(rule.decls).some((value) => value.includes('var(--v2-'))
      if (!usesV2) continue
      for (const part of rule.parts) {
        if (!inV2Scope(part)) offenders.push(part)
      }
    }
    expect(offenders).toEqual([])
  })

  it('does not need !important (sheet order carries the material)', () => {
    expect(css.includes('!important')).toBe(false)
  })

  it('defines the full V2 token vocabulary on the base scope', () => {
    const baseSel = `:root${EXCLUDED_SKINS.map((attr) => `:not(${attr})`).join('')}`
    const base = blocks.find((b) => b.sel === baseSel)
    expect(base).toBeDefined()
    for (const token of [
      '--v2-glass-fill',
      '--v2-glass-blur',
      '--v2-glass-border',
      '--v2-glass-rim',
      '--v2-glass-rim-top',
      '--v2-glass-inner',
      '--v2-glass-caustic',
      '--v2-glass-sheen',
      '--v2-glass-grain',
      '--v2-glass-shadow',
      '--v2-control-hover-fill',
      '--v2-control-shadow',
      '--v2-control-hover-shadow',
      '--v2-field-fill',
      '--v2-field-inset',
      '--v2-surface-insets',
      '--v2-surface-insets-medium',
      '--v2-surface-insets-small',
    ]) {
      expect(base!.tokens[token], token).toBeDefined()
    }
  })

  it('treats transparency as material states: no-frost keeps the body, opaque aliases it', () => {
    const noFrost = blocks.find(
      (b) => b.sel.startsWith(':root[data-transparency]:not') && !b.sel.includes('="opaque"'),
    )
    expect(noFrost).toBeDefined()
    expect(noFrost!.tokens['--v2-glass-fill']).toBe('var(--bg-elev)')
    expect(noFrost!.tokens['--v2-glass-blur']).toBe('none')
    expect(noFrost!.tokens['--v2-glass-sheen']).toBe('none')
    expect(noFrost!.tokens['--v2-glass-grain']).toBe('none')
    expect(noFrost!.tokens['--v2-field-fill']).toBe('var(--bg-elev-2)')
    expect(noFrost!.tokens['--v2-control-hover-fill']).toBe('var(--btn-hover-bg)')

    const opaque = blocks.find((b) => b.sel.startsWith(':root[data-transparency="opaque"]'))
    expect(opaque).toBeDefined()
    expect(opaque!.tokens['--v2-glass-fill']).toBe('var(--bg-elev-solid)')
    expect(opaque!.tokens['--v2-field-fill']).toBe('var(--bg-elev-solid)')
    expect(opaque!.tokens['--v2-control-hover-fill']).toBe('var(--btn-hover-bg-solid)')
  })

  it('gives every floating surface the V2 body', () => {
    const glassBody = leaves.filter(
      (rule) => Object.values(rule.decls).some((value) => value === 'var(--v2-glass-fill)'),
    )
    const covered = new Set(glassBody.flatMap((rule) => rule.parts.flatMap(classesIn)))
    expect(FLOATING_SURFACES.filter((name) => !covered.has(name))).toEqual([])
  })

  it('falls back to a solid body without backdrop-filter support', () => {
    const fallback = css.slice(css.indexOf('@supports not'))
    expect(fallback.length).toBeGreaterThan(0)
    for (const name of FLOATING_SURFACES) {
      expect(fallback, name).toContain(`.${name}`)
    }
    expect(fallback).toContain('background-image: none')
    expect(fallback).toContain('background-color: var(--bg-elev)')
  })

  it('keeps the V1 surface aliases pointed at the V2 tokens', () => {
    const tokens = parseBlocks(readCss('tokens.css'))
    const dark = tokens.find((b) => b.sel === ':root')
    expect(dark).toBeDefined()
    expect(dark!.tokens['--glass-surface-bg']).toBe('var(--v2-glass-fill)')
    expect(dark!.tokens['--glass-surface-border']).toBe('var(--v2-glass-border)')
    expect(dark!.tokens['--glass-blur-strong']).toBe('var(--v2-glass-blur)')
    expect(dark!.tokens['--glass-edge-highlight']).toBe('inset 0 1px 0 var(--v2-glass-rim-top)')
    expect(dark!.tokens['--glass-blur']).toContain('blur(10px)')

    const light = tokens.find((b) => b.sel === '[data-theme="light"]')
    expect(light).toBeDefined()
    expect(light!.tokens['--glass-surface-bg']).toBe('var(--v2-glass-fill)')
    expect(light!.tokens['--glass-surface-border']).toBe('var(--v2-glass-border)')
    expect(light!.tokens['--glass-blur-strong']).toBe('var(--v2-glass-blur)')
    expect(light!.tokens['--glass-edge-highlight']).toBe('inset 0 1px 0 var(--v2-glass-rim-top)')
  })
})