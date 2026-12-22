import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { PORTAL_MARKER } from '../theme'
import { motion, useIsPresent } from 'motion/react'
import { useExitPresence } from '../hooks/useExitPresence'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useOverlayMotion } from '../utils/transitions'

/**
 * Unified overlay primitive.
 *
 * The codebase had a dozen near-identical overlay/dialog implementations, each
 * hand-writing the same chrome with slightly different Escape handling (five
 * distinct patterns), backdrop-click guards, focus traps, exit animations and
 * inert flags — the breeding ground for the P0 nesting bugs. This component is
 * the single owner of those behaviors:
 *
 *   - Escape via the unified floating-surface registry (one Esc closes only the top
 *     overlay — "most recently opened wins")
 *   - backdrop mousedown-to-close with a `e.target === e.currentTarget` guard
 *     (only direct clicks on the backdrop, not bubbled clicks from the card)
 *   - focus trap via useFocusTrap, restoring focus on close
 *   - enter/exit animation via `data-state` + useExitPresence (css mode) or
 *     motion.div + useOverlayMotion (motion mode, exit owned by the caller's
 *     AnimatePresence)
 *   - optional `inert` on the closing overlay (not the background)
 *
 * CSS contract: it renders `backdrop > card` with the card as a DIRECT CHILD
 * and NO wrapper element. ~40 selectors across the stylesheets depend on this
 * direct-child relationship (enter/exit keyframes, glass surfaces, the
 * `:has(> .global-settings-modal)` mobile rule), so inserting a wrapper would
 * silently break them. The variant map uses ONLY existing class names — zero
 * CSS additions. `renderCard={false}` (settings/git/tasks/lightbox) renders
 * `backdrop > children`, where the child IS the card (the panel's root element
 * carries the card class), preserving the same contract.
 *
 * SubagentOverlay and WorkflowOverlay do NOT route through <Overlay> — they
 * hand-roll their markup because their scrim (background + backdrop-filter)
 * has to be a SEPARATE child so it isn't an ancestor of the virtualised
 * transcript they host (see the compositing contract on .subagent-overlay in
 * chat.css). A caller routing through <Overlay> with a hypothetical
 * subagent/workflow variant would get a transparent backdrop; add the scrim
 * element first if you ever need that path.
 */

const VARIANT_CLASSES = {
  perm: { backdrop: 'perm-overlay', card: 'perm-card', roleOn: 'card', ariaModal: 'true' },
  modal: { backdrop: 'modal-backdrop', card: 'modal', roleOn: 'card', ariaModal: 'true' },
  panel: { backdrop: 'panel-overlay', card: 'panel-overlay-card', roleOn: 'card', ariaModal: 'true' },
  settings: { backdrop: 'settings-overlay', card: null, roleOn: 'backdrop', ariaModal: 'true' },
  git: { backdrop: 'git-overlay', card: null, roleOn: 'backdrop', ariaModal: 'true' },
  tasks: { backdrop: 'tasks-overlay', card: null, roleOn: 'backdrop', ariaModal: 'true' },
  palette: { backdrop: 'palette-backdrop', card: 'palette', roleOn: 'card', ariaModal: 'true' },
  // Full-history session search: a body-only panel overlay, same pattern as
  // git/tasks (the child <aside className="search-panel"> IS the card).
  search: { backdrop: 'search-overlay', card: null, roleOn: 'backdrop', ariaModal: 'true' },
  // Embedded terminal: a body-only panel overlay like git/tasks/search (the
  // child <aside className="terminal-panel"> IS the card). Keep-alive — Chat
  // mounts it once and toggles `open`, so the backdrop persists hidden via
  // `.terminal-overlay.hidden` and the xterm body never remounts.
  terminal: { backdrop: 'terminal-overlay', card: null, roleOn: 'backdrop', ariaModal: 'true' },
  marketplace: { backdrop: 'marketplace-overlay', card: 'marketplace-card', roleOn: 'card', ariaModal: 'true' },
  globalSettings: { backdrop: 'modal-backdrop', card: 'global-settings-modal', roleOn: 'card', ariaModal: 'true' },
  // Full-viewport image viewer (Lightbox). card: null like settings/git — the
  // child IS the card (the .lightbox-stage div carries the interactive
  // handlers), so there is exactly ONE .lightbox-stage element. The stage
  // covers the viewport, so backdrop clicks never reach the backdrop element;
  // the stage closes on its own empty-area mousedown instead.
  lightbox: { backdrop: 'lightbox-overlay', card: null, roleOn: 'backdrop', ariaModal: 'true' },
} as const

