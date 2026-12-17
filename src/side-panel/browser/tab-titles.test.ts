import { describe, expect, it } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { forgetBrowserTabTitle, setBrowserTabTitle, useBrowserTabTitle } from './tab-titles'

describe('browser tab titles', () => {
  it('publishes, trims, clears and forgets per-address titles', () => {
    const { result } = renderHook(() => useBrowserTabTitle('crw-resource://browser/s/a'))
    expect(result.current).toBeNull()
    act(() => setBrowserTabTitle('crw-resource://browser/s/a', '  Example  '))
    expect(result.current).toBe('Example')
    act(() => setBrowserTabTitle('crw-resource://browser/s/a', ''))
    expect(result.current).toBeNull()
    act(() => setBrowserTabTitle('crw-resource://browser/s/a', 'Again'))
    expect(result.current).toBe('Again')
    act(() => forgetBrowserTabTitle('crw-resource://browser/s/a'))
    expect(result.current).toBeNull()
  })

  it('keeps tabs independent', () => {
    const a = renderHook(() => useBrowserTabTitle('crw-resource://browser/s/a'))
    const b = renderHook(() => useBrowserTabTitle('crw-resource://browser/s/b'))
    act(() => setBrowserTabTitle('crw-resource://browser/s/a', 'Only A'))
    expect(a.result.current).toBe('Only A')
    expect(b.result.current).toBeNull()
    act(() => forgetBrowserTabTitle('crw-resource://browser/s/a'))
  })
})
