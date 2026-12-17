import { describe, expect, it } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { forgetBrowserTabTitle, setBrowserTabTitle, useBrowserTabTitles } from './tab-titles'

describe('browser tab titles', () => {
  it('publishes, trims, clears and forgets per-address titles', () => {
    const { result } = renderHook(() => useBrowserTabTitles())
    const address = 'crw-resource://browser/s/a'
    expect(result.current.get(address)).toBeUndefined()
    act(() => setBrowserTabTitle(address, '  Example  '))
    expect(result.current.get(address)).toBe('Example')
    act(() => setBrowserTabTitle(address, ''))
    expect(result.current.get(address)).toBeUndefined()
    act(() => setBrowserTabTitle(address, 'Again'))
    expect(result.current.get(address)).toBe('Again')
    act(() => forgetBrowserTabTitle(address))
    expect(result.current.get(address)).toBeUndefined()
  })

  it('keeps tabs independent and hands out a fresh snapshot per change', () => {
    const { result } = renderHook(() => useBrowserTabTitles())
    const before = result.current
    act(() => setBrowserTabTitle('crw-resource://browser/s/a', 'Only A'))
    expect(result.current).not.toBe(before)
    expect(result.current.get('crw-resource://browser/s/a')).toBe('Only A')
    expect(result.current.get('crw-resource://browser/s/b')).toBeUndefined()
    // A no-op write keeps the snapshot identity.
    const after = result.current
    act(() => setBrowserTabTitle('crw-resource://browser/s/a', 'Only A'))
    expect(result.current).toBe(after)
    act(() => forgetBrowserTabTitle('crw-resource://browser/s/a'))
  })
})
