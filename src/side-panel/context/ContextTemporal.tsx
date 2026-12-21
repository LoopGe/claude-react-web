// Temporal strip: Added-over-time bars, cumulative growth line and cache-hit
// rate line, using the measured steps.

import { useMemo } from 'react'
import type { ContextBucketId } from '../../../shared/context-usage'
import type { ContextView } from '../../utils/context-view'
import {
  buildAddedBins,
  buildCacheSeries,
  buildTotalSeries,
  shortTokens,
} from '../../utils/context-temporal'
import { useT } from '../../i18n/useT'
import { SideCard } from '../SideCard'
import type { ContextFocusId } from './ContextRail'
import { useElementWidth } from './useElementWidth'
import type { ContextTimeMode } from './ContextHeader'

export interface ContextTemporalProps {
  view: ContextView
  timeMode: ContextTimeMode
  onTimeMode: (mode: ContextTimeMode) => void
  focus: ContextFocusId | null
  matches: (bucketId: ContextBucketId, focus: ContextFocusId | null) => boolean
  onHover: (id: ContextFocusId | null) => void
  onSelect: (id: ContextFocusId) => void
}

function linePath(points: number[], max: number, width: number, height: number): string {
  if (points.length === 0) return ''
  const pad = 3
  const innerH = height - pad * 2
  const n = points.length
  return points
    .map((value, index) => {
      const x = n === 1 ? width / 2 : (index / (n - 1)) * width
      const y = pad + innerH - Math.max(0, Math.min(1, value / max)) * innerH
      return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

export function ContextTemporal({
  view,
  timeMode,
  onTimeMode,
  focus,
  matches,
  onHover,
  onSelect,
}: ContextTemporalProps) {
  const t = useT('chat')
  const [ref, width] = useElementWidth<HTMLDivElement>(420)
  const steps = view.steps
  const maxCols = width >= 520 ? 48 : width >= 380 ? 36 : 26
  const added = useMemo(() => buildAddedBins(steps, maxCols), [steps, maxCols])
  const total = useMemo(() => buildTotalSeries(steps, view.threshold), [steps, view.threshold])
  const cacheSeries = useMemo(() => buildCacheSeries(steps), [steps])

  if (steps.length === 0) return null

  const titleKey =
    timeMode === 'added'
      ? 'contextPage.chart.addedTitle'
      : timeMode === 'total'
        ? 'contextPage.chart.totalTitle'
        : 'contextPage.chart.cacheTitle'

  const modeBtn = (mode: ContextTimeMode, labelKey: 'contextPage.mode.added' | 'contextPage.mode.total' | 'contextPage.mode.cache') => (
    <button
      key={mode}
      type="button"
      className={`ctx-mode-btn${timeMode === mode ? ' on' : ''}`}
      aria-pressed={timeMode === mode}
      onClick={() => onTimeMode(mode)}
    >
      {t(labelKey)}
    </button>
  )

  return (
    <SideCard
      title={t(titleKey)}
      action={
        <div className="ctx-mode-group" role="group" aria-label={t('contextPage.usedTitle')}>
          {modeBtn('added', 'contextPage.mode.added')}
          {modeBtn('total', 'contextPage.mode.total')}
          {modeBtn('cache', 'contextPage.mode.cache')}
        </div>
      }
    >
      <div ref={ref} className="ctx-temporal">
        {timeMode === 'added' && (
          <>
            <div className="ctx-temporal-bars">
              {added.bins.map((bin, index) => {
                const isFocus = bin.buckets.some((id) => matches(id, focus))
                const dim = focus != null && !isFocus
                const height = bin.tokens > 0 ? Math.max(3, Math.round((bin.tokens / added.peak) * 40)) : 1
                const label = `#${bin.start + 1}–${bin.end} · ${shortTokens(bin.tokens)}`
                if (bin.tokens <= 0) {
                  return <span key={index} className="ctx-temporal-bar empty" title={label} />
                }
                return (
                  <button
                    key={index}
                    type="button"
                    className={`ctx-temporal-bar${isFocus ? ' ctx-focus' : ''}${dim ? ' ctx-dim' : ''}`}
                    data-ctx-tone={bin.primary}
                    style={{ height }}
                    title={label}
                    aria-label={label}
                    onMouseEnter={() => onHover(bin.primary)}
                    onMouseLeave={() => onHover(null)}
                    onClick={() => onSelect(bin.primary)}
                  />
                )
              })}
            </div>
            <div className="ctx-temporal-axis">
              <span>{added.leftText}</span>
              <span>{added.count > 1 ? t('contextPage.chart.peak', { tokens: shortTokens(added.peak) }) : ''}</span>
              <span>{added.rightText}</span>
            </div>
          </>
        )}
        {timeMode === 'total' && (
          <>
            <svg className="ctx-temporal-svg" viewBox="0 0 300 44" preserveAspectRatio="none" aria-hidden>
              {view.threshold != null && view.threshold > 0 && (
                <line
                  x1="0"
                  x2="300"
                  y1={3 + 38 - Math.max(0, Math.min(1, view.threshold / total.max)) * 38}
                  y2={3 + 38 - Math.max(0, Math.min(1, view.threshold / total.max)) * 38}
                  className="ctx-temporal-threshold"
                />
              )}
              <path
                d={`${linePath(total.points, total.max, 300, 44)} L${total.points.length > 1 ? 300 : 150},44 L${total.points.length > 1 ? 0 : 150},44 Z`}
                className="ctx-temporal-area"
              />
              <path d={linePath(total.points, total.max, 300, 44)} className="ctx-temporal-line" />
            </svg>
            <div className="ctx-temporal-axis">
              <span>{total.leftText}</span>
              <span>{view.threshold && view.threshold > 0 ? t('contextPage.chart.compactAt', { tokens: shortTokens(view.threshold) }) : ''}</span>
              <span>{total.rightText}</span>
            </div>
          </>
        )}
        {timeMode === 'cache' && (
          <>
            <svg className="ctx-temporal-svg" viewBox="0 0 300 44" preserveAspectRatio="none" aria-hidden>
              <line x1="0" x2="300" y1={3 + 38 * 0.5} y2={3 + 38 * 0.5} className="ctx-temporal-threshold" />
              <path d={linePath(cacheSeries.points, 100, 300, 44)} className="ctx-temporal-line" />
            </svg>
            <div className="ctx-temporal-axis">
              <span>{cacheSeries.points.length > 1 ? `#1 · ${cacheSeries.points[0]}%` : ''}</span>
              <span>{cacheSeries.lastPct != null ? t('contextPage.chart.lastPct', { pct: cacheSeries.lastPct }) : ''}</span>
              <span>{`#${steps.length}`}</span>
            </div>
          </>
        )}
      </div>
    </SideCard>
  )
}
