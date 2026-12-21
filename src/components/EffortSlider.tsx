// Discrete effort-level slider, anchored to the session's effort chip (above
// the chip in the composer, below it for any header-hosted caller). The stops
// are the model-declared effort choices (a leading Default choice when the
// model has no default), with display labels from the resolved metadata.
//
// Mirrors ContextMenu's popover mechanics: fixed positioning at an anchor
// point, viewport clamp, outside-click + capture-phase Escape dismissal.
//
// The slider is a native <input type="range"> over the index into `levels`
// (step 1), so keyboard arrows and click-to-position work for free. Tick
// labels under the track let the user see and click the name stops.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion, useIsPresent } from 'motion/react'
import { usePopoverMotion } from '../utils/transitions'
import { clamp } from '../utils/clamp'
import { useFloatingSurface, FloatingSurfaceProvider } from '../hooks/useFloatingSurface'
import { useT } from '../i18n/useT'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import { markPortaledSurface } from '../theme'
import type { EffortLevel } from '../types'

/** One slider stop: a model-offered level, or the leading Default stop
 *  (no explicit selection) when the model declares no default level. */
export interface EffortChoice {
  id?: EffortLevel
  label: string
}

interface Props {
  /** Client-coordinate anchor (typically the chip's bottom-left). */
  anchor: { x: number; y: number }
  /** Place the slider below the anchor (default) or above it using the measured
   *  slider height. Composer-anchored sliders use 'above'. */
  placement?: 'above' | 'below'
  /** Stops to offer, in order (Default first when present, then low → max). */
  levels: readonly EffortChoice[]
  /** Currently selected level; undefined selects the Default stop. */
  current: EffortLevel | undefined
  disabled?: boolean
  /** Called with the chosen level (undefined = Default) when the user moves the slider. */
  onSelect: (level: EffortLevel | undefined) => void
  onClose: () => void
}

