// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  applyMaterialColorTokens,
  buildMaterialRoles,
  clearMaterialColorTokens,
  CONTRAST_LEVELS,
  isContrastLevel,
  MATERIAL_ROLES,
  type ContrastLevel,
} from './material-color'
import { contrast } from '../styles/contrast-test-utils'

const SEEDS = ['#7b8cde', '#6750a4', '#0b6e4f', '#8b5000', '#00658f', '#9c4146']

const INK_PAIRS = [
  ['on-primary', 'primary'],
  ['on-primary-container', 'primary-container'],
  ['on-secondary', 'secondary'],
  ['on-secondary-container', 'secondary-container'],
  ['on-tertiary', 'tertiary'],
  ['on-tertiary-container', 'tertiary-container'],
  ['on-error', 'error'],
  ['on-error-container', 'error-container'],
  ['on-surface', 'surface'],
  ['on-surface-variant', 'surface-variant'],
  ['inverse-on-surface', 'inverse-surface'],
] as const

describe('material dynamic colour generator', () => {
  it('validates contrast levels', () => {
    for (const level of CONTRAST_LEVELS) expect(isContrastLevel(level)).toBe(true)
    expect(isContrastLevel('ultra')).toBe(false)
    expect(isContrastLevel(undefined)).toBe(false)
  })

  it('produces a hex for every role in both schemes and all contrast levels', () => {
    for (const seed of SEEDS) {
      for (const dark of [false, true]) {
        for (const level of CONTRAST_LEVELS) {
          const roles = buildMaterialRoles(seed, dark, level)
          for (const role of MATERIAL_ROLES) {
            expect(roles[role], `${seed} ${dark ? 'dark' : 'light'} ${level} ${role}`).toMatch(/^#[0-9a-f]{6}$/)
          }
        }
      }
    }
  })

  it('is deterministic and falls back to the baseline seed for invalid input', () => {
    expect(buildMaterialRoles('#7b8cde', true, 'standard')).toEqual(buildMaterialRoles('#7b8cde', true, 'standard'))
    expect(buildMaterialRoles('not-a-colour', false, 'standard')).toEqual(
      buildMaterialRoles('#6750a4', false, 'standard'),
    )
  })

  it('changes the tonal palette when the seed hue changes', () => {
    expect(buildMaterialRoles('#7b8cde', false, 'standard').primary).not.toBe(
      buildMaterialRoles('#0b6e4f', false, 'standard').primary,
    )
  })

  it('keeps ink roles readable at standard contrast on every seed', () => {
    for (const seed of SEEDS) {
      for (const dark of [false, true]) {
        const roles = buildMaterialRoles(seed, dark, 'standard')
        for (const [ink, ground] of INK_PAIRS) {
          const ratio = contrast(roles[ink], roles[ground])
          expect(
            ratio,
            `${seed} ${dark ? 'dark' : 'light'}: ${ink} on ${ground} = ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5)
        }
      }
    }
  })

  it('raises contrast from standard to high for the primary ink pair', () => {
    for (const dark of [false, true]) {
      const ratios = CONTRAST_LEVELS.map((level) => {
        const roles = buildMaterialRoles('#7b8cde', dark, level)
        return contrast(roles['on-primary'], roles.primary)
      })
      expect(ratios[1], `${dark ? 'dark' : 'light'} medium`).toBeGreaterThanOrEqual(ratios[0])
      expect(ratios[2], `${dark ? 'dark' : 'light'} high`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('applies and clears the inline CSS variables', () => {
    const style = document.documentElement.style
    try {
      const roles = applyMaterialColorTokens(style, '#0b6e4f', true, 'medium' as ContrastLevel)
      expect(style.getPropertyValue('--md-sys-color-primary').trim()).toBe(roles.primary)
      expect(style.getPropertyValue('--md-sys-color-surface-container-high').trim()).toBe(
        roles['surface-container-high'],
      )
      clearMaterialColorTokens(style)
      expect(style.getPropertyValue('--md-sys-color-primary')).toBe('')
    } finally {
      clearMaterialColorTokens(style)
    }
  })
})
