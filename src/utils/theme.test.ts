// @vitest-environment happy-dom
// This file needs a DOM (document.documentElement, localStorage,
// window.matchMedia) so it overrides the utils→node default from
// vitest.config.ts. matchMedia is not implemented by the test DOM, so each
// test that exercises 'system' resolution installs its own mock via spy.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import {
  applyContrast,
  applyTheme,
  applySkin,
  getStoredContrast,
  getStoredTheme,
  getStoredSkin,
  toggleTheme,
  type ContrastLevel,
  type Skin,
} from './theme'

const THEME_KEY = 'claude-react-web:theme'
const SKIN_KEY = 'claude-react-web:skin'
const CONTRAST_KEY = 'claude-react-web:contrast'

/** Install a matchMedia mock that reports the given OS light preference. */
function mockOS(prefersLight: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    const matches =
      query === '(prefers-color-scheme: light)' ? prefersLight : false
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList
  })
}

describe('getStoredTheme', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('defaults to "system" when unset', () => {
    expect(getStoredTheme()).toBe('system')
  })

  it('accepts the three modes', () => {
    for (const v of ['light', 'dark', 'system'] as const) {
      window.localStorage.setItem(THEME_KEY, v)
      expect(getStoredTheme()).toBe(v)
    }
  })

  it('rejects unknown values and falls back to system', () => {
    window.localStorage.setItem(THEME_KEY, 'neon')
    expect(getStoredTheme()).toBe('system')
  })
})

describe('applyTheme — system resolves via OS, dark/light pass through', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-theme')
    vi.restoreAllMocks()
  })
  afterEach(() => vi.restoreAllMocks())

  it('"system" resolves to light/dark from the OS preference', () => {
    mockOS(true)
    applyTheme('system')
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    mockOS(false)
    applyTheme('system')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })

  it('"dark" and "light" pass through unchanged', () => {
    applyTheme('dark')
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    applyTheme('light')
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
  })
})

describe('toggleTheme', () => {
  beforeEach(() => {
    // toggleTheme calls applyTheme, which for 'system' probes matchMedia.
    mockOS(false)
  })
  afterEach(() => vi.restoreAllMocks())

  it('cycles dark -> light -> system -> dark', () => {
    expect(toggleTheme('dark')).toBe('light')
    expect(toggleTheme('light')).toBe('system')
    expect(toggleTheme('system')).toBe('dark')
  })
})

describe('getStoredSkin', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('defaults to "default" when unset', () => {
    expect(getStoredSkin()).toBe('default')
  })

  it('accepts both skins', () => {
    for (const v of ['default', 'material'] as const) {
      window.localStorage.setItem(SKIN_KEY, v)
      expect(getStoredSkin()).toBe(v)
    }
  })

  it('falls back to default for retired and unknown skin values', () => {
    for (const v of ['glow', 'anthropic', 'hc', 'soft-hc', 'brutalist', 'neon']) {
      window.localStorage.setItem(SKIN_KEY, v)
      expect(getStoredSkin()).toBe('default')
    }
  })
})

describe('applySkin', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-skin')
    window.localStorage.clear()
  })

  it('"material" sets data-skin="material" on <html> and persists it', () => {
    applySkin('material')
    expect(document.documentElement.getAttribute('data-skin')).toBe('material')
    expect(window.localStorage.getItem(SKIN_KEY)).toBe('material')
  })

  it('"default" removes the data-skin attribute entirely', () => {
    applySkin('material')
    expect(document.documentElement.getAttribute('data-skin')).toBe('material')
    applySkin('default')
    expect(document.documentElement.hasAttribute('data-skin')).toBe(false)
    expect(window.localStorage.getItem(SKIN_KEY)).toBe('default')
  })

  it('each skin sets its own attribute value', () => {
    for (const v of ['default', 'material'] as const) {
      applySkin(v as Skin)
      expect(document.documentElement.getAttribute('data-skin')).toBe(
        v === 'default' ? null : v,
      )
    }
  })
})

describe('contrast level preference', () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-contrast')
  })

  it('defaults to standard when unset or invalid', () => {
    expect(getStoredContrast()).toBe('standard')
    window.localStorage.setItem(CONTRAST_KEY, 'ultra')
    expect(getStoredContrast()).toBe('standard')
  })

  it('accepts the three levels', () => {
    for (const v of ['standard', 'medium', 'high'] as const) {
      window.localStorage.setItem(CONTRAST_KEY, v)
      expect(getStoredContrast()).toBe(v)
    }
  })

  it('writes the data-contrast attribute and persists the choice', () => {
    applyContrast('high')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high')
    expect(window.localStorage.getItem(CONTRAST_KEY)).toBe('high')
    applyContrast('medium')
    expect(document.documentElement.getAttribute('data-contrast')).toBe('medium')
    applyContrast('standard' as ContrastLevel)
    expect(document.documentElement.hasAttribute('data-contrast')).toBe(false)
    expect(window.localStorage.getItem(CONTRAST_KEY)).toBe('standard')
  })
})
