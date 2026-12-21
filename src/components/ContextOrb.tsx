// Circular context-usage button for the composer bar (sits left of Send).
//
// Resting state: a ring-only orb — arc length = used %, a short tick marks
// the auto-compact threshold. No percentage text (that lives in the hover
// panel so the bar stays quiet). Warn/danger tint the ring as the window
// fills, matching the old ContextBar's urgency colours.
//
// Hover (with a short dwell so a pass-through toward Send doesn't flash the
// panel) / keyboard focus opens a popover that hosts the ContextBar
// (display-only) plus the composition breakdown. Clicking the ring opens the
// side-panel Context tab instead (when a resource-pane host exists; without
// one it falls back to pinning the popover). This file is only the trigger +
// chrome. Level math is shared via contextUsageStats so the ring tint can
// never drift from the panel.
//
// The popover portals to <body> with position:fixed, exactly like
// ModelPicker: AnimatePresence's direct child is a KEYED COMPONENT whose
// output is the portal wrapping the motion.div (the portal element itself as
// the direct child does not register with the presence context). Load-bearing
// on two counts: the composer card is a backdrop-filter stacking context and
// the WorkingBubble / dock siblings paint their own stacking contexts — an
// absolutely positioned popover inside the composer was getting occluded by
// the WorkingBubble's rows. And it is bottom-anchored so the async-loaded
// breakdown grows UPWARD, away from the composer.

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import type { ContextUsage } from '../types/context-usage'
import { pageResource } from '../../shared/resource-address'
import { ResourcePaneContext } from '../resources/context'
import { ContextBar } from './ContextBar'
import { ContextComposition } from './ContextComposition'
import { useT } from '../i18n/useT'
import { AnimatedCollapse } from './AnimatedCollapse'
import { contextUsageStats } from '../utils/context-usage'
import { useDetailedContextUsage } from '../hooks/useDetailedContextUsage'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useHoverAdmission } from '../hooks/useHoverAdmission'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { usePopoverMotion } from '../utils/transitions'
import { useAnchorPosition } from '../hooks/useAnchorPosition'
import { useMergedRef } from '../utils/mergedRef'
import { PANEL_SELECTOR, markPortaledSurface } from '../theme'

interface Props {
  usage: ContextUsage | null
  /** Session id — the popover's composition breakdown needs the on-demand
   *  detailed fetch (the lite WS snapshot carries no categories). */
  sessionId: string
  disabled?: boolean
}

/** SVG ring geometry. pathLength=100 so stroke-dashoffset maps 1:1 to %.
 *  Radius is chosen so the stroke's OUTER edge fills the 32px hit box —
 *  same optical diameter as the solid Send circle beside it (r + half
 *  stroke = 18 in viewBox units → 32px when the svg is 32px wide). */
const RING_R = 16.75
const VIEW = 36
/** Dwell before hover opens the panel. Filters out a pointer crossing the orb
 *  on its way to the adjacent Send button. */
const HOVER_OPEN_MS = 160
/** Grace between the pointer leaving the orb/wrap and the panel closing —
 *  the portal puts the panel OUTSIDE the wrap's DOM subtree, so the pointer
 *  hopping orb → panel fires wrap's mouseleave first; this grace (cancelled
 *  by the panel's own mouseenter) makes the hop seamless. */
const HOVER_CLOSE_MS = 200

/** The portaled popover. Mounted exactly while open (AnimatePresence child),
 *  so the detailed fetch runs with enabled=true for its whole life. The
 *  popover ref is OWNED by the parent (blur dismissal must check containment
 *  against it). */
