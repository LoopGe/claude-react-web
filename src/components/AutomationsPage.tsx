// Main-column Automations page: list of persistent scheduled prompts + a
// create/edit form with a live "next runs" preview (shared schedule math with
// the server). Mirrors the Extensions page layout (fixed page header +
// internally scrolling body). A prompt targets either an existing session or
// a new ordinary session composed from a saved spawn snapshot; runs are
// unattended and the form explains the auto-deny policy.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { SessionInfo } from '../types'
import { useT } from '../i18n/useT'
import { useAutomations } from '../hooks/useAutomations'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useMergedRef } from '../utils/mergedRef'
import { HoverHint } from './HoverHint'
import { permissionModeLabel } from './permission-mode-display'
import {
  IconCheck,
  IconChevronLeft,
  IconClock,
  IconPencil,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconTrash,
} from './icons/ToolIcons'
import {
  localTimeZone,
  previewTriggerRuns,
} from '../../shared/automation-schedule.js'
import {
  automationPromptTargetEqual,
  sessionSpawnSnapshotFromSession,
  type AutomationExecutionStatus,
  type AutomationPromptTarget,
  type AutomationDenialKind,
  type AutomationRunRecord,
  type AutomationTrigger,
  type AutomationUpdateInput,
  type AutomationView,
  type SessionSpawnSnapshot,
} from '../../shared/automation.js'

export type AutomationSessionOption = SessionInfo

interface Props {
  sessions: AutomationSessionOption[]
  /** Opencode-style entry: opens a fresh default-project session with
   *  `/automation ` prefilled in its composer (the page's create form is only
   *  reached from the per-session context menu). */
  onNewAutomation: () => void
  /** Prefills the target session and opens the create form directly when the
   *  page is opened from a session context menu. */
  initialSessionId?: string | null
  /** Opens a recorded run's session (and optionally jumps to its message). */
  onOpenSession?: (sessionId: string, messageUuid?: string) => void
}

type TriggerKind = 'at' | 'every' | 'cron'
type TargetKind = 'session' | 'new-session'
type HistoryFilter = 'all' | 'problems' | 'denied'

interface FormState {
  name: string
  targetKind: TargetKind
  targetSessionId: string
  newSessionSourceId: string
  newSessionTitle: string
  newSessionCwd: string
  newSessionComposition: SessionSpawnSnapshot | null
  prompt: string
  triggerKind: TriggerKind
  at: string
  every: string
  cron: string
  tz: string
  expires: string
  clearExpires: boolean
  maxRuns: string
}

