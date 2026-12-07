import { useState } from 'react'
import { useMetrics } from '../hooks/useMetrics'
import { Skeleton } from './Skeleton'
import { PerfSparkline } from './PerfSparkline'
import { useT } from '../i18n/useT'
import { formatBytes, formatElapsed } from '../utils/format'
import type { MetricsBucketSnapshot, MetricsHistogramSnapshot, MetricsSnapshot } from '../../shared/metrics.js'

/** Millisecond formatting: integers once large, one decimal below. */
function fmtMs(v: number): string {
  return v >= 100 ? Math.round(v).toString() : v.toFixed(1)
}

/** "Hot" threshold (ms): a p95 above this highlights the cell and dots
 *  the sparkline's latest sample. One constant so the two can't drift. */
const PERF_HOT_MS = 100

/** Percentile columns are metric vocabulary, not translated copy. */
const PERCENTILES = ['p50', 'p95', 'p99', 'max'] as const

type MetricEntry = { name: string; h?: MetricsHistogramSnapshot; c?: number }

/** Expandable per-bucket distribution strip for one histogram series.
 *  One bar per finite bucket, width proportional to that bucket's share of
 *  the series' peak bucket (linear — the shape is the signal). The
 *  implicit +Inf overflow is shown as a trailing hatched segment when
 *  non-zero. Pure CSS flex, no chart library. */
function BucketBars({ h }: { h: MetricsHistogramSnapshot }) {
  const t = useT('settingsPanel')
  const peak = Math.max(1, ...h.buckets.map((b) => b.count))
  const overflow = h.count - h.buckets.reduce((acc, b) => acc + b.count, 0)
  return (
    <div className="perf-bars">
      {h.buckets.map((b: MetricsBucketSnapshot) => (
        <div
          key={b.le}
          className="perf-bar-slot"
          title={t('panel.perf.bucketTitle', { le: b.le, count: b.count })}
        >
          <div className="perf-bar" style={{ width: `${(b.count / peak) * 100}%` }} />
          <span className="perf-bar-le">{b.le}</span>
        </div>
      ))}
      {overflow > 0 && (
        <div
          className="perf-bar-slot perf-bar-overflow"
          title={t('panel.perf.overflowTitle', {
            le: h.buckets[h.buckets.length - 1]?.le ?? 0,
            count: overflow,
          })}
        >
          {/* Scaled like the finite bars (share of the peak bucket), capped
              at full width so a rare overflow can't read as the modal outcome. */}
          <div className="perf-bar" style={{ width: `${Math.min(100, (overflow / peak) * 100)}%` }} />
          <span className="perf-bar-le">∞</span>
        </div>
      )}
    </div>
  )
}

/** One stat table: histogram rows (count / p50 / p95 / p99 / max + inline
 *  sparkline + expandable distribution) and plain counter rows. A p95 over
 *  100ms gets the perf-hot highlight (theme variable, works in both
 *  themes). An empty group renders a muted "no data yet" row. */