function OrbPopover({
  usage,
  sessionId,
  disabled,
  anchorRef,
  popRef,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: {
  usage: ContextUsage | null
  sessionId: string
  disabled: boolean
  anchorRef: RefObject<HTMLSpanElement | null>
  popRef: RefObject<HTMLDivElement | null>
  onClose: () => void
  onPointerEnter: () => void
  onPointerLeave: () => void
}) {
  const t = useT('chat')
  const pane = useContext(ResourcePaneContext)
  const { popover: popMotion } = usePopoverMotion()
  // The orb's panel is deliberately BOTTOM/RIGHT anchored (the ::after arrow
  // points down at the orb, and the async breakdown grows upward), so it does
  // not use the hook's left/top coordinates. It adopts the hook for the live
  // anchor rect and its re-measure loop, then keeps its own clamp.
  const { ref: positionRef, anchorRect } = useAnchorPosition(anchorRef, {
    side: 'bottom',
    align: 'end',
  })
  const mergedPopRef = useMergedRef(popRef, positionRef)

  // Detailed breakdown — mounted == open, so the hook fetches on mount and
  // refetches on each retry; DISABLED sessions (dormant / terminated) are
  // gated off — the endpoint is a live-Query control read that would 4xx
  // forever (SettingsPanel gates the same read; ContextComposition's doc
  // promises a resume hint there instead of a dead retry). Merged
  // lite-first so the live numbers always win on shared fields and the
  // categories ride in from the detailed payload; the same merge shape as
  // SettingsPanel's Context tab.
  const { detailed, loading, error, retry } = useDetailedContextUsage(sessionId, !disabled)
  const mergedUsage = useMemo<ContextUsage | null>(
    () => (detailed || usage ? { ...detailed, ...usage } : null),
    [detailed, usage],
  )

  // Position the portaled panel: BOTTOM-anchored just above the orb, so the
  // async-loaded breakdown grows UPWARD away from the composer (growth after
  // mount needs no reposition). Right-aligned to the orb so the ::after
  // arrow keeps pointing at it; clamped to both side edges (a narrow panel
  // must not push the 320px card past the left viewport edge). Height is
  // deliberately uncapped per product call — no scrollbar.
  useLayoutEffect(() => {
    const el = popRef.current
    if (!el || anchorRect === null) return
    markPortaledSurface(el, anchorRef.current?.closest(PANEL_SELECTOR))
    const vh = window.innerHeight
    const vw = window.innerWidth
    el.style.top = 'auto'
    el.style.left = 'auto'
    el.style.bottom = `${Math.max(8, vh - anchorRect.top + 10)}px`
    let right = vw - anchorRect.right
    if (right < 8) right = 8
    if (right > vw - 328) right = Math.max(8, vw - 328)
    el.style.right = `${right}px`
  }, [anchorRect, anchorRef, popRef])

  const isPresent = useIsPresent()
  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    getContainer: () => popRef.current,
    getTrigger: () => anchorRef.current,
    onDismiss: onClose,
    onEscape: onClose,
  })

  // Outside mousedown dismisses the panel — same contract as
  // CommandPicker / SchedulePicker. The surface ref is this portaled panel;
  // the orb button is the trigger exemption.
  useOutsideMouseDown({ ref: popRef, triggerRef: anchorRef, onClose, surfaceId, capture: true })

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
    <motion.div
      ref={mergedPopRef}
      className="ctx-orb-pop"
      role="dialog"
      aria-label={t('contextOrb.aria')}
      initial={popMotion.initial}
      animate={popMotion.animate}
      exit={popMotion.exit}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
      <ContextBar usage={mergedUsage} />
      {!disabled && (
        <div className="ctx-orb-pop-comp">
          {/* animateResize: the breakdown arrives ASYNC (loading note → rows),
              which would snap the popover's height mid-open — the
              ResizeObserver-driven tween smooths exactly that change. The
              AnimatePresence ABOVE owns the card's appear/disappear; the two
              are separate concerns on purpose — folding the card for every
              detail swap would replay a full open/close per fetch. */}
          <AnimatedCollapse open animateResize unmountOnExit={false}>
            <ContextComposition usage={mergedUsage} loading={loading} error={error} onRetry={retry} />
          </AnimatedCollapse>
          {pane && (
            <button
              type="button"
              className="ctx-orb-pop-link"
              onClick={() => {
                onClose()
                pane.openResource(sessionId, pageResource('context'))
              }}
            >
              {t('contextOrb.viewUsage')}
            </button>
          )}
        </div>
      )}
    </motion.div>,
    document.body,
      )}
    </FloatingSurfaceProvider>
  )
}

