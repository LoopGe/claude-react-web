import { useLayoutEffect, useRef, type RefObject } from 'react'
import { TRANSCRIPT_SNAP_BOTTOM_EVENT } from '../components/panel-transition'

export interface AppShowToBottomProps {
  bodyRef: RefObject<HTMLDivElement | null>
  openIds: readonly string[]
}

/** A session entering the open view always starts at the live bottom.
 *
 *  Panels stay mounted in the keep-alive cache, but React reorders the keyed
 *  PanelSlots when the open id changes and Chromium discards a moved
 *  scroller's offset — a re-shown panel would otherwise paint at the top.
 *  The transcript owns every scroll write, so this effect only dispatches on
 *  the entering panel's scroller; the transcript pins synchronously in its
 *  own lifecycle (before paint). A session that was never mounted starts at
 *  the bottom through the transcript's initial follow, so it needs no event.
 */
export function useAppShowToBottom({ bodyRef, openIds }: AppShowToBottomProps): void {
  const prevOpenIdsRef = useRef<readonly string[]>([])
  useLayoutEffect(() => {
    const previous = new Set(prevOpenIdsRef.current)
    prevOpenIdsRef.current = openIds
    const bodyEl = bodyRef.current
    if (!bodyEl) return
    for (const id of openIds) {
      if (previous.has(id)) continue
      const panel = bodyEl.querySelector<HTMLElement>(`[data-panel-id="${id}"]`)
      const scroller = panel?.querySelector<HTMLElement>(
        '.chat-messages-wrap:not([data-static-transcript]) .chat-virtuoso-scroller',
      )
      // Collapsed scrollers clamp writes to zero, and an active seek owns its
      // target.
      if (!scroller || scroller.clientHeight === 0 || scroller.hasAttribute('data-crw-seek-active')) continue
      scroller.dispatchEvent(new CustomEvent(TRANSCRIPT_SNAP_BOTTOM_EVENT))
    }
  }, [openIds, bodyRef])
}
