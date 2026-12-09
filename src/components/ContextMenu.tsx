// Minimal custom context menu used by SessionList cards.
//
// `position: fixed` at the cursor on `contextmenu`, portalled to <body>. The
// parent owns visibility state (so it knows which session the menu targets);
// this component only handles the rendering, outside-click / Esc dismissal,
// and a small nudge to stay within the viewport. One-open-at-a-time
// enforcement lives in ../hooks/floating-surface-registry.

import { memo, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { motion, useIsPresent } from 'motion/react'
import { usePopoverMotion } from '../utils/transitions'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import type { FloatingDismissReason } from '../hooks/floating-surface-registry'
import { markPortaledSurface } from '../theme'
import { IconCheck } from './icons/ToolIcons'

/** Trailing disclosure glyph for submenu parent rows. */
function SubmenuArrow() {
  return <span className="ctx-menu-arrow" aria-hidden>▸</span>
}

export interface ContextMenuItem {
  /** Shown in the menu. Falsy = render a separator instead. */
  label?: string
  /** Optional leading glyph / icon. A string renders as a glyph; an
   *  element (e.g. an SVG icon component) renders inline. */
  icon?: React.ReactNode
  /** Inline style applied to the icon span (e.g. per-item colour). */
  iconStyle?: CSSProperties
  /** Secondary line under the label. Makes the row a two-line rich row. */
  description?: string
  /** Selection state for radio-style rows. Presence switches the row to
   *  `menuitemradio` + `aria-checked`; `true` draws the trailing check. */
  checked?: boolean
  onClick?: () => void
  /** Render in a "danger" style (red) — e.g. Delete. */
  danger?: boolean
  /** Disabled rows are visible but don't fire. */
  disabled?: boolean
  /**
   * Nested flyout rows. Renders the row as a submenu parent (▸ disclosure);
   * the flyout opens on hover or click INSIDE this menu's portal container —
   * a nested portal would register a second floating surface and the
   * one-open-at-a-time registry would close the parent menu on open. Only
   * one submenu is open at a time; Escape unwinds it before the menu.
   */
  children?: ContextMenuItem[]
}

/** One row shared by the top-level menu and flyouts so the rich-row markup
 *  cannot drift between them. */
function ContextMenuRow({
  item,
  descriptionId,
  role,
  trailing,
  onClick,
  onMouseEnter,
  ariaHasPopup,
  ariaExpanded,
  submenuOpen,
}: {
  item: ContextMenuItem
  descriptionId?: string
  role: 'menuitem' | 'menuitemradio'
  trailing?: React.ReactNode
  onClick: () => void
  onMouseEnter?: () => void
  ariaHasPopup?: 'menu'
  ariaExpanded?: boolean
  submenuOpen?: boolean
}): React.ReactElement {
  const rich = Boolean(item.description)
  return (
    <button
      className={`ctx-menu-item${rich ? ' ctx-menu-item-rich' : ''}${item.children?.length ? ' ctx-menu-parent' : ''}${item.danger ? ' danger' : ''}`}
      role={role}
      aria-checked={role === 'menuitemradio' ? Boolean(item.checked) : undefined}
      aria-describedby={item.description ? descriptionId : undefined}
      aria-haspopup={ariaHasPopup}
      aria-expanded={ariaExpanded}
      data-submenu-open={submenuOpen || undefined}
      disabled={item.disabled}
      onMouseEnter={onMouseEnter}
      onClick={onClick}
    >
      {item.icon && <span className="ctx-menu-icon" style={item.iconStyle} aria-hidden>{item.icon}</span>}
      <span className="ctx-menu-copy">
        <span className="ctx-menu-label">{item.label}</span>
        {item.description && (
          <span className="ctx-menu-description" id={descriptionId}>{item.description}</span>
        )}
      </span>
      {item.checked && <IconCheck className="ctx-menu-check" size={14} aria-hidden />}
      {trailing}
    </button>
  )
}

interface Props {
  /** Client-coordinate (event.clientX/Y) anchor point. */
  x: number
  y: number
  /** Place the menu below the anchor (default) or above it using the measured
   *  menu height. Composer-anchored menus use 'above'. */
  placement?: 'above' | 'below'
  /** Which edge of the menu `x` anchors. 'start' (default) puts the menu's
   *  left edge at x; 'end' puts its right edge there, for menu buttons that
   *  sit at the right end of a row. */
  align?: 'start' | 'end'
  items: ContextMenuItem[]
  onClose: (reason?: FloatingDismissReason) => void
  /** The control that opened the menu, when it ALSO toggles it closed.
   *  Passed through to useOutsideMouseDown so a press on the trigger is the
   *  toggle, not an outside press (see that hook's `triggerRef` docs). */
  triggerRef?: React.RefObject<Element | null>
  /** Move DOM focus to the first enabled item on open. Off by default:
   *  right-click menus must leave focus where it is (the composer's IME
   *  composition / selection would break otherwise). On for keyboard-owned
   *  menu buttons (CreateMenuButton). */
  autoFocus?: boolean
  /** What a non-primary outside press does. Default 'ignore' is the
   *  right-click-replacement policy (a `contextmenu` follows). Left-click-owned
   *  surfaces pass 'close' so a right-click doesn't stack a second menu. */
  nonPrimary?: 'close' | 'ignore'
}

export const ContextMenu = memo(function ContextMenu({
  x,
  y,
  placement = 'below',
  align = 'start',
  items,
  onClose,
  triggerRef,
  autoFocus = false,
  nonPrimary = 'ignore',
}: Props) {
  const isPresent = useIsPresent()
  const menuId = useId()
  const ref = useRef<HTMLDivElement>(null)
  // Measured position after layout — nudged inward if the menu would
  // otherwise overflow the viewport.
  const [pos, setPos] = useState<{ x: number; y: number }>({ x, y })
  // --- Submenu state ---------------------------------------------------------
  // One flyout at a time, keyed by the index into the COLLAPSED visible list
  // (the same array the rows render from). The ref mirrors the state because
  // the Escape path (onEscape below) and the row handlers must agree
  // synchronously — the state alone lags one commit behind hover switches.
  const [openSub, setOpenSub] = useState<number | null>(null)
  const openSubRef = useRef<number | null>(null)
  const [subPos, setSubPos] = useState<{ top: number; side: 'left' | 'right' }>({ top: 0, side: 'right' })
  const subRef = useRef<HTMLDivElement>(null)
  const setSubOpen = (index: number | null): void => {
    openSubRef.current = index
    setOpenSub(index)
  }
  // Under reduced motion, snap (duration:0) instead of fading — see
  // useMotionTransition.
  const { popover } = usePopoverMotion()
  // Labels and separator rows determine the measured menu dimensions. Track
  // their content rather than only items.length so above-placement stays
  // anchored when a same-length update adds/removes rows or changes wrapping.
  const itemsLayoutKey = items
    .map((item) => `${item.label ?? ''}\0${item.description ?? ''}\0${item.checked ?? ''}`)
    .join('\0')
  const { surfaceId } = useFloatingSurface({
    kind: 'menu',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    contextMenu: true,
    getContainer: () => ref.current,
    getTrigger: () => triggerRef?.current ?? null,
    onDismiss: onClose,
    // Escape unwinds an open flyout first (the menu stays); the registry
    // reads this callback through a ref, so the closure below is always live.
    onEscape: () => {
      if (openSubRef.current !== null) setSubOpen(null)
      else onClose()
    },
  })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // No accent to carry (nothing in .ctx-menu reads --accent), but the
    // wallpaper fill remap must still reach the hover/active rows.
    markPortaledSurface(el)
    const clampToViewport = () => {
      const rect = el.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const nx = align === 'end' ? x - rect.width : x
      const anchorY = placement === 'above' ? y - rect.height : y
      const ny = Math.min(anchorY, vh - rect.height - 4)
      setPos({ x: Math.max(4, Math.min(nx, vw - rect.width - 4)), y: Math.max(4, ny) })
    }
    clampToViewport()
    const observer = new ResizeObserver(clampToViewport)
    observer.observe(el)
    // Keyboard-owned menus (autoFocus) land on the first enabled row — the
    // menu is portaled to the end of <body>, so without an explicit move the
    // items sit outside the trigger's tab path. preventScroll so a clamp that
    // still overflows can't drag the document (the menu itself is nudged by
    // setPos above). Right-click menus leave focus alone (IME / selection).
    if (autoFocus) {
      el.querySelector<HTMLButtonElement>('.ctx-menu-item:not(:disabled)')
        ?.focus({ preventScroll: true })
    }
    return () => observer.disconnect()
  }, [x, y, placement, align, itemsLayoutKey, autoFocus])

  // Flyout placement, measured after the submenu mounts: vertically aligned
  // to the parent row (clamped to the viewport), opening to the menu's right
  // and flipping to its left when that would overflow. Coordinates are
  // relative to the menu container — the submenu is an absolutely-positioned
  // child of the fixed-position portal, so the container IS its origin.
  useLayoutEffect(() => {
    if (openSub === null) return
    const container = ref.current
    const sub = subRef.current
    // The parent row is found by its open-marker attribute, not a ref: the
    // rows render from the same pass that sets openSub, and the
    // react-compiler lint rightly rejects ref access during render.
    const row = container?.querySelector<HTMLButtonElement>('.ctx-menu-parent[data-submenu-open="true"]')
    if (!row || !container || !sub) return
    const menuRect = container.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const subRect = sub.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    let top = rowRect.top - menuRect.top
    if (menuRect.top + top + subRect.height > vh - 4) {
      top = Math.max(0, vh - 4 - subRect.height - menuRect.top)
    }
    const fitsRight = menuRect.left + menuRect.width + subRect.width <= vw - 4
    setSubPos({ top, side: fitsRight ? 'right' : 'left' })
  }, [openSub])

  // Default 'ignore': right-click (button 2) must NOT close a right-click
  // menu — the browser fires `contextmenu` next, which the owning component
  // uses to open a replacement menu, and closing on mousedown would be a
  // visible close→reopen flash. Left-click-owned surfaces pass 'close' so a
  // right-click outside doesn't stack a second menu on top.
  //
  // `mousedown` beats `click` — feels snappier and avoids swallowing a
  // subsequent click on another interactive element (the hook's default).
  useOutsideMouseDown({ ref, onClose, triggerRef, surfaceId, nonPrimary })

  // Collapse consecutive separators and trim leading/trailing ones. Callers
  // build the item list from conditional spreads, so a separator can end up
  // adjacent to another (or at an edge) when the items between them are
  // absent — dropping those here keeps every caller's separator placement
  // simple without each one having to track its neighbours. `openSub` indexes
  // THIS array (rows and the flyout both render from it).
  const visible: ContextMenuItem[] = []
  for (const item of items) {
    const isSep = !item.label
    if (isSep) {
      const last = visible[visible.length - 1]
      // Skip leading separators and consecutive separators.
      if (visible.length === 0 || !last.label) continue
    }
    visible.push(item)
  }
  if (visible.length > 0 && !visible[visible.length - 1].label) visible.pop()
  const richMenu = visible.some((item) => item.description || item.checked !== undefined)

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(event.key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.ctx-menu-item:not(:disabled)'))
    if (buttons.length === 0) return
    event.preventDefault()
    const active = document.activeElement
    const index = buttons.indexOf(active as HTMLButtonElement)
    let next = index
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = buttons.length - 1
    else if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % buttons.length
    else if (event.key === 'ArrowUp') next = index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length
    else if (event.key === 'Tab') {
      const direction = event.shiftKey ? -1 : 1
      next = index < 0
        ? (direction === 1 ? 0 : buttons.length - 1)
        : (index + direction + buttons.length) % buttons.length
    }
    buttons[next]?.focus()
  }

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
        <motion.div
      ref={ref}
      className={`ctx-menu ctx-menu-shell${richMenu ? ' ctx-menu-rich' : ''}`}
      style={{ left: pos.x, top: pos.y }}
      role="menu"
      aria-orientation="vertical"
      onKeyDown={onMenuKeyDown}
      // Pop in/out from the anchor (top-left origin set on .ctx-menu in CSS)
      // — mirrors the old ctx-menu-in/ctx-menu-out keyframes: scale 0.98 +
      // small vertical nudge. pointerEvents:'none' on exit replaces the old
      // [data-state="closing"]{pointer-events:none} rule so the fading menu
      // can't be clicked. Exit only fires under AnimatePresence (ChatPanel);
      // other callers mount/unmount instantly with just the entrance.
      initial={popover.initial}
      animate={popover.animate}
      exit={popover.exit}
      // Stop mousedown so the outside-click listener above (which is on
      // window) doesn't fire when the user clicks the menu itself.
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="ctx-menu-items">
        {visible.map((item, i) => {
          if (!item.label) return <div key={`sep-${i}`} className="ctx-menu-sep" role="separator" />
          if (item.children && item.children.length > 0) {
            return (
              <ContextMenuRow
                key={`${i}-${item.label}`}
                item={item}
                descriptionId={`${menuId}-desc-${i}`}
                role="menuitem"
                ariaHasPopup="menu"
                ariaExpanded={openSub === i}
                submenuOpen={openSub === i}
                onMouseEnter={() => setSubOpen(i)}
                onClick={() => {
                  if (item.disabled) return
                  setSubOpen(openSub === i ? null : i)
                }}
                trailing={<SubmenuArrow />}
              />
            )
          }
          return (
            <ContextMenuRow
              key={`${i}-${item.label}`}
              item={item}
              descriptionId={`${menuId}-desc-${i}`}
              role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
              onMouseEnter={() => setSubOpen(null)}
              onClick={() => {
                if (item.disabled) return
                item.onClick?.()
                onClose()
              }}
            />
          )
        })}
      </div>
      {(() => {
        const parent = openSub !== null ? visible[openSub] : null
        if (parent === null || !parent.children || parent.children.length === 0) return null
        return (
          <div
            ref={subRef}
            className="ctx-menu ctx-submenu"
            role="menu"
            aria-label={parent.label}
            style={{ top: subPos.top, ...(subPos.side === 'right' ? { left: '100%' } : { right: '100%' }) }}
          >
            {parent.children.map((child, ci) =>
              child.label ? (
                <ContextMenuRow
                  key={`${ci}-${child.label}`}
                  item={child}
                  descriptionId={`${menuId}-sub-${openSub}-desc-${ci}`}
                  role={child.checked === undefined ? 'menuitem' : 'menuitemradio'}
                  onClick={() => {
                    if (child.disabled) return
                    child.onClick?.()
                    onClose()
                  }}
                />
              ) : (
                <div key={`sub-sep-${ci}`} className="ctx-menu-sep" role="separator" />
              ),
            )}
          </div>
        )
      })()}
        </motion.div>,
        // Portal to <body>: `pos` above is in VIEWPORT coordinates, and any
        // ancestor carrying filter / transform / backdrop-filter would take over as
        // this element's containing block instead. Canonical statement: the
        // body.has-bg note in layout.css. Pinned by ContextMenu.test.tsx.
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
})
