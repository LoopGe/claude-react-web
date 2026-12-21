// Context tab header card: ring + used/limit + cache-hit toggle + actions,
// the full-window rail and the auto-compact/headroom footer.

import type { ContextUsage } from '../../types/context-usage'
import type { ContextBucketId } from '../../../shared/context-usage'
import type { ContextView } from '../../utils/context-view'
import type { TFunction } from '../../i18n/useT'
import { useT } from '../../i18n/useT'
import { formatTokens } from '../../utils/format'
import { IconDownload, IconRefresh } from '../../components/icons/ToolIcons'
import { SideCard } from '../SideCard'
import { ContextRail, type ContextFocusId } from './ContextRail'

export type ContextTimeMode = 'added' | 'total' | 'cache'

export interface ContextHeaderProps {
  view: ContextView
  usage: ContextUsage | null
  live: boolean
  loading: boolean
  timeMode: ContextTimeMode
  onTimeMode: (mode: ContextTimeMode) => void
  onRefresh: () => void
  onRaw: () => void
  onExport: () => void
  focus: ContextFocusId | null
  onHover: (id: ContextFocusId | null) => void
  onSelect: (id: ContextFocusId) => void
  matches: (bucketId: ContextBucketId, focus: ContextFocusId | null) => boolean
}

function cacheHelpText(
  t: TFunction<'chat'>,
  view: ContextView,
): string | undefined {
  const cache = view.cache
  if (!cache) return undefined
  const scope = t(cache.scope === 'compaction' ? 'contextPage.cacheScopeCompaction' : 'contextPage.cacheScopeSession')
  const requests = t.plural('contextPage.cacheRequestCount', cache.stepCount)
  const header = `${t('contextPage.cacheHelpHeader', { scope, requests })}${
    cache.misses > 0 ? ` · ${t.plural('contextPage.cacheMisses', cache.misses)}` : ''
  }`
  const fresh = Math.max(0, view.measured - cache.lastRead - cache.lastWrite)
  const breakdown = [
    t('contextPage.cacheRead', { tokens: formatTokens(cache.lastRead) }),
    t('contextPage.cacheFresh', { tokens: formatTokens(fresh) }),
    cache.lastWrite > 0 ? t('contextPage.cacheWrite', { tokens: formatTokens(cache.lastWrite) }) : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ')
  const lastLine = t('contextPage.cacheLastRequest', { pct: cache.lastHit ?? 0 })
  return `${header}\n${breakdown}\n${lastLine}`
}

export function ContextHeader({
  view,
  usage,
  live,
  loading,
  timeMode,
  onTimeMode,
  onRefresh,
  onRaw,
  onExport,
  focus,
  onHover,
  onSelect,
  matches,
}: ContextHeaderProps) {
  const t = useT('chat')
  const pct = Math.round(view.usedPct ?? 0)
  const levelClass = view.level === 'danger' ? ' danger' : view.level === 'warn' ? ' warn' : ''
  const estimated = view.hasStructured && view.measured <= 0
  const prefix = estimated ? '~' : ''
  const usedText = view.usedTokens != null ? formatTokens(view.usedTokens) : '—'
  const maxText = view.max != null ? formatTokens(view.max) : '—'
  const cache = view.cache
  const cachePct = cache ? cache.sessionHit ?? cache.lastHit : null
  const cacheDisabled = view.steps.length === 0

  const autoCompactText = view.autoCompactOff
    ? t('contextPage.autoCompactOff')
    : view.threshold != null && view.threshold > 0
      ? t('contextPage.autoCompact', { tokens: formatTokens(view.threshold) })
      : null
  const headroomParts: string[] = []
  if (view.bufferTokens > 0) headroomParts.push(t('contextPage.buffer', { tokens: formatTokens(view.bufferTokens) }))
  if (view.freeTokens > 0) headroomParts.push(t('contextPage.free', { tokens: formatTokens(view.freeTokens) }))

  return (
    <SideCard
      title={t('contextPage.windowTitle')}
      aside={usage?.model ?? undefined}
      action={
        <>
          <button
            type="button"
            className="ctx-page-text-btn"
            disabled={!live}
            title={t('contextPage.raw')}
            onClick={onRaw}
          >
            {t('contextPage.raw')}
          </button>
          <button
            type="button"
            className="ctx-page-icon-btn"
            aria-label={t('contextPage.exportJson')}
            title={t('contextPage.exportJson')}
            onClick={onExport}
          >
            <IconDownload size={14} />
          </button>
          <button
            type="button"
            className="ctx-page-icon-btn"
            disabled={!live || loading}
            aria-label={t('contextPage.refresh')}
            title={t('contextPage.refresh')}
            onClick={onRefresh}
          >
            <IconRefresh size={14} />
          </button>
        </>
      }
    >
      <div
        className="ctx-page-summary-main"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={t('contextPage.usedAria', {
          percent: pct,
          used: view.usedTokens != null ? formatTokens(view.usedTokens) : '—',
          max: view.max != null ? formatTokens(view.max) : '—',
        })}
      >
        <span className={`ctx-page-ring${levelClass}`} aria-hidden>
          <svg viewBox="0 0 36 36">
            <circle className="ctx-page-ring-track" cx="18" cy="18" r="15" />
            <circle
              className="ctx-page-ring-fill"
              cx="18"
              cy="18"
              r="15"
              pathLength={100}
              style={{ strokeDashoffset: 100 - Math.max(0, Math.min(100, view.usedPct ?? 0)) }}
            />
          </svg>
        </span>
        <span className="ctx-page-summary-numbers">
          <span className="ctx-page-pct">
            {prefix}
            {pct}%
          </span>
          <span className="ctx-page-sep" aria-hidden>
            ·
          </span>
          <span className="ctx-page-used">
            {prefix}
            {usedText} / {maxText}
          </span>
        </span>
        {cache && cachePct != null && (
          <button
            type="button"
            className={`ctx-page-cache-btn${timeMode === 'cache' ? ' on' : ''}${cache.low ? ' low' : ''}`}
            disabled={cacheDisabled}
            aria-pressed={timeMode === 'cache'}
            title={cacheHelpText(t, view)}
            onClick={() => onTimeMode(timeMode === 'cache' ? 'added' : 'cache')}
          >
            {t('contextPage.cacheHit', { pct: cachePct })}
          </button>
        )}
        {view.overLimit && <span className="ctx-page-over-tag">{t('contextPage.overLimit')}</span>}
      </div>
      <ContextRail view={view} focus={focus} matches={matches} onHover={onHover} onSelect={onSelect} />
      {(autoCompactText || headroomParts.length > 0) && (
        <div className="ctx-page-summary-foot">
          {autoCompactText && <span>{autoCompactText}</span>}
          {headroomParts.length > 0 && <span>{headroomParts.join(' · ')}</span>}
        </div>
      )}
      {view.reconcile.kind === 'drift' && (
        <p className="ctx-page-warning subtle" role="status">
          {t('contextPage.warning.drift', { pct: view.reconcile.overPct ?? 0 })}
        </p>
      )}
    </SideCard>
  )
}
