// Material Design 3 colour roles, derived from an accent seed.
//
// A small OKLCH-based tonal-palette generator: the seed's hue/chroma feed
// primary, secondary, tertiary and neutral palettes; each role picks a tone
// (0-100, CIELAB L* scale mapped to OKLab lightness) per light/dark scheme and
// contrast level. The output is the M3 `--md-sys-color-*` vocabulary the
// material sheet maps onto the app's existing semantic tokens.
//
// Preview-grade approximation of M3 dynamic color: tonal spot-on, hue more
// uniform than HCT. Pure functions, no DOM — usable from useTheme, the desktop
// update dialog and tests.

export type ContrastLevel = 'standard' | 'medium' | 'high'

export const CONTRAST_LEVELS: readonly ContrastLevel[] = ['standard', 'medium', 'high']

export function isContrastLevel(value: unknown): value is ContrastLevel {
  return value === 'standard' || value === 'medium' || value === 'high'
}

export const MATERIAL_ROLES = [
  'primary',
  'on-primary',
  'primary-container',
  'on-primary-container',
  'secondary',
  'on-secondary',
  'secondary-container',
  'on-secondary-container',
  'tertiary',
  'on-tertiary',
  'tertiary-container',
  'on-tertiary-container',
  'error',
  'on-error',
  'error-container',
  'on-error-container',
  'surface',
  'on-surface',
  'surface-variant',
  'on-surface-variant',
  'surface-dim',
  'surface-bright',
  'surface-container-lowest',
  'surface-container-low',
  'surface-container',
  'surface-container-high',
  'surface-container-highest',
  'outline',
  'outline-variant',
  'inverse-surface',
  'inverse-on-surface',
  'inverse-primary',
] as const

export type MaterialRole = (typeof MATERIAL_ROLES)[number]
export type MaterialRoles = Record<MaterialRole, string>

const MATERIAL_VAR_PREFIX = '--md-sys-color-'

const DEFAULT_SEED = '#6750a4'

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255]
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
}

interface Oklch {
  l: number
  c: number
  h: number
}

function hexToOklch(hex: string): Oklch {
  const rgb = hexToRgb(hex) ?? hexToRgb(DEFAULT_SEED)!
  const [r, g, b] = rgb.map(srgbToLinear)
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
  const l_ = Math.cbrt(l)
  const m_ = Math.cbrt(m)
  const s_ = Math.cbrt(s)
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
  const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
  return { l: L, c: Math.hypot(a, bb), h: ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360 }
}

function oklchToHex(l: number, chroma: number, hue: number): string {
  const hRad = (hue * Math.PI) / 180
  let c = chroma
  for (let attempt = 0; attempt < 40; attempt++) {
    const a = c * Math.cos(hRad)
    const b = c * Math.sin(hRad)
    const l_ = l + 0.3963377774 * a + 0.2158037573 * b
    const m_ = l - 0.1055613458 * a - 0.0638541728 * b
    const s_ = l - 0.0894841775 * a - 1.291485548 * b
    const ll = l_ * l_ * l_
    const mm = m_ * m_ * m_
    const ss = s_ * s_ * s_
    const r = 4.0767416621 * ll - 3.3077115913 * mm + 0.2309699292 * ss
    const g = -1.2684380046 * ll + 2.6097574011 * mm - 0.3413193965 * ss
    const bb = -0.0041960863 * ll - 0.7034186147 * mm + 1.707614701 * ss
    if (r >= -0.001 && r <= 1.001 && g >= -0.001 && g <= 1.001 && bb >= -0.001 && bb <= 1.001) {
      const enc = (v: number) =>
        Math.round(clamp(linearToSrgb(clamp(v, 0, 1)), 0, 1) * 255)
          .toString(16)
          .padStart(2, '0')
      return `#${enc(r)}${enc(g)}${enc(bb)}`
    }
    c *= 0.92
  }
  return '#808080'
}

/** M3 tone T (CIELAB L*) as an OKLab lightness: exact for a neutral axis. */
function toneToLightness(tone: number): number {
  return (tone + 16) / 116
}

type ToneTriple = readonly [number, number, number]

