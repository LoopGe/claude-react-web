// Theme + accent-colour management.
//
// Encapsulates: light/dark/system theme and the global accent colour.
//
// Two things this hook deliberately does NOT own:
//   - notifications: separate concern, separate hook.
//   - keyboard shortcuts: ditto.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocalStorage } from './useLocalStorage'
import { useTransparencyMode } from './useTransparencyMode'
import { ACCENT_COLORS, ACCENT_COLOR_KEY } from '../theme'
import {
  applyContrast,
  applySkin,
  applyTheme,
  applyTransparency,
  getStoredContrast,
  getStoredSkin,
  getStoredTheme,
  onSystemThemeChange,
  resolveSystemTheme,
  toggleTheme,
  type ContrastLevel,
  type Skin,
  type Theme,
  type TransparencyMode,
} from '../utils/theme'
import { applyThemeColors } from '../utils/apply-theme-colors'

export interface UseThemeResult {
  theme: Theme
  toggleThemeNext: () => void
  /** Set the light/dark/system mode directly (used by the appearance panel,
   *  which offers explicit choices rather than a cycle). */
  setMode: (mode: Theme) => void
  /** Active skin (default / material) — orthogonal to the mode above. */
  skin: Skin
  setSkin: (skin: Skin) => void
  accentColor: string
  setAccentColor: (v: string) => void
  /** Global transparency: glass, floating-glass-only no-frost, or fully opaque. */
  transparency: TransparencyMode
  setTransparency: (v: TransparencyMode) => void
  /** Material skin contrast level (standard / medium / high). */
  contrast: ContrastLevel
  setContrast: (v: ContrastLevel) => void
}

export function useTheme(): UseThemeResult {
  // --- Light/dark/system theme --------------------------------------------
  const [theme, setTheme] = useState<Theme>(getStoredTheme)
  // Tracks whether applyTheme has run once already; the transition class is
  // armed only from the second application onward (see the effect below).
  const themeAppliedRef = useRef(false)
  // Apply theme on mount and whenever it changes. applyTheme() resolves
  // 'system' to 'dark'/'light' before writing the data-theme attribute.
  // The `.theme-transitioning` class is armed for the swap only: it gives
  // `*` a short color crossfade for that one moment, then is removed so no
  // permanent global transition lingers (avoiding jank + white flash while
  // keeping the switch smooth). CSS guards it under prefers-reduced-motion.
  //
  // The transition is intended ONLY for user-triggered swaps, so the initial
  // mount (where the stored theme is applied for the first time) arms nothing
  // — otherwise every page load that overrides the CSS default crossfades the
  // whole tree on paint.
  useEffect(() => {
    applyTheme(theme)
    const root = document.documentElement
    if (themeAppliedRef.current) {
      root.classList.add('theme-transitioning')
    } else {
      themeAppliedRef.current = true
    }
    const id = setTimeout(() => root.classList.remove('theme-transitioning'), 250)
    return () => {
      clearTimeout(id)
      root.classList.remove('theme-transitioning')
    }
  }, [theme])
  // Bumped when the OS colour scheme changes while theme === 'system', so the
  // resolved theme below re-renders and the material token generator picks up
  // the new polarity.
  const [, bumpSystemTheme] = useState(0)
  // Subscribe to OS theme changes so 'system' mode stays in sync when the
  // user switches their OS preference.
  useEffect(() => {
    if (theme !== 'system') return
    return onSystemThemeChange(() => {
      applyTheme('system')
      bumpSystemTheme((n) => n + 1)
    })
  }, [theme])
  const resolvedTheme = theme === 'system' ? resolveSystemTheme() : theme
  const toggleThemeNext = useCallback(() => {
    setTheme((prev) => toggleTheme(prev))
  }, [])
  const setMode = useCallback((mode: Theme) => {
    setTheme(mode)
  }, [])

  // --- Skin (default / material) — orthogonal to the light/dark mode. ----
  const [skin, setSkinState] = useState<Skin>(getStoredSkin)
  useEffect(() => {
    applySkin(skin)
  }, [skin])
  const setSkin = useCallback((next: Skin) => {
    setSkinState(next)
  }, [])

  // --- Accent colour ------------------------------------------------------
  const [accentColor, setAccentColor] = useLocalStorage<string>(
    ACCENT_COLOR_KEY,
    ACCENT_COLORS[0].accent,
  )

  // --- Contrast level (material skin) -------------------------------------
  const [contrast, setContrastState] = useState<ContrastLevel>(getStoredContrast)
  useEffect(() => {
    applyContrast(contrast)
  }, [contrast])
  const setContrast = useCallback((next: ContrastLevel) => {
    setContrastState(next)
  }, [])

  // Sync the accent / skin colour tokens into :root CSS custom properties so
  // the entire stylesheet picks up changes without any further wiring. The
  // material skin derives its M3 tonal roles from the accent seed and the
  // resolved theme polarity + contrast level; the default skin writes the raw
  // accent and its derived helpers.
  useEffect(() => {
    applyThemeColors({
      skin,
      accent: accentColor,
      dark: resolvedTheme === 'dark',
      contrast,
    })
  }, [accentColor, skin, resolvedTheme, contrast])

  // --- Global transparency modes ------------------------------------------
  const [transparency, setTransparency] = useTransparencyMode()
  useEffect(() => {
    applyTransparency(transparency)
  }, [transparency])

  return {
    theme,
    toggleThemeNext,
    setMode,
    skin,
    setSkin,
    accentColor,
    setAccentColor,
    transparency,
    setTransparency,
    contrast,
    setContrast,
  }
}
