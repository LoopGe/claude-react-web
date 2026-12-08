import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  CHAT_MIN_WIDTH,
  SIDE_PANEL_DEFAULT_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
  SIDE_PANEL_WIDTH_KEY,
  fitSidePanelWidth,
  useSidePanelLayout,
} from './useSidePanelLayout'

describe('fitSidePanelWidth', () => {
  it('keeps the conversation at its minimum and never goes below the panel minimum', () => {
    expect(fitSidePanelWidth(600, null)).toBe(600)
    expect(fitSidePanelWidth(600, 1400)).toBe(600)
    expect(fitSidePanelWidth(600, 900)).toBe(900 - CHAT_MIN_WIDTH)
    expect(fitSidePanelWidth(600, 500)).toBe(SIDE_PANEL_MIN_WIDTH)
  })
})

describe('useSidePanelLayout width', () => {
  it('keeps one stored width, resized from the drawn width and reset to the default', () => {
    window.localStorage.clear()
    window.localStorage.setItem(SIDE_PANEL_WIDTH_KEY, JSON.stringify(450))
    const { result } = renderHook(() => useSidePanelLayout())
    expect(result.current.width).toBe(450)

    const keyDown = (key: string) => ({ key, preventDefault() {} }) as unknown as React.KeyboardEvent
    // Starts from the drawn width (here narrower than the stored 450).
    act(() => result.current.onResizeKeyDown(keyDown('ArrowLeft'), 420))
    expect(result.current.width).toBe(444)
    expect(JSON.parse(window.localStorage.getItem(SIDE_PANEL_WIDTH_KEY)!)).toBe(444)

    act(() => result.current.resetWidth())
    expect(result.current.width).toBe(SIDE_PANEL_DEFAULT_WIDTH)
  })
})
