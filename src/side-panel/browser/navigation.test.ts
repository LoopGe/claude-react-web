import { describe, expect, it } from 'vitest'
import type { BrowserTarget } from './address'
import {
  BrowserNavigation,
  MAX_BROWSER_HISTORY,
  browserAddressCheckpoint,
  currentBrowserTarget,
  emptyBrowserNavState,
} from './navigation'

function target(url: string): BrowserTarget {
  return { kind: url.startsWith('http:') ? 'http' : 'https', url, title: new URL(url).hostname }
}

describe('BrowserNavigation', () => {
  it('starts empty with no usable history', () => {
    const nav = new BrowserNavigation()
    expect(nav.snapshot).toEqual(emptyBrowserNavState())
    expect(nav.canGoBack).toBe(false)
    expect(nav.canGoForward).toBe(false)
    expect(nav.reload()).toBeUndefined()
  })

  it('navigates, then truncates the forward branch on a new target', () => {
    const nav = new BrowserNavigation()
    nav.navigate(target('https://a.example/'))
    nav.navigate(target('https://b.example/'))
    expect(nav.canGoBack).toBe(true)
    expect(nav.back()?.target.url).toBe('https://a.example/')
    expect(nav.canGoForward).toBe(true)
    nav.navigate(target('https://c.example/'))
    expect(nav.snapshot.entries.map((entry) => entry.url)).toEqual([
      'https://a.example/',
      'https://c.example/',
    ])
    expect(nav.canGoForward).toBe(false)
  })

  it('caps retained history, dropping the oldest entries', () => {
    const nav = new BrowserNavigation()
    for (let i = 0; i < MAX_BROWSER_HISTORY + 5; i++) {
      nav.navigate(target(`https://example.com/${i}`))
    }
    expect(nav.snapshot.entries).toHaveLength(MAX_BROWSER_HISTORY)
    expect(nav.snapshot.entries[0]?.url).toBe('https://example.com/5')
    expect(nav.snapshot.index).toBe(MAX_BROWSER_HISTORY - 1)
  })

  it('marks the first load known and a second load of the same revision unknown', () => {
    const nav = new BrowserNavigation()
    const request = nav.navigate(target('https://a.example/'))
    expect(nav.snapshot.navigation).toEqual({ status: 'loading', revision: request.revision })
    nav.frameLoaded(request.revision)
    expect(nav.snapshot.navigation).toEqual({ status: 'known', revision: request.revision })
    // Same generation loaded again: the page went somewhere unreadable.
    nav.frameLoaded(request.revision)
    expect(nav.snapshot.navigation.status).toBe('unknown')
    // Unknown state disables both directions until the next controlled load.
    expect(nav.canGoBack).toBe(false)
    expect(nav.canGoForward).toBe(false)
  })

  it('ignores a load for a stale revision', () => {
    const nav = new BrowserNavigation()
    const first = nav.navigate(target('https://a.example/'))
    const second = nav.navigate(target('https://b.example/'))
    nav.frameLoaded(first.revision)
    expect(nav.snapshot.navigation).toEqual({ status: 'loading', revision: second.revision })
    nav.frameLoaded(second.revision)
    expect(nav.snapshot.navigation.status).toBe('known')
  })

  it('reload re-requests the current entry without a new history entry', () => {
    const nav = new BrowserNavigation()
    const request = nav.navigate(target('https://a.example/'))
    const reloaded = nav.reload()
    expect(reloaded?.target.url).toBe('https://a.example/')
    expect(reloaded?.revision).toBeGreaterThan(request.revision)
    expect(nav.snapshot.entries).toHaveLength(1)
    expect(nav.snapshot.navigation.status).toBe('loading')
  })

  it('round-trips a serialized record and continues from it', () => {
    const nav = new BrowserNavigation()
    nav.navigate(target('https://a.example/'))
    nav.navigate(target('https://b.example/'))
    const restored = new BrowserNavigation(JSON.parse(JSON.stringify(nav.snapshot)))
    expect(currentBrowserTarget(restored.snapshot)?.url).toBe('https://b.example/')
    expect(restored.canGoBack).toBe(true)
    expect(restored.back()?.target.url).toBe('https://a.example/')
  })

  it('builds an address-only checkpoint for the webview carrier', () => {
    const checkpoint = browserAddressCheckpoint(target('https://a.example/x'), 3)
    expect(checkpoint.entries).toHaveLength(1)
    expect(currentBrowserTarget(checkpoint)?.url).toBe('https://a.example/x')
    expect(checkpoint.navigation).toEqual({ status: 'known', revision: 3 })
  })
})
