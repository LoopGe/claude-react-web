// Generic confirmation dialog — used by destructive git operations
// (discard, amend, stash-drop, abort-merge, abort-rebase, branch
// checkout-with-conflict-resolution).
//
// Reuses the same .perm-overlay / .perm-card / .modal-* CSS family that
// PermissionDialog and QuestionDialog use; styling consistency comes
// from there rather than per-dialog overrides.
//
// Behaviour:
//   - Esc cancels (calls onCancel)
//   - Enter on the confirm button confirms when NOT destructive. For
//     destructive dialogs the initial focus lands on Cancel instead, so a
//     reflexive Enter can't fire the destructive action.
//   - Both buttons disabled while `busy` is true
//   - The confirm button gains `.btn-danger` styling when destructive

import { useState } from 'react'
import { Overlay } from './Overlay'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useT } from '../i18n/useT'
import { Checkbox } from './ui/FormControls'

interface Props {
  title: string
  /** ReactNode so callers can render multi-line text or `<code>file/path</code>`
   *  for clarity, without us trying to parse markdown. */
  message: React.ReactNode
  confirmLabel: string
  cancelLabel?: string
  /** When true, the confirm button gets red `.btn-danger` styling.
   *  Use for any operation that loses work (discard, drop, abort). */
  destructive?: boolean
  /** When true, both buttons are disabled — used for the brief window
   *  between click and the server's response landing. */
  busy?: boolean
  /** When true, only the confirm button is disabled (Cancel stays active).
   *  Use when the action is temporarily unavailable but the user can still
   *  dismiss the dialog. */
  confirmDisabled?: boolean
  /** Hint text shown when confirmDisabled is true, explaining why. */
  confirmDisabledHint?: string
  /** Optional checkbox rendered below the message (e.g. "permanently
   *  delete"). When `checkboxLabel` is set, the checkbox is controlled:
   *  `checkboxChecked` is its state and `onCheckboxChange` flips it.
   *  Undefined = no checkbox (the default; existing callers unaffected). */
  checkboxLabel?: string
  checkboxChecked?: boolean
  onCheckboxChange?: (checked: boolean) => void
  /** Uncontrolled variant of `checkboxLabel`'s checkbox: the dialog owns the
   *  toggle state and hands the live value to `onConfirm`. Ignored when
   *  `onCheckboxChange` is set (that caller owns the state). */
  checkboxDefaultChecked?: boolean
  /** Called on confirm-button click; receives the checkbox value (false when
   *  the dialog has no checkbox). Returning a promise blocks the next click
   *  until it settles, but does NOT auto-close the dialog — the caller is
   *  expected to update state to unmount it. */
  onConfirm: (checkboxChecked: boolean) => void | Promise<void>
  onCancel: () => void
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  destructive = false,
  busy = false,
  confirmDisabled = false,
  confirmDisabledHint,
  checkboxLabel,
  checkboxChecked = false,
  onCheckboxChange,
  checkboxDefaultChecked = false,
  onConfirm,
  onCancel,
}: Props) {
  const t = useT('common')
  const resolvedCancelLabel = cancelLabel ?? t('action.cancel')
  // Uncontrolled checkbox state (the shared dialog hosts have no place to keep
  // per-dialog state; the controlled pair above stays for callers that do).
  const [uncontrolledChecked, setUncontrolledChecked] = useState(checkboxDefaultChecked)
  const checked = onCheckboxChange ? checkboxChecked : uncontrolledChecked
  const handleCheckboxChange = (next: boolean) => {
    if (onCheckboxChange) onCheckboxChange(next)
    else setUncontrolledChecked(next)
  }
  // Same overlay scrollbar every other dialog uses; without it the body shows
  // the native 10px scrollbar when the panel-scoped card cap binds (a long
  // message in a short panel). Both axes: the message has no overflow-wrap, so
  // a long unbreakable path/URL can overflow horizontally — hiding the native
  // bar must not remove that axis's only mouse affordance.
  const setBodyOs = useOverlayScrollbar({ orientation: 'both', autoHide: 'leave' })
  // Open/close motion is driven by motion.div + AnimatePresence (the caller
  // gates mount on the confirm state). Mirrors the old overlay-backdrop/panel
  // keyframes via useOverlayMotion (Overlay's motion mode); reduced motion
  // snaps both. The busy guards (`canCloseOnEscape` / `canCloseOnBackdrop`)
  // swallow Esc / backdrop clicks while `busy` without falling through to a
  // parent overlay or App's interrupt chain.
  //
  // restoreFocus: true (Overlay default) — ConfirmDialog is opened from a real
  // trigger button (a destructive git action, a delete, etc). Without restore
  // the keyboard user's focus lands on <body> after the dialog closes and the
  // next Tab restarts from the top of the document.
  return (
    <Overlay
      variant="perm"
      ariaLabel={title}
      motion="motion"
      onClose={onCancel}
      canCloseOnEscape={() => !busy}
      canCloseOnBackdrop={() => !busy}
    >
      <div className="modal-header">
        <h3>{title}</h3>
      </div>
      <div className="modal-section" ref={setBodyOs}>
        <div className="confirm-dialog-message">{message}</div>
        {checkboxLabel && (
          <label className="confirm-dialog-checkbox">
            <Checkbox
              checked={checked}
              onChange={(e) => handleCheckboxChange(e.target.checked)}
              disabled={busy}
            />
            {checkboxLabel}
          </label>
        )}
      </div>
      {confirmDisabled && confirmDisabledHint && (
        <p className="confirm-dialog-hint">{confirmDisabledHint}</p>
      )}
      <div className="modal-footer">
        <button
          type="button"
          className="btn"
          onClick={onCancel}
          disabled={busy}
          // Destructive dialogs focus Cancel — the first Enter must be a
          // deliberate choice, never a reflex that fires the destructive
          // action ("Discard", "Drop stash", "Abort merge", …).
          autoFocus={destructive}
        >
          {resolvedCancelLabel}
        </button>
        <button
          type="button"
          className={destructive ? 'btn btn-danger-solid' : 'btn btn-primary'}
          onClick={() => { void onConfirm(checked) }}
          disabled={busy || confirmDisabled}
          // Non-destructive dialogs focus confirm so Enter confirms.
          autoFocus={!destructive}
        >
          {busy ? t('state.working') : confirmLabel}
        </button>
      </div>
    </Overlay>
  )
}
