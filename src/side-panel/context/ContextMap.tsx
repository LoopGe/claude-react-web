// Proportional map (treemap) of the used context. Tile geometry is computed
// by the pure layout util; this component handles sizing, labels, focus and
// selection.

import { useMemo } from 'react'
import type { ContextBucketId } from '../../../shared/context-usage'
import type { ContextView } from '../../utils/context-view'
import { bucketLabel, formatContextShare } from '../../utils/context-view'
import { buildContextMapItems, layoutTreemap } from '../../utils/context-treemap'
import { formatTokens } from '../../utils/format'
import { useT } from '../../i18n/useT'
import { BucketGlyph } from './BucketGlyph'
import { useElementWidth } from './useElementWidth'
import type { ContextFocusId } from './ContextRail'

export interface ContextMapProps {
  view: ContextView
  focus: ContextFocusId | null
  matches: (bucketId: ContextBucketId, focus: ContextFocusId | null) => boolean
  onHover: (id: ContextFocusId | null) => void
  onSelect: (id: ContextFocusId) => void
}

export function ContextMap({ view, focus, matches, onHover, onSelect }: ContextMapProps) {
  const t = useT('chat')
  const [containerRef, width] = useElementWidth<HTMLDivElement>()
  const items = useMemo(() => buildContextMapItems(view), [view])
  const rects = useMemo(() => layoutTreemap(items.map((item) => ({ key: item.key, value: item.value }))), [items])
  const byKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items])
  const mapH = width >= 500 ? 96 : 88

  if (items.length === 0) return null

  return (
    <div className="ctx-map" ref={containerRef} style={{ height: mapH }}>
      {rects.map((rect) => {
        const item = byKey.get(rect.key)
        if (!item) return null
        const isBucket = item.kind === 'bucket'
        const tone = item.kind === 'small' ? 'baseline' : item.kind === 'other' ? 'unattributed' : item.id
        const label = item.kind === 'other'
          ? t('contextPage.bucket.unattributed')
          : item.kind === 'small'
            ? t(item.allSetup ? 'contextPage.map.setup' : 'contextPage.map.other')
            : bucketLabel(t, item.id as ContextBucketId)
        const iconId = item.kind === 'bucket' ? item.id as ContextBucketId : 'baseline'
        const isFocused = item.kind === 'small'
          ? focus === '__small' || item.bucketIds.some((id) => matches(id, focus))
          : item.kind === 'other'
            ? focus === 'unattributed'
            : matches(item.id as ContextBucketId, focus)
        const dim = focus != null && !isFocused
        const wPx = Math.max(2, rect.w * width)
        const hPx = Math.max(2, rect.h * mapH)
        const showName = wPx >= Math.max(64, label.length * 6.4 + 30) && hPx >= 24
        const showVal = wPx >= 48 && hPx >= 42
        const tall = wPx >= 90 && hPx >= 56
        const showCompactIcon = !showName && wPx >= 22 && hPx >= 22
        const showCompactPct = showCompactIcon && wPx >= 46 && hPx >= 58
        const pctText = formatContextShare(item.share)
        const tokText = formatTokens(item.value)
        const help = `${label} · ${tokText} (${pctText}) · ${t('contextPage.map.clickFilter')}`
        return (
          <div
            key={item.key}
            className="ctx-map-tile"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.w * 100}%`,
              height: `${rect.h * 100}%`,
            }}
          >
            <button
              type="button"
              className={`ctx-map-tile-inner${isFocused ? ' ctx-focus' : ''}${dim ? ' ctx-dim' : ''}${isBucket ? '' : ' ctx-map-special'}${item.kind === 'other' ? ' ctx-map-other' : ''}`}
              data-ctx-tone={tone}
              title={help}
              aria-label={help}
              onMouseEnter={() => onHover(item.id as ContextFocusId)}
              onMouseLeave={() => onHover(null)}
              onClick={() => onSelect(item.id as ContextFocusId)}
            >
              {showCompactIcon && (
                showCompactPct ? (
                  <span className="ctx-map-compact">
                    <BucketGlyph id={iconId} size={12} />
                    <span>{pctText}</span>
                  </span>
                ) : (
                  <span className="ctx-map-compact center">
                    <BucketGlyph id={iconId} size={14} />
                  </span>
                )
              )}
              {showName && (
                <span className={`ctx-map-text${tall ? ' tall' : ''}`}>
                  <span className="ctx-map-name">
                    <BucketGlyph id={iconId} size={12} />
                    <span>{label}</span>
                  </span>
                  {showVal && (
                    <span className="ctx-map-val">
                      <span className="ctx-map-pct">{pctText}</span>
                      {tall && <span className="ctx-map-tok">{tokText}</span>}
                    </span>
                  )}
                </span>
              )}
            </button>
          </div>
        )
      })}
    </div>
  )
}
