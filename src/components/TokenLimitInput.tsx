// One numeric token limit edited inside a settings card: a model row's context
// window / output cap, or the profile's default output cap. The stored value is
// tokens; the input accepts the same human units the rest of the UI displays
// (`1M`, `128K`) and commits on Enter/blur. Clearing the field removes the
// setting, which returns the route to the next tier (discovery / profile /
// global / fallback). The caller owns all copy and the stored state.

import { useId, useState } from 'react'
import { formatContextSize, parseContextSize } from '../utils/context-size'
import { cx } from '../utils/cx'

export function TokenLimitInput({
  idSuffix,
  value,
  onCommit,
  disabled,
  label,
  ariaLabel,
  placeholder,
  invalidText,
  hint,
}: {
  /** Distinguishes multiple inputs inside one editing surface. */
  idSuffix: string
  value: number | undefined
  onCommit: (value: number | undefined) => void
  disabled: boolean
  label: string
  ariaLabel: string
  placeholder: string
  invalidText: string
  hint: string
}) {
  const id = useId()
  // null = show the committed value; a string = the user's in-flight edit.
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? (value === undefined ? '' : formatContextSize(value))
  // Empty is valid (it removes the override). A trailing decimal point is a
  // half-typed number, not an error. Anything else must parse.
  const pendingDecimal = draft !== null && /^\d[\d,]*\.$/.test(draft.trim())
  const invalid = draft !== null && draft.trim() !== '' && !pendingDecimal &&
    parseContextSize(draft) === undefined

  const commit = () => {
    if (draft === null) return
    const raw = draft.trim()
    setDraft(null)
    if (raw === '') {
      onCommit(undefined)
      return
    }
    const parsed = parseContextSize(raw)
    // Invalid input reverts to the stored value instead of writing a number
    // the server would refuse anyway.
    if (parsed !== undefined) onCommit(parsed)
  }

  return (
    <div className={cx('settings-cap-field', invalid && 'is-invalid')}>
      <label className="settings-cap-field-label" htmlFor={`${id}-${idSuffix}`}>
        {label}
      </label>
      <input
        className="input settings-model-limit-input"
        id={`${id}-${idSuffix}`}
        value={shown}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            // Enter confirms an in-flight IME composition — committing here
            // would save a half-composed value.
            if (e.nativeEvent.isComposing) return
            e.preventDefault()
            commit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            setDraft(null)
          }
        }}
        spellCheck={false}
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        aria-describedby={`${id}-${idSuffix}-hint`}
        disabled={disabled}
      />
      <span
        className={cx('hint', 'settings-cap-field-hint', invalid && 'is-invalid')}
        id={`${id}-${idSuffix}-hint`}
      >
        {invalid ? invalidText : hint}
      </span>
    </div>
  )
}