export type OverlayVariant = keyof typeof VARIANT_CLASSES

/** Variants whose backdrop is `position: fixed` in CSS — i.e. full-viewport
 *  surfaces. These are portalled to <body> by default, because a panel or the
 *  sidebar silently becomes the containing block of any fixed DESCENDANT as
 *  soon as it carries `backdrop-filter` (wallpaper on) or a transform (the
 *  `.chat-panel.entering` animation), and an inset:0 backdrop then resolves
 *  against that box instead of the viewport — measured: the New Session dialog
 *  rendered 279x1009 at (0,0), i.e. squeezed into the sidebar. Canonical
 *  statement: the CONTAINING-BLOCK HAZARD note in layout.css.
 *
 *  The remaining variants (perm / panel / settings / git / tasks) are
 *  `position: absolute` and panel-scoped BY DESIGN — portalling them would
 *  move them out of the panel they belong to. */
const FIXED_BACKDROP_VARIANTS: readonly OverlayVariant[] = [
  'modal',
  'globalSettings',
  'palette',
  'marketplace',
  'lightbox',
]

/** Div props used by both the css-mode <div> and motion-mode <motion.div>
 *  branches. React's HTMLAttributes types onDrag as DragEventHandler, which
 *  collides with motion's pan/gesture onDrag signature — the props are Omit-ed
 *  so the object is assignable to motion's Omit<HTMLMotionProps, 'ref'>. */
type OverlayDivProps<TRef> = Omit<
  HTMLAttributes<HTMLDivElement>,
  'ref' | 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart' | 'onAnimationEnd'
> & {
  ref: TRef
}