const EMPTY_FORM: FormState = {
  name: '',
  targetKind: 'session',
  targetSessionId: '',
  newSessionSourceId: '',
  newSessionTitle: '',
  newSessionCwd: '',
  newSessionComposition: null,
  prompt: '',
  triggerKind: 'every',
  at: 'in 10 minutes',
  every: '10 minutes',
  cron: '0 9 * * 1-5',
  tz: '',
  expires: '',
  clearExpires: false,
  maxRuns: '',
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

function formFromRecord(record: AutomationView): FormState {
  const trigger = record.trigger
  const target = record.action.target
  const isNewSession = target.kind === 'new-session'
  return {
    name: record.name,
    targetKind: isNewSession ? 'new-session' : 'session',
    targetSessionId: target.kind === 'session' ? target.sessionId : '',
    newSessionSourceId: '',
    newSessionTitle: target.kind === 'new-session' ? (target.title ?? '') : '',
    newSessionCwd: target.kind === 'new-session' ? target.composition.cwd : '',
    newSessionComposition: target.kind === 'new-session' ? target.composition : null,
    prompt: record.action.prompt,
    triggerKind: trigger.type,
    at: trigger.type === 'at' ? trigger.at : EMPTY_FORM.at,
    every: trigger.type === 'every' ? trigger.every : EMPTY_FORM.every,
    cron: trigger.type === 'cron' ? trigger.cron : EMPTY_FORM.cron,
    tz: trigger.tz ?? '',
    expires: '',
    clearExpires: false,
    maxRuns: record.maxRuns !== undefined ? String(record.maxRuns) : '',
  }
}

function newSessionCompositionFromForm(form: FormState): SessionSpawnSnapshot | null {
  const cwd = form.newSessionCwd.trim()
  if (!cwd) return null
  return { ...(form.newSessionComposition ?? {}), cwd }
}

function triggerFromForm(form: FormState): AutomationTrigger {
  const tz = form.tz.trim()
  const zone = tz ? { tz } : {}
  if (form.triggerKind === 'at') return { type: 'at', at: form.at.trim(), ...zone }
  if (form.triggerKind === 'every') return { type: 'every', every: form.every.trim(), ...zone }
  return { type: 'cron', cron: form.cron.trim(), ...zone }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function AutomationsPage({ sessions, onNewAutomation, initialSessionId, onOpenSession }: Props) {
  const t = useT('automations')
  const tCommon = useT('common')
  const api = useAutomations(true)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [creating, setCreating] = useState(() => initialSessionId != null)
  const [form, setForm] = useState<FormState>(() =>
    initialSessionId
      ? { ...EMPTY_FORM, targetSessionId: initialSessionId, newSessionSourceId: initialSessionId }
      : EMPTY_FORM,
  )
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [historyId, setHistoryId] = useState<string | null>(null)
  const [historyRuns, setHistoryRuns] = useState<AutomationRunRecord[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all')
  const [historyRefresh, setHistoryRefresh] = useState(0)
  const historySeqRef = useRef(0)
  const pageRef = useRef<HTMLElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)

  // Mirror the Extensions page: move focus to the page root on mount so a
  // keyboard user lands inside the new page instead of the sidebar trigger.
  useEffect(() => {
    pageRef.current?.focus({ preventScroll: true })
  }, [])

  const editingRecord = useMemo(
    () => (editingId ? api.automations.find((a) => a.id === editingId) ?? null : null),
    [api.automations, editingId],
  )

  const listRuns = api.listRuns

  const runUpdateKey =
    historyId && api.runUpdate && api.runUpdate.automationId === historyId
      ? `${api.runUpdate.run}:${api.runUpdate.now}`
      : ''

  useEffect(() => {
    if (!historyId) return
    let active = true
    const seq = ++historySeqRef.current
    listRuns(historyId, { limit: 20 })
      .then((runs) => {
        if (active && seq === historySeqRef.current) {
          setHistoryRuns(runs)
          setHistoryError(null)
        }
      })
      .catch((err: unknown) => {
        if (active && seq === historySeqRef.current) setHistoryError(errorMessage(err))
      })
      .finally(() => {
        if (active && seq === historySeqRef.current) setHistoryLoading(false)
      })
    return () => {
      active = false
    }
  }, [historyId, listRuns, runUpdateKey, historyRefresh])

  const toggleHistory = (id: string) => {
    if (historyId === id) {
      setHistoryId(null)
      return
    }
    setHistoryFilter('all')
    setHistoryRuns([])
    setHistoryError(null)
    setHistoryLoading(true)
    setHistoryId(id)
  }

  const filteredHistoryRuns = useMemo(() => {
    if (historyFilter === 'all') return historyRuns
    if (historyFilter === 'denied') return historyRuns.filter((r) => r.denialCount > 0)
    return historyRuns.filter(
      (r) =>
        r.outcome === 'failed' ||
        r.execution === 'failed' ||
        r.execution === 'interrupted' ||
        r.execution === 'unknown',
    )
  }, [historyRuns, historyFilter])

  const selectTargetKind = (kind: TargetKind) => {
    if (kind === form.targetKind) return
    if (kind === 'new-session') {
      const sourceId =
        form.targetSessionId ||
        sessions.find((s) => !s.terminated && s.cwd)?.id ||
        sessions[0]?.id ||
        ''
      const source = sessions.find((s) => s.id === sourceId)
      if (source) {
        const snapshot = sessionSpawnSnapshotFromSession(source) ?? null
        setForm({
          ...form,
          targetKind: kind,
          newSessionSourceId: sourceId,
          newSessionComposition: snapshot,
          newSessionCwd: snapshot?.cwd ?? source.cwd ?? form.newSessionCwd,
        })
        return
      }
      if (form.newSessionComposition === null) {
        setForm({ ...form, targetKind: kind, newSessionSourceId: sourceId })
        return
      }
    }
    setForm({ ...form, targetKind: kind })
  }

  const selectNewSessionSource = (sessionId: string) => {
    if (!sessionId) {
      setForm({ ...form, newSessionSourceId: '' })
      return
    }
    const source = sessions.find((s) => s.id === sessionId)
    if (!source) {
      setForm({ ...form, newSessionSourceId: sessionId })
      return
    }
    const snapshot = sessionSpawnSnapshotFromSession(source)
    setForm({
      ...form,
      newSessionSourceId: sessionId,
      ...(snapshot !== undefined
        ? { newSessionComposition: snapshot, newSessionCwd: snapshot.cwd }
        : {}),
    })
  }

  const openEdit = useCallback(
    (record: AutomationView) => {
      setForm(formFromRecord(record))
      setEditingId(record.id)
      setCreating(false)
      setFormError(null)
      api.clearError()
    },
    [api],
  )

  const closeForm = useCallback(() => {
    setCreating(false)
    setEditingId(null)
    setFormError(null)
  }, [])

  const sessionOptions = useMemo(() => {
    const list = sessions.map((s) => ({
      id: s.id,
      ...(s.title !== undefined ? { title: s.title } : {}),
      ...(s.cwd !== undefined ? { cwd: s.cwd } : {}),
      ...(s.terminated !== undefined ? { terminated: s.terminated } : {}),
    }))
    if (form.targetSessionId && !list.some((s) => s.id === form.targetSessionId)) {
      list.push({ id: form.targetSessionId })
    }
    return list
  }, [sessions, form.targetSessionId])

  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions])

  const previewTrigger = useMemo(() => triggerFromForm(form), [form])
  const previewZone = form.tz.trim() || editingRecord?.tz || localTimeZone()
  const previewRuns = useMemo(
    () => previewTriggerRuns(previewTrigger, previewZone, api.now, 3),
    [previewTrigger, previewZone, api.now],
  )

  const targetFromForm = (): AutomationPromptTarget | null => {
    if (form.targetKind === 'session') {
      if (!form.targetSessionId) {
        setFormError(t('form.needSession'))
        return null
      }
      return { kind: 'session', sessionId: form.targetSessionId }
    }
    const composition = newSessionCompositionFromForm(form)
    if (!composition || !composition.cwd) {
      setFormError(t('form.needWorkspace'))
      return null
    }
    const title = form.newSessionTitle.trim()
    return {
      kind: 'new-session',
      ...(title ? { title } : {}),
      composition,
    }
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setFormError(null)
    const target = targetFromForm()
    if (!target) return
    const trigger = triggerFromForm(form)
    const trimmedName = form.name.trim()
    const prompt = form.prompt
    const maxRunsText = form.maxRuns.trim()
    setSaving(true)
    try {
      if (editingRecord) {
        const targetUnchanged = automationPromptTargetEqual(target, editingRecord.action.target)
        const update: AutomationUpdateInput = {
          name: trimmedName,
          trigger,
          action: {
            type: 'prompt',
            prompt,
            ...(targetUnchanged ? {} : { target }),
          },
        }
        if (form.expires.trim()) update.expires = form.expires.trim()
        else if (form.clearExpires) update.expires = false
        if (maxRunsText) {
          const n = Number(maxRunsText)
          if (!Number.isInteger(n) || n < 1) throw new Error('maxRuns must be a positive integer')
          update.maxRuns = n
        } else if (editingRecord.maxRuns !== undefined) {
          update.maxRuns = false
        }
        await api.update(editingRecord.id, update)
      } else if (target.kind === 'new-session') {
        await api.create({
          name: trimmedName,
          trigger,
          action: { type: 'prompt', prompt, target },
          cwd: target.composition.cwd,
          ...(form.expires.trim() ? { expires: form.expires.trim() } : {}),
          ...(maxRunsText ? { maxRuns: Number(maxRunsText) } : {}),
        })
      } else {
        await api.create({
          name: trimmedName,
          trigger,
          action: { type: 'prompt', prompt },
          creatorSessionId: target.sessionId,
          ...(form.expires.trim() ? { expires: form.expires.trim() } : {}),
          ...(maxRunsText ? { maxRuns: Number(maxRunsText) } : {}),
        })
      }
      closeForm()
    } catch (err) {
      setFormError(t('form.error', { error: errorMessage(err) }))
    } finally {
      setSaving(false)
    }
  }

  const denialKindLabel = (kind: AutomationDenialKind): string => {
    switch (kind) {
      case 'permission':
        return t('history.denialKind.permission')
      case 'question':
        return t('history.denialKind.question')
      case 'plan-review':
        return t('history.denialKind.planReview')
      case 'sandbox-escalation':
        return t('history.denialKind.sandboxEscalation')
      case 'elicitation':
        return t('history.denialKind.elicitation')
      case 'dialog':
        return t('history.denialKind.dialog')
      case 'plugin-approval':
        return t('history.denialKind.pluginApproval')
    }
  }

  const triggerSummary = (record: AutomationView): string => {
    const tr = record.trigger
    if (tr.type === 'at') return t('trigger.once', { at: tr.at })
    if (tr.type === 'every') return t('trigger.every', { every: tr.every })
    return t('trigger.cron', { cron: tr.cron })
  }

  const outcomeLabel = (outcome: string | undefined): string => {
    switch (outcome) {
      case 'fired':
        return t('outcome.fired')
      case 'late':
        return t('outcome.late')
      case 'skipped':
        return t('outcome.skipped')
      case 'disabled':
        return t('outcome.disabled')
      case 'failed':
        return t('outcome.failed')
      case 'expired':
        return t('outcome.expired')
      default:
        return outcome ?? ''
    }
  }

  const statusLabel = (record: AutomationView): string => {
    if (record.running) return t('status.running')
    if (record.status === 'paused') return t('status.paused')
    if (record.status === 'done') return t('status.done')
    return t('status.active')
  }

  const targetLabel = (record: AutomationView): string => {
    const target = record.action.target
    if (target.kind === 'new-session') {
      return target.title
        ? t('target.newSessionTitled', { title: target.title })
        : t('target.newSession')
    }
    const session = sessionById.get(target.sessionId)
    if (!session) return t('target.unknown')
    return session.title || t('target.session', { id: session.id })
  }

  const compositionSummary = (() => {
    const comp = form.newSessionComposition
    if (!comp) return t('form.compositionEmpty')
    return t('form.compositionSummary', {
      model: comp.model ?? t('form.default'),
      mode: comp.permissionMode ? permissionModeLabel(comp.permissionMode, tCommon) : t('form.default'),
      agent: comp.agent ?? comp.preset ?? t('form.default'),
    })
  })()

  const executionLabel = (status: AutomationExecutionStatus): string => {
    switch (status) {
      case 'not-started':
        return t('exec.notStarted')
      case 'dispatched':
        return t('exec.dispatched')
      case 'running':
        return t('exec.running')
      case 'completed':
        return t('exec.completed')
      case 'failed':
        return t('exec.failed')
      case 'interrupted':
        return t('exec.interrupted')
      case 'unknown':
        return t('exec.unknown')
    }
  }

  const renderHistory = (record: AutomationView) => {
    if (historyId !== record.id) return null
    return (
      <div
        className="automations-history"
        role="region"
        aria-label={`${t('history.title')} — ${record.name}`}
      >
        <div className="automations-history-header">
          <span className="automations-history-title">{t('history.title')}</span>
          <div className="automations-history-filters" role="group" aria-label={t('history.filter')}>
            {(['all', 'problems', 'denied'] as const).map((filter) => (
              <button
                key={filter}
                type="button"
                className={`btn automations-filter-btn${historyFilter === filter ? ' active' : ''}`}
                aria-pressed={historyFilter === filter}
                onClick={() => setHistoryFilter(filter)}
              >
                {filter === 'all'
                  ? t('history.filter.all')
                  : filter === 'problems'
                    ? t('history.filter.problems')
                    : t('history.filter.denied')}
              </button>
            ))}
          </div>
          <span className="automations-toolbar-spacer" />
          <HoverHint label={t('history.refresh')} side="top">
            <button
              type="button"
              className="btn btn-icon"
              aria-label={t('history.refresh')}
              onClick={() => {
                setHistoryError(null)
                setHistoryLoading(true)
                setHistoryRefresh((v) => v + 1)
              }}
            >
              <IconRefresh size={14} />
            </button>
          </HoverHint>
        </div>
        {historyError && (
          <div className="automations-error" role="alert">
            {t('history.error', { error: historyError })}
          </div>
        )}
        {historyLoading && historyRuns.length === 0 ? (
          <div className="automations-hint">{t('history.loading')}</div>
        ) : historyRuns.length === 0 ? (
          historyError ? null : <div className="automations-hint">{t('history.empty')}</div>
        ) : filteredHistoryRuns.length === 0 ? (
          <div className="automations-hint">{t('history.emptyFiltered')}</div>
        ) : (
          <div className="automations-history-list">
            {filteredHistoryRuns.map((entry) => {
              const sessionId =
                entry.sessionId ??
                (record.action.target.kind === 'session' ? record.action.target.sessionId : undefined)
              const canRetry =
                record.status === 'active' &&
                record.running !== true &&
                (entry.outcome === 'failed' ||
                  entry.execution === 'failed' ||
                  entry.execution === 'interrupted' ||
                  entry.execution === 'unknown')
              return (
                <div
                  key={`${entry.run}:${entry.startedAt}`}
                  className="automations-history-entry"
                  data-execution={entry.execution}
                >
                  <div className="automations-history-entry-head">
                    <span className="automations-history-run">
                      {t('history.runLabel', { run: entry.run })}
                    </span>
                    {entry.attemptCount > 1 && (
                      <span className="automations-hint">
                        {t('history.attempt', { count: entry.attemptCount })}
                      </span>
                    )}
                    <span className="automations-hint">
                      {entry.trigger === 'manual'
                        ? t('history.trigger.manual')
                        : t('history.trigger.scheduled')}
                    </span>
                    <span className={`automations-badge automations-exec-${entry.execution}`}>
                      {executionLabel(entry.execution)}
                    </span>
                    {entry.outcome && (
                      <span className={`automations-badge automations-outcome-${entry.outcome}`}>
                        {t('history.delivery', { outcome: outcomeLabel(entry.outcome) })}
                      </span>
                    )}
                    {entry.denialCount > 0 && (
                      <span className="automations-badge automations-badge-denied">
                        {t('history.denials', { count: entry.denialCount })}
                      </span>
                    )}
                    <span className="automations-toolbar-spacer" />
                    {canRetry && (
                      <button
                        type="button"
                        className="btn automations-history-action"
                        aria-label={t('history.retry')}
                        onClick={() => void api.run(record.id).catch(() => {})}
                      >
                        {t('history.retry')}
                      </button>
                    )}
                  </div>
                  <div className="automations-history-entry-meta">
                    <span>
                      {t('history.started', { time: new Date(entry.startedAt).toLocaleString() })}
                    </span>
                    {entry.finishedAt !== undefined && (
                      <span>
                        {t('history.finished', { time: new Date(entry.finishedAt).toLocaleString() })}
                      </span>
                    )}
                    {sessionId && (
                      <span className="automations-history-session">
                        {onOpenSession ? (
                          <button
                            type="button"
                            className="automations-link"
                            onClick={() => onOpenSession(sessionId)}
                          >
                            {t('history.openSession')}
                          </button>
                        ) : (
                          <span>{sessionId}</span>
                        )}
                        {sessionId && entry.messageUuid && onOpenSession && (
                          <button
                            type="button"
                            className="automations-link"
                            onClick={() => onOpenSession(sessionId, entry.messageUuid)}
                          >
                            {t('history.openMessage')}
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                  {entry.messagePreview && (
                    <div className="automations-history-detail">
                      {t('history.messagePreview', { preview: entry.messagePreview })}
                    </div>
                  )}
                  {entry.reasonCode && (
                    <div className="automations-history-detail">
                      {t('history.reason', { code: entry.reasonCode })}
                    </div>
                  )}
                  {entry.reason && (
                    <div className="automations-history-detail">
                      {t('history.reasonDetail', { detail: entry.reason })}
                    </div>
                  )}
                  {entry.errorCode && (
                    <div className="automations-history-detail automations-history-error">
                      {t('history.errorCode', { code: entry.errorCode })}
                    </div>
                  )}
                  {entry.errorMessage && (
                    <div className="automations-history-detail automations-history-error">
                      {t('history.errorMessage', { message: entry.errorMessage })}
                    </div>
                  )}
                  {entry.turnSummary && (
                    <div className="automations-history-detail">
                      {t('history.turnSummary', { summary: entry.turnSummary })}
                    </div>
                  )}
                  {entry.output && (
                    <div className="automations-history-detail">
                      {t('history.output', { output: entry.output })}
                    </div>
                  )}
                  {entry.denials.length > 0 && (
                    <div className="automations-history-denials">
                      <div className="automations-history-detail">{t('history.denialList')}</div>
                      <ul className="automations-history-denial-list">
                        {entry.denials.map((denial, idx) => (
                          <li key={`${denial.at}:${idx}`} className="automations-history-denial">
                            <span className="automations-badge automations-badge-denied">
                              {denialKindLabel(denial.kind)}
                            </span>
                            {denial.toolName && <span>{denial.toolName}</span>}
                            {denial.serverName && <span>{denial.serverName}</span>}
                            {denial.detail && <span>{denial.detail}</span>}
                            <span className="automations-hint">
                              {new Date(denial.at).toLocaleString()}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {entry.denialCount > entry.denials.length && (
                        <div className="automations-hint">
                          {t('history.denialTruncated', {
                            shown: entry.denials.length,
                            total: entry.denialCount,
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  const renderForm = () => (
    <form className="automations-form settings-stack" onSubmit={(e) => void submit(e)}>
      <nav className="automations-breadcrumb" aria-label={t('header.title')}>
        <button type="button" className="btn btn-icon" onClick={closeForm}>
          <IconChevronLeft size={14} /> {t('header.title')}
        </button>
        <span aria-hidden="true">/</span>
        <span>{editingRecord ? t('form.title.edit') : t('form.title.create')}</span>
      </nav>
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('form.section.basic')}</h4>
        </div>
        <div className="settings-group-body">
          <label className="automations-field">
            <span>{t('form.name')}</span>
            <input
              className="input"
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder={t('form.namePlaceholder')}
              aria-label={t('form.name')}
            />
          </label>
          <label className="automations-field">
            <span>{t('form.prompt')}</span>
            <textarea
              className="textarea automations-prompt"
              value={form.prompt}
              onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              placeholder={t('form.promptPlaceholder')}
              aria-label={t('form.prompt')}
              rows={4}
            />
          </label>
        </div>
      </section>
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('form.section.target')}</h4>
        </div>
        <div className="settings-group-body">
      <div className="automations-field">
        <span>{t('form.targetKind')}</span>
        <div className="automations-trigger-tabs" role="tablist">
          {(['session', 'new-session'] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={form.targetKind === kind}
              className={`btn automations-trigger-tab${form.targetKind === kind ? ' active' : ''}`}
              onClick={() => selectTargetKind(kind)}
            >
              {kind === 'session' ? t('form.targetKind.session') : t('form.targetKind.newSession')}
            </button>
          ))}
        </div>
      </div>
      {form.targetKind === 'session' ? (
        <label className="automations-field">
          <span>{t('form.target')}</span>
          <select
            className="select"
            value={form.targetSessionId}
            onChange={(e) => setForm({ ...form, targetSessionId: e.target.value })}
            aria-label={t('form.target')}
          >
            <option value="">{t('form.targetPlaceholder')}</option>
            {sessionOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title || s.id.slice(0, 12)}
                {s.terminated ? ` (${t('session.terminated')})` : ''}
              </option>
            ))}
          </select>
          <span className="automations-hint">{t('form.targetHint')}</span>
        </label>
      ) : (
        <>
          <label className="automations-field">
            <span>{t('form.compositionSource')}</span>
            <select
              className="select"
              value={form.newSessionSourceId}
              onChange={(e) => selectNewSessionSource(e.target.value)}
              aria-label={t('form.compositionSource')}
            >
              <option value="">
                {form.newSessionComposition ? t('form.compositionKeep') : t('form.targetPlaceholder')}
              </option>
              {sessionOptions
                .filter((s) => !editingRecord || !s.cwd || s.cwd === editingRecord.cwd)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title || s.id.slice(0, 12)}
                    {s.terminated ? ` (${t('session.terminated')})` : ''}
                  </option>
                ))}
            </select>
            <span className="automations-hint">{t('form.compositionSourceHint')}</span>
          </label>
          <div className="automations-form-row">
            <label className="automations-field">
              <span>{t('form.workspace')}</span>
              <input
                className="input"
                type="text"
                value={form.newSessionCwd}
                onChange={(e) => setForm({ ...form, newSessionCwd: e.target.value })}
                placeholder={t('form.workspacePlaceholder')}
                aria-label={t('form.workspace')}
                disabled={editingRecord !== undefined}
              />
              <span className="automations-hint">{t('form.workspaceHint')}</span>
            </label>
            <label className="automations-field">
              <span>{t('form.sessionTitle')}</span>
              <input
                className="input"
                type="text"
                value={form.newSessionTitle}
                onChange={(e) => setForm({ ...form, newSessionTitle: e.target.value })}
                placeholder={t('form.sessionTitlePlaceholder')}
                aria-label={t('form.sessionTitle')}
              />
            </label>
          </div>
          <div className="automations-preview">
            <span className="automations-preview-title">{t('form.composition')}</span>
            <span className="automations-hint">{compositionSummary}</span>
          </div>
        </>
      )}
        </div>
      </section>
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('form.section.schedule')}</h4>
        </div>
        <div className="settings-group-body">
      <div className="automations-field">
        <span>{t('form.triggerType')}</span>
        <div className="automations-trigger-tabs" role="tablist">
          {(['at', 'every', 'cron'] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={form.triggerKind === kind}
              className={`btn automations-trigger-tab${form.triggerKind === kind ? ' active' : ''}`}
              onClick={() => setForm({ ...form, triggerKind: kind })}
            >
              {kind === 'at' ? t('form.trigger.at') : kind === 'every' ? t('form.trigger.every') : t('form.trigger.cron')}
            </button>
          ))}
        </div>
      </div>
      {form.triggerKind === 'at' && (
        <label className="automations-field">
          <span>{t('form.at')}</span>
          <input
            className="input"
            type="text"
            value={form.at}
            onChange={(e) => setForm({ ...form, at: e.target.value })}
            placeholder={t('form.atPlaceholder')}
            aria-label={t('form.at')}
          />
        </label>
      )}
      {form.triggerKind === 'every' && (
        <label className="automations-field">
          <span>{t('form.every')}</span>
          <input
            className="input"
            type="text"
            value={form.every}
            onChange={(e) => setForm({ ...form, every: e.target.value })}
            placeholder={t('form.everyPlaceholder')}
            aria-label={t('form.every')}
          />
        </label>
      )}
      {form.triggerKind === 'cron' && (
        <label className="automations-field">
          <span>{t('form.cron')}</span>
          <input
            className="input"
            type="text"
            value={form.cron}
            onChange={(e) => setForm({ ...form, cron: e.target.value })}
            placeholder={t('form.cronPlaceholder')}
            aria-label={t('form.cron')}
          />
          <span className="automations-hint">{t('form.cronHint')}</span>
        </label>
      )}
      <label className="automations-field">
        <span>{t('form.tz')}</span>
        <input
          className="input"
          type="text"
          value={form.tz}
          onChange={(e) => setForm({ ...form, tz: e.target.value })}
          placeholder={t('form.tzPlaceholder')}
          aria-label={t('form.tz')}
        />
      </label>
      <div className="automations-preview">
        <span className="automations-preview-title">{t('form.preview')}</span>
        {previewRuns.length === 0 ? (
          <span className="automations-hint">{t('form.previewEmpty')}</span>
        ) : (
          <ul className="automations-preview-list">
            {previewRuns.map((ts) => (
              <li key={ts}>{new Date(ts).toLocaleString()}</li>
            ))}
          </ul>
        )}
      </div>
        </div>
      </section>
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('form.section.limits')}</h4>
        </div>
        <div className="settings-group-body">
      <div className="automations-form-row">
        <label className="automations-field">
          <span>{t('form.expires')}</span>
          <input
            className="input"
            type="text"
            value={form.expires}
            onChange={(e) => setForm({ ...form, expires: e.target.value })}
            placeholder={t('form.expiresPlaceholder')}
            aria-label={t('form.expires')}
          />
          {editingRecord?.expiresAt !== undefined && (
            <label className="automations-check">
              <input
                type="checkbox"
                checked={form.clearExpires}
                onChange={(e) => setForm({ ...form, clearExpires: e.target.checked })}
              />
              <span>{t('schedule.expiresAt', { time: new Date(editingRecord.expiresAt).toLocaleString() })}</span>
            </label>
          )}
        </label>
        <label className="automations-field">
          <span>{t('form.maxRuns')}</span>
          <input
            className="input"
            type="number"
            min={1}
            step={1}
            value={form.maxRuns}
            onChange={(e) => setForm({ ...form, maxRuns: e.target.value })}
            placeholder={t('form.maxRunsPlaceholder')}
            aria-label={t('form.maxRuns')}
          />
        </label>
      </div>
      <div className="automations-hint automations-unattended">{t('form.unattendedNote')}</div>
        </div>
      </section>
      {formError && <div className="automations-error" role="alert">{formError}</div>}
      <div className="automations-form-actions">
        <button type="button" className="btn" onClick={closeForm}>
          {t('action.cancel')}
        </button>
        <button type="submit" className="btn btn-primary" disabled={saving} aria-label={saving ? t('list.loading') : undefined}>
          {editingRecord ? t('action.save') : t('action.create')}
        </button>
      </div>
    </form>
  )

  const renderList = () => (
    <>
      {api.error && (
        <div className="automations-error" role="alert">
          <span>{api.error.includes('disabled') ? t('list.disabled') : t('error.failed', { error: api.error })}</span>
          <button type="button" className="btn automations-error-dismiss" onClick={api.clearError}>
            {t('error.dismiss')}
          </button>
        </div>
      )}
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('list.sectionTitle')}</h4>
        </div>
        <div className="settings-group-body">
      {api.loading ? (
        <div className="automations-empty">{t('list.loading')}</div>
      ) : api.automations.length === 0 ? (
        <div className="automations-empty">
          <span className="app-plugins-card-icon" aria-hidden="true"><IconClock size={18} /></span>
          <div>{t('list.empty')}</div>
          <div className="automations-hint">{t('list.emptyHint')}</div>
          <button type="button" className="btn btn-primary automations-empty-cta" onClick={onNewAutomation}>
            <IconPlus size={14} /> {t('header.new')}
          </button>
        </div>
      ) : (
        <ul className="app-plugins-list">
          {api.automations.map((record) => (
            <li key={record.id} className="app-plugins-row automations-item">
            <div className="app-plugins-card">
              <span className="app-plugins-card-icon" aria-hidden="true">
                <IconClock size={18} />
              </span>
              <div className="app-plugins-card-main">
                <div className="app-plugins-row-head">
                  <button
                    type="button"
                    className="app-plugins-row-toggle"
                    onClick={() => openEdit(record)}
                    aria-label={`${t('action.edit')} — ${record.name}`}
                  >
                    <span className="app-plugins-name">{record.name}</span>
                    <span className={`automations-status automations-status-${record.running ? 'running' : record.status}`}>
                      {statusLabel(record)}
                    </span>
                  </button>
                </div>
                <p className="app-plugins-desc">
                  {triggerSummary(record)} · {t('trigger.timezone', { tz: record.tz })} · {targetLabel(record)}
                </p>
                <div className="app-plugins-meta">
                  <span>
                    {record.status === 'active' && record.nextDueAt !== undefined
                      ? `${t('col.next')}: ${
                          record.nextDueAt <= api.now
                            ? t('schedule.overdue')
                            : `${new Date(record.nextDueAt).toLocaleString()} (${t('schedule.dueIn', {
                                duration: formatDuration(record.nextDueAt - api.now),
                              })})`
                        }`
                      : `${t('col.next')}: ${t('schedule.never')}`}
                  </span>
                  {record.lastOutcome && (
                    <>
                      <span className="automations-sep">·</span>
                      <span title={record.lastOutput ?? ''}>
                        {record.lastOutput
                          ? t('schedule.lastRunOutput', {
                              outcome: outcomeLabel(record.lastOutcome),
                              time: record.lastRunAt !== undefined ? new Date(record.lastRunAt).toLocaleString() : t('schedule.never'),
                              output: record.lastOutput,
                            })
                          : t('schedule.lastRun', {
                              outcome: outcomeLabel(record.lastOutcome),
                              time: record.lastRunAt !== undefined ? new Date(record.lastRunAt).toLocaleString() : t('schedule.never'),
                            })}
                      </span>
                    </>
                  )}
                  {record.expiresAt !== undefined && (
                    <>
                      <span className="automations-sep">·</span>
                      <span>{t('schedule.expiresAt', { time: new Date(record.expiresAt).toLocaleString() })}</span>
                    </>
                  )}
                  {record.maxRuns !== undefined && (
                    <>
                      <span className="automations-sep">·</span>
                      <span>{t('schedule.maxRunsLabel', { count: record.maxRuns })}</span>
                    </>
                  )}
                  {record.lastSessionId !== undefined && record.action.target.kind === 'new-session' && (
                    <>
                      <span className="automations-sep">·</span>
                      <span title={record.lastSessionId}>
                        {t('target.lastSession', { id: record.lastSessionId.slice(0, 8) })}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="app-plugins-row-actions automations-row-actions">
                {confirmDeleteId === record.id ? (
                  <>
                    <span className="automations-hint">{t('confirm.delete', { name: record.name })}</span>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        setConfirmDeleteId(null)
                        void api.remove(record.id).catch(() => {})
                      }}
                    >
                      {t('action.confirmDelete')}
                    </button>
                    <button type="button" className="btn" onClick={() => setConfirmDeleteId(null)}>
                      {t('action.cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    <HoverHint label={t('action.runNow')} side="top">
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label={t('action.runNow')}
                        disabled={record.status !== 'active' || record.running === true}
                        onClick={() => void api.run(record.id).catch(() => {})}
                      >
                        <IconPlay size={14} />
                      </button>
                    </HoverHint>
                    {record.status === 'paused' ? (
                      <HoverHint label={t('action.resume')} side="top">
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t('action.resume')}
                          onClick={() => void api.resume(record.id).catch(() => {})}
                        >
                          <IconCheck size={14} />
                        </button>
                      </HoverHint>
                    ) : (
                      <HoverHint label={t('action.pause')} side="top">
                        <button
                          type="button"
                          className="btn btn-icon"
                          aria-label={t('action.pause')}
                          disabled={record.status !== 'active'}
                          onClick={() => void api.pause(record.id).catch(() => {})}
                        >
                          <IconClock size={14} />
                        </button>
                      </HoverHint>
                    )}
                    <HoverHint label={t('history.open')} side="top">
                      <button
                        type="button"
                        className={`btn automations-history-btn${historyId === record.id ? ' active' : ''}`}
                        aria-label={`${t('history.open')} — ${record.name}`}
                        aria-expanded={historyId === record.id}
                        onClick={() => toggleHistory(record.id)}
                      >
                        {t('history.open')}
                      </button>
                    </HoverHint>
                    <HoverHint label={t('action.edit')} side="top">
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label={t('action.edit')}
                        onClick={() => openEdit(record)}
                      >
                        <IconPencil size={14} />
                      </button>
                    </HoverHint>
                    <HoverHint label={t('action.delete')} side="top">
                      <button
                        type="button"
                        className="btn btn-icon btn-danger"
                        aria-label={t('action.delete')}
                        onClick={() => setConfirmDeleteId(record.id)}
                      >
                        <IconTrash size={14} />
                      </button>
                    </HoverHint>
                  </>
                )}
              </div>
            </div>
            {renderHistory(record)}
            </li>
          ))}
        </ul>
      )}
        </div>
      </section>
    </>
  )

  return (
    <section
      ref={pageRef}
      className="automations-page"
      aria-label={t('header.title')}
      tabIndex={-1}
    >
      <div className="automations-page-header">
        <div className="automations-page-heading">
          <h1>{t('header.title')}</h1>
          <p>{t('header.subtitle')}</p>
        </div>
        <div className="automations-page-header-actions">
          <button
            type="button"
            className="btn"
            onClick={() => void api.refresh().catch(() => {})}
          >
            <IconRefresh size={14} /> {t('header.refresh')}
          </button>
          <button type="button" className="btn btn-primary" onClick={onNewAutomation}>
            <IconPlus size={14} /> {t('header.new')}
          </button>
        </div>
      </div>
      <div className="automations-page-body" ref={bodyRefMerged}>
        {creating || editingRecord ? renderForm() : renderList()}
      </div>
    </section>
  )
}
