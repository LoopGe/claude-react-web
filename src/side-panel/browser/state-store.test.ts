import { describe, expect, it } from 'vitest'
import type { BrowserNavState } from './navigation'
import { browserAddressCheckpoint } from './navigation'
import {
  BROWSER_TABS_STORAGE_KEY,
  forgetBrowserTabState,
  loadBrowserTabState,
  saveBrowserTabState,
  type StorageLike,
} from './state-store'

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  }
}

const checkpoint: BrowserNavState = browserAddressCheckpoint(
  { kind: 'https', url: 'https://example.com/', title: 'example.com' },
  1,
)

describe('browser tab state persistence', () => {
  it('round-trips a navigation record per tab', () => {
    const storage = memoryStorage()
    saveBrowserTabState('tab-1', checkpoint, storage)
    saveBrowserTabState('tab-2', { ...checkpoint, index: 0 }, storage)
    expect(loadBrowserTabState('tab-1', storage)).toEqual(checkpoint)
    expect(loadBrowserTabState('tab-2', storage)).toEqual({ ...checkpoint, index: 0 })
  })

  it('returns undefined for a missing tab and for corrupt payloads', () => {
    const storage = memoryStorage()
    expect(loadBrowserTabState('tab-1', storage)).toBeUndefined()
    storage.setItem(BROWSER_TABS_STORAGE_KEY, 'not json')
    expect(loadBrowserTabState('tab-1', storage)).toBeUndefined()
    // A record whose entry fails validation is dropped, the map survives.
    storage.setItem(
      BROWSER_TABS_STORAGE_KEY,
      JSON.stringify({ good: checkpoint, bad: { entries: [{ kind: 'file', url: 'x', title: 'x' }], index: 0, navigation: { status: 'empty' } } }),
    )
    expect(loadBrowserTabState('bad', storage)).toBeUndefined()
    expect(loadBrowserTabState('good', storage)).toEqual(checkpoint)
  })

  it('rejects an out-of-range index and an unknown status', () => {
    const storage = memoryStorage()
    storage.setItem(
      BROWSER_TABS_STORAGE_KEY,
      JSON.stringify({
        index: { ...checkpoint, index: 5 },
        status: { ...checkpoint, navigation: { status: 'sideways', revision: 1 } },
        revision: { ...checkpoint, navigation: { status: 'known', revision: -2 } },
      }),
    )
    expect(loadBrowserTabState('index', storage)).toBeUndefined()
    expect(loadBrowserTabState('status', storage)).toBeUndefined()
    expect(loadBrowserTabState('revision', storage)).toBeUndefined()
  })

  it('forgets one tab and removes the key when the map empties', () => {
    const storage = memoryStorage()
    saveBrowserTabState('tab-1', checkpoint, storage)
    saveBrowserTabState('tab-2', checkpoint, storage)
    forgetBrowserTabState('tab-1', storage)
    expect(loadBrowserTabState('tab-1', storage)).toBeUndefined()
    expect(loadBrowserTabState('tab-2', storage)).toEqual(checkpoint)
    forgetBrowserTabState('tab-2', storage)
    expect(storage.data.has(BROWSER_TABS_STORAGE_KEY)).toBe(false)
  })

  it('survives a storage that throws on write (quota / disabled)', () => {
    const storage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {
        throw new Error('quota')
      },
    }
    expect(() => saveBrowserTabState('tab-1', checkpoint, storage)).not.toThrow()
    expect(() => forgetBrowserTabState('tab-1', storage)).not.toThrow()
  })
})