export function EffortSlider({ anchor, placement = 'below', levels, current, disabled, onSelect, onClose }: Props) {
  const t = useT('chat')
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number }>(anchor)
  // Under reduced motion, snap (duration:0) instead of fading — see
  // useMotionTransition.
  const { popover } = usePopoverMotion()

  const maxIndex = Math.max(0, levels.length - 1)
  const foundIndex = levels.findIndex(level => level.id === current)
  const index = Math.max(0, foundIndex)

  // Continuous (无级) drag: while the user is dragging, `dragVal` holds the
  // raw float position so the thumb glides smoothly between stops. We do NOT
  // commit on every move — only on release do we snap to the nearest level
  // and call onSelect. When not dragging, `dragVal` is null and the thumb is
  // controlled by `index` (the committed level, kept in sync optimistically
  // by the caller). A failed POST rolls `current` back, snapping the thumb.
  const [dragVal, setDragVal] = useState<number | null>(null)
  const value = dragVal ?? index
  // Holds the in-flight snap animation frame so a new drag (or unmount) can
  // cancel it. The animation eases `dragVal` from the release position to the
  // target stop, then clears `dragVal` so the thumb is controlled by `index`.
  const snapRaf = useRef<number | null>(null)
  // Nearest stop to the live position — drives the value label + active tick
  // so the UI previews where a release would land.
  const previewIndex = clamp(Math.round(value), 0, maxIndex)
  const previewChoice = levels[previewIndex]

  // Measure after layout and nudge inward to stay in the viewport.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // No accent to carry (the slider reads --accent but never a per-session
    // one), but the wallpaper fill remap must still reach this <body> child —
    // otherwise its own --bg-elev fill, the track (--bg-elev-2) and the opacity
    // targets inside stay opaque over an active background.
    markPortaledSurface(el)
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const nx = Math.min(anchor.x, vw - rect.width - 4)
    const anchorY = placement === 'above' ? anchor.y - rect.height : anchor.y
    const ny = Math.min(anchorY, vh - rect.height - 4)
    setPos({ x: Math.max(4, nx), y: Math.max(4, ny) })
  }, [anchor.x, anchor.y, placement])

  // Outside-click dismissal (Escape is owned by the shared stack below).
  // No trigger: the effort chip only opens this slider.
  const isPresent = useIsPresent()
  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: isPresent ? 'open' : 'exiting',
    getContainer: () => ref.current,
    onDismiss: onClose,
    onEscape: onClose,
  })
  useOutsideMouseDown({ ref, onClose, surfaceId })

  const selectIndex = (idx: number) => {
    const clamped = clamp(idx, 0, maxIndex)
    const choice = levels[clamped]
    if (choice && choice.id !== current) onSelect(choice.id)
  }

  // Release handler: ease the float position from where the user let go to
  // the nearest stop (a spring-like "snap" animation), then commit the level
  // and drop back to controlled-by-`current` mode. Cancels any prior snap.
  const commitDrag = () => {
    if (snapRaf.current != null) cancelAnimationFrame(snapRaf.current)
    setDragVal((from) => {
      if (from == null) return null
      const target = clamp(Math.round(from), 0, maxIndex)
      if (Math.abs(from - target) < 0.001) {
        selectIndex(target)
        return null
      }
      const DURATION = 160 // ms
      const start = performance.now()
      // easeOutCubic — quick departure, gentle settle onto the stop.
      const ease = (t: number) => 1 - Math.pow(1 - t, 3)
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / DURATION)
        const v = from + (target - from) * ease(t)
        if (t >= 1) {
          snapRaf.current = null
          selectIndex(target)
          setDragVal(null)
        } else {
          setDragVal(v)
          snapRaf.current = requestAnimationFrame(step)
        }
      }
      snapRaf.current = requestAnimationFrame(step)
      return from
    })
  }

  // Cancel any in-flight snap animation on unmount.
  useEffect(() => () => {
    if (snapRaf.current != null) cancelAnimationFrame(snapRaf.current)
  }, [])

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
    <motion.div
      ref={ref}
      className="effort-slider"
      style={{ left: pos.x, top: pos.y }}
      role="dialog"
      aria-label={t('panel.effort.selectAria')}
      // Pop in/out from the anchor — mirrors ctx-menu-in/ctx-menu-out
      // (scale 0.98 + small y nudge). pointerEvents:'none' on exit replaces
      // the old [data-state="closing"]{pointer-events:none} rule. Animate
      // Presence (in ChatPanel) tracks this React child even though it
      // renders into document.body via the portal.
      initial={popover.initial}
      animate={popover.animate}
      exit={popover.exit}
      onMouseDown={(e) => e.stopPropagation()}
      // Rendered in a portal on document.body so the popover lives OUTSIDE
      // the ChatPanel header's `draggable` subtree. Otherwise dragging the
      // slider thumb starts the panel-swap native drag (a descendant of a
      // draggable element inherits the drag), moving the whole panel.
      // Keeping draggable=false here too as a belt-and-suspenders guard.
      draggable={false}
      onDragStart={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <div className="effort-slider-head">
        <span className="effort-slider-title">{t('panel.effort.title')}</span>
        <span className="effort-slider-value">{previewChoice?.label ?? ''}</span>
      </div>
      <input
        className="effort-slider-range"
        type="range"
        min={0}
        max={maxIndex}
        // Fine step gives 无级 (continuous) glide between name stops; we
        // snap to the nearest integer level only on release (commitDrag).
        step={0.01}
        value={value}
        disabled={disabled}
        aria-label={t('panel.effort.levelAria')}
        aria-valuetext={previewChoice?.label ?? ''}
        onChange={(e) => {
          // Grabbing the thumb mid-snap cancels the in-flight animation so
          // the user's drag takes over cleanly.
          if (snapRaf.current != null) {
            cancelAnimationFrame(snapRaf.current)
            snapRaf.current = null
          }
          setDragVal(Number(e.target.value))
        }}
        onPointerUp={commitDrag}
        onPointerCancel={commitDrag}
        onBlur={commitDrag}
        // Arrow keys should step by whole levels (not 0.01), so intercept
        // them: move from the current preview stop and commit immediately.
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault()
            setDragVal(null)
            selectIndex(previewIndex - 1)
          } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault()
            setDragVal(null)
            selectIndex(previewIndex + 1)
          } else if (e.key === 'Home') {
            e.preventDefault()
            setDragVal(null)
            selectIndex(0)
          } else if (e.key === 'End') {
            e.preventDefault()
            setDragVal(null)
            selectIndex(maxIndex)
          }
        }}
      />
      <div className="effort-slider-ticks" aria-hidden>
        {levels.map((l, i) => (
          <button
            key={`${l.id ?? 'default'}-${i}`}
            type="button"
            className={`effort-slider-tick${i === previewIndex ? ' active' : ''}`}
            disabled={disabled}
            tabIndex={-1}
            onClick={() => {
              setDragVal(null)
              selectIndex(i)
            }}
          >
            {l.label}
          </button>
        ))}
      </div>
    </motion.div>,
    document.body,
      )}
    </FloatingSurfaceProvider>
  )
}
