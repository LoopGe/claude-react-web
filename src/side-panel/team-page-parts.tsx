// TeamPage presentational subcomponents extracted from TeamPage.tsx.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { TFunction } from '../i18n/useT'
import type { LocaleId } from '../../shared/i18n/locales'
import type { TeamTask, TeamTaskReport as TeamTaskReportData, TeamTaskVerification as TeamTaskVerificationData } from '../../shared/team'
import { Checkbox } from '../components/ui/FormControls'
import { formatFullTimestamp, formatRelativeFromMsLocalized } from '../utils/format'
import {
  parseReportSummary,
  reportOutcomeLabel,
  teamMemberInitials,
  teamMemberTone,
  toggleDep,
  verificationDecisionLabel,
} from './team-page-helpers'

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

/** Report/criteria markup: inline `code` plus **bold** runs. Kept separate
 *  from the message renderer so free-text messages never pick up bold. */
function renderInlineMarkup(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, index) => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return <code key={index} className="team-message-code">{part.slice(1, -1)}</code>
    }
    if (part.length >= 4 && part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>
    }
    return part
  })
}

/** Two-letter initials avatar tinted with the member's stable identity tone.
 *  Decorative: the member name always renders next to it. */
export function TeamAvatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' }) {
  const tone = teamMemberTone(name)
  return (
    <span
      className={`team-avatar team-avatar-${size} team-tone-${tone}`}
      aria-hidden="true"
    >
      {teamMemberInitials(name)}
    </span>
  )
}

const CRITERIA_VISIBLE = 3
const TESTS_VISIBLE = 3

/** Acceptance criteria checklist: shows the first three items and folds the
 *  rest behind a "Show N more" toggle (all items stay mounted). */
export function TeamTaskCriteria({ items, t }: { items: readonly string[]; t: TFunction<'chat'> }) {
  const [expanded, setExpanded] = useState(false)
  const hiddenCount = Math.max(0, items.length - CRITERIA_VISIBLE)
  return (
    <div className="team-task-section">
      <div className="team-task-detail-head">
        <span className="team-task-detail-title">{t('team.acceptanceCriteria')}</span>
      </div>
      <ul className={`team-task-criteria-list${expanded ? '' : ' is-folded'}`}>
        {items.map((item, index) => (
          <li key={index}>{renderInlineMarkup(item)}</li>
        ))}
      </ul>
      {hiddenCount > 0 && (
        <button
          type="button"
          className="team-fold-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('team.showLess') : t('team.showMoreCount', { count: hiddenCount })}
        </button>
      )}
    </div>
  )
}

/** Report summary rendered as lightweight markdown (paragraphs, lists,
 *  sub-headings, inline code/bold), clamped to four lines with a fade until
 *  expanded. Replaces the old fixed-height inner scroller. */
export function TeamReportSummary({ text, t }: { text: string; t: TFunction<'chat'> }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)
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
  const blocks = parseReportSummary(text)
  if (blocks.length === 0) return null
  const clamped = !expanded && overflowing
  return (
    <>
      <div className={`team-report-summary-wrap${clamped ? ' is-clamped' : ''}`}>
        <div ref={ref} className={`team-report-summary${expanded ? '' : ' is-clamped'}`}>
          {blocks.map((block, index) => {
            if (block.kind === 'subhead') {
              return <p key={index} className="team-report-sub">{renderInlineMarkup(block.text)}</p>
            }
            if (block.kind === 'list') {
              return (
                <ul key={index} className="team-report-list">
                  {block.items.map((item, itemIndex) => (
                    <li key={itemIndex}>{renderInlineMarkup(item)}</li>
                  ))}
                </ul>
              )
            }
            return <p key={index}>{renderInlineMarkup(block.text)}</p>
          })}
        </div>
      </div>
      {(overflowing || expanded) && (
        <button
          type="button"
          className="team-fold-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('team.showLess') : t('team.reportExpand')}
        </button>
      )}
    </>
  )
}

/** Structured report: outcome + byline, folded summary, commit/branch chips,
 *  files disclosure, tests list (first three + fold) and blocker/question. */
