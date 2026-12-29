// @vitest-environment happy-dom
// Pins the synchronous theme bootstrap in index.html. The browser defaults to
// the dark :root tokens until useTheme's effect runs after React mounts; this
// inline head script is what makes the FIRST paint match the stored/system
// preference. happy-dom gives us localStorage + matchMedia mocks to execute
// the real script from the shipped HTML.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TITLEBAR_HEIGHT_PX } from '../../shared/desktop-bridge'
import { THEME_KEY } from './theme'

const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')
/** The only bare `<script>` in index.html is the inline bootstrap; the app
 *  bundle is `<script type="module">`. */
const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
const script = scriptMatch?.[1] ?? ''

function mockOS(prefersLight: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    const matches = query === '(prefers-color-scheme: light)' ? prefersLight : false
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

function runBootstrap(): void {
  new Function(script)()
}

describe('index.html first-paint theme bootstrap', () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-theme')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-theme')
    Reflect.deleteProperty(window, '__CRW_DESKTOP__')
  })

  it('is an inline head script running before the module bundle', () => {
    expect(script).not.toBe('')
    expect(html).toContain(THEME_KEY)
    expect(html.indexOf(scriptMatch![0])).toBeLessThan(html.indexOf('<script type="module"'))
  })

  it('resolves the default system mode from the OS preference', () => {
    mockOS(true)
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')

    document.documentElement.removeAttribute('data-theme')
    mockOS(false)
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })

  it('honors explicit stored light/dark over the OS', () => {
    mockOS(false)
    window.localStorage.setItem(THEME_KEY, 'light')
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')

    document.documentElement.removeAttribute('data-theme')
    mockOS(true)
    window.localStorage.setItem(THEME_KEY, 'dark')
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })

  it('follows the OS when stored mode is system', () => {
    mockOS(true)
    window.localStorage.setItem(THEME_KEY, 'system')
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
  })

  it('treats unknown stored values as system', () => {
    mockOS(true)
    window.localStorage.setItem(THEME_KEY, 'neon')
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
  })

  it('still resolves the OS preference when localStorage throws', () => {
    mockOS(true)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    runBootstrap()
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
  })

  it('syncs the desktop caption overlay to the resolved theme before mount', () => {
    const setTitlebarTheme = vi.fn()
    Object.defineProperty(window, '__CRW_DESKTOP__', {
      configurable: true,
      value: { platform: 'win32', setTitlebarTheme },
    })

    mockOS(false)
    window.localStorage.setItem(THEME_KEY, 'light')
    runBootstrap()
    expect(setTitlebarTheme).toHaveBeenLastCalledWith({
      color: '#00000000',
      symbolColor: '#1a1d24',
      height: TITLEBAR_HEIGHT_PX,
    })

    mockOS(true)
    window.localStorage.setItem(THEME_KEY, 'dark')
    runBootstrap()
    expect(setTitlebarTheme).toHaveBeenLastCalledWith({
      color: '#00000000',
      symbolColor: '#e6e8eb',
      height: TITLEBAR_HEIGHT_PX,
    })
  })

  it('also syncs on linux, which shares the frameless chrome with win32', () => {
    const setTitlebarTheme = vi.fn()
    Object.defineProperty(window, '__CRW_DESKTOP__', {
      configurable: true,
      value: { platform: 'linux', setTitlebarTheme },
    })

    mockOS(false)
    runBootstrap()
    expect(setTitlebarTheme).toHaveBeenCalledTimes(1)
  })

  // Regression: the overlay exists only where the window is created with
  // titleBarOverlay (win32/linux). Sending elsewhere reached a main-process
  // handler that calls Electron's setTitleBarOverlay, which throws off those
  // platforms and killed the Linux desktop build at startup.
  it('does not touch the caption overlay on darwin', () => {
    const setTitlebarTheme = vi.fn()
    Object.defineProperty(window, '__CRW_DESKTOP__', {
      configurable: true,
      value: { platform: 'darwin', setTitlebarTheme },
    })

    mockOS(false)
    runBootstrap()
    expect(setTitlebarTheme).not.toHaveBeenCalled()
    // The theme itself still resolves — only the overlay sync is skipped.
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })
})
