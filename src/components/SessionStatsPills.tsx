// Whole-log session statistics strip below the composer card (DSH-style
// composer dock): an activity pill (turns/steps + decode TPS) and a usage pill
// (billed tokens + cache hit), each opening its own detail dialog.
//
// The figures ride the server-pushed `sessionStats` field (folded from the
// complete durable log, so paging and compaction never change them). When no
// push has landed yet (idle / resumed / terminated session) the component
// hydrates once from `GET /sessions/:id/stats`; live pushes simply overwrite.
// Display policy only: no cost, no auxiliary calls, no compact/detailed toggle.

import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { SessionStats } from '../../shared/session-stats'
import { getSessionStore, useSessionField } from '../session-store/selectors'
import { api } from '../hooks/useApi'
import { useT, type TFunction } from '../i18n/useT'
import { AnchoredPopover } from './AnchoredPopover'
import {
  durationParts,
  formatCompactTokens,
  formatExactCount,
  formatTps,
  sessionCacheHit,
  sessionTps,
  totalBilledTokens,
} from '../utils/session-stats-format'

function GaugeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden>
      <path d="M2.5 11.5a6 6 0 1 1 11 0" />
      <path d="M8 8.5 10.8 5.7" />
      <circle cx="8" cy="8.8" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  )
}

function DatabaseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
      <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
    </svg>
  )
}

function formatStatDuration(ms: number, t: TFunction<'chat'>): string {
  const parts = durationParts(ms)
  if (parts.underMinute) return t('stats.durationSeconds', { seconds: parts.seconds })
  return t('stats.durationMinutes', { minutes: parts.minutes, seconds: parts.seconds })
}

/** Label segments joined by the shared middot separator. */
function joinSegments(first: string, second: string | null) {
  if (second === null) return first
  return (
    <>
      {first}
      <span className="stats-pill-sep" aria-hidden> · </span>
      {second}
    </>
  )
}

function readingText(first: string, second: string | null): string {
  return second === null ? first : `${first} · ${second}`
}

/** One quiet trigger + its anchored detail dialog, shared by both pills. */
function DialogPill({
  icon,
  label,
  fullText,
  title,
  titleValue,
  rows,
}: {
  icon: ReactNode
  label: ReactNode
  fullText: string
  title: string
  titleValue: string
  rows: Array<{ label: string; value: string }>
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="stats-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={fullText}
        onClick={() => setOpen((v) => !v)}
      >
        {icon}
        <span className="stats-pill-label">{label}</span>
      </button>
      {open && (
        <AnchoredPopover className="stats-pop" ariaLabel={title} triggerRef={triggerRef} onClose={() => setOpen(false)}>
          <div className="stats-pop-title">
            <span className="stats-pop-title-label">
              {icon}
              {title}
            </span>
            <span className="stats-pop-title-value">{titleValue}</span>
          </div>
          <div className="stats-pop-rule" aria-hidden />
          <dl className="stats-pop-details">
            {rows.map((row) => (
              <Fragment key={row.label}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </Fragment>
            ))}
          </dl>
        </AnchoredPopover>
      )}
    </>
  )
}

function ActivityPill({ stats }: { stats: SessionStats }) {
  const t = useT('chat')
  const counts = t('stats.counts', { turns: stats.turns, steps: stats.steps })
  const tps = sessionTps(stats)
  const speed = tps !== null ? t('stats.tokensPerSecond', { tps: formatTps(tps) }) : null
  const rows: Array<{ label: string; value: string }> = []
  if (stats.llmMs > 0) rows.push({ label: t('stats.dialog.llmTime'), value: formatStatDuration(stats.llmMs, t) })
  if (stats.toolMs > 0) rows.push({ label: t('stats.dialog.toolTime'), value: formatStatDuration(stats.toolMs, t) })
  if (stats.ttftSteps > 0 && stats.ttftMs > 0) {
    rows.push({ label: t('stats.dialog.ttft'), value: formatStatDuration(stats.ttftMs / stats.ttftSteps, t) })
  }
  if (speed !== null) rows.push({ label: t('stats.dialog.speed'), value: speed })
  const icon = <GaugeIcon />
  const label = joinSegments(counts, speed)
  // A session without a timed figure has no dialog rows — the pill stays a
  // plain reading instead of a button that opens an empty dialog.
  if (rows.length === 0) {
    return (
      <span className="stats-pill stats-pill-static">
        {icon}
        <span className="stats-pill-label">{label}</span>
      </span>
    )
  }
  return (
    <DialogPill
      icon={icon}
      label={label}
      fullText={readingText(counts, speed)}
      title={t('stats.dialog.title')}
      titleValue={counts}
      rows={rows}
    />
  )
}

function UsagePill({ stats }: { stats: SessionStats }) {
  const t = useT('chat')
  const total = totalBilledTokens(stats.usage)
  const cacheHit = sessionCacheHit(stats)
  const totalText = t('stats.tokens', { count: formatCompactTokens(total) })
  const exactTotal = t('stats.tokens', { count: formatExactCount(total) })
  const cacheHitReading = cacheHit !== null ? t('stats.cacheHit', { percent: cacheHit }) : null
  const rows: Array<{ label: string; value: string }> = []
  if (cacheHit !== null) rows.push({ label: t('stats.dialog.cacheHit'), value: `${cacheHit}%` })
  rows.push({ label: t('stats.dialog.input'), value: formatExactCount(stats.usage.uncachedInputTokens) })
  rows.push({ label: t('stats.dialog.cacheRead'), value: formatExactCount(stats.usage.cacheReadTokens) })
  if (stats.usage.cacheWriteTokens !== 0) {
    rows.push({ label: t('stats.dialog.cacheWrite'), value: formatExactCount(stats.usage.cacheWriteTokens) })
  }
  rows.push({ label: t('stats.dialog.output'), value: formatExactCount(stats.usage.outputTokens) })
  return (
    <DialogPill
      icon={<DatabaseIcon />}
      label={joinSegments(totalText, cacheHitReading)}
      fullText={readingText(totalText, cacheHitReading)}
      title={t('stats.dialog.usageTitle')}
      titleValue={exactTotal}
      rows={rows}
    />
  )
}

/** The strip mounts under the composer card; renders null until the session
 *  has stats activity (a fresh or fully failed session paints nothing). */
export const SessionStatsPills = memo(function SessionStatsPills({ sessionId }: { sessionId: string }) {
  const stats = useSessionField(sessionId, 'sessionStats')
  const missing = stats === null
  useEffect(() => {
    if (!missing) return
    let cancelled = false
    api
      .get<{ stats: SessionStats | null }>(`/sessions/${sessionId}/stats`)
      .then((res) => {
        if (cancelled || res?.stats == null) return
        const store = getSessionStore(sessionId)
        // A live push that landed while this request was in flight is newer;
        // never overwrite it with the older REST snapshot.
        if (store.getSnapshot().sessionStats !== null) return
        store.dispatch({ type: 'SESSION_STATS', stats: res.stats })
      })
      .catch(() => {
        // Quiet readout: a failed hydrate just leaves the strip hidden until
        // the next live push arrives.
      })
    return () => { cancelled = true }
  }, [sessionId, missing])
  if (stats === null) return null
  const showActivity = stats.steps > 0
  const showUsage = totalBilledTokens(stats.usage) > 0
  if (!showActivity && !showUsage) return null
  return (
    <div className="composer-stats">
      {showActivity && <ActivityPill stats={stats} />}
      {showUsage && <UsagePill stats={stats} />}
    </div>
  )
})