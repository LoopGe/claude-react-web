// Granular ledger: Session vs Setup & rules buckets with inline item
// drill-down, Unattributed row and media row.

import { useState } from 'react'
import type { ContextBucketId, ContextItem } from '../../../shared/context-usage'
import type { ContextView, ContextViewBucket } from '../../utils/context-view'
import { BUCKET_TOOLS_IN_OUT, bucketLabel, formatContextShare, itemLabel } from '../../utils/context-view'
import { formatBytes, formatTokens } from '../../utils/format'
import { useT, type TFunction } from '../../i18n/useT'
import { IconChevronDown, IconChevronRight, IconImage, IconAlertTriangle } from '../../components/icons/ToolIcons'
import { SideCard } from '../SideCard'
import { BucketGlyph } from './BucketGlyph'
import type { ContextFocusId } from './ContextRail'

const TOP_VISIBLE_ITEMS = 8

export interface ContextLedgerProps {
  view: ContextView
  focus: ContextFocusId | null
  selected: ContextFocusId | null
  onSelect: (id: ContextFocusId) => void
  onHover: (id: ContextFocusId | null) => void
  matches: (bucketId: ContextBucketId, focus: ContextFocusId | null) => boolean
  onInspect: (item: ContextItem) => void
  onOpenRawAll: (bucketId?: ContextBucketId) => void
}

function bucketHint(
  t: TFunction<'chat'>,
  bucket: ContextViewBucket,
  view: ContextView,
): string | null {
  if (BUCKET_TOOLS_IN_OUT.has(bucket.id) && (bucket.inTok ?? 0) + (bucket.outTok ?? 0) > 0) {
    const inTok = bucket.inTok ?? 0
    const outTok = bucket.outTok ?? 0
    const inPct = Math.round((inTok / (inTok + outTok)) * 100)
    return t('contextPage.ledger.inPct', { pct: inPct })
  }
  if (bucket.id === 'media' && view.media && view.media.count > 0) {
    const bytes = view.media.bytes > 0 ? ` · ${formatBytes(view.media.bytes)}` : ''
    return `${t.plural('contextPage.ledger.imageCount', view.media.count)}${bytes}`
  }
  return null
}

