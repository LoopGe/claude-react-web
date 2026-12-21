// Inline question form for the Team approvals card.
//
// Renders the same per-question blocks and answer shaping as QuestionDialog
// (shared QuestionBlock + useQuestionDraft) without the full-screen overlay,
// so a teammate's AskUserQuestion can be answered from the lead's Team page.

import { useState } from 'react'
import type { PermissionRequest } from '../types'
import { useT } from '../i18n/useT'
import { useQuestionDraft } from '../hooks/useQuestionDraft'
import { QuestionBlock } from '../components/QuestionBlock'
import type { QuestionAnswer } from '../utils/question-draft'

export type InlineQuestionRequest = Extract<PermissionRequest, { kind: 'question' }>

interface Props {
  request: InlineQuestionRequest
  disabled: boolean
  onSubmit: (answers: QuestionAnswer[]) => void
  onClarify: (feedback: string) => void
  onSkipAll: () => void
}

export function TeamApprovalQuestionForm({ request, disabled, onSubmit, onClarify, onSkipAll }: Props) {
  const t = useT('transcript')
  const { draft, setSingle, toggleMulti, toggleOther, setOtherText, hasAnyAnswer } =
    useQuestionDraft(request.questions)
  const [clarifying, setClarifying] = useState(false)
  const [feedback, setFeedback] = useState('')
  const questions = request.questions ?? []
  const clarifyId = `team-approval-clarify-${request.id}`

  return (
    <div className="team-approval-details">
      {clarifying ? (
        <>
          <label className="hint" htmlFor={clarifyId}>
            {t('question.dialog.clarifyLabel')}
          </label>
          <textarea
            id={clarifyId}
            className="textarea question-clarify-input"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder={t('question.dialog.clarifyPlaceholder')}
            maxLength={4000}
            rows={3}
            disabled={disabled}
          />
        </>
      ) : (
        questions.map((q, qIdx) => (
          <QuestionBlock
            key={qIdx}
            index={qIdx}
            question={q}
            value={draft.choices[qIdx]}
            onSingle={(label) => setSingle(qIdx, label)}
            onMulti={(label) => toggleMulti(qIdx, label)}
            otherActive={draft.otherActive[qIdx]}
            otherText={draft.otherTexts[qIdx]}
            onOtherToggle={() => toggleOther(qIdx)}
            onOtherTextChange={(text) => setOtherText(qIdx, text)}
            disabled={disabled}
          />
        ))
      )}
      <div className="team-approval-actions">
        {clarifying ? (
          <>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={disabled || !feedback.trim()}
              onClick={() => onClarify(feedback.trim())}
            >
              {t('question.dialog.sendClarification')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => {
                setClarifying(false)
                setFeedback('')
              }}
            >
              {t('dialog.back')}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={disabled || !hasAnyAnswer}
              onClick={() => onSubmit(draft.choices)}
            >
              {t('question.dialog.sendAnswers')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => setClarifying(true)}
            >
              {t('question.dialog.chatAbout')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={onSkipAll}
              title={t('question.dialog.skipAllHint')}
            >
              {t('question.dialog.skipAll')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}
