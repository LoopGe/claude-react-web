// Shared form controls for the global settings modal tabs.

import { cloneElement, isValidElement, useId, useState } from 'react'
import type React from 'react'
import { useT } from '../../../i18n/useT'

/** Custom stepper replacing the native number input's spinner. The value is
 *  still editable by typing; only digits are accepted and the value is
 *  clamped to [min, max] when it loses focus. */
export function Stepper({
  value, onChange, min = 0, max, step = 1, suffix, ariaLabel,
}: {
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  suffix?: string
  ariaLabel: string
}) {
  const t = useT('settings')
  // null = not editing → show the prop value. While focused/typing we keep the
  // user's raw text so characters don't jump around as the prop updates.
  const [draft, setDraft] = useState<string | null>(null)
  const displayed = draft ?? String(value)

  /** Not the shared utils/clamp: rounds, maps NaN → min, and max is optional
   *  — stepper-specific input sanitizing for typed drafts. */
  const clampStepperDraft = (n: number) => {
    let v = Number.isFinite(n) ? Math.round(n) : min
    if (v < min) v = min
    if (max !== undefined && v > max) v = max
    return v
  }
  const commit = (raw: number) => {
    const next = clampStepperDraft(raw)
    setDraft(null)
    onChange(next)
  }
  const numericDraft = () => {
    if (draft == null || draft === '') return NaN
    return Number(draft)
  }
  const curValue = Number.isNaN(numericDraft()) ? value : clampStepperDraft(numericDraft())

  return (
    <div className="stepper">
      <button
        type="button"
        className="stepper-btn"
        aria-label={t('action.decrease', { label: ariaLabel })}
        disabled={value <= min}
        onClick={() => commit(curValue - step)}
      >−</button>
      <input
        className="stepper-input"
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        autoComplete="off"
        spellCheck={false}
        aria-label={ariaLabel}
        value={displayed}
        onChange={(e) => {
          // Digits only — this is a non-negative integer control.
          const raw = e.target.value.replace(/\D/g, '')
          setDraft(raw)
          if (raw !== '') {
            const n = Number(raw)
            if (n >= min && (max === undefined || n <= max)) onChange(n)
          }
        }}
        onBlur={() => {
          // Focus-then-blur without typing shouldn't touch the value. Only an
          // actual edit (draft set) is committed; an emptied field is restored
          // rather than snapped to the min.
          if (draft === null) return
          if (draft === '') { setDraft(null); return }
          commit(Number(draft))
        }}
      />
      {suffix && <span className="stepper-suffix">{suffix}</span>}
      <button
        type="button"
        className="stepper-btn"
        aria-label={t('action.increase', { label: ariaLabel })}
        disabled={max !== undefined && value >= max}
        onClick={() => commit(curValue + step)}
      >+</button>
    </div>
  )
}

// ── Shared primitives ────────────────────────────────────────────

export function Field({ label, hint, controlId, children }: { label: string; hint?: string; controlId?: string; children: React.ReactNode }) {
  // Link the visible label to the field's control (WCAG 1.3.1 / 3.3.2).
  // Field receives a single <input>/<select>/<textarea> child — give it a
  // stable generated id and point <label htmlFor> at it so clicking the
  // label focuses the control and ATs announce them as one unit.
  // Controls wrapped in a styling div (e.g. the model-select chevron wrapper)
  // aren't a direct child, so pass controlId and set id={controlId} on the
  // real control yourself — Field points the label at it either way.
  // Non-control children (a <div> model list, a toggle <button>, …) carry no
  // id — there's nothing to focus, so the label renders without htmlFor.
  const fieldId = useId()
  const isControl =
    isValidElement(children) &&
    (children.type === 'input' || children.type === 'select' || children.type === 'textarea')
  const linkedId = controlId ?? (isControl ? fieldId : undefined)
  const control = isControl
    ? cloneElement(children as React.ReactElement<{ id?: string }>, { id: fieldId })
    : children
  return (
    <div className="settings-field">
      <label htmlFor={linkedId}>{label}</label>
      {control}
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}