function BucketRow({
  bucket,
  view,
  t,
  focus,
  selected,
  matches,
  onHover,
  onSelect,
  onInspect,
  onOpenRawAll,
}: {
  bucket: ContextViewBucket
  view: ContextView
  t: TFunction<'chat'>
  focus: ContextFocusId | null
  selected: ContextFocusId | null
  matches: (bucketId: ContextBucketId, focus: ContextFocusId | null) => boolean
  onHover: (id: ContextFocusId | null) => void
  onSelect: (id: ContextFocusId) => void
  onInspect: (item: ContextItem) => void
  onOpenRawAll: (bucketId?: ContextBucketId) => void
}) {
  const [showAll, setShowAll] = useState(false)
  const label = bucketLabel(t, bucket.id)
  const isSel = selected === bucket.id
  const isFocus = matches(bucket.id, focus)
  const dim = focus != null && !isFocus
  const hasChildren = bucket.items.length > 0
  const hint = bucketHint(t, bucket, view)
  const visible = showAll ? bucket.items : bucket.items.slice(0, TOP_VISIBLE_ITEMS)
  const moreCount = Math.max(0, bucket.items.length - visible.length)
  const canOpen = hasChildren

  return (
    <li className="ctx-page-row-item">
      <button
        type="button"
        className={`ctx-page-row ctx-ledger-row${isSel ? ' selected' : ''}${isFocus ? ' ctx-focus' : ''}${dim ? ' ctx-dim' : ''}`}
        aria-expanded={canOpen ? isSel : undefined}
        aria-selected={isSel}
        onMouseEnter={() => onHover(bucket.id)}
        onMouseLeave={() => onHover(null)}
        onClick={() => onSelect(bucket.id)}
      >
        <span className="ctx-page-row-icon" data-ctx-tone={bucket.id} aria-hidden>
          <BucketGlyph id={bucket.id} size={14} />
        </span>
        <span className="ctx-page-row-label" title={label}>
          {label}
        </span>
        {hint && <span className="ctx-page-row-hint">{hint}</span>}
        <span className="ctx-page-row-bar" aria-hidden>
          <span data-ctx-tone={bucket.id} style={{ width: `${Math.max(0, Math.min(100, bucket.share * 100))}%` }} />
        </span>
        <span className="ctx-page-row-tokens">{formatTokens(bucket.tokens)}</span>
        <span className="ctx-page-row-share" title={t('contextPage.shareHint', { percent: formatContextShare(bucket.share) })}>
          {formatContextShare(bucket.share)}
        </span>
        {canOpen && (
          <span className="ctx-page-row-chevron" aria-hidden>
            {isSel ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </span>
        )}
      </button>
      {canOpen && isSel && (
        <ul className="ctx-page-children ctx-ledger-items">
          {visible.map((item) => {
            const clickable = item.ref !== undefined
            const text = itemLabel(t, item)
            const content = (
              <>
                <span className="ctx-page-child-name" title={text}>
                  {text}
                </span>
                {item.hint && <span className="ctx-page-child-hint">{item.hint}</span>}
                <span className="ctx-page-child-tokens">{formatTokens(item.tokens)}</span>
                {clickable && (
                  <span className="ctx-page-child-chevron" aria-hidden>
                    <IconChevronRight size={12} />
                  </span>
                )}
              </>
            )
            return (
              <li key={item.id} className="ctx-page-child">
                {clickable ? (
                  <button
                    type="button"
                    className="ctx-ledger-item-btn"
                    aria-label={t('contextPage.ledger.inspectItem', { label: text })}
                    onClick={() => onInspect(item)}
                  >
                    {content}
                  </button>
                ) : (
                  <span className="ctx-ledger-item-static">{content}</span>
                )}
              </li>
            )
          })}
          {moreCount > 0 && (
            <li className="ctx-page-child">
              <button type="button" className="ctx-ledger-more-btn" onClick={() => setShowAll(true)}>
                {t.plural('contextPage.ledger.showMore', moreCount)}
              </button>
            </li>
          )}
          {bucket.count > bucket.items.length && (
            <li className="ctx-page-child">
              <button type="button" className="ctx-ledger-more-btn" onClick={() => onOpenRawAll(bucket.id)}>
                {t('contextPage.ledger.largestOf', {
                  shown: bucket.items.length,
                  total: bucket.count,
                })}
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  )
}

export function ContextLedger({
  view,
  focus,
  selected,
  onSelect,
  onHover,
  matches,
  onInspect,
  onOpenRawAll,
}: ContextLedgerProps) {
  const t = useT('chat')
  const renderGroup = (id: 'session' | 'setup', buckets: ContextViewBucket[]) => {
    if (buckets.length === 0) return null
    const sum = buckets.reduce((total, bucket) => total + bucket.tokens, 0)
    return (
      <div className="ctx-page-group">
        <div className="ctx-page-group-head">
          <span>{id === 'session' ? t('contextPage.group.session') : t('contextPage.group.config')}</span>
          <span className="ctx-page-group-tokens">{formatTokens(sum)}</span>
        </div>
        <ul className="ctx-page-rows">
          {buckets.map((bucket) => (
            <BucketRow
              key={bucket.id}
              bucket={bucket}
              view={view}
              t={t}
              focus={focus}
              selected={selected}
              matches={matches}
              onHover={onHover}
              onSelect={onSelect}
              onInspect={onInspect}
              onOpenRawAll={onOpenRawAll}
            />
          ))}
        </ul>
      </div>
    )
  }

  const unattributedSelected = selected === 'unattributed'
  const unattributedFocus = focus === 'unattributed'
  const unattributedDim = focus != null && !unattributedFocus
  const hasMediaBucket = view.buckets.some((bucket) => bucket.id === 'media' && bucket.tokens > 0)
  const mediaDims = view.media?.dims?.[0] ? ` (${view.media.dims[0].width}x${view.media.dims[0].height})` : ''

  return (
    <SideCard title={t('contextPage.breakdownTitle')} aside={view.usedTokens != null ? `${view.hasStructured && view.measured <= 0 ? '~' : ''}${formatTokens(view.usedTokens)}` : undefined}>
      {renderGroup('session', view.sessionBuckets)}
      {renderGroup('setup', view.setupBuckets)}
      {view.unattributed && (
        <div className="ctx-ledger-unattributed">
          <button
            type="button"
            className={`ctx-page-row ctx-ledger-row${unattributedSelected ? ' selected' : ''}${unattributedFocus ? ' ctx-focus' : ''}${unattributedDim ? ' ctx-dim' : ''}`}
            aria-expanded={unattributedSelected}
            onMouseEnter={() => onHover('unattributed')}
            onMouseLeave={() => onHover(null)}
            onClick={() => onSelect('unattributed')}
          >
            <span className="ctx-page-row-icon" data-ctx-tone="unattributed" aria-hidden>
              <IconAlertTriangle size={14} />
            </span>
            <span className="ctx-page-row-label">{t('contextPage.bucket.unattributed')}</span>
            <span className="ctx-page-row-bar" aria-hidden>
              <span data-ctx-tone="unattributed" style={{ width: `${Math.max(0, Math.min(100, view.unattributed.share * 100))}%` }} />
            </span>
            <span className="ctx-page-row-tokens">{formatTokens(view.unattributed.tokens)}</span>
            <span className="ctx-page-row-share">{formatContextShare(view.unattributed.share)}</span>
          </button>
          {unattributedSelected && (
            <p className="ctx-ledger-note">{t('contextPage.ledger.unattributedNote')}</p>
          )}
        </div>
      )}
      {view.media && view.media.count > 0 && !hasMediaBucket && (
        <div className="ctx-ledger-media-row" title={t('contextPage.ledger.imagesOpaque')}>
          <span className="ctx-page-row-icon" data-ctx-tone="media" aria-hidden>
            <IconImage size={14} />
          </span>
          <span className="ctx-page-row-label">
            {t.plural('contextPage.ledger.imageCount', view.media.count)}
          </span>
          <span className="ctx-page-row-hint">
            {formatBytes(view.media.bytes)}
            {mediaDims}
          </span>
        </div>
      )}
      {view.deferred.length > 0 && (
        <div className="ctx-page-deferred">
          {view.deferred.map((row, index) => (
            <div key={`${row.name}:${index}`} className="ctx-page-deferred-row">
              <span className="ctx-page-row-label" title={row.name}>
                {row.name}
              </span>
              <span className="ctx-page-deferred-tag">{t('contextPage.notInjected')}</span>
              <span className="ctx-page-row-tokens">{formatTokens(row.tokens)}</span>
            </div>
          ))}
        </div>
      )}
    </SideCard>
  )
}
