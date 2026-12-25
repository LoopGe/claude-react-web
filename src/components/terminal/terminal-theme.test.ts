import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createThemeColorProbe,
  disposeThemeColorProbe,
  resolveThemeColor,
  type ThemeColorProbe,
} from './terminal-theme'

function fakeProbe(data: number[] = [79, 98, 200, 89]): ThemeColorProbe & {
  context: CanvasRenderingContext2D
  fillStyles: string[]
} {
  const fillStyles: string[] = []
  const context = {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(data) }),
  } as unknown as CanvasRenderingContext2D
  Object.defineProperty(context, 'fillStyle', {
    set(value: string) {
      fillStyles.push(value)
    },
    get() {
      return fillStyles[fillStyles.length - 1] ?? ''
    },
  })
  return {
    element: document.createElement('span'),
    context,
    fillStyles,
  }
}

function cssVar(name: string, value: string): CSSStyleDeclaration {
  return { getPropertyValue: (key: string) => (key === name ? value : '') } as CSSStyleDeclaration
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolveThemeColor', () => {
  it('passes rgb()/rgba() computed colours straight through', () => {
    const probe = fakeProbe()
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      color: 'rgb(123, 140, 222)',
    } as CSSStyleDeclaration)

    expect(resolveThemeColor(probe, cssVar('--term-cursor', '#7b8cde'), '--term-cursor')).toBe('rgb(123, 140, 222)')
    expect(probe.fillStyles).toEqual([])
  })

  it('converts color(srgb …) (Chromium color-mix output) through the canvas to rgba', () => {
    const probe = fakeProbe([79, 98, 200, 89])
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      color: 'color(srgb 0.309804 0.384314 0.784314 / 0.35)',
    } as CSSStyleDeclaration)

    const result = resolveThemeColor(
      probe,
      cssVar('--term-selection', 'color-mix(in srgb, #4f62c8 35%, transparent)'),
      '--term-selection',
    )
    expect(result).toBe('rgba(79, 98, 200, 0.349)')
    expect(probe.fillStyles).toEqual(['color(srgb 0.309804 0.384314 0.784314 / 0.35)'])
  })

  it('emits rgb() for an opaque color(srgb …) value', () => {
    const probe = fakeProbe([79, 98, 200, 255])
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      color: 'color(srgb 0.309804 0.384314 0.784314)',
    } as CSSStyleDeclaration)

    expect(resolveThemeColor(probe, cssVar('--term-bg', 'color-mix(in srgb, #4f62c8, #fff)'), '--term-bg')).toBe(
      'rgb(79, 98, 200)',
    )
  })

  it('returns an empty string for an unset token', () => {
    const probe = fakeProbe()
    const spy = vi.spyOn(window, 'getComputedStyle')
    expect(resolveThemeColor(probe, cssVar('--other', ''), '--term-bg')).toBe('')
    expect(spy).not.toHaveBeenCalled()
  })

  it('throws when a color(srgb …) value needs a canvas that is unavailable', () => {
    const probe = { element: document.createElement('span'), context: null } as ThemeColorProbe
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      color: 'color(srgb 0.309804 0.384314 0.784314 / 0.35)',
    } as CSSStyleDeclaration)
    expect(() =>
      resolveThemeColor(probe, cssVar('--term-selection', 'color-mix(in srgb, #4f62c8 35%, transparent)'), '--term-selection'),
    ).toThrow(/2D canvas context/)
  })
})

describe('theme colour probe lifecycle', () => {
  it('mounts a hidden probe and removes it on dispose', () => {
    const probe = createThemeColorProbe()
    expect(probe.element.parentElement).toBe(document.body)
    expect(probe.element.style.visibility).toBe('hidden')
    disposeThemeColorProbe(probe)
    expect(probe.element.parentElement).toBeNull()
  })
})
