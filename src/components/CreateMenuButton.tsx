// Create-menu button for the sidebar, SessionNavStrip and DesktopTitlebarTabs.
// The ordinary flow opens New session… / New group…; a caller that wires
// onNewDefaultSession also gets an immediate New Session (Default) row (all
// three surfaces do). Owns its open-state + ContextMenu; the caller supplies
// the actions and prompt host.
//
// The trigger TOGGLES the menu: ContextMenu gets `triggerRef` so a press on
// the + is not treated as an outside press (see useOutsideMouseDown), and
// the click that follows flips the open state closed.

import { useCallback, useMemo, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'
import { ContextMenu } from './ContextMenu'
import { buildCreateMenuItems } from './createMenuItems'
import { useMergedRef } from '../utils/mergedRef'
import type { FloatingDismissReason } from '../hooks/floating-surface-registry'
import type { PromptRequest } from '../hooks/useDialogHosts'
import { useT } from '../i18n/useT'

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'children'> {
  onNewSession: () => void
  onNewDefaultSession?: () => void
  onCreateGroup: (name: string) => void
  /** Opens the New-group prompt (DialogHosts' askPrompt). Deliberately the
   *  stable callback, not the whole hosts object — dialog open/close/busy
   *  flips that identity and would re-render every header tab. */
  askPrompt: (config: PromptRequest) => void
  /** Park both New session rows (see buildCreateMenuItems). */
  newSessionDisabled?: boolean
  /** The + glyph (or any button content). */
  children?: ReactNode
  /** React 19 ref-as-prop, forwarded to the trigger button. Callers that
   *  wrap the button in HoverHint (which clones a ref onto its child) need
   *  this for popover anchoring; the header surfaces don't. Must be a
   *  stable ref (useRef object or stable callback) — it flows through
   *  useMergedRef's first-render closure, so a re-created inline callback
   *  ref would silently stop being invoked after the first render. */
  ref?: Ref<HTMLButtonElement>
}

export function CreateMenuButton({
  onNewSession,
  onNewDefaultSession,
  onCreateGroup,
  askPrompt,
  newSessionDisabled,
  children,
  ref: externalRef,
  ...buttonProps
}: Props) {
  const t = useT('nav')
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  // Both refs are stable across renders (useRef objects), so useMergedRef's
  // first-render closure is safe — see its jsdoc.
  const mergedTriggerRef = useMergedRef(triggerRef, externalRef)

  const items = useMemo(
    () => buildCreateMenuItems({ t, onNewSession, onNewDefaultSession, onCreateGroup, askPrompt, newSessionDisabled }),
    [t, onNewSession, onNewDefaultSession, onCreateGroup, askPrompt, newSessionDisabled],
  )
  const close = useCallback((reason?: FloatingDismissReason) => {
    setAnchor(null)
    // Policy/layout dismissal must not steal focus. Only a user dismissal
    // inside the menu flow returns focus to the trigger.
    if (reason) return
    // WAI-ARIA menu button: a USER dismissal returns focus to the trigger so
    // the next Tab continues from the +, not from the top of the document.
    // Only when the menu (or trigger) holds focus — a programmatic dismiss
    // (closeAllContextMenus from a sidebar layout shift) must not steal focus
    // from whatever control the user is on (e.g. the resizer mid
    // keyboard-resize).
    const active = document.activeElement
    const inMenuFlow =
      triggerRef.current?.contains(active) || (active instanceof Element && active.closest('[role="menu"]'))
    if (inMenuFlow) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  return (
    <>
      <button
        ref={mergedTriggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={anchor != null}
        {...buttonProps}
        onClick={(e) => {
          if (anchor) {
            close()
            return
          }
          const rect = e.currentTarget.getBoundingClientRect()
          setAnchor({ x: rect.left, y: rect.bottom + 4 })
        }}
      >
        {children}
      </button>
      {anchor && (
        <ContextMenu
          x={anchor.x}
          y={anchor.y}
          items={items}
          onClose={close}
          triggerRef={triggerRef}
          autoFocus
          nonPrimary="close"
        />
      )}
    </>
  )
}
