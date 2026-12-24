// happy-dom via environmentMatchGlobs (src/** → happy-dom). The hook writes
// inline accent custom properties on <html> and reads localStorage, so it
// needs a DOM — no per-file pragma required.
//
// The accent is seeded through the hook itself (setAccentColor), never by
// guessing the localStorage key, so these tests pin the hook's own contract.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useTheme } from './useTheme'
import { TRANSPARENCY_KEY } from '../utils/theme'

describe('useTheme — skin is orthogonal to the accent', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })
  afterEach(() => {
    // Global cleanup (src/test-setup.ts) already unmounts every hook between
    // cases. What it cannot undo is the state this hook writes OUTSIDE React:
    // same-tab localStorage keys, the inline --accent* custom properties on
    // <html>, and the data-skin attribute — all of which survive unmount.
    // Clear those so each case starts from a clean document.
    window.localStorage.clear()
    document.documentElement.style.removeProperty('--accent')
    document.documentElement.style.removeProperty('--accent-strong')
    document.documentElement.style.removeProperty('--on-accent')
    document.documentElement.removeAttribute('data-skin')
  })

  it('applies the chosen accent on the default skin', () => {
    const { result } = renderHook(() => useTheme())
    act(() => result.current.setAccentColor('#ff0000'))
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#ff0000')
  })
  it('derives material roles from the user accent when switching to material', () => {
    const { result } = renderHook(() => useTheme())
    act(() => result.current.setAccentColor('#ff0000'))
    act(() => result.current.setSkin('material'))
    expect(document.documentElement.getAttribute('data-skin')).toBe('material')
    const style = document.documentElement.style
    const primary = style.getPropertyValue('--md-sys-color-primary').trim()
    expect(primary).toMatch(/^#[0-9a-f]{6}$/)
    expect(style.getPropertyValue('--accent').trim()).toBe(primary)
  })
})

describe('useTheme — material skin tokens', () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-skin')
    document.documentElement.removeAttribute('data-contrast')
  })
  afterEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-skin')
    document.documentElement.removeAttribute('data-contrast')
    const root = document.documentElement.style
    root.removeProperty('--accent')
    root.removeProperty('--accent-strong')
    root.removeProperty('--on-accent')
    root.removeProperty('--md-sys-color-primary')
    root.removeProperty('--md-sys-color-surface-container')
  })

  it('writes generated M3 roles and points accent aliases at primary', () => {
    const { result } = renderHook(() => useTheme())
    act(() => result.current.setAccentColor('#0b6e4f'))
    act(() => result.current.setSkin('material'))
    const root = document.documentElement.style
    const primary = root.getPropertyValue('--md-sys-color-primary').trim()
    expect(primary).toMatch(/^#[0-9a-f]{6}$/)
    expect(root.getPropertyValue('--accent').trim()).toBe(primary)
    expect(root.getPropertyValue('--md-sys-color-surface-container').trim()).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('clears M3 roles and restores the raw accent when switching back to default', () => {
    const { result } = renderHook(() => useTheme())
    act(() => result.current.setAccentColor('#ff0000'))
    act(() => result.current.setSkin('material'))
    act(() => result.current.setSkin('default'))
    const root = document.documentElement.style
    expect(root.getPropertyValue('--md-sys-color-primary')).toBe('')
    expect(root.getPropertyValue('--accent')).toBe('#ff0000')
  })

  it('applies the contrast attribute', () => {
    const { result } = renderHook(() => useTheme())
    act(() => result.current.setContrast('high'))
    expect(document.documentElement.getAttribute('data-contrast')).toBe('high')
    act(() => result.current.setContrast('standard'))
    expect(document.documentElement.hasAttribute('data-contrast')).toBe(false)
  })
})

describe('useTheme — transparency modes', () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-transparency')
  })
  afterEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-transparency')
  })

  it.each([
    [true, 'glass'],
    [false, 'no-frost'],
  ])('migrates the legacy boolean %s to %s', (stored, expected) => {
    window.localStorage.setItem(TRANSPARENCY_KEY, JSON.stringify(stored))
    const { result } = renderHook(() => useTheme())
    expect(result.current.transparency).toBe(expected)
    expect(JSON.parse(window.localStorage.getItem(TRANSPARENCY_KEY)!)).toBe(expected)
  })

  it('persists and applies opaque mode', () => {
    const { result } = renderHook(() => useTheme())
    act(() => result.current.setTransparency('opaque'))
    expect(result.current.transparency).toBe('opaque')
    expect(document.documentElement.getAttribute('data-transparency')).toBe('opaque')
    expect(JSON.parse(window.localStorage.getItem(TRANSPARENCY_KEY)!)).toBe('opaque')
  })
})