export interface OverlayProps {
  /** Whether the overlay is open. Default true — motion-mode dialogs (mounted
   *  by the caller's AnimatePresence) are only in the tree while open. */
  open?: boolean
  /** Close the overlay (backdrop click / Escape). */
  onClose: () => void
  children: ReactNode
  /** Accessible name for the dialog. */
  ariaLabel?: string
  /** Which existing CSS class pair to render. */
  variant?: OverlayVariant
  /** Extra class(es) on the card element (e.g. `modal-new-session`). */
  cardClassName?: string
  /** Inline style on the card element (e.g. ShortcutHelp's maxWidth, the MCP
   *  installer's width). Applied only when `renderCard` is true. */
  cardStyle?: CSSProperties
  /** Extra class(es) on the backdrop element. */
  backdropClassName?: string
  /** Force the portal decision. Omit it to get the variant default: variants
   *  whose backdrop is `position: fixed` always render into a portal on
   *  document.body (see FIXED_BACKDROP_VARIANTS), the panel-scoped absolute
   *  variants never do unless you ask. */
  portal?: boolean
  /** Explicit logical parent for sibling/state-owned surface workflows. */
  surfaceParentId?: string
  /** Owning panel id recorded as the VALUE of the portalled backdrop's
   *  `[data-portaled]` marker (per-panel click-attribution / EasterEgg
   *  exemption). Omitted = '' (an app-level surface). */
  portalOwnerId?: string
  /** When false, children ARE the card (settings/git/tasks/lightbox panels
   *  carry their own card class). Default: true unless the variant has no card
   *  class. */
  renderCard?: boolean
  /** Keep mounted after fully closed, hidden via `.hidden` (settings overlay's
   *  lazy-mount pattern). */
  keepMounted?: boolean
  /** 'css' = data-state + useExitPresence (default); 'motion' = motion.div +
   *  useOverlayMotion with the exit owned by the caller's AnimatePresence. */
  motion?: 'css' | 'motion'
  /** Whether a backdrop click closes. Permission/Question dialogs pass false —
   *  a permission request can't be dismissed by clicking away. */
  backdropDismiss?: boolean
  /** Busy guard for the Escape close path (false swallows Esc without closing,
   *  so it can't fall through to the overlay beneath). */
  canCloseOnEscape?: () => boolean
  /** Busy guard for the backdrop-click close path. */
  canCloseOnBackdrop?: () => boolean
  /** 'custom' routes Escape to `onEscape` instead of `onClose` (e.g. Permission
   *  dialogs deny the request). */
  escapeBehavior?: 'close' | 'custom'
  onEscape?: (e: KeyboardEvent) => void
  /** Opt-in: make this surface Esc-capable ONLY while focus is inside its
   *  container. The terminal passes this so an Esc pressed in a SIBLING panel
   *  (focus released there via focusEscapeSelector) falls through to the global
   *  interrupt handler instead of being swallowed by the registry's topmost
   *  fallback and typed into the shell. Other overlays omit it and keep closing
   *  on Esc regardless of focus location. Implemented by withholding `onEscape`
   *  from the floating-surface registration while unfocused (NOT by gating
   *  `active`): the surface stays registered so the focus-trap containment
   *  invariant above holds — only its Escape capability toggles. */
  escapeRequiresFocus?: boolean
  /** Whether to trap Tab focus inside the card while open. Palettes pass
   *  false — they manage Tab themselves to keep the search input focused. */
  trapFocus?: boolean
  /** Restore focus to the trigger on close. Default true. */
  restoreFocus?: boolean
  /** Escape hatch for focus: when focus lands in an element matching this
   *  selector outside the trap, it is released (per-panel overlays pass
   *  `.chat-panel` so the user can interact with sibling panels). */
  focusEscapeSelector?: string
  /** Where to attach the focus-trap element: the card (default) or the
   *  backdrop (settings/git, which currently trap the backdrop element). */
  trapRefTarget?: 'card' | 'backdrop'
  /** Exit animation duration in ms. Default 180. */
  exitDurationMs?: number
  /** Apply `inert` to the overlay while open=false (only while it is still
   *  mounted through the exit animation). */
  inertOnExit?: boolean
  /** Card-level keydown handler (arrow navigation, Enter to confirm, Tab
   *  containment for palettes). */
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void
  /** Backdrop-level drag handlers (for drop-zone overlays). Attached to the
   *  backdrop element so card events bubble up and are caught too. */
  onDragOver?: React.DragEventHandler<HTMLDivElement>
  onDragLeave?: React.DragEventHandler<HTMLDivElement>
  onDrop?: React.DragEventHandler<HTMLDivElement>
}

