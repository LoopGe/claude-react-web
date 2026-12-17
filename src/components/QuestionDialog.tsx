// Interactive dialog for the SDK's AskUserQuestion tool.
//
// Rendered by <Chat /> when a session has a pending PermissionRequest of
// kind 'question'. Mirrors PermissionDialog's in-panel overlay style so
// one panel can prompt while the other two stay interactive.
//
// The tool's input has a `questions: QuestionSpec[]` array. Each question
// is either single- or multi-select. The user can also skip any question,
// which is reported back to the model as `answer: null`.
//
// We submit an answers array aligned positionally with the questions. The
// server's canUseTool interceptor resolves the SDK's deny branch with a
// JSON payload containing these answers — the model reads it as the tool
// result. See server/session-manager.ts `answerQuestion` for the wire
// format.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Markdown } from './Markdown'
import type { PermissionRequest, QuestionSpec } from '../types'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { Overlay } from './Overlay'
import {
  IconAlertTriangle,
  IconCheckSquare,
  IconCircle,
  IconCircleDot,
  IconMessageCircle,
  IconMinus,
  IconMonitor,
  IconShield,
  IconSquare,
} from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { useLocalizedText } from '../i18n/localizedText'
import { APPROVAL_ANSWER, type ApprovalAnswer } from '../../shared/permission-request'

/** Narrowed to the question variant of the union. */
type QuestionRequest = Extract<PermissionRequest, { kind: 'question' }>

/** In-progress answer state for one question dialog. Lifted out of the
 *  component so Chat can persist it across minimize/re-open (the dialog
 *  unmounts when minimized, so its local state would otherwise be lost). */
export interface QuestionDraft {
  choices: Array<string | string[] | null>
  otherActive: boolean[]
  otherTexts: string[]
}

interface Props {
  open?: boolean
  request: QuestionRequest
  /** Array of per-question answers. Indices align with `request.questions`.
   *  Single-select answers are a label string; multi-select are string[];
   *  null means the user explicitly skipped. */
  onSubmit: (answers: Array<string | string[] | null>) => void
  onClarify: (feedback: string) => void
  /** Cancelling skips all questions (each becomes null). Lets the model
   *  continue with no guidance rather than blocking forever. */
  onSkipAll: () => void
  /** Hide the dialog without resolving the request. The question stays
   *  pending; the inline message card can re-open it later. */
  onMinimize: () => void
  /** Restore previously-entered answers (from a prior minimize). When
   *  undefined the dialog starts blank. */
  initialDraft?: QuestionDraft
  /** Fired on every answer change so Chat can persist the draft for
   *  restore-after-minimize. */
  onDraftChange?: (draft: QuestionDraft) => void
}

