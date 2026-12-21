// Full-window segmented rail with the auto-compact threshold tick. Segments
// highlight/dim with the shared focus state and select on click.

import type { ContextBucketId } from '../../../shared/context-usage'
import type { ContextView } from '../../utils/context-view'
import { bucketLabel } from '../../utils/context-view'
import { useT } from '../../i18n/useT'
import { formatTokens } from '../../utils/format'

export type ContextFocusId = ContextBucketId | '__small' | 'unattributed'

export interface ContextRailProps {
  view: ContextView
  focus: ContextFocusId | null
  matches: (bucketId: ContextBucketId, focus: ContextFocusId | null) => boolean
  onHover: (id: ContextFocusId | null) => void
  onSelect: (id: ContextFocusId) => void
}

interface RailSegment {
  key: string
  /** Selectable focus target; null for the non-interactive buffer/free fills. */
  id: ContextFocusId | null
  width: number
  tone: string
  title: string
}

export function ContextRail({ view, focus, matches, onHover, onSelect }: ContextRailProps) {
  const t = useT('chat')
  const max = view.max ?? 0
  const used = view.usedTokens ?? 0
  const railTotal = Math.max(max, used, 1)
  const segments: RailSegment[] = view.buckets.map((bucket) => ({
    key: bucket.id,
    id: bucket.id,
    width: (bucket.tokens / railTotal) * 100,
    tone: bucket.id,
    title: `${bucketLabel(t, bucket.id)}: ${formatTokens(bucket.tokens)}`,
  }))
  if (view.unattributed) {
    segments.push({
      key: 'unattributed',
      id: 'unattributed',
      width: (view.unattributed.tokens / railTotal) * 100,
      tone: 'unattributed',
      title: `${t('contextPage.bucket.unattributed')}: ${formatTokens(view.unattributed.tokens)}`,
    })
  }
  if (view.bufferTokens > 0) {
    segments.push({
      key: 'buffer',
      id: null,
      width: (view.bufferTokens / railTotal) * 100,
      tone: 'buffer',
      title: t('contextPage.buffer', { tokens: formatTokens(view.bufferTokens) }),
    })
  }
  if (view.freeTokens > 0) {
    segments.push({
      key: 'free',
      id: null,
      width: (view.freeTokens / railTotal) * 100,
      tone: 'free',
      title: t('contextPage.free', { tokens: formatTokens(view.freeTokens) }),
    })
  }
  const thresholdPct = view.thresholdPct != null ? Math.max(0, Math.min(100, view.thresholdPct)) : null
  return (
    <div className="ctx-page-bar ctx-rail" role="img" aria-label={t('contextPage.barAria')}>
      {segments.map((segment) => {
        const id = segment.id
        const clickable = id !== null
        const isFocus = clickable && (id === 'unattributed'
          ? focus === 'unattributed'
          : matches(id as ContextBucketId, focus))
        const dim = clickable && focus != null && !isFocus
        return (
          <span
            key={segment.key}
            className={`ctx-page-seg${isFocus ? ' ctx-focus' : ''}${dim ? ' ctx-dim' : ''}${!clickable ? ' ctx-fill' : ''}`}
            data-ctx-tone={segment.tone}
            title={segment.title}
            style={{ width: `${Math.max(0, Math.min(100, segment.width))}%` }}
            role={clickable ? 'button' : undefined}
            tabIndex={clickable ? 0 : undefined}
            onMouseEnter={clickable && id !== null ? () => onHover(id) : undefined}
            onMouseLeave={clickable ? () => onHover(null) : undefined}
            onClick={clickable && id !== null ? () => onSelect(id) : undefined}
            onKeyDown={
              clickable && id !== null
                ? (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      onSelect(id)
                    }
                  }
                : undefined
            }
            aria-label={segment.title}
          />
        )
      })}
      {thresholdPct != null && (
        <span
          className={`ctx-page-threshold${view.autoCompactOff ? ' off' : ''}`}
          style={{ left: `${thresholdPct}%` }}
          aria-hidden
          title={view.threshold ? t('contextPage.autoCompact', { tokens: formatTokens(view.threshold) }) : undefined}
        />
      )}
    </div>
  )
}
