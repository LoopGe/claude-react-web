import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

import { LocaleProvider } from './LocaleProvider'
import { useT } from './useT'
import { ACTIVE_LOCALE_KEY } from '../constants/storageKeys'

/** The config cache is the single source of the stored preference, so the test
 *  drives it directly instead of mocking fetch: peekConfig + the notify path
 *  are exactly the two surfaces the provider touches. */
const configCache = vi.hoisted(() => {
  let config: { language?: unknown } | null = null
  const listeners = new Set<() => void>()
  return {
    publish(next: { language?: unknown } | null) {
      config = next
      for (const listener of [...listeners]) listener()
    },
    peekConfig: () => config,
    subscribeModelOptions(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    reset() {
      config = null
      listeners.clear()
    },
  }
})

vi.mock('../state/modelOptionsStore', () => ({
  peekConfig: configCache.peekConfig,
  subscribeModelOptions: configCache.subscribeModelOptions,
}))

function Probe() {
  const t = useT('settings')
  return <span data-testid="probe">{t('language.title')}</span>
}

const probe = () => screen.getByTestId('probe').textContent
const htmlLang = () => document.documentElement.lang

beforeEach(() => {
  localStorage.clear()
  configCache.reset()
})

afterEach(() => {
  cleanup()
})

describe('LocaleProvider', () => {
  it('renders in the base locale without a provider (unit tests, stories)', () => {
    render(<Probe />)
    expect(probe()).toBe('Interface language')
  })

  it('follows GlobalPrefs.language and writes <html lang>', () => {
    configCache.publish({ language: 'zh' })
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )
    expect(probe()).toBe('界面语言')
    // zh ships as `zh-CN`: the dictionary id is shorter than the tag browsers,
    // hyphenation and screen readers expect.
    expect(htmlLang()).toBe('zh-CN')
  })

  it('seeds the next first paint with the locale it rendered', () => {
    configCache.publish({ language: 'zh' })
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )
    expect(localStorage.getItem(ACTIVE_LOCALE_KEY)).toBe('zh')
  })

  it('switches language when the host config changes', () => {
    configCache.publish({ language: 'auto' })
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )
    // happy-dom reports en-US, so `auto` resolves to English.
    expect(probe()).toBe('Interface language')
    expect(htmlLang()).toBe('en')

    // A host-side change (another tab's PUT /config, or this tab's Save) arrives
    // as a config-cache notification.
    act(() => {
      configCache.publish({ language: 'zh' })
    })
    expect(probe()).toBe('界面语言')
    expect(htmlLang()).toBe('zh-CN')
  })

  it('ignores a stored preference no dictionary serves', () => {
    configCache.publish({ language: 'fr' })
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )
    // 'fr' is not a storable preference at all: the provider falls back to
    // this environment instead of rendering raw keys.
    expect(probe()).toBe('Interface language')
  })

  it('seeds from the last rendered locale before /config answers', () => {
    localStorage.setItem(ACTIVE_LOCALE_KEY, 'zh')
    configCache.publish(null)
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>,
    )
    // No host preference yet: the localStorage seed keeps the first frame from
    // flashing English before the config fetch lands.
    expect(probe()).toBe('界面语言')
  })
})