interface ToneTable {
  primary: ToneTriple
  onPrimary: ToneTriple
  primaryContainer: ToneTriple
  onPrimaryContainer: ToneTriple
  secondary: ToneTriple
  onSecondary: ToneTriple
  secondaryContainer: ToneTriple
  onSecondaryContainer: ToneTriple
  tertiary: ToneTriple
  onTertiary: ToneTriple
  tertiaryContainer: ToneTriple
  onTertiaryContainer: ToneTriple
  error: ToneTriple
  onError: ToneTriple
  errorContainer: ToneTriple
  onErrorContainer: ToneTriple
  surface: ToneTriple
  onSurface: ToneTriple
  surfaceVariant: ToneTriple
  onSurfaceVariant: ToneTriple
  outline: ToneTriple
  outlineVariant: ToneTriple
  surfaceDim: ToneTriple
  surfaceBright: ToneTriple
  surfaceContainerLowest: ToneTriple
  surfaceContainerLow: ToneTriple
  surfaceContainer: ToneTriple
  surfaceContainerHigh: ToneTriple
  surfaceContainerHighest: ToneTriple
  inverseSurface: ToneTriple
  inverseOnSurface: ToneTriple
  inversePrimary: ToneTriple
}

const LIGHT_TONES: ToneTable = {
  primary: [40, 30, 20],
  onPrimary: [100, 100, 100],
  primaryContainer: [90, 85, 80],
  onPrimaryContainer: [10, 5, 0],
  secondary: [40, 30, 20],
  onSecondary: [100, 100, 100],
  secondaryContainer: [90, 85, 80],
  onSecondaryContainer: [10, 5, 0],
  tertiary: [40, 30, 20],
  onTertiary: [100, 100, 100],
  tertiaryContainer: [90, 85, 80],
  onTertiaryContainer: [10, 5, 0],
  error: [40, 30, 20],
  onError: [100, 100, 100],
  errorContainer: [90, 85, 80],
  onErrorContainer: [10, 5, 0],
  surface: [98, 98, 98],
  onSurface: [10, 5, 0],
  surfaceVariant: [90, 90, 90],
  onSurfaceVariant: [30, 20, 10],
  outline: [50, 40, 30],
  outlineVariant: [80, 70, 60],
  surfaceDim: [87, 87, 87],
  surfaceBright: [98, 98, 98],
  surfaceContainerLowest: [100, 100, 100],
  surfaceContainerLow: [96, 96, 96],
  surfaceContainer: [94, 94, 94],
  surfaceContainerHigh: [92, 92, 92],
  surfaceContainerHighest: [90, 90, 90],
  inverseSurface: [20, 20, 20],
  inverseOnSurface: [95, 95, 95],
  inversePrimary: [80, 80, 80],
}

const DARK_TONES: ToneTable = {
  primary: [80, 90, 95],
  onPrimary: [20, 10, 0],
  primaryContainer: [30, 25, 20],
  onPrimaryContainer: [90, 95, 100],
  secondary: [80, 90, 95],
  onSecondary: [20, 10, 0],
  secondaryContainer: [30, 25, 20],
  onSecondaryContainer: [90, 95, 100],
  tertiary: [80, 90, 95],
  onTertiary: [20, 10, 0],
  tertiaryContainer: [30, 25, 20],
  onTertiaryContainer: [90, 95, 100],
  error: [80, 90, 95],
  onError: [20, 10, 0],
  errorContainer: [30, 25, 20],
  onErrorContainer: [90, 95, 100],
  surface: [6, 6, 6],
  onSurface: [90, 95, 100],
  surfaceVariant: [30, 25, 20],
  onSurfaceVariant: [80, 90, 95],
  outline: [60, 70, 80],
  outlineVariant: [30, 40, 50],
  surfaceDim: [6, 6, 6],
  surfaceBright: [24, 24, 24],
  surfaceContainerLowest: [4, 4, 4],
  surfaceContainerLow: [10, 10, 10],
  surfaceContainer: [12, 12, 12],
  surfaceContainerHigh: [17, 17, 17],
  surfaceContainerHighest: [22, 22, 22],
  inverseSurface: [90, 90, 90],
  inverseOnSurface: [20, 20, 20],
  inversePrimary: [40, 40, 40],
}

const LEVEL_INDEX: Record<ContrastLevel, 0 | 1 | 2> = { standard: 0, medium: 1, high: 2 }

