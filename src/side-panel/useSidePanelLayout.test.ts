import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  CHAT_MIN_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  SIDE_PANEL_WIDTHS_KEY,
  SIDE_PANEL_WIDTH_KEY,
  defaultWidthFor,
  fitSidePanelWidth,
  sidePanelWidthGroup,
  useSidePanelLayout,
} from './useSidePanelLayout'
import { fileResource, pageResource, uploadResource } from '../../shared/resource-address'

const tab = (address: string) => ({ kind: address.split('/')[2], address })

describe('sidePanelWidthGroup', () => {
  it('maps tabs to width groups', () => {
    expect(sidePanelWidthGroup(undefined)).toBe('default')
    expect(sidePanelWidthGroup(tab(fileResource('s1', '/repo/a.ts')))).toBe('preview')
    expect(sidePanelWidthGroup(tab(uploadResource({ id: 'u', name: 'a.pdf', size: 1 })))).toBe('preview')
    expect(sidePanelWidthGroup(tab(pageResource('git')))).toBe('git')
    expect(sidePanelWidthGroup(tab(pageResource('files')))).toBe('files')
    expect(sidePanelWidthGroup(tab(pageResource('settings')))).toBe('settings')
    expect(sidePanelWidthGroup(tab(pageResource('overview')))).toBe('default')
    expect(sidePanelWidthGroup(tab(pageResource('tasks')))).toBe('default')
  })
})

describe('fitSidePanelWidth', () => {
  it('keeps the conversation at its minimum and never goes below the panel minimum', () => {
    expect(fitSidePanelWidth(600, null)).toBe(600)
    expect(fitSidePanelWidth(600, 1400)).toBe(600)
    expect(fitSidePanelWidth(600, 900)).toBe(900 - CHAT_MIN_WIDTH)
    expect(fitSidePanelWidth(600, 500)).toBe(SIDE_PANEL_MIN_WIDTH)
  })
})

describe('useSidePanelLayout widths', () => {
  it('keeps a separate width per group; the default group uses the original key', () => {
    window.localStorage.clear()
    window.localStorage.setItem(SIDE_PANEL_WIDTH_KEY, JSON.stringify(450))
    const { result } = renderHook(() => useSidePanelLayout())
    expect(result.current.widthFor('default')).toBe(450)
    expect(result.current.widthFor('preview')).toBe(defaultWidthFor('preview'))

    const keyDown = (key: string) => ({ key, preventDefault() {} }) as unknown as React.KeyboardEvent
    act(() => result.current.onResizeKeyDown(keyDown('ArrowLeft'), 'preview', 560))
    expect(result.current.widthFor('preview')).toBe(584)
    expect(result.current.widthFor('default')).toBe(450)
    expect(JSON.parse(window.localStorage.getItem(SIDE_PANEL_WIDTHS_KEY)!)).toEqual({ preview: 584 })

    act(() => result.current.resetWidth('preview'))
    expect(result.current.widthFor('preview')).toBe(defaultWidthFor('preview'))
  })

  it('ignores a malformed widths map', () => {
    window.localStorage.clear()
    window.localStorage.setItem(SIDE_PANEL_WIDTHS_KEY, JSON.stringify({ preview: 'wide' }))
    const { result } = renderHook(() => useSidePanelLayout())
    expect(result.current.widthFor('preview')).toBe(defaultWidthFor('preview'))
  })
})