export function QuestionDialog({ open = true, request, onSubmit, onClarify, onSkipAll, onMinimize, initialDraft, onDraftChange }: Props) {
  const t = useT('transcript')
  const localize = useLocalizedText()
  // Plugin-originated approvals reuse this dialog's overlay shell but render a
  // dedicated decision layout (no question options, no free text, no minimize:
  // there is no inline tool card to reopen a minimized approval from).
  const approval = request.approval
  const isApproval = approval !== undefined
  const approvalTitle = approval ? localize(approval.title) ?? '' : ''
  const approvalDetail = approval ? localize(approval.detail) : undefined
  const approvalWarning = approval ? localize(approval.warning) : undefined
  const subjectIcon = approval?.subject?.icon
  // A data URL can pass shape validation yet fail to decode; fall back to the
  // generic glyph instead of showing a broken image.
  const [failedIcon, setFailedIcon] = useState<string | null>(null)
  // Map question index → chosen label (or array for multi-select).
  // `null` means the user hasn't chosen anything for this question yet —
  // treated as "skip" on submit.
  const [choices, setChoices] = useState<Array<string | string[] | null>>(() =>
    initialDraft?.choices ?? (request.questions ?? []).map(() => null),
  )
  // Track which questions have "Other" mode active and the custom text.
  const [otherActive, setOtherActive] = useState<boolean[]>(() =>
    initialDraft?.otherActive ?? (request.questions ?? []).map(() => false),
  )
  const [otherTexts, setOtherTexts] = useState<string[]>(() =>
    initialDraft?.otherTexts ?? (request.questions ?? []).map(() => ''),
  )
  // `busy` guards against a double-submit in the one-frame window between
  // the click and the parent unmounting this dialog (it optimistically
  // drops the request from the pending queue on submit).
  const [busy, setBusy] = useState(false)
  const [clarifying, setClarifying] = useState(false)
  const [feedback, setFeedback] = useState('')
  const feedbackRef = useRef<HTMLTextAreaElement>(null)
  // One persistent scroll body whose content swaps between the questions list
  // and the clarification textarea (a single box keeps the height tween's start
  // point across the swap). Same overlay scrollbar every other dialog uses;
  // without it the body shows the native 10px scrollbar instead of the floating
  // thumb.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)

  // Persist the in-progress draft upward (keyed by request id in Chat) so
  // minimizing then re-opening restores the user's selections. Keep the
  // callback in a ref so this effect depends only on the answer state.
  const onDraftChangeRef = useRef(onDraftChange)
  useLayoutEffect(() => {
    onDraftChangeRef.current = onDraftChange
  })
  useEffect(() => {
    onDraftChangeRef.current?.({ choices, otherActive, otherTexts })
  }, [choices, otherActive, otherTexts])

  const setSingle = (qIdx: number, label: string) => {
    setChoices((prev) => {
      const next = prev.slice()
      // Toggle off if the user clicks the same option twice.
      next[qIdx] = prev[qIdx] === label ? null : label
      return next
    })
    // Deactivate "Other" when a preset option is chosen (single-select).
    setOtherActive((prev) => {
      if (!prev[qIdx]) return prev
      const next = prev.slice()
      next[qIdx] = false
      return next
    })
    setOtherTexts((prev) => {
      if (!prev[qIdx]) return prev
      const next = prev.slice()
      next[qIdx] = ''
      return next
    })
  }

  const toggleMulti = (qIdx: number, label: string) => {
    setChoices((prev) => {
      const cur = Array.isArray(prev[qIdx]) ? (prev[qIdx] as string[]) : []
      const next = prev.slice()
      next[qIdx] = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]
      // Empty array is treated as "skip" on submit — collapse to null so
      // the wire payload is consistent.
      if (Array.isArray(next[qIdx]) && (next[qIdx] as string[]).length === 0) {
        next[qIdx] = null
      }
      return next
    })
  }

  const toggleOther = (qIdx: number) => {
    setOtherActive((prev) => {
      const next = prev.slice()
      const activating = !prev[qIdx]
      next[qIdx] = activating
      if (!activating) {
        // Turning off "Other" — clear the text and remove custom answer from choices.
        setOtherTexts((t) => {
          const nt = t.slice()
          nt[qIdx] = ''
          return nt
        })
        setChoices((c) => {
          const nc = c.slice()
          const cur = nc[qIdx]
          if (typeof cur === 'string') {
            nc[qIdx] = null
          } else if (Array.isArray(cur)) {
            // Remove any entries that aren't preset labels.
            const presetLabels = new Set(
              (request.questions[qIdx].options ?? []).map((o) => o.label),
            )
            const filtered = cur.filter((v) => presetLabels.has(v))
            nc[qIdx] = filtered.length > 0 ? filtered : null
          }
          return nc
        })
      } else {
        // Activating "Other" for single-select — deselect preset options.
        if (!request.questions[qIdx].multiSelect) {
          setChoices((c) => {
            const nc = c.slice()
            nc[qIdx] = null
            return nc
          })
        }
      }
      return next
    })
  }

  const setOtherText = (qIdx: number, text: string) => {
    setOtherTexts((prev) => {
      const next = prev.slice()
      next[qIdx] = text
      return next
    })
    // Update choices with the custom text.
    setChoices((prev) => {
      const nc = prev.slice()
      const isMulti = request.questions[qIdx].multiSelect === true
      if (!isMulti) {
        nc[qIdx] = text || null
      } else {
        // For multi-select, replace previous custom text in the array.
        const presetLabels = new Set(
          (request.questions[qIdx].options ?? []).map((o) => o.label),
        )
        const existing = Array.isArray(nc[qIdx]) ? (nc[qIdx] as string[]) : []
        const presetPicks = existing.filter((v) => presetLabels.has(v))
        if (text) {
          presetPicks.push(text)
        }
        nc[qIdx] = presetPicks.length > 0 ? presetPicks : null
      }
      return nc
    })
  }

  const submit = useCallback(() => {
    if (!open || busy) return
    setBusy(true)
    onSubmit(choices)
  }, [busy, choices, onSubmit, open])

  const decideApproval = useCallback((answer: ApprovalAnswer) => {
    if (!open || busy) return
    setBusy(true)
    onSubmit([answer])
  }, [busy, onSubmit, open])

  const clarify = useCallback(() => {
    const text = feedback.trim()
    if (!open || busy || !text) return
    setBusy(true)
    onClarify(text)
  }, [busy, feedback, onClarify, open])

  const cancel = useCallback(() => {
    if (!open || busy) return
    if (clarifying) {
      setClarifying(false)
      setFeedback('')
      return
    }
    setBusy(true)
    onSkipAll()
  }, [busy, clarifying, onSkipAll, open])

  const enterClarification = useCallback(() => {
    if (busy) return
    setClarifying(true)
    requestAnimationFrame(() => feedbackRef.current?.focus())
  }, [busy])

  // Escape cancels/skips — routed through the Overlay (escapeBehavior=
  // "custom" → onEscape=cancel, gated by canCloseOnEscape while busy) so it
  // never falls through to the global handler that would interrupt the
  // session instead. In clarifying mode Esc just backs out to the questions.

  // Require at least one question to have a non-null answer, otherwise
  // "Submit" is equivalent to "Cancel" and we'd rather the user hit the
  // explicit skip button.
  const hasAnyAnswer = choices.some((c) => c != null)

  // The body swaps between the questions list and the clarification textarea,
  // and each "Other" free-text input mounts a row; tween the height instead of
  // jumping. The measure caps at the .perm-card ceiling (pin-independent); the
  // observer watches the content-sized wrapper (option-preview markdown settles
  // async). The key captures the clarifying swap and which Other inputs are open.
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.perm-card') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [])
  useAutoHeightTransition(
    bodyRef,
    isApproval
      ? `${request.id}|approval`
      : `${request.id}|${clarifying}|${otherActive.join(',')}|${(request.questions ?? []).length}`,
    { measureTargetHeight: measureBodyHeight, observe: bodyContentRef },
  )

  return (
    <Overlay
      variant="perm"
      ariaLabel={isApproval ? t('question.approval.dialogLabel') : t('question.answer')}
      open={open}
      onClose={cancel}
      backdropDismiss={false}
      escapeBehavior="custom"
      onEscape={cancel}
      canCloseOnEscape={() => !busy}
      focusEscapeSelector=".chat-panel"
      trapRefTarget="backdrop"
    >
      <div className="modal-header">
        <h3 className="u-flex u-items-center u-gap-2-5">
          <span aria-hidden className="u-inline-flex">
            {isApproval ? <IconShield size={16} /> : <IconMessageCircle size={16} />}
          </span>
          {isApproval ? t('question.approval.heading') : t('question.answer')}
        </h3>
        {!isApproval && request.origin !== 'plugin' && (
          <button
            type="button"
            className="btn-icon"
            onClick={onMinimize}
            disabled={busy}
            aria-label={t('dialog.minimize')}
            title={t('question.dialog.minimizeHint')}
          >
            <IconMinus size={14} />
          </button>
        )}
      </div>

      <div className="modal-section question-body" ref={bodyRefMerged}>
        <div className="question-body-content" ref={bodyContentRef} role="presentation">
          {isApproval ? (
            <div className="approval-block">
              <div className="question-text">{approvalTitle}</div>
              {approval.subject && (
                <div className="approval-subject">
                  {subjectIcon !== undefined && failedIcon !== subjectIcon ? (
                    <img
                      className="approval-subject-icon"
                      src={subjectIcon}
                      alt=""
                      width={32}
                      height={32}
                      draggable={false}
                      onError={() => setFailedIcon(subjectIcon)}
                    />
                  ) : (
                    <span className="approval-subject-fallback" aria-hidden>
                      <IconMonitor size={20} />
                    </span>
                  )}
                  <span className="approval-subject-text">
                    <span className="approval-subject-name">{approval.subject.name}</span>
                    {approval.subject.detail && (
                      <span className="approval-subject-detail">{approval.subject.detail}</span>
                    )}
                  </span>
                </div>
              )}
              {approvalDetail && <p className="approval-detail">{approvalDetail}</p>}
              {approvalWarning && (
                <div className="approval-warning" role="note">
                  <span className="approval-warning-icon" aria-hidden>
                    <IconAlertTriangle size={16} />
                  </span>
                  <span>{approvalWarning}</span>
                </div>
              )}
            </div>
          ) : clarifying ? (
            <>
              <label className="hint" htmlFor="question-clarification">{t('question.dialog.clarifyLabel')}</label>
              <textarea
                ref={feedbackRef}
                id="question-clarification"
                className="textarea question-clarify-input"
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder={t('question.dialog.clarifyPlaceholder')}
                maxLength={4000}
                rows={5}
                disabled={busy}
              />
            </>
          ) : (
            (request.questions ?? []).map((q, qIdx) => (
              <QuestionBlock
                key={qIdx}
                index={qIdx}
                question={q}
                value={choices[qIdx]}
                onSingle={(label) => setSingle(qIdx, label)}
                onMulti={(label) => toggleMulti(qIdx, label)}
                otherActive={otherActive[qIdx]}
                otherText={otherTexts[qIdx]}
                onOtherToggle={() => toggleOther(qIdx)}
                onOtherTextChange={(text) => setOtherText(qIdx, text)}
              />
            ))
          )}
        </div>
      </div>

      {isApproval ? (
        <div className="modal-footer u-col u-items-stretch u-gap-2">
          <span className="hint u-text-center">
            {approval.remember ? t('question.approval.rememberHint') : t('question.approval.sessionHint')}
          </span>
          <div className="question-actions decision-actions">
            <button
              className="btn btn-primary"
              onClick={() => decideApproval(APPROVAL_ANSWER.allowSession)}
              disabled={busy}
            >
              {t('question.approval.allowSession')}
            </button>
            <button className="btn" onClick={() => decideApproval(APPROVAL_ANSWER.deny)} disabled={busy}>
              {t('question.approval.deny')}
            </button>
          </div>
          {approval.remember && (
            <div className="question-actions decision-actions">
              <button
                className="btn"
                onClick={() => decideApproval(APPROVAL_ANSWER.allowAlways)}
                disabled={busy}
              >
                {t('question.approval.allowAlways')}
              </button>
              <button
                className="btn"
                onClick={() => decideApproval(APPROVAL_ANSWER.denyAlways)}
                disabled={busy}
              >
                {t('question.approval.denyAlways')}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="modal-footer u-col u-items-stretch u-gap-2">
          <span className="hint u-text-center">
            {clarifying ? t('question.dialog.clarifyHint') : t('question.dialog.answersHint')}
          </span>
          <div className="question-actions decision-actions">
            <button
              className="btn btn-primary"
              onClick={clarifying ? clarify : submit}
              disabled={busy || (clarifying ? !feedback.trim() : !hasAnyAnswer)}
            >
              {clarifying ? t('question.dialog.sendClarification') : t('question.dialog.sendAnswers')}
            </button>
            {!clarifying && (
              <button className="btn" onClick={enterClarification} disabled={busy}>
                {t('question.dialog.chatAbout')}
              </button>
            )}
            <button
              className="btn"
              onClick={cancel}
              disabled={busy}
              title={clarifying ? t('question.dialog.backHint') : t('question.dialog.skipAllHint')}
            >
              {clarifying ? t('dialog.back') : t('question.dialog.skipAll')}
            </button>
          </div>
        </div>
      )}
    </Overlay>
  )
}

interface BlockProps {
  index: number
  question: QuestionSpec
  value: string | string[] | null
  onSingle: (label: string) => void
  onMulti: (label: string) => void
  otherActive: boolean
  otherText: string
  onOtherToggle: () => void
  onOtherTextChange: (text: string) => void
}

function QuestionBlock({ index, question, value, onSingle, onMulti, otherActive, otherText, onOtherToggle, onOtherTextChange }: BlockProps) {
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
