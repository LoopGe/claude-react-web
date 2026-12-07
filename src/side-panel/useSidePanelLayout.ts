// Global (not per-session) side-panel chrome state: open/closed and width.
// Per-session content — which tabs are open, which is active — lives in the
// resource pane store (`crw.resource-pane.v1.<sessionId>`).

import { useCallback, useRef } from 'react'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { useDragResize } from '../hooks/useDragResize'
import { clamp } from '../utils/clamp'

export const SIDE_PANEL_OPEN_KEY = 'crw.side-panel.open'
export const SIDE_PANEL_WIDTH_KEY = 'crw.side-panel.width'
export const SIDE_PANEL_MIN_WIDTH = 280
export const SIDE_PANEL_MAX_WIDTH = 720
export const SIDE_PANEL_DEFAULT_WIDTH = 400
const KEYBOARD_STEP = 24

export function clampSidePanelWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANEL_DEFAULT_WIDTH
  return clamp(Math.round(width), SIDE_PANEL_MIN_WIDTH, SIDE_PANEL_MAX_WIDTH)
}

export function useSidePanelLayout() {
  const [open, setOpen] = useLocalStorage<boolean>(SIDE_PANEL_OPEN_KEY, true)
  const [rawWidth, setRawWidth] = useLocalStorage<number>(SIDE_PANEL_WIDTH_KEY, SIDE_PANEL_DEFAULT_WIDTH)
  const width = clampSidePanelWidth(rawWidth)

  // The handle sits on the panel's LEFT edge, so dragging left (negative
  // delta) widens the panel. The start width is captured on the first move.
  const startWidthRef = useRef<number | null>(null)
  const widthRef = useRef(width)
  // eslint-disable-next-line react-hooks/refs -- intentional render-time ref sync (the drag/keyboard handlers read the latest width)
  widthRef.current = width
  const resize = useDragResize((delta) => {
    if (startWidthRef.current === null) startWidthRef.current = widthRef.current
    setRawWidth(clampSidePanelWidth(startWidthRef.current - delta))
  })
  const startResize = useCallback(
    (e: React.MouseEvent) => {
      startWidthRef.current = null
      resize.startDrag(e)
    },
    [resize],
  )

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      const delta = e.key === 'ArrowLeft' ? KEYBOARD_STEP : -KEYBOARD_STEP
      setRawWidth(clampSidePanelWidth(widthRef.current + delta))
    },
    [setRawWidth],
  )

  const resetWidth = useCallback(() => setRawWidth(SIDE_PANEL_DEFAULT_WIDTH), [setRawWidth])

  return { open, setOpen, width, dragging: resize.dragging, startResize, onResizeKeyDown, resetWidth }
}
