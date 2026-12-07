// One model row's context-window override. The stored value is tokens; the
// input accepts the same human units the rest of the UI displays (`1M`,
// `128K`) and commits on Enter/blur. Clearing the field removes the override,
// which returns the route to endpoint discovery / the 1M fallback.

import { useState } from 'react'
import { formatContextSize, parseContextSize } from '../utils/context-size'
import { useT } from '../i18n/useT'

export function ModelContextSizeInput({
  model,
  value,
  onCommit,
  disabled,
}: {
  model: string
  value: number | undefined
  onCommit: (value: number | undefined) => void
  disabled: boolean
}) {
  const t = useT('settings')
  // null = show the committed value; a string = the user's in-flight edit.
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? (value === undefined ? '' : formatContextSize(value))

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
    <label className="settings-model-context">
      <span className="settings-model-cap-key">{t('profiles.contextSize')}</span>
      <input
        className="input settings-model-context-input"
        value={shown}
        placeholder={t('profiles.contextSizePlaceholder')}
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
        aria-label={t('profiles.contextSizeAria', { model })}
        disabled={disabled}
      />
    </label>
  )
}
