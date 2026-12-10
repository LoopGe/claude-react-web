import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/**
 * Keeps a decorative lens aligned with the active item inside a horizontally
 * scrolling strip (session nav, desktop titlebar, side-panel tabs).
 *
 * The container is the lens's positioned ancestor; the active item is found
 * by `activeSelector`, so callers do not have to thread refs through sortable
 * wrappers or tab components. Placement reads offset* (content coordinates),
 * so the lens rides the strip's own scroll instead of chasing the viewport.
 *
 * `insetX` / `insetY` pull the lens inside the active box; a strip whose tabs
 * fill their row (the side panel's 40px tabs) needs that breathing room or the
 * lens reads as a bubble pressed against the row's rules.
 *
 * `ready` gates the CSS transition: the first placement must land without
 * animating from 0×0. The layout effect re-places every render because tab
 * churn (a status dot appearing, a rename, a badge) can resize the active tab
 * without resizing its container; the observers cover pure geometry changes.
 */
export function useSlidingLens<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  activeSelector: string,
  insetX = 0,
  insetY = 0,
) {
  const lensRef = useRef<HTMLSpanElement | null>(null)
  const [ready, setReady] = useState(false)

  const place = useCallback(() => {
    const container = containerRef.current
    const lens = lensRef.current
    if (!container || !lens) return
    const active = container.querySelector<HTMLElement>(activeSelector)
    if (!active) {
      lens.style.opacity = '0'
      return
    }
    const width = active.offsetWidth - insetX * 2
    const height = active.offsetHeight - insetY * 2
    if (width <= 0 || height <= 0) {
      lens.style.opacity = '0'
      return
    }
    lens.style.left = `${active.offsetLeft + insetX}px`
    lens.style.top = `${active.offsetTop + insetY}px`
    lens.style.width = `${width}px`
    lens.style.height = `${height}px`
    lens.style.opacity = '1'
    setReady(true)
  }, [activeSelector, containerRef, insetX, insetY])

  // No dep array on purpose: this is a measurement pass, not a side effect
  // keyed to a value. The browser runs it after the DOM commits and before
  // paint, so a tab switch moves the lens in the same frame as the active
  // class.
  useLayoutEffect(() => {
    place()
  })

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null
    ro?.observe(container)
    window.addEventListener('resize', place)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', place)
    }
    // `ready` flips once the first placement lands; a container that mounts
    // later (a conditionally rendered strip) is observed on that rerun.
  }, [containerRef, place, ready])

  return { lensRef, ready }
}