export const ContextOrb = memo(function ContextOrb({
  usage,
  sessionId,
  disabled = false,
}: Props) {
  const t = useT('chat')
  const pane = useContext(ResourcePaneContext)
  const wrapRef = useRef<HTMLSpanElement>(null)
  // The portaled panel's ref is OWNED here: the button's blur dismissal must
  // check containment against the panel too (focus can move into it).
  const popRef = useRef<HTMLDivElement | null>(null)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const hoverTimer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const { canOpen, armAttempt, cancelAttempt } = useHoverAdmission(wrapRef)

  const show = pinned || hoverOpen

  const cancelOpen = useCallback(() => {
    if (hoverTimer.current != null) {
      window.clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
    cancelAttempt()
  }, [cancelAttempt])

  const close = useCallback(() => {
    setPinned(false)
    setHoverOpen(false)
    cancelOpen()
    if (closeTimer.current != null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [cancelOpen])

  // Hover flyout over TWO surfaces: the portaled panel is not a DOM
  // descendant of the wrap, so leaving the wrap fires before entering the
  // panel. One shared grace timer covers the hop; entering either surface
  // cancels it. Pinned stays until outside-click / Escape / second click.
  const cancelClose = useCallback(() => {
    if (closeTimer.current != null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])
  const scheduleClose = useCallback(() => {
    // Leaving the wrap also cancels a pending OPEN dwell — without this, a
    // sub-160ms pass across the orb would still pop the panel after the
    // pointer is gone (the exact flash HOVER_OPEN_MS exists to filter, and
    // each flash costs a detailed fetch).
    cancelOpen()
    cancelClose()
    if (pinned) return
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setHoverOpen(false)
    }, HOVER_CLOSE_MS)
  }, [cancelOpen, cancelClose, pinned])
  const armOpen = useCallback(() => {
    cancelClose()
    cancelOpen()
    if (!canOpen()) return
    if (!armAttempt(() => {
      if (hoverTimer.current != null) window.clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    })) return
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null
      cancelAttempt()
      if (canOpen()) setHoverOpen(true)
    }, HOVER_OPEN_MS)
  }, [armAttempt, canOpen, cancelAttempt, cancelOpen, cancelClose])

  useEffect(
    () => () => {
      cancelOpen()
      if (closeTimer.current != null) window.clearTimeout(closeTimer.current)
    },
    [cancelOpen],
  )

  const { hasData, bounded, level } = contextUsageStats(usage)

  const title = hasData && bounded != null
    ? t('contextOrb.titlePct', { percent: Math.round(bounded) })
    : t('contextOrb.title')
  const aria =
    hasData && bounded != null
      ? t('contextOrb.activatePct', { percent: Math.round(bounded) })
      : t('contextOrb.activate')

  const fillOffset = bounded != null ? 100 - bounded : null

  return (
    <span
      ref={wrapRef}
      className="ctx-orb-wrap"
      onMouseEnter={armOpen}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className={
          'ctx-orb' +
          (level === 'warn' ? ' warn' : '') +
          (level === 'danger' ? ' danger' : '') +
          (show ? ' open' : '')
        }
        title={title}
        aria-label={aria}
        aria-expanded={pane ? undefined : show}
        aria-haspopup={pane ? undefined : 'dialog'}
        disabled={disabled && !hasData}
        onClick={() => {
          if (pane) {
            close()
            // open() raises the pane store's reveal flag: the dock opens the
            // side panel and focuses the Context page.
            pane.openResource(sessionId, pageResource('context'))
            return
          }
          // No resource-pane host (standalone/test): keep the popover toggle.
          cancelOpen()
          const next = !pinned
          setPinned(next)
          setHoverOpen(next)
        }}
        onFocus={() => {
          cancelClose()
          cancelOpen()
          if (canOpen()) setHoverOpen(true)
        }}
        onBlur={(e) => {
          // Keyboard close: focus moved somewhere OTHER than the wrap or the
          // portaled panel. Focus into the panel (the marker) keeps it open;
          // focus anywhere else closes — hover-open has no mouseleave to do
          // it, so this is the only dismissal keyboard navigation gets.
          const next = e.relatedTarget as Node | null
          if (pinned) return
          if (next && (wrapRef.current?.contains(next) || popRef.current?.contains(next))) return
          cancelOpen()
          setHoverOpen(false)
        }}
      >
        {/* Ring only — used % as arc length. No threshold tick: the compact
            marker lives on the popover's track; a 1.2-dash tick on a 32px
            ring was unreadable noise. */}
        <svg className="ctx-orb-ring" viewBox={`0 0 ${VIEW} ${VIEW}`} aria-hidden>
          <circle className="track" cx={VIEW / 2} cy={VIEW / 2} r={RING_R} />
          {fillOffset != null && (
            <circle
              className="fill"
              cx={VIEW / 2}
              cy={VIEW / 2}
              r={RING_R}
              pathLength={100}
              style={{ strokeDashoffset: fillOffset }}
            />
          )}
        </svg>
      </button>
      {/* AnimatePresence owns the card's appear/disappear (usePopoverMotion —
          the repo's standard anchored-popover beat); the AnimatedCollapse
          INSIDE the popover owns the async-growth beat. */}
      <AnimatePresence>
        {show && (
          <OrbPopover
            key="ctx-orb-pop"
            usage={usage}
            sessionId={sessionId}
            disabled={disabled}
            anchorRef={wrapRef}
            popRef={popRef}
            onClose={close}
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
          />
        )}
      </AnimatePresence>
    </span>
  )
})
