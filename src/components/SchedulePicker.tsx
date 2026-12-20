// Time picker for scheduled sends. A fixed-position popover portalled to
// <body> (root stacking context) and anchored under the send control
// (anchorRect = its bounding box). Backdrop click / Escape close. Confirm
// passes an epoch-ms fireAt upward.

import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FloatingSurfaceProvider, useFloatingSurface } from '../hooks/useFloatingSurface'
import { markPortaledSurface } from '../theme'
import { IconClock, IconX } from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { Input } from './ui/FormControls'

const PRESET_REL = [
  { key: 'composer.schedule.in10', ms: 10 * 60_000 },
  { key: 'composer.schedule.in30', ms: 30 * 60_000 },
  { key: 'composer.schedule.inHour', ms: 60 * 60_000 },
] as const

/** Width of the .schedule-picker panel (mirrors the CSS `width: 300px`).
 *  The JS anchor clamps against this so the panel never overflows the
 *  viewport; the CSS `max-width: calc(100vw - 16px)` handles the residual
 *  sub-316px case where even a left edge of 8px can't fit the full width. */
const PICKER_WIDTH = 300
/** Minimum gap between the panel and the viewport edges on either side. */
const EDGE = 8

/** Next occurrence of `hour:minute` local — today if still ahead, else
 *  tomorrow. Presets must never resolve to a past instant. */
function nextAt(hour: number, minute: number, nowMs: number): { fireAt: number; today: boolean } {
  const d = new Date()
  d.setHours(hour, minute, 0, 0)
  const today = d.getTime()
  if (today > nowMs) return { fireAt: today, today: true }
  d.setDate(d.getDate() + 1)
  return { fireAt: d.getTime(), today: false }
}

/** Clamp to a time strictly in the future with a few seconds of slack so a
 *  preset landing inside MIN_DELAY_MS (server-enforced, 5s) still creates. */
function futureFloor(ms: number, nowMs: number): number {
  return Math.max(ms, nowMs + 5_000)
}

interface Props {
  anchorRect: DOMRect
  /** The panel that opened the picker. The portal below breaks DOM ancestry,
   *  so its `data-panel-id` is stamped via `[data-portaled]` for the
   *  container-loss compensations and same-panel click attribution. */
  ownerPanel?: Element | null
  onPick: (fireAtMs: number) => void
  onClose: () => void
}

export function SchedulePicker({ anchorRect, ownerPanel, onPick, onClose }: Props) {
  const t = useT('chat')
  const [nowMs] = useState(() => Date.now())
  const [custom, setCustom] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  // The portal loses DOM ancestry; stamp the owning panel for the
  // [data-portaled] wallpaper/scrollbar/attribution compensations.
  useLayoutEffect(() => {
    if (rootRef.current !== null) markPortaledSurface(rootRef.current, ownerPanel ?? null)
  }, [ownerPanel])
  const { surfaceId } = useFloatingSurface({
    kind: 'dialog',
    active: true,
    phase: 'open',
    getContainer: () => rootRef.current,
    onDismiss: onClose,
    onEscape: onClose,
  })

  const presets = useMemo(() => {
    const tonight = nextAt(18, 0, nowMs)
    const morning = nextAt(9, 0, nowMs)
    return [
      ...PRESET_REL.map((p) => ({ label: t(p.key), fireAt: futureFloor(nowMs + p.ms, nowMs) })),
      {
        label: tonight.today ? t('composer.schedule.tonight') : t('composer.schedule.tomorrowEvening'),
        fireAt: futureFloor(tonight.fireAt, nowMs),
      },
      {
        label: morning.today ? t('composer.schedule.todayMorning') : t('composer.schedule.tomorrowMorning'),
        fireAt: futureFloor(morning.fireAt, nowMs),
      },
    ]
  }, [nowMs, t])

  const customMs = custom ? new Date(custom).getTime() : Number.NaN
  const validCustom = Number.isFinite(customMs) && customMs > nowMs
  const confirmDisabled = !validCustom

  const style = {
    // Center the panel under the send control, then clamp BOTH edges. The
    // right clamp is the important one: the control sits at the bottom-right,
    // so on a narrow viewport the centered `left` would push the panel past
    // the right edge.
    left: Math.max(
      EDGE,
      Math.min(
        anchorRect.left + anchorRect.width / 2 - PICKER_WIDTH / 2,
        window.innerWidth - PICKER_WIDTH - EDGE,
      ),
    ),
    top: Math.max(EDGE, anchorRect.top - 300),
  }

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
        <>
          <div className="schedule-backdrop" data-testid="schedule-backdrop" onClick={onClose} />
          <div ref={rootRef} className="schedule-picker" style={style} role="dialog" aria-label={t('composer.schedule.pickerTitle')}>
            <div className="schedule-picker-head">
              <IconClock size={14} aria-hidden />
              <span>{t('composer.schedule.pickerTitle')}</span>
              <button type="button" className="schedule-picker-close" aria-label={t('action.close')} onClick={onClose}>
                <IconX size={14} />
              </button>
            </div>
            <div className="schedule-picker-presets">
              {presets.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="schedule-preset"
                  onClick={() => onPick(p.fireAt)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <label className="schedule-custom">
              <span>{t('composer.schedule.customTime')}</span>
              <Input
                type="datetime-local"
                aria-label={t('composer.schedule.customTime')}
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
              />
            </label>
            <div className="schedule-picker-actions">
              <button type="button" className="btn" onClick={onClose}>{t('action.cancel')}</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={confirmDisabled}
                onClick={() => validCustom && onPick(customMs)}
              >
                {t('composer.schedule.pickerTitle')}
              </button>
            </div>
          </div>
        </>,
        document.body,
      )}
    </FloatingSurfaceProvider>
  )
}
