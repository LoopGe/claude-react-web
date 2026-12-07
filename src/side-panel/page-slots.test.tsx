import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { closeSidePage, isChatOwnedPage, registerPageSlot, usePageSlot } from './page-slots'
import { ResourcePaneStore } from '../resources/tab-store'
import { pageResource } from '../../shared/resource-address'

describe('page slots', () => {
  it('exposes a registered slot to enabled readers only', () => {
    const el = document.createElement('div')
    const enabled = renderHook(() => usePageSlot('settings', true))
    const disabled = renderHook(() => usePageSlot('settings', false))
    expect(enabled.result.current).toBeNull()
    act(() => registerPageSlot('settings', el))
    expect(enabled.result.current).toBe(el)
    expect(disabled.result.current).toBeNull()
    act(() => registerPageSlot('settings', null))
    expect(enabled.result.current).toBeNull()
  })

  it('classifies chat-owned pages', () => {
    expect(isChatOwnedPage('settings')).toBe(true)
    expect(isChatOwnedPage('overview')).toBe(false)
    expect(isChatOwnedPage(null)).toBe(false)
  })

  it('closes the page tab for one session', () => {
    const store = new ResourcePaneStore({ storage: null })
    store.open('s1', pageResource('tasks'))
    store.open('s2', pageResource('tasks'))
    closeSidePage(store, 's1', 'tasks')
    expect(store.getState('s1').tabs).toEqual([])
    expect(store.getState('s2').tabs).toHaveLength(1)
  })
})
