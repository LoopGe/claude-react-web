// Ghost ⋯ trigger + portalled row menu shared by every Plugin Center row.
// Owns the trigger ref, anchor and focus-return policy so the installed list
// and the marketplace list cannot drift apart. Item clicks close the menu
// before running the action.
import { useCallback, useRef, useState } from 'react'
import type { FloatingDismissReason } from '../../hooks/floating-surface-registry'
import { ContextMenu, type ContextMenuItem } from '../ContextMenu'
import { HoverHint } from '../HoverHint'
import { IconMore } from '../icons/ToolIcons'

export function RowMenu({
  label,
  items,
  disabled = false,
}: {
  label: string
  items: ContextMenuItem[]
  disabled?: boolean
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)

  const close = useCallback((reason?: FloatingDismissReason) => {
    setAnchor(null)
    // Policy/layout dismissal must not steal focus. Only a user dismissal
    // inside the menu flow returns focus to the trigger.
    if (reason) return
    const active = document.activeElement
    const inMenuFlow =
      triggerRef.current?.contains(active) ||
      (active instanceof Element && active.closest('[role="menu"]'))
    if (inMenuFlow) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  const menuItems = items.map((item) => ({
    ...item,
    onClick: item.onClick
      ? () => {
          close()
          item.onClick?.()
        }
      : undefined,
  }))

  return (
    <>
      <HoverHint label={label}>
        <button
          type="button"
          ref={triggerRef}
          className="icon-btn"
          disabled={disabled}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={anchor != null}
          onClick={(event) => {
            if (anchor) {
              close()
              return
            }
            const rect = event.currentTarget.getBoundingClientRect()
            setAnchor({ x: rect.right, y: rect.bottom + 4 })
          }}
        >
          <IconMore size={16} />
        </button>
      </HoverHint>
      {anchor && (
        <ContextMenu
          x={anchor.x}
          y={anchor.y}
          align="end"
          items={menuItems}
          onClose={close}
          triggerRef={triggerRef}
          autoFocus
          nonPrimary="close"
        />
      )}
    </>
  )
}
