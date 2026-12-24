// Theme management — reads/writes the `data-theme` attribute on <html>.
// Theme preference is persisted in localStorage.
//
// Supports three modes: 'dark', 'light', and 'system' (follow OS preference).
// The `data-theme` attribute is always set to 'dark' or 'light' — never 'system'.

import { isContrastLevel, type ContrastLevel } from './material-color'

export const THEME_KEY = 'claude-react-web:theme'
export const SKIN_KEY = 'claude-react-web:skin'
export const TRANSPARENCY_KEY = 'claude-react-web:transparency'
export const CONTRAST_KEY = 'claude-react-web:contrast'

export type Theme = 'dark' | 'light' | 'system'
export type TransparencyMode = 'glass' | 'no-frost' | 'opaque'
export type { ContrastLevel }

export function isTransparencyMode(value: unknown): value is TransparencyMode {
  return value === 'glass' || value === 'no-frost' || value === 'opaque'
}

/** A "skin" is orthogonal to the light/dark mode: it changes the visual
 *  language while inheriting the colour tokens of whichever mode is active.
 *  'default' is the original LiquidGlass look; 'material' is the Material
 *  Design 3 skin with generated tonal roles and contrast levels. */
export type Skin = 'default' | 'material'

export function getStoredTheme(): Theme {
  try {
    const v = window.localStorage.getItem(THEME_KEY)
    if (v === 'light' || v === 'dark' || v === 'system') return v
  } catch { /* ignored */ }
  // Default to the OS preference when no preference is stored.
  return 'system'
}

export function getStoredSkin(): Skin {
  try {
    const v = window.localStorage.getItem(SKIN_KEY)
    if (v === 'default' || v === 'material') return v
  } catch { /* ignored */ }
  // Unknown or retired skin values fall back to the default look.
  return 'default'
}

export function getStoredContrast(): ContrastLevel {
  try {
    const v = window.localStorage.getItem(CONTRAST_KEY)
    if (isContrastLevel(v)) return v
  } catch { /* ignored */ }
  return 'standard'
}

/** Apply the material contrast level through <html>. Standard removes the
 *  attribute so the default stylesheet values apply untouched. */
export function applyContrast(contrast: ContrastLevel): void {
  if (contrast === 'standard') {
    document.documentElement.removeAttribute('data-contrast')
  } else {
    document.documentElement.setAttribute('data-contrast', contrast)
  }
  try {
    window.localStorage.setItem(CONTRAST_KEY, contrast)
  } catch { /* ignored */ }
}

/** Apply a skin by toggling the `data-skin` attribute on <html>. The
 *  'default' skin removes the attribute entirely so the base :root /
 *  [data-theme] rules apply untouched. */
export function applySkin(skin: Skin): void {
  if (skin === 'default') {
    document.documentElement.removeAttribute('data-skin')
  } else {
    document.documentElement.setAttribute('data-skin', skin)
  }
  try {
    window.localStorage.setItem(SKIN_KEY, skin)
  } catch { /* ignored */ }
}

/** Apply the global transparency preference through <html>. Absent = glass
 *  (the historical look); "off" preserves the previous floating-glass-only
 *  opaque behavior; "opaque" also forces wallpaper chrome and every direct
 *  translucent surface fill to its solid token (see glass.css/layout.css). */
export function applyTransparency(mode: TransparencyMode): void {
  if (mode === 'glass') {
    document.documentElement.removeAttribute('data-transparency')
  } else {
    document.documentElement.setAttribute('data-transparency', mode === 'opaque' ? 'opaque' : 'off')
  }
}

/** Resolve the OS-level colour scheme preference. */
export function resolveSystemTheme(): 'dark' | 'light' {
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light'
  }
  return 'dark'
}

/** Apply a theme to the document. Always resolves 'system' to 'dark' or
 *  'light' before setting the `data-theme` attribute. */
export function applyTheme(theme: Theme): void {
  const resolved = theme === 'system' ? resolveSystemTheme() : theme
  document.documentElement.setAttribute('data-theme', resolved)
  try {
    window.localStorage.setItem(THEME_KEY, theme)
  } catch { /* ignored */ }
}

/** Cycle dark → light → system → dark. */
export function toggleTheme(current: Theme): Theme {
  const next: Theme = current === 'dark' ? 'light' : current === 'light' ? 'system' : 'dark'
  applyTheme(next)
  return next
}

/** Subscribe to OS theme changes. The callback fires whenever the user's
 *  system preference switches between light and dark. Returns an
 *  unsubscribe function. */
export function onSystemThemeChange(cb: () => void): () => void {
  const mql = window.matchMedia('(prefers-color-scheme: dark)')
  const handler = () => cb()
  mql.addEventListener('change', handler)
  return () => mql.removeEventListener('change', handler)
}
