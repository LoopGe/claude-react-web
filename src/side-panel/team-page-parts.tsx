// TeamPage presentational subcomponents extracted from TeamPage.tsx.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { TFunction } from '../i18n/useT'
import type { TeamTask } from '../../shared/team'
import { Checkbox } from '../components/ui/FormControls'
import { toggleDep } from './team-page-helpers'

/** Render `inline code` spans (backticks) as <code>; everything else stays
 *  plain text. Zero-dependency and injection-free (React escapes text). */
function renderInlineCode(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`)/g).map((part, index) => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return <code key={index} className="team-message-code">{part.slice(1, -1)}</code>
    }
    return part
  })
}

/** Message body with the demo'd fold behavior: notices clamp to one line and
 *  ordinary messages to four lines; the toggle appears when the clamped body
 *  actually overflows (measured after layout, re-checked on resize) or when
 *  the text has more than four explicit lines. Notices always offer the
 *  toggle so a one-line preview is never a dead end. Expand state lives in
 *  TeamPage (local component state, not persisted). */
export function TeamMessageBody({
  text,
  notice,
  expanded,
  expandLabel,
  collapseLabel,
  onToggle,
}: {
  text: string
  notice: boolean
  expanded: boolean
  expandLabel: string
  collapseLabel: string
  onToggle: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [overflowing, setOverflowing] = useState(false)
  const multiline = text.split('\n').length > 4
  const canToggle = notice || overflowing || multiline
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || expanded) return
    const measure = () => setOverflowing(el.scrollHeight > el.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded, text])
  return (
    <>
      <div
        ref={ref}
        className={`team-message-text${notice ? ' notice' : ''}${expanded ? '' : ' is-clamped'}`}
      >
        {renderInlineCode(text)}
      </div>
      {canToggle && (
        <button
          type="button"
          className="team-message-expand"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? collapseLabel : expandLabel}
        </button>
      )}
    </>
  )
}

export interface TaskDraft {
  subject: string
  description: string
  blockedBy: string[]
  writeScopes: string
  acceptanceCriteria: string
}

export const EMPTY_TASK_DRAFT = (): TaskDraft => ({
  subject: '',
  description: '',
  blockedBy: [],
  writeScopes: '',
  acceptanceCriteria: '',
})


/** Shared create/edit task fields (subject, description, owner slot,
 *  write scopes, dependency checkboxes). */
export function TaskDraftFields({
  t,
  draft,
  disabled,
  onChange,
  depCandidates,
  ownerField,
  writeScopesLabel,
}: {
  t: TFunction<'chat'>
  draft: TaskDraft
  disabled: boolean
  onChange: (update: (prev: TaskDraft) => TaskDraft) => void
  depCandidates: TeamTask[]
  ownerField: ReactNode
  writeScopesLabel: string
}) {
  return (
    <>
      <label className="team-field">
        <span>{t('team.taskSubject')}</span>
        <input
          className="input"
          value={draft.subject}
          disabled={disabled}
          onChange={(e) => onChange((prev) => ({ ...prev, subject: e.target.value }))}
        />
      </label>
      <label className="team-field">
        <span>{t('team.taskDescription')}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.description}
          disabled={disabled}
          onChange={(e) => onChange((prev) => ({ ...prev, description: e.target.value }))}
        />
      </label>
      {ownerField}
      <label className="team-field">
        <span>{writeScopesLabel}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.writeScopes}
          disabled={disabled}
          onChange={(e) => onChange((prev) => ({ ...prev, writeScopes: e.target.value }))}
        />
      </label>
      <label className="team-field">
        <span>{t('team.acceptanceCriteria')}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.acceptanceCriteria}
          disabled={disabled}
          placeholder={t('team.acceptanceCriteriaPlaceholder')}
          onChange={(e) => onChange((prev) => ({ ...prev, acceptanceCriteria: e.target.value }))}
        />
      </label>
      {depCandidates.length > 0 && (
        <div className="team-field">
          <span>{t('team.taskBlockedBy')}</span>
          <div className="team-dep-list">
            {depCandidates.map((other) => (
              <label key={other.id} className="team-dep-item">
                <Checkbox
                  checked={draft.blockedBy.includes(other.id)}
                  disabled={disabled}
                  onChange={() => onChange((prev) => ({ ...prev, blockedBy: toggleDep(prev.blockedBy, other.id) }))}
                />
                <span>{other.id} · {other.subject}</span>
              </label>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