export function buildMaterialRoles(
  seedHex: string,
  dark: boolean,
  contrast: ContrastLevel = 'standard',
): MaterialRoles {
  const seed = hexToOklch(seedHex)
  const primaryChroma = clamp(seed.c, 0.075, 0.2)
  const hue = seed.h
  const secondaryChroma = primaryChroma * 0.32
  const tertiaryHue = (hue + 55) % 360
  const tertiaryChroma = primaryChroma * 0.8
  const neutralChroma = Math.min(0.018, primaryChroma * 0.12)
  const neutralVariantChroma = Math.min(0.035, primaryChroma * 0.22)
  const errorHue = 27
  const errorChroma = 0.19

  const tones = dark ? DARK_TONES : LIGHT_TONES
  const idx = LEVEL_INDEX[contrast]

  const pick = (family: 'primary' | 'secondary' | 'tertiary' | 'neutral' | 'neutralVariant' | 'error', tone: number): string => {
    // The tonal extremes are pure white / black in M3; any chroma at
    // L = 1.0 or 0.0 is out of sRGB gamut.
    if (tone >= 100) return '#ffffff'
    if (tone <= 0) return '#000000'
    switch (family) {
      case 'primary':
        return oklchToHex(toneToLightness(tone), primaryChroma, hue)
      case 'secondary':
        return oklchToHex(toneToLightness(tone), secondaryChroma, hue)
      case 'tertiary':
        return oklchToHex(toneToLightness(tone), tertiaryChroma, tertiaryHue)
      case 'neutral':
        return oklchToHex(toneToLightness(tone), neutralChroma, hue)
      case 'neutralVariant':
        return oklchToHex(toneToLightness(tone), neutralVariantChroma, hue)
      case 'error':
        return oklchToHex(toneToLightness(tone), errorChroma, errorHue)
    }
  }

  const t = (role: keyof ToneTable): number => tones[role][idx]

  return {
    primary: pick('primary', t('primary')),
    'on-primary': pick('primary', t('onPrimary')),
    'primary-container': pick('primary', t('primaryContainer')),
    'on-primary-container': pick('primary', t('onPrimaryContainer')),
    secondary: pick('secondary', t('secondary')),
    'on-secondary': pick('secondary', t('onSecondary')),
    'secondary-container': pick('secondary', t('secondaryContainer')),
    'on-secondary-container': pick('secondary', t('onSecondaryContainer')),
    tertiary: pick('tertiary', t('tertiary')),
    'on-tertiary': pick('tertiary', t('onTertiary')),
    'tertiary-container': pick('tertiary', t('tertiaryContainer')),
    'on-tertiary-container': pick('tertiary', t('onTertiaryContainer')),
    error: pick('error', t('error')),
    'on-error': pick('error', t('onError')),
    'error-container': pick('error', t('errorContainer')),
    'on-error-container': pick('error', t('onErrorContainer')),
    surface: pick('neutral', t('surface')),
    'on-surface': pick('neutral', t('onSurface')),
    'surface-variant': pick('neutralVariant', t('surfaceVariant')),
    'on-surface-variant': pick('neutralVariant', t('onSurfaceVariant')),
    'surface-dim': pick('neutral', t('surfaceDim')),
    'surface-bright': pick('neutral', t('surfaceBright')),
    'surface-container-lowest': pick('neutral', t('surfaceContainerLowest')),
    'surface-container-low': pick('neutral', t('surfaceContainerLow')),
    'surface-container': pick('neutral', t('surfaceContainer')),
    'surface-container-high': pick('neutral', t('surfaceContainerHigh')),
    'surface-container-highest': pick('neutral', t('surfaceContainerHighest')),
    outline: pick('neutralVariant', t('outline')),
    'outline-variant': pick('neutralVariant', t('outlineVariant')),
    'inverse-surface': pick('neutral', t('inverseSurface')),
    'inverse-on-surface': pick('neutral', t('inverseOnSurface')),
    'inverse-primary': pick('primary', t('inversePrimary')),
  }
}

/** Write the generated roles onto an element's inline style. Returns the
 *  computed roles so callers can derive the accent aliases from them. */
export function applyMaterialColorTokens(
  style: CSSStyleDeclaration,
  seedHex: string,
  dark: boolean,
  contrast: ContrastLevel = 'standard',
): MaterialRoles {
  const roles = buildMaterialRoles(seedHex, dark, contrast)
  for (const role of MATERIAL_ROLES) {
    style.setProperty(`${MATERIAL_VAR_PREFIX}${role}`, roles[role])
  }
  return roles
}

export function clearMaterialColorTokens(style: CSSStyleDeclaration): void {
  for (const role of MATERIAL_ROLES) {
    style.removeProperty(`${MATERIAL_VAR_PREFIX}${role}`)
  }
}
