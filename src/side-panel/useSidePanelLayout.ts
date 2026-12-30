// Global (not per-session) side-panel chrome state: open/closed and width.
// Every page shares ONE width (the panel does not resize when the user
// switches tabs). Per-session content — which tabs are open, which is
// active — lives in the resource pane store (`crw.resource-pane.v1.<sessionId>`).

import { useCallback, useRef } from 'react'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { useDragResize } from '../hooks/useDragResize'
import { clamp } from '../utils/clamp'
import { SIDE_PANEL_OPEN_KEY, SIDE_PANEL_WIDTH_KEY } from '../storage/registry'

export { SIDE_PANEL_OPEN_KEY, SIDE_PANEL_WIDTH_KEY }
export const SIDE_PANEL_MIN_WIDTH = 280
export const SIDE_PANEL_MAX_WIDTH = 720
export const SIDE_PANEL_DEFAULT_WIDTH = 400
/** The conversation keeps at least this much room beside a docked panel. */
export const CHAT_MIN_WIDTH = 400
const KEYBOARD_STEP = 24

export function clampSidePanelWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANEL_DEFAULT_WIDTH
  return clamp(Math.round(width), SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_MAX_WIDTH)
}

/** The width actually drawn: the stored width, shrunk so the conversation
 *  keeps `CHAT_MIN_WIDTH` in a row of `rowWidth` px (never below the panel
 *  minimum). Unknown row width → the stored width. */
export function fitSidePanelWidth(width: number, rowWidth: number | null): number {
  if (rowWidth == null || !Number.isFinite(rowWidth) || rowWidth <= 0) return width
  return Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(width, rowWidth - CHAT_MIN_WIDTH))
}

export function useSidePanelLayout() {
  const [open, setOpen] = useLocalStorage<boolean>(SIDE_PANEL_OPEN_KEY, true)
  const [rawWidth, setRawWidth] = useLocalStorage<number>(SIDE_PANEL_WIDTH_KEY, SIDE_PANEL_DEFAULT_WIDTH)
  const width = clampSidePanelWidth(rawWidth)

  // The handle sits on the panel's LEFT edge, so dragging left (negative
  // delta) widens the panel. The start is the DRAWN width (which may be
  // narrower than the stored one), captured at drag start.
  const startWidthRef = useRef<number | null>(null)
  const resize = useDragResize((delta) => {
    if (startWidthRef.current !== null) setRawWidth(clampSidePanelWidth(startWidthRef.current - delta))
  })
  const startResize = useCallback(
    (e: React.MouseEvent, drawnWidth: number) => {
      startWidthRef.current = drawnWidth
      resize.startDrag(e)
    },
    [resize],
  )

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent, drawnWidth: number) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      const delta = e.key === 'ArrowLeft' ? KEYBOARD_STEP : -KEYBOARD_STEP
      setRawWidth(clampSidePanelWidth(drawnWidth + delta))
    },
    [setRawWidth],
  )

  const resetWidth = useCallback(() => setRawWidth(SIDE_PANEL_DEFAULT_WIDTH), [setRawWidth])

  // The terminal is a side-panel page (`crw-resource://page/terminal`), not
  // a lower pane, so there is no terminal open/height state here.

  return {
    open,
    setOpen,
    width,
    dragging: resize.dragging,
    startResize,
    onResizeKeyDown,
    resetWidth,
  }
}