export function TeamTaskReport({
  report,
  t,
  locale,
}: {
  report: TeamTaskReportData
  t: TFunction<'chat'>
  locale: LocaleId
}) {
  const [filesOpen, setFilesOpen] = useState(false)
  const [testsExpanded, setTestsExpanded] = useState(false)
  const files = report.evidence?.files ?? []
  const tests = report.evidence?.tests ?? []
  const extraTests = Math.max(0, tests.length - TESTS_VISIBLE)
  const passed = tests.filter((test) => test.ok).length
  const failed = tests.length - passed
  const commit = report.evidence?.commit
  const branch = report.evidence?.branch
  const testParts: string[] = []
  if (passed > 0) testParts.push(t.plural('team.reportTestsPassed', passed, { count: passed }))
  if (failed > 0) testParts.push(t.plural('team.reportTestsFailed', failed, { count: failed }))
  return (
    <div className="team-task-section">
      <div className="team-task-detail-head">
        <span className="team-task-detail-title">{t('team.reportTitle')}</span>
        <span className={`team-report-outcome ${report.outcome}`}>
          {reportOutcomeLabel(t, report.outcome)}
        </span>
        <span className="team-task-detail-by" title={formatFullTimestamp(report.at)}>
          <TeamAvatar name={report.by} size="sm" />
          <span className="team-task-detail-by-text">
            {t('team.reportBy', { by: report.by, time: formatRelativeFromMsLocalized(report.at, locale) })}
          </span>
        </span>
      </div>
      <TeamReportSummary text={report.summary} t={t} />
      {(commit || branch) && (
        <div className="team-ev-row">
          {commit && (
            <span className="team-ev">
              <span className="team-ev-k">{t('team.reportCommit')}</span>
              <code>{commit}</code>
            </span>
          )}
          {branch && (
            <span className="team-ev">
              <span className="team-ev-k">{t('team.reportBranch')}</span>
              <code>{branch}</code>
            </span>
          )}
        </div>
      )}
      {files.length > 0 && (
        <div className="team-task-subsection">
          <button
            type="button"
            className="team-report-disclosure"
            aria-expanded={filesOpen}
            onClick={() => setFilesOpen((value) => !value)}
          >
            <span>{t('team.reportFiles')}</span>
            <span className="team-report-disclosure-count">{files.length}</span>
            <span className={`team-report-chev${filesOpen ? ' open' : ''}`} aria-hidden="true">▸</span>
          </button>
          <div className="team-report-file-list" hidden={!filesOpen}>
            {files.map((file, index) => (
              <code key={index} title={file}>{file}</code>
            ))}
          </div>
        </div>
      )}
      {tests.length > 0 && (
        <div className="team-task-subsection">
          <div className="team-task-detail-head">
            <span className="team-task-detail-title">{t('team.reportTests')}</span>
            <span className={`team-report-tests-sum${failed > 0 ? ' has-failures' : ''}`}>
              {testParts.join(' · ')}
            </span>
          </div>
          <ul className={`team-report-tests${testsExpanded ? '' : ' is-folded'}`}>
            {tests.map((test, index) => (
              <li
                key={index}
                className={`team-report-test ${test.ok ? 'ok' : 'fail'}`}
                title={test.ok ? t('team.reportTestPassed') : t('team.reportTestFailed')}
              >
                <span className="team-report-test-mark" aria-hidden="true">{test.ok ? '✓' : '✗'}</span>
                <code>{test.command}</code>
              </li>
            ))}
          </ul>
          {extraTests > 0 && (
            <button
              type="button"
              className="team-fold-btn"
              aria-expanded={testsExpanded}
              onClick={() => setTestsExpanded((value) => !value)}
            >
              {testsExpanded ? t('team.showLess') : t('team.showMoreCount', { count: extraTests })}
            </button>
          )}
        </div>
      )}
      {report.blocker && (
        <div className="team-task-kv">
          <span className="team-task-k">{t('team.reportBlocker')}</span>
          <span className="team-task-v">{report.blocker}</span>
        </div>
      )}
      {report.question && (
        <div className="team-task-kv">
          <span className="team-task-k">{t('team.reportQuestion')}</span>
          <span className="team-task-v">{report.question}</span>
        </div>
      )}
    </div>
  )
}

/** Latest verification decision: title + badge + byline, feedback text. */
export function TeamTaskVerification({
  verification,
  t,
  locale,
}: {
  verification: TeamTaskVerificationData
  t: TFunction<'chat'>
  locale: LocaleId
}) {
  return (
    <div className="team-task-section">
      <div className="team-task-detail-head">
        <span className="team-task-detail-title">{t('team.verificationTitle')}</span>
        <span className={`team-verification-badge ${verification.decision}`}>
          {verificationDecisionLabel(t, verification.decision)}
        </span>
        <span className="team-task-detail-by" title={formatFullTimestamp(verification.at)}>
          <TeamAvatar name={verification.by} size="sm" />
          <span className="team-task-detail-by-text">
            {t('team.verificationBy', {
              by: verification.by,
              time: formatRelativeFromMsLocalized(verification.at, locale),
            })}
          </span>
        </span>
      </div>
      {verification.feedback && (
        <div className="team-task-kv">
          <span className="team-task-k">{t('team.feedback')}</span>
          <span className="team-task-v">{verification.feedback}</span>
        </div>
      )}
    </div>
  )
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