export function Overlay(props: OverlayProps) {
  const {
    open = true,
    onClose,
    children,
    ariaLabel,
    variant = 'modal',
    cardClassName,
    cardStyle,
    backdropClassName,
    portal,
    surfaceParentId,
    portalOwnerId,
    renderCard,
    keepMounted = false,
    motion: motionMode = 'css',
    backdropDismiss = true,
    canCloseOnEscape,
    canCloseOnBackdrop,
    escapeBehavior = 'close',
    onEscape,
    escapeRequiresFocus = false,
    trapFocus = true,
    restoreFocus = true,
    focusEscapeSelector,
    trapRefTarget,
    exitDurationMs,
    inertOnExit = false,
    onKeyDown,
    onDragOver,
    onDragLeave,
    onDrop,
  } = props

  const classes = VARIANT_CLASSES[variant]
  const useCard = renderCard ?? classes.card != null
  const roleOnBackdrop = classes.roleOn === 'backdrop'
  const trapTarget = trapRefTarget ?? (roleOnBackdrop ? 'backdrop' : 'card')
  const cssMode = motionMode === 'css'
  const isPresent = useIsPresent()

  // In motion mode the caller gates mount via AnimatePresence, so presence is a
  // no-op (open stays true for the whole mounted life) and rendering is
  // caller-controlled. In css mode useExitPresence delays unmount through the
  // ~180ms exit animation.
  const presence = useExitPresence(cssMode ? open : true, exitDurationMs)
  // `exitDurationMs === 0` means the caller has no exit transition (e.g. the
  // marketplace overlay, which has no `[data-state]` CSS) — unmount in the
  // same render open flips false instead of holding a one-frame closing flash.
  const shouldRender = exitDurationMs === 0 ? open : presence.shouldRender
  const isExiting = presence.isExiting
  const mounted = keepMounted ? true : shouldRender

  const backdropElRef = useRef<HTMLDivElement>(null)
  // Stable callback alias for backdropElRef: backdropProps' ref slot is typed
  // as a callback ref, and an inline closure would change identity every
  // render, making React detach/reattach the ref (a null .current window the
  // escape-stack/focus-trap getContainer reads through).
  const setBackdropEl = useCallback((node: HTMLDivElement | null) => {
    backdropElRef.current = node
  }, [])
  const cardElRef = useRef<HTMLDivElement>(null)

  // Focus containment for the opt-in escape gate (escapeRequiresFocus). Tracked
  // via focusin/focusout below; while false the surface is registered WITHOUT an
  // onEscape, so the registry's topmost-fallback cannot pick it for an Esc whose
  // target sits outside the container.
  const [focusInside, setFocusInside] = useState(false)
  const escapeCapable = !escapeRequiresFocus || focusInside
  // Live `open` for the focus handlers below. The listeners stay installed
  // across close (so a reopen's focusin is never missed), and the handlers read
  // this ref to ignore focus moves while closed — keeping the effect's deps
  // independent of `open` (no reinstall) and avoiding closed-state re-renders.
  // A layout effect updates it before any passive effect (the terminal body's
  // reveal term.focus()) runs on reopen.
  const openRef = useRef(open)
  useLayoutEffect(() => {
    openRef.current = open
  })

  // Register in the Escape stack while open. The getContainer is the backdrop
  // (it contains the card + focus), so the stack's containment scan resolves
  // nesting correctly regardless of portal.
  //
  // This MUST run before the focus trap below. On the render where an overlay
  // opens, the trap's activation effect focuses the card, which synchronously
  // fires a document focusin observed by every parent trap's re-guard handler.
  // If this overlay weren't in the stack yet, a parent trap whose `el.contains`
  // is false for a portaled/sibling card would see `isFocusInsideOtherOverlay`
  // return false and steal focus back — the exact gap the old `.modal-backdrop`
  // closest() hardcode in useFocusTrap was masking.
  const { surfaceId } = useFloatingSurface({
    kind: 'dialog',
    active: open,
    phase: cssMode ? (open ? 'open' : 'exiting') : (isPresent ? 'open' : 'exiting'),
    parentId: surfaceParentId,
    getContainer: () => backdropElRef.current,
    onDismiss: onClose,
    canDismiss: () => backdropDismiss && (canCloseOnBackdrop?.() ?? true),
    // Withheld while unfocused under escapeRequiresFocus: no onEscape → the
    // surface is absent from the registry's Esc-capable set, so an Esc outside
    // the container falls through to the global handler instead of being
    // preventDefault/stopPropagation'd by the topmost fallback.
    onEscape: escapeCapable
      ? (e) => {
          if (escapeBehavior === 'custom') onEscape?.(e)
          else onClose()
        }
      : undefined,
    canCloseOnEscape,
  })

  // Focus containment for escapeRequiresFocus. Two properties make keep-alive
  // reopen correct:
  //   1. A LAYOUT effect installs the listeners. The terminal body's reveal
  //      term.focus() is a CHILD PASSIVE effect, which runs before any parent
  //      passive effect — and the trap then skips its own focus move because
  //      focus is already inside. A passive listener here would therefore miss
  //      that focusin (on first open AND on reopen). Layout effects run before
  //      all passive effects, so the listeners are present when term.focus()
  //      fires and the focusin is observed.
  //   2. The listeners stay installed across close — deps deliberately exclude
  //      `open` — so a reopen never has a window without them. The handlers gate
  //      on openRef so focus moves while closed neither update state nor
  //      re-render.
  // focusin is authoritative for moves; focusout clears on blur to outside / to
  // nothing (body), where no focusin fires. No synchronous setState in the
  // effect body — state only changes inside the subscribed handlers (lint-clean).
  useLayoutEffect(() => {
    if (!escapeRequiresFocus || !mounted) return
    const container = backdropElRef.current
    if (!container) return
    const onFocusIn = (e: FocusEvent) => {
      if (!openRef.current) return
      setFocusInside(container.contains(e.target as Node))
    }
    const onFocusOut = (e: FocusEvent) => {
      if (!openRef.current) return
      const next = e.relatedTarget as Node | null
      if (!next || !container.contains(next)) setFocusInside(false)
    }
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [escapeRequiresFocus, mounted])

  // `mounted` (not just `open`) gates the trap so it only engages once the
  // overlay is actually in the DOM: useExitPresence flips shouldRender one
  // render *after* open turns true, and without the gate the trap's effect
  // would run on a frame where the ref is still null and never re-run (the
  // exact bug Chat.tsx documents for its git overlay).
  useFocusTrap(trapTarget === 'backdrop' ? backdropElRef : cardElRef, {
    restoreFocus,
    active: mounted && open && trapFocus,
    escapeSelector: focusEscapeSelector,
  })

  if (!keepMounted && !shouldRender) return null

  const dataState = open ? 'open' : isExiting ? 'closing' : 'closed'
  const hidden = keepMounted && !shouldRender
  const modal = open ? classes.ariaModal : 'false'
  // An explicit `portal` wins; otherwise the fixed-viewport variants are always
  // portalled so the backdrop can never be captured by a panel's containing
  // block. See FIXED_BACKDROP_VARIANTS.
  const usePortal = portal ?? FIXED_BACKDROP_VARIANTS.includes(variant)

  const backdropProps: OverlayDivProps<(node: HTMLDivElement | null) => void> = {
    className: `${classes.backdrop}${backdropClassName ? ' ' + backdropClassName : ''}${hidden ? ' hidden' : ''}`,
    ...(cssMode ? { 'data-state': dataState } : {}),
    // The portal forfeits the container's custom properties, so the surface
    // declares itself portalled and lets the compensations hang off it —
    // see PORTAL_MARKER (src/theme.ts) and the body.has-bg block in layout.css.
    ...(usePortal ? { [PORTAL_MARKER]: portalOwnerId ?? '' } : {}),
    ref: setBackdropEl,
    ...(backdropDismiss
      ? {
          onMouseDown: (e: React.MouseEvent<HTMLDivElement>) => {
            if (open && e.target === e.currentTarget && (!canCloseOnBackdrop || canCloseOnBackdrop())) {
              onClose()
            }
          },
        }
      : {}),
    ...(roleOnBackdrop
      ? { role: 'dialog', 'aria-modal': modal, 'aria-label': ariaLabel, 'aria-hidden': !open }
      : {}),
    ...(inertOnExit && !open ? { inert: true } : {}),
    ...(onDragOver ? { onDragOver } : {}),
    ...(onDragLeave ? { onDragLeave } : {}),
    ...(onDrop ? { onDrop } : {}),
  }

  const cardProps: OverlayDivProps<React.Ref<HTMLDivElement>> = {
    className: `${classes.card}${cardClassName ? ' ' + cardClassName : ''}`,
    style: cardStyle,
    ref: cardElRef,
    ...(!roleOnBackdrop ? { role: 'dialog', 'aria-modal': modal, 'aria-label': ariaLabel } : {}),
    onKeyDown,
  }

  const cardContent = useCard ? <div {...cardProps}>{children}</div> : children
  const element = cssMode ? (
    <div {...backdropProps}>{cardContent}</div>
  ) : (
    <MotionShell backdropProps={backdropProps} cardProps={cardProps} useCard={useCard}>
      {children}
    </MotionShell>
  )

  const wrapped = (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {element}
    </FloatingSurfaceProvider>
  )
  return usePortal ? createPortal(wrapped, document.body) : wrapped
}

/** motion-mode shell. Split so useOverlayMotion (which reads the reduced-motion
 *  media query) is only subscribed for motion-mode overlays, keeping css-mode
 *  renders free of that jsdom/browser requirement. */
function MotionShell({
  backdropProps,
  cardProps,
  useCard,
  children,
}: {
  backdropProps: OverlayDivProps<(node: HTMLDivElement | null) => void>
  cardProps: OverlayDivProps<React.Ref<HTMLDivElement>>
  useCard: boolean
  children: ReactNode
}) {
  const m = useOverlayMotion()
  return (
    <motion.div {...backdropProps} {...m.backdrop}>
      {useCard ? (
        <motion.div {...cardProps} {...m.card}>
          {children}
        </motion.div>
      ) : (
        children
      )}
    </motion.div>
  )
}