function HistTable({
  entries,
  history,
}: {
  entries: MetricEntry[]
  history: MetricsSnapshot[]
}) {
  const t = useT('settingsPanel')
  return (
    <div className="perf-table-wrap">
      <table className="perf-table">
      <thead>
        <tr>
          <th>{t('panel.perf.col.series')}</th>
          <th>{t('panel.perf.col.count')}</th>
          {PERCENTILES.map((percentile) => (
            <th key={percentile}>{percentile}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {entries.map(({ name, h, c }) => (
          <HistRow key={name} name={name} h={h} c={c} history={history} />
        ))}
        {entries.length === 0 && (
          <tr>
            <td colSpan={6} className="perf-empty">
              {t('panel.perf.noData')}
            </td>
          </tr>
        )}
      </tbody>
      </table>
    </div>
  )
}

function HistRow({
  name, h, c, history,
}: {
  name: string
  h?: MetricsHistogramSnapshot
  c?: number
  history: MetricsSnapshot[]
}) {
  // Row-local expand state: no cross-row coupling, and the counter branch
  // below never renders a caret so no guard is needed.
  const t = useT('settingsPanel')
  const [expanded, setExpanded] = useState(false)

  if (!h) {
    return (
      <tr>
        <td className="perf-name">{name}</td>
        <td>{c}</td>
        <td colSpan={4} className="perf-empty">
          {t('panel.perf.counter')}
        </td>
      </tr>
    )
  }
  // p95 trend across the history ring; series may be absent from older
  // samples (process just started) — skip those samples. Histogram-only:
  // computed after the counter early-return so counter rows don't pay for
  // the scan at auto-refresh cadence.
  const p95Series = history
    .map((s) => s.histograms[name]?.p95)
    .filter((v): v is number => typeof v === 'number')
  return (
    <>
      <tr>
        <td className="perf-name">
          <button
            type="button"
            className={`perf-caret${expanded ? ' perf-caret-open' : ''}`}
            aria-expanded={expanded}
            aria-label={
              expanded
                ? t('panel.perf.collapseDistribution')
                : t('panel.perf.expandDistribution')
            }
            onClick={() => setExpanded((v) => !v)}
          >
            ▸
          </button>
          {name}
        </td>
        <td>{h.count}</td>
        <td>{fmtMs(h.p50)}</td>
        <td className={h.p95 > PERF_HOT_MS ? 'perf-hot' : undefined}>
          {fmtMs(h.p95)}
          {/* The trend line plots p95, so it lives in the p95 cell — the
              number beside the line must be the series it draws. */}
          <PerfSparkline values={p95Series} hotAbove={PERF_HOT_MS} />
        </td>
        <td>{fmtMs(h.p99)}</td>
        <td>{fmtMs(h.max)}</td>
      </tr>
      {expanded && (
        <tr className="perf-bars-row">
          <td colSpan={6}><BucketBars h={h} /></td>
        </tr>
      )}
    </>
  )
}

/** Collect histogram AND counter series whose name matches one of the
 *  given metric-name prefixes (histograms first, then counters). */
function pickPrefix(snap: MetricsSnapshot, prefixes: string[]): MetricEntry[] {
  const match = (k: string) => prefixes.some((p) => k === p || k.startsWith(`${p}:`))
  return [
    ...Object.entries(snap.histograms).filter(([k]) => match(k)).map(([name, h]) => ({ name, h })),
    ...Object.entries(snap.counters).filter(([k]) => match(k)).map(([name, c]) => ({ name, c })),
  ]
}

function fmtUptime(sec: number): string {
  return formatElapsed(sec * 1000)
}

export function PerformancePanel() {
  const t = useT('settingsPanel')
  const { data, loading, error, refresh, auto, setAuto, history } = useMetrics()

  if (loading && !data) {
    return (
      <div className="settings-stack">
        <div>
          <span className="settings-note">{t('panel.perf.loading')}</span>
          <Skeleton rows={2} />
        </div>
      </div>
    )
  }
  if (error && !data) {
    return (
      <div className="settings-stack">
        <div className="settings-card-error">{error}</div>
      </div>
    )
  }
  if (!data) return null

  const eventLoop = pickPrefix(data, ['event_loop_block_ms'])
  const ws = pickPrefix(data, ['ws_fanout_ms', 'pump_next_gap_ms', 'replay_build_ms', 'replay_messages', 'ws_frames_sent'])
  const imagePayloads = pickPrefix(data, [
    'user_message_images',
    'user_message_image_base64_bytes',
    'ws_message_images',
    'ws_message_image_base64_bytes',
    'history_page_images',
    'history_page_image_base64_bytes',
  ])
  const http = pickPrefix(data, ['http_request_ms']).sort((a, b) => (b.h?.p95 ?? 0) - (a.h?.p95 ?? 0))
  const sessions = pickPrefix(data, ['session_spawn_ms', 'interrupt_ms', 'sdk_control_ms', 'auto_classify_ms', 'anthropic_api_ms'])

  return (
    <div className="settings-stack">
      <div className="settings-tab-head">
        <h4>{t('panel.perf.title')}</h4>
        <div className="perf-controls">
          <label className="perf-auto">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            {t('panel.perf.auto')}
          </label>
          <button className="btn btn-sm" onClick={() => void refresh()}>
            {t('panel.perf.refresh')}
          </button>
        </div>
      </div>

      <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.perf.overview')}</h4>
            <span className="settings-group-desc">{t('panel.perf.overviewDesc')}</span>
          </div>
          <div className="perf-gauges">
            <span>
              {t('panel.perf.gauge.uptime')} <b>{fmtUptime(data.uptimeSec)}</b>
            </span>
            <span>
              {t('panel.perf.gauge.sessionsActive')} <b>{data.gauges['sessions_active'] ?? 0}</b>
            </span>
            <span>
              {t('panel.perf.gauge.wsConnections')} <b>{data.gauges['ws_connections'] ?? 0}</b>
            </span>
            <span>
              {t('panel.perf.gauge.permissionsPending')}{' '}
              <b>{data.gauges['permissions_pending'] ?? 0}</b>
            </span>
            <span>
              {t('panel.perf.gauge.ringImageBytes')}{' '}
              <b>{formatBytes(data.gauges['session_ring_image_base64_bytes'] ?? 0)}</b>
            </span>
            <span>
              {t('panel.perf.gauge.ringImages')} <b>{data.gauges['session_ring_images'] ?? 0}</b>
            </span>
            <span>
              {t('panel.perf.gauge.transcriptImageBytes')}{' '}
              <b>{formatBytes(data.gauges['session_transcript_image_base64_bytes'] ?? 0)}</b>
            </span>
            <span>
              {t('panel.perf.gauge.transcriptImages')}{' '}
              <b>{data.gauges['session_transcript_images'] ?? 0}</b>
            </span>
            <span>
              {t('panel.perf.gauge.transcriptJsonl')}{' '}
              <b>{formatBytes(data.gauges['session_jsonl_bytes'] ?? 0)}</b>
            </span>
            <span>
              {t('panel.perf.gauge.transcriptJsonlMax')}{' '}
              <b>{formatBytes(data.gauges['session_jsonl_bytes_max'] ?? 0)}</b>
            </span>
          </div>
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.perf.eventLoop')}</h4>
            <span className="settings-group-desc">{t('panel.perf.eventLoopDesc')}</span>
          </div>
          <HistTable entries={eventLoop} history={history} />
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.perf.websocket')}</h4>
            <span className="settings-group-desc">{t('panel.perf.websocketDesc')}</span>
          </div>
          <HistTable entries={ws} history={history} />
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.perf.imagePayloads')}</h4>
            <span className="settings-group-desc">{t('panel.perf.imagePayloadsDesc')}</span>
          </div>
          <HistTable entries={imagePayloads} history={history} />
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.perf.http')}</h4>
            <span className="settings-group-desc">{t('panel.perf.httpDesc')}</span>
          </div>
          <HistTable entries={http} history={history} />
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.perf.sessions')}</h4>
            <span className="settings-group-desc">{t('panel.perf.sessionsDesc')}</span>
          </div>
          <HistTable entries={sessions} history={history} />
        </section>
    </div>
  )
}
