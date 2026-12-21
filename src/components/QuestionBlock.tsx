// One question block of the AskUserQuestion form: header/questions text plus
// single- or multi-select options and the free-text "Other" row.
//
// Extracted from QuestionDialog so the Team approvals card's inline question
// form renders the exact same option/keyboard/aria semantics without mounting
// the full-screen overlay.

import { Markdown } from './Markdown'
import type { QuestionSpec } from '../types'
import {
  IconCheckSquare,
  IconCircle,
  IconCircleDot,
  IconSquare,
} from './icons/ToolIcons'
import { useT } from '../i18n/useT'

export interface QuestionBlockProps {
  index: number
  question: QuestionSpec
  value: string | string[] | null
  onSingle: (label: string) => void
  onMulti: (label: string) => void
  otherActive: boolean
  otherText: string
  onOtherToggle: () => void
  onOtherTextChange: (text: string) => void
  /** Disable the option buttons and free-text input while a request is in flight. */
  disabled?: boolean
}

export function QuestionBlock({ index, question, value, onSingle, onMulti, otherActive, otherText, onOtherToggle, onOtherTextChange, disabled = false }: QuestionBlockProps) {
  const t = useT('transcript')
  const isMulti = question.multiSelect === true
  const selectedSet =
    value == null ? new Set<string>() : Array.isArray(value) ? new Set(value) : new Set([value])

  return (
    <div className="question-block">
      <div className="question-header">
        {question.header && <span className="pill question-chip">{question.header}</span>}
        <span className="question-index">{t('question.index', { index: index + 1 })}</span>
        {isMulti && <span className="question-mode">{t('question.multiSelect')}</span>}
      </div>
      <div className="question-text">{question.question}</div>
      <div
        className="question-options"
        role={isMulti ? undefined : 'radiogroup'}
        aria-label={isMulti ? undefined : question.question}
      >
        {(question.options ?? []).map((opt, optIdx) => {
          const selected = selectedSet.has(opt.label)
          return (
            <button
              key={opt.label}
              type="button"
              className={`question-option ${selected ? 'selected' : ''}`}
              disabled={disabled}
              onClick={() => (isMulti ? onMulti(opt.label) : onSingle(opt.label))}
              // Single-select options form a mutually exclusive group → expose
              // as radio (aria-checked) so screen readers announce "selected"
              // and convey that picking one un-others. Multi-select keeps
              // aria-pressed (toggle button) semantics.
              role={isMulti ? undefined : 'radio'}
              aria-checked={isMulti ? undefined : selected}
              aria-pressed={isMulti ? selected : undefined}
              // Arrow-key navigation for the radio group: focus + select the
              // next/prev option. (Tab still works as a fallback.)
              onKeyDown={
                isMulti
                  ? undefined
                  : (e) => {
                      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                      e.preventDefault()
                      const count = question.options.length + 1 // +1 for "Other"
                      const dir = e.key === 'ArrowDown' ? 1 : -1
                      const next = (optIdx + dir + count) % count
                      const root = (e.currentTarget.parentElement as HTMLElement)
                      const btns = root.querySelectorAll<HTMLButtonElement>('.question-option')
                      const target = btns[next]
                      if (target) {
                        target.focus()
                        // "Other" is the last button; selecting it just toggles
                        // the free-text field. Real options call onSingle.
                        if (next === question.options.length) {
                          if (!otherActive) onOtherToggle()
                        } else {
                          onSingle(question.options[next].label)
                        }
                      }
                    }
              }
            >
              <span className="question-option-marker" aria-hidden>
                {isMulti ? (selected ? <IconCheckSquare size={16} /> : <IconSquare size={16} />) : selected ? <IconCircleDot size={16} /> : <IconCircle size={16} />}
              </span>
              <div className="question-option-body">
                <div className="question-option-label">{opt.label}</div>
                {opt.description && (
                  <div className="question-option-desc">{opt.description}</div>
                )}
                {opt.preview && (
                  // SDK default preview format is markdown. If users enable
                  // the HTML variant via `toolConfig.askUserQuestion` they'd
                  // want raw HTML — but we don't currently set that option,
                  // so markdown is the safe default.
                  <div className="question-option-preview">
                    <Markdown text={opt.preview} />
                  </div>
                )}
              </div>
            </button>
          )
        })}
        {/* Other — free-text option.
         *
         * The toggle and the input are SIBLINGS, not nested. Earlier we
         * tried both <button>(input inside) and <div role=button>(input
         * inside): the first hits a Chrome bug where Space inside the
         * nested input activates the outer button (clearing the type
         * text), and the second violates the WAI-ARIA rule that role=
         * button must not contain interactive descendants (NVDA/VO read
         * the input value into the button's accessible name). A real
         * <button> sibling-of an <input> is plain, valid markup and
         * neither footgun applies. */}
        <button
          type="button"
          className={`question-option ${otherActive ? 'selected' : ''}`}
          disabled={disabled}
          onClick={onOtherToggle}
          role={isMulti ? undefined : 'radio'}
          aria-checked={isMulti ? undefined : otherActive}
          aria-pressed={isMulti ? otherActive : undefined}
          onKeyDown={
            isMulti
              ? undefined
              : (e) => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
                  e.preventDefault()
                  const count = question.options.length + 1
                  const dir = e.key === 'ArrowDown' ? 1 : -1
                  // "Other" is index `question.options.length`; wrap to the
                  // last real option on ArrowUp, first real option on ArrowDown.
                  const cur = question.options.length
                  const next = (cur + dir + count) % count
                  const root = (e.currentTarget.parentElement as HTMLElement)
                  const btns = root.querySelectorAll<HTMLButtonElement>('.question-option')
                  const target = btns[next]
                  if (target) {
                    target.focus()
                    onSingle(question.options[next].label)
                  }
                }
          }
        >
          <span className="question-option-marker" aria-hidden>
            {isMulti ? (otherActive ? <IconCheckSquare size={16} /> : <IconSquare size={16} />) : otherActive ? <IconCircleDot size={16} /> : <IconCircle size={16} />}
          </span>
          <div className="question-option-body">
            <div className="question-option-label">{t('question.dialog.other')}</div>
          </div>
        </button>
        {otherActive && (
          <input
            type="text"
            className="question-other-input"
            placeholder={t('question.dialog.otherPlaceholder')}
            aria-label={t('question.dialog.otherAria')}
            value={otherText}
            disabled={disabled}
            onChange={(e) => onOtherTextChange(e.target.value)}
            // Enter would trigger the dialog's outer focus-trap form
            // semantics or bubble to keyboard shortcuts; eat it so the
            // user can't accidentally submit while typing.
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.preventDefault()
            }}
            autoFocus
          />
        )}
      </div>
    </div>
  )
}
