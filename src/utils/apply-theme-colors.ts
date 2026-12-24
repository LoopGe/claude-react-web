// Applies the active skin's inline colour tokens to <html>.
//
// The default skin writes the user's raw accent (plus its strong/on-accent
// helpers). The material skin instead writes the generated M3 roles and points
// the accent aliases at primary / on-primary, so every existing component that
// reads --accent follows the tonal palette.

import { accentStrongFor, onAccentFor } from '../theme'
import {
  applyMaterialColorTokens,
  clearMaterialColorTokens,
} from './material-color'
import type { ContrastLevel, Skin } from './theme'

export interface ThemeColorOptions {
  skin: Skin
  accent: string
  dark: boolean
  contrast: ContrastLevel
}

export function applyThemeColors({ skin, accent, dark, contrast }: ThemeColorOptions): void {
  const style = document.documentElement.style
  if (skin === 'material') {
    const roles = applyMaterialColorTokens(style, accent, dark, contrast)
    style.setProperty('--accent', roles.primary)
    style.setProperty('--accent-strong', roles.primary)
    style.setProperty('--on-accent', roles['on-primary'])
    return
  }
  clearMaterialColorTokens(style)
  style.setProperty('--accent', accent)
  style.setProperty('--accent-strong', accentStrongFor(accent))
  // Adapt the on-accent foreground to the chosen accent's luminance so
  // text/icons sitting on an accent fill stay legible for any accent
  // (e.g. a near-black accent picked under the light theme).
  style.setProperty('--on-accent', onAccentFor(accent))
}
