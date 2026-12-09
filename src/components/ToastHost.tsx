// Global toast host. Mounted once near the root (under <ToastProvider>);
// renders the live toast stack in a fixed-position PILE with a slide-in
// animation. Each toast carries its own ✕ button so users can dismiss
// before the auto-timer fires. Sticky toasts (durationMs === 0) stay
// until dismissed manually — useful for error states the user must read.
//
// Stacking — newest card face-covers the older ones:
//   - The provider keeps the list newest-first, so index 0 is the front
//     (fully visible) card and later indexes sit behind it.
//   - Each shell is absolutely positioned at a `top` chosen so the card's
//     BOTTOM peeks `STACK_PEEK` px below the card in front of it (see
//     `topFor`). The cards' heights are measured once after render, which
//     keeps every older card visible regardless of relative heights — a
//     taller front card can't bury a shorter one behind it.
//   - `z-index` descends with depth so the front card covers the rest.
//   - When the list changes (new toast added / front dismissed), the
//     shells' `top` values change and the CSS transition on `top` slides
//     the stack — no FLIP measurement needed at change time.
//
// Structured toasts — an optional `title` renders above `message`:
//   - With `title`: a bold headline line (`.toast-title`) above the muted
//     body (`.toast-message`).
//   - Without `title`: the message renders as the main (single-line) text.
//
// Interactive toasts (onClick set):
//   - With `actionLabel`: a dedicated button sits between the message and
//     the dismiss ✕. The message stays plain text.
//   - Without `actionLabel`: the whole body (title + message) becomes a
//     button so the entire toast surface (minus the ✕) is the click
//     target. This is the right shape for "Open session" / "Jump to X"
//     patterns where the message *is* the link.
// Either way, clicking the action auto-dismisses the toast.

import { useLayoutEffect, useRef, useState, type ReactNode, type CSSProperties } from 'react'
import { useT } from '../i18n/useT'
import { type ToastKind } from '../hooks/toastContext'
import { useToastDismiss, useToastHoverPause, useToastList } from '../hooks/useToast'
import { IconX, IconAlertTriangle, IconCheckCircle, IconInfo } from './icons/ToolIcons'
import type { CommonKey } from '../../shared/i18n/dictionaries/en/common'

const KIND_LABEL: Record<ToastKind, CommonKey> = {
  error: 'toast.kind.error',
  success: 'toast.kind.success',
  info: 'toast.kind.info',
}

const KIND_ICON: Record<ToastKind, ReactNode> = {
  error: <IconAlertTriangle size={14} />,
  success: <IconCheckCircle size={14} />,
  info: <IconInfo size={14} />,
}

/** Vertical gap (px) each older card's bottom peeks below the card in
 *  front of it in the pile. Applied via `topFor` — the single source of
 *  truth for the pile offset (the CSS comment in overlays.css points
 *  here). */
export const STACK_PEEK = 10

export function ToastHost() {
  const t = useT('common')
  const toasts = useToastList()
  const dismiss = useToastDismiss()
  const { pause, resume } = useToastHoverPause()
  const hostRef = useRef<HTMLDivElement | null>(null)
  // Measured card heights per shell, used to position the pile so every
  // back card peeks regardless of height differences. Kept in state so
  // the render computes `top` from real heights; mirrored in a ref so the
  // layout effect can bail out without re-rendering when nothing changed.
  const [heights, setHeights] = useState<number[]>([])
  const heightsRef = useRef<number[]>([])

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const next = Array.from(host.children).map((el) => (el as HTMLElement).offsetHeight)
    const prev = heightsRef.current
    if (prev.length === next.length && prev.every((h, i) => h === next[i])) return
    heightsRef.current = next
    setHeights(next)
  }, [toasts])

  if (toasts.length === 0) return null

  // Position the front card at 0 and each back card so its bottom sits
  // exactly STACK_PEEK px below the front card's bottom:
  //   bottom_i = bottom_0 + i*PEEK  ⇒  top_i = (h_0 + i*PEEK) - h_i
  // Before heights are measured (first paint / jsdom) they read 0, which
  // collapses the formula to the uniform-height pile `top_i = i*PEEK`.
  const topFor = (i: number) => (heights[0] ?? 0) + i * STACK_PEEK - (heights[i] ?? 0)

  return (
    <div className="toast-host" role="region" aria-label={t('toast.notifications')} ref={hostRef}>
      {toasts.map((toast, i) => {
        const interactive = !!toast.onClick
        const inlineButton = interactive && !toast.actionLabel
        const handleAction = () => {
          toast.onClick?.()
          dismiss(toast.id)
        }
        const shellStyle: CSSProperties = {
          top: topFor(i),
          zIndex: toasts.length - i,
        }
        const body = toast.title ? (
          <>
            <span className="toast-title">{toast.title}</span>
            <span className="toast-message">{toast.message}</span>
            {toast.detail && <span className="toast-detail">{toast.detail}</span>}
          </>
        ) : (
          <>
            <span className="toast-message toast-message-main">{toast.message}</span>
            {toast.detail && <span className="toast-detail">{toast.detail}</span>}
          </>
        )
        return (
          <div key={toast.id} className="toast-shell" style={shellStyle}>
            <div
              className={`toast toast-${toast.kind}${interactive ? ' toast-interactive' : ''}${toast.exiting ? ' toast-exiting' : ''}`}
              // Errors are assertive so screen readers read them immediately;
              // success/info are polite and queue behind any in-flight read.
              role={toast.kind === 'error' ? 'alert' : 'status'}
              aria-live={toast.kind === 'error' ? 'assertive' : 'polite'}
              // Hover pauses the auto-dismiss countdown so users get time to
              // read; the CSS background wash pauses in lockstep via :hover.
              onMouseEnter={() => { if (!toast.exiting) pause(toast.id) }}
              onMouseLeave={() => { if (!toast.exiting) resume(toast.id) }}
            >
              {/* Full-card countdown wash — only for auto-dismissing toasts.
                  Sticky toasts (durationMs === 0) show nothing. */}
              {toast.durationMs > 0 && (
                <span
                  className="toast-progress"
                  style={{ animationDuration: `${toast.durationMs}ms` }}
                  aria-hidden="true"
                />
              )}
              <span className="toast-icon" aria-hidden="true">
                {KIND_ICON[toast.kind]}
              </span>
              {inlineButton ? (
                // Whole-body click target. Native <button> so keyboard
                // users get focus + Enter/Space activation for free.
                <button
                  type="button"
                  className="toast-body toast-body-button"
                  onClick={handleAction}
                  disabled={toast.exiting}
                >
                  {body}
                </button>
              ) : (
                <div className="toast-body">{body}</div>
              )}
              {interactive && toast.actionLabel && (
                <button
                  type="button"
                  className="toast-action"
                  onClick={handleAction}
                  disabled={toast.exiting}
                >
                  {toast.actionLabel}
                </button>
              )}
              {toast.actions?.map((action) => (
                <button
                  key={action.label}
                  type="button"
                  className="toast-action"
                  onClick={() => {
                    action.onClick()
                    dismiss(toast.id)
                  }}
                  disabled={toast.exiting}
                >
                  {action.label}
                </button>
              ))}
              {!toast.hideDismiss && (
                <button
                  type="button"
                  className="toast-dismiss"
                  onClick={() => dismiss(toast.id)}
                  aria-label={t('toast.dismiss', { kind: t(KIND_LABEL[toast.kind]) })}
                  disabled={toast.exiting}
                >
                  <IconX size={12} />
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}